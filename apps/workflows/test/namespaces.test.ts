// Namespace routing in weft-workflows: jobs on Irios projects mint tokens through IRIOS_ARTIFACTS; instance ids stay
// distinct for Irios change ids (`<tenant>-runs/<task>`) and unchanged for Change-Ids.
import { describe, expect, it } from "vitest";
import type { ArtifactsLike } from "@weft/artifacts";
import { artifactsFor } from "../src/artifacts-ns";
import { changeKey, ids } from "../src/core/ids";

const fake = (name: string) => ({ name }) as unknown as ArtifactsLike;

describe("artifactsFor", () => {
  const env = { ARTIFACTS: fake("weft"), IRIOS_ARTIFACTS: fake("irios"), WEFT_ARTIFACTS_NAMESPACE: "weft", WEFT_IRIOS_NAMESPACE: "irios" };
  it("routes the Irios namespace to IRIOS_ARTIFACTS and everything else to ARTIFACTS", () => {
    expect(artifactsFor(env, "irios")).toBe(env.IRIOS_ARTIFACTS);
    expect(artifactsFor(env, "weft")).toBe(env.ARTIFACTS);
    expect(artifactsFor(env, undefined)).toBe(env.ARTIFACTS);
    expect(artifactsFor(env, null)).toBe(env.ARTIFACTS);
    // preview's own namespace (no var override needed for old rows) keeps working
    expect(artifactsFor({ ARTIFACTS: fake("p"), WEFT_ARTIFACTS_NAMESPACE: "weft-preview" }, "weft-preview")).toEqual({ name: "p" });
  });
  it("refuses an Irios repo on a Worker without IRIOS_ARTIFACTS instead of minting in the wrong namespace", () => {
    expect(() => artifactsFor({ ARTIFACTS: fake("weft") }, "irios")).toThrow(/IRIOS_ARTIFACTS/);
  });
});

describe("instance ids", () => {
  it("keep the Change-Id prefix (existing instances) and hash other change ids", () => {
    const cid = "I" + "ab".repeat(20);
    expect(ids.process(cid, "c".repeat(40))).toBe(`rev-${cid.slice(0, 13)}-${"c".repeat(12)}`);
    expect(changeKey("acme-runs/t_1")).toMatch(/^c[0-9a-f]{16}$/);
    expect(ids.process("acme-runs/t_1", "c".repeat(40))).not.toBe(ids.process("acme-runs/t_2", "c".repeat(40)));
    expect(ids.process("acme-runs/t_1", "c".repeat(40))).toBe(ids.process("acme-runs/t_1", "c".repeat(40)));
    expect(ids.process("acme-runs/t_1", "c".repeat(40))).toMatch(/^[A-Za-z0-9_-]{1,100}$/);
  });
});
