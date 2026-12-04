// Workflow instance ids (shared with the gateway, which creates/signals instances).
// Cloudflare Workflows ids: [a-zA-Z0-9_-], at most 100 characters, unique per workflow.

export function instanceId(prefix: string, ...parts: string[]): string {
  const body = parts.map((p) => p.replace(/[^a-zA-Z0-9_-]/g, "_")).join("-");
  return `${prefix}-${body}`.slice(0, 100);
}

/**
 * Short, stable stand-in for a change id inside an instance id. A Change-Id (`I` + 40 hex) keeps its first 13
 * characters (the ids of existing instances); any other id (Irios runs: `<tenant>-runs/<task>`, whose first 13
 * characters are shared by every task of a tenant) becomes `c` + FNV-1a of the whole id.
 */
export function changeKey(change: string): string {
  if (/^I[0-9a-f]{40}$/.test(change)) return change.slice(0, 13);
  let h = 0x811c9dc5;
  for (let i = 0; i < change.length; i++) h = Math.imul(h ^ change.charCodeAt(i), 0x01000193) >>> 0;
  let h2 = 0x01000193;
  for (let i = change.length - 1; i >= 0; i--) h2 = Math.imul(h2 ^ change.charCodeAt(i), 0x811c9dc5) >>> 0;
  return `c${h.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export const ids = {
  /** One ProcessRevision per pushed revision (a redelivered push event is a no-op). */
  process: (change: string, sha: string) => instanceId("rev", changeKey(change), sha.slice(0, 12)),
  /** LandChange: one per request (a retry after a failure is a new instance). */
  land: (change: string, at: number) => instanceId("land", changeKey(change), String(at)),
  revert: (repo: string, op: string, at: number) => instanceId("revert", repo, op, String(at)),
  /** BestOfN: one per task, so `approve` and `candidate` events can find it. */
  bestOfN: (repo: string, task: string) => instanceId("bestofn", repo, task),
};
