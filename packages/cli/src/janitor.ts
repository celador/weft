// The janitor: a small background process that keeps the local gateway's trace store (traceStore.ts) inside its
// retention window and size cap. `startLocal` starts one next to the gateway (and any later `weft` command starts
// one when a gateway is running without it, such as a gateway started by an older Weft). It prunes shortly after
// it starts, then every 6 hours (WEFT_TRACE_PRUNE_HOURS), and exits when the gateway it watches is gone.
// It never runs when WEFT_JANITOR=0.

import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, openSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { gatewayAlive, trimLog, trimLogs } from "./logs";
import { fmtBytes, hasTraceStore, pruneTraces, traceSettings, type TraceConfig } from "./traceStore";
import { configDir, readJson, readSecret } from "./util";

const pidFile = (dir: string) => join(dir, "janitor.pid");

const alive = (pid: number): boolean => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A janitor is running for `dir`: its pid is alive and (where `ps` exists) is really a weft janitor, not a pid the OS reused. */
export const janitorAlive = (dir: string): boolean => {
  const pid = Number(readSecret(pidFile(dir)));
  if (!alive(pid)) return false;
  if (process.platform === "win32") return true;
  const r = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
  return r.status !== 0 || /janitor/.test(r.stdout);
};

/** Start the janitor for the gateway in `dir` unless one is already running. Returns true if it started one. */
export function ensureJanitor(dir: string, env = process.env): boolean {
  if (env.WEFT_JANITOR === "0" || !existsSync(dir) || janitorAlive(dir)) return false;
  const script = fileURLToPath(import.meta.url);
  if (!script.endsWith(".mjs")) return false; // only from the built CLI, not from tests or source
  const log = openSync(join(dir, "janitor.log"), "a");
  try {
    const child = spawn(process.execPath, [script, "janitor", "--dir", dir], { detached: true, stdio: ["ignore", log, log], env });
    child.unref();
    writeFileSync(pidFile(dir), String(child.pid));
    return true;
  } finally {
    closeSync(log);
  }
}

const stamp = () => new Date().toISOString().replace("T", " ").slice(0, 19);

/** `weft janitor --dir DIR` (internal). Runs until the gateway in DIR is no longer running. */
export async function janitor(dir: string, o: { everyMs?: number; firstDelayMs?: number; pollMs?: number } = {}): Promise<void> {
  const every = o.everyMs ?? Math.max(0.01, Number(process.env.WEFT_TRACE_PRUNE_HOURS) || 6) * 3_600_000;
  const first = o.firstDelayMs ?? 20_000;
  writeFileSync(pidFile(dir), String(process.pid));
  const say = (m: string) => {
    try {
      appendFileSync(join(dir, "janitor.log"), `${stamp()} ${m}\n`);
      trimLog(join(dir, "janitor.log"), 1024 * 1024, 256 * 1024);
    } catch {
      /* logging is best effort */
    }
  };
  say(`janitor started (pid ${process.pid})`);
  let wait = first;
  for (;;) {
    // sleep in slices so a stopped gateway ends the janitor within a minute
    const until = Date.now() + wait;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, Math.min(o.pollMs ?? 30_000, Math.max(50, until - Date.now()))));
      if (!gatewayAlive(dir)) {
        say("the gateway is gone: janitor exits");
        return;
      }
    }
    if (!gatewayAlive(dir)) {
      say("the gateway is gone: janitor exits");
      return;
    }
    try {
      const s = traceSettings(process.env, readJson<TraceConfig>(join(configDir(), "cli.json"), {}));
      trimLogs(dir, s.days);
      if (hasTraceStore(dir)) {
        const r = await pruneTraces(dir, { days: s.days, maxBytes: s.maxMb * 1024 * 1024 });
        say(`pruned ${r.spans} spans + ${r.logs} logs (${fmtBytes(r.row_bytes)}); trace store ${fmtBytes(r.bytes_before)} -> ${fmtBytes(r.bytes_after)}${r.over_cap ? "; still over the cap" : ""}${r.skipped.length ? `; ${r.skipped.join("; ")}` : ""}`);
      }
    } catch (e) {
      say(`prune failed: ${(e as Error).message}`);
    }
    wait = every;
  }
}
