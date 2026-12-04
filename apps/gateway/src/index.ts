// Weft gateway: the HTTP + WebSocket binding of WCP v0.1 (docs/protocol/wcp-v0.md §2,
// §8, §9). Authenticates bearer tokens (spec §3), enforces scopes, and routes each repo's
// traffic to its RepoCoordinator Durable Object (THE ordered log). Repos and tokens live
// in the Registry Durable Object, managed through /v1/admin with WEFT_ADMIN_TOKEN.

import { decodeCursor, mergeFeed, validate, WCP_VERSION, WcpProtocolError, type ErrorCode, type EventPage, type EventRecord, type HistoryQuery, type RepoSummary } from "@weft/protocol";
import {
  canAccessRepo,
  hasScope,
  SOCKET_HEADERS,
  visibleRepos,
  type CoordinatorInit,
  type EventFilters,
  type EventQuery,
  type Grant,
  type RepoCoordinator,
  type Result,
} from "@weft/sequencer";
import { REPO_NAME, Registry, sha256Hex, type SpaceGrant, type TokenSpec } from "./registry";
import { readSessionCookie, spacesAdmin, spacesRoute, throttleNetwork, throttleSpace, type SpacesEnv, type SpacesKit } from "./spaces";
import { artifactsAdmin, artifactsRoute, forwardApproval, handleArtifactsBatch, startRevert, type ArtifactsEnv, type Kit } from "./artifacts";
import { billingAdmin, billingRoute, meterEvent, overAllowance, type BillingKit } from "./billing";
import { accountsAdmin, accountsRoute, type AccountsEnv, type AccountsKit } from "./accounts";
import { iriosRoute, type IriosKit } from "./irios";
import { stripeConfig } from "./stripe";

export { RepoCoordinator } from "@weft/sequencer";
export { Registry };

export interface Env extends ArtifactsEnv, SpacesEnv, AccountsEnv {
  WEFT_REPO: DurableObjectNamespace<RepoCoordinator>;
  WEFT_REGISTRY: DurableObjectNamespace<Registry>;
  /** Operator secret for /v1/admin (wrangler secret). The admin API is disabled when unset. */
  WEFT_ADMIN_TOKEN?: string;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const GRANT_CACHE_MS = 30_000;
const grantCache = new Map<string, { grant: Grant | null; exp: number }>();

class HttpError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

const baseHeaders = { "content-type": "application/json; charset=utf-8", "wcp-version": WCP_VERSION, "cache-control": "no-store" };

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...baseHeaders, ...extra } });
}

function errorResponse(code: ErrorCode, message: string, details?: Record<string, unknown>): Response {
  const err = new WcpProtocolError(code, message, details);
  return json(err.toJSON(), err.status, code === "rate_limited" ? { "retry-after": "1" } : {});
}

function unwrap<T>(r: Result<T>): T {
  if (r.ok) return r.value;
  throw new HttpError(r.error.error.code, r.error.error.message, r.error.error.details);
}

function bearer(req: Request): string | undefined {
  const h = req.headers.get("authorization");
  const m = h ? /^Bearer\s+(.+)$/i.exec(h.trim()) : null;
  return m?.[1]?.trim();
}

function timingSafeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

function registry(env: Env) {
  return env.WEFT_REGISTRY.get(env.WEFT_REGISTRY.idFromName("registry"));
}

function repoStub(env: Env, repo: string) {
  return env.WEFT_REPO.get(env.WEFT_REPO.idFromName(repo));
}

/**
 * A paired browser authenticates with its session cookie, and only for what the feed page does: GET the
 * repo list, the combined feed, a repo's events, and who-am-I; plus the page's own logout (which must also
 * carry a header no cross-site form can send). Everything else needs a bearer token.
 */
const COOKIE_READS = /^\/v1\/(?:viewer|feed|repos|repos\/[^/]+\/events(?:\/\d+)?)\/?$/;
function cookieToken(req: Request): string | undefined {
  const { pathname } = new URL(req.url);
  const read = (req.method === "GET" || req.method === "HEAD") && COOKIE_READS.test(pathname);
  const logout = req.method === "POST" && pathname === "/v1/viewer/logout" && req.headers.get("x-weft-feed") === "1";
  if (!read && !logout) return undefined;
  // A browser says where a request came from: never honour the cookie on a cross-site one.
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return undefined;
  return readSessionCookie(req);
}

async function authenticate(req: Request, env: Env): Promise<SpaceGrant> {
  const viaBearer = bearer(req);
  const token = viaBearer ?? cookieToken(req);
  if (!token) throw new HttpError("unauthorized", viaBearer === undefined && req.headers.has("cookie") ? "not paired (or the pairing ended)" : "missing bearer token");
  const key = await sha256Hex(token);
  const hit = grantCache.get(key);
  let grant: Grant | null;
  if (hit && hit.exp > Date.now()) grant = hit.grant;
  else {
    grant = await registry(env).verify(token);
    // Space grants: short cache, so a viewer sees new repos and a deleted space stops at once.
    grantCache.set(key, { grant, exp: Date.now() + (!grant || (grant as SpaceGrant).space ? 5_000 : GRANT_CACHE_MS) });
  }
  if (!grant) throw new HttpError("unauthorized", "invalid token");
  // A cookie only ever stands for a paired device, never for an owner, agent or lander key.
  if (viaBearer === undefined && (grant as SpaceGrant).role !== "device") throw new HttpError("unauthorized", "invalid token");
  // Hosted spaces: per-space rate limit and the deploy-time kill switch.
  await throttleSpace(env, spacesKit(env), grant as SpaceGrant);
  return grant as SpaceGrant;
}

/** Retention counter (counts only): one accepted event for a hosted space. Never fails the request. */
async function countSpaceEvent(env: Env, space: string): Promise<void> {
  try {
    await registry(env).recordSpaceEvent(space);
  } catch (e) {
    console.error("recordSpaceEvent failed", e instanceof Error ? e.message : String(e));
  }
}

function spacesKit(env: Env): SpacesKit {
  return {
    fail(code, message, details) {
      throw new HttpError(code, message, details);
    },
    json,
    readJson,
    authenticate: (req) => authenticate(req, env),
    bearer,
    isAdmin: (t) => Boolean(env.WEFT_ADMIN_TOKEN && t && timingSafeEqual(t, env.WEFT_ADMIN_TOKEN)),
    dropGrants: () => grantCache.clear(),
  };
}

/** What the billing module needs (docs/pricing.md): the same error mapping and JSON helpers as everything else. */
function billingKit(env: Env): BillingKit {
  return {
    fail(code, message, details) {
      throw new HttpError(code, message, details);
    },
    json,
    readJson,
    throttle: (req, bucket, extra) => throttleNetwork(env, spacesKit(env), req, bucket, extra),
    respond(e) {
      if (e instanceof HttpError) return errorResponse(e.code, e.message, e.details);
      throw e;
    },
  };
}

/** Accounts and `weft login` (accounts.ts): the billing helpers plus the bearer, an optional owner grant, and grant cache reset. */
function accountsKit(env: Env): AccountsKit {
  return {
    ...billingKit(env),
    bearer,
    async ownerGrant(req) {
      if (!bearer(req)) return undefined;
      try {
        const g = await authenticate(req, env);
        return g.role === "owner" && g.space ? g : undefined;
      } catch (e) {
        if (e instanceof HttpError && e.code === "unauthorized") return undefined;
        throw e;
      }
    },
    dropGrants: () => grantCache.clear(),
  };
}

/** Scope + repo check. A repo outside the token's list is 404 (do not leak existence). */
function authorize(g: Grant, scope: "agent" | "observe" | "human" | "system", repo?: string): void {
  if (repo !== undefined && !canAccessRepo(g, repo)) throw new HttpError("repo_not_found", `repo ${repo} not found`);
  if (!hasScope(g, scope)) throw new HttpError("forbidden", `token lacks scope ${scope}`);
  if (scope === "agent" && !g.agent) throw new HttpError("forbidden", "agent token is not bound to an agent");
}

async function readJson(req: Request, optional = false): Promise<unknown> {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > MAX_BODY_BYTES) throw new HttpError("payload_too_large", `body larger than ${MAX_BODY_BYTES} bytes`);
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) throw new HttpError("payload_too_large", `body larger than ${MAX_BODY_BYTES} bytes`);
  if (!text.trim()) {
    if (optional) return undefined;
    throw new HttpError("invalid_message", "empty body", { issues: [{ path: "", message: "body required" }] });
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError("invalid_message", "body is not JSON", { issues: [{ path: "", message: "invalid JSON" }] });
  }
}

function check<T>(name: string, v: unknown): T {
  const r = validate<T>(name, v);
  if (!r.ok) throw new HttpError("invalid_message", `invalid ${name}`, { issues: r.issues });
  return v as T;
}

function checkVersion(req: Request): void {
  const v = req.headers.get("wcp-version");
  if (v && v.split(".")[0] !== WCP_VERSION.split(".")[0])
    throw new HttpError("unsupported_version", `server speaks WCP ${WCP_VERSION}`, { supported: [`wcp/${WCP_VERSION}`] });
}

const list = (s: string | null) => (s ? s.split(",").map((x) => x.trim()).filter(Boolean) : undefined);
const int = (s: string | null, name: string): number | undefined => {
  if (s === null || s === "") return undefined;
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0) throw new HttpError("invalid_message", `${name} must be a non-negative integer`, { issues: [{ path: `/${name}`, message: "integer" }] });
  return n;
};

function eventQuery(u: URL): EventQuery {
  const filters: EventFilters = {};
  for (const f of ["kind", "agent", "task", "change", "status"] as const) {
    const v = list(u.searchParams.get(f));
    if (v) filters[f] = v;
  }
  const after = int(u.searchParams.get("after"), "after");
  const before = int(u.searchParams.get("before"), "before");
  const limit = int(u.searchParams.get("limit"), "limit");
  const tail = ["1", "true"].includes(u.searchParams.get("tail") ?? "");
  const include = list(u.searchParams.get("include")) ?? [];
  return {
    ...(after !== undefined ? { after } : {}),
    ...(before !== undefined ? { before } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(tail ? { tail } : {}),
    ...(include.includes("diff") ? { include_diff: true } : {}),
    ...(Object.keys(filters).length ? { filters } : {}),
  };
}

/** `GET /history` query (spec §9.7): `keys` (comma-separated and/or repeated), `since` (ISO), `limit`. Validated by the coordinator. */
function historyQueryOf(u: URL): HistoryQuery {
  const keys = u.searchParams.getAll("keys").flatMap((v) => list(v) ?? []);
  const since = u.searchParams.get("since");
  const limit = int(u.searchParams.get("limit"), "limit");
  return { keys, ...(since ? { since } : {}), ...(limit !== undefined ? { limit } : {}) };
}

/** Helpers handed to feature modules (./artifacts) so they share auth and error mapping. */
function kit(env: Env): Kit {
  return {
    fail(code, message, details) {
      throw new HttpError(code, message, details);
    },
    json,
    authenticate: (req) => authenticate(req, env),
    authorize,
    readJson,
  };
}

/** The Irios runs API (./irios): the Artifacts kit plus grant-cache reset (rotated agent tokens). */
function iriosKit(env: Env): IriosKit {
  return { ...kit(env), dropGrants: () => grantCache.clear() };
}

function forwardSocket(req: Request, env: Env, repo: string, headers: Record<string, string>): Promise<Response> {
  const h = new Headers(req.headers);
  h.delete("authorization");
  for (const v of Object.values(SOCKET_HEADERS)) h.delete(v);
  for (const [k, v] of Object.entries(headers)) h.set(k, v);
  return repoStub(env, repo).fetch(new Request(req.url, { method: "GET", headers: h }));
}

// ---------------------------------------------------------------------------- routes

async function route(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const u = new URL(req.url);
  const path = u.pathname.replace(/\/+$/, "") || "/";
  const m = req.method;
  const isWs = req.headers.get("upgrade")?.toLowerCase() === "websocket";

  if (path === "/" || path === "/v1" || path === "/v1/health")
    return json({ type: "health", service: "weft-gateway", protocol: `wcp/${WCP_VERSION}`, ok: true });

  if (path.startsWith("/v1/admin")) return admin(req, env, path, m);

  // ----- accounts (Clerk users on weft.mx) and `weft login` (off without CLERK_ISSUER)
  const ac = await accountsRoute(req, env, accountsKit(env), path);
  if (ac) return ac;

  // ----- hosted usage billing: Stripe webhook and Checkout return pages (off without Stripe secrets)
  const bl = await billingRoute(req, env, billingKit(env), path);
  if (bl) return bl;

  // ----- hosted spaces (`npx weft`): signup, space API, private feed page
  const sp = await spacesRoute(req, env, spacesKit(env), path);
  if (sp) return sp;

  // ----- Irios Cloud runs (otto-cloud): projects in the `irios` Artifacts namespace, one change per task, land-ok
  if (path.startsWith("/v1/irios/")) {
    const ir = await iriosRoute(req, env, iriosKit(env), path);
    if (ir) return ir;
  }

  checkVersion(req);

  // ----- observer: repo list + combined feed
  if (path === "/v1/repos" && m === "GET") {
    const g = await authenticate(req, env);
    authorize(g, "observe");
    const summaries = [...(await summariesFor(env, g)).values()];
    return conditional(req, { type: "repos", repos: summaries });
  }
  if (path === "/v1/feed" && m === "GET") {
    const g = await authenticate(req, env);
    authorize(g, "observe");
    return feed(req, u, env, g);
  }

  const rm = /^\/v1\/repos\/([^/]+)(\/.*)?$/.exec(path);
  if (!rm) throw new HttpError("not_found", `no route ${m} ${path}`);
  const repo = decodeURIComponent(rm[1]!);
  if (!REPO_NAME.test(repo)) throw new HttpError("repo_not_found", `repo ${repo} not found`);
  const rest = rm[2] ?? "";
  const stub = repoStub(env, repo);

  // Browsers cannot set upgrade headers: sockets may authenticate with a first `auth` frame.
  if (isWs && m === "GET") {
    const g = bearer(req) ? await authenticate(req, env) : undefined;
    if (rest === "/stream") {
      if (g) authorize(g, "observe", repo);
      const after = int(u.searchParams.get("after"), "after") ?? 0;
      return forwardSocket(req, env, repo, {
        [SOCKET_HEADERS.role]: "stream",
        [SOCKET_HEADERS.after]: String(after),
        ...(g ? { [SOCKET_HEADERS.grant]: JSON.stringify(g) } : {}),
      });
    }
    const wm = /^\/sessions\/([^/]+)\/ws$/.exec(rest);
    if (wm) {
      if (g) authorize(g, "agent", repo);
      // Submits over a socket are not metered, so a hosted space that is billed uses the HTTP API for them.
      if (g?.space && stripeConfig(env)) throw new HttpError("forbidden", "hosted spaces submit events over HTTP (POST /v1/repos/{repo}/sessions/{id}/events); agent WebSockets are not offered here");
      return forwardSocket(req, env, repo, {
        [SOCKET_HEADERS.role]: "agent",
        [SOCKET_HEADERS.session]: decodeURIComponent(wm[1]!),
        ...(g ? { [SOCKET_HEADERS.grant]: JSON.stringify(g) } : {}),
      });
    }
    throw new HttpError("not_found", `no socket at ${path}`);
  }

  // ----- Artifacts: candidates (forks + tokens + Change-Ids), changes, trunk tokens
  const ar = await artifactsRoute(req, env, kit(env), repo, rest);
  if (ar) return ar;

  const g = await authenticate(req, env);

  // ----- agent sessions (spec §8.2)
  if (rest === "/sessions" && m === "POST") {
    authorize(g, "agent", repo);
    const body = (await readJson(req)) as { agent?: { id?: string }; change?: string };
    if (body?.agent?.id !== g.agent) throw new HttpError("forbidden", "hello.agent.id does not match the token's agent");
    if (g.change && body.change !== g.change) throw new HttpError("forbidden", "hello.change does not match the token's change");
    return json(unwrap(await stub.op("hello", [body])), 201);
  }
  const sm = /^\/sessions\/([^/]+)(\/[a-z]+)?$/.exec(rest);
  if (sm) {
    authorize(g, "agent", repo);
    const sid = decodeURIComponent(sm[1]!);
    const sub = sm[2] ?? "";
    const owner = g.agent!;
    if (sub === "" && m === "DELETE") {
      const body = (await readJson(req, true)) as { reason?: string } | undefined;
      if (body !== undefined) check("Bye", body);
      unwrap(await stub.op("bye", [sid, body?.reason, owner]));
      return new Response(null, { status: 204, headers: { "wcp-version": WCP_VERSION } });
    }
    if (m !== "POST") throw new HttpError("not_found", `no route ${m} ${path}`);
    switch (sub) {
      case "/events": {
        const key = req.headers.get("idempotency-key") ?? undefined;
        if (key !== undefined && (key.length === 0 || key.length > 128))
          throw new HttpError("invalid_message", "Idempotency-Key must be 1..128 chars", { issues: [{ path: "", message: "Idempotency-Key" }] });
        // Hosted usage billing: a free space that used its monthly allowance is refused (adapters fail open and say so).
        const refused = overAllowance(env, g, json);
        if (refused) return refused;
        const body = await readJson(req);
        const res = unwrap(await stub.op("submit", [sid, body, { owner, ...(key ? { idempotencyKey: key } : {}) }])) as { seq?: number | null };
        if (g.space) await countSpaceEvent(env, g.space);
        // Hosted usage billing: one unit per event that entered the log (accepting `check`s have seq null and are free).
        if (typeof res.seq === "number") meterEvent(env, ctx, g);
        return json(res);
      }
      case "/inbox": {
        const body = check<{ ack?: number }>("InboxDrain", (await readJson(req, true)) ?? { type: "inbox.drain" });
        return json(unwrap(await stub.op("drain", [sid, body.ack, owner])));
      }
      case "/heartbeat":
        check("Heartbeat", (await readJson(req, true)) ?? { type: "heartbeat" });
        return json(unwrap(await stub.op("heartbeat", [sid, owner])));
      case "/gate": {
        const body = check<{ gate: string }>("Gate", await readJson(req));
        return json(unwrap(await stub.op("gate", [sid, body, owner])));
      }
    }
    throw new HttpError("not_found", `no route ${m} ${path}`);
  }

  // ----- history (spec §9.7): reverts, refused edits and finished negotiations of symbol keys.
  // An agent token reads its own repo's history (no observe scope needed); observers read it too.
  // A repo outside the token's list is 404, as everywhere.
  if (rest === "/history" && m === "GET") {
    if (!canAccessRepo(g, repo)) throw new HttpError("repo_not_found", `repo ${repo} not found`);
    if (!((hasScope(g, "agent") && g.agent) || hasScope(g, "observe"))) throw new HttpError("forbidden", "history needs an agent token of this repo or the observe scope");
    return json(unwrap(await stub.history(historyQueryOf(u))));
  }

  // ----- observer (spec §9.3)
  if (rest === "/events" && m === "GET") {
    authorize(g, "observe", repo);
    return json(unwrap(await stub.events(eventQuery(u))));
  }
  const em = /^\/events\/(\d+)$/.exec(rest);
  if (em && m === "GET") {
    authorize(g, "observe", repo);
    return json(unwrap(await stub.event(Number(em[1]))));
  }
  // Recorded dependencies of a change and whether they hold its landing (spec §6.7, §9.8). A query
  // parameter, since change ids contain `/` (default `<agent>/<task>`). Open to the repo's agents as
  // history is (§9.7): `weft deps --pr` and MCP `weft_deps` read it with the checkout's agent token.
  if (rest === "/dependencies" && m === "GET") {
    if (!canAccessRepo(g, repo)) throw new HttpError("repo_not_found", `repo ${repo} not found`);
    if (!((hasScope(g, "agent") && g.agent) || hasScope(g, "observe"))) throw new HttpError("forbidden", "dependencies needs an agent token of this repo or the observe scope");
    const change = u.searchParams.get("change");
    if (!change) throw new HttpError("invalid_message", "change required", { issues: [{ path: "/change", message: "query parameter change=<change id>" }] });
    return json(unwrap(await stub.dependencies(change)));
  }
  if (rest === "/stream") throw new HttpError("invalid_message", "stream requires a WebSocket upgrade", { issues: [{ path: "", message: "upgrade: websocket" }] });

  // ----- human actions (spec §9.6); attributed to the token's principal, never the body
  if (rest === "/actions" && m === "POST") {
    authorize(g, "human", repo);
    const body = (await readJson(req)) as { action?: string; change?: string; reason?: string };
    const res = unwrap(await stub.op("action", [g.principal, body])) as { record?: { status?: string; payload?: { target?: { seq?: number; op_id?: string } } } };
    const rec = res.record ?? {};
    // B8: `undo` starts RevertOperation; `approve` releases a waiting BestOfN.
    let workflow: string | null = null;
    if (rec.status === "accepted" && body.action === "undo" && env.WEFT_REVERT_OPERATION) {
      const t = rec.payload?.target ?? {};
      workflow = await startRevert(env, kit(env), { repo, ...(t.op_id ? { op_id: t.op_id } : { seq: t.seq! }), reason: body.reason ?? "undo", requested_by: g.principal, requested_by_type: "human" });
    }
    if (rec.status === "accepted" && body.action === "approve" && typeof body.change === "string") workflow = await forwardApproval(env, repo, body.change, g.principal);
    return json(workflow ? { ...res, workflow } : res);
  }

  // ----- system writers (spec §9.1): landing queue, revert workflow
  if (rest === "/system/events" && m === "POST") {
    authorize(g, "system", repo);
    const draft = check("EventDraft", await readJson(req));
    return json(unwrap(await stub.op("system", [draft, { type: "system", id: g.principal }])));
  }
  if (rest === "/system/queue" && m === "GET") {
    authorize(g, "system", repo);
    return json({ type: "queue", repo, entries: unwrap(await stub.landingQueue(list(u.searchParams.get("status")))) });
  }
  if (rest === "/system/queue" && m === "POST") {
    authorize(g, "system", repo);
    const body = (await readJson(req)) as { change?: unknown; note?: unknown; id?: unknown; status?: unknown; claim?: unknown; ids?: unknown };
    const note = typeof body.note === "string" ? body.note : undefined;
    // Batched landing: the leader claims queued entries behind it (one atomic DO step).
    if (typeof body.claim === "number") {
      if (!Array.isArray(body.ids) || body.ids.length > 64 || !body.ids.every((x) => typeof x === "number" && Number.isInteger(x)))
        throw new HttpError("invalid_message", "ids must be an array of up to 64 integers", { issues: [{ path: "/ids", message: "integer[]" }] });
      return json({ type: "queue", repo, entries: unwrap(await stub.op("queue_claim", [body.claim, body.ids, note])) });
    }
    if (typeof body.id === "number" && typeof body.status === "string") {
      if (!["queued", "landing", "landed", "failed", "cancelled"].includes(body.status))
        throw new HttpError("invalid_message", "bad status", { issues: [{ path: "/status", message: "enum" }] });
      return json(unwrap(await stub.op("queue_status", [body.id, body.status, note])));
    }
    if (typeof body.change !== "string") throw new HttpError("invalid_message", "change required", { issues: [{ path: "/change", message: "string" }] });
    return json(unwrap(await stub.op("enqueue", [body.change, g.principal, note])), 201);
  }
  if (rest === "/system/ops" && m === "GET") {
    authorize(g, "system", repo);
    return json({ type: "ops", repo, ops: unwrap(await stub.ops()) });
  }

  throw new HttpError("not_found", `no route ${m} ${path}`);
}

/**
 * Summaries of the repos a grant can see, in repo order. They come from the Registry's summary table (one call):
 * a poll must not wake every repo's Durable Object. A repo with no row yet (created before summaries existed, or
 * never mutated since) is asked once and its row stored, so the fallback runs once per repo.
 */
async function summariesFor(env: Env, g: Grant, only?: string[]): Promise<Map<string, RepoSummary>> {
  const reg = registry(env);
  const rows = await reg.repoSummaries();
  const visible = new Set(visibleRepos(g, rows.map((r) => r.repo)));
  const out = new Map<string, RepoSummary>();
  const missing: string[] = [];
  for (const r of rows) {
    if (!visible.has(r.repo) || (only && !only.includes(r.repo))) continue;
    if (r.summary) out.set(r.repo, r.summary);
    else missing.push(r.repo);
  }
  const filled = await Promise.all(
    missing.map(async (repo) => {
      const res = await repoStub(env, repo).summary();
      if (!res.ok) return undefined;
      await reg.putSummary(res.value);
      return res.value as RepoSummary;
    }),
  );
  for (const s of filled) if (s) out.set(s.repo, s);
  return new Map([...out.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** A JSON body with a strong ETag; a matching If-None-Match gets 304 and an empty body. */
async function conditional(req: Request, body: unknown): Promise<Response> {
  const text = JSON.stringify(body);
  const etag = `"${(await sha256Hex(text)).slice(0, 32)}"`;
  const inm = req.headers.get("if-none-match");
  const hit = inm !== null && inm.split(",").some((t) => t.trim().replace(/^W\//, "") === etag || t.trim() === "*");
  if (hit) return new Response(null, { status: 304, headers: { ...baseHeaders, etag, "content-type": "application/json; charset=utf-8" } });
  return new Response(text, { status: 200, headers: { ...baseHeaders, etag } });
}

/** How many repos the tail path asks per round (parallel). */
const TAIL_BATCH = 6;

/** Combined change log across visible repos (spec §9.5). */
async function feed(req: Request, u: URL, env: Env, g: Grant): Promise<Response> {
  const wanted = list(u.searchParams.get("repos"));
  const sums = await summariesFor(env, g, wanted);
  const repos = [...sums.keys()];
  const limit = Math.min(Math.max(1, int(u.searchParams.get("limit"), "limit") ?? 100), 500);
  const tail = ["1", "true"].includes(u.searchParams.get("tail") ?? "");
  let cursor: Record<string, number>;
  try {
    cursor = decodeCursor(u.searchParams.get("after"));
  } catch (e) {
    throw new HttpError("invalid_message", `bad cursor: ${(e as Error).message}`, { issues: [{ path: "/after", message: "cursor" }] });
  }
  // Nothing moved since the client's last poll: same answer, no repo object woken. (The ETag is the heads + the query.)
  const state = JSON.stringify([u.search, repos.map((r) => [r, sums.get(r)!.head_seq])]);
  const inm = req.headers.get("if-none-match");
  const etag = `"${(await sha256Hex(state)).slice(0, 32)}"`;
  if (inm !== null && inm.split(",").some((t) => t.trim().replace(/^W\//, "") === etag || t.trim() === "*"))
    return new Response(null, { status: 304, headers: { ...baseHeaders, etag } });

  const fetchPage = async (r: string): Promise<readonly [string, { events: EventRecord[]; has_more: boolean; head_seq: number }]> => {
    const p = unwrap(await repoStub(env, r).events(tail ? { tail: true, limit } : { after: cursor[r] ?? 0, limit })) as EventPage;
    return [r, { events: p.events, has_more: p.has_more, head_seq: p.head_seq }] as const;
  };
  const pages: Array<readonly [string, { events: EventRecord[]; has_more: boolean; head_seq: number }]> = [];
  if (!tail) {
    // Only repos that advanced past the cursor can have anything new.
    for (const p of await Promise.all(repos.filter((r) => sums.get(r)!.head_seq > (cursor[r] ?? 0)).map(fetchPage))) pages.push(p);
  } else {
    // Newest `limit` events overall: walk repos from the most recently active, a few at a time, and stop once the
    // limit-th newest event found is newer than the latest event of every repo not yet asked.
    const order = repos
      .filter((r) => sums.get(r)!.head_seq > 0)
      .sort((a, b) => {
        const ta = sums.get(a)!.last_event_at ?? "\uffff";
        const tb = sums.get(b)!.last_event_at ?? "\uffff";
        return ta < tb ? 1 : ta > tb ? -1 : a < b ? -1 : 1;
      });
    const stamps: string[] = [];
    let at = 0;
    while (at < order.length) {
      for (const p of await Promise.all(order.slice(at, at + TAIL_BATCH).map(fetchPage))) {
        pages.push(p);
        for (const e of p[1].events) stamps.push(e.ts);
      }
      at += TAIL_BATCH;
      if (at >= order.length) break;
      stamps.sort();
      const nth = stamps.length >= limit ? stamps[stamps.length - limit]! : undefined;
      if (nth !== undefined && nth > (sums.get(order[at]!)!.last_event_at ?? "\uffff")) break;
    }
    // Repos not asked still get a cursor entry at their head, so the next poll does not replay their history.
    const asked = new Set(pages.map(([r]) => r));
    for (const r of repos) if (!asked.has(r)) pages.push([r, { events: [], has_more: false, head_seq: sums.get(r)!.head_seq }]);
  }
  const res = json(mergeFeed(Object.fromEntries(pages), cursor, limit, tail ? { tail: true } : {}));
  res.headers.set("etag", etag);
  return res;
}

async function admin(req: Request, env: Env, path: string, m: string): Promise<Response> {
  const token = bearer(req);
  if (!env.WEFT_ADMIN_TOKEN) throw new HttpError("forbidden", "admin API disabled");
  if (!token || !timingSafeEqual(token, env.WEFT_ADMIN_TOKEN)) throw new HttpError("unauthorized", "admin token required");
  const reg = registry(env);
  if (path === "/v1/admin/repos" && m === "GET") return json({ repos: await reg.listRepos() });
  if (path === "/v1/admin/repos" && m === "POST") {
    const r = await reg.createRepo((await readJson(req)) as CoordinatorInit);
    if ("error" in r) throw new HttpError("invalid_message", r.error, { issues: [{ path: "", message: r.error }] });
    return json(r, r.created ? 201 : 200);
  }
  // Operator: erase one repo that belongs to no hosted space (irreversible). The repo name must be repeated in ?confirm=.
  const dm = /^\/v1\/admin\/repos\/([^/]+)$/.exec(path);
  if (dm && m === "DELETE") {
    const repo = decodeURIComponent(dm[1]!);
    if (new URL(req.url).searchParams.get("confirm") !== repo) throw new HttpError("invalid_message", "repeat the repo name as ?confirm=<repo> to erase it", { issues: [{ path: "/confirm", message: "must equal the repo" }] });
    const r = await reg.eraseRepo(repo);
    if ("error" in r) throw new HttpError(r.code === "space" ? "forbidden" : "repo_not_found", r.error);
    grantCache.clear();
    return json(r);
  }
  // Operator: apply the claims policy (spec §7.5) — the one journaled step that moves a repo
  // created before the policy onto claim leases. Body: {"claims": {"lease_ms", "firm_max_ms"}}.
  const pm = /^\/v1\/admin\/repos\/([^/]+)\/policy$/.exec(path);
  if (pm && m === "POST") {
    const repo = decodeURIComponent(pm[1]!);
    if (!REPO_NAME.test(repo) || !(await reg.listRepos()).some((r) => r.repo === repo)) throw new HttpError("repo_not_found", `unknown repo ${repo}`);
    const body = (await readJson(req)) as { claims?: unknown };
    return json(unwrap(await repoStub(env, repo).op("policy", [{ claims: body?.claims }])));
  }
  if (path === "/v1/admin/tokens" && m === "GET") return json({ tokens: await reg.listTokens() });
  if (path === "/v1/admin/tokens" && m === "POST") {
    const r = await reg.issueToken((await readJson(req)) as TokenSpec);
    if ("error" in r) throw new HttpError("invalid_message", r.error, { issues: [{ path: "", message: r.error }] });
    return json(r, 201);
  }
  const tm = /^\/v1\/admin\/tokens\/([^/]+)$/.exec(path);
  if (tm && m === "DELETE") {
    const ok = await reg.revoke(decodeURIComponent(tm[1]!));
    grantCache.clear();
    if (!ok) throw new HttpError("not_found", "no such active token");
    return new Response(null, { status: 204 });
  }
  const ba = await billingAdmin(req, env, billingKit(env), path);
  if (ba) return ba;
  const acA = await accountsAdmin(req, env, billingKit(env), path);
  if (acA) return acA;
  const sa = await spacesAdmin(req, env, spacesKit(env), path);
  if (sa) return sa;
  const aa = await artifactsAdmin(req, env, kit(env), path);
  if (aa) return aa;
  throw new HttpError("not_found", `no route ${m} ${path}`);
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await route(req, env, ctx);
    } catch (e) {
      if (e instanceof HttpError || e instanceof WcpProtocolError) return errorResponse(e.code, e.message, e.details);
      console.error("gateway internal error", e instanceof Error ? e.stack : String(e));
      return errorResponse("internal", "internal error");
    }
  },
  /** Queue `weft-artifacts-events`: Artifacts `pushed` events -> revisions + WCP checkpoints. */
  async queue(batch: MessageBatch<unknown>, env: Env, _ctx: ExecutionContext): Promise<void> {
    await handleArtifactsBatch(batch, env);
  },
} satisfies ExportedHandler<Env>;
