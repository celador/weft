// Which gateway the CLI talks to, and the space it holds there.
//
//   local   http://127.0.0.1:7878          the default: the same gateway on this machine, nothing leaves it
//   hosted  https://weft-hosted.elier.ai   opt-in: `weft --hosted` or `weft use hosted`
//   own     your Cloudflare account         `weft deploy`
//
// ~/.config/weft/cli.json (0600) keeps, per gateway URL, the space id and its owner and
// read session (`viewer`: a device session for this CLI, see below); each checkout keeps a pointer in .weft/space.json and a copy of the owner
// token in .weft/space-token (0600, git-ignored) so the repo can find its space again.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { createServer as createNetServer } from "node:net";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { Api, statusOf } from "./api";
import { packageDist } from "./adapters";
import { ensureJanitor } from "./janitor";
import { trimLogs } from "./logs";
import { traceSettings, type TraceConfig } from "./traceStore";
import { c, configDir, info, ok, readJson, readSecret, VERSION, WeftError, which, writeJson, writeSecret } from "./util";

export const HOSTED_URL = "https://weft-hosted.elier.ai";
export const LOCAL_PORT = 7878;
const WRANGLER = "wrangler@4";

export type GatewayState = { kind: "hosted" | "local" | "own"; space?: string; owner?: string; viewer?: string; viewerId?: string; admin?: string; name?: string; created_at?: string };
/**
 * A space this machine joined as a teammate (`--join <space>:<code>`), by space id. Kept apart from `gateways` (one own
 * space per gateway): joining a teammate's space never replaces this machine's own space on the same gateway.
 */
export type JoinedSpace = { url: string; key: string; handle: string; member: string; joined_at: string; viewer?: string; viewerId?: string };
export type CliState = {
  default?: string;
  gateways: Record<string, GatewayState>;
  spaces?: Record<string, JoinedSpace>;
  /** Days of spans and logs the local gateway's trace store keeps (default 7; 0 = forever). $WEFT_TRACE_RETENTION_DAYS overrides. */
  traceRetentionDays?: number;
  /** Size cap of that store in MB (default 2048; 0 = no cap). $WEFT_TRACE_MAX_MB overrides. */
  traceMaxMb?: number;
} & TraceConfig;

const statePath = (env = process.env) => join(configDir(env), "cli.json");

export function loadState(env = process.env): CliState {
  const s = readJson<CliState>(statePath(env), { gateways: {} });
  s.gateways ??= {};
  return s;
}

export function saveState(s: CliState, env = process.env): void {
  writeJson(statePath(env), s, true);
}

export function kindOf(url: string): GatewayState["kind"] {
  if (url === HOSTED_URL) return "hosted";
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(url)) return "local";
  return "own";
}

/** `.weft/space.json`. `role: "member"` = this repo uses a space it joined; `.weft/space-token` then holds the member key. */
export type RepoPointer = { url: string; space: string; repo: string; name: string; role?: "member"; handle?: string };

export function readPointer(root: string): RepoPointer | undefined {
  const p = readJson<RepoPointer | null>(join(root, ".weft", "space.json"), null);
  return p && p.url && p.space && p.repo ? p : undefined;
}

// ------------------------------------------------------------------ the Hermes adapter's feed
//
// Hermes kanban workers report through the Hermes adapter (<configDir>/hermes-adapter.json, or
// $WEFT_HERMES_CONFIG) to one gateway: `url`, with each project directory mapped to a repo in
// `projects.repos`. A checkout that sits in such a project already has a feed, so the CLI uses it
// rather than creating a second, empty one in a hosted space. The VS Code extension and the
// hermes-ios relay (Otto) read the same two files, so every client shows the same events.

/** The shared human token file every client reads ({url, token, scopes:["human"], repos:"*"}). */
export const HUMAN_TOKEN_FILE = "otto-human-token.json";

export type HermesPointer = { url: string; repo: string; project: string; config: string };

export function hermesConfigPath(env = process.env): string {
  const p = env.WEFT_HERMES_CONFIG?.trim();
  if (p) return p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
  return join(configDir(env), "hermes-adapter.json");
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** The Hermes adapter mapping for any of `dirs` (this checkout, its main checkout), longest project first. */
export function hermesPointer(dirs: string[], env = process.env): HermesPointer | undefined {
  const config = hermesConfigPath(env);
  const cfg = readJson<{ url?: unknown; enabled?: unknown; projects?: { repos?: Record<string, unknown> } } | null>(config, null);
  const url = typeof cfg?.url === "string" ? cfg.url.trim().replace(/\/+$/, "") : "";
  if (!cfg || cfg.enabled === false || !url) return undefined;
  const projects = Object.entries(cfg.projects?.repos ?? {})
    .filter((e): e is [string, string] => typeof e[1] === "string" && !!e[0] && !!e[1])
    .map(([p, repo]) => ({ dir: real(p.startsWith("~/") ? join(homedir(), p.slice(2)) : p), repo }))
    .sort((a, b) => b.dir.length - a.dir.length);
  for (const d of dirs.map(real)) {
    const hit = projects.find((p) => d === p.dir || d.startsWith(p.dir + sep));
    if (hit) return { url, repo: hit.repo, project: hit.dir, config };
  }
  return undefined;
}

/**
 * The addresses of the gateway at `url`: itself, plus the Hermes adapter config's `public_url` when
 * `url` is that config's `url` (the Mac reaches its own gateway on loopback, phones on the tailnet).
 */
export function gatewayAliases(url: string, env = process.env): string[] {
  const norm = normGatewayUrl;
  const out = [norm(url)].filter(Boolean);
  if (!out.length) return out;
  const cfg = readJson<{ url?: unknown; public_url?: unknown } | null>(hermesConfigPath(env), null);
  if (cfg && norm(cfg.url) === out[0] && norm(cfg.public_url)) out.push(norm(cfg.public_url));
  return out;
}

/**
 * A gateway URL for comparison: trimmed, no trailing slash, scheme and host lowercased (both are
 * case-insensitive). "" for anything that is not a non-empty string. Same rule as VS Code's
 * `normGatewayUrl` (apps/vscode/src/config.ts) and the Hermes installer's `norm_url`.
 */
export function normGatewayUrl(u: unknown): string {
  const s = typeof u === "string" ? u.trim().replace(/\/+$/, "") : "";
  const m = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#]*)(.*)$/.exec(s);
  if (!m) return s;
  const at = m[2]!.lastIndexOf("@");
  return m[1]!.toLowerCase() + m[2]!.slice(0, at + 1) + m[2]!.slice(at + 1).toLowerCase() + m[3]!;
}

/** The shared human token, when it was minted for `url` (or for the same gateway's `public_url`, the key it is saved under). */
export function sharedHumanToken(url: string, env = process.env): string | undefined {
  const j = readJson<{ url?: unknown; token?: unknown } | null>(join(configDir(env), HUMAN_TOKEN_FILE), null);
  if (!j || typeof j.url !== "string" || typeof j.token !== "string") return undefined;
  const saved = normGatewayUrl(j.url);
  return saved && gatewayAliases(url, env).includes(saved) ? j.token.trim() || undefined : undefined;
}

export function writePointer(root: string, p: RepoPointer, key: string): void {
  writeJson(join(root, ".weft", "space.json"), p);
  writeSecret(join(root, ".weft", "space-token"), key);
}

// ------------------------------------------------------------------ team join (a teammate's member key)

/** `<space>:<code>`, as `weft invite` prints it. */
export function parseJoin(s: string): { space: string; code: string } | undefined {
  const m = /^(sp[a-z0-9]{10}):([A-Za-z0-9]{5}-?[A-Za-z0-9]{5})$/.exec(s.trim());
  return m ? { space: m[1]!, code: m[2]!.toUpperCase() } : undefined;
}

/** Who this machine says it is to the space's owner: git's user.name (else the login name) and the short host name. */
export function memberIdentity(as?: string): { label: string; handle: string } {
  let name = as?.trim() ?? "";
  if (!name) {
    const r = spawnSync("git", ["config", "user.name"], { encoding: "utf8" });
    name = (r.status === 0 ? r.stdout.trim() : "") || safeUser();
  }
  const handle = name.split(/\s+/)[0]!.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20) || "member";
  return { label: `${name} on ${hostname().split(".")[0]}`, handle };
}

function safeUser(): string {
  try {
    return userInfo().username;
  } catch {
    return "teammate";
  }
}

/** The member key a member repo uses: its .weft/space-token, else the one kept in cli.json for that space. */
export function memberKey(ptr: RepoPointer, roots: string[], env = process.env): string | undefined {
  for (const r of roots) {
    const p = readPointer(r);
    const k = p?.space === ptr.space && p.role === "member" ? readSecret(join(r, ".weft", "space-token")) : undefined;
    if (k) return k;
  }
  const j = loadState(env).spaces?.[ptr.space];
  return j && j.url === ptr.url ? j.key : undefined;
}

export type MemberAccess = { space: string; key: string; handle: string; member: string };

/** A live member key for `space` on `url`, or undefined when the gateway refuses it (removed, or the space is gone). */
async function checkMember(api: Api, key: string): Promise<{ handle: string; member: string } | undefined> {
  try {
    const s = await api.space(key);
    return s.role === "member" && s.member ? { handle: s.member.handle, member: s.member.id } : undefined;
  } catch (e) {
    if (statusOf(e) === 401 || statusOf(e) === 403) return undefined;
    throw e;
  }
}

/**
 * Join `space` with an invite code: trade it for a member key, kept in cli.json under `spaces` (and, by the caller, in
 * the repo's .weft/space-token). A machine that already holds a working member key for that space reuses it and leaves
 * the code unused.
 */
export async function joinSpace(api: Api, url: string, spec: { space: string; code: string }, who: { label: string; handle: string }): Promise<MemberAccess & { reused: boolean }> {
  const state = loadState();
  const had = state.spaces?.[spec.space];
  if (had && had.url === url) {
    const live = await checkMember(api, had.key);
    if (live) return { space: spec.space, key: had.key, ...live, reused: true };
  }
  let j;
  try {
    j = await api.join(spec.space, spec.code, who.label, who.handle);
  } catch (e) {
    if (statusOf(e) === 401) throw new WeftError("that invite code is not valid or has expired (codes work once, for 30 minutes)", "Ask the space's owner for a new one: they run npx @celador/weft invite");
    if (statusOf(e) === 404) throw new WeftError(`${url} has no team join (an older gateway)`, "Its operator can update it: npx @celador/weft deploy");
    throw e;
  }
  const s = loadState();
  s.spaces = { ...(s.spaces ?? {}), [spec.space]: { url, key: j.token, handle: j.member.handle, member: j.member.id, joined_at: j.member.created_at } };
  saveState(s);
  return { space: spec.space, key: j.token, handle: j.member.handle, member: j.member.id, reused: false };
}

/** The member key of a repo that joined a space, checked with the gateway. A removed member is told so; nothing new is created. */
export async function memberAccess(api: Api, ptr: RepoPointer, roots: string[]): Promise<MemberAccess> {
  const key = memberKey(ptr, roots);
  const live = key ? await checkMember(api, key) : undefined;
  if (!key || !live)
    throw new WeftError(
      `this repo joined space ${ptr.space} as a teammate, and ${new URL(ptr.url).host} no longer accepts this machine's member key (the owner removed it, or the space was erased)`,
      "Ask the space's owner for a new invite (npx @celador/weft invite) and run the command it prints. To use a space of your own here instead: npx @celador/weft uninstall, then npx @celador/weft.",
    );
  const s = loadState();
  if (s.spaces?.[ptr.space]?.key !== key) {
    s.spaces = { ...(s.spaces ?? {}), [ptr.space]: { ...(s.spaces?.[ptr.space] ?? { joined_at: new Date().toISOString() }), url: ptr.url, key, ...live } };
    saveState(s);
  }
  return { space: ptr.space, key, ...live };
}

/** The space for `url`: from cli.json, else from this repo's .weft/space-token, else a new one. */
export async function ensureSpace(api: Api, url: string, root: string, label: string): Promise<{ gw: GatewayState; created: boolean }> {
  const state = loadState();
  const gw: GatewayState = state.gateways[url] ?? { kind: kindOf(url) };
  const tryOwner = async (owner: string | undefined) => {
    if (!owner) return undefined;
    try {
      const s = await api.space(owner);
      return s.role === "member" ? undefined : s.space.id; // a member key is never taken for an owner key
    } catch (e) {
      if (statusOf(e) === 401 || statusOf(e) === 403) return undefined;
      throw e;
    }
  };
  let created = false;
  let id = await tryOwner(gw.owner);
  if (!id) {
    const ptr = readPointer(root);
    const repoOwner = ptr?.url === url ? readSecret(join(root, ".weft", "space-token")) : undefined;
    id = await tryOwner(repoOwner);
    if (id) {
      gw.owner = repoOwner;
      delete gw.viewer;
      delete gw.viewerId;
    }
  }
  if (!id) {
    let r;
    try {
      r = await api.createSpace(label, gw.admin);
    } catch (e) {
      const code = (e as { code?: string }).code;
      // The hosted gateway makes new spaces for signed-in accounts only: sign in (free) and use the space that gives.
      if ((e as { details?: { reason?: string } }).details?.reason === "login_required") {
        info("A hosted space needs a Weft account (free). Sign in once; local Weft never needs one.");
        const { login } = await import("./login");
        const l = await login(url, { open: true, root, quiet: true });
        const st = loadState().gateways[url]!;
        ok(`signed in ${c.dim(`(space ${l.space} on your account)`)}`);
        return { gw: st, created: l.created };
      }
      if (code === "rate_limited" || code === "unavailable")
        throw new WeftError(`the hosted gateway could not create a space: ${(e as Error).message}`, "Run it on this machine instead: `npx @celador/weft use local` (the default for new projects), or `npx @celador/weft deploy` (your Cloudflare account).");
      throw e;
    }
    id = r.space.id;
    gw.owner = r.token;
    gw.created_at = r.space.created_at;
    delete gw.viewer;
    delete gw.viewerId;
    created = true;
  }
  gw.space = id;
  state.gateways[url] = gw;
  saveState(state);
  if (!gw.viewer) await mintViewer(api, url);
  return { gw: loadState().gateways[url]!, created };
}

/**
 * The feed address: the space, and nothing secret. A browser opens it, is asked for a one-time
 * pairing code (`weft pair`) and becomes a paired device. A forwarded or screenshotted URL is useless.
 */
export function feedUrl(url: string, space: string): string {
  return `${url}/feed?space=${encodeURIComponent(space)}`;
}

/**
 * This machine's own read access to the feed (`weft status`, `weft feed`, the VS Code panel's fallback):
 * a device session, paired by the owner key. It expires after 7 days without use (30 in all), shows up
 * in `weft viewers`, and is replaced by the next command that finds it gone. Kept in cli.json as `viewer`.
 */
export async function mintViewer(api: Api, url: string, joined?: string): Promise<string> {
  const state = loadState();
  if (joined) {
    // A space this machine joined: the member key pairs the CLI's own read session, kept with that space.
    const j = state.spaces?.[joined];
    if (!j || j.url !== url) throw new WeftError(`this machine has no member key for space ${joined}`, "Run the join command the space's owner sent you (npx @celador/weft invite prints it).");
    const d = await api.mintViewer(j.key, `weft CLI on ${hostname().split(".")[0]} (${j.handle})`);
    j.viewer = d.token;
    j.viewerId = d.device.id;
    saveState(state);
    return d.token;
  }
  const gw = state.gateways[url];
  if (!gw?.owner) throw new WeftError("this machine does not hold the space's owner key", "Run npx @celador/weft inside the repo that created the space.");
  const label = `weft CLI on ${hostname().split(".")[0]}`;
  let token: string;
  let id: string;
  try {
    const d = await api.mintViewer(gw.owner, label);
    token = d.token;
    id = d.device.id;
  } catch (e) {
    // A gateway deployed before device pairing has only the old long-lived read key. Use it here, on this
    // machine, for the CLI; it is never printed or put in a URL. (`weft deploy` updates such a gateway.)
    if (statusOf(e) !== 404) throw e;
    const v = await api.token(gw.owner, { kind: "viewer", label: "weft CLI" });
    token = v.token;
    id = v.info.id;
  }
  gw.viewer = token;
  gw.viewerId = id;
  saveState(state);
  return token;
}

/** Run `fn` with this machine's read session; if the gateway no longer accepts it (expired, revoked), mint a new one and retry once. */
export async function withViewer<T>(api: Api, url: string, fn: (viewer: string) => Promise<T>, joined?: string): Promise<T> {
  const s = loadState();
  let viewer = (joined ? s.spaces?.[joined]?.viewer : s.gateways[url]?.viewer) ?? (await mintViewer(api, url, joined));
  try {
    return await fn(viewer);
  } catch (e) {
    if (statusOf(e) !== 401) throw e;
    viewer = await mintViewer(api, url, joined);
    return fn(viewer);
  }
}

// ------------------------------------------------------------------ local gateway (the default)

/**
 * wrangler, installed once into ~/.config/weft/tools and run with the node running us (so a
 * global wrangler or an older node earlier on PATH never gets picked). Offline after the first install.
 */
function wranglerCmd(): { cmd: string; pre: string[] } {
  if (process.env.WEFT_USE_GLOBAL_WRANGLER === "1") {
    const w = which("wrangler");
    if (w) return { cmd: w, pre: [] };
  }
  const tools = join(configDir(), "tools");
  const js = join(tools, "node_modules", "wrangler", "bin", "wrangler.js");
  if (!existsSync(js)) {
    info(`installing wrangler (Cloudflare's CLI) into ${tools} ${c.dim("(once)")}`);
    mkdirSync(tools, { recursive: true });
    if (!existsSync(join(tools, "package.json"))) writeFileSync(join(tools, "package.json"), '{ "private": true }\n');
    const npm = join(dirname(process.execPath), process.platform === "win32" ? "npm.cmd" : "npm");
    const r = spawnSync(existsSync(npm) ? npm : "npm", ["install", "--no-audit", "--no-fund", "--update-notifier=false", "--loglevel=error", "--prefix", tools, WRANGLER], { stdio: ["ignore", "inherit", "inherit"], env: nodeEnv() });
    if (r.status !== 0 || !existsSync(js)) throw new WeftError("installing wrangler failed", `Retry, or install it yourself: npm install --prefix ${tools} ${WRANGLER}`);
  }
  return { cmd: process.execPath, pre: [js] };
}

/** PATH with this node first, so wrangler (and the node it spawns) is the same, supported version. */
function nodeEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`, WRANGLER_SEND_METRICS: "false" };
}

/** A Worker project for the bundled gateway (coordinator + registry only). */
function writeWorkerProject(dir: string, cfg: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true });
  const bundle = join(packageDist(), "gateway", "index.js");
  if (!existsSync(bundle)) throw new WeftError("gateway bundle missing from this package", "Reinstall: npx @celador/weft@latest");
  writeFileSync(join(dir, "index.js"), readFileSync(bundle));
  writeJson(join(dir, "wrangler.json"), {
    main: "index.js",
    compatibility_date: "2025-09-06",
    no_bundle: true,
    durable_objects: { bindings: [{ name: "WEFT_REPO", class_name: "RepoCoordinator" }, { name: "WEFT_REGISTRY", class_name: "Registry" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["RepoCoordinator", "Registry"] }],
    ...cfg,
  });
}

async function healthy(url: string): Promise<boolean> {
  try {
    await new Api(url).health();
    return true;
  } catch {
    return false;
  }
}

/** Start (or reuse) the local gateway on 127.0.0.1:8787. State lives in ~/.config/weft/local. */
function portFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const srv = createNetServer();
    srv.once("error", () => done(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => done(true)));
  });
}

export async function startLocal(want?: number): Promise<{ url: string; admin: string }> {
  const dir = join(configDir(), "local");
  let admin = readSecret(join(dir, "admin-token"));
  const last = Number(readSecret(join(dir, "port"))) || undefined;
  let port = want ?? last ?? LOCAL_PORT;
  if (admin && (await healthy(`http://127.0.0.1:${port}`))) {
    ensureJanitor(dir); // a gateway started by an older Weft has none
    return { url: `http://127.0.0.1:${port}`, admin };
  }
  if (!want) for (let i = 0; i < 20 && !(await portFree(port)); i++) port = LOCAL_PORT + 1 + i;
  else if (!(await portFree(port))) throw new WeftError(`port ${port} is in use by another program`, "Pick another: npx @celador/weft --local --url http://127.0.0.1:<port>");
  const url = `http://127.0.0.1:${port}`;
  writeSecret(join(dir, "port"), String(port));
  admin ??= Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("hex");
  writeSecret(join(dir, "admin-token"), admin);
  // The Worker project gets its own directory: wrangler dev watches it and reloads on any change,
  // so the state and the log live next to it, not inside it.
  const project = join(dir, "worker");
  writeWorkerProject(project, { name: "weft-local", vars: { WEFT_SIGNUPS: "admin" } });
  // The gateway is down: trim the log files it left (the janitor keeps the trace store itself in bounds from here on).
  try {
    trimLogs(dir, traceSettings(process.env, loadState()).days);
  } catch {
    /* housekeeping never stops a start */
  }
  writeFileSync(join(project, ".dev.vars"), `WEFT_ADMIN_TOKEN=${admin}\n`, { mode: 0o600 });
  const { cmd, pre } = wranglerCmd();
  const log = openSync(join(dir, "gateway.log"), "a");
  info(`starting the local gateway on ${url} ${c.dim("(first start takes ~10 s)")}`);
  // wrangler dev records every request as spans + logs in a trace store that grew to ~20 GB and that Weft never reads:
  // off unless asked for (WEFT_LOCAL_TRACES=1). `--log-level warn`: its per-request lines were the other thing that grew
  // without bound (gateway.log); wrangler's per-run logs go into the local dir, where they are pruned.
  const child = spawn(cmd, [...pre, "dev", "--config", join(project, "wrangler.json"), "--ip", "127.0.0.1", "--port", String(port), "--persist-to", join(dir, "state"), "--log-level", "warn", "--show-interactive-dev-session=false"], {
    cwd: project,
    detached: true,
    stdio: ["ignore", log, log],
    env: { ...nodeEnv(), CLOUDFLARE_API_TOKEN: "", WRANGLER_LOG_PATH: join(dir, "wrangler-logs"), ...(process.env.WEFT_LOCAL_TRACES === "1" || process.env.X_LOCAL_OBSERVABILITY ? {} : { X_LOCAL_OBSERVABILITY: "false" }) },
  });
  child.unref();
  writeFileSync(join(dir, "gateway.pid"), String(child.pid));
  const end = Date.now() + 120_000;
  while (Date.now() < end) {
    if (await healthy(url)) {
      ok(`local gateway running ${c.dim(`(pid ${child.pid}; logs ${join(dir, "gateway.log")}; stop: npx @celador/weft local stop)`)}`);
      ensureJanitor(dir);
      return { url, admin };
    }
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 750));
  }
  throw new WeftError("the local gateway did not start", `See ${join(dir, "gateway.log")}`);
}

export async function stopLocal(): Promise<boolean> {
  const pidFile = join(configDir(), "local", "gateway.pid");
  const pid = Number(readSecret(pidFile));
  if (!pid) return false;
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  if (!alive()) return false;
  // wrangler dev runs detached in its own process group (wrangler + workerd): stop the group.
  for (const sig of ["SIGINT", "SIGTERM", "SIGKILL"] as const) {
    try {
      process.kill(-pid, sig);
    } catch {
      /* group gone */
    }
    for (let i = 0; i < 20 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
    if (!alive()) break;
  }
  writeFileSync(pidFile, "");
  return !alive();
}

// ------------------------------------------------------------------ your own Cloudflare (`weft deploy`)

function wrangler(args: string[], opts: { cwd: string; input?: string; inherit?: boolean }) {
  const { cmd, pre } = wranglerCmd();
  const env = nodeEnv();
  return spawnSync(cmd, [...pre, ...args], { cwd: opts.cwd, env, encoding: "utf8", ...(opts.input !== undefined ? { input: opts.input } : {}), stdio: opts.inherit ? "inherit" : ["pipe", "pipe", "pipe"] });
}

export async function deploy(o: { name: string; domain?: string }): Promise<{ url: string }> {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(o.name)) throw new WeftError("--name must be lowercase letters, digits and '-'");
  const dir = join(configDir(), "deploy", o.name);
  info(`deploying Weft's gateway to your Cloudflare account as Worker ${c.bold(o.name)}`);
  // 1. login (OAuth in the browser) unless a token or a login is already there
  const who = wrangler(["whoami"], { cwd: configDir() });
  if (who.status !== 0 || /not authenticated|You are not authenticated/i.test(`${who.stdout}${who.stderr}`)) {
    info("log in to Cloudflare (a browser window opens)");
    const l = wrangler(["login"], { cwd: configDir(), inherit: true });
    if (l.status !== 0) throw new WeftError("Cloudflare login failed", "Or set CLOUDFLARE_API_TOKEN (Workers Scripts:Edit) and retry.");
  }
  // 2. the Worker: coordinator + registry, Durable Objects with SQLite storage (free plan works)
  writeWorkerProject(dir, {
    name: o.name,
    ...(o.domain ? { workers_dev: false, routes: [{ pattern: o.domain, custom_domain: true }] } : { workers_dev: true }),
    vars: { WEFT_SIGNUPS: "admin" },
    observability: { enabled: true },
  });
  const d = wrangler(["deploy", "--config", join(dir, "wrangler.json")], { cwd: dir });
  const out = `${d.stdout}\n${d.stderr}`;
  if (d.status !== 0) throw new WeftError(`wrangler deploy failed:\n${out.trim().split("\n").slice(-15).join("\n")}`);
  const url = o.domain ? `https://${o.domain}` : (/(https:\/\/[^\s]+\.workers\.dev)/.exec(out)?.[1] ?? "");
  if (!url) throw new WeftError(`deployed, but could not find the Worker's URL in wrangler's output:\n${out.slice(-800)}`);
  // 3. the operator secret (stays on this machine and in the Worker)
  const state = loadState();
  const gw: GatewayState = state.gateways[url] ?? { kind: "own", name: o.name };
  gw.admin ??= Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("hex");
  let s = wrangler(["secret", "put", "WEFT_ADMIN_TOKEN", "--config", join(dir, "wrangler.json")], { cwd: dir, input: gw.admin });
  // A brand-new Worker can take a few seconds to be visible to the secrets API.
  for (let i = 0; i < 5 && s.status !== 0 && /does not exist|10007/.test(`${s.stdout}${s.stderr}`); i++) {
    await new Promise((r) => setTimeout(r, 4000));
    s = wrangler(["secret", "put", "WEFT_ADMIN_TOKEN", "--config", join(dir, "wrangler.json")], { cwd: dir, input: gw.admin });
  }
  if (s.status !== 0) throw new WeftError(`setting the admin secret failed:\n${(s.stderr || s.stdout).trim().slice(-600)}`);
  state.gateways[url] = gw;
  state.default = url;
  saveState(state);
  writeSecret(join(dir, "admin-token"), gw.admin);
  // 4. wait until it answers. For a custom domain, first wait for public DNS (over HTTPS), so the
  // health poll never asks this machine's resolver too early and gets a cached "no such host".
  const end = Date.now() + 180_000;
  if (o.domain) {
    while (Date.now() < end) {
      try {
        const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(o.domain)}&type=A`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(5000) });
        if (((await r.json()) as { Answer?: unknown[] }).Answer?.length) break;
      } catch {
        /* retry */
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  while (Date.now() < end && !(await healthy(url))) await new Promise((r) => setTimeout(r, 3000));
  if (!(await healthy(url))) throw new WeftError(`deployed to ${url}, but it does not answer yet`, "Wait a minute and run `npx @celador/weft` again.");
  // the secret ships as a new version a few seconds after the code: wait until the admin key works
  const api = new Api(url);
  while (Date.now() < end) {
    try {
      await api.call("GET", "/v1/admin/hosted", gw.admin);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  ok(`your gateway is live at ${c.bold(url)} ${c.dim(`(weft ${VERSION})`)}`);
  return { url };
}
