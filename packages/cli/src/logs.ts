// The gateway's own log files: wrangler's output (gateway.log) and wrangler's per-run logs, both outside the
// trace store and both appended to forever. Plain fs; safe while the gateway runs.

import { closeSync, existsSync, openSync, readdirSync, readSync, rmSync, statSync, truncateSync, writeSync } from "node:fs";
import { join } from "node:path";
import { readSecret } from "./util";

/** gateway.log is cut back to its newest KEEP bytes once it passes MAX. */
export const LOG_MAX_BYTES = 32 * 1024 * 1024;
export const LOG_KEEP_BYTES = 4 * 1024 * 1024;

const fileBytes = (p: string): number => {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
};

export function gatewayAlive(dir: string): boolean {
  const pid = Number(readSecret(join(dir, "gateway.pid")));
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Keep the newest `keep` bytes of a log that has grown past `max`; returns bytes dropped. The gateway holds the log
 * open in append mode, so truncating in place is safe: its next write lands at the new end.
 */
export function trimLog(path: string, max = LOG_MAX_BYTES, keep = LOG_KEEP_BYTES): number {
  const size = fileBytes(path);
  if (size <= max) return 0;
  const fd = openSync(path, "r");
  const buf = Buffer.alloc(Math.min(keep, size));
  try {
    readSync(fd, buf, 0, buf.length, size - buf.length);
  } finally {
    closeSync(fd);
  }
  const nl = buf.indexOf(10); // start the kept tail on a whole line
  const tail = nl >= 0 && nl < buf.length - 1 ? buf.subarray(nl + 1) : buf;
  truncateSync(path, 0);
  const w = openSync(path, "a");
  try {
    writeSync(w, tail);
  } finally {
    closeSync(w);
  }
  return size - tail.length;
}

/** Delete `*.log` files in `dir` older than `days` (0 = keep all). Returns bytes freed. */
export function pruneOldLogs(dir: string, days: number, now = Date.now()): number {
  if (days <= 0 || !existsSync(dir)) return 0;
  let freed = 0;
  for (const n of readdirSync(dir)) {
    if (!n.endsWith(".log")) continue;
    const p = join(dir, n);
    try {
      const st = statSync(p);
      if (st.isFile() && now - st.mtimeMs > days * 86_400_000) {
        rmSync(p);
        freed += st.size;
      }
    } catch {
      /* gone already */
    }
  }
  return freed;
}

/** Trim gateway.log and expire wrangler's per-run logs (older than the retention window; 30 days when it is "forever"). */
export function trimLogs(dir: string, days: number): { log: number; wrangler: number } {
  return { log: trimLog(join(dir, "gateway.log")), wrangler: pruneOldLogs(join(dir, "wrangler-logs"), days > 0 ? days : 30) };
}
