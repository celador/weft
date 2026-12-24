// A read-only git call the adapter kills at its timeout leaves no index.lock behind.
// A stub `git` first on PATH takes the lock like a refreshing git does unless GIT_OPTIONAL_LOCKS=0, then hangs.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { ClaudeAdapter } from "../src/hooks";
import type { Loaded } from "../src/config";

const STUB = `#!/bin/sh\nif [ "$GIT_OPTIONAL_LOCKS" != "0" ]; then : > "$2/.git/index.lock"; fi\nexec sleep 30\n`;

describe("killed read-only git leaves no index.lock", () => {
  let dir: string;
  let savedPath: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "weft-gitlock-"));
    mkdirSync(join(dir, "repo", ".git"), { recursive: true });
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "git"), STUB);
    chmodSync(join(dir, "bin", "git"), 0o755);
    savedPath = process.env.PATH;
    process.env.PATH = `${join(dir, "bin")}${delimiter}${savedPath}`;
  });
  afterEach(() => {
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  });

  it("adapter git() timeout kill", () => {
    const root = join(dir, "repo");
    const loaded: Loaded = { root, token: "t", config: { url: "http://unused", repo: "demo", agent: "a", task: { id: "T", title: "w" }, change: "I-a" } };
    const a = new ClaudeAdapter(loaded, {} as never);
    expect(a.git(["status", "--porcelain"])).toBeUndefined();
    expect(existsSync(join(root, ".git", "index.lock"))).toBe(false);
  }, 15_000);
});
