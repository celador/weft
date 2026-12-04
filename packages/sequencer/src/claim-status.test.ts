// SqlCoordinator.claimStatus: the live claim picture of one change, read by run pools (gateway /v1/irios/runs/status).
import { describe, expect, it } from "vitest";
import type { Hello, Submit, Verdict, Welcome } from "@weft/protocol";
import { SqlCoordinator, type ClaimStatus, type CoordinatorInit } from "./coordinator";
import { JournaledCoordinator } from "./journal";
import { nodeSql } from "./node-sqlite";

const caps = { level: 3, observe: "sync", inject: "immediate", deny_edit: true, refuse_stop: true, commit_gate: "tool_interception" } as const;
const hello = (agent: string, change: string, task: string, priority = 0): Hello => ({ type: "hello", protocol: "wcp/0.1", agent: { id: agent, harness: "hermes" }, capabilities: caps, task: { id: task, priority }, change });
const edit = (base: number, key: string): Submit => ({ type: "submit", mode: "commit", event: { kind: "edit", base_seq: base, writes: [{ key, kind: "body" }] } });

function coord(init: Partial<CoordinatorInit> = {}) {
  let t = Date.parse("2026-12-03T12:00:00.000Z");
  const sql = nodeSql();
  SqlCoordinator.init(sql, { repo: "acme.app", ...init } as CoordinatorInit);
  const j = new JournaledCoordinator(sql, () => t);
  return {
    j,
    tick: (ms: number) => void (t += ms),
    hello: (h: Hello) => j.call<Welcome>("hello", h),
    submit: (s: string, m: Submit) => j.call<Verdict>("submit", s, m),
    status: (c: string) => j.coord.claimStatus(c),
  };
}

const K = "src/login.ts#login";

describe("claimStatus", () => {
  it("unknown change: known false, state unknown", () => {
    const c = coord();
    expect(c.status("acme-runs/t_x")).toMatchObject({ type: "claim.status", known: false, state: "unknown", waits: [], contended: [] });
  });

  it("wound-wait: the junior waits on the senior's key, the senior sees it contended, an unrelated change is clear", () => {
    const c = coord();
    const a = c.hello(hello("acme-runs", "acme-runs/t_a", "t_a"));
    const b = c.hello(hello("acme-runs", "acme-runs/t_b", "t_b"));
    const z = c.hello(hello("acme-runs", "acme-runs/t_z", "t_z"));
    c.submit(a.session, edit(a.delivered_through, K));
    const vb = c.submit(b.session, edit(b.delivered_through, K));
    expect(vb.diagnostics.map((d) => d.code)).toEqual(["claim_wait"]);
    c.submit(z.session, edit(z.delivered_through, "src/other.ts#x"));

    const sb: ClaimStatus = c.status("acme-runs/t_b");
    expect(sb).toMatchObject({ known: true, agent: "acme-runs", task: "t_b", state: "claim_wait", policy: "wound-wait", contended: [], open_errors: [], held_by: [] });
    expect(sb.waits).toEqual([expect.objectContaining({ key: K, change: "acme-runs/t_a", agent: "acme-runs", outcome: "wait", firm: false })]);
    expect(sb.claims.map((x) => x.key)).toEqual([K]);
    const sa = c.status("acme-runs/t_a");
    expect(sa).toMatchObject({ state: "claim_contended", waits: [], contended: [expect.objectContaining({ key: K, change: "acme-runs/t_b" })] });
    expect(c.status("acme-runs/t_z")).toMatchObject({ state: "clear", waits: [], contended: [] });
  });

  it("a higher-priority junior is senior: it wounds the older holder, which is blocked and waits on it", () => {
    const c = coord();
    const a = c.hello(hello("acme-runs", "acme-runs/t_a", "t_a", 0));
    const b = c.hello(hello("acme-runs", "acme-runs/t_b", "t_b", 5));
    c.submit(a.session, edit(a.delivered_through, K));
    c.submit(b.session, edit(b.delivered_through, K));
    const sa = c.status("acme-runs/t_a");
    expect(sa).toMatchObject({ state: "blocked", waits: [expect.objectContaining({ change: "acme-runs/t_b", outcome: "wait" })] });
    expect(sa.open_errors.map((d) => d.code)).toContain("claim_wounded");
    // The wounded holder's claim is gone, so nothing is contended for the senior.
    expect(c.status("acme-runs/t_b")).toMatchObject({ state: "clear", contended: [] });
  });

  it("wait-die: the junior's edit dies (blocked with claim_die); the holder's claims expire with their lease", () => {
    const c = coord({ policy: "wait-die" } as Partial<CoordinatorInit>);
    const a = c.hello(hello("acme-runs", "acme-runs/t_a", "t_a"));
    const b = c.hello(hello("acme-runs", "acme-runs/t_b", "t_b"));
    c.submit(a.session, edit(a.delivered_through, K));
    expect(c.submit(b.session, edit(b.delivered_through, K)).verdict).toBe("reject");
    const sb = c.status("acme-runs/t_b");
    expect(sb).toMatchObject({ state: "blocked", policy: "wait-die", claims: [] });
    expect(sb.open_errors.map((d) => d.code)).toEqual(["claim_die"]);
    expect(c.status("acme-runs/t_a").claims.map((x) => x.key)).toEqual([K]);
    c.tick(48 * 3600_000);
    expect(c.status("acme-runs/t_a")).toMatchObject({ state: "clear", claims: [] });
  });
});
