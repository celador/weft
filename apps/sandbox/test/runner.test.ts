// RunController (the DO's logic) driving a local child_process container that runs the real
// image/agent-run.mjs: cold vs warm start timings, R2 log chunks, completion, secrets hygiene.
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RunController, type RunStatus } from "../src/runner";
import { redact, redactValue, type RunRequest } from "../src/spec";
import { LocalContainer, MemoryKV, MemorySink, commitMessage, forkHead, trunkAndFork } from "./helpers";

const here = dirname(fileURLToPath(import.meta.url));
const AGENT_RUN = join(here, "..", "image", "agent-run.mjs");
const CHANGE = "I" + "cd".repeat(20);
const GIT_TOKEN = "art_v1_" + "9".repeat(40);
const WEFT_TOKEN = "wcp_secret_agent_token_abcdef";

async function controller(container = new LocalContainer(), maxChunkBytes = 64) {
  const kv = new MemoryKV();
  const sink = new MemorySink();
  const work = await mkdtemp(join(tmpdir(), "weft-ctr-"));
  const prepared: unknown[] = [];
  const reports: Array<{ url: string; status: RunStatus }> = [];
  const c = new RunController({
    container,
    kv,
    logs: sink,
    workRoot: work,
    agentRun: AGENT_RUN,
    node: process.execPath,
    aiGatewayBase: "https://gateway.ai.cloudflare.com/v1/acct/weft",
    prepare: async (p) => void prepared.push(p),
    report: async (url, status) => void reports.push({ url, status }),
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 50))),
    maxChunkBytes,
  });
  return { c, kv, sink, work, prepared, reports, container };
}

async function untilDone(c: RunController, max = 200): Promise<RunStatus> {
  for (let i = 0; i < max; i++) {
    const next = await c.tick();
    if (next === null) return (await c.status())!;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("run did not finish");
}

describe("RunController", () => {
  it("rejects invalid requests without touching the container", async () => {
    const { c, container } = await controller();
    const r = await c.start({ repo: "r" } as RunRequest);
    expect(r).toMatchObject({ ok: false, code: 400 });
    expect(container.starts).toBe(0);
  });

  it("runs an agent end to end: cold start, logs to R2 in chunks, push, report, no secrets anywhere", async () => {
    const { base, fork, forkPath } = await trunkAndFork();
    const { c, sink, kv, prepared, reports, container } = await controller();
    const req: RunRequest = {
      run: "run-e2e",
      repo: "weft-demo",
      task: "T-1",
      change: CHANGE,
      agent: "script-a",
      harness: "script",
      command: ["sh", "-c", 'for i in 1 2 3; do echo "line $i of agent output"; done; printf "\\nexport const y = 2;\\n" >> greet.ts && git commit -qam "feat: y"'],
      fork: { remote: fork.remote, token: GIT_TOKEN },
      weft: { url: "https://weft-gateway-preview.example.workers.dev", token: WEFT_TOKEN },
      trailers: { "Change-Id": CHANGE },
      report: { url: "https://dispatcher.example/report" },
    };
    const s = await c.start(req);
    expect(s).toMatchObject({ ok: true, status: { run: "run-e2e", state: "starting", instance: "standard-1" } });
    expect(container.starts).toBe(0); // start() only validates + persists; boot() (DO alarm) starts the container
    const st0 = (await c.boot())!;
    expect(st0).toMatchObject({ state: "running", warm: false });
    expect(container.starts).toBe(1);
    expect(st0.timings.cold_start_ms).toBeGreaterThanOrEqual(0);
    expect(st0.timings.ready_at).toBeGreaterThanOrEqual(st0.timings.container_start_at!);
    // secrets reach the Outbound props (prepare), not the container spec
    expect(prepared[0]).toMatchObject({ secrets: { git_token: GIT_TOKEN, weft_token: WEFT_TOKEN } });
    expect(JSON.stringify((prepared[0] as { spec: unknown }).spec)).not.toContain(GIT_TOKEN);

    const done = await untilDone(c);
    expect(done.state).toBe("succeeded");
    expect(done.result).toMatchObject({ state: "succeeded", base, harness_exit: 0 });
    const head = (done.result as { head: string }).head;
    expect(await forkHead(forkPath)).toBe(head);
    expect(await commitMessage(forkPath, head)).toContain(`Change-Id: ${CHANGE}`);
    expect(done.timings).toMatchObject({ launched_at: expect.any(Number), finished_at: expect.any(Number), "agent_run.clone_ms": expect.any(Number), "agent_run.agent_ms": expect.any(Number) });

    // logs: numbered chunks (64-byte chunks force several), reassembled == the container's file
    expect(done.logs.chunks["agent.stdout.log"]).toBeGreaterThan(1);
    const stdout = sink.stream("runs/run-e2e/agent.stdout.log/");
    expect(stdout).toBe("line 1 of agent output\nline 2 of agent output\nline 3 of agent output\n");
    const steps = sink.stream("runs/run-e2e/runner.log/").trim().split("\n").map((l) => JSON.parse(l).step);
    expect(steps).toContain("pushed");
    expect(steps.at(-1)).toBe("finished");
    expect(JSON.parse(sink.objects.get("runs/run-e2e/status.json")!)).toMatchObject({ state: "succeeded" });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ url: "https://dispatcher.example/report", status: { state: "succeeded", change: CHANGE } });

    // secrets: never in R2, never in status
    expect(sink.all()).not.toContain(GIT_TOKEN);
    expect(sink.all()).not.toContain(WEFT_TOKEN);
    expect(JSON.stringify(done)).not.toContain(GIT_TOKEN);
    expect(JSON.stringify(done)).not.toContain(WEFT_TOKEN);
    // (they do persist in the DO's own storage, where the Outbound props are rebuilt from)
    expect([...kv.m.values()].join()).toContain(GIT_TOKEN);
  });

  it("second run in the same container is warm and refuses overlap while running", async () => {
    const container = new LocalContainer();
    const a = await controller(container);
    await a.c.start({ run: "run-1", repo: "r", task: "t", change: CHANGE, agent: "a", harness: "script", command: ["sleep", "1"] });
    await a.c.boot();
    const overlap = await a.c.start({ run: "run-1b", repo: "r", task: "t", change: CHANGE, agent: "a", harness: "script", command: ["true"] });
    expect(overlap).toMatchObject({ ok: false, code: 409 });
    expect((await untilDone(a.c)).state).toBe("succeeded");
    const b = await controller(container); // a new DO name would get a new container; same container = warm reuse
    await b.c.start({ run: "run-2", repo: "r", task: "t", change: CHANGE, agent: "a", harness: "script", command: ["true"] });
    const s = (await b.c.boot())!;
    expect(s).toMatchObject({ state: "running", warm: true });
    expect(s.timings.container_start_at).toBeUndefined();
    expect(s.timings.cold_start_ms).toBe(0);
    expect(container.starts).toBe(1);
    expect((await untilDone(b.c)).state).toBe("succeeded");
  });

  it("kill() stops a running agent and records it", async () => {
    const { c } = await controller();
    await c.start({ run: "run-k", repo: "r", task: "t", change: CHANGE, agent: "a", harness: "script", command: ["sh", "-c", "echo started; sleep 60"] });
    await c.boot();
    await new Promise((r) => setTimeout(r, 300));
    const k = await c.kill();
    expect(k?.state).toBe("killed");
    expect(await c.tick()).toBeNull();
  });

  it("marks the run lost when the container disappears", async () => {
    const container = new LocalContainer();
    const { c } = await controller(container);
    await c.start({ run: "run-l", repo: "r", task: "t", change: CHANGE, agent: "a", harness: "script", command: ["sleep", "5"] });
    await c.boot();
    await container.destroy();
    expect(await c.tick()).toBeNull();
    expect((await c.status())?.state).toBe("lost");
  });

  // t_6cba0ad0: redacting the serialized result ate the backslash of `\"` and the run stayed `running`.
  it("finishes a run whose patch has an Authorization header in a string, with the token masked", async () => {
    const { c, sink } = await controller(new LocalContainer(), 512 * 1024);
    const patch = '+  const h = "Authorization: Bearer test-token";\n+  curl("-H \\"authorization: basic dGVzdDp0b2tlbg==\\"");\n';
    const line = JSON.stringify({ weft_job: { job: "rebase", status: "up_to_date", patch } });
    await c.start({ run: "run-auth", repo: "r", task: "t", change: CHANGE, agent: "a", harness: "script", command: ["node", "-e", "console.log(process.argv[1])", line], weft: { url: "https://weft.example", token: WEFT_TOKEN } });
    await c.boot();
    const done = await untilDone(c);
    expect(done).toMatchObject({ state: "succeeded", result: { state: "succeeded", outcome: { weft_job: { status: "up_to_date" } } } });
    const got = (done.result as { outcome: { weft_job: { patch: string } } }).outcome.weft_job.patch;
    expect(got).toContain('+  const h = "Authorization: Bearer ***";\n');
    expect(got).toContain("authorization: basic ***");
    expect(JSON.parse(sink.objects.get("runs/run-auth/status.json")!)).toMatchObject({ state: "succeeded" });
    // The shipped logs are text, but their JSON lines still parse.
    expect(JSON.parse(sink.stream("runs/run-auth/agent.stdout.log/")).weft_job.status).toBe("up_to_date");
    for (const l of sink.stream("runs/run-auth/runner.log/").trim().split("\n")) JSON.parse(l);
    expect(JSON.stringify(done) + sink.all()).not.toMatch(/test-token|dGVzdDp0/);
  });

  it("ends the run as failed with the reason when its result cannot be read", async () => {
    const { c, kv, sink, work } = await controller();
    await c.start({ run: "run-bad", repo: "r", task: "t", change: CHANGE, agent: "a", harness: "script", command: ["sleep", "30"] });
    await c.boot();
    await writeFile(join(work, "runs", "run-bad", "result.json"), '{"state":"succ');
    expect(await c.tick()).toBeGreaterThan(0); // could be half-written: retried first
    expect((await c.status())?.state).toBe("running");
    const done = await untilDone(c);
    expect(done.state).toBe("failed");
    expect(done.error).toMatch(/^reading the run's result failed 10 times: .*JSON/);
    expect(done.timings.finished_at).toEqual(expect.any(Number));
    expect(JSON.parse(sink.objects.get("runs/run-bad/status.json")!)).toMatchObject({ state: "failed", error: done.error });
    expect(kv.m.size).toBe(1);
  });

  it("a storage error while shipping logs is retried; a lasting one fails the run without leaking tokens", async () => {
    const a = await controller();
    const put = a.sink.put.bind(a.sink);
    let fails = 2;
    a.sink.put = async (k, v) => (k.includes("agent.stdout.log") && fails-- > 0 ? Promise.reject(new Error("R2 hiccup")) : put(k, v));
    await a.c.start({ run: "run-r2", repo: "r", task: "t", change: CHANGE, agent: "a", harness: "script", command: ["echo", "hi"] });
    await a.c.boot();
    expect((await untilDone(a.c)).state).toBe("succeeded");
    expect(a.sink.stream("runs/run-r2/agent.stdout.log/")).toBe("hi\n");

    const b = await controller();
    const putB = b.sink.put.bind(b.sink);
    b.sink.put = async (k, v) => (k.includes("agent.stdout.log") ? Promise.reject(new Error(`R2 down ${WEFT_TOKEN}`)) : putB(k, v));
    await b.c.start({ run: "run-r3", repo: "r", task: "t", change: CHANGE, agent: "a", harness: "script", command: ["echo", "hi"], weft: { url: "https://weft.example", token: WEFT_TOKEN } });
    await b.c.boot();
    const done = await untilDone(b.c);
    expect(done).toMatchObject({ state: "failed", error: "reading the run's result failed 10 times: R2 down ***" });
  });
});

describe("redaction", () => {
  it("redactValue masks strings and keys anywhere in a value and keeps the rest", () => {
    const secret = "wcp_known_secret";
    const v = { n: 1, t: true, z: null, a: ['x "Authorization: Bearer abc.def" y', { [`k-${secret}`]: secret }], sk: "sk-ant-" + "a".repeat(20), art: `art_v1_${"0".repeat(40)}?expires=1` };
    expect(redactValue(v, [secret, undefined])).toEqual({ n: 1, t: true, z: null, a: ['x "Authorization: Bearer ***" y', { "k-***": "***" }], sk: "sk-***", art: "art_v1_***" });
  });

  it("redact keeps JSON text valid whatever follows the token", () => {
    for (const s of ['"Authorization: Bearer tok-123"', "Authorization: Bearer tok-123\\", 'a \\"Authorization: Bearer tok-123\\" b', "Authorization: Bearer tok-123\nnext", "'Authorization: Basic tok-123'", 'Authorization: Bearer "tok']) {
      for (const text of [JSON.stringify({ s }), JSON.stringify(JSON.stringify({ s }))]) {
        const out = redact(text);
        expect(() => JSON.parse(out), out).not.toThrow();
        expect(out).not.toContain("tok-123");
      }
    }
  });
});
