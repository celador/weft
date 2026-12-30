// Irios Cloud runs on this gateway (otto-cloud docs/RUNS.md §4, docs/TASKS.md §5).
//
// A project lives in the Artifacts namespace `irios` (WEFT_IRIOS_NAMESPACE, binding IRIOS_ARTIFACTS) as
// `<tenant>.<project>`; it is also the Weft repo of the same name. All of a tenant's runs share one Weft agent,
// `<tenant>-runs`, and a task is one Weft change, `<tenant>-runs/<task>`, on the run's fork (otto-cloud names forks
// `<tenant>.weft-<project>-<run id>`). Pushes to the fork's run branch (default `wt/<task>`) reach the queue
// `weft-artifacts-events` through a per-fork event subscription, become a WCP `checkpoint` and start ProcessRevision,
// which rebases the revision onto trunk in the sandbox and records the trunk sha it validated. `land-ok` turns that
// into a verdict otto-cloud mints its 5-minute project write token from; the run container then lands with
// `git push --force-with-lease=main:<trunkSha>` (landByPush) and reports it back with `landed`.
//
//   POST   /v1/irios/runs            ensure: Registry repo + coordinator, trunk binding (namespace irios), the task's
//                                    change on its fork (adopted, or forked from the project), the fork's push
//                                    subscription, the change registered for `<tenant>-runs` (seniority = priority),
//                                    and the first time per repo the `<tenant>-runs` agent token (plaintext once)
//   GET    /v1/irios/runs/status     ?tenant=&project=&task=  claim status (waits / contended / open errors / holds)
//                                    and the newest revision with what ProcessRevision found
//   POST   /v1/irios/runs/land-ok    {tenant, project, task, sha?}  -> {allow, trunkSha, sha, ref, reason, ...}
//   POST   /v1/irios/runs/push       {tenant, project, task, sha, before?}  report a run-branch push the queue has not
//                                    delivered (a push within seconds of the subscription's creation is not
//                                    delivered at all); same path as the queue event, idempotent per (change, sha)
//   POST   /v1/irios/runs/landed     {tenant, project, task, sha, before}  record the landing (WCP `land`, D1)
//   DELETE /v1/irios/runs            ?tenant=&project=&task=[&delete_fork=1]  abandon the change
//
// Auth: a gateway token with scope `system` covering the repo (otto-cloud holds one with repos "*"). Every route
// refuses a project outside the Irios namespace, a fork outside the tenant's prefix and a change of another agent.

import { artifactsErrorCode, withRepo, type ArtifactsLike } from "@weft/artifacts";
import type { EventDraft, EventRecord } from "@weft/protocol";
import { redactText, type ClaimStatus, type Grant, type Result } from "@weft/sequencer";
import { abandonInCoordinator, bindingFor, ingest, iriosNs, publicChange, subscriber, type ArtifactsEnv, type ChangeRow, type Kit, type TrunkRow } from "./artifacts";
import type { Registry } from "./registry";
import { REPO_NAME, sha256Hex } from "./registry";

export interface IriosEnv extends ArtifactsEnv {
  WEFT_REGISTRY: DurableObjectNamespace<Registry>;
}

export interface IriosKit extends Kit {
  /** Forget cached grants (a rotated agent token must stop working at once). */
  dropGrants(): void;
}

const TENANT = /^[a-z0-9][a-z0-9-]{0,40}$/;
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const TASK = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ARTIFACTS_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const SHA = /^[0-9a-f]{40}$/;
/** Revision results ProcessRevision can land from (store.revisionStatus). */
const LANDABLE = new Set(["processed"]);
const PENDING = new Set(["recorded", "queued", "processing"]);
const REGISTRATION_CAPS = { level: 0, observe: "async", inject: false, deny_edit: false, refuse_stop: false, commit_gate: false } as const;

type Names = { tenant: string; project: string; task: string; repo: string; agent: string; change: string };
type RevisionRow = { sha: string; status: string; onto_sha: string | null; rebased_sha: string | null; layer: string | null; workflow_id: string | null; processed_at: number | null; received_at: number; seq: number | null };

export type LandVerdict = {
  type: "irios.land_ok";
  allow: boolean;
  repo: string;
  change: string;
  /** Trunk sha ProcessRevision validated the revision against: the `--force-with-lease=main:<trunkSha>` value. */
  trunkSha: string | null;
  /** The commit to push to trunk: the rebased result when ProcessRevision rebased, else the pushed head. */
  sha: string | null;
  /** Fork ref holding `sha` (the run branch, or refs/heads/weft/rebased). */
  ref: string | null;
  /** Machine reason: ok | unknown_change | not_open | no_revision | stale_revision | processing | conflict | failed |
   *  tests_failed | blocked | claim_wait | claim_die | held. */
  reason: string;
  detail?: string;
  claims?: ClaimStatus;
};

function names(k: Kit, src: Record<string, unknown>): Names {
  const tenant = typeof src.tenant === "string" ? src.tenant : "";
  const project = typeof src.project === "string" ? src.project : "";
  const task = typeof src.task === "string" ? src.task : "";
  const issues = [
    ...(TENANT.test(tenant) ? [] : [{ path: "/tenant", message: TENANT.source }]),
    ...(PROJECT.test(project) ? [] : [{ path: "/project", message: PROJECT.source }]),
    ...(TASK.test(task) ? [] : [{ path: "/task", message: TASK.source }]),
  ];
  if (issues.length) k.fail("invalid_message", "tenant, project and task are required", { issues });
  const repo = `${tenant}.${project}`;
  if (!REPO_NAME.test(repo)) k.fail("invalid_message", `project name too long: ${repo} must match ${REPO_NAME.source}`, { issues: [{ path: "/project", message: "length" }] });
  const agent = `${tenant}-runs`;
  return { tenant, project, task, repo, agent, change: `${agent}/${task}` };
}

function db(env: IriosEnv, k: Kit): D1Database {
  if (!env.WEFT_DB) k.fail("internal", "D1 binding WEFT_DB is not configured");
  return env.WEFT_DB!;
}
function irios(env: IriosEnv, k: Kit): ArtifactsLike {
  const a = bindingFor(env, iriosNs(env));
  if (!a) k.fail("unavailable", `Artifacts binding IRIOS_ARTIFACTS (namespace ${iriosNs(env)}) is not configured`);
  return a!;
}
const registry = (env: IriosEnv) => env.WEFT_REGISTRY.get(env.WEFT_REGISTRY.idFromName("registry"));
const coordinator = (env: IriosEnv, repo: string) => env.WEFT_REPO.get(env.WEFT_REPO.idFromName(repo));

async function trunkRow(env: IriosEnv, k: Kit, n: Names): Promise<TrunkRow | null> {
  const t = await db(env, k).prepare(`SELECT * FROM artifacts_repos WHERE repo = ?`).bind(n.repo).first<TrunkRow>();
  if (t && t.namespace !== iriosNs(env)) k.fail("forbidden", `repo ${n.repo} is bound to Artifacts namespace ${t.namespace}, not ${iriosNs(env)}`);
  return t;
}
async function changeRow(env: IriosEnv, k: Kit, n: Names): Promise<ChangeRow | null> {
  const c = await db(env, k).prepare(`SELECT * FROM changes WHERE id = ?`).bind(n.change).first<ChangeRow>();
  if (c && (c.repo !== n.repo || c.namespace !== iriosNs(env))) k.fail("forbidden", `change ${n.change} belongs to ${c.repo} (${c.namespace})`);
  return c;
}
async function latestRevision(d: D1Database, change: string, sha: string | null): Promise<RevisionRow | null> {
  if (!sha) return null;
  return d.prepare(`SELECT sha, status, onto_sha, rebased_sha, layer, workflow_id, processed_at, received_at, seq FROM revisions WHERE change_id = ? AND sha = ?`).bind(change, sha).first<RevisionRow>();
}
/** The error ProcessRevision recorded for a revision (its `rebase` evidence), redacted and bounded; null when none. */
async function rebaseError(d: D1Database, change: string, sha: string): Promise<string | null> {
  const row = await d.prepare(`SELECT data FROM evidence WHERE change_id = ? AND sha = ? AND kind = 'rebase' ORDER BY id DESC LIMIT 1`).bind(change, sha).first<{ data: string | null }>();
  try {
    const error = (JSON.parse(row?.data ?? "{}") as { error?: unknown }).error;
    return typeof error === "string" && error ? redactText(error).text.slice(0, 500) : null;
  } catch {
    return null; // evidence is cut at 60 kB, so it may not parse
  }
}
async function claimStatusOf(env: IriosEnv, n: Names): Promise<ClaimStatus | null> {
  const r = (await coordinator(env, n.repo).claimStatus(n.change)) as unknown as Result<ClaimStatus>;
  return r.ok ? r.value : null;
}

// ---------------------------------------------------------------------------- routes

export async function iriosRoute(req: Request, env: IriosEnv, k: IriosKit, path: string): Promise<Response | null> {
  const m = req.method;
  const u = new URL(req.url);
  if (path === "/v1/irios/runs" && m === "POST") {
    const g = await k.authenticate(req);
    const body = ((await k.readJson(req)) ?? {}) as Record<string, unknown>;
    const n = names(k, body);
    k.authorize(g, "system", n.repo);
    return ensureRun(env, k, n, body, g);
  }
  if (path === "/v1/irios/runs" && m === "DELETE") {
    const g = await k.authenticate(req);
    const n = names(k, Object.fromEntries(u.searchParams));
    k.authorize(g, "system", n.repo);
    return abandonRun(env, k, n, ["1", "true"].includes(u.searchParams.get("delete_fork") ?? ""));
  }
  if (path === "/v1/irios/runs/status" && m === "GET") {
    const g = await k.authenticate(req);
    const n = names(k, Object.fromEntries(u.searchParams));
    k.authorize(g, "system", n.repo);
    return runStatus(env, k, n);
  }
  if (path === "/v1/irios/runs/land-ok" && m === "POST") {
    const g = await k.authenticate(req);
    const body = ((await k.readJson(req)) ?? {}) as Record<string, unknown>;
    const n = names(k, body);
    k.authorize(g, "system", n.repo);
    if (body.sha !== undefined && (typeof body.sha !== "string" || !SHA.test(body.sha))) k.fail("invalid_message", "sha must be a 40-hex commit id", { issues: [{ path: "/sha", message: SHA.source }] });
    return k.json(await landOk(env, k, n, body.sha as string | undefined));
  }
  if (path === "/v1/irios/runs/push" && m === "POST") {
    const g = await k.authenticate(req);
    const body = ((await k.readJson(req)) ?? {}) as Record<string, unknown>;
    const n = names(k, body);
    k.authorize(g, "system", n.repo);
    if (typeof body.sha !== "string" || !SHA.test(body.sha)) k.fail("invalid_message", "sha must be a 40-hex commit id", { issues: [{ path: "/sha", message: SHA.source }] });
    if (body.before !== undefined && (typeof body.before !== "string" || !SHA.test(body.before))) k.fail("invalid_message", "before must be a 40-hex commit id", { issues: [{ path: "/before", message: SHA.source }] });
    return reportPush(env, k, n, body.sha as string, (body.before as string | undefined) ?? null, typeof body.subject === "string" ? body.subject.slice(0, 200) : undefined, g.principal);
  }
  if (path === "/v1/irios/runs/landed" && m === "POST") {
    const g = await k.authenticate(req);
    const body = ((await k.readJson(req)) ?? {}) as Record<string, unknown>;
    const n = names(k, body);
    k.authorize(g, "system", n.repo);
    for (const f of ["sha", "before"] as const)
      if (typeof body[f] !== "string" || !SHA.test(body[f] as string)) k.fail("invalid_message", `${f} must be a 40-hex commit id`, { issues: [{ path: `/${f}`, message: SHA.source }] });
    return recordLanded(env, k, n, body.sha as string, body.before as string, g.principal, typeof body.note === "string" ? body.note.slice(0, 300) : undefined);
  }
  if (path.startsWith("/v1/irios/")) k.fail("not_found", `no route ${m} ${path}`);
  return null;
}

// ---------------------------------------------------------------------------- ensure

async function ensureRun(env: IriosEnv, k: IriosKit, n: Names, body: Record<string, unknown>, g: Grant): Promise<Response> {
  const d = db(env, k);
  const a = irios(env, k);
  const ns = iriosNs(env);
  const branch = body.branch === undefined ? `wt/${n.task}` : typeof body.branch === "string" && BRANCH.test(body.branch) && !body.branch.includes("..") ? body.branch : k.fail("invalid_message", "bad branch", { issues: [{ path: "/branch", message: BRANCH.source }] });
  const forkWanted = body.fork === undefined ? `${n.tenant}.weft-${n.project}-${n.task}`.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 63) : body.fork;
  if (typeof forkWanted !== "string" || !ARTIFACTS_NAME.test(forkWanted)) k.fail("invalid_message", "bad fork name", { issues: [{ path: "/fork", message: ARTIFACTS_NAME.source }] });
  if (!(forkWanted as string).startsWith(`${n.tenant}.`) || forkWanted === n.repo) k.fail("forbidden", `fork ${String(forkWanted)} is outside tenant ${n.tenant}'s prefix (${n.tenant}.*)`);
  const priority = body.priority === undefined ? 0 : body.priority;
  if (typeof priority !== "number" || !Number.isInteger(priority) || priority < -1000 || priority > 1000) k.fail("invalid_message", "priority must be an integer -1000..1000", { issues: [{ path: "/priority", message: "int" }] });
  const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 500) : null;
  const created = { repo: false, trunk: false, change: false, fork: false, registered: false };

  // 1. The Weft repo (Registry + its coordinator) and the trunk binding (namespace irios).
  let trunk = await trunkRow(env, k, n);
  if (!trunk) {
    const r = (await registry(env).createRepo({ repo: n.repo })) as { created: boolean } | { error: string };
    if ("error" in r) k.fail("invalid_reference", `repo ${n.repo}: ${r.error}`);
    created.repo = (r as { created: boolean }).created;
    let info: { defaultBranch: string; remote: string };
    try {
      info = await withRepo(a, n.repo, (x) => x.info());
    } catch (e) {
      if (artifactsErrorCode(e) === "NOT_FOUND") k.fail("not_found", `Artifacts project ${n.repo} not found in namespace ${ns}`);
      throw e;
    }
    const now = Date.now();
    await d
      .prepare(`INSERT INTO artifacts_repos (repo, namespace, trunk, default_branch, remote, created_at, config) VALUES (?, ?, ?, ?, ?, ?, NULL) ON CONFLICT (repo) DO NOTHING`)
      .bind(n.repo, ns, n.repo, info!.defaultBranch, info!.remote, now)
      .run();
    trunk = (await trunkRow(env, k, n))!;
    created.trunk = true;
  }

  // 2. The task's change on its fork: adopt the named fork, or fork the project when it does not exist yet.
  let row = await changeRow(env, k, n);
  if (row && row.status !== "open") k.fail("invalid_reference", `change ${n.change} is ${row.status}`);
  const sub = subscriber(env);
  if (!row || row.fork !== forkWanted || row.default_branch !== branch) {
    let remote: string;
    try {
      remote = (await withRepo(a, forkWanted as string, (x) => x.info())).remote;
    } catch (e) {
      if (artifactsErrorCode(e) !== "NOT_FOUND") throw e;
      const f = await withRepo(a, trunk.trunk, (t) => t.fork(forkWanted as string, { defaultBranchOnly: true, description: `Irios run fork for ${n.change}` }));
      await withRepo(a, forkWanted as string, (x) => x.revokeToken(f.token)).catch(() => false);
      remote = f.remote;
      created.fork = true;
    }
    const now = Date.now();
    if (!row) {
      await d
        .prepare(`INSERT INTO tasks (repo, id, title, status, candidates, created_at, updated_at) VALUES (?, ?, ?, 'open', 1, ?, ?) ON CONFLICT (repo, id) DO UPDATE SET title = COALESCE(excluded.title, tasks.title), candidates = MAX(tasks.candidates, 1), updated_at = excluded.updated_at`)
        .bind(n.repo, n.task, title, now, now)
        .run();
      await d
        .prepare(
          `INSERT INTO changes (id, repo, task, n, agent, namespace, fork, remote, default_branch, status, subscription_id, subscription_status, subscription_error, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, 'open', NULL, 'pending', NULL, ?, ?)`,
        )
        .bind(n.change, n.repo, n.task, n.agent, ns, forkWanted, remote!, branch, now, now)
        .run();
      created.change = true;
    } else {
      // A new run of the task on another fork (or branch): the change follows it; the old fork's subscription goes.
      if (row.subscription_id && row.fork !== forkWanted && sub) await sub.unsubscribe(row.subscription_id).catch(() => undefined);
      await d
        .prepare(
          `UPDATE changes SET fork = ?, remote = ?, default_branch = ?, head_sha = NULL,
             subscription_id = CASE WHEN fork = ? THEN subscription_id ELSE NULL END,
             subscription_status = CASE WHEN fork = ? THEN subscription_status ELSE 'pending' END, updated_at = ? WHERE id = ?`,
        )
        .bind(forkWanted, remote!, branch, forkWanted, forkWanted, now, n.change)
        .run();
    }
    row = (await changeRow(env, k, n))!;
  }

  // 3. The fork's push subscription (queue weft-artifacts-events). Without WEFT_CF_API_TOKEN it stays pending.
  if (row.subscription_status !== "active" && sub) {
    let id: string | null = null;
    let status = "failed";
    let err: string | null = null;
    try {
      id = (await sub.subscribePushes(ns, row.fork)).id;
      status = "active";
    } catch (e) {
      err = (e as Error).message.slice(0, 500);
    }
    await d.prepare(`UPDATE changes SET subscription_id = ?, subscription_status = ?, subscription_error = ?, updated_at = ? WHERE id = ?`).bind(id, status, err, Date.now(), n.change).run();
    row = (await changeRow(env, k, n))!;
  }

  // 4. Register the change for `<tenant>-runs` (a change belongs to the agent whose hello created it, WCP §8.2), so
  // the task's priority is its seniority and `landed` can log `land`. A registered change just gets a new session.
  const stub = coordinator(env, n.repo);
  const known = (await stub.dependencies(n.change)) as unknown as Result<unknown>;
  if (!known.ok) {
    const hello = { type: "hello", protocol: "wcp/0.1", agent: { id: n.agent, harness: "irios-cloud" }, capabilities: REGISTRATION_CAPS, task: { id: n.task, priority }, change: n.change };
    const w = (await stub.op("hello", [hello])) as unknown as Result<{ session: string }>;
    if (!w.ok) k.fail("invalid_reference", `register ${n.change}: ${w.error.error.message}`);
    await stub.op("bye", [w.value.session, "registered by irios-cloud", n.agent]);
    created.registered = true;
  }

  // 5. The `<tenant>-runs` agent token for this repo: once, or again on rotate_agent_token.
  let agentToken: { plaintext: string; id: string } | undefined;
  const have = await d.prepare(`SELECT token_id FROM irios_agents WHERE repo = ? AND agent = ?`).bind(n.repo, n.agent).first<{ token_id: string }>();
  if (!have || body.rotate_agent_token === true) {
    const reg = registry(env);
    if (have) await reg.revoke(have.token_id);
    const t = (await reg.issueToken({ principal: n.agent, scopes: ["agent"], repos: [n.repo], agent: n.agent, label: `irios runs ${n.repo} (by ${g.principal})` })) as { token: string; info: { id: string } } | { error: string };
    if ("error" in t) k.fail("internal", `agent token: ${t.error}`);
    const ok = t as { token: string; info: { id: string } };
    await d
      .prepare(`INSERT INTO irios_agents (repo, agent, token_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (repo, agent) DO UPDATE SET token_id = excluded.token_id, created_at = excluded.created_at`)
      .bind(n.repo, n.agent, ok.info.id, Date.now())
      .run();
    k.dropGrants();
    agentToken = { plaintext: ok.token, id: ok.info.id };
  }

  return k.json(
    {
      type: "irios.run",
      namespace: ns,
      trunk: { name: trunk.trunk, remote: trunk.remote, default_branch: trunk.default_branch },
      agent: n.agent,
      branch: row.default_branch,
      ...publicChange(row),
      ...(agentToken ? { agent_token: agentToken } : { agent_token_id: have!.token_id }),
      created,
    },
    created.change || created.repo ? 201 : 200,
  );
}

// ---------------------------------------------------------------------------- status

async function runStatus(env: IriosEnv, k: Kit, n: Names): Promise<Response> {
  const row = await changeRow(env, k, n);
  if (!row) k.fail("not_found", `change ${n.change} not found (POST /v1/irios/runs first)`);
  const d = db(env, k);
  const [rev, claims, tests] = await Promise.all([
    latestRevision(d, n.change, row!.head_sha),
    claimStatusOf(env, n),
    row!.head_sha ? d.prepare(`SELECT status, data FROM evidence WHERE change_id = ? AND sha = ? AND kind = 'test' ORDER BY id DESC LIMIT 1`).bind(n.change, row!.head_sha).first<{ status: string; data: string | null }>() : null,
  ]);
  return k.json({
    type: "irios.run.status",
    ...publicChange(row!),
    revision: rev ? { ...rev, ...(tests ? { tests: tests.status } : {}) } : null,
    claims,
  });
}

// ---------------------------------------------------------------------------- land-ok

/** The landing gate: may this change land now, onto which trunk sha, with which commit. Read-only. */
export async function landOk(env: IriosEnv, k: Kit, n: Names, sha?: string): Promise<LandVerdict> {
  const deny = (reason: string, detail: string, extra: Partial<LandVerdict> = {}): LandVerdict => ({ type: "irios.land_ok", allow: false, repo: n.repo, change: n.change, trunkSha: null, sha: null, ref: null, reason, detail, ...extra });
  const row = await changeRow(env, k, n);
  if (!row) return deny("unknown_change", `change ${n.change} is not registered (POST /v1/irios/runs)`);
  if (row.status !== "open") return deny("not_open", `change ${n.change} is ${row.status}`);
  if (!row.head_sha) return deny("no_revision", `no push to ${row.fork} ${row.default_branch} has reached Weft yet (subscription ${row.subscription_status})`);
  if (sha && sha !== row.head_sha) return deny("stale_revision", `Weft's newest revision of ${n.change} is ${row.head_sha}, not ${sha}; wait for the push event or push again`);
  const d = db(env, k);
  const rev = await latestRevision(d, n.change, row.head_sha);
  if (!rev || PENDING.has(rev.status)) return deny("processing", `ProcessRevision has not finished ${row.head_sha.slice(0, 12)} (${rev?.status ?? "not recorded"})`);
  if (!LANDABLE.has(rev.status) || !rev.onto_sha) {
    const why = await rebaseError(d, n.change, row.head_sha);
    return deny(rev.status === "conflict" ? "conflict" : "failed", `ProcessRevision ${rev.status} on ${row.head_sha.slice(0, 12)}${rev.layer ? ` (layer ${rev.layer})` : ""}${why ? `: ${why}` : ""}`);
  }
  const tests = await d.prepare(`SELECT status FROM evidence WHERE change_id = ? AND sha = ? AND kind = 'test' ORDER BY id DESC LIMIT 1`).bind(n.change, row.head_sha).first<{ status: string }>();
  if (tests?.status === "fail") return deny("tests_failed", `tests fail on ${row.head_sha.slice(0, 12)} rebased onto ${rev.onto_sha.slice(0, 12)}`);
  const claims = await claimStatusOf(env, n);
  if (claims && ["blocked", "claim_wait", "claim_die", "held"].includes(claims.state)) {
    const who = claims.waits.map((w) => `${w.key} held by ${w.change}`).concat(claims.held_by.map((h) => `relies on unlanded ${h}`));
    return deny(claims.state, claims.state === "blocked" ? `${claims.open_errors.length} open Weft error(s)` : who.join("; ").slice(0, 500), { claims });
  }
  const landSha = rev.rebased_sha ?? row.head_sha;
  return {
    type: "irios.land_ok",
    allow: true,
    repo: n.repo,
    change: n.change,
    trunkSha: rev.onto_sha,
    sha: landSha,
    ref: landSha === row.head_sha ? `refs/heads/${row.default_branch}` : "refs/heads/weft/rebased",
    reason: "ok",
    ...(claims ? { claims } : {}),
  };
}

// ---------------------------------------------------------------------------- push (queue fallback)

const ZERO = "0".repeat(40);

/** A run-branch push reported by otto-cloud: recorded exactly as the queue would (checkpoint, revision, ProcessRevision). */
async function reportPush(env: IriosEnv, k: Kit, n: Names, sha: string, before: string | null, subject: string | undefined, by: string): Promise<Response> {
  const row = await changeRow(env, k, n);
  if (!row) k.fail("not_found", `change ${n.change} not found (POST /v1/irios/runs first)`);
  if (row!.status !== "open") k.fail("invalid_reference", `change ${n.change} is ${row!.status}`);
  const envelope = {
    type: "cf.artifacts.repo.pushed",
    source: { type: "artifacts.repo", namespace: row!.namespace, repoName: row!.fork },
    metadata: { eventTimestamp: new Date().toISOString(), eventSubscriptionId: `reported-by:${by}` },
    payload: {
      ref: `refs/heads/${row!.default_branch}`,
      before: before ?? ZERO,
      after: sha,
      commits: [{ id: sha, message: subject ?? "reported push", timestamp: new Date().toISOString(), parents: before ? [before] : [] }],
      totalCommitsCount: 1,
      commitsTruncated: false,
    },
  };
  const out = await ingest(envelope, env);
  return k.json({ type: "irios.push", repo: n.repo, change: n.change, sha, status: out.status, ...(out.seq !== undefined ? { seq: out.seq } : {}) }, out.status === "recorded" ? 201 : 200);
}

// ---------------------------------------------------------------------------- landed / abandon

async function recordLanded(env: IriosEnv, k: Kit, n: Names, after: string, before: string, by: string, note?: string): Promise<Response> {
  const row = await changeRow(env, k, n);
  if (!row) k.fail("not_found", `change ${n.change} not found`);
  const d = db(env, k);
  const trunk = (await trunkRow(env, k, n))!;
  const opId = `op-${(await sha256Hex(`land/${n.repo}/${n.change}/${after}`)).slice(0, 24)}`;
  const prior = await d.prepare(`SELECT seq FROM landings WHERE op_id = ?`).bind(opId).first<{ seq: number | null }>();
  if (row!.status === "landed" && prior) return k.json({ type: "irios.landed", repo: n.repo, change: n.change, op_id: opId, seq: prior.seq, duplicate: true });
  if (row!.status !== "open") k.fail("invalid_reference", `change ${n.change} is ${row!.status}`);
  let seq: number | null = null;
  const notes: string[] = [];
  const stub = coordinator(env, n.repo);
  const known = (await stub.dependencies(n.change)) as unknown as Result<unknown>;
  if (known.ok) {
    const sum = (await stub.summary()) as unknown as Result<{ head_seq: number }>;
    if (!sum.ok) k.fail("internal", sum.error.error.message);
    const draft: EventDraft = {
      kind: "land",
      base_seq: sum.value.head_seq,
      change: n.change,
      task: n.task,
      payload: { sha: after, op_id: opId, trunk_ref: `refs/heads/${trunk.default_branch}`, x_landed_by: "landByPush", ...(note ? { x_note: note } : {}) },
      summary_hint: `landed ${n.agent}: ${n.task} (${after.slice(0, 7)})`.slice(0, 140),
    };
    const r = (await stub.op("system", [draft, { type: "system", id: by }])) as unknown as Result<EventRecord>;
    if (r.ok) {
      seq = r.value.seq;
      if (r.value.status !== "accepted") notes.push(`land record ${r.value.status}`);
    } else notes.push(`coordinator: ${r.error.error.message}`);
  } else notes.push("change unknown to the coordinator (never registered): no land event");
  const now = Date.now();
  await d
    .prepare(
      `INSERT INTO landings (op_id, repo, kind, change_id, task, before_sha, after_sha, seq, status, layer, requested_by, workflow_id, reverts_op_id, reason, created_at, updated_at)
       VALUES (?, ?, 'land', ?, ?, ?, ?, ?, 'landed', NULL, ?, NULL, NULL, ?, ?, ?)
       ON CONFLICT (op_id) DO UPDATE SET seq = COALESCE(excluded.seq, landings.seq), updated_at = excluded.updated_at`,
    )
    .bind(opId, n.repo, n.change, n.task, before, after, seq, by, note ?? "landByPush", now, now)
    .run();
  await d.prepare(`UPDATE changes SET status = 'landed', updated_at = ? WHERE id = ?`).bind(now, n.change).run();
  await d.prepare(`UPDATE tasks SET status = 'landed', updated_at = ? WHERE repo = ? AND id = ?`).bind(now, n.repo, n.task).run();
  // The fork stays (otto-cloud deletes it after 7 days); its pushes no longer matter.
  const sub = subscriber(env);
  if (row!.subscription_id && sub) {
    await sub.unsubscribe(row!.subscription_id).then(
      () => d.prepare(`UPDATE changes SET subscription_status = 'deleted' WHERE id = ?`).bind(n.change).run(),
      (e) => notes.push(`unsubscribe: ${(e as Error).message}`),
    );
  }
  return k.json({ type: "irios.landed", repo: n.repo, change: n.change, op_id: opId, seq, before, after, ...(notes.length ? { notes } : {}) }, 201);
}

async function abandonRun(env: IriosEnv, k: Kit, n: Names, deleteFork: boolean): Promise<Response> {
  const row = await changeRow(env, k, n);
  if (!row) k.fail("not_found", `change ${n.change} not found`);
  const notes: string[] = [];
  const sub = subscriber(env);
  if (row!.subscription_id && sub && row!.subscription_status === "active") await sub.unsubscribe(row!.subscription_id).catch((e) => notes.push(`unsubscribe: ${(e as Error).message}`));
  let forkDeleted = false;
  if (deleteFork) forkDeleted = await irios(env, k).delete(row!.fork).catch((e) => (notes.push(`delete fork: ${(e as Error).message}`), false));
  await db(env, k)
    .prepare(`UPDATE changes SET status = CASE WHEN status = 'open' THEN 'abandoned' ELSE status END, subscription_status = CASE WHEN subscription_id IS NULL THEN subscription_status ELSE 'deleted' END, updated_at = ? WHERE id = ?`)
    .bind(Date.now(), n.change)
    .run();
  const seq = row!.status === "open" ? await abandonInCoordinator(env, n.repo, n.change).catch((e) => (notes.push(`coordinator: ${(e as Error).message}`), null)) : null;
  return k.json({ type: "irios.abandoned", repo: n.repo, change: n.change, fork: row!.fork, fork_deleted: forkDeleted, ...(seq ? { seq } : {}), ...(notes.length ? { notes } : {}) });
}
