// What an enforce repo's Hermes plugin sends around its hook deadline (the pre-check, and changes a
// late post_tool_call reports from the background worker) must stay valid WCP: the gateway answers a
// bad shape with invalid_message, which the fail-open plugin only logs.
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validate } from "../../../protocol/src/index";

const here = dirname(fileURLToPath(import.meta.url));

describe("hermes plugin hook deadline", () => {
  it("the check and the late reports validate against the WCP schema", () => {
    const out = execFileSync("python3", [resolve(here, "../tests/emit_deadline_events.py")], { encoding: "utf8" });
    const bodies = JSON.parse(out) as Array<{ mode: string; event: { files: string[]; tool: { name: string } } }>;
    expect(bodies.map((b) => [b.mode, b.event.tool.name, b.event.files])).toEqual([
      ["check", "write_file", ["src/a.md"]],
      ["commit", "write_file", ["src/a.md"]],
      ["commit", "terminal", ["src/a.md"]],
    ]);
    for (const body of bodies) {
      const v = validate("Submit", body);
      expect(v.ok ? [] : v.issues, JSON.stringify(body)).toEqual([]);
    }
  }, 60_000);
});
