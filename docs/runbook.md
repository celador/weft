# Weft runbook

## Prerequisites

- Node.js 22 or newer (Node 24 is used in CI)
- pnpm 9
- Cloudflare Wrangler authentication for preview deployment

## Install

```sh
pnpm install --frozen-lockfile
```

## Gate

The repository gate is:

```sh
pnpm -r typecheck && pnpm -r test
```

The root aliases are also available:

```sh
pnpm typecheck
pnpm test
```

## Run an app locally

Each app is a Worker placeholder with its own Wrangler configuration. Start one with:

```sh
pnpm --filter @weft/gateway dev
# or: pnpm --filter @weft/workflows dev
# or: pnpm --filter @weft/sandbox dev
# or: pnpm --filter @weft/web dev
```

The command runs `wrangler dev` using that app's `wrangler.toml`. Local Durable Object state, when introduced, remains local to the selected Wrangler environment.

## Deploy a preview

Authenticate using Wrangler OAuth, ensure `CLOUDFLARE_API_TOKEN` is unset, then deploy the selected app without production intent:

```sh
unset CLOUDFLARE_API_TOKEN
pnpm --filter @weft/gateway deploy:preview
```

All Worker names and future Cloudflare resources must begin with `weft-`. Do not use the preview command to deploy production without an approved environment configuration.

## Production signal and auto-revert (B13)

`@weft/production-signal` is a Tail Worker and Queue consumer. It writes exception-only tail
events to Analytics Engine (`weft_prod` / `weft_prod_preview`), persists the short detector
window in the shared Weft D1 database, and starts the normal `RevertOperation` workflow only
when the configured threshold is reached after an unreverted `landings` operation. The workflow
remains the sole component that changes trunk state, reopens the task, and attaches the stack
trace evidence.

Before a first preview deploy, create the Queue and apply the gateway migration to the same D1
database. Then deploy the consumer:

```sh
wrangler queues create weft-prod-events-preview
pnpm --filter @weft/gateway exec wrangler d1 migrations apply weft-preview --remote
pnpm --filter @weft/production-signal deploy:preview
```

Demo target (live since 2026-10-04): Worker `weft-demo`
(https://weft-demo.elier.ai) is connected to **Workers Builds** from the
Artifacts trunk `weft-preview/weft-demo` (branch `main`, deploy `npx wrangler deploy`, Preview
builds on). Every trunk push deploys it in ~5–40 s. The connection was made in the dashboard
(*Workers & Pages → Create application → Continue with Artifacts*): the Workers Builds API needs
"Workers CI" permissions that the wrangler OAuth token does not carry (`403 code 10000`). If the
Worker is ever deleted, repeat that once; nothing else is manual.

The Tail Consumer is declared by the target, so it lives in the trunk's `wrangler.jsonc`:

```jsonc
"tail_consumers": [{ "service": "weft-production-signal-preview" }]
```

`node apps/production-signal/scripts/live.mjs seed` (re)writes `src/worker.ts` (quote API) and
`wrangler.jsonc` on trunk; other cards' seeds (B8 catalog, B10 storefront) leave both files alone.

Proof (planted bug → auto-revert, ~2.5 min, no human step after the land):

```sh
node apps/production-signal/scripts/live.mjs prove   # -> demo/evidence/b13-auto-revert-live/run.json
```

It lands a change whose `/quote` handler throws, waits for Workers Builds to deploy it, sends 8
requests, and checks `prod-revert-<land op>` (D1 `production_reverts` latch), the revert commit and
redeploy, the reopened task and the `production_tail_error` evidence. The bug never outlives the
run: the revert redeploys the healthy trunk.

Detector knobs (`wrangler.toml` vars): `WEFT_SPIKE_THRESHOLD` (5 exceptions) and
`WEFT_SPIKE_WINDOW_SECONDS` (600; covers Workers Builds latency after the land). Only exceptions
count (5xx responses without an exception are ignored). Inspect:

```sh
wrangler d1 execute weft-preview --remote --env preview --command "SELECT * FROM production_reverts"
# Analytics Engine (SQL API): SELECT blob1 AS script, count() FROM weft_prod_preview WHERE index1 = 'weft-demo' GROUP BY blob1
```

Production (`weft-production-signal`, queue `weft-prod-events`, dataset `weft_prod`, D1 `weft`) is
configured but not deployed; a production target would name `weft-production-signal` instead.

## Gateway + sequencer (B2)

Preview: `https://weft-gateway-preview.elier.ai` (`/v1/health` is public).

- `packages/sequencer`: `SqlCoordinator` (WCP v0.1 over SQLite, a port of the protocol's
  reference coordinator), `JournaledCoordinator` (input journal + `replay()`), and the
  `RepoCoordinator` Durable Object (one per repo, `idFromName(repo)`).
- `apps/gateway`: the HTTP/WS binding (spec §2, §8, §9) and the `Registry` Durable Object
  (repos + SHA-256-hashed tokens).

Operator secret: `WEFT_ADMIN_TOKEN` (`wrangler secret put WEFT_ADMIN_TOKEN --env preview`).
The preview's value lives in `~/.config/weft/preview-admin-token` (mode 600) on John's
MacBook; never print it.

```sh
ADMIN=$(cat ~/.config/weft/preview-admin-token); U=https://weft-gateway-preview.elier.ai
# create a repo (policy wound-wait|wait-die; enforcement advise|block, default advise; conflicts hold|continue, default hold; optional claim_ttl_ms, session_ttl_ms)
curl -sX POST $U/v1/admin/repos -H "authorization: Bearer $ADMIN" -d '{"repo":"weft"}'
# agent token: exactly one repo, bound agent id (optionally change)
curl -sX POST $U/v1/admin/tokens -H "authorization: Bearer $ADMIN" \
  -d '{"principal":"claude-a","scopes":["agent"],"repos":["weft"],"agent":"claude-a"}'
# observer token for a phone (read-only), human token (approve/undo/pause/message), system token (landing queue)
curl -sX POST $U/v1/admin/tokens -H "authorization: Bearer $ADMIN" -d '{"principal":"johns-iphone","scopes":["observe"],"repos":"*"}'
curl -sX POST $U/v1/admin/tokens -H "authorization: Bearer $ADMIN" -d '{"principal":"john","scopes":["human"],"repos":"*"}'
curl -sX POST $U/v1/admin/tokens -H "authorization: Bearer $ADMIN" -d '{"principal":"landing-queue","scopes":["system"],"repos":"*"}'
# list (no secrets) / revoke
curl -s $U/v1/admin/tokens -H "authorization: Bearer $ADMIN"; curl -sX DELETE $U/v1/admin/tokens/<id> -H "authorization: Bearer $ADMIN"
```

Live smoke test (creates a throwaway `smoke-*` repo, plays the demo collision, checks the
observer API, feed and resumable stream): `node apps/gateway/scripts/smoke.mjs`.

Endpoints beyond the spec: `GET|POST /v1/repos/{repo}/system/queue` (submit queue: enqueue
`{change}`, set `{id,status}`), `GET /v1/repos/{repo}/system/ops` (operation log), agent WS
`submit` frames may carry `idempotency_key`.

## PM landings → Weft `land` (B16 follow-up, stopgap until B8)

The PM lands kanban branches with `git merge`, outside Weft. Each merge must be followed by a
system `land` record, or the merged card's soft claims linger for their 30-minute TTL and later
cards get `claim_wait` against code that is already on main. After every merge into main:

```sh
python3 packages/adapters/hermes/scripts/weft_land.py                # the merge commit at main
python3 packages/adapters/hermes/scripts/weft_land.py --recent 20    # catch-up (idempotent)
python3 packages/adapters/hermes/scripts/weft_land.py --branch wt/x --sha <sha>   # fast-forward merge
# add --dry-run to see the mapping and decisions without writing
```

- Branch → change: task ids come from the weft board's kanban DB (`branch_name`, or
  `workspace_path` = `.worktrees/<key>` for `wt/<key>`), a `t_<hex8>` in the branch name, and
  the `[t_…]` tags / `Kanban-Task:` trailers of the commits the merge brought in
  (`merge^1..merge^2`). The changes are looked up with `GET /events?task=<id>`; the Hermes
  adapter names them `hermes-<profile>/<task id>`.
- A change is landed when it has an accepted `edit`/`claim` after its last accepted `land`
  (a reopened card is landed again; a rerun is a no-op). Draft:
  `POST /v1/repos/weft/system/events {kind:"land", base_seq:<head>, change, payload:{sha:<merge sha>, op_id}}`,
  `op_id` = uuid5(repo, change, sha). Per spec §6.3 the land removes the change's claims, clears
  its open errors and pushes `trunk_advanced` (requires_rebase) to the changes that touch its keys.
- A rejected land (R1 trunk CAS, `stale_overwrite`) is logged and retried up to 3 times against a
  fresh head: git already holds the merge, so the rebase is re-reading Weft's trunk view.
  Exit status 1 if any land still failed.
- Why this retry is not adoption (issue #15): under `conflicts: continue` the coordinator tells an
  agent not to rebase onto, redo its work on top of, or absorb a neighbor's change to clear a
  cross-agent error. The PM landing tool does none of that. It runs only after `git merge` has
  put the card on main, so the merge already contains every earlier landing (that work is on
  trunk, not in flight), and the retry changes only the land record's `base_seq` to the head
  Weft now has. No code is edited to fit anyone's change, landed or unlanded; a merge conflict is
  the PM's to resolve in the merge itself, before this tool runs. Without the land record Weft's
  trunk view would disagree with git (the card's claims and open errors would outlive the merge).
  The plugin's auto-land (`land.py`, next section) retries the same way, for the same reason: it
  only records work that is already on trunk.
- Token: system token `weft-pm-land` (scopes `system`+`observe`, repos `[weft]`), minted on first
  use from `~/.config/weft/preview-admin-token` and stored under `land` in
  `~/.config/weft/hermes-adapter.json` (mode 600). `install.py --uninstall` revokes it with the
  last profile. Never printed.
- Log: one JSON line per decision in `~/.cache/weft-hermes/land.log`.
- Live check (throwaway repo; real adapter, git merge, gateway):
  `python3 packages/adapters/hermes/scripts/verify_land_live.py` — claim_wait before the land,
  `land` accepted, `trunk_advanced` to the other card, and after it rebases its edit of the same
  symbol carries no `claim_wait`/`stale_overwrite`; rerun is a no-op.
- After a land, another card whose base predates it and that edits a landed symbol gets
  `stale_overwrite` until its worktree has a new commit that includes main. That is a
  cross-agent error: the card does what the error's suggestion says (under the default
  `conflicts: hold`, rebase onto trunk and redo the edit; under `continue`, stop working on
  that code and report it to the owner). Nothing in this setup tells a card to `git merge main`
  just to clear it.

## Auto-land: every repo, no PM step (adapter 0.3, t_c736b10e)

The Hermes plugin lands a card's change by itself when the card's work reaches its repo's trunk,
in every repo in `~/.config/weft/hermes-adapter.json`, enforce and advise alike. Rationale and the
rejected alternatives: docs/design.md "Auto-land".

- What the plugin records: around every `terminal` / `execute_code` call it compares the HEAD of
  each worktree the session works in (also when the command `cd`s there from a scratch dir) and
  the trunk tips. Since adapter 0.4.2 a session works in its kanban workspace, its edit-tool
  targets, and a worktree where one of its calls changed files or committed; a worktree it only
  named (a sibling's diff, `ls` of the main checkout) is not watched, and another live card's
  kanban workspace is never checkpointed. A moved HEAD → `checkpoint {sha, x_work}` (`x_work: true` = the session's own new
  commit: made during the call, not on trunk before it, not a pull, and, since adapter 0.4.1, the
  commits it brings touch a file the session's change edited; a merge another card made in a
  checkout this session also watches is `x_work: false`). A moved trunk, `kanban_complete` /
  `kanban_request_review`, a trunk that moved since the
  last check, or a pending retry → spawns `<plugin dir>/land.py --auto --repo R --git-dir D
  [--hint change=sha]` detached (never blocks a tool, a commit or a card).
- What `land.py` lands: each change with edits after its last land whose newest work commit made
  after its last edit is on trunk (ancestor, or patch-equivalent after a rebase), at the landing
  commit (merge commit, or the commit itself after a fast-forward). `op_id = uuid5(repo/change/sha)`;
  a change whose op_id is already logged, or that is already landed, is skipped. One run per repo
  at a time (`~/.cache/weft-hermes/land-state/<repo>.lock`, also taken by `weft_land.py`).
- Trunk: `trunks.<repo>` in the config (`install.py --sync --trunk hermes-ios=rebrand/otto`), else
  `origin/HEAD`, else `main`, else `master`; tips `refs/heads/<t>` + `refs/remotes/origin/<t>`.
- Never landed: a change with no commit after its last edit (session ended without committing or
  merging, e.g. smoke changes) or whose newest commit is not on trunk.
- Not the change's work (t_4819223d): a candidate commit is passed over (the next older one is
  tried) when it was already on trunk when its checkpoint was recorded (ancestor of, or equal to,
  the newest land logged before it), or when what it brings to trunk touches none of the files the
  change edited. Before this, sessions that watched the shared main checkout checkpointed other
  cards' merges as their own and were landed at them (hermes-ios #4088/#4090 at 6a0debe, 29 such
  lands in hermes-ios, otto-cloud, celador and storygrove-app over 14 days; the replay is in the
  card). The log has no un-land: a change landed this way reopens with its next edit and lands for
  real at its next merge. Log line: `result=skip reason=no commit of its own after its last edit: …`.
- Backlog: `--auto` only looks at changes with work after its first run in the repo minus 6 h
  (`floor_ts` in the state file; `auto_land_since` in the config overrides) plus the calling
  session's own commits. Older unlanded changes: review, then backfill:
  ```sh
  python3 packages/adapters/hermes/scripts/weft_land.py --all-repos --since 2026-10-01 --dry-run
  python3 packages/adapters/hermes/scripts/weft_land.py --all-repos --only repo-a,repo-b --since 2026-10-01
  python3 packages/adapters/hermes/scripts/weft_land.py --sweep --repo R --git-dir ~/github/R   # one repo
  ```
  Dry runs read with the repo's land token, else `~/.config/weft/observer-all-token`; live runs
  mint a missing land token from the admin token.
- Token: `land_tokens.<repo>` (principal `weft-pm-land`, scopes `system`+`observe`, one repo),
  issued for every project repo by `install.py --sync` and revoked by `--uninstall` or when the
  project disappears. Only `land.py` (its own process) and `weft_land.py` read it; the plugin
  process holds its agent token only; the admin token is read by `install.py` and `weft_land.py`
  (live mode) only. Payload sent: `{kind: land, base_seq, change, payload: {sha, op_id, trunk_ref}}`.
- Failures: gateway down / HTTP error → logged and `~/.cache/weft-hermes/land-pending/<repo>.json`
  (keeps the session's commit shas); retried at the next trigger in any process (at most once a
  minute per session, and when a router first opens the repo).
- Logs: one line per decision in `~/.cache/weft-hermes/<profile>.log` (`auto-land repo=… change=…
  result=landed|skip|deferred …`) and JSON in `~/.cache/weft-hermes/land.log`.
- Off switch: `"auto_land": false` in the config.

## Gateway polling cost (t_07ba7d4b)

`GET /v1/repos` and `GET /v1/feed` must never wake a repo's Durable Object just to look. Before 2026-11-02 they called every repo's object on every poll (118 repos x a poll every 10 s from the VS Code extension = ~0.8M DO calls a day, and the objects never slept).
- Each RepoCoordinator pushes its summary (head_seq, active counts, open conflicts, last event time, policy: counts only, no content) to the Registry's `repo_summaries` table after every change (`publishSummary` in `packages/sequencer/src/do.ts`). `/v1/repos` reads that table in one call. A repo with no row yet is asked once and its row stored.
- `/v1/feed` skips repos whose head_seq is not past the cursor; a `tail=1` request walks repos newest-first and stops when no unasked repo can have a newer event. Both endpoints send an `ETag`; `If-None-Match` gets a 304 with no repo call. The client (`ObserverClient.repos()`) revalidates.
- Test: `apps/gateway/test/fanout.test.ts` records every call made to a repo stub and requires none on an unchanged poll.
- VS Code: no connection and no timer unless a repo is mapped (`.weft/`, the Hermes `projects.repos` map, `weft.repo`/`weft.url`, `WEFT_REPO`) or the user runs "Weft: Reconnect". The repo list is re-read every 60 s (backing off to 5 min) only while the Weft view is visible and the window focused (`apps/vscode/src/refresh.ts`).
- Erase a dead operator repo (irreversible, not for hosted-space repos): `DELETE /v1/admin/repos/<repo>?confirm=<repo>` with the admin token.
- To check the effect: Cloudflare GraphQL `durableObjectsInvocationsAdaptiveGroups` for the RepoCoordinator namespace (see cloudflare-static-sites `references/usage-and-billing.md`).

## Hermes adapter: which process reports (operator pitfalls)

- `hermes chat` turns (interactive, `-q`, `-Q`) do not run in the CLI process: the CLI is a
  transport and the turn, its tools and the plugin hooks run inside the long-lived Hermes gateway
  (`hermes_cli/gateway_agent.py`: "the CLI process never builds an agent, never runs a tool").
  So the Weft log line for a one-shot comes from the gateway's router, and a project the gateway
  had already found "unknown" logs nothing more. Kanban workers (`agent.managed_worker`) are fresh
  processes and read the config at start.
- New project → `install.py --sync`. Plugin 0.2.1+: the gateway re-reads
  `~/.config/weft/hermes-adapter.json` for an unknown project at most once a minute, so it starts
  reporting within ~60 s (log: `config reloaded: project '<repo>' now has a Weft repo/token`).
  A project outside the project dirs (explicit `roots` entry, or a `projects.repos` path elsewhere)
  added after the gateway started is picked up the same way: an edit in no known project re-reads
  the config, roots included (log: `config reloaded: <path> now resolves to project '<repo>'`).
  Before this fix explicit roots loaded only at process start and such edits were dropped silently.
  Up to 0.2.0 the gateway cached "project has no Weft repo/token" for its whole life and
  kept skipping the project until `hermes gateway restart`.
- New plugin code → `install.py` (not `--sync`). `hermes plugins enable` on an already-enabled
  plugin is a no-op, so when the code changed install runs `plugins disable weft` + `enable`:
  each makes the running gateway force-reload plugins (`reload-plugins` on the control socket)
  and the old router says `bye` on unload (0.2.1+). Without that the gateway keeps the code it
  imported at start (`hermes gateway restart` also works, but drops live sessions).
- Check what a turn did: `tail ~/.cache/weft-hermes/<profile>.log` and
  `GET /v1/repos/<repo>/events` (agent `hermes-<profile>`).

## Artifacts integration (B6)

Resources (all `weft-`): Artifacts namespaces `weft` (prod) / `weft-preview`; Queues `weft-artifacts-events` /
`weft-artifacts-events-preview` (consumer: the gateway's `queue()`); D1 `weft` / `weft-preview`
(`apps/gateway/migrations`). Deploys need wrangler 4.147 (root devDependency) for the `[[artifacts]]` binding.

```sh
cd apps/gateway; unset CLOUDFLARE_API_TOKEN
pnpm exec wrangler d1 migrations apply weft-preview --env preview --remote
pnpm exec wrangler deploy --env preview
# Per-fork event subscriptions from the gateway need a CF API token (Account > Queues: Edit):
pnpm exec wrangler secret put WEFT_CF_API_TOKEN --env preview
```

```sh
ADMIN=$(cat ~/.config/weft/preview-admin-token); U=https://weft-gateway-preview.elier.ai
# bind a Weft repo to an Artifacts trunk (create:true creates it in the env's namespace)
curl -sX POST $U/v1/admin/artifacts/repos -H "authorization: Bearer ***" -d '{"repo":"weft-demo","create":true}'
# candidates (system token): fork + write token (returned ONCE) + Change-Id + trailers
curl -sX POST $U/v1/repos/weft-demo/tasks/t_123/candidates -H "authorization: Bearer ***" -d '{"count":3,"agents":["claude-a","codex-b","cursor-c"]}'
# observe: GET  /v1/repos/{repo}/tasks/{task}/candidates, GET /v1/repos/{repo}/changes/{change} (revisions, evidence)
# system:  POST /v1/repos/{repo}/changes/{change}/token {scope?,ttl?}; DELETE /v1/repos/{repo}/changes/{change};
#          POST /v1/repos/{repo}/system/trunk-token {ttl?}   (landing: landByPush from @weft/artifacts/git)
# subscriptions left pending (no WEFT_CF_API_TOKEN): GET|POST /v1/admin/artifacts/subscriptions {change, subscription_id}
```

Agent push: `git -c http.extraHeader="Authorization: Bearer $TOKEN" push $REMOTE HEAD:main` with trailers
`Change-Id`, `Task-Id`, `Agent-Id` (from the candidate response). Each push becomes a `checkpoint` in the repo log
(~5 s) and a `revisions` row with `status=queued` (B8 picks it up).

Live proof (creates and deletes a throwaway trunk/fork/subscription): `pnpm --filter @weft/artifacts test:live`.

Production (`weft-gateway`, `weft-workflows`, `weft-sandbox`, D1 `weft`, queue `weft-artifacts-events` id
`570c4108375b472d929ce459b8eea6b7`) serves Irios Cloud projects in the Artifacts namespace `irios` (second binding
`IRIOS_ARTIFACTS`): API, names, secrets and the queue fallback in [irios-runs.md](irios-runs.md). Operator files
(mode 600, never printed): `~/.config/weft/prod-admin-token`, `prod-irios-cloud-token`, `prod-workflows-system-token`,
`prod-workflows-token`, `prod-sandbox-token`. Deploy each with `pnpm exec wrangler deploy --env=""` (sandbox:
`node scripts/stage.mjs` first, Docker running).

## Web UI (apps/web)

Preview: `https://weft-web-preview.elier.ai` (operator key in
`~/.config/weft/web-preview-key`; gateway token in `~/.config/weft/web-preview-token.json`,
both mode 600). Deploy: `cd apps/web && pnpm exec wrangler deploy --env preview`. Access
setup, secrets, local dev and the `scripts/demo-feed.mjs` traffic generator: `docs/web-ui.md`.

## Sandbox runner (B7)

Preview: `https://weft-sandbox-preview.elier.ai` (`/v1/health` public).
Code + API: `apps/sandbox/README.md`. Numbers: `docs/research/sandbox.md`.

- Resources: Worker `weft-sandbox-preview` (DO `WeftSandbox` + container application
  `weft-sandbox-preview-weftsandbox`, image built from `apps/sandbox/Dockerfile`), R2
  `weft-sandbox-logs-preview` (`runs/<run>/<stream>/<seq>`, `runs/<run>/status.json`). Prod
  (`weft-sandbox`, R2 `weft-sandbox-logs`) is configured but NOT deployed/created.
- Deploy needs Docker running (wrangler builds + pushes the linux/amd64 image):
  `cd apps/sandbox && unset CLOUDFLARE_API_TOKEN && pnpm deploy:preview`. An unchanged image is
  not re-pushed (deploy ≈ 6 s); a changed image ≈ 2 min.
- **AI Gateway:** wrangler.toml says `AI_GATEWAY_ID = "weft"`, but gateway `weft` does not exist yet
  (needs the dashboard or an API token with AI Gateway Edit; wrangler OAuth cannot). The preview
  is therefore deployed with `--var AI_GATEWAY_ID:default` (auto-created). After John creates
  `weft`: `pnpm exec wrangler deploy --env preview` (no override).
- Secrets (`pnpm exec wrangler secret put <NAME> --env preview`): `WEFT_RUNNER_TOKEN` (set; value in
  `~/.config/weft/preview-sandbox-token`, mode 600), optional `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`
  (added by Outbound to `/anthropic` / `/openai` gateway calls), `AI_GATEWAY_TOKEN` (authenticated
  gateway + BYOK keys), `WEFT_RUNNER_REPORT_TOKEN`. None of them ever enters a container.

```sh
T=$(cat ~/.config/weft/preview-sandbox-token); S=https://weft-sandbox-preview.elier.ai
curl -sX POST $S/v1/runs -H "authorization: Bearer $T" -d @run.json     # RunRequest (fork.token from B6 candidates)
curl -s $S/v1/runs/<run> -H "authorization: Bearer $T"                   # state, timings.cold_start_ms, result
curl -s $S/v1/runs/<run>/logs/agent.stdout.log -H "authorization: Bearer $T"
curl -sX POST $S/v1/runs/<run>/destroy -H "authorization: Bearer $T"     # free the instance
cd apps/sandbox && node scripts/live.mjs e2e      # live proof (creates + deletes a throwaway trunk/fork)
```

## Workflows (B8)

Preview: `https://weft-workflows-preview.elier.ai` (`/v1/health` public).
Code + API: `apps/workflows/README.md`. Live evidence: `demo/evidence/b8-workflows-live/run.json`.

- Resources: Worker `weft-workflows-preview` with Workflows `weft-process-revision-preview`,
  `weft-land-change-preview`, `weft-revert-operation-preview`, `weft-best-of-n-preview`; bindings to
  D1 `weft-preview`, Artifacts `weft-preview`, `weft-sandbox-preview#SandboxRunner`,
  `weft-gateway-preview`. The gateway preview binds the same four Workflows (`script_name`).
  Prod (`weft-workflows`, `weft-*` workflow names) is configured but NOT deployed.
- D1 migration `apps/gateway/migrations/0002_workflows.sql` (applied to `weft-preview`).
- Secrets: `WEFT_SYSTEM_TOKEN` (gateway token `weft-workflows`, scopes system+observe, all repos;
  `~/.config/weft/preview-workflows-system-token`) and `WEFT_WORKFLOWS_TOKEN` (operator API;
  `~/.config/weft/preview-workflows-token`), both mode 600.
- Deploy order when bindings change: sandbox (image has `/opt/weft/weft-job.mjs`) → workflows → gateway.

```sh
cd apps/gateway && unset CLOUDFLARE_API_TOKEN && pnpm exec wrangler d1 migrations apply weft-preview --env preview --remote
cd ../sandbox && node scripts/stage.mjs && pnpm exec wrangler deploy --env preview --var AI_GATEWAY_ID:default
cd ../workflows && pnpm exec wrangler deploy --env preview
cd ../gateway && pnpm exec wrangler deploy --env preview
node apps/workflows/scripts/live.mjs        # ~3 min: all four workflows on weft-demo

ADMIN=$(cat ~/.config/weft/preview-admin-token); U=https://weft-gateway-preview.elier.ai
# per-repo workflow config (tests, resolver, layers, allow_hosts)
curl -sX POST $U/v1/admin/artifacts/repos -H "authorization: Bearer $ADMIN" \
  -d '{"repo":"weft-demo","trunk":"weft-demo","config":{"tests":{"command":["node","--test"]},"resolver":{"kind":"llm"}}}'
# land / select / revert (system or human token)
curl -sX POST $U/v1/repos/weft-demo/changes/$CHANGE/land -H "authorization: Bearer $TOKEN"
curl -sX POST $U/v1/repos/weft-demo/tasks/$TASK/select -H "authorization: Bearer $TOKEN" -d '{"n":3,"risk":"high"}'
curl -sX POST $U/v1/repos/weft-demo/system/revert -H "authorization: Bearer $SYS" -d '{"op_id":"op-…","reason":"5xx spike","evidence":{"text":"…stack…"}}'
# workflow status / step history
W=https://weft-workflows-preview.elier.ai; WT=$(cat ~/.config/weft/preview-workflows-token)
curl -s $W/v1/workflows/land/<instance> -H "authorization: Bearer $WT"
cd apps/workflows && pnpm exec wrangler workflows instances describe weft-land-change-preview <instance>
```

- A step that keeps failing (e.g. the gateway rejects a draft) retries with backoff, then the
  instance errors; `instances describe` shows the error per attempt. Git side effects are idempotent
  (CAS push; revert finds its `Weft-Reverts-Op:` trailer; op ids are deterministic), so re-creating
  the workflow for the same change/op is safe.

## Evidence: previews, screenshots, review (B10)

Previews: `https://weft-previews-preview.elier.ai` (`/v1/health` public;
everything else needs a signed URL minted by weft-workflows). Code: `apps/previews`,
`apps/workflows/src/{core/evidence.ts,evidence-cf.ts}`. Live evidence: `demo/evidence/b10-evidence-live/`.

- Resources: Worker `weft-previews-preview` (Artifacts `weft-preview`, R2 `weft-evidence-preview`);
  R2 buckets `weft-evidence-preview` and `weft-evidence` (prod, created, unused until prod deploy);
  weft-workflows-preview gained `BROWSER` (Browser Rendering), `AI` (Workers AI) and `EVIDENCE` (R2)
  bindings and vars `WEFT_PREVIEWS_URL`, `AI_GATEWAY_ID=default`. Prod config is written, NOT deployed.
- Secret `WEFT_PREVIEW_KEY` (same value on weft-previews and weft-workflows):
  `~/.config/weft/preview-evidence-key` (mode 600).
- D1 migration `0003_evidence.sql` (`tasks.acceptance`) applied to `weft-preview`.
- A repo opts into previews with `.weft/preview.json` in its tree: `{"root":"public","routes":["/","/pricing.html"]}`.
- Acceptance criteria: `POST /v1/repos/{repo}/tasks/{task}/candidates {"acceptance":["…","…"], …}`.
- Optional model overrides (vars on weft-workflows): `WEFT_REVIEW_MODEL`, `WEFT_RISK_MODEL`.

```sh
cd apps/gateway && unset CLOUDFLARE_API_TOKEN && pnpm exec wrangler d1 migrations apply weft-preview --env preview --remote
cd ../previews && pnpm exec wrangler deploy --env preview
pnpm exec wrangler secret put WEFT_PREVIEW_KEY --env preview < ~/.config/weft/preview-evidence-key
cd ../workflows && pnpm exec wrangler deploy --env preview
pnpm exec wrangler secret put WEFT_PREVIEW_KEY --env preview < ~/.config/weft/preview-evidence-key
cd ../sandbox && node scripts/stage.mjs && pnpm exec wrangler deploy --env preview --var AI_GATEWAY_ID:default   # weft-job emits patch/files
cd ../gateway && pnpm exec wrangler deploy --env preview                                                      # acceptance on candidates
node apps/workflows/scripts/live-b10.mjs    # ~90 s: 2 candidates -> evidence -> BestOfN -> land
```

- Evidence rows per revision (D1 `evidence`, `GET /v1/repos/{repo}/changes/{change}`): `preview`,
  `screenshot` (one per route; `uri` = signed PNG, `data.trunk_uri`, `data.diff_uri`, `data.diff_ratio`),
  `visual_diff`, `risk`, `review`. The `checkpoint` with `payload.ref = "refs/weft/evidence"` carries
  `payload.x_evidence`; so does the `land` record.
- Rotating `WEFT_PREVIEW_KEY` invalidates every preview/screenshot link already stored.
