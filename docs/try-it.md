# Try Weft

One command, in any git repository. No login, no account, no Cloudflare setup. It runs on your
machine by default: your code and diffs never leave it.


```sh
npx @celador/weft
```

(The npm package is `@celador/weft`; the name `weft` was already taken on npm.)

Watch it: [a first run on a clean macOS account](https://weft-media.elier.ai/weft-npx-first-run.mp4)
(1:50, only node and Claude Code installed). `npx` starts at 19:42:36; at 19:43:19 Weft stops
the second Claude Code agent's edit, which calls `calcTotal(items)` after the first agent changed
its signature in the other worktree, and the two agents negotiate. 43 seconds, end to end.

It takes under a minute (about 11 s the first time on a fast connection, most of it installing
Cloudflare's `wrangler` once into `~/.config/weft/tools`) and:

1. starts a **local space**: the same gateway Weft hosts, running on your machine with
   `wrangler dev` (`127.0.0.1:7878`). Its state is in `~/.config/weft/local`; the space's key is
   stored in `~/.config/weft` and in the repo's `.weft/`, which git ignores. Running it again
   reuses both. `npx @celador/weft local stop` stops the gateway;
2. adds Weft's hooks for every coding agent it finds on your PATH (Claude Code, Codex, Cursor
   CLI, GitHub Copilot CLI, OpenCode, Gemini CLI, Antigravity) to every checkout of the repo. With a single checkout it offers a
   second `git worktree` (`../<repo>-2`), so two agents can work side by side; with no agent
   installed it sets up a file watcher instead;
3. prints your **live feed** address and a one-time **pairing code**, and opens the address (the address carries no key; the page asks for the code once).

```
✓ created your local space spxxxxxxxxxx (127.0.0.1:7878; your edits stay on this machine)
✓ repo shop (new)
✓ worktree ~/code/shop-2 (branch shop-2)
✓ Codex + Claude Code hooks in ~/code/shop (agent shop)
✓ Codex + Claude Code hooks in ~/code/shop-2 (agent shop-2)

Live feed (the address has no key in it; a browser pairs once with the code)
  http://127.0.0.1:7878/feed?space=spxxxxxxxxxx
  pairing code  K7M2P-9XQ4T  one use, expires in 10 minutes
  more devices: npx @celador/weft pair · see or revoke them: npx @celador/weft viewers

Next: start one agent per checkout, each in its own terminal:
  $ cd ~/code/shop && claude
  $ cd ~/code/shop-2 && claude
  (or, in the same checkouts: codex)

First run:
  Codex asks once to review the new hooks: choose "Trust all and continue" (headless: codex exec --dangerously-bypass-hook-trust)
```

## See a squiggle in two minutes

No repo handy, or want the known-good collision first? This writes a two-file sample repo
(`./weft-demo`, plus `./weft-demo-2` as the second checkout), sets it up the same way, and prints
the two prompts to give your agents:

```sh
npx @celador/weft demo
```

In your own repo: in the first checkout, ask the agent to change a function's signature; in the
second, ask its agent to use that function the old way. With the demo repo:

```sh
cd weft-demo   && claude -p "In src/pricing.ts, make calcTotal take a second parameter opts: { taxRate: number }." --permission-mode acceptEdits
cd weft-demo-2 && claude -p "In src/cart.ts, show the cart total computed with calcTotal(items) from ./pricing." --permission-mode acceptEdits
```

The second agent's edit is refused before it reaches the disk, with a `stale_assumption`
diagnostic and the first agent's diff. It then adapts its call (or negotiates with the other
agent). The feed shows both edits and the refusal as they happen.

The same two prompts with other agents (headless, so the first-run trust question is answered
by a flag; see the next section):

```sh
codex exec --dangerously-bypass-hook-trust -s workspace-write "<prompt>"
opencode run "<prompt>"
copilot -p "<prompt>" --allow-all-tools --trust-folder
gemini -p "<prompt>" --yolo --skip-trust
cursor-agent -p --trust --force "<prompt>"
agy -p "<prompt>" --dangerously-skip-permissions
```

## First run in each agent

Most agents ask once before they run project hooks. Say yes, or Weft's hooks do not run:

| Agent | Start it with | What it asks the first time |
|---|---|---|
| Claude Code | `claude` | nothing |
| Codex | `codex` | "Hooks need review": choose **Trust all and continue**. Headless `codex exec` skips untrusted hooks without saying so; use `codex exec --dangerously-bypass-hook-trust` there |
| Cursor CLI | `cursor-agent` | to trust the workspace (headless: `cursor-agent -p --trust`) |
| GitHub Copilot CLI | `copilot` | to trust the folder (headless: `copilot -p ... --trust-folder`) |
| Gemini CLI | `gemini` | to trust the folder; untrusted folders ignore project hooks (headless: `gemini --skip-trust`) |
| OpenCode | `opencode` | nothing |
| Antigravity | `agy` | nothing |

The setup prints the same notes under "First run" for the agents it found.

**Agents with MCP but no hooks** (Zed, Warp, JetBrains, Xcode, Trae, Continue): add Weft's MCP
server to the agent's MCP settings, once per checkout. It reports every file the agent changes
and gives the model `weft_check`, `weft_status`, `weft_history` and the other Weft tools:

```json
{ "command": "npx", "args": ["-y", "@celador/weft", "mcp", "--dir", "/path/to/checkout"] }
```

The per-harness config files are in [packages/mcp/README.md](../packages/mcp/README.md).


## Everyday commands

| Command | What it does |
|---|---|
| `npx @celador/weft status` | gateway, space, checkouts, recent events, the feed address and a pairing code |
| `npx @celador/weft prune [--days N] [--dry-run]` | trim the local gateway's trace store (spans + logs): keep N days (default 7) and 2 GB, give the disk back |
| `npx @celador/weft pair` | a one-time code to pair another browser or phone with the live feed |
| `npx @celador/weft viewers [revoke <id>\|--all]` | list the paired devices (label, created, last seen); unpair one or all |
| `npx @celador/weft feed` | the live feed in your terminal |
| `npx @celador/weft demo [dir]` | a two-file sample repo with two checkouts, set up, and the prompts that make two agents collide |
| `npx @celador/weft add [name]` | another worktree for one more parallel agent |
| `npx @celador/weft mcp` | Weft's MCP server for this checkout (agents with MCP but no hooks) |
| `npx @celador/weft uninstall [--space]` | remove Weft from the repo (`--space` also erases the space on the gateway: every stored event, diff and key, for good; asks first, `--yes` skips) |
| `npx @celador/weft --hosted` | opt in to a hosted space on Weft's Cloudflare gateway instead (your edits are sent there; 5,000 agent events a month free; Weft Pro, per user, has no event cap) |
| `npx @celador/weft use local\|hosted\|URL` | choose the default gateway; local is the default (`--local` is still accepted and does nothing extra) |
| `npx @celador/weft deploy [--domain HOST]` | your own gateway in your Cloudflare account |

Restart agents that were already running when you ran the command, each in its own checkout: not
every harness reloads hook files mid-session, and a session only ever runs the hooks of the
checkout it was started in. A Claude Code session started in the main checkout does not run a
worktree's hooks, so its subagents' edits in that worktree are not coordinated unless you give it a
per-worktree `weft-worker` subagent (see [Subagents](../packages/adapters/claude-code/README.md#subagents-install-agent-hook---root-and-hook---by-path)). If you used the hosted space before, `npx @celador/weft` keeps using it and tells
you how to switch (`npx @celador/weft use local`). How the hosted gateway keeps spaces apart, its
limits, and how to run your own are in [hosted.md](hosted.md).

## Advanced: from a clone

Everything below is the manual path, for working on Weft itself or wiring it into an existing
agent setup by hand. It takes a fresh clone to two coordinated agents on your machine, without
a Cloudflare account: install, run the tests, start a local gateway, and watch Weft deny a
conflicting edit. The optional last section deploys to your own Cloudflare account. To wire Weft
into an agent setup you already run, read [integrate.md](integrate.md) next.

### Requirements

- macOS or Linux with Git, `curl` and `openssl` (preinstalled on macOS)
- Node.js 22 or newer (CI uses Node 24): `node --version`
- pnpm 9: `pnpm --version`. If it is missing: `npm install -g pnpm@9`
  (or, on Node 22/24, `corepack enable && corepack prepare pnpm@9.15.0 --activate`;
  Node 25 no longer ships Corepack)
- Optional: [Claude Code](https://docs.claude.com/en/docs/claude-code) (`claude`) to see a real
  agent get blocked, and `jq` to read the event log

No Docker, Cloudflare login, API token or model key is needed before section 5.

### 1. Clone and install

```sh
git clone https://github.com/celador/weft.git
cd weft
pnpm install --frozen-lockfile
```

### 2. Run the tests

```sh
pnpm --filter @weft/protocol test       # WCP schema + reference coordinator conformance, seconds
pnpm -r typecheck && pnpm -r test       # the whole repository gate, about 1-2 minutes
```

The tests use local doubles for Workers, Durable Objects and containers; they need no Docker,
secrets or network services.

### 3. Start the local gateway

The gateway's `test` environment runs the coordinator and registry only, entirely on your
machine. It needs an admin token, which Wrangler reads from a gitignored file when it starts:

```sh
cd apps/gateway
echo "WEFT_ADMIN_TOKEN=$(openssl rand -hex 16)" > .dev.vars.test
pnpm dev:local                    # serves http://localhost:8787; leave it running
```

From a second terminal, `curl -s http://localhost:8787/v1/health` should print
`{"type":"health","service":"weft-gateway",...,"ok":true}`.

- **Port 8787 already in use?** Wrangler stops with
  `bind(): Address already in use (os error 48)`. Use another port and pass the same URL to every
  command below: `pnpm dev:local --port 8797`, then `--url http://localhost:8797`.
  (`lsof -iTCP:8787 -sTCP:LISTEN` shows what holds 8787.)
- Wrangler warns that `env.test` does not inherit `vars`, `workflows`, `queues` and `artifacts`.
  That is intended: the local gateway runs without them (see Known limitations).
- Changed `.dev.vars.test`? Restart `pnpm dev:local`; Wrangler reads it only at start.
- `pnpm --filter @weft/gateway dev` (without `:local`) is the full configuration with remote
  Cloudflare bindings; it needs a Cloudflare login and is not used here.

### 4. Two agents, one collision

#### 4a. One command: sample repo, tokens, adapters, both collisions

From the repository root, in the second terminal:

```sh
node scripts/local-quickstart.mjs --demo        # add --url http://localhost:8797 if you changed the port
```

It creates a tiny TypeScript repo (`shop`, in a temp dir; `--dir DIR` to choose) with two git
worktrees, `shop-agent-a` and `shop-agent-b`, registers a Weft repo for it, mints one agent token
per worktree plus a system token, installs the Claude Code adapter in both worktrees, and plays
Claude Code `Edit` calls through the adapter's real `hook` command (the JSON Claude Code sends on
stdin; no model involved):

```
1) stale_assumption: agent-b starts, agent-a changes calcTotal's signature, agent-b calls the old one
   agent-a edit src/pricing.ts: allowed
   agent-b edit src/cart.ts: DENIED
    [weft error] stale_assumption src/cart.ts:4:42: You use src/pricing.ts#calcTotal, whose signature changed in #3 by agent-a after your base #1. ...
    -export function calcTotal(items: Item[]): number {
    +export function calcTotal(items: Item[], opts: PriceOptions): number {

2) stale_overwrite: agent-a's change is merged and landed; agent-b edits calcTotal from its old base
   land #5 posted for I67833381c1a… (accepted)
   agent-b edit src/pricing.ts: DENIED
    [weft error] stale_overwrite src/pricing.ts:3:17: src/pricing.ts#calcTotal changed on trunk (#5, land by agent-a) after your base #4; ...

result:
  ok   agent-b's stale call is denied with stale_assumption
  ok   agent-b's overwrite of landed code is denied with stale_overwrite
```

The worktrees stay installed, so you can continue with real agents in them. To watch a model get
blocked, set up a fresh pair (4b, or the sample repo again with `--demo`), have agent-a change a
signature (ask `claude` in agent-a's worktree), then ask agent-b's Claude to use it:

```sh
cd <dir>/shop-agent-b
claude -p "In src/cart.ts, also show the cart total computed with calcTotal(items) from ./pricing." \
  --permission-mode acceptEdits
```

Claude's first edit is denied with the `stale_assumption` diagnostic and agent-a's diff. Usually
it adapts the call (for example `calcTotal(items, { taxRate: 0 })`) and that edit is accepted.
Sometimes it negotiates instead (`.weft/bin/weft negotiate propose overload ...` to agent-a); with
nobody running as agent-a the proposal is never answered, and the stop gate keeps Claude working
while the error is open, so give it enough turns (`--max-turns 20`) to fall back to adapting.

#### 4b. Your own repository

Give the script one checkout per agent, either separate clones or `git worktree add` (two agents
in one directory would share files and adapter state):

```sh
git -C ~/code/myapp worktree add ../myapp-b -b agent-b
node scripts/local-quickstart.mjs ~/code/myapp ~/code/myapp-b      # [--repo NAME] [--agents a,b] [--url URL]
```

It prints what it did and the next steps. Agent tokens go to `<checkout>/.weft/token` (mode 0600;
`.weft/` is added to `.git/info/exclude`), the system token to
`apps/gateway/.wrangler/weft-local/<repo>.system-token`; no token is printed. Then start `claude`
in each checkout. **A Claude Code session runs the hooks of the checkout it was started in**, from
its `.claude/settings.local.json` (Claude Code's docs say its file watcher picks up edits to that
file; restart a session that was already open if the hooks do not fire). A session started in
another checkout never runs them. To coordinate subagents that one session sends into several
worktrees, join each worktree and write one worker per worktree into the orchestrating checkout:

```sh
node packages/adapters/claude-code/dist/weft-claude.mjs install-agent --dir ~/code/myapp --worktree ~/code/myapp-b
```

That writes `.claude/agents/weft-worker-myapp-b.md`, whose own hooks act for `~/code/myapp-b`:
edits, Bash commands, `git commit` (gated) and its stop (gated, then the session ends). Project
subagents' hooks run only once the folder is trusted in Claude Code's trust dialog (a `claude -p`
run is not trusted: pass `--print-json` output to `claude --agents` instead).

While it runs:

```sh
cd <checkout> && .weft/bin/weft status              # this agent's session, base and open errors
tail -f <checkout>/.weft/log/adapter.log            # every check/commit and its verdict
curl -s -H "authorization: Bearer $(cat apps/gateway/.wrangler/weft-local/<repo>.system-token)" \
  http://localhost:8787/v1/repos/<repo>/events | jq -c '.events[] | [.seq, .status, .kind, .agent, .summary]'
```

#### Claiming symbols before you start

An agent (or you, in its checkout) can claim the symbols it is about to change, so other agents
are told before they collide:

```sh
cd <checkout>
.weft/bin/weft claim --keys src/auth/session.ts#SessionStore.get,src/api/client.ts#fetchWithAuth
.weft/bin/weft claim --keys src/auth/session.ts#refreshToken --firm --ttl 300000
```

- Keys are `path#symbol` exactly as they appear in Weft diagnostics: a repo-relative POSIX path
  (no leading `/`, no `.` or `..` segments, no spaces), `#`, then a dotted declaration name
  (`SessionStore.get`) or `*` for the whole file. Anything else is refused before it is sent.
- A plain claim is **soft**, a **lease** (2 minutes by default): it stays while the agent keeps working
  (every edit and the adapter's 30 s heartbeat renew it) and is released within 2 minutes after
  the agent dies, or at once when its session ends.
- Soft also means another agent's overlapping edit only gets a `claim_wait` warning and goes
  through. `--firm` sends `firm: true`, which turns that warning into an error: the
  coordinator rejects the edit and the other agent's adapter denies it (in its default `enforce`
  mode; an `--mode advise` install only shows "this edit would be blocked"). That denial is a
  wait, not an open conflict: the other agent's stop and commits are not held by it, and it can
  work elsewhere, negotiate, or escalate naming the key (`weft negotiate escalate "<reason>" --keys
  <key>`). A firm claim also refuses others' claims on the keys; a soft one never does.
- On a repo created with `enforcement: "block"` a soft claim already rejects other agents'
  overlapping edits. Claims are never refused by the mode: an overlapping claim goes through
  with a `claim_wait` warning that names the holder. And an agent's own claim never blocks its
  other task's edit there (under the default `advise` that overlap still shows the warning).
- Firm protects against agents that are *junior* to the claimer (under the default `wound-wait`
  policy): the same or lower task priority, started after it. A higher-priority (or older) agent
  still overrides it, and the claimer gets `claim_wounded` (protocol §7.1, §7.5).
- A firm claim has a hard limit counted from the claim: `--ttl MS` (firm claims only), at most the
  repo's firm limit (10 minutes by default; the CLI refuses more). Heartbeats do not extend it;
  run `weft claim` again to extend it, which shows up in the log.
- The same command works as `npx @celador/weft claim …` from anywhere in the checkout, and
  agents on the MCP server use `weft_claim` with `{"keys": […], "firm": true}`.
- `weft claim`, `weft negotiate` and `weft inbox` act in the newest session of the agent this
  checkout is set up for. When adapters for different agents share one checkout and the newest
  session is the other agent's, they refuse instead of acting in it (the claim would land on that
  agent's change): pass `--session <id>` (a file name under `.weft/state/`, without `.json`) or
  `--session new` to open a new session of your own change.

Repos created before claim leases existed keep the old 30-minute claim TTL until the operator
switches them over (this is recorded in the repo's journal, so its history replays unchanged):

```sh
curl -sX POST $U/v1/admin/repos/<repo>/policy -H "$AD" \
  -d '{"claims":{"lease_ms":120000,"firm_max_ms":600000}}'
```

#### Why was this reverted before?

When a landed change is reverted (`undo` in the feed, or the revert workflow), the revert's reason
reaches the agent that made the change. Other agents get it too, from Weft's own log:

- **At edit time.** An agent whose edit touches a symbol reverted in the last 30 days sees one
  info line (once per symbol per session; it never blocks):

  ```text
  [weft info] previously_reverted src/auth/session.ts:12:17: previously reverted 3d ago: login loop on expired tokens (by john, #41) (caused by john · event #41).
  ```

- **On demand.** The history of any symbol: reverts (reason, who asked, the first stack frame in
  the reason), refused edits and their cause, finished negotiations and their terms. An agent
  token of the repo can read it; MCP agents call `weft_history` with `{"keys": ["src/auth/session.ts#refreshToken"]}`.

  ```sh
  curl -s -H "authorization: Bearer $(cat <agent-token-file>)" \
    "http://localhost:8787/v1/repos/<repo>/history?keys=src/auth/session.ts%23refreshToken&since=2026-10-01T00:00:00Z" \
    | jq -r '.entries[] | "#\(.seq) \(.kind) \(.reason // .outcome // (.causes[0].code)) [\(.keys | join(", "))]"'
  # #41 revert login loop on expired tokens [src/auth/session.ts#refreshToken]
  ```

  `keys` takes `path#symbol`, `path#*` or a bare path (whole file), comma-separated, with `#`
  written `%23`; `since` defaults to 90 days, `limit` to 20 (protocol §9.7).

#### 4c. Landing

`stale_overwrite` protects *landed* (merged) code. The local gateway has no merge queue, so after
you merge an agent's branch, tell Weft:

```sh
node scripts/local-quickstart.mjs land --repo <repo> --change <Change-Id> --sha <merged sha>
```

The Change-Id is `change` in that agent's `<checkout>/.weft/claude.json` (it is also the
`Change-Id:` trailer the adapter adds to the agent's commits). The coordinator learns a change
when its agent's first session starts, so landing a change whose agent never ran fails with
`422 invalid_reference: unknown change`. See
[integrate.md](integrate.md#land-events) for what a land does.

#### 4d. The same steps by hand

What the script does, if you want to script it differently. `U` is the gateway URL; each token
response contains the secret once, in its `token` field.

```sh
U=http://localhost:8787; AD="authorization: Bearer $(cut -d= -f2 apps/gateway/.dev.vars.test)"
curl -sX POST $U/v1/admin/repos  -H "$AD" -d '{"repo":"my-repo"}'
curl -sX POST $U/v1/admin/tokens -H "$AD" \
  -d '{"principal":"agent-a","scopes":["agent","observe"],"repos":["my-repo"],"agent":"agent-a"}'
curl -sX POST $U/v1/admin/tokens -H "$AD" \
  -d '{"principal":"lander","scopes":["system","observe"],"repos":["my-repo"]}'

pnpm --filter @weft/adapter-claude-code build      # once: packages/adapters/claude-code/dist/weft-claude.mjs
cd /path/to/agent-a-checkout
WEFT_TOKEN=<agent-a token> node /abs/path/to/weft/packages/adapters/claude-code/dist/weft-claude.mjs install \
  --url $U --repo my-repo --agent agent-a --task T-1 --title "What agent-a is doing"

# land, with the system token; base_seq = head_seq of GET $U/v1/repos/my-repo/events?limit=1
curl -sX POST $U/v1/repos/my-repo/system/events -H "authorization: Bearer <system token>" \
  -d '{"kind":"land","base_seq":<head_seq>,"change":"<Change-Id>","payload":{"sha":"<40-hex sha>","op_id":"land-1"}}'
```

The bundle path must be absolute (the agent's checkout does not contain it). The agent token
needs `observe` so the adapter can quote the other agent's diff; the system token needs `observe`
to read `head_seq`. Use one token, `--agent` and `--task` per checkout. Agents in different
repositories need different `--repo` values: coordination is per repository.

### Known limitations

Found while walking this guide on a clean Mac without a Cloudflare account.

- **No automatic landing locally.** `dev:local` has no Artifacts, Queues, Workflows or sandboxes:
  no candidate forks, test runs, evidence or merge queue. You post `land` events yourself (4c);
  the hosted stack's landing workflow does it there.
- **Symbol-level checks cover TypeScript/JavaScript only.** Other files are coordinated per file
  (`path#*`): two edits to the same file conflict wherever they are in it.
- **Only edit tools are checked before they run.** Claude Code `Edit`, `Write` and `MultiEdit` are
  checked and can be denied. Files changed through `Bash` (`sed -i`, redirects, generators) are
  not checked; `git commit` through Bash is gated.
- **An accepted adaptation may not compile yet.** After a `stale_assumption`, the agent codes
  against the other agent's new signature, which its checkout does not have until that change is
  merged. Weft accepts the edit (it matches the log); the type checker will not until you merge.
- **Negotiation needs a live counterpart.** A proposal to an agent that is not running is never
  answered; the asking agent's open error keeps its stop gate shut until it adapts (or until the
  runaway guard lets it stop after five refusals).
- **Fail open.** If the gateway is down or slow (5 s timeout), edits run uncoordinated and the
  agent is told so; nothing is blocked.
- **Hooks come from the session's own checkout.** A session runs the hooks of the checkout it was
  started in; an install into another checkout (a worktree joined later) never reaches it, and its
  subagents work with its hooks. Use per-worktree `weft-worker` subagents (`install-agent
  --worktree`) or a session per worktree. Restart a session that was open before the install if its
  hooks do not fire.
- **Local state lives in `apps/gateway/.wrangler/`** (event logs, registry, system-token files).
  Deleting it resets everything; agent installs then hold tokens the gateway no longer knows, so
  re-run the quickstart.
- **From a clone, installs reference the adapter bundle in that clone**, so keep the clone where
  it is (or re-run `install` after moving it). `npx @celador/weft` copies the adapters to
  `~/.config/weft/runtime/<version>/` instead.

### 5. Optional: deploy a preview in your Cloudflare account

The quick way is `npx @celador/weft deploy` (see [hosted.md](hosted.md#your-own-cloudflare-account)):
it deploys the coordinator and registry as one Worker in the account you log in to. The steps
below deploy this repository's full gateway configuration instead. This step creates/updates a Worker in the account selected by your Wrangler login. Review the
commands and account before proceeding. All Weft Cloudflare resource names use the `weft-`
prefix. Do not set `CLOUDFLARE_API_TOKEN`; the project uses Wrangler OAuth.

1. Authenticate with Wrangler (`pnpm exec wrangler login`) and confirm the intended account
   (`pnpm exec wrangler whoami`).
2. Point the preview's custom domain (`[env.preview]` `routes` in `apps/gateway/wrangler.toml`)
   at a hostname in a zone on your account; the committed value is the project's own domain.
3. From the repository root, deploy the gateway preview:

   ```sh
   unset CLOUDFLARE_API_TOKEN
   pnpm --filter @weft/gateway deploy:preview
   ```

4. Check its public health endpoint: `curl -i https://<your-gateway-preview-host>/v1/health`

The preview deployment is only the gateway app; it is not the full hosted multi-agent demo, which
also needs configured Artifacts, D1, Queue, workflow, sandbox, and evidence resources. Consult
[the runbook](runbook.md) before provisioning those services. Never paste admin tokens or secrets
into issue reports or logs.

### Next steps

- [Integrate Weft into your own agent setup](integrate.md): capability levels, adapters, advise
  vs enforce, landing.
- [WCP v0.1](protocol/wcp-v0.md): message formats, roles, validation, conformance.
- [Architecture and Cloudflare mapping](design.md).
- [AAIF proposal](proposal-aaif.md): the case for standardizing agent hooks.
