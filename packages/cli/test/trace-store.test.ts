// The local gateway's trace store (wrangler's spans + logs): retention by age and by size, the disk handed back,
// writes that keep landing during a prune, the janitor, and the log files around it.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { janitor } from "../src/janitor";
import { pruneOldLogs, trimLog } from "../src/logs";
import { parseArgs } from "../src/main";
import { fmtBytes, hasTraceStore, loadSqlite, pruneTraceFile, pruneTraces, traceFiles, traceSettings, traceStats } from "../src/traceStore";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const tmp: string[] = [];
afterEach(() => {
  while (tmp.length) rmSync(tmp.pop()!, { recursive: true, force: true });
});
const home = () => {
  const d = mkdtempSync(join(tmpdir(), "weft-trace-"));
  tmp.push(d);
  return d;
};

type Db = InstanceType<typeof import("node:sqlite").DatabaseSync>;

/** A local dir with a trace store shaped like wrangler's (spans + logs, WAL, auto_vacuum off) and a Durable Object database beside it. */
async function seed(o: { old?: number; fresh?: number; blob?: number; base?: number } = {}) {
  const base = o.base ?? NOW;
  const sqlite = (await loadSqlite())!;
  const dir = home();
  const file = join(dir, "state", "v3", "observability", "miniflare-wobs-trace-store", "a590acd7.sqlite");
  mkdirSync(join(file, ".."), { recursive: true });
  const db = new sqlite.DatabaseSync(file);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE spans (trace_id TEXT NOT NULL, span_id TEXT NOT NULL, parent_id TEXT, service TEXT, name TEXT, kind TEXT, start_ms INTEGER, duration_ms INTEGER, outcome TEXT, error TEXT, attributes BLOB, created_at TEXT DEFAULT (datetime('now')), PRIMARY KEY (trace_id, span_id));
    CREATE INDEX spans_roots ON spans (start_ms) WHERE parent_id IS NULL;
    CREATE TABLE logs (trace_id TEXT NOT NULL, span_id TEXT, seq INTEGER NOT NULL, ts_ms INTEGER, level TEXT, message TEXT, operation TEXT, created_at TEXT DEFAULT (datetime('now')), PRIMARY KEY (trace_id, seq));
    CREATE INDEX logs_by_level ON logs (level);`);
  const t = { n: 0 };
  const add = (count: number, at: number, blob = o.blob ?? 4000) => {
    db.exec("BEGIN");
    const sp = db.prepare("INSERT INTO spans (trace_id, span_id, parent_id, name, start_ms, duration_ms, attributes) VALUES (?, ?, ?, 'durable_object_storage_exec', ?, 1, ?)");
    const lg = db.prepare("INSERT INTO logs (trace_id, span_id, seq, ts_ms, level, message) VALUES (?, ?, 1, ?, 'info', 'a log line')");
    for (let i = 0; i < count; i++) {
      const id = `t${t.n++}`;
      sp.run(id, "s1", i % 5 ? "s0" : null, at + i, Buffer.alloc(blob, 120));
      lg.run(id, "s1", at + i);
    }
    db.exec("COMMIT");
  };
  add(o.old ?? 3000, base - 10 * DAY);
  add(o.fresh ?? 300, base - 1 * DAY);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  // the gateway's own event log lives next to it and must never be touched
  const doFile = join(dir, "state", "v3", "do", "weft-local-RepoCoordinator", "ff00.sqlite");
  mkdirSync(join(doFile, ".."), { recursive: true });
  const d2 = new sqlite.DatabaseSync(doFile);
  d2.exec("CREATE TABLE events (seq INTEGER PRIMARY KEY, record TEXT); CREATE TABLE spans (x INTEGER)");
  d2.exec("INSERT INTO events (record) VALUES ('{\"diff\":\"keep me\"}')");
  d2.close();
  const count = (table: string, where = "1=1", ...a: number[]) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...a) as { n: number }).n;
  return { dir, file, db, doFile, add, count, size: () => statSync(file).size + (existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0) };
}
const fast = { batch: 100, pauseMs: 0, now: NOW, minFreeBytes: 1 };

describe("trace store retention", () => {
  it("settings: env beats cli.json beats the default (7 days, 2048 MB); 0 is allowed", () => {
    expect(traceSettings({})).toEqual({ days: 7, maxMb: 2048, from: { days: "default", maxMb: "default" } });
    expect(traceSettings({}, { traceRetentionDays: 3, traceMaxMb: 500 })).toMatchObject({ days: 3, maxMb: 500, from: { days: "config", maxMb: "config" } });
    expect(traceSettings({ WEFT_TRACE_RETENTION_DAYS: "1", WEFT_TRACE_MAX_MB: "0" }, { traceRetentionDays: 3, traceMaxMb: 500 })).toMatchObject({ days: 1, maxMb: 0, from: { days: "env", maxMb: "env" } });
    expect(traceSettings({ WEFT_TRACE_RETENTION_DAYS: "0" })).toMatchObject({ days: 0 });
    expect(traceSettings({ WEFT_TRACE_RETENTION_DAYS: "abc", WEFT_TRACE_MAX_MB: "-5" }, { traceRetentionDays: "x" })).toMatchObject({ days: 7, maxMb: 2048 });
  });

  it("finds only the observability store, and never touches the gateway's event log", async () => {
    const s = await seed();
    expect(traceFiles(s.dir)).toEqual([s.file]);
    expect(hasTraceStore(s.dir)).toBe(true);
    await pruneTraces(s.dir, { days: 0.0001, maxBytes: 0, ...fast });
    const sqlite = (await loadSqlite())!;
    const d = new sqlite.DatabaseSync(s.doFile);
    expect((d.prepare("SELECT record FROM events").get() as { record: string }).record).toContain("keep me");
    d.close();
    // a database that merely has a table called spans is refused
    expect((await pruneTraceFile(s.doFile, { days: 1, maxBytes: 0, ...fast })).skipped).toBe("not a trace store");
    expect(await traceStats(s.doFile)).toBeUndefined();
  });

  it("drops spans and logs older than the window, keeps newer ones, and the file shrinks", async () => {
    const s = await seed();
    const before = s.size();
    expect(before).toBeGreaterThan(12_000_000);
    expect([s.count("spans"), s.count("logs")]).toEqual([3300, 3300]);

    const r = await pruneTraceFile(s.file, { days: 7, maxBytes: 0, ...fast });

    expect(r).toMatchObject({ spans: 3000, logs: 3000, compacted: "vacuum", over_cap: false });
    expect([s.count("spans"), s.count("logs")]).toEqual([300, 300]); // the day-old rows stay
    expect(s.count("spans", "start_ms < ?", NOW - 7 * DAY)).toBe(0);
    expect(r.row_bytes).toBeGreaterThan(3000 * 4000);
    expect(s.size()).toBeLessThan(before * 0.2);
    expect(r.bytes_after).toBe(s.size());
    // the file is now in incremental mode, so the next pass returns space without a rewrite
    expect((await traceStats(s.file))!.auto_vacuum).toBe(2);
    // and the store is still a working database
    s.add(10, NOW);
    expect(s.count("spans")).toBe(310);
    // nothing left to remove: a second pass changes nothing
    const again = await pruneTraceFile(s.file, { days: 7, maxBytes: 0, ...fast });
    expect(again).toMatchObject({ spans: 0, logs: 0 });
  });

  it("the second pass gives space back with an incremental vacuum (no rewrite, no pause)", async () => {
    const s = await seed({ old: 500, fresh: 100 });
    await pruneTraceFile(s.file, { days: 7, maxBytes: 0, ...fast });
    s.add(2000, NOW - 9 * DAY); // old data written after the first pass
    const bigger = s.size();
    expect(bigger).toBeGreaterThan(8_000_000);
    const r = await pruneTraceFile(s.file, { days: 7, maxBytes: 0, ...fast });
    expect(r).toMatchObject({ spans: 2000, compacted: "incremental" });
    expect(s.size()).toBeLessThan(bigger * 0.3);
  });

  it("a dry run reports what a real pass removes and changes nothing", async () => {
    const s = await seed({ old: 400, fresh: 50 });
    const before = s.size();
    const dry = await pruneTraceFile(s.file, { days: 7, maxBytes: 0, dryRun: true, ...fast });
    expect(dry).toMatchObject({ dry_run: true, spans: 400, logs: 400 });
    expect(s.count("spans")).toBe(450);
    expect(s.size()).toBe(before);
    const real = await pruneTraceFile(s.file, { days: 7, maxBytes: 0, ...fast });
    expect([real.spans, real.logs, real.row_bytes]).toEqual([dry.spans, dry.logs, dry.row_bytes]);
  });

  it("days = 0 keeps everything", async () => {
    const s = await seed({ old: 200, fresh: 20 });
    const r = await pruneTraceFile(s.file, { days: 0, maxBytes: 0, ...fast });
    expect([r.spans, r.logs]).toEqual([0, 0]);
    expect(s.count("spans")).toBe(220);
  });

  it("writes from the gateway keep succeeding while a prune runs (no lost rows, no busy errors)", async () => {
    const s = await seed({ old: 3000, fresh: 100 });
    const sqlite = (await loadSqlite())!;
    const writer: Db = new sqlite.DatabaseSync(s.file); // the gateway's own connection
    writer.exec("PRAGMA busy_timeout = 5000");
    const ins = writer.prepare("INSERT INTO spans (trace_id, span_id, name, start_ms, attributes) VALUES (?, 's', 'live', ?, ?)");
    let written = 0;
    let errors = 0;
    let stop = false;
    const live = (async () => {
      while (!stop) {
        try {
          ins.run(`live${written}`, NOW, Buffer.alloc(2000, 1));
          written++;
        } catch {
          errors++;
        }
        await new Promise((r) => setTimeout(r, 1));
      }
    })();
    const r = await pruneTraceFile(s.file, { days: 7, maxBytes: 0, batch: 50, pauseMs: 2, now: NOW, minFreeBytes: 1 }); // 120 slices, a pause between each
    stop = true;
    await live;
    expect(r.spans).toBe(3000);
    expect(written).toBeGreaterThan(30); // writes landed throughout
    expect(errors).toBe(0);
    expect(s.count("spans", "trace_id LIKE 'live%'")).toBe(written); // every one is there afterwards, through the vacuum too
    writer.close();
  });

  it("the cap drops the oldest first until the live data fits, and says so when it cannot", async () => {
    const s = await seed({ old: 0, fresh: 0 });
    s.add(1000, NOW - 5 * DAY);
    s.add(1000, NOW - 3 * DAY);
    s.add(1000, NOW - 1 * DAY); // all inside the 7-day window: only the cap can remove them
    const before = s.size();
    expect(before).toBeGreaterThan(12_000_000);
    const cap = 7_000_000;
    const dry = await pruneTraceFile(s.file, { days: 7, maxBytes: cap, dryRun: true, ...fast });
    expect(dry.spans).toBeGreaterThan(900);
    expect(s.count("spans")).toBe(3000);
    const r = await pruneTraceFile(s.file, { days: 7, maxBytes: cap, ...fast });
    expect(r.over_cap).toBe(false);
    expect(r.spans).toBeGreaterThanOrEqual(1000);
    expect(s.size()).toBeLessThanOrEqual(cap * 1.05);
    expect(s.count("spans", "start_ms < ?", NOW - 4 * DAY)).toBe(0); // the 5-day-old rows went first
    expect(s.count("spans", "start_ms >= ?", NOW - 2 * DAY)).toBeGreaterThan(900); // the newest are the last to go
    // a cap below what a few rows need: everything is removed and the report does not claim success
    const tiny = await pruneTraceFile(s.file, { days: 7, maxBytes: 1, ...fast });
    expect(s.count("spans")).toBe(0);
    expect(tiny.over_cap).toBe(true); // the empty file's own pages are still more than 1 byte
  });

  it("the janitor prunes on its schedule while the gateway runs and exits when it is gone", async () => {
    const s = await seed({ old: 400, fresh: 40, base: Date.now() }); // real clock: the janitor uses it
    const cfg = join(s.dir, "cfg");
    mkdirSync(cfg);
    const saved = { ...process.env };
    process.env.WEFT_HOME = cfg;
    process.env.WEFT_TRACE_RETENTION_DAYS = "7";
    process.env.WEFT_TRACE_MAX_MB = "0";
    try {
      writeFileSync(join(s.dir, "gateway.pid"), String(process.pid)); // "the gateway" is this process
      const done = janitor(s.dir, { everyMs: 60_000, firstDelayMs: 50, pollMs: 100 });
      for (let i = 0; i < 100 && s.count("spans") > 40; i++) await new Promise((r) => setTimeout(r, 100));
      expect(s.count("spans")).toBe(40); // the 10-day-old rows are gone, the day-old ones stay
      writeFileSync(join(s.dir, "gateway.pid"), ""); // the gateway stops
      await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error("janitor did not exit")), 40_000))]);
      expect(readFileSync(join(s.dir, "janitor.log"), "utf8")).toMatch(/pruned \d+ spans/);
      expect(readFileSync(join(s.dir, "janitor.log"), "utf8")).toMatch(/gateway is gone/);
    } finally {
      process.env = saved;
    }
  }, 60_000);
});

describe("the gateway's log files", () => {
  it("trimLog keeps the newest lines in place (the gateway's append-mode writer carries on)", () => {
    const dir = home();
    const log = join(dir, "gateway.log");
    const line = (i: number) => `line ${String(i).padStart(6, "0")} ${"y".repeat(80)}\n`;
    for (let i = 0; i < 3000; i++) appendFileSync(log, line(i));
    expect(trimLog(log, 10_000_000)).toBe(0);
    const size = statSync(log).size;
    const freed = trimLog(log, 100_000, 20_000);
    expect(freed).toBeGreaterThan(size - 21_000);
    const kept = readFileSync(log, "utf8");
    expect(kept.length).toBeLessThanOrEqual(20_000);
    expect(kept.startsWith("line ")).toBe(true);
    expect(kept.endsWith(line(2999))).toBe(true);
    appendFileSync(log, line(3000));
    expect(readFileSync(log, "utf8").endsWith(line(3000))).toBe(true);
  });

  it("pruneOldLogs removes *.log older than the window and leaves newer files and other names", () => {
    const dir = home();
    const [old, fresh, other] = ["wrangler-old.log", "wrangler-new.log", "keep.txt"].map((n) => join(dir, n));
    for (const f of [old!, fresh!, other!]) writeFileSync(f, "z".repeat(1000));
    const past = (Date.now() - 20 * DAY) / 1000;
    utimesSync(old!, past, past);
    utimesSync(other!, past, past);
    expect(pruneOldLogs(dir, 7)).toBe(1000);
    expect(existsSync(old!)).toBe(false);
    expect(existsSync(fresh!)).toBe(true);
    expect(existsSync(other!)).toBe(true);
    expect(pruneOldLogs(dir, 0)).toBe(0);
  });
});

describe("weft prune", () => {
  it("parses --days and --dry-run", () => {
    expect(parseArgs(["prune"])).toMatchObject({ cmd: "prune", o: { dryRun: false } });
    expect(parseArgs(["prune", "--days", "2", "--dry-run"])).toMatchObject({ cmd: "prune", o: { days: 2, dryRun: true } });
    expect(parseArgs(["prune", "--days", "0"]).o.days).toBe(0);
    expect(() => parseArgs(["prune", "--days", "-1"])).toThrow(/>= 0/);
    expect(() => parseArgs(["prune", "--days", "soon"])).toThrow(/>= 0/);
    expect(fmtBytes(20 * 1024 ** 3)).toBe("20.0 GB");
  });
});
