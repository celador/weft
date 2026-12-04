// SqlCoordinator: the WCP v0.1 coordinator over SQLite. A line-by-line port of
// @weft/protocol's ReferenceCoordinator (the executable form of spec §5–§9) whose state
// lives in tables instead of memory, so it survives Durable Object eviction. Every public
// method is synchronous: a Durable Object runs one call at a time and SQLite writes made
// without an intervening await are committed atomically, so one protocol call is one
// transaction (spec §6.3 "applied atomically with the append").
//
// Differential tests (src/coordinator.test.ts) drive this class and the reference through
// every conformance scenario and require identical outputs, step by step.

import {
  abandonedNotice,
  collectDependsOn,
  dependenciesOf,
  isAbandonment,
  mergeDependencies,
  type Dependencies,
  type DependencyRef,
  type DependencyState,
  addresseeOf,
  agreementOf,
  amendmentSuggestion,
  answererOf,
  counterpartAway,
  contractError,
  NOT_IN_WORKSPACE,
  ownedElsewhere,
  ownerNotice,
  signatureChangeSuggestion,
  claimWaitSuggestion,
  conflictModeOf,
  enforcementModeOf,
  noticeKey,
  NOT_OPENED,
  type ConflictMode,
  negotiationDues,
  renderDue,
  fileOf,
  listView,
  mergeWriteKind,
  renderContext,
  summarize,
  validate,
  UNSEEN_NOTE,
  WCP_VERSION,
  WcpProtocolError,
  changeOwnedError,
  type ActionResult,
  type Actor,
  type Arbitration,
  type ArbitrationPolicy,
  type Capabilities,
  type ClaimsPolicy,
  claimsPolicyError,
  DEFAULT_CLAIMS_POLICY,
  type RepoPolicy,
  type Diagnostic,
  type EscalationPolicy,
  type EventDraft,
  type EventKind,
  type EventPage,
  type EventRecord,
  type Gate,
  type GateResult,
  type HeartbeatAck,
  type Hello,
  type HumanAction,
  type InboxBatch,
  type InboxItem,
  type NegotiationDue,
  type RepoSummary,
  type Seq,
  type Submit,
  type SymbolKey,
  type Verdict,
  type Welcome,
  type Write,
  type WriteKind,
  type EnforcementMode,
  DAY_MS,
  historyPageOf,
  historyQuery,
  historyRows,
  keyScope,
  NOTE_WINDOW_DAYS,
  prefixRange,
  revertNote,
  type HistoryPage,
  type HistoryQuery,
  type HistoryRow,
} from "@weft/protocol";
import { all, migrate, one, run, type Sql } from "./sql";

export type CoordinatorConfig = {
  repo: string;
  policy: ArbitrationPolicy;
  /** Cross-agent conflicts (spec §8.4). Absent = `hold`, so configs written before this option are unchanged. */
  conflicts?: ConflictMode;
  /** Absent in configs written before B11: treated as `auto`. */
  escalation?: EscalationPolicy;
  claim_ttl_ms: number;
  /**
   * Claims policy (spec §7.5). Absent in configs written before L1: legacy rules (one
   * renewable claim_ttl_ms, no release on exit) until the journaled `policy` op sets it.
   */
  claims?: ClaimsPolicy;
  session_ttl_ms: number;
  heartbeat_interval_ms: number;
  limits: { max_diff_bytes: number; max_keys: number; max_page: number };
  /** Absent = advise. `block` turns a same-symbol `claim_wait` into an error. Part of the journal's config, so replay is exact. */
  enforcement?: EnforcementMode;
};

export type CoordinatorInit = {
  repo: string;
  policy?: ArbitrationPolicy;
  conflicts?: ConflictMode;
  escalation?: EscalationPolicy;
  enforcement?: EnforcementMode;
  claim_ttl_ms?: number;
  /** Default: DEFAULT_CLAIMS_POLICY. `null`: create a legacy repo (tests, migrations). */
  claims?: ClaimsPolicy | null;
  session_ttl_ms?: number;
  heartbeat_interval_ms?: number;
  max_diff_bytes?: number;
  max_keys?: number;
  max_page?: number;
};

export function configFrom(o: CoordinatorInit | CoordinatorConfig): CoordinatorConfig {
  // A stored configuration (it has `limits`) is taken as-is: replaying a journal against
  // the repo's own config is what makes replay exact for legacy repos too (spec §5.1).
  if ("limits" in o && o.limits) return JSON.parse(JSON.stringify(o)) as CoordinatorConfig;
  const i = o as CoordinatorInit;
  if (i.claims !== null && i.claims !== undefined && claimsPolicyError(i.claims))
    throw new WcpProtocolError("invalid_message", claimsPolicyError(i.claims)!, { issues: [{ path: "/claims", message: claimsPolicyError(i.claims)! }] });
  return {
    repo: o.repo,
    policy: o.policy ?? "wound-wait",
    escalation: o.escalation ?? "auto",
    ...(o.conflicts ? { conflicts: o.conflicts } : {}),
    claim_ttl_ms: o.claim_ttl_ms ?? 30 * 60_000,
    ...(i.claims === null ? {} : { claims: { ...(i.claims ?? DEFAULT_CLAIMS_POLICY) } }),
    session_ttl_ms: o.session_ttl_ms ?? 5 * 60_000,
    heartbeat_interval_ms: o.heartbeat_interval_ms ?? 30_000,
    limits: { max_diff_bytes: i.max_diff_bytes ?? 1_048_576, max_keys: i.max_keys ?? 2000, max_page: i.max_page ?? 500 },
    ...(i.enforcement ? { enforcement: i.enforcement } : {}),
  };
}

/**
 * `check`/`commit`: a rejected record of that mode; `push`: a claim_wounded; `contract`: a
 * signature change / deletion of a symbol the change's accepted edits already use (spec §6.3, §6.5).
 */
type OpenOrigin = "check" | "commit" | "push" | "contract";

/** Server-side filters for GET /events (spec §9.3); comma-separated values are OR-ed. */
export type EventFilters = { kind?: string[]; agent?: string[]; task?: string[]; change?: string[]; status?: string[] };
export type EventQuery = { after?: Seq; limit?: number; include_diff?: boolean; tail?: boolean; before?: Seq; filters?: EventFilters };

type SessionRow = {
  id: string;
  ord: number;
  agent: string;
  harness: string;
  change_id: string;
  task: string | null;
  capabilities: string;
  delivered_through: number;
  next_inbox_id: number;
  paused_by: number | null;
  last_seen: number;
};

type Session = {
  id: string;
  agent: string;
  harness: string;
  change: string;
  task?: string;
  capabilities: Capabilities;
  delivered_through: Seq;
  paused_by?: Seq;
  last_seen: number;
};

type ChangeRow = {
  id: string;
  agent: string;
  task: string | null;
  priority: number;
  birth: number | null;
  landed: number;
  approved: number;
  /** Lead change of the merged group this change joined (spec §7.6). */
  merged_into: string | null;
};

type ClaimRow = {
  ord: number;
  change_id: string;
  agent: string;
  task: string | null;
  key: string;
  firm: number;
  source: "edit" | "explicit" | "predicted";
  seq: number;
  expires_at: number;
  shared: string;
};

type Claim = {
  ord: number;
  change: string;
  agent: string;
  task?: string;
  key: SymbolKey;
  firm: boolean;
  source: "edit" | "explicit" | "predicted";
  seq: Seq;
  expires_at: number;
  shared: string[];
};

export type QueueEntry = {
  id: number;
  change: string;
  status: "queued" | "landing" | "landed" | "failed" | "cancelled";
  requested_by: string;
  enqueued_seq: Seq | null;
  landed_seq: Seq | null;
  note: string | null;
  /** Batched landing: queue id of the leader whose workflow lands this entry (null = its own). */
  batch: number | null;
  created_at: string;
  updated_at: string;
  /**
   * `queued` entries only, present when non-empty: the recorded dependencies that hold the change
   * (spec §6.7). The landing workflow skips a held entry, and a batch never claims one.
   */
  held_by?: string[];
};

/** Another change's live claim on a key this change wrote or claims (SqlCoordinator.claimStatus). */
export type ClaimHolder = { key: string; change: string; agent: string; task?: string; firm: boolean; seq: Seq; expires_at: string };

/** SqlCoordinator.claimStatus: one change's live claim picture (system API for run pools; not a WCP message). */
export type ClaimStatus = {
  type: "claim.status";
  repo: string;
  change: string;
  /** false = no agent session ever named the change (nothing claimed, nothing to wait for). */
  known: boolean;
  agent?: string;
  task?: string;
  landed: boolean;
  state: "unknown" | "landed" | "blocked" | "claim_wait" | "claim_die" | "held" | "claim_contended" | "clear";
  policy: ArbitrationPolicy;
  /** The change's own live claims. */
  claims: Array<{ key: string; firm: boolean; source: string; seq: Seq; expires_at: string }>;
  /** Senior changes holding keys this change needs: wait for them (wound-wait) or retreat (wait-die). */
  waits: Array<ClaimHolder & { outcome: "wait" | "die" }>;
  /** Junior changes holding keys this change needs: they must yield. */
  contended: ClaimHolder[];
  open_errors: Diagnostic[];
  held_by: string[];
};

const AGENT_KINDS = new Set<EventKind>([
  "intent",
  "edit",
  "checkpoint",
  "claim",
  "release",
  "negotiate.propose",
  "negotiate.accept",
  "negotiate.reject",
  "negotiate.counter",
  "negotiate.escalate",
  "message",
]);
// `checkpoint` from the system = an observed push to the change's fork (Artifacts event).
const SYSTEM_KINDS = new Set<EventKind>(["land", "revert", "release", "checkpoint", "message"]);
const PAUSABLE = new Set<EventKind>(["edit", "claim", "checkpoint"]);
const NEGOTIATION_REPLIES = new Set<EventKind>(["negotiate.accept", "negotiate.reject", "negotiate.counter"]);
const STRONG: WriteKind[] = ["deleted", "signature"];
/** Verdict diagnostics that tell a change about another change's write (spec §6.1 told). */
const TELLS = new Set(["stale_assumption", "stale_read"]);

const uniq = <T>(xs: Iterable<T>) => [...new Set(xs)];
const opt = <K extends string, V>(k: K, v: V | null | undefined) => (v === null || v === undefined ? {} : ({ [k]: v } as { [P in K]: V }));

export class SqlCoordinator {
  private cfg: CoordinatorConfig;
  /** Sessions whose inbox gained items since the last takeDirty() (for WebSocket pushes). */
  private dirty = new Set<string>();

  constructor(
    private readonly sql: Sql,
    private readonly now: () => number = () => Date.now(),
  ) {
    migrate(sql);
    const c = one<{ v: string }>(sql, `SELECT v FROM meta WHERE k = 'config'`);
    if (!c) throw new WcpProtocolError("repo_not_found", "repository is not initialized");
    this.cfg = JSON.parse(c.v) as CoordinatorConfig;
    if (one(sql, `SELECT 1 AS x FROM meta WHERE k = 'history_backfill'`)) this.backfillHistory();
  }

  /**
   * v6 migration: index the history records already in the log (spec §9.7), once, in seq order.
   * Afterwards every appended record indexes itself.
   */
  private backfillHistory(): void {
    for (let after = 0; ; ) {
      const page = all<{ seq: number; record: string }>(this.sql, `SELECT seq, record FROM events WHERE seq > ? ORDER BY seq LIMIT 500`, after);
      if (!page.length) break;
      for (const r of page) this.indexHistory(JSON.parse(r.record) as EventRecord);
      after = page[page.length - 1]!.seq;
    }
    run(this.sql, `DELETE FROM meta WHERE k = 'history_backfill'`);
  }

  /** Index one appended record's history rows (spec §9.7). */
  private indexHistory(rec: EventRecord): void {
    const rows = historyRows(rec, {
      record: (n) => this.record(n),
      land: (seq, opId) => {
        const at = seq !== undefined ? seq : one<{ seq: number }>(this.sql, `SELECT seq FROM ops WHERE op_id = ? AND kind = 'land'`, opId ?? null)?.seq;
        const r = at === undefined ? undefined : this.record(at);
        return r?.kind === "land" && r.status === "accepted" ? r : undefined;
      },
      editKeys: (change, upTo) =>
        all<{ key: string }>(
          this.sql,
          `SELECT DISTINCT w.key AS key FROM event_writes w JOIN events e ON e.seq = w.seq WHERE w.change_id = ? AND w.seq <= ? AND e.kind = 'edit'`,
          change,
          upTo,
        ).map((r) => r.key),
    });
    for (const h of rows) run(this.sql, `INSERT OR IGNORE INTO key_history (key, seq, kind, at) VALUES (?, ?, ?, ?)`, h.key, h.seq, h.kind, h.at);
  }

  /** SQL condition (and its bindings) for "key is in one of these scopes" (exact keys + prefix ranges). */
  private static scopeSql(scopes: Array<{ exact: string[]; prefixes: string[] }>): { sql: string; args: string[] } {
    const exact = uniq(scopes.flatMap((s) => s.exact));
    const prefixes = uniq(scopes.flatMap((s) => s.prefixes));
    const parts: string[] = [];
    const args: string[] = [];
    if (exact.length) {
      parts.push(`key IN (${exact.map(() => "?").join(", ")})`);
      args.push(...exact);
    }
    for (const p of prefixes) {
      const [lo, hi] = prefixRange(p);
      parts.push(`(key >= ? AND key < ?)`);
      args.push(lo, hi);
    }
    return { sql: parts.length ? `(${parts.join(" OR ")})` : "0", args };
  }

  get config(): CoordinatorConfig {
    return this.cfg;
  }

  /** Create (or keep) the repo's configuration. Returns true when it was newly created. */
  static init(sql: Sql, o: CoordinatorInit | CoordinatorConfig): boolean {
    migrate(sql);
    if (one(sql, `SELECT v FROM meta WHERE k = 'config'`)) return false;
    run(sql, `INSERT INTO meta (k, v) VALUES ('config', ?)`, JSON.stringify(configFrom(o)));
    return true;
  }

  static initialized(sql: Sql): boolean {
    // A read never creates the schema: an erased (or never created) repo stays empty storage.
    if (!one(sql, `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'meta'`)) return false;
    migrate(sql);
    return Boolean(one(sql, `SELECT v FROM meta WHERE k = 'config'`));
  }

  get repo(): string {
    return this.config.repo;
  }
  get policy(): ArbitrationPolicy {
    return this.config.policy;
  }
  /** Per-repo, recorded in the config at init (so replay is exact): `hold` unless the repo opted in. */
  get conflicts(): ConflictMode {
    return conflictModeOf(this.config.conflicts);
  }
  get escalation(): EscalationPolicy {
    return this.config.escalation ?? "auto";
  }
  /** Repo enforcement from the journaled config; absent means advise. */
  get enforcement(): EnforcementMode {
    return enforcementModeOf(this.config.enforcement);
  }
  private get claimTtl(): number {
    return this.config.claim_ttl_ms;
  }
  private get claimsPolicy(): ClaimsPolicy | undefined {
    return this.config.claims;
  }
  /** Default lease/TTL of a soft claim: lease_ms under the claims policy, else claim_ttl_ms. */
  private get softTtl(): number {
    return this.claimsPolicy?.lease_ms ?? this.claimTtl;
  }

  /** Current repo policy (spec §7.2, §7.6, §7.5). */
  repoPolicy(): RepoPolicy {
    return { arbitration: this.policy, escalation: this.escalation, ...(this.claimsPolicy ? { claims: { ...this.claimsPolicy } } : {}) };
  }

  /**
   * Operator: apply the claims policy (spec §7.5; journal op `policy`). This is how a repo
   * created before the policy switches to leases; existing claims keep their expiry.
   */
  setPolicy(p: { claims: ClaimsPolicy }): RepoPolicy {
    const err = claimsPolicyError(p?.claims);
    if (err) throw new WcpProtocolError("invalid_message", err, { issues: [{ path: "/claims", message: err }] });
    this.cfg = { ...this.cfg, claims: { lease_ms: p.claims.lease_ms, firm_max_ms: p.claims.firm_max_ms } };
    run(this.sql, `UPDATE meta SET v = ? WHERE k = 'config'`, JSON.stringify(this.cfg));
    return this.repoPolicy();
  }

  /** Renew the change's claims after activity (spec §7.5): soft leases only, under the policy. */
  private renew(changeId: string, now: number): void {
    const firm = this.claimsPolicy ? ` AND firm = 0` : ``;
    run(this.sql, `UPDATE claims SET expires_at = MAX(expires_at, ?) WHERE change_id = ? AND source != 'predicted'${firm}`, now + this.softTtl, changeId);
  }

  /** Expiry for a new claim (spec §7.5). */
  private claimExpiry(kind: "edit" | "claim", p: Record<string, unknown>, now: number): number {
    const ttl = typeof p.ttl_ms === "number" ? p.ttl_ms : undefined;
    const cp = this.claimsPolicy;
    if (!cp) return now + (kind === "claim" && ttl !== undefined ? ttl : this.claimTtl);
    if (kind === "edit") return now + cp.lease_ms;
    if (p.source === "predicted") return now + (ttl ?? this.claimTtl);
    if (p.firm) return now + Math.min(ttl ?? cp.firm_max_ms, cp.firm_max_ms);
    return now + cp.lease_ms;
  }

  /** Release on exit (spec §7.5): the change's last live session ended. */
  private releaseOnExit(changeId: string, reason: string): EventRecord | undefined {
    if (!this.claimsPolicy || one(this.sql, `SELECT 1 AS x FROM sessions WHERE change_id = ? LIMIT 1`, changeId)) return undefined;
    const keys = all<{ key: string }>(this.sql, `SELECT key FROM claims WHERE change_id = ? AND source != 'predicted' ORDER BY ord`, changeId).map((r) => r.key);
    if (!keys.length) return undefined;
    run(this.sql, `DELETE FROM claims WHERE change_id = ? AND source != 'predicted'`, changeId);
    const c = this.getChange(changeId)!;
    return this.append({
      kind: "release",
      actor: { type: "system", id: "coordinator" },
      draft: { kind: "release", base_seq: this.head, payload: { keys, reason } },
      diagnostics: [],
      status: "accepted",
      agent: c.agent,
      change: c.id,
      ...(c.task ? { task: c.task } : {}),
    });
  }
  private get sessionTtl(): number {
    return this.config.session_ttl_ms;
  }
  private get limits() {
    return this.config.limits;
  }

  get head(): Seq {
    return one<{ h: number | null }>(this.sql, `SELECT MAX(seq) AS h FROM events`)?.h ?? 0;
  }

  takeDirty(): string[] {
    const d = [...this.dirty];
    this.dirty.clear();
    return d;
  }

  // ---------------------------------------------------------------- counters

  private counter(name: string): number {
    const r = one<{ v: string }>(this.sql, `SELECT v FROM meta WHERE k = ?`, name);
    const n = (r ? Number(r.v) : 0) + 1;
    run(this.sql, `INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, name, String(n));
    return n;
  }
  private ord(): number {
    return this.counter("ord");
  }

  // ---------------------------------------------------------------- row mapping

  private toSession(r: SessionRow): Session {
    return {
      id: r.id,
      agent: r.agent,
      harness: r.harness,
      change: r.change_id,
      ...opt("task", r.task),
      capabilities: JSON.parse(r.capabilities) as Capabilities,
      delivered_through: r.delivered_through,
      ...opt("paused_by", r.paused_by),
      last_seen: r.last_seen,
    };
  }

  private getSession(id: string): Session | undefined {
    const r = one<SessionRow>(this.sql, `SELECT * FROM sessions WHERE id = ?`, id);
    return r ? this.toSession(r) : undefined;
  }

  private allSessions(): Session[] {
    return all<SessionRow>(this.sql, `SELECT * FROM sessions ORDER BY ord`).map((r) => this.toSession(r));
  }

  private toClaim(r: ClaimRow): Claim {
    return {
      ord: r.ord,
      change: r.change_id,
      agent: r.agent,
      ...opt("task", r.task),
      key: r.key,
      firm: r.firm === 1,
      source: r.source,
      seq: r.seq,
      expires_at: r.expires_at,
      shared: JSON.parse(r.shared) as string[],
    };
  }

  private getChange(id: string | undefined): ChangeRow | undefined {
    if (id === undefined) return undefined;
    return one<ChangeRow>(this.sql, `SELECT * FROM changes WHERE id = ?`, id);
  }

  private setDelivered(s: Session, seq: Seq): void {
    s.delivered_through = seq;
    run(this.sql, `UPDATE sessions SET delivered_through = ? WHERE id = ?`, seq, s.id);
  }

  private inboxOf(sid: string): InboxItem[] {
    return all<{ item: string }>(this.sql, `SELECT item FROM inbox WHERE session = ? ORDER BY id`, sid).map((r) => JSON.parse(r.item) as InboxItem);
  }

  // Open errors belong to the change, not to a session (spec §6.5).
  private openRows(changeId: string): Array<{ key: string; origin: OpenOrigin; seq: number; diagnostic: Diagnostic }> {
    return all<{ key: string; origin: OpenOrigin; seq: number; diagnostic: string }>(
      this.sql,
      `SELECT key, origin, seq, diagnostic FROM change_errors WHERE change_id = ? ORDER BY ord`,
      changeId,
    ).map((r) => ({ ...r, diagnostic: JSON.parse(r.diagnostic) as Diagnostic }));
  }
  private openOf(changeId: string): Diagnostic[] {
    return this.openRows(changeId).map((r) => r.diagnostic);
  }

  /**
   * Map.set semantics: an existing key keeps its position, its value is replaced — except that an
   * origin whose code is in the workspace (commit, contract) is never turned into one whose code is
   * not (check, push) (§6.5). Origins are informational: no release clears any of them (#17).
   */
  private openSet(changeId: string, d: Diagnostic, origin: OpenOrigin, seq: Seq): void {
    const prev = one<{ origin: OpenOrigin }>(this.sql, `SELECT origin FROM change_errors WHERE change_id = ? AND key = ?`, changeId, d.symbol)?.origin;
    if (prev && !NOT_IN_WORKSPACE.includes(prev) && NOT_IN_WORKSPACE.includes(origin)) origin = prev;
    run(
      this.sql,
      `INSERT INTO change_errors (change_id, key, ord, origin, seq, diagnostic) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(change_id, key) DO UPDATE SET origin = excluded.origin, seq = excluded.seq, diagnostic = excluded.diagnostic`,
      changeId,
      d.symbol,
      this.ord(),
      origin,
      seq,
      JSON.stringify(d),
    );
  }
  private openDelete(changeId: string, key: string): void {
    run(this.sql, `DELETE FROM change_errors WHERE change_id = ? AND key = ?`, changeId, key);
  }
  private openClear(changeId: string): void {
    run(this.sql, `DELETE FROM change_errors WHERE change_id = ?`, changeId);
  }

  private dropSession(sid: string): void {
    run(this.sql, `DELETE FROM sessions WHERE id = ?`, sid);
    run(this.sql, `DELETE FROM session_noted WHERE session = ?`, sid);
    run(this.sql, `DELETE FROM inbox WHERE session = ?`, sid);
    run(this.sql, `DELETE FROM idempotency WHERE session = ?`, sid);
  }

  // ---------------------------------------------------------------- sessions

  hello(h: Hello): Welcome {
    const v = validate<Hello>("Hello", h);
    if (!v.ok) throw new WcpProtocolError("invalid_message", "invalid hello", { issues: v.issues });
    const major = /^wcp\/(\d+)\./.exec(h.protocol)?.[1];
    if (major !== WCP_VERSION.split(".")[0])
      throw new WcpProtocolError("unsupported_version", `server speaks wcp/${WCP_VERSION}`, { supported: [`wcp/${WCP_VERSION}`] });

    const now = this.now();
    if (h.resume_session) {
      const s = this.getSession(h.resume_session);
      if (!s || s.agent !== h.agent.id) throw new WcpProtocolError("session_expired", "session cannot be resumed");
      s.last_seen = now;
      s.capabilities = h.capabilities;
      run(this.sql, `UPDATE sessions SET last_seen = ?, capabilities = ? WHERE id = ?`, now, JSON.stringify(h.capabilities), s.id);
      return this.welcome(s);
    }

    const changeId = h.change ?? `${h.agent.id}/${h.task?.id ?? "adhoc"}`;
    let change = this.getChange(changeId);
    // A change belongs to the agent whose hello created it (spec §8.2, #17).
    if (change && change.agent !== h.agent.id) throw changeOwnedError(changeId);
    if (!change) {
      run(
        this.sql,
        `INSERT INTO changes (id, ord, agent, task, priority, birth, landed, approved) VALUES (?, ?, ?, ?, ?, NULL, 0, 0)`,
        changeId,
        this.ord(),
        h.agent.id,
        h.task?.id ?? null,
        h.task?.priority ?? 0,
      );
      change = this.getChange(changeId)!;
    }
    const n = this.counter("session_counter");
    const s: Session = {
      id: `s${n}`,
      agent: h.agent.id,
      harness: h.agent.harness,
      change: changeId,
      capabilities: h.capabilities,
      delivered_through: 0,
      last_seen: now,
      ...opt("task", change.task),
    };
    run(
      this.sql,
      `INSERT INTO sessions (id, ord, agent, harness, change_id, task, capabilities, delivered_through, next_inbox_id, paused_by, last_seen)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, NULL, ?)`,
      s.id,
      n,
      s.agent,
      s.harness,
      s.change,
      s.task ?? null,
      JSON.stringify(s.capabilities),
      now,
    );
    this.append({
      kind: "join",
      actor: { type: "agent", id: s.agent, harness: s.harness },
      session: s,
      draft: { kind: "join", base_seq: this.head, payload: { harness: s.harness, level: h.capabilities.level } },
      diagnostics: [],
      status: "accepted",
    });
    // A new session of a change inherits what the change still owes (spec §8.4).
    for (const d of this.dues(s)) this.push(s, { seq: d.seq, kind: "negotiation", record: d.record });
    // ... and its open errors (spec §6.5): a reconnect does not reset them, so say why.
    for (const r of this.openRows(changeId)) this.push(s, { seq: r.seq, kind: "diagnostic", diagnostic: r.diagnostic });
    this.setDelivered(s, this.head);
    return this.welcome(s);
  }

  private welcome(s: Session): Welcome {
    return {
      type: "welcome",
      protocol: `wcp/${WCP_VERSION}`,
      session: s.id,
      repo: this.repo,
      head_seq: this.head,
      delivered_through: s.delivered_through,
      heartbeat_interval_ms: this.config.heartbeat_interval_ms,
      session_ttl_ms: this.sessionTtl,
      claim_ttl_ms: this.softTtl,
      policy: this.repoPolicy(),
      limits: this.limits,
    };
  }

  /**
   * Resolve a live session and mark it seen. `owner` is the agent id bound to the caller's
   * token (spec §3); a session of another agent is `403 forbidden`.
   */
  private session(id: string, owner?: string): Session {
    const s = this.getSession(id);
    if (!s) throw new WcpProtocolError("session_expired", `unknown or expired session ${id}`);
    if (owner !== undefined && s.agent !== owner) throw new WcpProtocolError("forbidden", `session ${id} belongs to another agent`);
    s.last_seen = this.now();
    run(this.sql, `UPDATE sessions SET last_seen = ? WHERE id = ?`, s.last_seen, s.id);
    return s;
  }

  /** Owner of a session, for gateway-side checks (undefined when unknown/expired). */
  sessionAgent(id: string): string | undefined {
    return this.getSession(id)?.agent;
  }

  heartbeat(sid: string, owner?: string): HeartbeatAck {
    const s = this.session(sid, owner);
    this.renew(s.change, this.now());
    const pending = one<{ n: number }>(this.sql, `SELECT COUNT(*) AS n FROM inbox WHERE session = ?`, s.id)!.n;
    return {
      type: "heartbeat.ack",
      head_seq: this.head,
      inbox_pending: pending,
      session_expires_at: new Date(s.last_seen + this.sessionTtl).toISOString(),
    };
  }

  bye(sid: string, reason?: string, owner?: string): void {
    const s = this.session(sid, owner);
    this.dropSession(sid);
    this.append({
      kind: "leave",
      actor: { type: "agent", id: s.agent, harness: s.harness },
      session: s,
      draft: { kind: "leave", base_seq: this.head, payload: { harness: s.harness, level: s.capabilities.level }, ...(reason ? { intent: reason } : {}) },
      diagnostics: [],
      status: "accepted",
    });
    this.releaseOnExit(s.change, "session_ended");
  }

  // ---------------------------------------------------------------- submit

  /**
   * Submit an event. With `idempotencyKey`, a repeated key within the same session returns
   * the original verdict and appends nothing (spec §2.1).
   */
  submit(sid: string, msg: Submit, opts: { owner?: string; idempotencyKey?: string } = {}): Verdict {
    if (opts.idempotencyKey !== undefined) {
      const prior = one<{ verdict: string }>(this.sql, `SELECT verdict FROM idempotency WHERE session = ? AND key = ?`, sid, opts.idempotencyKey);
      if (prior) return JSON.parse(prior.verdict) as Verdict;
    }
    const v = validate<Submit>("Submit", msg);
    if (!v.ok) throw new WcpProtocolError("invalid_message", "invalid submit", { issues: v.issues });
    const s = this.session(sid, opts.owner);
    if (msg.inbox_ack !== undefined) this.ack(s, msg.inbox_ack);
    const e = msg.event;
    if (!AGENT_KINDS.has(e.kind)) throw new WcpProtocolError("forbidden", `agents may not submit ${e.kind}`);
    if (e.change !== undefined && e.change !== s.change)
      throw new WcpProtocolError("invalid_message", `event.change ${e.change} does not match session change ${s.change}`);
    if (e.task !== undefined && e.task !== s.task) throw new WcpProtocolError("invalid_message", `event.task ${e.task} does not match session task`);
    if (e.base_seq > s.delivered_through)
      throw new WcpProtocolError("base_ahead", `base_seq ${e.base_seq} > delivered_through ${s.delivered_through}`, {
        delivered_through: s.delivered_through,
      });
    this.checkLimits(e);
    this.checkReferences(s, e);

    const diagnostics = this.evaluate(s, e);
    const reject = diagnostics.some((d) => d.severity === "error");
    const actor: Actor = { type: "agent", id: s.agent, harness: s.harness };
    // §6.6: info notes on keys reverted lately, on the verdict only (the record keeps the validation diagnostics).
    const notes = e.kind === "edit" && !diagnostics.some((d) => d.code === "agent_paused") ? this.revertNotes(s, e.writes ?? []) : [];

    let out: Verdict;
    if (msg.mode === "check" && !reject) {
      out = this.verdict(s, "accept", "check", null, [...diagnostics, ...notes]);
    } else {
      // An accepted edit records the unlanded neighbor changes it relies on (§6.7): an annotation, it decides nothing.
      const depends_on = !reject && e.kind === "edit" ? this.dependsOn(s, e) : [];
      const rec = this.append({ kind: e.kind, actor, session: s, draft: e, diagnostics, status: reject ? "rejected" : "accepted", mode: msg.mode, depends_on });
      for (const d of diagnostics) if (TELLS.has(d.code) && d.symbol) this.tell(s.change, d.symbol, d.caused_by_seq);
      if (reject) {
        // A claim_wait is a wait for the holder, not an open error (§6.5, #18).
        for (const d of diagnostics) if (d.severity === "error" && !NOT_OPENED.has(d.code)) this.openSet(s.change, d, msg.mode, rec.seq);
        // A check only asks; the owner hears of a conflict when an edit is actually submitted (§8.4, #18).
        if (this.conflicts === "continue" && msg.mode !== "check") for (const d of diagnostics) if (ownedElsewhere(d, s.agent)) this.notifyOwner(d, s.agent, e.kind);
      } else {
        this.applyAccepted(rec, s);
      }
      out = this.verdict(s, reject ? "reject" : "accept", msg.mode, rec.seq, [...diagnostics, ...notes], rec.summary);
    }
    if (opts.idempotencyKey !== undefined)
      run(this.sql, `INSERT OR REPLACE INTO idempotency (session, key, at, verdict) VALUES (?, ?, ?, ?)`, sid, opts.idempotencyKey, this.now(), JSON.stringify(out));
    return out;
  }

  /**
   * `previously_reverted` notes (spec §6.6): per edited key, the newest revert of the last 30 days
   * whose keys cover it, at most once per key per session. Index lookups inside this submit.
   */
  private revertNotes(s: Session, writes: Write[]): Diagnostic[] {
    const now = this.now();
    const floor = now - NOTE_WINDOW_DAYS * DAY_MS;
    if (!writes.length || !one(this.sql, `SELECT 1 AS x FROM key_history WHERE kind = 'revert' AND at >= ? LIMIT 1`, floor)) return [];
    const out: Diagnostic[] = [];
    for (const key of uniq(writes.map((w) => w.key))) {
      if (one(this.sql, `SELECT 1 AS x FROM session_noted WHERE session = ? AND key = ?`, s.id, key)) continue;
      const scope = SqlCoordinator.scopeSql([keyScope(key)]);
      const hit = one<{ seq: number }>(this.sql, `SELECT seq FROM key_history WHERE kind = 'revert' AND at >= ? AND ${scope.sql} ORDER BY seq DESC LIMIT 1`, floor, ...scope.args);
      if (!hit) continue;
      run(this.sql, `INSERT OR IGNORE INTO session_noted (session, key) VALUES (?, ?)`, s.id, key);
      out.push(revertNote(key, this.record(hit.seq)!, now));
    }
    return out;
  }

  private verdict(s: Session, verdict: "accept" | "reject", mode: "check" | "commit", seq: Seq | null, diagnostics: Diagnostic[], summary?: string): Verdict {
    this.setDelivered(s, this.head);
    const inbox = this.inboxOf(s.id);
    const context = renderContext(diagnostics, inbox);
    return {
      type: "verdict",
      verdict,
      mode,
      seq,
      head_seq: this.head,
      diagnostics,
      inbox,
      delivered_through: s.delivered_through,
      ...(summary ? { summary } : {}),
      ...(context ? { context } : {}),
    };
  }

  private checkLimits(e: EventDraft): void {
    const keys = (e.reads?.length ?? 0) + (e.writes?.length ?? 0);
    if (keys > this.limits.max_keys) throw new WcpProtocolError("payload_too_large", `${keys} keys > ${this.limits.max_keys}`);
    if (e.diff && new TextEncoder().encode(e.diff).length > this.limits.max_diff_bytes)
      throw new WcpProtocolError("payload_too_large", `diff larger than ${this.limits.max_diff_bytes} bytes`);
  }

  private record(seq: Seq): EventRecord | undefined {
    if (!Number.isInteger(seq)) return undefined;
    const r = one<{ record: string }>(this.sql, `SELECT record FROM events WHERE seq = ?`, seq);
    return r ? (JSON.parse(r.record) as EventRecord) : undefined;
  }

  /** Who a negotiation record is addressed to. */
  private addressee(r: EventRecord): { agent?: string; change?: string } {
    if (r.kind === "negotiate.escalate") {
      const t = this.escalationTarget(r.change!, (r.payload?.with as { agent?: string; change?: string }) ?? {});
      return t ? { change: t } : {};
    }
    return addresseeOf(r, (n) => this.record(n));
  }

  // ---------------------------------------------------------------- merged groups (§7.6)

  /** Lead change of `id`'s merged group (itself when not merged). */
  group(id: string): string {
    return this.getChange(id)?.merged_into ?? id;
  }

  private sameGroup(a: string | undefined | null, b: string | undefined | null): boolean {
    return a !== undefined && a !== null && b !== undefined && b !== null && this.group(a) === this.group(b);
  }

  /** Alternatives (spec §7.7): distinct changes of the same task (best-of-N candidates). */
  private alternatives(a: string | undefined | null, b: string | undefined | null): boolean {
    if (a === undefined || a === null || b === undefined || b === null || a === b) return false;
    const ta = this.getChange(a)?.task;
    return ta !== undefined && ta !== null && ta === this.getChange(b)?.task;
  }

  private members(lead: string): ChangeRow[] {
    return all<ChangeRow>(this.sql, `SELECT * FROM changes WHERE COALESCE(merged_into, id) = ? ORDER BY ord`, lead);
  }

  /** `with.change`, else the newest unlanded change of `with.agent` outside `from`'s group. */
  private escalationTarget(from: string, w: { agent?: string; change?: string }): string | undefined {
    if (w.change) return this.getChange(w.change) ? w.change : undefined;
    if (w.agent === undefined) return undefined;
    const cands = all<ChangeRow>(this.sql, `SELECT * FROM changes WHERE agent = ? AND landed = 0 ORDER BY ord`, w.agent).filter((c) => !this.sameGroup(c.id, from));
    return cands.length ? cands[cands.length - 1]!.id : undefined;
  }

  /** Two groups conflict: an open error of `s` cites the target group, or keys overlap. */
  /** Mirrors ReferenceCoordinator.groupsConflict (escalation keys count too, #18). */
  private groupsConflict(s: Session, target: string, keys: SymbolKey[] = []): boolean {
    const lead = this.group(target);
    for (const d of this.openOf(s.change)) {
      const c = this.record(d.caused_by_seq)?.change;
      if (c !== undefined && this.group(c) === lead) return true;
    }
    const now = this.now();
    const theirs = new Set<SymbolKey>();
    for (const m of this.members(lead)) {
      for (const r of all<{ key: string }>(this.sql, `SELECT key FROM change_writes WHERE change_id = ?`, m.id)) theirs.add(r.key);
      for (const r of all<{ key: string }>(this.sql, `SELECT key FROM claims WHERE change_id = ? AND source != 'predicted' AND expires_at > ?`, m.id, now)) theirs.add(r.key);
    }
    if (keys.some((k) => theirs.has(k))) return true;
    for (const m of this.members(this.group(s.change))) {
      for (const r of all<{ key: string }>(this.sql, `SELECT key FROM change_reads WHERE change_id = ?`, m.id)) if (theirs.has(r.key)) return true;
      for (const r of all<{ key: string }>(this.sql, `SELECT key FROM change_writes WHERE change_id = ?`, m.id)) if (theirs.has(r.key)) return true;
    }
    return false;
  }

  private checkEscalation(s: Session, w: { agent?: string; change?: string }, keys: SymbolKey[] = []): string {
    const own = this.getChange(s.change)!;
    const target = this.escalationTarget(s.change, w);
    if (!target) throw new WcpProtocolError("invalid_reference", "unknown escalation target (no unlanded change of that agent)", { with: w });
    const t = this.getChange(target)!;
    if (this.sameGroup(target, s.change)) throw new WcpProtocolError("invalid_reference", `${target} is already merged with ${s.change}`);
    if (t.landed || own.landed) throw new WcpProtocolError("invalid_reference", "a landed change cannot be merged");
    if (!this.groupsConflict(s, target, keys))
      throw new WcpProtocolError("invalid_reference", `nothing to escalate: ${s.change} and ${target} do not conflict`, { change: target });
    return target;
  }

  private knownTarget(to: { agent?: string; change?: string }): boolean {
    if (to.change) return Boolean(this.getChange(to.change));
    if (to.agent === undefined) return false;
    return Boolean(one(this.sql, `SELECT 1 AS x FROM changes WHERE agent = ? LIMIT 1`, to.agent));
  }

  private checkReferences(s: Session, e: EventDraft): void {
    const p = e.payload ?? {};
    if (e.kind === "negotiate.propose" || e.kind === "message") {
      const to = p.to as { agent?: string; change?: string };
      if (!this.knownTarget(to)) throw new WcpProtocolError("invalid_reference", "unknown negotiation/message target", { to });
    }
    if (e.kind === "negotiate.escalate")
      this.checkEscalation(s, (p.with as { agent?: string; change?: string }) ?? {}, Array.isArray(p.keys) ? p.keys.filter((k): k is string => typeof k === "string") : []);
    if (NEGOTIATION_REPLIES.has(e.kind)) {
      const parent = this.record(Number(p.reply_to));
      if (!parent || parent.status !== "accepted" || (parent.kind !== "negotiate.propose" && parent.kind !== "negotiate.counter"))
        throw new WcpProtocolError("invalid_reference", `reply_to #${String(p.reply_to)} is not a proposal or counter`);
      const to = this.addressee(parent);
      if (!((to.change && to.change === s.change) || (!to.change && to.agent === s.agent)))
        throw new WcpProtocolError("invalid_reference", `reply_to #${parent.seq} is not addressed to this session`);
    }
  }

  // ---------------------------------------------------------------- §6 validation

  /** Seniority of a change = seniority of its merged group's lead (spec §7.1, §7.6). */
  private rank(changeId: string): [number, number, string] {
    const lead = this.group(changeId);
    const c = this.getChange(lead);
    return [-(c?.priority ?? 0), c?.birth ?? Number.MAX_SAFE_INTEGER, lead];
  }

  /** true when change a is senior to change b (higher priority, then older birth seq, then id). */
  senior(a: string, b: string): boolean {
    const ra = this.rank(a);
    const rb = this.rank(b);
    for (let i = 0; i < 3; i++) if (ra[i] !== rb[i]) return ra[i]! < rb[i]!;
    return false;
  }

  private claimsOnKey(key: SymbolKey): Claim[] {
    return all<ClaimRow>(this.sql, `SELECT * FROM claims WHERE key = ? ORDER BY ord`, key).map((r) => this.toClaim(r));
  }

  /**
   * Live claims on `key` that `exceptChange` must yield to. Under `block` a claim held by the submitting
   * agent itself is skipped (its other task's change is not a neighbor to be denied by); under `advise` it still counts.
   * Mirrors ReferenceCoordinator.activeClaims.
   */
  private activeClaims(key: SymbolKey, exceptChange: string, agent: string): Claim[] {
    const now = this.now();
    return this.claimsOnKey(key).filter(
      (c) =>
        !this.sameGroup(c.change, exceptChange) &&
        !this.alternatives(c.change, exceptChange) &&
        !c.shared.includes(exceptChange) &&
        !(this.enforcement === "block" && c.agent === agent) &&
        c.expires_at > now,
    );
  }

  /** told(c, k) over c's merged group (spec §6.1), floored at a pre-v4 database's head. */
  private toldOf(change: string, key: SymbolKey): Seq {
    const t = one<{ t: number | null }>(
      this.sql,
      `SELECT MAX(seq) AS t FROM change_told WHERE key = ? AND change_id IN (SELECT id FROM changes WHERE COALESCE(merged_into, id) = ?)`,
      key,
      this.group(change),
    )?.t ?? 0;
    const floor = Number(one<{ v: string }>(this.sql, `SELECT v FROM meta WHERE k = 'told_floor'`)?.v ?? 0);
    return Math.max(t, floor);
  }

  private tell(change: string | undefined | null, key: SymbolKey, seq: Seq | undefined): void {
    if (!change || seq === undefined) return;
    run(
      this.sql,
      `INSERT INTO change_told (change_id, key, seq) VALUES (?, ?, ?) ON CONFLICT (change_id, key) DO UPDATE SET seq = MAX(seq, excluded.seq)`,
      change,
      key,
      seq,
    );
  }

  /**
   * Latest record in U (spec §6.1) for one key: an accepted in-flight `edit` at or below
   * `base` by another unlanded change (not the submitter's group, not an alternative)
   * writing `key`, that the submitter's change was never told about. A checkout never
   * contains another change's unlanded edits, so a base past them (a session that joined
   * later) must not hide them. Mirrors ReferenceCoordinator.unseen.
   */
  private latestU(key: SymbolKey, base: Seq, change: string, where: string): { r: EventRecord; w: Write } | undefined {
    const hit = one<{ seq: number; wkind: WriteKind }>(
      this.sql,
      `SELECT w.seq, w.wkind FROM event_writes w JOIN changes c ON c.id = w.change_id
        WHERE w.key = ? AND w.seq <= ? AND w.seq > ? AND w.committed = 0 AND c.landed = 0
          AND COALESCE(c.merged_into, c.id) != ?
          AND NOT (c.id != ? AND c.task IS NOT NULL AND c.task IS ?) AND ${where}
        ORDER BY w.seq DESC LIMIT 1`,
      key,
      base,
      this.toldOf(change, key),
      this.group(change),
      change,
      this.getChange(change)?.task ?? null,
    );
    if (!hit) return undefined;
    return { r: this.record(hit.seq)!, w: { key, kind: hit.wkind } };
  }

  /** Latest record in W (spec §6.1) writing `key`, restricted by a predicate on the write. */
  private latestW(key: SymbolKey, base: Seq, change: string | undefined, where: string): { r: EventRecord; w: Write } | undefined {
    const hit = one<{ seq: number; wkind: WriteKind }>(
      this.sql,
      // W excludes the submitter's whole merged group (spec §6.1, §7.6) and the in-flight
      // edits of its alternatives, i.e. other changes of the same task (§7.7).
      `SELECT seq, wkind FROM event_writes WHERE key = ? AND seq > ?
         AND (change_id IS NULL OR change_id NOT IN (SELECT id FROM changes WHERE COALESCE(merged_into, id) = ?))
         AND NOT (committed = 0 AND change_id IS NOT NULL AND change_id IS NOT ? AND change_id IN (SELECT id FROM changes WHERE task = ?)) AND ${where}
       ORDER BY seq DESC LIMIT 1`,
      key,
      base,
      change === undefined ? null : this.group(change),
      change ?? null,
      change === undefined ? null : (this.getChange(change)?.task ?? null),
    );
    if (!hit) return undefined;
    return { r: this.record(hit.seq)!, w: { key, kind: hit.wkind } };
  }

  private evaluate(s: Session, e: EventDraft): Diagnostic[] {
    const out: Diagnostic[] = [];
    if (s.paused_by !== undefined && PAUSABLE.has(e.kind)) {
      const pause = this.record(s.paused_by)!;
      out.push({
        severity: "error",
        code: "agent_paused",
        file: "",
        symbol: "",
        message: `Paused by ${pause.actor.id}${pause.payload?.reason ? `: ${String(pause.payload.reason)}` : ""}. Stop and wait for resume.`,
        caused_by_seq: pause.seq,
        caused_by_agent: pause.actor.id,
      });
      return out;
    }
    // A propose/counter whose addressee has no live session is recorded, with a warning (§7.4).
    const ask = answererOf(e, (n) => this.record(n));
    if (ask) {
      const away = this.counterpartAway(ask.to, ask.keys);
      if (away) out.push(away);
      return out;
    }
    // An `intent` that carries reads is a reads amendment (§6.2 R2a): checked like R2, never rejected.
    const amendment = e.kind === "intent" && (e.reads?.length ?? 0) > 0;
    if (e.kind !== "edit" && e.kind !== "claim" && !amendment) return out;
    const writes = e.writes ?? [];
    const cause = (r: EventRecord) => ({
      caused_by_seq: r.seq,
      caused_by_agent: r.agent ?? r.actor.id,
      ...(r.task ? { caused_by_task: r.task } : {}),
    });

    // R2a reads amendment (intent with reads): R2 with every error downgraded to a warning.
    if (amendment) {
      for (const key of uniq(e.reads ?? [])) {
        const strong = this.latestW(key, e.base_seq, s.change, `wkind IN ('deleted', 'signature')`);
        const body = strong ? undefined : this.latestW(key, e.base_seq, s.change, `wkind = 'body'`);
        const hit = strong ?? body;
        if (!hit) continue;
        const who = hit.r.agent ?? hit.r.actor.id;
        out.push({
          severity: "warning",
          code: strong ? "contract_changed" : "stale_read",
          file: fileOf(key),
          symbol: key,
          message: strong
            ? `${who} ${strong.w.kind === "deleted" ? "removed" : "changed the signature of"} ${key} (#${strong.r.seq}) after your base #${e.base_seq}, and your change uses it.`
            : `${key} body changed in #${hit.r.seq} by ${who} after your base #${e.base_seq}; its contract is unchanged.`,
          ...(strong ? { suggestion: amendmentSuggestion(key, strong.r.seq, who, this.conflicts === "continue") } : {}),
          ...cause(hit.r),
        });
      }
      return out;
    }

    // R1 stale overwrite (edit only): a committed (landed/reverted) write since base.
    const r1 = new Set<SymbolKey>();
    if (e.kind === "edit") {
      for (const w of writes) {
        const hit = this.latestW(w.key, e.base_seq, s.change, "committed = 1");
        if (!hit) continue;
        r1.add(w.key);
        out.push({
          severity: "error",
          code: "stale_overwrite",
          file: fileOf(w.key),
          symbol: w.key,
          message: `${w.key} changed on trunk (#${hit.r.seq}, ${hit.r.kind} by ${hit.r.agent ?? hit.r.actor.id}) after your base #${e.base_seq}; this edit would overwrite it.`,
          suggestion: this.conflicts === "continue"
            ? `Keep editing your other tasks, but the commit gate stays closed while this error is open: report it instead of working around it. Do not rebase onto trunk, redo this edit on top of ${hit.r.agent ?? hit.r.actor.id}'s work, or widen your change to absorb it: ${hit.r.agent ?? hit.r.actor.id} owns the conflict and is told about it if it has a live session.`
            : `Rebase onto trunk at or after #${hit.r.seq}, then redo the edit.`,
          ...cause(hit.r),
        });
      }

      // R2 stale assumption / stale read, over W and U (unseen in-flight writes, §6.1).
      for (const key of uniq(e.reads ?? [])) {
        const when = (inW: boolean) => (inW ? `after your base #${e.base_seq}` : UNSEEN_NOTE);
        const strongW = this.latestW(key, e.base_seq, s.change, `wkind IN ('deleted', 'signature')`);
        const strong = strongW ?? this.latestU(key, e.base_seq, s.change, `w.wkind IN ('deleted', 'signature')`);
        if (strong) {
          out.push({
            severity: "error",
            code: "stale_assumption",
            file: fileOf(key),
            symbol: key,
            message: `You use ${key}, whose ${strong.w.kind === "deleted" ? "declaration was removed" : "signature changed"} in #${strong.r.seq} by ${strong.r.agent ?? strong.r.actor.id} ${when(!!strongW)}.`,
            suggestion: this.conflicts === "continue"
              ? `Keep editing your other tasks, but the commit gate stays closed while this error is open: report it instead of working around it. Do not adapt this call site to ${strong.r.agent ?? strong.r.actor.id}'s new ${key} (event #${strong.r.seq}) or adopt their partial work: ${strong.r.agent ?? strong.r.actor.id} owns the conflict.`
              : `Read the new ${key} (event #${strong.r.seq}) and update this call site, or negotiate with ${strong.r.agent ?? strong.r.actor.id}.`,
            ...cause(strong.r),
          });
          continue;
        }
        const bodyW = this.latestW(key, e.base_seq, s.change, `wkind = 'body'`);
        const body = bodyW ?? this.latestU(key, e.base_seq, s.change, `w.wkind = 'body'`);
        if (body)
          out.push({
            severity: "warning",
            code: "stale_read",
            file: fileOf(key),
            symbol: key,
            message: `${key} body changed in #${body.r.seq} by ${body.r.agent ?? body.r.actor.id} ${when(!!bodyW)}; its contract is unchanged.`,
            ...cause(body.r),
          });
      }
    }

    // R3 claim overlap + arbitration (edit and claim).
    const predicted = e.kind === "claim" && e.payload?.source === "predicted";
    for (const w of writes) {
      if (r1.has(w.key)) continue;
      const holders = this.activeClaims(w.key, s.change, s.agent);
      if (!holders.length) continue;
      const real = holders.filter((c) => c.source !== "predicted");
      if (predicted || !real.length) {
        const h = (real[0] ?? holders[0])!;
        out.push({
          severity: "info",
          code: "claim_predicted_overlap",
          file: fileOf(w.key),
          symbol: w.key,
          message: `${w.key} is also ${h.source === "predicted" ? "predicted for" : "claimed by"} ${h.agent} (${h.change}).`,
          caused_by_seq: h.seq,
          caused_by_agent: h.agent,
          ...(h.task ? { caused_by_task: h.task } : {}),
        });
        continue;
      }
      const h = real.reduce((a, c) => (this.senior(c.change, a.change) ? c : a));
      const meSenior = this.senior(s.change, h.change);
      const me = { agent: s.agent, change: s.change };
      const them = { agent: h.agent, change: h.change };
      let outcome: Arbitration["outcome"];
      if (this.policy === "wound-wait") outcome = meSenior ? "wound" : "wait";
      else outcome = meSenior ? "wait" : "die";
      const arbitration: Arbitration = {
        policy: this.policy,
        outcome,
        winner: outcome === "wound" ? me : them,
        loser: outcome === "wound" ? them : me,
        options: outcome === "die" ? ["retreat", "negotiate", "escalate"] : ["retreat", "wait", "negotiate", "escalate"],
      };
      const base = {
        file: fileOf(w.key),
        symbol: w.key,
        caused_by_seq: h.seq,
        caused_by_agent: h.agent,
        ...(h.task ? { caused_by_task: h.task } : {}),
        arbitration,
      };
      if (outcome === "wound") {
        out.push({
          ...base,
          severity: "info",
          code: "claim_contended",
          message: `${w.key} was claimed by ${h.agent} (${h.change}); your task has precedence, so ${h.agent} must yield.`,
        });
      } else if (outcome === "wait") {
        out.push({
          ...base,
          // Block denies edits only. A claim is never refused by enforcement mode; a firm holder still is.
          severity: h.firm || (this.enforcement === "block" && e.kind === "edit") ? "error" : "warning",
          code: "claim_wait",
          message: `${w.key} is ${h.firm ? "firmly claimed" : "being edited"} by ${h.agent} (${h.change}), which has precedence.`,
          suggestion: claimWaitSuggestion(w.key, h.agent, this.conflicts),
        });
      } else {
        out.push({
          ...base,
          severity: "error",
          code: "claim_die",
          message: `${w.key} is held by older change ${h.change} (${h.agent}); under wait-die the younger change retreats.`,
          suggestion: `Retreat from ${w.key} (rework without it) or negotiate with ${h.agent}.`,
        });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- dependencies (§6.7)

  /** Mirrors ReferenceCoordinator.dependsOn: the unlanded neighbor changes an accepted edit relies on. */
  private dependsOn(s: Session, e: EventDraft): DependencyRef[] {
    return collectDependsOn(uniq(e.reads ?? []), e.writes ?? [], (key) => {
      const out: Array<{ change: string; agent: string; task?: string; kind: WriteKind; seq: Seq }> = [];
      const rows = all<ChangeRow & { wkind: WriteKind }>(
        this.sql,
        `SELECT c.id, c.agent, c.task, c.priority, c.birth, c.landed, c.approved, c.merged_into, w.wkind AS wkind
           FROM change_writes w JOIN changes c ON c.id = w.change_id WHERE w.key = ? ORDER BY c.ord`,
        key,
      );
      for (const d of rows) {
        if (d.id === s.change || d.landed || this.sameGroup(d.id, s.change) || this.alternatives(d.id, s.change)) continue;
        const seq = one<{ s: number | null }>(this.sql, `SELECT MAX(seq) AS s FROM event_writes WHERE change_id = ? AND key = ? AND committed = 0`, d.id, key)?.s ?? null;
        if (seq === null || this.abandonedAt(d.id) !== undefined) continue;
        out.push({ change: d.id, agent: d.agent, ...(d.task ? { task: d.task } : {}), kind: d.wkind, seq });
      }
      return out;
    });
  }

  /**
   * The record that abandoned change `id` (spec §6.7): a system `release` with reason `abandoned`
   * and no keys, or the landing of one of its alternatives (§7.7). Mirrors the reference.
   */
  private abandonedAt(id: string): Seq | undefined {
    const c = this.getChange(id);
    if (!c || c.landed) return undefined;
    const r = one<{ s: number | null }>(
      this.sql,
      `SELECT MIN(seq) AS s FROM events WHERE status = 'accepted' AND (
         (kind = 'release' AND change_id = ? AND actor_type = 'system'
           AND json_extract(record, '$.payload.reason') = 'abandoned' AND json_type(record, '$.payload.keys') IS NULL)
         OR (kind = 'land' AND ? IS NOT NULL AND change_id IS NOT ? AND change_id IN (SELECT id FROM changes WHERE task = ?)))`,
      id,
      c.task,
      id,
      c.task,
    )?.s;
    return r === null || r === undefined ? undefined : r;
  }

  private depState(id: string): { status: DependencyState; status_seq?: Seq } {
    if (this.getChange(id)?.landed) {
      const land = one<{ seq: number }>(this.sql, `SELECT seq FROM events WHERE change_id = ? AND kind = 'land' AND status = 'accepted' ORDER BY seq LIMIT 1`, id);
      return { status: "landed", ...(land ? { status_seq: land.seq } : {}) };
    }
    const ab = this.abandonedAt(id);
    return ab !== undefined ? { status: "abandoned", status_seq: ab } : { status: "pending" };
  }

  /** The accepted edits of `id` that recorded dependencies, ascending. */
  private depRecords(id: string): EventRecord[] {
    return all<{ record: string }>(
      this.sql,
      `SELECT record FROM events WHERE change_id = ? AND kind = 'edit' AND status = 'accepted' AND json_type(record, '$.depends_on') IS NOT NULL ORDER BY seq`,
      id,
    ).map((r) => JSON.parse(r.record) as EventRecord);
  }

  /** What `change` relies on and whether that holds its landing (spec §6.7, §9.8). Read-only. */
  dependencies(change: string): Dependencies {
    const c = this.getChange(change);
    if (!c) throw new WcpProtocolError("not_found", `unknown change ${change}`);
    return dependenciesOf({
      repo: this.repo,
      change: { id: c.id, agent: c.agent, ...(c.task ? { task: c.task } : {}), landed: Boolean(c.landed) },
      records: (x) => this.depRecords(x),
      state: (x) => this.depState(x),
      sameGroup: (a, b) => this.sameGroup(a, b),
    });
  }

  /**
   * Live claim picture of one change, for a pool that parks and requeues runs (system API, not a WCP message).
   * Read-only. For every key the change wrote or claims, the other changes' live (unexpired, non-predicted) claims:
   *   waits      a senior change holds the key: this change waits (wound-wait `claim_wait`) or retreats (wait-die `claim_die`)
   *   contended  this change is senior: the holder must yield (`claim_contended`)
   * plus the change's open errors and the dependencies holding its landing. `state` is the first that applies of
   * landed, blocked (open errors), claim_wait | claim_die, held, claim_contended, clear.
   */
  claimStatus(change: string): ClaimStatus {
    const c = this.getChange(change);
    if (!c) return { type: "claim.status", repo: this.repo, change, known: false, landed: false, state: "unknown", policy: this.policy, claims: [], waits: [], contended: [], open_errors: [], held_by: [] };
    const now = this.now();
    const group = this.group(change);
    const own = all<ClaimRow>(this.sql, `SELECT * FROM claims WHERE change_id IN (SELECT id FROM changes WHERE COALESCE(merged_into, id) = ?) ORDER BY ord`, group)
      .map((r) => this.toClaim(r))
      .filter((x) => x.expires_at > now);
    const keys = uniq([
      ...all<{ key: string }>(this.sql, `SELECT key FROM change_writes WHERE change_id IN (SELECT id FROM changes WHERE COALESCE(merged_into, id) = ?) ORDER BY ord`, group).map((r) => r.key),
      ...own.map((x) => x.key),
    ]);
    const waits: ClaimStatus["waits"] = [];
    const contended: ClaimStatus["contended"] = [];
    if (!c.landed) {
      for (const key of keys) {
        for (const h of this.activeClaims(key, change, c.agent)) {
          if (h.source === "predicted") continue;
          const entry = { key, change: h.change, agent: h.agent, ...(h.task ? { task: h.task } : {}), firm: h.firm, seq: h.seq, expires_at: new Date(h.expires_at).toISOString() };
          if (this.senior(h.change, change)) waits.push({ ...entry, outcome: this.policy === "wound-wait" ? "wait" : "die" });
          else contended.push(entry);
        }
      }
    }
    const open = this.openOf(change);
    const held = c.landed ? [] : this.dependencies(change).held_by;
    const state: ClaimStatus["state"] = c.landed
      ? "landed"
      : open.length
        ? "blocked"
        : waits.length
          ? this.policy === "wound-wait"
            ? "claim_wait"
            : "claim_die"
          : held.length
            ? "held"
            : contended.length
              ? "claim_contended"
              : "clear";
    return {
      type: "claim.status",
      repo: this.repo,
      change,
      known: true,
      agent: c.agent,
      ...(c.task ? { task: c.task } : {}),
      landed: Boolean(c.landed),
      state,
      policy: this.policy,
      claims: own.map((x) => ({ key: x.key, firm: x.firm, source: x.source, seq: x.seq, expires_at: new Date(x.expires_at).toISOString() })),
      waits,
      contended,
      open_errors: open,
      held_by: held,
    };
  }

  /**
   * A change abandoned by `rec` stops holding the changes that rely on it (spec §6.7); the owner of
   * each is told by a system `message`, appended after `rec`'s own effects. Mirrors the reference.
   */
  private dependencyNotices(rec: EventRecord): void {
    const changes = () => all<ChangeRow>(this.sql, `SELECT * FROM changes ORDER BY ord`);
    const gone =
      rec.kind === "release"
        ? rec.change !== undefined && isAbandonment(rec)
          ? [rec.change]
          : []
        : changes()
            .filter((x) => this.alternatives(x.id, rec.change))
            .map((x) => x.id);
    for (const x of gone) {
      if (!this.getChange(x) || this.abandonedAt(x) !== rec.seq) continue;
      for (const c of changes()) {
        if (c.id === x || c.landed || this.sameGroup(c.id, x) || this.abandonedAt(c.id) !== undefined) continue;
        const entry = mergeDependencies(this.depRecords(c.id)).find((d) => d.change === x);
        if (!entry) continue;
        const msg = this.append({
          kind: "message",
          actor: { type: "system", id: "coordinator" },
          draft: { kind: "message", base_seq: this.head, payload: { to: { change: c.id }, text: abandonedNotice(entry, c.id, entry.keys, rec), intent: "info" } },
          diagnostics: [],
          status: "accepted",
        });
        this.applyAccepted(msg);
      }
    }
  }

  // ---------------------------------------------------------------- append + effects

  private append(a: {
    kind: EventKind;
    actor: Actor;
    session?: Session;
    draft: EventDraft;
    diagnostics: Diagnostic[];
    status: "accepted" | "rejected";
    mode?: "check" | "commit";
    agent?: string;
    change?: string;
    task?: string;
    /** Accepted edits only: the unlanded changes it relies on (§6.7). Empty = the field is left out. */
    depends_on?: DependencyRef[];
  }): EventRecord {
    const d = a.draft;
    const writes = d.writes ?? [];
    const reads = uniq(d.reads ?? []);
    const agent = a.session?.agent ?? a.agent;
    const change = a.session?.change ?? a.change ?? d.change;
    const task = a.session?.task ?? a.task ?? d.task;
    const files = uniq([...(d.files ?? []), ...writes.map((w) => fileOf(w.key))]);
    const draftRecord = {
      kind: a.kind,
      status: a.status,
      actor: a.actor,
      writes,
      ...(agent ? { agent } : {}),
      ...(d.intent ? { intent: d.intent } : {}),
      ...(d.payload ? { payload: d.payload } : {}),
      ...(change ? { change } : {}),
      ...(d.summary_hint ? { summary_hint: d.summary_hint } : {}),
    };
    // ts is non-decreasing in seq even if the clock steps back (spec §5.1).
    const last = Number(one<{ v: string }>(this.sql, `SELECT v FROM meta WHERE k = 'last_ts'`)?.v ?? 0);
    const t = Math.max(this.now(), last);
    run(this.sql, `INSERT INTO meta (k, v) VALUES ('last_ts', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, String(t));
    const rec: EventRecord = {
      seq: this.head + 1,
      repo: this.repo,
      status: a.status,
      kind: a.kind,
      ts: new Date(t).toISOString(),
      actor: a.actor,
      ...(agent ? { agent } : {}),
      ...(task ? { task } : {}),
      ...(change ? { change } : {}),
      ...(a.session ? { session: a.session.id } : {}),
      base_seq: d.base_seq,
      ...(a.mode ? { mode: a.mode } : {}),
      files,
      reads,
      writes,
      ...(d.diff !== undefined ? { diff: d.diff } : {}),
      ...(d.intent ? { intent: d.intent } : {}),
      summary: summarize(draftRecord),
      diagnostics: a.diagnostics,
      ...(d.payload ? { payload: d.payload } : {}),
      ...(d.tool ? { tool: d.tool } : {}),
      ...(d.transcript ? { transcript: d.transcript } : {}),
      // Stamped by the coordinator, never copied from the draft (a client cannot forge a dependency).
      ...(a.depends_on?.length ? { depends_on: a.depends_on } : {}),
    };
    run(
      this.sql,
      `INSERT INTO events (seq, kind, status, ts, actor_type, actor_id, agent, change_id, task, session, record) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      rec.seq,
      rec.kind,
      rec.status,
      rec.ts,
      rec.actor.type,
      rec.actor.id,
      rec.agent,
      rec.change,
      rec.task,
      rec.session,
      JSON.stringify(rec),
    );
    if (rec.status === "accepted" && (rec.kind === "edit" || rec.kind === "land" || rec.kind === "revert")) {
      const committed = rec.kind !== "edit";
      // First write per key wins, as `writes.find()` does in the reference.
      for (const w of rec.writes)
        run(this.sql, `INSERT OR IGNORE INTO event_writes (seq, key, wkind, change_id, committed) VALUES (?, ?, ?, ?, ?)`, rec.seq, w.key, w.kind, rec.change, committed);
    }
    this.indexHistory(rec);
    return rec;
  }

  /** Tell the owner of the change that caused a conflict (informational; never blocks the owner). */
  private notifyOwner(d: Diagnostic, editor: string, kind: string): void {
    const cause = this.record(d.caused_by_seq);
    if (!cause?.change) return;
    // Once per (owner, editor, symbol, cause): resubmitting the same stale edit adds no rows (#18).
    const key = noticeKey(editor, d.symbol, d.caused_by_seq);
    if (one(this.sql, `SELECT 1 AS x FROM owner_notices WHERE change_id = ? AND notice = ?`, cause.change, key)) return;
    const notice = ownerNotice(d, editor, kind);
    // Matched on the cause's agent too: a session can name any change in hello, so the change ID alone is not proof of ownership.
    const live = this.sessionsOf({ change: cause.change }).filter((s) => s.agent === cause.agent);
    for (const os of live) this.push(os, { seq: d.caused_by_seq, kind: "diagnostic", diagnostic: notice });
    // Only a delivered notice counts: an owner with no live session is told on a later conflict.
    if (live.length) run(this.sql, `INSERT OR IGNORE INTO owner_notices (change_id, notice) VALUES (?, ?)`, cause.change, key);
  }

  /** `counterpart_away` when nobody live can answer a negotiation addressed to `to` (§7.4). */
  private counterpartAway(to: { agent?: string; change?: string }, keys: SymbolKey[]): Diagnostic | undefined {
    if (to.change === undefined && to.agent === undefined) return undefined;
    if (this.sessionsOf(to).length) return undefined;
    const col = to.change !== undefined ? "change_id" : "agent";
    const id = to.change ?? to.agent!;
    const leave = one<{ seq: number }>(this.sql, `SELECT seq FROM events WHERE ${col} = ? AND kind = 'leave' AND status = 'accepted' ORDER BY seq DESC LIMIT 1`, id);
    const last = one<{ seq: number }>(this.sql, `SELECT seq FROM events WHERE ${col} = ? ORDER BY seq DESC LIMIT 1`, id);
    const left = leave ? this.record(leave.seq) : undefined;
    const who = to.agent ?? this.getChange(to.change)?.agent ?? to.change ?? "the other agent";
    return counterpartAway({ who, keys, ...(left ? { left } : {}), seen: last?.seq ?? this.head });
  }

  private sessionsOf(t: { agent?: string; change?: string }): Session[] {
    const rows = t.change
      ? all<SessionRow>(this.sql, `SELECT * FROM sessions WHERE change_id = ? ORDER BY ord`, t.change)
      : t.agent === undefined
        ? []
        : all<SessionRow>(this.sql, `SELECT * FROM sessions WHERE agent = ? ORDER BY ord`, t.agent);
    return rows.map((r) => this.toSession(r));
  }

  private push(s: Session, item: Omit<InboxItem, "id">): void {
    const r = one<{ id: number }>(this.sql, `UPDATE sessions SET next_inbox_id = next_inbox_id + 1 WHERE id = ? RETURNING next_inbox_id - 1 AS id`, s.id)!;
    const full: InboxItem = { id: r.id, ...item };
    run(this.sql, `INSERT INTO inbox (session, id, seq, item) VALUES (?, ?, ?, ?)`, s.id, r.id, full.seq, JSON.stringify(full));
    this.dirty.add(s.id);
  }

  private upsertClaim(c: Omit<Claim, "shared" | "ord">): void {
    const existing = one<ClaimRow>(this.sql, `SELECT * FROM claims WHERE change_id = ? AND key = ? ORDER BY ord LIMIT 1`, c.change, c.key);
    if (!existing) {
      run(
        this.sql,
        `INSERT INTO claims (ord, change_id, agent, task, key, firm, source, seq, expires_at, shared) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]')`,
        this.ord(),
        c.change,
        c.agent,
        c.task ?? null,
        c.key,
        c.firm,
        c.source,
        c.seq,
        c.expires_at,
      );
      return;
    }
    const source = c.source !== "edit" || existing.source === "predicted" ? c.source : existing.source;
    // Under the claims policy a firm deadline is hard: only another firm claim event moves it.
    const hard = Boolean(this.claimsPolicy) && existing.firm === 1 && !c.firm;
    run(
      this.sql,
      `UPDATE claims SET seq = ?, expires_at = ?, source = ?, firm = ? WHERE ord = ?`,
      c.seq,
      hard ? existing.expires_at : Math.max(existing.expires_at, c.expires_at),
      source,
      existing.firm === 1 || c.firm,
      existing.ord,
    );
  }

  private touchesChange(c: ChangeRow, key: SymbolKey): boolean {
    return Boolean(
      one(this.sql, `SELECT 1 AS x FROM change_reads WHERE change_id = ? AND key = ?`, c.id, key) ||
        one(this.sql, `SELECT 1 AS x FROM change_writes WHERE change_id = ? AND key = ?`, c.id, key) ||
        one(this.sql, `SELECT 1 AS x FROM claims WHERE change_id = ? AND key = ? LIMIT 1`, c.id, key),
    );
  }

  /** Same rule as the reference's `usesBeforeContract` (spec §6.3 step 6). */
  private usesBeforeContract(c: ChangeRow, rec: EventRecord, key: SymbolKey): boolean {
    if (!one(this.sql, `SELECT 1 AS x FROM change_reads WHERE change_id = ? AND key = ?`, c.id, key)) return false;
    if (one(this.sql, `SELECT 1 AS x FROM change_writes WHERE change_id = ? AND key = ?`, c.id, key)) return false;
    if (this.sameGroup(c.id, rec.change ?? null)) return false;
    if (rec.kind === "land") {
      const announced = one<{ wkind: WriteKind }>(this.sql, `SELECT wkind FROM change_writes WHERE change_id = ? AND key = ?`, rec.change ?? null, key);
      if (announced && STRONG.includes(announced.wkind)) return false;
    }
    return all<{ record: string }>(this.sql, `SELECT record FROM events WHERE change_id = ? AND kind = 'edit' AND status = 'accepted' ORDER BY seq`, c.id).some(
      (r) => (JSON.parse(r.record) as EventRecord).reads.includes(key),
    );
  }

  private applyAccepted(rec: EventRecord, s?: Session): void {
    const now = this.now();
    const change = this.getChange(rec.change);
    if (change && change.birth === null && rec.kind !== "join" && rec.kind !== "leave") {
      run(this.sql, `UPDATE changes SET birth = ? WHERE id = ?`, rec.seq, change.id);
      change.birth = rec.seq;
    }
    if (change && (rec.kind === "edit" || rec.kind === "intent")) {
      for (const k of rec.reads) run(this.sql, `INSERT OR IGNORE INTO change_reads (change_id, key) VALUES (?, ?)`, change.id, k);
      for (const w of rec.writes) {
        const prev = one<{ wkind: WriteKind }>(this.sql, `SELECT wkind FROM change_writes WHERE change_id = ? AND key = ?`, change.id, w.key);
        const merged = mergeWriteKind(prev?.wkind, w.kind);
        if (prev) run(this.sql, `UPDATE change_writes SET wkind = ? WHERE change_id = ? AND key = ?`, merged, change.id, w.key);
        else run(this.sql, `INSERT INTO change_writes (change_id, key, wkind, ord) VALUES (?, ?, ?, ?)`, change.id, w.key, merged, this.ord());
      }
    }
    // The change's open errors on keys an accepted *edit* touches are resolved (§6.5): the
    // agent redid the work. Other kinds that name keys (intent, claim) clear nothing.
    if (change && rec.kind === "edit") for (const k of [...rec.reads, ...rec.writes.map((w) => w.key)]) this.openDelete(change.id, k);
    // Any accepted event from a change renews its claims (§7.5).
    if (change && rec.actor.type === "agent") this.renew(change.id, now);

    const p = rec.payload ?? {};
    switch (rec.kind) {
      case "edit":
      case "claim": {
        const isClaim = rec.kind === "claim";
        const expires_at = this.claimExpiry(rec.kind, p, now);
        for (const d of rec.diagnostics) {
          const arb = d.arbitration;
          if (!arb) continue;
          if (arb.outcome === "wound") {
            // The requester outranks the most senior holder, hence every holder (§7.2).
            const wounded = uniq(
              this.activeClaims(d.symbol, rec.change!, rec.agent!)
                .filter((c) => c.source !== "predicted")
                .map((c) => c.change),
            );
            for (const loser of wounded) run(this.sql, `DELETE FROM claims WHERE change_id = ? AND key = ?`, loser, d.symbol);
            for (const loser of wounded) {
              const la = this.getChange(loser)!;
              const larb: Arbitration = { ...arb, loser: { agent: la.agent, change: la.id } };
              const wound: Diagnostic = {
                severity: "error",
                code: "claim_wounded",
                file: d.file,
                symbol: d.symbol,
                message: `${s?.agent ?? rec.actor.id} (${rec.change}) has precedence on ${d.symbol} and took it over; your claim was revoked.`,
                suggestion: `Retreat from ${d.symbol}, wait for ${rec.change} to land, or negotiate.`,
                caused_by_seq: rec.seq,
                caused_by_agent: rec.agent ?? rec.actor.id,
                ...(rec.task ? { caused_by_task: rec.task } : {}),
                arbitration: larb,
              };
              // Recorded on the change even when none of its sessions is live (§6.5).
              this.openSet(loser, wound, "push", rec.seq);
              for (const hs of this.sessionsOf({ change: loser })) this.push(hs, { seq: rec.seq, kind: "diagnostic", diagnostic: wound });
            }
          } else {
            for (const hs of this.sessionsOf({ change: arb.winner.change }))
              this.push(hs, {
                seq: rec.seq,
                kind: "diagnostic",
                diagnostic: {
                  severity: "info",
                  code: "claim_contended",
                  file: d.file,
                  symbol: d.symbol,
                  message: `${rec.agent} (${rec.change}) also touched ${d.symbol}; you keep it (${arb.outcome}).`,
                  caused_by_seq: rec.seq,
                  caused_by_agent: rec.agent ?? rec.actor.id,
                  ...(rec.task ? { caused_by_task: rec.task } : {}),
                  arbitration: arb,
                },
              });
          }
        }
        for (const w of rec.writes)
          this.upsertClaim({
            change: rec.change!,
            agent: rec.agent!,
            ...(rec.task ? { task: rec.task } : {}),
            key: w.key,
            firm: isClaim ? Boolean(p.firm) : false,
            source: isClaim ? (p.source === "predicted" ? "predicted" : "explicit") : "edit",
            seq: rec.seq,
            expires_at,
          });
        break;
      }
      case "release": {
        const keys = p.keys as SymbolKey[] | undefined;
        if (keys) for (const k of keys) run(this.sql, `DELETE FROM claims WHERE change_id IS ? AND key = ?`, rec.change ?? null, k);
        else run(this.sql, `DELETE FROM claims WHERE change_id IS ?`, rec.change ?? null);
        // A release gives up claims and nothing else: it never clears an open error, whatever its
        // origin (§6.5, #17). The coordinator cannot tell a retreat from code written around a
        // denied edit, so only an accepted edit, a landing, a transfer/share or a merge clears one.
        break;
      }
      case "land": {
        run(this.sql, `DELETE FROM claims WHERE change_id IS ?`, rec.change ?? null);
        // ... and its alternatives' claims (§7.7): they lost.
        const task = this.getChange(rec.change ?? undefined)?.task;
        if (task !== undefined && task !== null) run(this.sql, `DELETE FROM claims WHERE change_id IN (SELECT id FROM changes WHERE task = ? AND id IS NOT ?)`, task, rec.change ?? null);
        if (change) run(this.sql, `UPDATE changes SET landed = 1 WHERE id = ?`, change.id);
        if (change) change.landed = 1;
        if (change) this.openClear(change.id);
        this.recordOp(rec);
        run(
          this.sql,
          `UPDATE submit_queue SET status = 'landed', landed_seq = ?, updated_at = ? WHERE change_id IS ? AND status IN ('queued', 'landing')`,
          rec.seq,
          rec.ts,
          rec.change ?? null,
        );
        break;
      }
      case "revert":
        this.recordOp(rec);
        break;
      case "negotiate.propose":
      case "negotiate.counter":
      case "negotiate.reject":
      case "message": {
        const to = rec.kind === "message" || rec.kind === "negotiate.propose" ? (p.to as { agent?: string; change?: string }) : this.addressee(rec);
        for (const ts of this.sessionsOf(to)) this.push(ts, { seq: rec.seq, kind: rec.kind === "message" ? "message" : "negotiation", record: rec });
        break;
      }
      case "negotiate.accept": {
        const to = this.addressee(rec);
        for (const ts of this.sessionsOf(to)) this.push(ts, { seq: rec.seq, kind: "negotiation", record: rec });
        const a = this.applyAgreement(rec);
        if (a?.terms.kind === "merge_tasks") this.merge(a.asker, a.giver, rec.seq, a.terms.text);
        break;
      }
      case "negotiate.escalate": {
        const to = this.addressee(rec);
        for (const ts of this.sessionsOf(to)) this.push(ts, { seq: rec.seq, kind: "negotiation", record: rec });
        if (this.escalation === "auto" && to.change) this.merge(rec.change!, to.change, rec.seq, typeof p.reason === "string" ? p.reason : undefined);
        break;
      }
      case "control": {
        const action = p.action as string;
        const target = p.target as { agent?: string; change?: string };
        if (action === "pause" || action === "resume") {
          for (const ts of this.sessionsOf(target)) {
            if (action === "pause") run(this.sql, `UPDATE sessions SET paused_by = ? WHERE id = ?`, rec.seq, ts.id);
            else run(this.sql, `UPDATE sessions SET paused_by = NULL WHERE id = ?`, ts.id);
            this.push(ts, { seq: rec.seq, kind: "control", record: rec });
          }
        } else if (action === "approve" && target.change) {
          run(this.sql, `UPDATE changes SET approved = 1 WHERE id = ?`, target.change);
          for (const ts of this.sessionsOf(target)) this.push(ts, { seq: rec.seq, kind: "control", record: rec });
        } else if (action === "merge") {
          this.applyMerge(rec);
        }
        break;
      }
      default:
        break;
    }

    // Broadcast contract changes and trunk movement to intersecting changes (spec §6.3).
    // A contract change to a symbol another change already uses also opens an error on that
    // change, recorded even when it has no live session (like claim_wounded).
    if (rec.kind === "edit" || rec.kind === "land" || rec.kind === "revert") {
      for (const c of all<ChangeRow>(this.sql, `SELECT * FROM changes ORDER BY ord`)) {
        if (c.id === rec.change || c.landed) continue;
        if (rec.kind === "edit" && this.alternatives(c.id, rec.change)) continue;
        const targets = this.sessionsOf({ change: c.id });
        if (targets.length && rec.kind === "edit") for (const w of rec.writes) if (this.touchesChange(c, w.key)) this.tell(c.id, w.key, rec.seq);
        if (rec.kind !== "edit") {
          const hit = rec.writes.filter((w) => this.touchesChange(c, w.key));
          if (hit.length) {
            for (const ts of targets)
              this.push(ts, {
                seq: rec.seq,
                kind: "trunk",
                requires_rebase: true,
                diagnostic: {
                  severity: "info",
                  code: "trunk_advanced",
                  file: fileOf(hit[0]!.key),
                  symbol: hit[0]!.key,
                  message: `Trunk moved (#${rec.seq} ${rec.kind}) over ${hit.map((w) => w.key).join(", ")}; rebase before touching ${hit.length === 1 ? "it" : "them"}.`,
                  caused_by_seq: rec.seq,
                  caused_by_agent: rec.agent ?? rec.actor.id,
                  ...(rec.task ? { caused_by_task: rec.task } : {}),
                },
              });
          } else continue;
        }
        for (const w of rec.writes) {
          if (!STRONG.includes(w.kind) || !this.touchesChange(c, w.key)) continue;
          if (this.usesBeforeContract(c, rec, w.key)) {
            const d = contractError(rec, w, this.conflicts === "continue");
            this.openSet(c.id, d, "contract", rec.seq);
            // The open error is redelivered on every hello (§6.5), so the change counts as told (§6.1).
            this.tell(c.id, w.key, rec.seq);
            for (const ts of targets) this.push(ts, { seq: rec.seq, kind: "diagnostic", diagnostic: d });
            if (this.conflicts === "continue") this.notifyOwner(d, c.agent, "edit");
            continue;
          }
          for (const ts of targets)
            this.push(ts, {
              seq: rec.seq,
              kind: "diagnostic",
              diagnostic: {
                severity: "warning",
                code: "contract_changed",
                file: fileOf(w.key),
                symbol: w.key,
                message: `${rec.agent ?? rec.actor.id} ${w.kind === "deleted" ? "removed" : "changed the signature of"} ${w.key} (#${rec.seq}), which your change uses.`,
                suggestion: signatureChangeSuggestion(w.key, rec.agent ?? rec.actor.id, this.conflicts === "continue"),
                caused_by_seq: rec.seq,
                caused_by_agent: rec.agent ?? rec.actor.id,
                ...(rec.task ? { caused_by_task: rec.task } : {}),
              },
            });
        }
      }
    }
    // A change this record abandoned no longer holds the changes relying on it; their owners are told (§6.7).
    if (rec.kind === "release" || rec.kind === "land") this.dependencyNotices(rec);
  }

  private recordOp(rec: EventRecord): void {
    const p = rec.payload ?? {};
    const opId = typeof p.op_id === "string" ? p.op_id : `seq-${rec.seq}`;
    run(
      this.sql,
      `INSERT OR IGNORE INTO ops (op_id, seq, kind, change_id, sha, trunk_ref, reverts_seq, reverts_op_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      opId,
      rec.seq,
      rec.kind,
      rec.change ?? null,
      typeof p.sha === "string" ? p.sha : null,
      typeof p.trunk_ref === "string" ? p.trunk_ref : null,
      typeof p.reverts_seq === "number" ? p.reverts_seq : null,
      typeof p.reverts_op_id === "string" ? p.reverts_op_id : null,
      rec.ts,
    );
  }

  /** negotiate.accept: apply transfer/share terms (spec §7.4). Returns the agreement. */
  private applyAgreement(rec: EventRecord) {
    const a = agreementOf(rec, (n) => this.record(n));
    if (!a) return undefined;
    // Direction is anchored at the root proposal: its author asks, the other party gives.
    const { root, terms, keys, asker, giver, askerAgent } = a;
    if (terms.kind === "transfer") {
      for (const k of keys)
        run(this.sql, `UPDATE claims SET change_id = ?, agent = ?, task = ? WHERE change_id = ? AND key = ?`, asker, askerAgent, root.task ?? null, giver, k);
    } else if (terms.kind === "share") {
      for (const k of keys)
        for (const c of this.claimsOnKey(k)) {
          const shared = [...c.shared];
          if (c.change === giver && !shared.includes(asker)) shared.push(asker);
          if (c.change === asker && !shared.includes(giver)) shared.push(giver);
          if (shared.length !== c.shared.length) run(this.sql, `UPDATE claims SET shared = ? WHERE ord = ?`, JSON.stringify(shared), c.ord);
        }
    } else return a;
    for (const ch of [giver, asker]) for (const k of keys) this.openDelete(ch, k);
    return a;
  }

  /** Merge the tasks of `a` and `b` (spec §7.6): append a system `control merge`, senior lead first. */
  private merge(a: string, b: string, cause: Seq, reason?: string): void {
    const ca = this.getChange(a);
    const cb = this.getChange(b);
    if (!ca || !cb || ca.landed || cb.landed || this.sameGroup(a, b)) return;
    const ga = this.group(a);
    const gb = this.group(b);
    const [lead, other] = this.senior(ga, gb) ? [ga, gb] : [gb, ga];
    const rec = this.append({
      kind: "control",
      actor: { type: "system", id: "coordinator" },
      draft: { kind: "control", base_seq: this.head, payload: { action: "merge", target: { changes: [lead, other] }, cause, ...(reason ? { reason } : {}) } },
      diagnostics: [],
      status: "accepted",
    });
    this.applyAccepted(rec);
  }

  /** Effects of an accepted `control merge`: one group, cross-group errors forgiven, everyone told. */
  private applyMerge(rec: EventRecord): void {
    const [lead, other] = ((rec.payload?.target as { changes?: string[] })?.changes ?? []) as [string, string];
    run(this.sql, `UPDATE changes SET merged_into = ? WHERE COALESCE(merged_into, id) = ?`, lead, other);
    run(this.sql, `UPDATE changes SET merged_into = NULL WHERE id = ?`, lead);
    for (const m of this.members(lead)) {
      for (const r of this.openRows(m.id)) {
        const c = this.record(r.diagnostic.caused_by_seq)?.change;
        if (c !== undefined && this.group(c) === lead) this.openDelete(m.id, r.key);
      }
      for (const ss of this.sessionsOf({ change: m.id })) this.push(ss, { seq: rec.seq, kind: "control", record: rec });
    }
  }

  // ---------------------------------------------------------------- inbox + gates

  private ack(s: Session, ack: number): void {
    run(this.sql, `DELETE FROM inbox WHERE session = ? AND id <= ?`, s.id, ack);
  }

  drain(sid: string, ack?: number, owner?: string): InboxBatch {
    const s = this.session(sid, owner);
    if (ack !== undefined) this.ack(s, ack);
    this.setDelivered(s, this.head);
    const items = this.inboxOf(s.id);
    const context = renderContext([], items);
    return {
      type: "inbox",
      items,
      head_seq: this.head,
      delivered_through: s.delivered_through,
      open_errors: this.openOf(s.change),
      paused: s.paused_by !== undefined,
      ...(context ? { context } : {}),
    };
  }

  /** Pending inbox for a WebSocket push (no ack, no delivered_through change). */
  pending(sid: string): InboxItem[] {
    return this.inboxOf(sid);
  }

  /** Negotiations the session still owes (spec §8.4). */
  private dues(s: Session): NegotiationDue[] {
    const records = all<{ record: string }>(this.sql, `SELECT record FROM events WHERE status = 'accepted' AND kind LIKE 'negotiate.%' ORDER BY seq`).map(
      (r) => JSON.parse(r.record) as EventRecord,
    );
    if (!records.length) return [];
    return negotiationDues({
      records,
      me: { agent: s.agent, change: s.change },
      record: (n) => this.record(n),
      fulfilled: (giver, after, keys) =>
        keys.some((k) =>
          one(
            this.sql,
            `SELECT 1 AS x FROM event_writes w JOIN events e ON e.seq = w.seq WHERE w.key = ? AND w.seq > ? AND w.change_id = ? AND w.committed = 0 AND e.kind = 'edit' LIMIT 1`,
            k,
            after,
            giver,
          ),
        ),
    });
  }

  gate(sid: string, g: Gate, owner?: string): GateResult {
    const s = this.session(sid, owner);
    const open = this.openOf(s.change);
    const dues = g.gate === "stop" ? this.dues(s) : [];
    const extra = dues.length ? { negotiations: dues } : {};
    if (g.gate === "stop" && s.paused_by !== undefined)
      return { type: "gate.result", gate: g.gate, allow: true, reason: "paused by a human; stopping is allowed", open_errors: open, ...extra };
    if (!open.length && !dues.length) return { type: "gate.result", gate: g.gate, allow: true, open_errors: [] };
    const parts = [
      ...(open.length ? [`${open.length} open Weft error(s) must be resolved first:\n${renderContext(open)}`] : []),
      ...(dues.length ? [`${dues.length} negotiation(s) still due:\n${dues.map(renderDue).join("\n")}`] : []),
    ];
    return { type: "gate.result", gate: g.gate, allow: false, reason: parts.join("\n"), open_errors: open, ...extra };
  }

  // ---------------------------------------------------------------- human + system

  action(human: string, a: HumanAction): ActionResult {
    const v = validate<HumanAction>("HumanAction", a);
    if (!v.ok) throw new WcpProtocolError("invalid_message", "invalid action", { issues: v.issues });
    const actor: Actor = { type: "human", id: human };
    let draft: EventDraft;
    switch (a.action) {
      case "approve":
        if (!this.getChange(a.change)) throw new WcpProtocolError("invalid_reference", `unknown change ${a.change}`);
        draft = { kind: "control", base_seq: this.head, payload: { action: "approve", target: { change: a.change }, ...(a.note ? { reason: a.note } : {}) } };
        break;
      case "undo": {
        let target: EventRecord | undefined;
        if (a.seq !== undefined) target = this.record(a.seq);
        else {
          const r = one<{ record: string }>(
            this.sql,
            `SELECT record FROM events WHERE kind = 'land' AND json_extract(record, '$.payload.op_id') = ? ORDER BY seq LIMIT 1`,
            a.op_id ?? null,
          );
          target = r ? (JSON.parse(r.record) as EventRecord) : undefined;
        }
        if (!target || target.kind !== "land") throw new WcpProtocolError("invalid_reference", "undo target must be a land event");
        draft = { kind: "control", base_seq: this.head, payload: { action: "undo", target: { seq: target.seq, op_id: String(target.payload?.op_id) }, reason: a.reason } };
        break;
      }
      case "pause":
      case "resume":
        if (!this.knownTarget({ agent: a.agent })) throw new WcpProtocolError("invalid_reference", `unknown agent ${a.agent}`);
        draft = { kind: "control", base_seq: this.head, payload: { action: a.action, target: { agent: a.agent }, ...(a.reason ? { reason: a.reason } : {}) } };
        break;
      case "message":
        if (!this.knownTarget(a.to)) throw new WcpProtocolError("invalid_reference", "unknown message target");
        draft = { kind: "message", base_seq: this.head, payload: { to: a.to, text: a.text, ...(a.intent ? { intent: a.intent } : {}) } };
        break;
      case "merge": {
        const [x, y] = a.changes;
        const cx = this.getChange(x);
        const cy = this.getChange(y);
        if (!cx || !cy) throw new WcpProtocolError("invalid_reference", `unknown change ${!cx ? x : y}`);
        if (this.sameGroup(x, y)) throw new WcpProtocolError("invalid_reference", `${x} and ${y} are already merged`);
        if (cx.landed || cy.landed) throw new WcpProtocolError("invalid_reference", "a landed change cannot be merged");
        const gx = this.group(x);
        const gy = this.group(y);
        const changes = this.senior(gx, gy) ? [gx, gy] : [gy, gx];
        draft = { kind: "control", base_seq: this.head, payload: { action: "merge", target: { changes }, ...(a.reason ? { reason: a.reason } : {}) } };
        break;
      }
    }
    const rec = this.append({ kind: draft.kind, actor, draft, diagnostics: [], status: "accepted" });
    this.applyAccepted(rec);
    return { type: "action.result", seq: rec.seq, record: rec };
  }

  /**
   * Trusted system writers (landing queue, revert workflow, claim expiry). `land` is
   * validated against committed writes since its base (trunk compare-and-swap, §6.2 R1).
   */
  system(draft: EventDraft, actor: Actor = { type: "system", id: "coordinator" }): EventRecord {
    if (!SYSTEM_KINDS.has(draft.kind)) throw new WcpProtocolError("forbidden", `system may not submit ${draft.kind}`);
    const change = this.getChange(draft.change);
    if (draft.kind === "land" && !change) throw new WcpProtocolError("invalid_reference", `unknown change ${String(draft.change)}`);
    let d = draft;
    if (draft.kind === "land" && !draft.writes)
      d = {
        ...draft,
        writes: all<{ key: string; wkind: WriteKind }>(this.sql, `SELECT key, wkind FROM change_writes WHERE change_id = ? ORDER BY ord`, change!.id).map((r) => ({
          key: r.key,
          kind: r.wkind,
        })),
      };
    const diagnostics: Diagnostic[] = [];
    if (d.kind === "land") {
      for (const w of d.writes ?? []) {
        const hitRow = one<{ seq: number }>(
          this.sql,
          `SELECT seq FROM event_writes WHERE key = ? AND seq > ? AND change_id IS NOT ? AND committed = 1 ORDER BY seq DESC LIMIT 1`,
          w.key,
          d.base_seq,
          d.change ?? null,
        );
        const hit = hitRow ? this.record(hitRow.seq)! : undefined;
        if (hit)
          diagnostics.push({
            severity: "error",
            code: "stale_overwrite",
            file: fileOf(w.key),
            symbol: w.key,
            message: `Trunk changed ${w.key} in #${hit.seq} after the landing base #${d.base_seq}; ${this.conflicts === "continue" ? "the owner of the change is told if it has a live session; do not rebase and retry the landing to clear it." : "rebase and retry the landing."}`,
            caused_by_seq: hit.seq,
            caused_by_agent: hit.agent ?? hit.actor.id,
            ...(hit.task ? { caused_by_task: hit.task } : {}),
          });
      }
    }
    const status = diagnostics.some((x) => x.severity === "error") ? "rejected" : "accepted";
    const rec = this.append({
      kind: d.kind,
      actor,
      draft: d,
      diagnostics,
      status,
      ...(change ? { agent: change.agent, change: change.id, ...(change.task ? { task: change.task } : {}) } : {}),
    });
    // A landing blocked by another agent's change tells that change's owner (continue mode only).
    if (status === "rejected" && this.conflicts === "continue" && change) for (const x of diagnostics) if (ownedElsewhere(x, change.agent)) this.notifyOwner(x, change.agent, d.kind);
    if (status === "accepted") this.applyAccepted(rec);
    return rec;
  }

  /** Expire claims and sessions (the Durable Object alarm). Returns appended records. */
  tick(): EventRecord[] {
    const now = this.now();
    const out: EventRecord[] = [];
    const expired = all<ClaimRow>(this.sql, `SELECT * FROM claims WHERE expires_at <= ? ORDER BY ord`, now).map((r) => this.toClaim(r));
    run(this.sql, `DELETE FROM claims WHERE expires_at <= ?`, now);
    const byChange = new Map<string, Claim[]>();
    for (const c of expired) byChange.set(c.change, [...(byChange.get(c.change) ?? []), c]);
    for (const [changeId, cs] of byChange) {
      const c = this.getChange(changeId)!;
      out.push(
        this.append({
          kind: "release",
          actor: { type: "system", id: "coordinator" },
          draft: { kind: "release", base_seq: this.head, payload: { keys: cs.map((x) => x.key), reason: "expired" } },
          diagnostics: [],
          status: "accepted",
          agent: c.agent,
          change: c.id,
          ...(c.task ? { task: c.task } : {}),
        }),
      );
    }
    for (const s of this.allSessions()) {
      if (s.last_seen + this.sessionTtl > now) continue;
      this.dropSession(s.id);
      out.push(
        this.append({
          kind: "leave",
          actor: { type: "system", id: "coordinator" },
          session: s,
          draft: { kind: "leave", base_seq: this.head, payload: { harness: s.harness, level: s.capabilities.level }, intent: "session expired" },
          diagnostics: [],
          status: "accepted",
        }),
      );
      const rel = this.releaseOnExit(s.change, "session_expired");
      if (rel) out.push(rel);
    }
    return out;
  }

  /** Earliest time at which tick() has work: next claim or session expiry (ms), or null. */
  nextExpiry(): number | null {
    const c = one<{ t: number | null }>(this.sql, `SELECT MIN(expires_at) AS t FROM claims`)?.t ?? null;
    const s = one<{ t: number | null }>(this.sql, `SELECT MIN(last_seen) AS t FROM sessions`)?.t ?? null;
    const sExp = s === null ? null : s + this.sessionTtl;
    if (c === null) return sExp;
    if (sExp === null) return c;
    return Math.min(c, sExp);
  }

  // ---------------------------------------------------------------- submit queue (B8 lands)

  enqueue(change: string, requestedBy: string, note?: string): QueueEntry {
    if (!this.getChange(change)) throw new WcpProtocolError("invalid_reference", `unknown change ${change}`);
    const existing = one<{ id: number }>(this.sql, `SELECT id FROM submit_queue WHERE change_id = ? AND status IN ('queued', 'landing')`, change);
    if (existing) return this.queueEntry(existing.id)!;
    const ts = new Date(this.now()).toISOString();
    const r = one<{ id: number }>(
      this.sql,
      `INSERT INTO submit_queue (change_id, status, requested_by, enqueued_seq, landed_seq, note, created_at, updated_at)
       VALUES (?, 'queued', ?, ?, NULL, ?, ?, ?) RETURNING id`,
      change,
      requestedBy,
      this.head,
      note ?? null,
      ts,
      ts,
    )!;
    return this.queueEntry(r.id)!;
  }

  setQueueStatus(id: number, status: QueueEntry["status"], note?: string): QueueEntry {
    if (!this.queueEntry(id)) throw new WcpProtocolError("not_found", `no queue entry ${id}`);
    // Back to `queued` = released by a batch leader: the entry is its own workflow's again.
    run(
      this.sql,
      `UPDATE submit_queue SET status = ?, note = COALESCE(?, note), batch = CASE WHEN ? = 'queued' THEN NULL ELSE batch END, updated_at = ? WHERE id = ?`,
      status,
      note ?? null,
      status,
      new Date(this.now()).toISOString(),
      id,
    );
    return this.queueEntry(id)!;
  }

  /**
   * Batched landing: the leader (the queue head, already `landing`) claims queued entries
   * behind it in one atomic step. Only entries still `queued` and not claimed are taken, in
   * queue order; they become `landing` with `batch = leader`, so their own workflows wait
   * for the leader's outcome instead of landing themselves. Returns the leader + claimed.
   */
  claimBatch(leader: number, ids: number[], note?: string): QueueEntry[] {
    const lead = this.queueEntry(leader);
    if (!lead) throw new WcpProtocolError("not_found", `no queue entry ${leader}`);
    if (lead.status !== "landing") throw new WcpProtocolError("invalid_reference", `queue entry ${leader} is ${lead.status}, not landing`);
    const ts = new Date(this.now()).toISOString();
    run(this.sql, `UPDATE submit_queue SET batch = ?, updated_at = ? WHERE id = ?`, leader, ts, leader);
    const out = [this.queueEntry(leader)!];
    for (const id of [...new Set(ids)].filter((x) => x !== leader).sort((a, b) => a - b)) {
      const e = this.queueEntry(id);
      // A held entry (spec §6.7) waits for its dependencies: no batch takes it.
      if (!e || e.status !== "queued" || e.batch !== null || id < leader || e.held_by?.length) continue;
      run(this.sql, `UPDATE submit_queue SET status = 'landing', batch = ?, note = COALESCE(?, note), updated_at = ? WHERE id = ?`, leader, note ?? null, ts, id);
      out.push(this.queueEntry(id)!);
    }
    return out;
  }

  private queueEntry(id: number): QueueEntry | undefined {
    const r = one<{ id: number; change_id: string; status: QueueEntry["status"]; requested_by: string; enqueued_seq: number | null; landed_seq: number | null; note: string | null; batch: number | null; created_at: string; updated_at: string }>(
      this.sql,
      `SELECT id, change_id, status, requested_by, enqueued_seq, landed_seq, note, batch, created_at, updated_at FROM submit_queue WHERE id = ?`,
      id,
    );
    if (!r) return undefined;
    const { change_id, ...rest } = r;
    // A queued change whose recorded dependencies have not landed is held (spec §6.7).
    const held = r.status === "queued" && this.getChange(change_id) ? this.dependencies(change_id).held_by : [];
    return { ...rest, batch: rest.batch ?? null, change: change_id, ...(held.length ? { held_by: held } : {}) };
  }

  queue(statuses: string[] = ["queued", "landing"]): QueueEntry[] {
    const ids = all<{ id: number; status: string }>(this.sql, `SELECT id, status FROM submit_queue ORDER BY id`).filter((r) => statuses.includes(r.status));
    return ids.map((r) => this.queueEntry(r.id)!);
  }

  ops(): Array<Record<string, unknown>> {
    return all(this.sql, `SELECT * FROM ops ORDER BY seq`);
  }

  // ---------------------------------------------------------------- observer

  /** Paged log read (spec §9.3) with optional server-side filters. Results are ascending. */
  events(q: EventQuery = {}): EventPage {
    const after = q.after ?? 0;
    const n = Math.min(Math.max(1, q.limit ?? 100), this.limits.max_page);
    const head = this.head;
    const view = (r: EventRecord) => (q.include_diff ? r : listView(r));
    const f = q.filters ?? {};
    const conds: string[] = [];
    const args: Array<string | number> = [];
    const add = (col: string, vals?: string[]) => {
      if (!vals?.length) return;
      conds.push(`${col} IN (${vals.map(() => "?").join(", ")})`);
      args.push(...vals);
    };
    add("kind", f.kind);
    add("agent", f.agent);
    add("task", f.task);
    add("change_id", f.change);
    add("status", f.status);
    const filtered = conds.length > 0;
    const where = (extra: string) => [extra, ...conds].filter(Boolean).join(" AND ");
    const rows = (whereSql: string, order: "ASC" | "DESC", ...a: Array<string | number>) =>
      all<{ record: string }>(this.sql, `SELECT record FROM events WHERE ${whereSql} ORDER BY seq ${order} LIMIT ?`, ...a, ...args, n).map(
        (r) => JSON.parse(r.record) as EventRecord,
      );

    let slice: EventRecord[];
    let nextAfter: Seq;
    if (q.tail || q.before !== undefined) {
      const end = q.tail ? head : Math.min(Math.max(q.before! - 1, 0), head);
      slice = rows(where("seq <= ?"), "DESC", end).reverse();
      nextAfter = slice.length ? slice[slice.length - 1]!.seq : after;
    } else {
      slice = rows(where("seq > ?"), "ASC", after);
      nextAfter = slice.length ? slice[slice.length - 1]!.seq : after;
      // With filters, a short page means everything up to head was examined (§9.3:
      // next_after is the highest seq examined, so filtered paging never stalls).
      if (filtered && slice.length < n) nextAfter = Math.max(after, head);
    }
    return { type: "events", repo: this.repo, events: slice.map(view), head_seq: head, next_after: nextAfter, has_more: nextAfter < head };
  }

  event(seq: Seq): EventRecord {
    const r = this.record(seq);
    if (!r) throw new WcpProtocolError("not_found", `no event #${seq}`);
    return r;
  }

  /**
   * Filtered history of symbol keys (spec §9.7): reverts, refused edits/claims and finished
   * negotiations that concern `keys`, newest first. Two index queries; never a log scan.
   */
  history(q: HistoryQuery): HistoryPage {
    const { keys, since, limit } = historyQuery(q, this.now());
    const scope = SqlCoordinator.scopeSql(keys.map(keyScope));
    const seqs = all<{ seq: number }>(this.sql, `SELECT DISTINCT seq FROM key_history WHERE at >= ? AND ${scope.sql} ORDER BY seq DESC LIMIT ?`, since, ...scope.args, limit + 1).map((r) => r.seq);
    const rows = seqs.length
      ? all<HistoryRow>(this.sql, `SELECT key, seq, kind, at FROM key_history WHERE seq IN (${seqs.map(() => "?").join(", ")}) AND ${scope.sql}`, ...seqs, ...scope.args)
      : [];
    const page = historyPageOf(rows, limit, (n) => this.record(n));
    return { type: "history", repo: this.repo, keys, since: new Date(since).toISOString(), entries: page.entries, head_seq: this.head, has_more: page.has_more };
  }

  summary(): RepoSummary {
    const sessions = this.allSessions();
    const last = one<{ ts: string }>(this.sql, `SELECT ts FROM events ORDER BY seq DESC LIMIT 1`);
    const open = one<{ n: number }>(this.sql, `SELECT COUNT(*) AS n FROM change_errors`)!.n;
    return {
      repo: this.repo,
      head_seq: this.head,
      active_agents: new Set(sessions.map((s) => s.agent)).size,
      active_changes: new Set(sessions.map((s) => s.change)).size,
      open_conflicts: open,
      ...(last ? { last_event_at: last.ts } : {}),
      policy: this.repoPolicy(),
    };
  }

  /** Debug/test view of active claims. */
  claimsFor(key: SymbolKey): Array<{ change: string; firm: boolean; source: string }> {
    const now = this.now();
    return this.claimsOnKey(key)
      .filter((c) => c.expires_at > now)
      .map((c) => ({ change: c.change, firm: c.firm, source: c.source }));
  }

  /** Complete dump of coordinator state (for replay-determinism checks). */
  dump(): Record<string, unknown[]> {
    const tables = ["events", "event_writes", "sessions", "changes", "change_reads", "change_writes", "claims", "inbox", "change_errors", "change_told", "owner_notices", "ops", "submit_queue", "key_history", "session_noted"];
    const out: Record<string, unknown[]> = {};
    for (const t of tables) out[t] = all(this.sql, `SELECT * FROM ${t} ORDER BY rowid`);
    out.meta = all(this.sql, `SELECT * FROM meta WHERE k != 'schema_version' ORDER BY k`);
    return out;
  }
}
