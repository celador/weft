// The local gateway's trace store, and keeping it small.
//
// `wrangler dev` (which runs the gateway on this machine, ~/.config/weft/local) records every request as
// spans and logs in its own SQLite file:
//
//   <local>/state/v3/observability/miniflare-wobs-trace-store/<hash>.sqlite     tables `spans`, `logs`
//
// One Weft request makes ~150 `durable_object_storage_exec` spans (the SQL text and its bindings, which include
// diffs), so the file grows by tens of KB per request and wrangler never trims it: on a busy machine it reached
// ~20 GB. Weft does not use it. Three defences, in this order:
//   1. a gateway started by Weft no longer records it (X_LOCAL_OBSERVABILITY=false; opt back in with WEFT_LOCAL_TRACES=1);
//   2. whatever is in the file is kept for `traceRetentionDays` (7) and `traceMaxMb` (2048): the janitor
//      (janitor.ts) prunes on start and every 6 hours, in small batches so the gateway's own writes never wait;
//   3. the freed pages are handed back to the disk (incremental vacuum once the file is in that mode, a one-off VACUUM
//      to get it there).
// `weft prune` runs the same pass on demand. Weft's own event log (the gateway's Durable Object databases) is
// never touched here: it is the product's immutable record.
//
// Plain fs plus node:sqlite, loaded lazily (a Node without it skips the prune and says so).

import { existsSync, lstatSync, readdirSync, statSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { tilde } from "./util";

export const TRACE_DEFAULT_DAYS = 7;
export const TRACE_DEFAULT_MB = 2048;
const DAY = 86_400_000;
const MB = 1024 * 1024;

export type TraceConfig = { traceRetentionDays?: unknown; traceMaxMb?: unknown };
export type TraceSettings = { days: number; maxMb: number; from: { days: "env" | "config" | "default"; maxMb: "env" | "config" | "default" } };

const nonNeg = (v: unknown): number | undefined => {
  const n = typeof v === "string" ? (v.trim() === "" ? NaN : Number(v)) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

/**
 * How long the trace store keeps spans and logs, and how big it may get. Order: env override
 * (WEFT_TRACE_RETENTION_DAYS / WEFT_TRACE_MAX_MB), then `traceRetentionDays` / `traceMaxMb` in ~/.config/weft/cli.json,
 * then 7 days / 2048 MB. 0 days = keep forever; 0 MB = no size cap.
 */
export function traceSettings(env: NodeJS.ProcessEnv, cfg: TraceConfig = {}): TraceSettings {
  const pick = (e: unknown, c: unknown, d: number): [number, "env" | "config" | "default"] => {
    const ev = nonNeg(e);
    if (ev !== undefined) return [ev, "env"];
    const cv = nonNeg(c);
    if (cv !== undefined) return [cv, "config"];
    return [d, "default"];
  };
  const [days, fd] = pick(env.WEFT_TRACE_RETENTION_DAYS, cfg.traceRetentionDays, TRACE_DEFAULT_DAYS);
  const [maxMb, fm] = pick(env.WEFT_TRACE_MAX_MB, cfg.traceMaxMb, TRACE_DEFAULT_MB);
  return { days, maxMb, from: { days: fd, maxMb: fm } };
}

export const fmtBytes = (n: number): string => {
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
};

const fileBytes = (p: string): number => {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
};

export function dirBytes(path: string): number {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.size;
  let total = 0;
  for (const name of readdirSync(path)) total += dirBytes(join(path, name));
  return total;
}

type Sqlite = typeof import("node:sqlite");
let sqliteMod: Sqlite | null | undefined;
/** node:sqlite without its experimental-feature warning on stderr; null when this Node has none. */
export async function loadSqlite(): Promise<Sqlite | null> {
  if (sqliteMod !== undefined) return sqliteMod;
  const orig = process.emitWarning;
  process.emitWarning = ((w: string | Error, ...a: unknown[]) => {
    if (/sqlite/i.test(typeof w === "string" ? w : w.message)) return;
    return (orig as (...x: unknown[]) => void).call(process, w, ...a);
  }) as typeof process.emitWarning;
  try {
    sqliteMod = await import("node:sqlite");
  } catch {
    sqliteMod = null;
  } finally {
    process.emitWarning = orig;
  }
  return sqliteMod;
}

// The trace store's database files: <state>/v3/observability/<store>/<hash>.sqlite (not the per-directory metadata.sqlite).
export function traceFiles(dir: string): string[] {
  const root = join(dir, "state", "v3", "observability");
  const out: string[] = [];
  let subs: string[];
  try {
    subs = readdirSync(root);
  } catch {
    return out;
  }
  for (const s of subs) {
    let names: string[];
    try {
      names = readdirSync(join(root, s));
    } catch {
      continue;
    }
    for (const n of names) if (n.endsWith(".sqlite") && n !== "metadata.sqlite") out.push(join(root, s, n));
  }
  return out;
}

export type TraceStats = {
  file: string;
  /** main file + WAL, what is on disk */
  bytes: number;
  /** pages inside that hold nothing: what a compaction gives back */
  free_bytes: number;
  spans: number;
  logs: number;
  oldest_ms: number | null;
  auto_vacuum: number;
};

type Db = InstanceType<Sqlite["DatabaseSync"]>;
const one = <T>(db: Db, sql: string, ...a: Array<string | number>): T => db.prepare(sql).get(...a) as T;

/** Is this really the trace store (a `spans` table with start_ms and a `logs` table)? Nothing else is ever pruned. */
function isTraceDb(db: Db): boolean {
  const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
  const s = cols("spans");
  const l = cols("logs");
  return ["trace_id", "span_id", "start_ms"].every((c) => s.includes(c)) && ["trace_id", "seq"].every((c) => l.includes(c));
}

/** Row counts, size and free space of one trace store file (read-only; counts are exact, so this scans the file once). */
export async function traceStats(file: string, o: { counts?: boolean } = {}): Promise<TraceStats | undefined> {
  const sqlite = await loadSqlite();
  const bytes = fileBytes(file) + fileBytes(`${file}-wal`);
  const base: TraceStats = { file, bytes, free_bytes: 0, spans: 0, logs: 0, oldest_ms: null, auto_vacuum: 0 };
  if (!sqlite) return base;
  let db: Db | undefined;
  try {
    db = new sqlite.DatabaseSync(file, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    if (!isTraceDb(db)) return undefined;
    const ps = one<{ page_size: number }>(db, "PRAGMA page_size").page_size;
    base.free_bytes = one<{ freelist_count: number }>(db, "PRAGMA freelist_count").freelist_count * ps;
    base.auto_vacuum = one<{ auto_vacuum: number }>(db, "PRAGMA auto_vacuum").auto_vacuum;
    if (o.counts !== false) {
      base.spans = one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM spans").n;
      base.logs = one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM logs").n;
      base.oldest_ms = one<{ m: number | null }>(db, "SELECT MIN(start_ms) AS m FROM spans").m;
    }
    return base;
  } catch {
    return base; // locked or half-written: sizes only
  } finally {
    db?.close();
  }
}

export type PruneOpts = {
  /** Keep this many days (0 = no age rule). Fractions work (tests). */
  days: number;
  /** Cap on the live data in the file, bytes (0 = no cap). */
  maxBytes: number;
  dryRun?: boolean;
  now?: number;
  /** Rows per delete (default 200) and the pause between deletes (default 15 ms): the gateway's own writes slot in between. */
  batch?: number;
  pauseMs?: number;
  /** Compact (give disk back) when at least this much of the file is free pages and it is a tenth of it (default 16 MB). */
  minFreeBytes?: number;
  /** Compact whatever is free, however small. */
  forceCompact?: boolean;
  /** Skip compaction (never give disk back this pass). */
  noCompact?: boolean;
};

export type PruneResult = {
  file: string;
  dry_run: boolean;
  spans: number;
  logs: number;
  /** payload bytes of those rows (what the age rule and the cap removed) */
  row_bytes: number;
  bytes_before: number;
  bytes_after: number;
  free_bytes_after: number;
  compacted: "vacuum" | "incremental" | "none";
  /** still above the cap with nothing old left to remove */
  over_cap: boolean;
  skipped?: string;
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Spans and logs older than the window, then the oldest of the rest while over the cap; then give the disk back. */
export async function pruneTraceFile(file: string, o: PruneOpts): Promise<PruneResult> {
  const sqlite = await loadSqlite();
  const res: PruneResult = { file, dry_run: !!o.dryRun, spans: 0, logs: 0, row_bytes: 0, bytes_before: fileBytes(file) + fileBytes(`${file}-wal`), bytes_after: 0, free_bytes_after: 0, compacted: "none", over_cap: false };
  if (!sqlite) return { ...res, bytes_after: res.bytes_before, skipped: "this Node has no node:sqlite (needs Node 22.13+)" };
  const batch = Math.max(1, o.batch ?? 200);
  const pause = o.pauseMs ?? 15;
  const now = o.now ?? Date.now();
  const db = new sqlite.DatabaseSync(file, { readOnly: !!o.dryRun });
  try {
    db.exec("PRAGMA busy_timeout = 30000");
    if (!isTraceDb(db)) return { ...res, bytes_after: res.bytes_before, skipped: "not a trace store" };
    const ps = one<{ page_size: number }>(db, "PRAGMA page_size").page_size;
    const live = () => (one<{ page_count: number }>(db, "PRAGMA page_count").page_count - one<{ freelist_count: number }>(db, "PRAGMA freelist_count").freelist_count) * ps;
    const cutoff = o.days > 0 ? now - o.days * DAY : undefined;
    const SPAN_BYTES = "length(trace_id) + length(span_id) + COALESCE(length(attributes), 0) + COALESCE(length(name), 0) + COALESCE(length(error), 0) + 80";
    const LOG_BYTES = "length(trace_id) + COALESCE(length(message), 0) + COALESCE(length(operation), 0) + 60";
    // `logs.ts_ms` can be NULL: fall back to created_at (UTC text)
    const logTs = "COALESCE(ts_ms, CAST(strftime('%s', created_at) AS INTEGER) * 1000)";

    if (cutoff !== undefined) {
      if (o.dryRun) {
        const s = one<{ n: number; b: number }>(db, `SELECT COUNT(*) AS n, COALESCE(SUM(${SPAN_BYTES}), 0) AS b FROM spans WHERE start_ms < ?`, cutoff);
        const l = one<{ n: number; b: number }>(db, `SELECT COUNT(*) AS n, COALESCE(SUM(${LOG_BYTES}), 0) AS b FROM logs WHERE ${logTs} < ?`, cutoff);
        res.spans = s.n;
        res.logs = l.n;
        res.row_bytes = s.b + l.b;
      } else {
        for (const [table, where, bytes] of [
          ["spans", "start_ms < ?", SPAN_BYTES],
          ["logs", `${logTs} < ?`, LOG_BYTES],
        ] as const) {
          for (;;) {
            const g = one<{ n: number; b: number }>(db, `SELECT COUNT(*) AS n, COALESCE(SUM(${bytes}), 0) AS b FROM (SELECT * FROM ${table} WHERE ${where} LIMIT ${batch})`, cutoff);
            if (!g.n) break;
            db.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} LIMIT ${batch})`).run(cutoff);
            res[table] += g.n;
            res.row_bytes += g.b;
            if (g.n < batch) break;
            await sleep(pause);
          }
        }
      }
    }

    // the cap: oldest first (insertion order) until the live data fits
    if (o.maxBytes > 0) {
      let liveNow = live();
      if (o.dryRun) {
        // a dry run deletes nothing: what the cap would take on top of the age rule
        const over = liveNow - res.row_bytes - o.maxBytes;
        if (over > 0) {
          const rows = one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM spans").n + one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM logs").n;
          res.spans += Math.ceil(over / Math.max(1, liveNow / Math.max(1, rows)));
          res.row_bytes += over;
        }
      } else {
        for (let guard = 0; liveNow > o.maxBytes && guard < 10_000_000; guard++) {
          const s = one<{ n: number; b: number }>(db, `SELECT COUNT(*) AS n, COALESCE(SUM(${SPAN_BYTES}), 0) AS b FROM (SELECT * FROM spans ORDER BY rowid LIMIT ${batch})`);
          if (s.n) {
            const edge = one<{ m: number | null }>(db, `SELECT MAX(start_ms) AS m FROM (SELECT start_ms FROM spans ORDER BY rowid LIMIT ${batch})`).m;
            db.prepare(`DELETE FROM spans WHERE rowid IN (SELECT rowid FROM spans ORDER BY rowid LIMIT ${batch})`).run();
            res.spans += s.n;
            res.row_bytes += s.b;
            // the logs of that stretch go with them
            if (edge !== null) {
              const l = one<{ n: number; b: number }>(db, `SELECT COUNT(*) AS n, COALESCE(SUM(${LOG_BYTES}), 0) AS b FROM (SELECT * FROM logs WHERE ${logTs} <= ? LIMIT ${batch * 5})`, edge);
              if (l.n) {
                db.prepare(`DELETE FROM logs WHERE rowid IN (SELECT rowid FROM logs WHERE ${logTs} <= ? LIMIT ${batch * 5})`).run(edge);
                res.logs += l.n;
                res.row_bytes += l.b;
              }
            }
          } else {
            const l = one<{ n: number; b: number }>(db, `SELECT COUNT(*) AS n, COALESCE(SUM(${LOG_BYTES}), 0) AS b FROM (SELECT * FROM logs ORDER BY rowid LIMIT ${batch})`);
            if (!l.n) break;
            db.prepare(`DELETE FROM logs WHERE rowid IN (SELECT rowid FROM logs ORDER BY rowid LIMIT ${batch})`).run();
            res.logs += l.n;
            res.row_bytes += l.b;
          }
          liveNow = live();
          await sleep(pause);
        }
      }
      res.over_cap = !o.dryRun && liveNow > o.maxBytes * 1.05;
    }

    if (o.dryRun) {
      res.bytes_after = res.bytes_before;
      return res;
    }

    // give the disk back
    const free = () => one<{ freelist_count: number }>(db, "PRAGMA freelist_count").freelist_count * ps;
    const av = one<{ auto_vacuum: number }>(db, "PRAGMA auto_vacuum").auto_vacuum;
    const worth = free() > 0 && (o.forceCompact || (free() >= (o.minFreeBytes ?? 16 * MB) && free() >= res.bytes_before / 10));
    if (worth && !o.noCompact) {
      if (av === 2) {
        // incremental mode: return free pages from the file's end, a slice at a time
        for (let i = 0; i < 100_000 && free() > 0; i++) {
          db.exec("PRAGMA incremental_vacuum(4000)");
          await sleep(pause);
        }
        res.compacted = "incremental";
      } else {
        // one rewrite puts the file into incremental mode for good: later passes never need to stop the writers
        const need = live() * 2.2 + 64 * MB;
        const avail = (() => {
          try {
            const f = statfsSync(join(file, ".."));
            return Number(f.bavail) * Number(f.bsize);
          } catch {
            return Infinity;
          }
        })();
        if (avail < need) res.skipped = `not enough free disk to compact ${tilde(file)} (needs ~${fmtBytes(need)})`;
        else {
          db.exec("PRAGMA auto_vacuum = INCREMENTAL");
          db.exec("VACUUM");
          res.compacted = "vacuum";
        }
      }
    }
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      /* a reader holds it; the WAL is folded in at the next checkpoint */
    }
    res.bytes_after = fileBytes(file) + fileBytes(`${file}-wal`);
    res.free_bytes_after = free();
    return res;
  } finally {
    db.close();
  }
}

export type PruneAll = { files: PruneResult[]; spans: number; logs: number; row_bytes: number; bytes_before: number; bytes_after: number; over_cap: boolean; skipped: string[] };

/** The pass over every trace store file under `dir` (the cap is split across files by size; there is normally one). */
export async function pruneTraces(dir: string, o: Omit<PruneOpts, "maxBytes"> & { maxBytes: number }): Promise<PruneAll> {
  const files = traceFiles(dir);
  const total = files.reduce((a, f) => a + fileBytes(f), 0) || 1;
  const out: PruneAll = { files: [], spans: 0, logs: 0, row_bytes: 0, bytes_before: 0, bytes_after: 0, over_cap: false, skipped: [] };
  for (const f of files) {
    const share = o.maxBytes > 0 ? Math.max(MB, Math.floor((o.maxBytes * fileBytes(f)) / total)) : 0;
    const r = await pruneTraceFile(f, { ...o, maxBytes: share });
    out.files.push(r);
    out.spans += r.spans;
    out.logs += r.logs;
    out.row_bytes += r.row_bytes;
    out.bytes_before += r.bytes_before;
    out.bytes_after += r.bytes_after;
    out.over_cap ||= r.over_cap;
    if (r.skipped) out.skipped.push(r.skipped);
  }
  return out;
}

export const hasTraceStore = (dir: string): boolean => existsSync(join(dir, "state", "v3", "observability")) && traceFiles(dir).length > 0;
