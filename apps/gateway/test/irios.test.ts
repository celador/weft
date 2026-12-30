// Irios Cloud runs (src/irios.ts) and the second Artifacts namespace. The `weft` and `irios` Artifacts bindings,
// the event-subscription API and the ProcessRevision workflow are faked; D1, the coordinator, the Registry and
// the queue handler are real.

import { createExecutionContext, createMessageBatch, env, getQueueResult, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MemoryArtifacts, MemorySubscriber } from "@weft/artifacts/memory";
import type { ClaimStatus } from "@weft/sequencer";
import { ids } from "@weft/workflows/ids";
import worker, { type Env } from "../src/index";
import type { WorkflowLike } from "../src/artifacts";
import type { LandVerdict } from "../src/irios";
import { ADMIN, BASE, caps, createRepo, systemToken, token, uniqueRepo } from "./helpers";

class FakeWorkflow implements WorkflowLike {
  readonly created: Array<{ id?: string; params?: unknown }> = [];
  async create(o: { id?: string; params?: unknown }) {
    if (o.id && this.created.some((c) => c.id === o.id)) throw new Error(`instance ${o.id} already exists`);
    this.created.push(o);
    return { id: o.id ?? `wf-${this.created.length}` };
  }
  async get(id: string) {
    return { id, sendEvent: async () => undefined, status: async () => ({ status: "running" }) };
  }
}

type Run = {
  type: string;
  repo: string;
  namespace: string;
  change: string;
  agent: string;
  branch: string;
  status: string;
  fork: { namespace: string; name: string; remote: string; default_branch: string };
  subscription: { status: string; id?: string };
  agent_token?: { plaintext: string; id: string };
  agent_token_id?: string;
  created: Record<string, boolean>;
};

let tn = 0;
const uniqueTenant = () => `tn${Date.now().toString(36)}${(tn++).toString(36)}${crypto.randomUUID().slice(0, 4)}`;

async function world() {
  const weft = new MemoryArtifacts("weft-test");
  const irios = new MemoryArtifacts("irios");
  const subs = new MemorySubscriber();
  const process = new FakeWorkflow();
  const e: Env = { ...env, ARTIFACTS: weft, IRIOS_ARTIFACTS: irios, WEFT_IRIOS_NAMESPACE: "irios", WEFT_EVENT_SUBSCRIBER: subs, WEFT_ARTIFACTS_NAMESPACE: "weft-test", WEFT_PROCESS_REVISION: process };
  const res = async (method: string, path: string, token?: string, body?: unknown) => {
    const ctx = createExecutionContext();
    const r = await worker.fetch(
      new Request(`${BASE}${path}`, {
        method,
        headers: { "wcp-version": "0.1", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      e,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return r;
  };
  const j = async <T = Record<string, unknown>>(method: string, path: string, token?: string, body?: unknown, status?: number): Promise<T> => {
    const r = await res(method, path, token, body);
    const t = await r.text();
    if (status !== undefined && r.status !== status) throw new Error(`${method} ${path}: ${r.status} ${t}`);
    return JSON.parse(t) as T;
  };
  let id = 0;
  const deliver = async (...bodies: unknown[]) => {
    const batch = createMessageBatch("weft-artifacts-events", bodies.map((body) => ({ id: `m${id++}`, timestamp: new Date(), attempts: 1, body })));
    const ctx = createExecutionContext();
    await worker.queue!(batch, e, ctx);
    return getQueueResult(batch, ctx);
  };
  const sys = await systemToken("*", "irios-cloud");
  return { weft, irios, subs, process, e, res, j, deliver, sys };
}

/** An Irios project `<tenant>.<project>` with one commit on main, as otto-cloud creates it. */
async function project(w: Awaited<ReturnType<typeof world>>, tenant = uniqueTenant(), name = "app") {
  const repo = `${tenant}.${name}`;
  const c = await w.irios.create(repo, { setDefaultBranch: "main" });
  const base = w.irios.push(repo, { token: c.token, after: "1".repeat(40), message: "init" }).payload.after;
  return { tenant, name, repo, base };
}

async function forkToken(a: MemoryArtifacts, fork: string) {
  return (await (await a.get(fork)).createToken("write", 600)).plaintext;
}

/** Simulate ProcessRevision's result for a revision (what weft-workflows writes to D1). */
async function processed(e: Env, change: string, sha: string, onto: string, opts: { status?: string; rebased?: string; tests?: "pass" | "fail"; error?: string } = {}) {
  await e.WEFT_DB!.prepare(`UPDATE revisions SET status = ?, onto_sha = ?, rebased_sha = ?, layer = 'none', processed_at = ? WHERE change_id = ? AND sha = ?`)
    .bind(opts.status ?? "processed", onto, opts.rebased ?? sha, Date.now(), change, sha)
    .run();
  if (opts.tests) await e.WEFT_DB!.prepare(`INSERT INTO evidence (change_id, sha, kind, status, data, created_at) VALUES (?, ?, 'test', ?, '{}', ?)`).bind(change, sha, opts.tests, Date.now()).run();
  if (opts.error) await e.WEFT_DB!.prepare(`INSERT INTO evidence (change_id, sha, kind, status, data, created_at) VALUES (?, ?, 'rebase', 'fail', ?, ?)`).bind(change, sha, JSON.stringify({ status: "error", error: opts.error }), Date.now()).run();
}

describe("dual Artifacts namespaces (weft + irios)", () => {
  it("binds a repo to the irios namespace and routes its forks and tokens to IRIOS_ARTIFACTS; weft repos are untouched", async () => {
    const w = await world();
    const weftRepo = uniqueRepo("dual");
    await createRepo(weftRepo);
    const wb = await w.j<{ namespace: string; trunk: string }>("POST", "/v1/admin/artifacts/repos", ADMIN, { repo: weftRepo, trunk: `${weftRepo}-trunk`, create: true }, 201);
    expect(wb.namespace).toBe("weft-test");
    expect(w.weft.repos.has(`${weftRepo}-trunk`)).toBe(true);

    const p = await project(w);
    await createRepo(p.repo);
    const ib = await w.j<{ namespace: string; trunk: string; remote: string }>("POST", "/v1/admin/artifacts/repos", ADMIN, { repo: p.repo, trunk: p.repo, namespace: "irios" }, 201);
    expect(ib).toMatchObject({ namespace: "irios", trunk: p.repo, remote: w.irios.remote(p.repo) });

    const sys = await systemToken([weftRepo, p.repo], "dispatcher");
    const wc = await w.j<{ candidates: Array<{ fork: { namespace: string; name: string } }> }>("POST", `/v1/repos/${weftRepo}/tasks/t1/candidates`, sys, { agent: "a" }, 201);
    const ic = await w.j<{ candidates: Array<{ change: string; fork: { namespace: string; name: string }; subscription: { status: string } }> }>("POST", `/v1/repos/${p.repo}/tasks/t1/candidates`, sys, { agent: "a" }, 201);
    expect(wc.candidates[0]!.fork.namespace).toBe("weft-test");
    expect(w.weft.repos.has(wc.candidates[0]!.fork.name)).toBe(true);
    expect(ic.candidates[0]!.fork.namespace).toBe("irios");
    expect(w.irios.repos.has(ic.candidates[0]!.fork.name)).toBe(true);
    expect(w.weft.repos.has(ic.candidates[0]!.fork.name)).toBe(false);
    expect(ic.candidates[0]!.subscription.status).toBe("active");
    expect([...w.subs.subs.values()]).toContainEqual({ namespace: "irios", repo: ic.candidates[0]!.fork.name });

    // Token re-mint and the trunk token go to the namespace's binding.
    const tok = await w.j<{ remote: string }>("POST", `/v1/repos/${p.repo}/changes/${ic.candidates[0]!.change}/token`, sys, {}, 201);
    expect(tok.remote).toContain("/git/irios/");
    expect(w.irios.calls.some((c) => c.startsWith(`token ${ic.candidates[0]!.fork.name}`))).toBe(true);
    const tt = await w.j<{ remote: string }>("POST", `/v1/repos/${p.repo}/system/trunk-token`, sys, {}, 201);
    expect(tt.remote).toBe(w.irios.remote(p.repo));
  });

  it("refuses a namespace the gateway has no binding for", async () => {
    const w = await world();
    const repo = uniqueRepo("dualbad");
    await createRepo(repo);
    const r = await w.res("POST", "/v1/admin/artifacts/repos", ADMIN, { repo, namespace: "someone-else" });
    expect(r.status).toBe(400);
    expect(await r.text()).toContain("namespace must be one of weft-test, irios");
  });
});

describe("Irios runs API", () => {
  it("ensure: registers the repo, adopts the run fork, subscribes it, registers the change and issues the agent token once", async () => {
    const w = await world();
    const p = await project(w);
    const fork = `${p.tenant}.weft-${p.name}-t_aa11-r1`;
    await (await w.irios.get(p.repo)).fork(fork, { defaultBranchOnly: true });
    const run = await w.j<Run>("POST", "/v1/irios/runs", w.sys, { tenant: p.tenant, project: p.name, task: "t_aa11", fork, priority: 2, title: "Fix login" }, 201);
    expect(run).toMatchObject({
      type: "irios.run",
      repo: p.repo,
      namespace: "irios",
      change: `${p.tenant}-runs/t_aa11`,
      agent: `${p.tenant}-runs`,
      branch: "wt/t_aa11",
      status: "open",
      fork: { namespace: "irios", name: fork, default_branch: "wt/t_aa11" },
      subscription: { status: "active" },
      created: { repo: true, trunk: true, change: true, fork: false, registered: true },
    });
    expect(run.agent_token?.plaintext).toMatch(/.{20,}/);
    // The change is registered for <tenant>-runs with the task's priority.
    const deps = await w.j<{ agent: string; task: string }>("GET", `/v1/repos/${p.repo}/dependencies?change=${encodeURIComponent(run.change)}`, run.agent_token!.plaintext, undefined, 200);
    expect(deps).toMatchObject({ agent: `${p.tenant}-runs`, task: "t_aa11" });

    // Idempotent: same fork -> 200, no new token, nothing recreated.
    const again = await w.j<Run>("POST", "/v1/irios/runs", w.sys, { tenant: p.tenant, project: p.name, task: "t_aa11", fork }, 200);
    expect(again.agent_token).toBeUndefined();
    expect(again.agent_token_id).toBe(run.agent_token!.id);
    expect(again.created).toEqual({ repo: false, trunk: false, change: false, fork: false, registered: false });

    // A continuation on a new fork: the change follows it, the old subscription goes, and the fork is created.
    const fork2 = `${p.tenant}.weft-${p.name}-t_aa11-r2`;
    const moved = await w.j<Run>("POST", "/v1/irios/runs", w.sys, { tenant: p.tenant, project: p.name, task: "t_aa11", fork: fork2 }, 200);
    expect(moved.fork.name).toBe(fork2);
    expect(moved.created.fork).toBe(true);
    expect(w.irios.repos.has(fork2)).toBe(true);
    expect(moved.subscription.status).toBe("active");
    expect([...w.subs.subs.values()].map((s) => s.repo)).not.toContain(fork);

    // Rotation revokes the old agent token.
    const rot = await w.j<Run>("POST", "/v1/irios/runs", w.sys, { tenant: p.tenant, project: p.name, task: "t_aa11", fork: fork2, rotate_agent_token: true }, 200);
    expect(rot.agent_token!.id).not.toBe(run.agent_token!.id);
    expect((await w.res("GET", `/v1/repos/${p.repo}/dependencies?change=${encodeURIComponent(run.change)}`, run.agent_token!.plaintext)).status).toBe(401);
  });

  it("ensure: forks the project when no fork is named; refuses foreign forks, non-irios repos, missing projects and non-system tokens", async () => {
    const w = await world();
    const p = await project(w);
    const run = await w.j<Run>("POST", "/v1/irios/runs", w.sys, { tenant: p.tenant, project: p.name, task: "t_bb22" }, 201);
    expect(run.fork.name).toBe(`${p.tenant}.weft-${p.name}-t_bb22`);
    expect(run.created.fork).toBe(true);
    expect(w.irios.repos.get(run.fork.name)?.source).toBe(`artifacts:irios/${p.repo}`);

    const foreign = await w.res("POST", "/v1/irios/runs", w.sys, { tenant: p.tenant, project: p.name, task: "t_bb23", fork: "other-tenant.weft-app-x" });
    expect(foreign.status).toBe(403);
    expect((await w.res("POST", "/v1/irios/runs", w.sys, { tenant: uniqueTenant(), project: "nope", task: "t1" })).status).toBe(404);
    expect((await w.res("POST", "/v1/irios/runs", w.sys, { tenant: "Bad Tenant", project: "x", task: "t1" })).status).toBe(400);

    // A Weft repo bound to the env's own namespace is not an Irios project.
    const t2 = uniqueTenant();
    const weftRepo = `${t2}.app`;
    await createRepo(weftRepo);
    await w.j("POST", "/v1/admin/artifacts/repos", ADMIN, { repo: weftRepo, create: true }, 201);
    const wrong = await w.res("POST", "/v1/irios/runs", w.sys, { tenant: t2, project: "app", task: "t1" });
    expect(wrong.status).toBe(403);

    const narrow = await systemToken(["some-other-repo"], "narrow");
    expect((await w.res("POST", "/v1/irios/runs", narrow, { tenant: p.tenant, project: p.name, task: "t_bb22" })).status).toBe(404);
    expect((await w.res("GET", `/v1/irios/runs/status?tenant=${p.tenant}&project=${p.name}&task=t_bb22`, run.agent_token!.plaintext)).status).toBe(403);
  });

  it("a push to the run branch arrives through the queue as a checkpoint and starts ProcessRevision; land-ok follows its result", async () => {
    const w = await world();
    const p = await project(w);
    const run = await w.j<Run>("POST", "/v1/irios/runs", w.sys, { tenant: p.tenant, project: p.name, task: "t_cc33" }, 201);
    const n = { tenant: p.tenant, project: p.name, task: "t_cc33" };
    expect(await w.j<LandVerdict>("POST", "/v1/irios/runs/land-ok", w.sys, n, 200)).toMatchObject({ allow: false, reason: "no_revision" });

    const tok = await forkToken(w.irios, run.fork.name);
    // A push to the fork's main (the frozen copy) is not the run branch: ignored.
    const other = await w.deliver(w.irios.push(run.fork.name, { token: tok, ref: "refs/heads/main", after: "2".repeat(40), message: "frozen copy" }));
    expect(other.explicitAcks.length).toBe(1);
    const sha = "a".repeat(40);
    await w.deliver(w.irios.push(run.fork.name, { token: tok, ref: "refs/heads/wt/t_cc33", after: sha, message: "fix: login" }));
    expect(w.process.created).toEqual([{ id: ids.process(run.change, sha), params: { repo: p.repo, change: run.change, sha } }]);
    expect(ids.process(run.change, sha)).not.toBe(ids.process(`${p.tenant}-runs/t_cc34`, sha));
    const obs = await token({ principal: "phone", scopes: ["observe"], repos: [p.repo] });
    const ev = await w.j<{ events: Array<{ kind: string; change: string; payload: { sha: string } }> }>("GET", `/v1/repos/${p.repo}/events?kind=checkpoint`, obs, undefined, 200);
    expect(ev.events.map((x) => [x.change, x.payload.sha])).toEqual([[run.change, sha]]);

    expect(await w.j<LandVerdict>("POST", "/v1/irios/runs/land-ok", w.sys, { ...n, sha }, 200)).toMatchObject({ allow: false, reason: "processing" });
    expect(await w.j<LandVerdict>("POST", "/v1/irios/runs/land-ok", w.sys, { ...n, sha: "b".repeat(40) }, 200)).toMatchObject({ allow: false, reason: "stale_revision" });

    // ProcessRevision rebased it onto trunk: land-ok names the trunk sha and the rebased commit.
    await processed(w.e, run.change, sha, p.base, { rebased: "d".repeat(40), tests: "pass" });
    const ok = await w.j<LandVerdict>("POST", "/v1/irios/runs/land-ok", w.sys, { ...n, sha }, 200);
    expect(ok).toMatchObject({ allow: true, reason: "ok", trunkSha: p.base, sha: "d".repeat(40), ref: "refs/heads/weft/rebased", change: run.change, repo: p.repo });

    const st = await w.j<{ revision: { status: string; onto_sha: string; tests: string }; claims: ClaimStatus; head_sha: string }>("GET", `/v1/irios/runs/status?tenant=${p.tenant}&project=${p.name}&task=t_cc33`, w.sys, undefined, 200);
    expect(st).toMatchObject({ head_sha: sha, revision: { status: "processed", onto_sha: p.base, tests: "pass" }, claims: { known: true, state: "clear" } });

    // landByPush happened: record it. The coordinator logs `land`, the change is landed, its subscription goes.
    const landed = await w.j<{ op_id: string; seq: number }>("POST", "/v1/irios/runs/landed", w.sys, { ...n, sha: "d".repeat(40), before: p.base }, 201);
    expect(landed.op_id).toMatch(/^op-[0-9a-f]{24}$/);
    expect(typeof landed.seq).toBe("number");
    expect(await w.j<LandVerdict>("POST", "/v1/irios/runs/land-ok", w.sys, n, 200)).toMatchObject({ allow: false, reason: "not_open" });
    const again = await w.j<{ duplicate: boolean }>("POST", "/v1/irios/runs/landed", w.sys, { ...n, sha: "d".repeat(40), before: p.base }, 200);
    expect(again.duplicate).toBe(true);
    expect(w.subs.subs.size).toBe(0);
    const row = await w.e.WEFT_DB!.prepare(`SELECT status FROM changes WHERE id = ?`).bind(run.change).first<{ status: string }>();
    expect(row!.status).toBe("landed");
  });

  it("a reported push (queue fallback) is recorded like the event; the late real event does not start a second run", async () => {
    const w = await world();
    const p = await project(w);
    const run = await w.j<Run>("POST", "/v1/irios/runs", w.sys, { tenant: p.tenant, project: p.name, task: "t_rp" }, 201);
    const tok = await forkToken(w.irios, run.fork.name);
    const ev = w.irios.push(run.fork.name, { token: tok, ref: "refs/heads/wt/t_rp", after: "9".repeat(40), message: "fix" });
    const rep = await w.j<{ status: string; seq: number }>("POST", "/v1/irios/runs/push", w.sys, { tenant: p.tenant, project: p.name, task: "t_rp", sha: "9".repeat(40), subject: "fix" }, 201);
    expect(rep.status).toBe("recorded");
    expect(w.process.created.map((c) => c.id)).toEqual([ids.process(run.change, "9".repeat(40))]);
    await w.deliver(ev);
    expect(w.process.created.length).toBe(1);
    const again = await w.j<{ status: string }>("POST", "/v1/irios/runs/push", w.sys, { tenant: p.tenant, project: p.name, task: "t_rp", sha: "9".repeat(40) }, 200);
    expect(again.status).toBe("duplicate");
    expect((await w.res("POST", "/v1/irios/runs/push", w.sys, { tenant: p.tenant, project: p.name, task: "t_rp", sha: "xyz" })).status).toBe(400);
  });

  it("land-ok refuses failing tests and conflicts, and up-to-date revisions land their own head", async () => {
    const w = await world();
    const p = await project(w);
    const go = async (task: string, opts: Parameters<typeof processed>[4]) => {
      const run = await w.j<Run>("POST", "/v1/irios/runs", w.sys, { tenant: p.tenant, project: p.name, task }, 201);
      const sha = crypto.randomUUID().replace(/-/g, "").padEnd(40, "0");
      await w.deliver(w.irios.push(run.fork.name, { token: await forkToken(w.irios, run.fork.name), ref: `refs/heads/wt/${task}`, after: sha, message: "x" }));
      await processed(w.e, run.change, sha, p.base, { ...opts, rebased: opts?.rebased ?? sha });
      return { v: await w.j<LandVerdict>("POST", "/v1/irios/runs/land-ok", w.sys, { tenant: p.tenant, project: p.name, task }, 200), sha };
    };
    expect((await go("t_t1", { tests: "fail" })).v).toMatchObject({ allow: false, reason: "tests_failed" });
    expect((await go("t_t2", { status: "conflict" })).v).toMatchObject({ allow: false, reason: "conflict" });
    // A failed revision names the error ProcessRevision recorded (redacted, bounded), not only `failed`.
    const fake = "ab1".repeat(5);
    const bad = await go("t_t4", { status: "failed", error: `sandbox run failed: boom api_key="${fake}" ${"x".repeat(2000)}` });
    expect(bad.v).toMatchObject({ allow: false, reason: "failed" });
    expect(bad.v.detail).toMatch(/^ProcessRevision failed on [0-9a-f]{12} \(layer none\): sandbox run failed: boom /);
    expect(bad.v.detail).not.toContain(fake);
    expect(bad.v.detail!.length).toBeLessThan(700);
    expect((await go("t_t5", { status: "failed" })).v.detail).toMatch(/^ProcessRevision failed on [0-9a-f]{12} \(layer none\)$/);
    const up = await go("t_t3", {});
    expect(up.v).toMatchObject({ allow: true, trunkSha: p.base, sha: up.sha, ref: "refs/heads/wt/t_t3" });
  });

  it("claim status: two runs of a tenant edit the same symbol; the junior waits and land-ok refuses it", async () => {
    const w = await world();
    const p = await project(w);
    const runA = await w.j<Run>("POST", "/v1/irios/runs", w.sys, { tenant: p.tenant, project: p.name, task: "t_a" }, 201);
    const runB = await w.j<Run>("POST", "/v1/irios/runs", w.sys, { tenant: p.tenant, project: p.name, task: "t_b" }, 201);
    const tok = runA.agent_token!.plaintext;
    const session = async (task: string) =>
      w.j<{ session: string; delivered_through: number }>("POST", `/v1/repos/${p.repo}/sessions`, tok, { type: "hello", protocol: "wcp/0.1", agent: { id: `${p.tenant}-runs`, harness: "hermes" }, capabilities: caps, task: { id: task, priority: 0 }, change: `${p.tenant}-runs/${task}` }, 201);
    const sa = await session("t_a");
    const sb = await session("t_b");
    const KEY = "src/login.ts#login";
    const edit = (s: { session: string }, base: number) =>
      w.j<{ verdict: string; diagnostics: Array<{ code: string }> }>("POST", `/v1/repos/${p.repo}/sessions/${s.session}/events`, tok, { type: "submit", mode: "commit", event: { kind: "edit", base_seq: base, writes: [{ key: KEY, kind: "body" }] } }, 200);
    await edit(sa, sa.delivered_through);
    const vb = await edit(sb, sb.delivered_through);
    expect(vb.diagnostics.map((d) => d.code)).toContain("claim_wait");

    const stB = await w.j<{ claims: ClaimStatus }>("GET", `/v1/irios/runs/status?tenant=${p.tenant}&project=${p.name}&task=t_b`, w.sys, undefined, 200);
    expect(stB.claims).toMatchObject({ state: "claim_wait", waits: [expect.objectContaining({ key: KEY, change: runA.change, outcome: "wait" })] });
    const stA = await w.j<{ claims: ClaimStatus }>("GET", `/v1/irios/runs/status?tenant=${p.tenant}&project=${p.name}&task=t_a`, w.sys, undefined, 200);
    expect(stA.claims).toMatchObject({ state: "claim_contended", contended: [expect.objectContaining({ key: KEY, change: runB.change })], waits: [] });

    const sha = "e".repeat(40);
    await w.deliver(w.irios.push(runB.fork.name, { token: await forkToken(w.irios, runB.fork.name), ref: "refs/heads/wt/t_b", after: sha, message: "b" }));
    await processed(w.e, runB.change, sha, p.base);
    expect(await w.j<LandVerdict>("POST", "/v1/irios/runs/land-ok", w.sys, { tenant: p.tenant, project: p.name, task: "t_b" }, 200)).toMatchObject({ allow: false, reason: "claim_wait" });

    // A lands (recorded): its claims go, B is clear.
    const shaA = "f".repeat(40);
    await w.deliver(w.irios.push(runA.fork.name, { token: await forkToken(w.irios, runA.fork.name), ref: "refs/heads/wt/t_a", after: shaA, message: "a" }));
    await processed(w.e, runA.change, shaA, p.base);
    expect(await w.j<LandVerdict>("POST", "/v1/irios/runs/land-ok", w.sys, { tenant: p.tenant, project: p.name, task: "t_a" }, 200)).toMatchObject({ allow: true });
    await w.j("POST", "/v1/irios/runs/landed", w.sys, { tenant: p.tenant, project: p.name, task: "t_a", sha: shaA, before: p.base }, 201);
    const after = await w.j<{ claims: ClaimStatus }>("GET", `/v1/irios/runs/status?tenant=${p.tenant}&project=${p.name}&task=t_b`, w.sys, undefined, 200);
    expect(after.claims.state).toBe("clear");
  });

  it("abandon: unsubscribes, keeps the fork unless asked, and tells the coordinator", async () => {
    const w = await world();
    const p = await project(w);
    const run = await w.j<Run>("POST", "/v1/irios/runs", w.sys, { tenant: p.tenant, project: p.name, task: "t_dd" }, 201);
    const r = await w.j<{ fork_deleted: boolean; seq?: number }>("DELETE", `/v1/irios/runs?tenant=${p.tenant}&project=${p.name}&task=t_dd`, w.sys, undefined, 200);
    expect(r.fork_deleted).toBe(false);
    expect(typeof r.seq).toBe("number");
    expect(w.irios.repos.has(run.fork.name)).toBe(true);
    expect(w.subs.subs.size).toBe(0);
    const run2 = await w.j<Run>("POST", "/v1/irios/runs", w.sys, { tenant: p.tenant, project: p.name, task: "t_ee" }, 201);
    const r2 = await w.j<{ fork_deleted: boolean }>("DELETE", `/v1/irios/runs?tenant=${p.tenant}&project=${p.name}&task=t_ee&delete_fork=1`, w.sys, undefined, 200);
    expect(r2.fork_deleted).toBe(true);
    expect(w.irios.repos.has(run2.fork.name)).toBe(false);
    expect((await w.res("POST", "/v1/irios/runs", w.sys, { tenant: p.tenant, project: p.name, task: "t_dd" })).status).toBe(422);
  });

  it("answers 503 when the gateway has no IRIOS_ARTIFACTS binding (preview)", async () => {
    const w = await world();
    const p = await project(w);
    const e2: Env = { ...w.e, IRIOS_ARTIFACTS: undefined };
    const ctx = createExecutionContext();
    const r = await worker.fetch(new Request(`${BASE}/v1/irios/runs`, { method: "POST", headers: { authorization: `Bearer ${w.sys}`, "content-type": "application/json" }, body: JSON.stringify({ tenant: p.tenant, project: p.name, task: "t1" }) }), e2, ctx);
    await waitOnExecutionContext(ctx);
    expect(r.status).toBe(503);
  });
});
