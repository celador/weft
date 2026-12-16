// `weft prune [--days N] [--dry-run]` and the store line of `weft status`.
//
// Weft's local gateway (wrangler dev) records every request in a trace store (spans + logs, traceStore.ts) that
// nothing trims. A janitor next to the gateway keeps it to the retention window and size cap by itself; `weft prune`
// runs the same pass now, on this machine's store, with the gateway running or not.

import { join } from "node:path";
import { hasTraceStore, fmtBytes, pruneTraces, traceFiles, traceSettings, traceStats, dirBytes, type TraceConfig, type TraceSettings } from "./traceStore";
import { gatewayAlive, trimLogs } from "./logs";
import { janitorAlive } from "./janitor";
import { c, configDir, info, ok, readJson, tilde, warn, WeftError } from "./util";

export type PruneCmd = { days?: number; dryRun: boolean };

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const keepText = (s: TraceSettings) => `keeps ${s.days === 0 ? "everything" : plural(s.days, "day")}, ${s.maxMb === 0 ? "no size cap" : `cap ${fmtBytes(s.maxMb * 1024 * 1024)}`}`;
export const localDir = () => join(configDir(), "local");
export const settingsNow = (): TraceSettings => traceSettings(process.env, readJson<TraceConfig>(join(configDir(), "cli.json"), {}));

export type PruneOutcome = { dry_run: boolean; days: number; max_mb: number; spans: number; logs: number; row_bytes: number; before: number; after: number; over_cap: boolean };

export async function prune(o: PruneCmd): Promise<PruneOutcome | undefined> {
  const dir = localDir();
  const s = settingsNow();
  const days = o.days ?? s.days;
  if (!Number.isFinite(days) || days < 0) throw new WeftError("--days needs a number >= 0", "0 keeps everything; the default is 7");
  if (!hasTraceStore(dir)) {
    console.log(`No local trace store on this machine (nothing under ${tilde(join(dir, "state", "v3", "observability"))}): nothing to prune.`);
    return undefined;
  }
  const before = (await Promise.all(traceFiles(dir).map((f) => traceStats(f)))).filter((x) => x !== undefined);
  const total = before.reduce((a, b) => a + b.bytes, 0);
  const spans = before.reduce((a, b) => a + b.spans, 0);
  const logs = before.reduce((a, b) => a + b.logs, 0);
  console.log(`${c.bold("trace store")}  ${tilde(dir)}/state/v3/observability  ${fmtBytes(total)}  ${c.dim(`${spans.toLocaleString("en-US")} spans, ${logs.toLocaleString("en-US")} logs; ${keepText({ ...s, days })}`)}`);
  if (gatewayAlive(dir) && !o.dryRun) info(c.dim("the gateway keeps running; its writes interleave with the prune (a compaction may pause them for a minute)"));
  const r = await pruneTraces(dir, { days, maxBytes: s.maxMb * 1024 * 1024, dryRun: o.dryRun, ...(process.env.WEFT_PRUNE_BATCH ? { batch: Number(process.env.WEFT_PRUNE_BATCH) } : {}) });
  console.log(
    `${o.dryRun ? c.cyan("would remove") : c.green("removed")}  ${plural(r.spans, "span")} and ${plural(r.logs, "log row")} ${c.dim(`(${fmtBytes(r.row_bytes)} of data${days ? `, older than ${plural(days, "day")}` : ""}${s.maxMb ? ` or over the ${fmtBytes(s.maxMb * 1024 * 1024)} cap` : ""})`)}`,
  );
  for (const m of r.skipped) warn(m);
  if (r.over_cap) warn(`still over the ${fmtBytes(s.maxMb * 1024 * 1024)} cap with nothing old left to remove: raise it with traceMaxMb in ${tilde(join(configDir(), "cli.json"))}`);
  if (!o.dryRun) {
    const t = trimLogs(dir, days);
    if (t.log) ok(`trimmed gateway.log by ${fmtBytes(t.log)}`);
    if (t.wrangler) ok(`removed ${fmtBytes(t.wrangler)} of old wrangler logs`);
    const how = r.files.map((f) => f.compacted).find((x) => x !== "none");
    console.log(`${c.bold("trace store")}  ${fmtBytes(r.bytes_before)} -> ${fmtBytes(r.bytes_after)}${how ? c.dim(` (${how === "vacuum" ? "compacted; later passes return space without pausing writes" : "freed pages returned"})`) : ""}`);
    if (!how && r.row_bytes > 0 && r.bytes_after >= r.bytes_before) info(c.dim("no compaction this pass (it needs 16 MB+ of free pages and a tenth of the file); freed pages are reused by new writes"));
  }
  return { dry_run: o.dryRun, days, max_mb: s.maxMb, spans: r.spans, logs: r.logs, row_bytes: r.row_bytes, before: r.bytes_before, after: r.bytes_after, over_cap: r.over_cap };
}

/** The `store` lines of `weft status` for the gateway on this machine; undefined when `url` is not it (hosted, someone else's). */
export async function storeLine(url: string): Promise<string | undefined> {
  if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(url)) return undefined;
  const dir = localDir();
  const stateBytes = dirBytes(join(dir, "state"));
  if (!stateBytes) return undefined;
  const s = settingsNow();
  const files = (await Promise.all(traceFiles(dir).map((f) => traceStats(f, { counts: false })))).filter((x) => x !== undefined);
  const trace = files.reduce((a, f) => a + f.bytes, 0);
  const free = files.reduce((a, f) => a + f.free_bytes, 0);
  const jan = janitorAlive(dir) ? c.green("janitor on") : c.yellow("janitor off");
  const over = s.maxMb > 0 && trace > s.maxMb * 1024 * 1024 ? c.yellow(" (over the cap: weft prune)") : "";
  return `${c.bold("store")}    ${fmtBytes(stateBytes)} ${c.dim(tilde(join(dir, "state")))}${trace ? `, of which trace store ${fmtBytes(trace)}${free >= 16 * 1024 * 1024 ? c.dim(` (${fmtBytes(free)} free inside)`) : ""}${over}` : ""}  ${c.dim(keepText(s))} ${c.dim("·")} ${jan}`;
}
