# Weft — design v0

Working name. "Weft" is the thread woven across the warp; here, the coordination layer
woven across many agents working one codebase. Protocol: **Weft Coordination Protocol (WCP)**.

Target: Cloudflare "build the next Git platform" competition (Artifacts + Workers).
Deadline 2026-10-14. Source: https://blog.cloudflare.com/next-git-platform-on-cloudflare/

## 1. Thesis

GitHub coordinates humans at merge time. Agents need coordination at **edit time**.

Every agent changes code through tool calls (Edit/Write/apply_patch/shell). Those calls are
the real unit of change. Weft streams every tool-call edit into one strictly-ordered log per
repo, validates each edit against everything that landed in the log since the agent's base
(optimistic concurrency, read/write sets at symbol granularity), and pushes the result back
into the agent's run as **diagnostics** — the multi-agent equivalent of an editor's red
squiggles. Conflicts get resolved while the code is being written, before any commit exists.

Above that sits a thin platform: tasks (intent) → candidate changes (stable Change-Ids) →
evidence (tests, previews, screenshots, transcripts) → selection → serialized landing on
trunk → automatic revert from the operation log. Artifacts holds every repo and fork.

The competition minimum ("multiple agents working on changes concurrently") is the core of
this design, not an add-on.

## 2. Principles

1. Trunk-based. One trunk per repo. Agents work on short-lived Artifacts forks that are
   continuously rebased; everything lands on trunk through one queue.
2. Stable change identity. Every commit carries trailers `Change-Id`, `Task-Id`, `Agent-Id`
   (installed by a commit-msg hook in every agent workspace). Evidence binds to Change-Id,
   not SHA.
3. One ordered log, one sequencer. Order is assigned by the sequencer (a Durable Object per
   repo), never by wall clocks. The DO is the elected leader; Cloudflare runs the election.
4. Validate, don't lock. Agents work freely; the sequencer validates each event's
   read/write sets against writes since its base sequence number.
5. Squiggles, not walls. Diagnostics are positioned, explained, and severity-graded.
   Errors block only on committed facts or firm claims; in-flight work produces warnings.
6. Asymmetric arbitration. On conflict exactly one party gets the error (log order, then
   priority via wait-die / wound-wait). No mutual retreat, no livelock.
7. Everything is an event. Edits, claims, negotiation messages, landings, reverts. The
   log is replayable and every diagnostic cites the event that caused it.
8. Harness-neutral. WCP is a wire protocol; each harness gets a thin adapter over its
   native hooks. Claude Code first, Codex second, then Gemini CLI / Cursor / Copilot.
9. The editor disappears. Agents change code with no human watching an editor. The
   human surface is a FEED — intent, edits, squiggles, negotiations, landings, reverts —
   readable on any device (first client: the Hérmes iOS app), with editor-free controls:
   approve, undo, pause, message an agent. WCP has a read-only observer role and a
   human-action scope for this. Every event carries a one-line human summary.
10. Dogfood. Weft's own build is coordinated by Weft (Hermes adapter on the build's
   kanban workers), and its change log is watched from the phone.

## 3. Core objects

- **Task**: kanban card. goal, acceptance criteria, risk tier, predicted scope (symbols),
  candidate count N, status, parent.
- **Change**: one agent's attempt at a task. Stable Change-Id, Artifacts fork, list of
  revisions (git SHAs). A task can have N competing changes (candidates).
- **Event** (WCP): `{seq, repo, agent, task, change, base_seq, kind, files, reads[], writes[],
  diff?, intent?, ts}`. kinds: `intent`, `edit`, `checkpoint` (push), `claim`, `release`,
  `negotiate.*`, `land`, `revert`.
- **Claim**: predicted (from planner) or actual (from edits) writes, with TTL.
- **Diagnostic**: `{severity: info|warning|error, file, range?, symbol, message,
  caused_by_seq, caused_by_agent, caused_by_task, suggestion}`.
- **Evidence**: per revision — test results, preview URL, screenshots, review verdict,
  cost, transcript pointer.
- **Operation**: append-only op log entry with refs before/after; undo = new op (revert
  commit on trunk, ref rewind elsewhere).

## 4. Validation rules (sequencer)

For incoming event E with base `b`, let W = writes of all accepted events with seq > b.

1. `E.writes ∩ W ≠ ∅` and the overlapping writer is committed/landed → **error** (stale
   overwrite). If the overlapping writer is in-flight → **warning** + arbitration.
2. `E.reads ∩ W ≠ ∅` where W changed a signature/exported contract → **error** (stale
   assumption: you call something that changed). Body-only changes → **warning**.
3. Else accept, assign seq, broadcast to agents whose reads/writes/claims intersect.

Symbol keys: `path#qualified.name` (e.g. `src/auth/session.ts#refreshToken`). Reads =
referenced symbols (calls, imports, types). Writes = symbols whose span the diff touches;
signature-vs-body distinguished. TypeScript/JavaScript via the TS compiler API; other
languages via tree-sitter (Python first). Support matrix: [languages.md](languages.md).

Arbitration: earlier seq keeps the area by default. Higher-priority task may wound a
younger one (wound-wait). The losing agent may: retreat (rework), wait (until the other
lands), or negotiate (`negotiate.propose` to the owner, e.g. "keep old signature as
overload"), or escalate to coordinator (merge tasks). Under the opt-in repo policy
`conflicts: continue` (spec §8.4) a cross-agent `stale_overwrite` / `stale_assumption` means stop
and report to the change's owner; harness text defers to each error's suggestion and never tells
an agent to adapt to, rebase onto or absorb a neighbor's change on its own (issue #15).

## 5. Injection points (per harness)

| Need | Claude Code | Codex | Others |
|---|---|---|---|
| pre-edit allow/warn/deny | PreToolUse (deny + reason) | PreToolUse (beta) | verify (S2) |
| post-edit ship diff + inbox drain | PostToolUse (additionalContext) | PostToolUse | verify |
| refuse to finish while errors open | Stop hook | SessionStop? verify | verify |
| last gate | git pre-commit | git pre-commit | git pre-commit |

Capability levels in WCP: L0 observe (file watcher), L1 inject (context back to model),
L2 block (pre-edit deny), L3 gate (stop/commit refusal). Adapters declare their level.

## 6. Platform layer

1. Intake: task created → planner predicts scope → predicted claims → overlap triage.
2. Dispatch: fork trunk in Artifacts per candidate, repo-scoped token, sandbox with
   agent + adapter + hooks, AGENTS.md + task context.
3. Continuous sync on every checkpoint push (Artifacts event → Queue → Workflow):
   rebase onto trunk (git → Mergiraf structural merge → resolver agent → back to agent),
   tests, preview deploy, screenshot, review agent → evidence.
4. Selection: candidates ranked (tests, review, diff size, visual diff, cost). Risk tier
   decides auto-land vs human approval (Workflows waitForEvent).
5. Landing: submit queue in the repo DO; final rebase + presubmit; trunk advance is
   compare-and-swap (non-fast-forward push rejected). Op logged, claims released.
6. Post-land: Workers Builds deploys trunk; Tail Worker errors → Analytics Engine; spike
   after landing → revert op, task reopened with stack trace as evidence.

## 7. Cloudflare mapping (every product load-bearing)

Core: Artifacts, Workers, Durable Objects (SQLite), Agents SDK, Workflows, Queues,
Sandbox SDK/Containers, Workers Builds + Previews.
Strong: AI Gateway (all model calls tagged with task/change → cost + transcripts),
Workers AI (embeddings, risk classification), Vectorize (code/task index), D1 (cross-repo
tasks/changes/evidence), R2 (transcripts, logs, screenshots, op archives), Browser
Rendering (preview screenshots, visual diff), Tail Workers + Observability (auto-revert
signal), Analytics Engine (landing/conflict/agent metrics), Access (humans + service
tokens), Workers for Platforms / dynamic Workers (per-repo policies as code).
Garnish: Secrets Store, Cron Triggers + DO alarms, KV (policy/config cache), Email
Routing/Workers (task by email, approvals), Pipelines + R2 Data Catalog (op log
analytics), Web Search API via AI Gateway.
Skip unless a real use appears: Hyperdrive, Images, Stream, Realtime, Turnstile.

## 8. Demo (5–10 min video)

1. Board with 6 tasks × 3 candidates = 18 real agents (Claude Code + Codex + Gemini).
2. Two tasks collide on one function: agent B gets a live squiggle at its call site
   because agent A changed the signature; B reroutes on its own. Shown in the agent
   transcript and on the board.
3. Same-file, different-function edits land cleanly where plain git would conflict.
4. Negotiation: B proposes an overload; A accepts; both land.
5. Candidate comparison with preview screenshots + evidence; human approves one.
6. Planted bug lands → production error spike → auto-revert from the op log → card
   reopened with the stack trace.
7. Close: WCP as an open spec; adapters for N harnesses; proposal to AAIF (Agent Plugins
   1.0 explicitly left hooks unstandardized).

## 9. Open questions (spikes)

- S1 Artifacts: can a Worker binding create commits / move refs, or must landing push
  from a sandbox? Event payload shapes, limits, Workers Builds wiring, Workers Paid plan.
- S2 Hooks: exact block/inject/stop semantics per harness.
- S3 Analyzer: precision of TS symbol read/write extraction; Mergiraf in a container.
- Sandbox cold-start → batching policy for continuous sync.

## 10. Repo layout (target)

```
packages/protocol     WCP types, JSON schema, spec conformance tests
packages/analyzer     TS read/write-set extraction (diff → symbols)
packages/sequencer    RepoCoordinator DO (log, validation, claims, queue, ws)
packages/adapters/*   claude-code, codex, gemini, cursor, watcher (L0)
apps/gateway          Worker: API, MCP endpoint, Artifacts events, dashboard
apps/workflows        ProcessRevision, LandChange, RevertOperation, BestOfN
apps/sandbox          agent/test/merge container images
apps/web              board, candidates, evidence UI
demo/                 demo target repo + scripted scenario
docs/                 design, protocol spec, research, runbook
```

## Update 2026-10-03 (PM, from S1)
- Artifacts binding is read-only for git objects (create/fork/info/readFile/createToken); landing = `git push` with a short-lived write token from a trusted git client (sandbox). No binding-level ref CAS: rely on push semantics.
- Per-fork Workers Builds previews have no documented API; previews use one preconfigured repo with candidate branches.
- Account is on Workers Free → Artifacts/Containers return access denied until upgraded to Workers Paid. All Artifacts/sandbox code sits behind ArtifactsLike/SandboxLike interfaces with a local git-backed fake.

## Update 2026-10-03 (P1, protocol spec)
WCP v0.1 is specified in `docs/protocol/wcp-v0.md` (normative; implemented by `packages/protocol`). Refinements to §3–§5 (details: spec Appendix B):
- Rejected events are logged (seq, `status: rejected`) without effects, so conflicts show in the feed and can be cited.
- Pre-edit validation is a side-effect-free `check` submission (L2); the post-edit `commit` enters the log.
- `base_seq` may not exceed what the coordinator delivered to the session; landings count toward base only after the agent rebased.
- In-flight overlaps are arbitrated through claims (every accepted edit is a soft claim); §4 rule 1 errors only on committed (landed/reverted) writers. §4 rule 2 stays literal (signature change ⇒ error).
- Seniority = task priority, then first-accepted-event seq; wound-wait default, wait-die per repo.
- Added kinds `message`, `control`, `join`/`leave`, `negotiate.counter`; observer + human API per §9 of the spec.

## Update 2026-10-03 (B2, sequencer)
- `RepoCoordinator` (one DO per repo, SQLite) runs `SqlCoordinator`, a table-backed port of the protocol reference; differential tests require identical output to the reference on every conformance step.
- Every state change goes through an **input journal** (`journal` table: op, args, clock). Replaying it into an empty DO reproduces the log and all state byte-for-byte; one operation runs at one frozen instant (found by the replay test: the local runtime clock advanced mid-call).
- Tokens/repos live in a `Registry` DO, issued via `/v1/admin` (operator secret). Observer views redact secrets in `diff`/`intent` (spec §13); the log keeps originals.
- Not yet: `/v1/feed/stream` (spec SHOULD), rate limiting of `check` (SHOULD), Access-gated human tokens (SHOULD). Preview Worker is `weft-gateway-preview` (runbook's preview env); the bare `weft-gateway` name is left for the PM's production deploy.

## Update 2026-10-04 (B16, Hermes adapter + dogfood)
- `packages/adapters/hermes`: a Python Hermes plugin at L3. `pre_tool_call` runs a `check` on
  `write_file`/`patch` and blocks with `verdict.context`. `post_tool_call` sends a `commit`,
  including edits made through the terminal, which are diffed against a snapshot of dirty
  files taken before the command; a HEAD move becomes a `checkpoint`. `transform_tool_result`
  adds `weft_diagnostics` to the tool result. `kanban_complete`/`kanban_request_review` and
  `pre_verify` go through `gate stop`, and a terminal `git commit` goes through `gate commit`.
  Symbol keys come from `@weft/analyzer`, bundled to one `analyze.mjs` that runs as a
  persistent node child, plus cross-file reads from relative imports. Non-TS files get a
  whole-file key `path#*`.
- Scope guard: hooks do nothing outside `~/github/weft` (incl. `.worktrees/*`, so all
  worktrees share repo-relative keys) and `~/code/hermes-ios/.worktrees/weft-feed` (key prefix
  `ios/`). Installed on profiles default/backend/arq, connected to the preview gateway, repo
  `weft`. Agent ids are `hermes-<profile>` (one repo-scoped token per profile) and change ids
  are `hermes-<profile>/<kanban task id>`, so concurrent cards on one profile still arbitrate
  as separate changes.
- Dogfood is live: real kanban workers produced the first collision, and the PM cron's own
  checkpoints are in the same log (`demo/beats/built-under-weft.md`).
- Design gap (proposal): Weft's build lands by `git merge` in the PM, outside Weft. Nothing
  appends `land`, so soft claims of finished cards linger until TTL (30 min) and later cards
  get `claim_wait` against work that is already on main. Proposal: the PM's merge step posts a
  system `land {sha, op_id}` per merged change (system token). That releases its claims and
  sends `trunk_advanced` to everyone affected. B8's landing queue should own this; until then
  a small PM script can do it.
- Done (t_4ea09be8): `packages/adapters/hermes/scripts/weft_land.py`, run by the PM after each
  `git merge` (weft-pm skill, docs/runbook.md). It maps the merged branch to kanban task ids
  (kanban DB, branch name, `[t_…]` commit tags), finds their changes via `GET /events?task=`, and
  posts `land {sha, op_id = uuid5(repo/change/sha)}` with `base_seq` = head for every change with
  edits after its last land; R1 rejections are retried on a fresh head. When B8 lands, the queue
  takes this over: the PM enqueues instead of merging, and the script goes away.
- Auto-land (t_c736b10e, adapter 0.3): the merge-mapping script only worked where merges name
  the card (weft's `wt/<key>`, hermes-ios' `land_card.sh`). On other projects workers merge
  branches like `milestone-2` with no task id anywhere, so their changes were never landed
  (lawnstarter-take-home). Now every Hermes process lands by itself, in every registered repo,
  enforce or advise. Route chosen, of the three candidates:
  - **(a) the adapter, chosen**, with the mapping inverted: not "which card does this merge
    belong to" but "is this change's own work on trunk". The adapter records the session's
    commits as it sees them: around every tool that can run git (`terminal`, `execute_code`) it
    snapshots the HEAD of every worktree the session works in and the trunk tips, wherever the
    command runs (lawnstarter workers ran `cd ~/github/x && git commit` from a scratch workdir,
    so the old in-scope-workdir check had recorded zero checkpoints there). A moved HEAD becomes
    `checkpoint {sha, x_work}`; `x_work` marks the session's own new commit (made during the
    call, not reachable from trunk before it, not a `git pull`), so a `git checkout master` is
    never mistaken for work. A moved trunk, a kanban completion, or a trunk that moved since the
    previous call (someone else merged) spawns `plugin/weft/land.py --auto` detached. It lands
    each change whose newest work commit made after its last edit is on trunk: ancestor of the
    trunk tip, or patch-equivalent (rebase-and-merge). The land sha is the first commit on
    trunk's first-parent chain containing it (the merge commit; the commit itself after a
    fast-forward), so `op_id = uuid5(repo/change/sha)` is identical for every detector and a
    second detection posts nothing. The PM's merge in weft is also a Hermes terminal call, so
    weft lands with no PM step; `weft_land.py` stays for manual catch-up.
  - (b) kanban completion alone: misses merges done after `done` (the weft PM merges later) and
    cards that never complete; kept only as an extra trigger.
  - (c) a git hook from `install.py --sync`: per-clone config that fights husky/`core.hooksPath`
    in other people's repos and would need a system token reachable from every git process;
    rejected. Merges by a human with no Hermes session in the repo are caught at the next
    trigger (any session's next tool call there) or by `weft_land.py --all-repos`.
  Token: the system land token per repo (`land_tokens.<repo>`, minted by `--sync`) is read only
  by `land.py`/`weft_land.py` in their own process; the plugin process keeps its agent token.
  Failures (gateway down) leave `~/.cache/weft-hermes/land-pending/<repo>.json` (with the
  session's commit shas) and are retried on the next trigger. Changes with no commit after
  their last edit (an ad-hoc session that ended without merging) are never landed.
- Auto-land ownership fix (t_4819223d): a checkpoint is a session's view of a HEAD move, and a
  session watches every worktree it ever named (sibling cards' worktrees, the shared main
  checkout). A merge another card made there during the session's command passed every x_work
  test (new, made during the call, off the old trunk), so land.py landed the watching card at it
  (hermes-ios #4088/#4090 at 6a0debe; 29 such lands in 14 days across four repos, each checked
  against the `[t_…]` tags of the commits it landed). Two guards, one per side: the adapter sets
  `x_work` only when the commits a HEAD move brings touch a file the session's change edited; and
  land.py passes over a candidate that was already on trunk when its checkpoint was recorded
  (ancestor of the newest land logged before it) or whose work touches none of the change's
  logged files, then tries the change's next older work commit. The land side uses every file
  the change ever edited, not only those after its last land, because that land can itself be a
  wrong one. WCP has no un-land; a wrongly landed change reopens with its next edit. Open: a
  session also captures sibling worktrees' file changes as its own edits when no live capture
  window of the owner covers them (t_a125bf68 #4050 recorded t_0e593df8's UI test), which can
  still make the files check pass for a foreign commit (#4043).
- Source fix (t_6532575a, adapter 0.4.2): naming a worktree no longer makes it the session's. A
  session works in its kanban workspace, its edit-tool targets, a worktree where a call that
  names it changed files, and one where a call ran a HEAD-moving git command (placed by
  `git_head_writes`: the `-C` dir of each `git commit/merge/rebase/pull/checkout/...`, else the
  dir it runs in, following `cd`) and made a new commit. Only those are snapshotted around every
  call and HEAD-watched; a worktree a call only names is captured for that call and dropped
  after it. Each status file now publishes the card's `workspace`, and another live card's
  workspace is left to that card altogether (no terminal-captured change, no checkpoint), also
  outside its capture windows: #4050 was t_0e593df8's background `sed`, seen by the wide capture
  of t_a125bf68's 7-minute wait loop, and #4003 t_d647d617's edit seen by a `sleep 240` loop;
  no window of the owner covered either. An opaque call's wide capture
  still reports changes in other worktrees (fail-open coverage of `rm $WT/x`), but they no longer
  make the worktree the session's. A worker's own `scripts/land_card.sh` merge in the main
  checkout is no longer checkpointed (the script's git is not in the command text); land.py finds
  the branch commit on trunk either way. Replay of the transcripts against the logs (63
  hermes-ios, 9 otto-cloud, 9 storygrove-app card sessions): 135/4/2 of 766/113/84 terminal
  capture events are not produced; of the 73/15/7 live lands of those changes, the wrong
  #3882, #4043 and #4132 are no longer made, t_31024e97 lands at its real merge (#4172), the rest
  are unchanged, and no replayed land brings a commit that is not its card's.
- Adapter fix found by the live landing check: a rebase checkpoint's verdict repeats the still
  unacked `trunk` item, which re-set the adapter's rebase floor right after the commit cleared
  it, so a rebased agent's next edit of a landed symbol was blocked with `stale_overwrite`. The
  floor is now cleared after the verdict is queued.
- Adapter escape hatches, so a dogfood worker can't get wedged: `WEFT_HERMES_MODE=advise`
  (inject only, never block). A completion refused twice for the same open errors is treated
  as a deliberate retreat on the third try: the adapter appends a `release` for those keys,
  which is visible in the feed.

## Update 2026-10-04 (B4, Claude Code adapter)
- `packages/adapters/claude-code` is the first L3 adapter, proven with two real `claude -p` sessions against the preview gateway (`demo/evidence/README.md`): B's stale call is denied at PreToolUse with a positioned `stale_assumption` squiggle, B reroutes, and the merged result typechecks; with B told to give up, the Stop gate refuses 5× and the git pre-commit gate refuses the commit.
- Pre-edit validation uses `submit mode:"check"` (spec §5.3), not an `intent` event: `intent` is never validated (§4.2).
- **The squiggle must carry the other side's code.** In-flight edits live in the other agent's fork, so "read the new signature" is impossible from the receiver's checkout. The adapter fetches the causing event (`GET /events/{seq}`; agent tokens get `observe` scope) and quotes its hunks. Proposal: the coordinator could attach the relevant hunk to `stale_assumption`/`contract_changed` diagnostics itself (spec v0.2).
- **base_seq advances only when coordinator text reaches the model**, to that response's `delivered_through`. Advancing on silent responses would let an agent that read a file before a signature change submit with a base past it, and R2 would miss the stale call (the demo collision). Remaining hole (protocol, not adapter): keys an agent starts using *after* a context injection that advanced its base past an unrelated-at-the-time signature change are not flagged; a per-key/per-file knowledge base would close it (proposal for v0.2).
- Open errors are per WCP session: an adapter must not `bye` a session with open errors at harness exit, or they are silently forgiven. The Claude adapter keeps such sessions alive (detached heartbeat) so the pre-commit gate and resumed conversations still see them. (Superseded: since 2026-10-09 open errors live on the change and `bye` forgives nothing, wcp-v0 §6.5; the session is still kept alive because the git pre-commit gate asks through it.)
- Change id = the `Change-Id` trailer (`I` + 40 hex), generated per checkout+task at install.

## Update 2026-10-04 (B6, Artifacts integration)
- `packages/artifacts`: `ArtifactsLike` (structural subset of the binding), fork naming `weft-<repo>-<task>-<n>`, Gerrit-style Change-Ids (`I`+40 hex) and trailer parsing, `pushed` event decoding with an idempotency key, per-fork event-subscription client, in-memory fake (Workers tests) and git-backed fake + **`landByPush`** (Node/sandbox): fast-forward-only `git push --force-with-lease=<ref>:<expected>`; a lost race is `stale_trunk` (live-verified: Artifacts answers `[remote rejected] (stale ref)`).
- Gateway: `POST /v1/repos/{repo}/tasks/{task}/candidates` (system) forks trunk, mints a repo-scoped write token (returned once), registers the Change-Id in D1 and subscribes the fork's `pushed` events to Queue `weft-artifacts-events`; the queue consumer records each push as a revision (D1) and appends a WCP `checkpoint` via the system API, then calls `triggerProcessing` (stub → B8).
- Protocol change: the **system** may append `checkpoint` (an observed push, `actor:{type:system,id:artifacts}`, attributed to the change and, if a session announced the change, its agent). Spec table §4.2/§3 updated; reference + SqlCoordinator identical.
- Correction to §6.3: Artifacts `pushed` subscriptions are per repo (no namespace wildcard), so "Artifacts event → Queue" means one subscription per fork, created at candidate time (needs `WEFT_CF_API_TOKEN`; without it candidates are `subscription: pending` and an operator reconciles via `/v1/admin/artifacts/subscriptions`).
- D1 `weft` (prod) / `weft-preview`: `artifacts_repos`, `tasks`, `changes`, `revisions`, `evidence`, `artifact_events` (apps/gateway/migrations).

## Update 2026-10-04 (B9, web UI)
- `apps/web` (Worker `weft-web`, preview `weft-web-preview`) serves a dependency-free ES-module app plus an allow-listed `/api/*` in front of the gateway over a service binding; details and Access setup in `docs/web-ui.md`. The browser never holds a WCP token: the Worker uses its own `observe`+`human` token and annotates actions with the signed-in identity.
- Views: Live (log + squiggle feed over the repo DO WebSocket, cause links, animated Replay for recordings), Board, Task (candidates side by side: diff stats from log diffs, D1 evidence, revisions, Approve), Ops (land/revert op log with Undo). All state is derived client-side from the WCP log (`public/lib/model.js`) plus the D1 index, so every view updates live.
- Gateway addition: `GET /v1/repos/{repo}/tasks` (observe) — tasks with candidates (no tokens) and a per-candidate evidence tally, for the board.
- Op log for humans is derived from `land`/`revert`/`control undo` records (observer scope) rather than `/system/ops` (system scope), so the UI never needs a system token.
- Approve = WCP `control approve` (spec §9.6) **and**, when a `BESTOFN` Workflows binding exists, `sendEvent("approve")` to instance `bestofn-<repo>-<task>`. B10/BestOfN must use that instance id (or the UI's `bestOfNInstanceId()` must change with it).
- Auth: Cloudflare Access JWT verified in the Worker (aud/iss/exp/RS256); operator-key session as fallback; fails closed. Access itself needs a dashboard step by John (wrangler OAuth has no Access scopes).

## Update 2026-10-04 (B7, sandbox runner)
- `apps/sandbox` (`weft-sandbox[-preview]`): one Durable Object + one container per agent run (Containers, `scheduling_policy=durable_object`). Sandbox SDK 1.0 only adds file helpers on top of `ctx.container`; Weft drives `start/exec` directly. Image: git, node 24, Claude Code 2.1.289, Codex 0.160.0, Mergiraf 0.20.0 (registered as git merge driver `mergiraf`), pnpm, the Claude WCP adapter (Codex adapter slot staged when B5 ships a bundle) and `/opt/weft/agent-run.mjs` (clone fork → trailers → inject task/AGENTS.md → adapter install with the candidate's Change-Id → headless harness → push → `result.json`).
- **The container holds no secrets** (stronger than "secrets via wrangler secrets"): it starts with `enableInternet:false` and every HTTP(S) request goes through the Worker's `Outbound` entrypoint with per-run props. Outbound adds the fork token (this fork's path only), the Weft agent token (replacing the adapter's placeholder), the provider key / gateway token for AI Gateway `weft`, and **forces** `cf-aig-metadata {run, task, change, agent, repo}` so cost/transcript attribution cannot be spoofed by the agent; everything else is 403. Live-verified: AI Gateway log shows the metadata + tokens + cost; a sandbox push became WCP checkpoint #1 of the candidate's change; Claude Code's SessionStart hook reached the coordinator through the token swap.
- Cold start (container start → first exec) is 0.27–0.42 s on standard-1/2 (median 0.38/0.34 s, warm hosts); clone of the demo fork 1.1 s; `lite` cannot boot the 1.17 GB image. Consequence for §6.3: no batching for latency. Keep one warm sandbox per change for ProcessRevision (DO named by Change-Id, 30 min inactivity timeout, incremental fetch), coalesce bursts to the newest head per change, and batch only in the land queue to save test time. Details: `docs/research/sandbox.md`.
- Booting happens in the DO alarm, not the request: a cold start inside `blockConcurrencyWhile` (30 s cap) reset the DO in the first live probe.
- The full model transcript is the harness's own JSON event stream (Claude `stream-json`, Codex `--json`) shipped to R2 per run; AI Gateway's `getLog` returns metadata/tokens/cost but not bodies.
- Gap: AI Gateway `weft` must be created by John (dashboard / API token); the preview runs with `AI_GATEWAY_ID=default` until then. Real Claude/Codex sessions need a model credential (Worker secret or BYOK in the gateway); Workers AI models work without one.

## Update 2026-10-04 (B8, workflows)
- `apps/workflows` (`weft-workflows[-preview]`): **ProcessRevision**, **LandChange**, **RevertOperation**, **BestOfN** as Cloudflare Workflows. The logic is runtime-neutral (`src/core`, `StepLike` + `Deps`) and is tested end to end in Node with a fake durable step, real git + Mergiraf, D1 = node:sqlite with the gateway migrations and a journaled `SqlCoordinator`; the Cloudflare glue binds D1, Artifacts (token minting), the sandbox (`SandboxRunner` RPC) and the gateway (system API).
- **Git runs in the sandbox, not the Worker**: `apps/sandbox/image/weft-job.mjs` (`rebase` | `land` | `revert`) in a `script`-harness container per job (cold start 0.5–10 s). Runs now take extra `remotes` (trunk + fork); Outbound adds each repo's token for its path only. Tokens are minted inside the workflow's start step and never become step output.
- **Layered merge** = per-commit replay: plain git → Mergiraf (as merge driver, diff3) → resolver agent (`llm`: Workers AI via AI Gateway with forced metadata; `command`: any harness) → bounce. The resolver fails closed (markers left, empty/truncated answer). The rebased result goes to the fork's `refs/heads/weft/rebased` (the agent's branch is never rewritten); LandChange reuses it when it sits exactly on today's trunk. The gateway ignores pushes to `refs/heads/weft/*`.
- **Bounce to agent** needs a system-authored message: WCP now lets the **system** append `message` (spec §1/§4.2; reference + SqlCoordinator identical, differential test). ProcessRevision bounces conflicts (with hunks) and failing tests; LandChange bounces failed presubmits; RevertOperation tells the agent why its change was reverted.
- **Submit queue** = the repo DO's existing `submit_queue` (`enqueue`/`queue_status`, B2) driven over the gateway's system API: LandChange enqueues, waits until it heads the queue (durable sleeps), marks `landing`, lands by CAS push (3 attempts on `stale_trunk`), then appends `land {sha, op_id}` (op log, claims released, queue entry landed). Op ids are deterministic (`sha256(repo/change/after)`) and checked against `ops` before appending, so retries never double-log. D1 `landings` mirrors the op log with git before/after (needed for revert ranges).
- **Revert** works from the op log: `revert` of `before..after` on the current trunk (Mergiraf layer on conflict), one commit with a `Weft-Reverts-Op:` trailer (idempotent re-runs), `revert {op_id, reverts_op_id, reverts_seq, sha, reason, requested_by: Actor}`, change `reverted`, task reopened, evidence (e.g. stack trace) attached. Human `undo` and `POST /system/revert` (auto-revert hook for B-later Tail Worker) both start it.
- **BestOfN**: waits for N processed candidates (`candidate` events from ProcessRevision, D1 polling as backstop), ranks (tests ≫ rebase layer > churn > cost), records `rank` evidence, then auto-lands (risk `low`) or `waitForEvent("approve")` (risk `medium`/`high`) and starts LandChange for the winner. Instance id `bestofn-<repo>-<task>` and event `approve` match `apps/web`.
- Correction to §6.3: ProcessRevision coalesces to the newest head per change (an older checkpoint is `superseded`), per the B7 batching note; no warm per-change sandbox yet (each job is a fresh container, destroyed when its result is read).
- Known gaps: kanban "close card" is the D1 task status (`landed`), not the Hermes kanban card; the PM's `weft_land.py` can now be replaced by `POST /changes/{id}/land` once the build itself pushes through Artifacts. Preview screenshots / review agent evidence: see the B10 update below.

## Update 2026-10-04 (M1, Claude Code + Codex on one coordinator)
- M1 scenario (`demo/scenarios/m1.md`, driver `demo/m1-collision.mjs`, target `demo/target-app`): Claude Code changes `createSession`'s signature while Codex, which planned against the old one, implements a caller. Codex's apply_patch is denied at PreToolUse with `stale_assumption` citing Claude's event and quoting its diff. Codex passes the new options, both branches merge with no conflict, and `tsc` + tests are green. 2/2 valid runs passed; 2 runs were aborted by the Codex model backend's quota. Report: `demo/evidence/m1-report.md`.
- Codex adapter fixes (verified live, codex-cli 0.154):
  - Hooks go in `.codex/hooks.json`, not settings.local.json. For a linked git worktree, Codex reads the project layer from the **main** worktree, so the installer writes there too; the hook command resolves the checkout from the hook's cwd.
  - SessionStart/UserPromptSubmit/Stop/SessionEnd are registered, because without SessionStart, base = head at the first edit and R2 can never fire. `exec resume` keeps the hook session_id.
  - `Update File` patches are checked pre-edit (full apply_patch grammar).
  - **Models without Codex catalog metadata (any OpenRouter model) get no native apply_patch tool.** They run `apply_patch <<'PATCH'` through the shell, Codex applies it, the hooks see `Bash`, and no PostToolUse fires. The adapter routes shell apply_patch through the same check, and commits a pending pre-edit from disk at the next hook.
  - **Other shell writes** (`cat > f <<'EOF'`, `sed -i`, `python -`; seen with codex-cli 0.167 in the 2026-11 cold run) are reconciled like the Claude Code adapter's Bash calls: PreToolUse Bash snapshots the checkout's dirty files (skipped above 500 files or 4 MiB, logged), PostToolUse Bash (same `tool_use_id`, `exec-<uuid>`) submits every file the command changed, against the snapshot or HEAD, as one `edit` in `commit` mode. There is no pre-edit check for these (the write is only known afterwards); a conflict comes back as a rejected commit and an open error. A shell apply_patch is still routed as apply_patch, and files a flushed apply_patch covered are not submitted twice.
- Git worktrees share `<common>/hooks`: two adapters in two worktrees overwrote each other's commit-msg/pre-commit. Both installers now set a worktree-scoped `core.hooksPath`.
- Hook latency against the preview gateway: about 400 ms per coordinator call, about 0.55 s for a pre-edit check hook. Diagnostics overhead is under 0.1% of the receiving agent's tokens; the quoted causing hunk is about 60% of the deny text and is what makes the reroute one-shot.

## Update 2026-10-04 (B10, evidence)
- **Previews come straight from Artifacts, not from a deploy.** `apps/previews` (`weft-previews[-preview]`) serves `/p/<artifacts-repo>/<sha>/<sig>/…`: the static site of that exact commit, read with the Artifacts binding (`readFile({ref: sha, path})`). The site root and key routes come from `.weft/preview.json` in the tree (`{"root":"public","routes":["/","/pricing.html"]}`). URLs are capabilities (HMAC over repo+sha with `WEFT_PREVIEW_KEY`, shared with weft-workflows), immutable, and isolated per document by a `sandbox` CSP (opaque origin). Root-relative URLs in HTML are rewritten into the prefix (HTMLRewriter). No deploy credential, no per-candidate Worker, no Workers Builds (S1: per-fork Builds have no API; `wrangler versions upload` would need an API token in the sandbox, which wrangler OAuth cannot mint). Design change vs §5/§6.3: "Workers Builds preview" → "Artifacts-served preview of the rebased revision"; server-rendered apps need a Worker-Loader variant (not built).
- **ProcessRevision evidence stages** (`src/core/evidence.ts`, one durable step each), after rebase + tests, skipped for a failing candidate: (1) **preview** of the candidate as it would land (`weft/rebased` sha in the fork) and of trunk at the rebase base; (2) **screenshots** via Browser Rendering (`@cloudflare/puppeteer`, 1280×800) of each key route, candidate and trunk, pixel diff computed in the headless browser (canvas), PNGs in R2 `weft-evidence[-preview]` served as signed `/e/<sig>/<key>` URLs, plus a `visual_diff` row (per-route ratio); (3) **risk**: deterministic path/size heuristic as a floor (migrations/auth/CI/deploy config → high; deps/config/SQL/deletions/>400 lines → medium) raised, never lowered, by a Workers AI classifier (`@cf/meta/llama-3.1-8b-instruct-fast`); (4) **review agent**: Workers AI `@cf/meta/llama-3.3-70b-instruct-fp8-fast` through AI Gateway (`default` until `weft` exists; metadata `purpose/repo/change`) scores the diff + tests + visual diff against the task's **acceptance criteria** (`tasks.acceptance`, migration 0003, set via `POST …/tasks/{task}/candidates {acceptance:[…]}`; falls back to the title). It fails closed: a "pass" with an unmet/unknown criterion becomes fail/needs_human. A missing capability is `info` evidence; an operational failure is `fail` evidence.
- weft-job's `rebase` result now carries `patch` (unified diff onto..rebased, capped 48 KB, secrets redacted) and `files` (name-status) for the classifier and reviewer.
- **x_evidence**: after the stages ProcessRevision appends a system `checkpoint` (`ref: refs/weft/evidence`, same sha) whose payload carries `x_task_title` and `x_evidence {preview_url, trunk_preview_url, tests{passed,failed,total}, screenshots[], visual_diff[], review{verdict,summary,score}, risk, cost_usd}`; LandChange's `land` payload carries the same (rebuilt from D1 rows). Hérmes and the video read payload fields (I1b).
- **Selection uses it**: rank adds up to +60 for a review pass (by score) and −300 for a review fail (still eligible); BestOfN asks a human when the top candidate's classified risk exceeds the task's tier or its review is not a clean pass.
- B9 shows per-candidate screenshots with route, Δ%, trunk + diff links, preview (candidate/trunk), visual row, review verdict + score + per-criterion ✓/✗, and a risk metric.
- Live (`apps/workflows/scripts/live-b10.mjs`, `demo/evidence/b10-evidence-live/`): two candidates for "Add kiwi to the pricing page" — the right one got review pass 100 (pricing Δ 0.14%, home 0.00%), the wrong one (changed the home hero, Δ 1.67%) fail 33; BestOfN auto-landed the right one; push → landed in ~80 s.
- Gaps: preview only for static sites; no cost evidence for the review/risk calls yet (`cost_usd: null`); the review is text-only (the screenshot bytes hook exists, no vision model wired); preview links are capabilities without expiry.

## Update 2026-10-04 (B13, production signal → auto-revert)
- §6.6 is live on preview. Demo target = Worker `weft-demo`, deployed by **Workers Builds from the Artifacts trunk** (`weft-preview/weft-demo`, `main`); every land/revert push redeploys it (5–40 s observed). The Artifacts connection is a one-time dashboard step (Builds API needs Workers CI permissions the wrangler OAuth token lacks).
- The target declares `tail_consumers: weft-production-signal[-preview]` in its own wrangler config. `apps/production-signal` = Tail handler (exception-only → Analytics Engine `weft_prod` with `index1 = repo`, plus Queue `weft-prod-events`) and Queue consumer (detector). Detector: ≥ threshold (5) exceptions within the window (600 s) after the latest unreverted `land` in D1 `landings` → `RevertOperation` instance `prod-revert-<op_id>`, `requested_by: system/weft-production-signal`, evidence `production_tail_error` = the stack trace (+ request method/path). A D1 unique latch (`production_reverts`) makes it once per land op under queue redelivery.
- Live proof (`demo/evidence/b13-auto-revert-live`): planted bug landed → 500s in 6 s → revert started 16 s after the land → trunk reverted and redeployed 43 s after the land; task reopened, change `reverted`, agent told.
- Facts learned live: Tail `exceptions` are top-level on the trace item and `stack` holds frames only; Analytics Engine allows one index per data point. The workflows operator API answers 400 `instance.not_found` for unknown ids.
- Limits/gaps: the detector attributes any exception in the window to the latest land (no per-route or baseline-rate comparison; the demo target returns 404, not an exception, for expected errors). It treats a repo's single Worker as its production; multi-Worker repos need a script→repo map instead of the `WEFT_REPO` var.

## Update 2026-10-04 (B11, negotiation + arbitration)
- **All four loser options are protocol actions now** (spec §7.2, §7.4, §7.6). Retreat and wait
  were already implicit; negotiate (`negotiate.propose|counter|accept|reject`) existed on the
  wire but no agent could send it; escalate was "surface to humans". B11 closes both:
  - **Agents negotiate from their shell.** Each adapter install writes `<checkout>/.weft/bin/weft`
    (`negotiate propose|accept|reject|counter|escalate`, `inbox`; grammar shared in
    `@weft/protocol` `parseNegotiate`). `propose`/`escalate` without `--to` target the agent behind
    the session's newest open error, with the keys it blocks; `--wait N` blocks until the reply.
    Every loser-side error the adapter injects (`stale_assumption`, `claim_wait|die|wounded`) ends
    with an options line that spells out the exact commands.
  - **Proposals reach the owner as injected context**: the inbox item renders as
    `[weft negotiation] #n <agent> (change, task) proposes to you: overload on <key> — "<terms>".
    Answer it: …` plus the answer commands, at the next hook (PostToolUse/UserPromptSubmit/
    SessionStart).
  - **Negotiation is binding (stop gate, spec §8.4).** The stop gate refuses while a proposal
    addressed to the session is unanswered, and — for an accepted `overload` — until the giver has
    an accepted edit of the agreed keys. A new session of the change gets the pending items
    redelivered, so an owner that already exited sees the proposal when it is resumed.
  - **Escalation merges tasks** (`negotiate.escalate`, spec §7.6). With repo policy
    `escalation: auto` (default) the coordinator appends a system `control merge` record; with
    `human`, a human `merge` action does it. Accepting `merge_tasks` terms merges too. A merged
    group is one unit for validation: no R1/R2 between members, no arbitration between members'
    claims, seniority = the lead's, cross-member open errors forgiven, every member told.
- **Wound-wait priority comes from the task**: `hello.task.priority` (adapters: `--priority`,
  Hermes adapter: the kanban card's priority; sandbox: `spec.weft.priority`) is the first
  seniority key; a merged group ranks by its lead, so a higher-priority change still wounds a
  whole group (scenario `escalation-merge`).
- SQL coordinator: schema v2 adds `changes.merged_into` via an idempotent `ALTER TABLE` on
  startup (existing preview/production DOs migrate in place); configs written before B11 read as
  `escalation: auto`. 4 new conformance scenarios; reference, SqlCoordinator and the gateway DO
  are identical on all 15, journal replay included.
- Demo: `demo/b11-negotiation.mjs` (two live `claude -p` agents; evidence `demo/evidence/b11/`).
- Gaps / proposals: landing workflows should land a merged group together (LandChange per group);
  the web UI shows negotiation records generically by summary (thread view is a follow-up); the
  Hermes adapter has no `negotiate` command yet; a Codex agent needs
  `sandbox_workspace_write.network_access=true` for its shell to reach the coordinator.

## Update 2026-10-04 (B12, more harnesses + L0 watcher)
- **One WCP core, thin translators.** The Claude Code adapter's core (`ClaudeAdapter`) now takes
  an `identity {harness, adapter, capabilities}`; `claude-code/src/host.ts` holds everything
  that is not harness-specific (install, git hooks, heartbeat, `negotiate`/`inbox`, status,
  hooks.jsonl timing, "carry" of context a harness cannot deliver at the hook that produced it)
  and `tools.ts` normalizes tool calls by argument shape. New adapters are translators of a
  few hundred lines each: `packages/adapters/{cursor,opencode,gemini,watcher}`. Codex still has
  its own copy of the core (apply_patch multi-file); folding it in is a follow-up.
- **OpenCode (live, L3 with a caveat).** A generated plugin bridges `tool.execute.before`
  (throw = deny), `tool.execute.after` (append to tool output), `experimental.chat.system.transform`
  (welcome) and `session.idle` (`client.session.prompt` = stop refusal) to the Node bundle.
  Verified live on 1.18.31 with `opencode/big-pickle`. The stop gate needs a long-lived OpenCode
  process (`opencode serve` + `run --attach`, or the TUI): one-shot `opencode run` exits on idle.
  OpenCode reads its project dir from `$PWD`. `apply_patch` is accounted after the fact only.
- **Cursor CLI (documented L3, not live-verified).** `.cursor/hooks.json`: `preToolUse` deny with
  `agent_message`, `postToolUse` `additional_context`, `stop` `followup_message` (`loop_limit` 5),
  `afterFileEdit` as a deduplicated safety net. The live run was blocked by an expired
  `cursor-agent` login (browser OAuth needed from the account owner). Cursor does not document
  its edit tools' schemas, so edit detection is by argument shape.
- **Gemini CLI (fixture-only, labelled).** `BeforeTool`/`AfterTool`/`AfterAgent`/`BeforeAgent`
  mapping per the reference; no usable Gemini auth.
- **L0 file watcher.** `weft-watch run|scan`: snapshot diff per changed file → `commit` edit
  with analysis; diagnostics printed for the human; git pre-commit gate. Declares
  `{level 0, observe async, inject false, commit_gate "native"}` (spec §8.5 now defines `native`
  as git's own pre-commit hook).
- Demo: `demo/b12-harnesses.mjs` (Claude Code + Codex + OpenCode + watcher on one coordinator;
  `--sim-a`, `--give-up` for the stop-gate proof). Evidence `demo/evidence/b12*/`.

## Update 2026-10-04 (M2, the full demo end to end)
- `demo/run-full.sh` (driver `demo/m2-full.mjs`, scenario `demo/scenarios/full.md`, report
  `demo/evidence/m2-report.md`) runs §8 beats 1–6 on the preview stack in one command: 6 tasks ×
  3 candidates = 18 live agents (Claude Code, Codex, OpenCode per task), each in a clone of its own
  Artifacts fork with its adapter, all on one coordinator (`weft-demo`); every push goes through
  ProcessRevision → BestOfN → LandChange; the planted-bug beat is B13's `live.mjs prove`.
- **Protocol change: alternatives (spec §7.7).** Candidates of one task are competitors, not
  collaborators: at most one lands. Before M2 the coordinator treated them like any two changes,
  so with live best-of-N on one coordinator the second and third candidate got `claim_wait` /
  `claim_wounded` against their siblings and `stale_assumption` on a sibling's signature edit.
  Now changes with the same `task` skip in-flight R1/R2, claim arbitration and `contract_changed`
  between each other; a landed/reverted alternative is trunk for the rest. Reference +
  SqlCoordinator identical (new conformance scenario `alternatives-best-of-n`).
- Analyzer limit found live: a change to an `export const f = (…) => …` arrow function is
  classified as a `signature` write (the declaration has no body span), so two tasks editing
  adjacent arrow one-liners collide with `stale_assumption`. Function declarations get `body`
  writes, even on one line. The demo seed uses function declarations; teaching the analyzer the
  arrow's parameter/return-type span is a follow-up.
- Ops facts: concurrent `opencode serve` processes share one SQLite store and fail with
  "database is locked" — give each agent its own `XDG_DATA_HOME`. The `*.elier.ai` custom
  domains had no public DNS records during M2 (the Cloudflare authoritative servers answered
  NXDOMAIN although the Workers custom domains exist and the edge serves them by SNI); the
  driver pins them locally (`WEFT_PIN_EDGE_IP`, `demo/lib/pin-dns.cjs`) and server-side
  Browser Rendering of preview URLs still worked.
- The human approval in the driver goes through the same gateway human action the web UI's
  Approve button sends (`POST /actions {action: approve}` with John's `observe+human` token),
  which forwards to the waiting BestOfN.

## Update 2026-10-22 (t_7268cb08, late joiners and unlanded peer changes)

- Finding (real Python run, `docs/research/python-real-run-2026-10-22.md` run 1): agent-a's
  session changed `calc_total`'s signature (#4) and ended; agent-b's session then started in
  a worktree without that change, got base #7 (the log head) at `hello`, and its
  `calc_total(items)` call was accepted clean. R2 only looked at records after the base, so
  being warned depended on when a session started, not on what its checkout contained.
- Options weighed: (a) the adapter computes the base from its checkout (last event whose
  change is in HEAD). Rejected: base is one number on a total order, but "in my checkout" is
  a set (another change's unlanded edits are never in it, landed ones may or may not be);
  every adapter would need Change-Id/landed-SHA bookkeeping, and it changes §5.2 for every
  harness. (c) push unmerged peer changes at join. Rejected: needs file reads to target, and
  an inbox item the agent may never act on would not deny the edit. (b) coordinator-side
  state. Chosen: the coordinator records, per change and key, the highest in-flight write it
  has told that change about (`told(c, k)`: a verdict diagnostic on k, or the §6.3 broadcast
  while live). R2 also reports in-flight, unlanded writes at or below the base that were
  never told (`U`, WCP §6.1). One deny or warning per write, then the base rule applies as
  before (`L2.allow-after-adapting` behaviour unchanged). Landed changes are trunk: an agent
  that checked out after the land is not warned. No wire change; adapters unchanged.
- SqlCoordinator: table `change_told`, schema v4. A database migrated from v3 sets
  `meta.told_floor` to its head so live changes are not re-warned about edits they already
  saw before the upgrade.
- Proof: protocol scenario `join-after-unmerged-change` (reference + SqlCoordinator) and
  hook fixture `L2.deny-after-late-join` (core set) fail on main and pass now.


## Update 2026-10-22 (t_609507d0, CI load: affected-test selection)

- Why: many agents pushing many checkpoints multiplies CI. Already in place: coalescing to the
  newest head per change, fail-fast evidence stages, one ephemeral container per job,
  mid-edit conflict detection, a serialized land queue. New: per-checkpoint tests run only
  the test files that can reach what the candidate writes. Batched landing with bisect is the
  next card (t_5f9c01c1).
- Opt-in per repo: `config.tests.select` (`true` or options: `tests`/`infra`/`ignore` globs,
  `full_at_risk` (default `high`), `max_fraction`, `command` with a `{files}` placeholder;
  default appends the files to `tests.command`). Without it nothing changes (weft-demo untouched).
- Where: `packages/analyzer/src/testselect.ts` (Node, TS parser, no type checker), bundled into
  the sandbox image as `/opt/weft/testselect/weft-testselect.mjs` (stage.mjs) and loaded by
  `weft-job.mjs` in the **rebase** job (ProcessRevision). The **land** job (presubmit before the
  trunk CAS push) never selects: it always runs the full suite and records
  `reason: "land presubmit always runs the full suite"`.
- Selection: writes = the analyzer's write set (`analyze(before, after, path)`) of each changed
  TS/JS file, keyed by top-level symbol (`path#Class.method` → `Class`); a change to imports,
  exports or module-level statements taints the whole module. Graph = per file: top-level
  declarations and the identifiers each references, import/export bindings (named, default,
  namespace, re-export, `export *`, literal `import()`/`require()`), resolved through relative
  paths (`.js`→`.ts`), workspace `package.json` exports (`dist/`→`src/` fallback). Fixed point:
  a tainted symbol taints the declarations that reference it (callers, transitively) and every
  importing binding. A test file is selected when it changed, holds a tainted binding, or
  reaches an opaque import (non-literal dynamic import, `@/`/`~/`/`#` alias).
- Full-suite fallbacks (reason recorded): risk tier ≥ `full_at_risk` (task risk), high-risk
  paths (migrations, auth/security; same list as the evidence heuristic), config/deps/test
  infra (`package.json`, lockfiles, `tsconfig*`, test runner configs, `.weft/**`, `.github/**`,
  wrangler/Dockerfile, plus `infra` globs), a changed file the parser rejects, a changed
  non-code file no module imports (tests may read it at runtime), a changed file in another
  language (`no TS/JS graph`), selector missing or crashing, `max_fraction` exceeded. A
  change no test reaches (docs) runs nothing and passes with `selected: 0`.
- Evidence: `test_selection` row per checkpoint and per presubmit: `mode`, `reason`,
  `selected`/`total`, `files` + `why` per file, `writes`, graph stats, `tests_ms`,
  `select_ms`, `baseline` (latest passing full-suite run in the repo, recorded before this
  one), `saved_ms`, `saved_fraction`. The `test` row also carries `selection`.
- Cache: parse facts keyed by git blob sha (`$WEFT_CACHE_DIR`), so every candidate on one trunk
  sha reuses the trunk's graph. Today each job is a fresh container, so the live run shows
  `cached: 0`; it pays off once sandboxes are kept warm per repo. Parsing 15 files took
  106–132 ms; the whole selection step (ls-tree, diff, parse, analyze) about 0.5 s.
- Live (preview, repo `weft-testselect`, `demo/evidence/testselect-live/run.json`): a
  synthetic suite of 8 node:test files (each ~1.2 s of work so the timing is visible; not a
  real project's CI).

  | step | mode | tests | tests time | note |
  |---|---|---|---|---|
  | A checkpoint, `users.displayName` body | subset | 1/8 | 1.43 s | `reaches ../src/users.ts#displayName` |
  | A land presubmit | full | 8/8 | 11.39 s | always full; landed `101dbaa` |
  | B checkpoint, `money.round2` body | subset | 4/8 | 5.42 s | round2 ← lineTotal ← discount, cartTotal; saved 5.48 s (48%) vs A's presubmit |
  | C checkpoint, `package.json` | full | 8/8 | 11.28 s | `config/deps/test infra changed: package.json` |

  `money.test.ts` (reads `CURRENCY` from the same file as `round2`) was correctly left out of
  B: precision is per symbol, not per file.
- Caveats: the 10-22 wind-down had deleted the preview sandbox, its R2 log bucket and the
  push-event queue. For this run they were re-created (sandbox redeployed, queue + gateway
  consumer restored) and wound down again afterwards. Artifacts did not deliver `pushed`
  events to the re-created queue within 60 s, so the script sent the same
  `cf.artifacts.repo.pushed` envelope to the queue itself (`delivery: queue-fallback` in
  run.json); everything from the queue on was the real pipeline. Selection covers TS/JS only;
  type-only imports count as edges (conservative); property names are over-approximated as
  references.


## Update 2026-10-22 (t_5f9c01c1, CI load: batched landing with bisect)

- Why: one presubmit per change serializes the land queue on the test suite. §6.4 / the B7 note
  already said "batch only in the land queue"; now it does.
- Policy (`RepoConfig.land.batch`, default on: `max` 4, `wait_s` 30; clamped to 16 / 600 s;
  `false` or `max` < 2 = one change per presubmit). The queue head collects the `queued`
  entries behind it in queue order. A lone change never waits and runs the old single
  `land` job unchanged (N = 1 is byte-for-byte the previous path). With company it lingers
  up to `wait_s` for the batch to fill.
- Claim (repo DO, schema v5): `submit_queue.batch` = queue id of the leader. `claimBatch(leader,
  ids)` (journal op `queue_claim`, gateway `POST /system/queue {claim, ids}`) atomically takes
  entries still `queued` and unclaimed, behind the leader, and marks them `landing`. A claimed
  entry's own LandChange workflow keeps polling and returns its leader's outcome (`landed` with
  its own op id and range, or `failed` with the reason); it never runs a land job itself.
  Setting an entry back to `queued` clears `batch`.
- Job `land_batch` (weft-job.mjs, one sandbox run per round, read tokens minted per fork):
  stack each change onto the previous one's result with the layered merge (a change that
  conflicts is dropped from the stack and bounced with its hunks), run the full presubmit
  once on the stacked tip, CAS-push it. On failure, bisect over prefixes of the stack (binary
  search for the shortest failing prefix: ceil(log2 n) more runs), push the passing prefix
  with one CAS push, report the first culprit with its failing run, and mark the changes
  after it `pending`. The workflow bounces the culprit (WCP message with the failing output,
  queue entry `failed`, `land`/`presubmit` evidence `fail`) and runs another round with the
  pending ones, re-stacked without it. Stale trunk retries the round (3 attempts), as before.
  Poll budget scales with 1 + ceil(log2 n).
- Per change, unchanged guarantees: its own `land` event + op (`x_batch: {leader, position,
  size, round}` in the payload), its own `landings` row with `before` = the previous change's
  stacked sha and `after` = its own, its own evidence (`land` pass with `batch` info,
  `presubmit` pass with the run that covered it). RevertOperation reverts `before..after` of
  one op, so one change of a batch reverts alone.
- Metrics: Workers Analytics Engine dataset `weft_land` (`weft_land_preview`), one point per
  round: index repo; blobs `land.batch`, outcome, `#leader`; doubles round size, presubmit
  runs, presubmit runs saved (tested changes − runs: what a one-at-a-time queue would have
  run), bisect steps, landed, culprits, conflicts, round.
- Bisect cost: no failure = 1 run for n changes; one culprit = 1 + ceil(log2 n) runs for the
  round, plus later rounds for the changes after it. Saved can be 0 or negative when a culprit
  sits mid-batch (4 changes, culprit 3rd: 3 + 1 runs = 4, same as one at a time). Trunk that
  is already red blames the first change (same as a single landing).
- Proof: `apps/workflows/test/batch.test.ts` (real git + weft-job.mjs + journaled coordinator):
  4-change batch with one presubmit and chained ranges, followers report the leader's
  outcome; planted failure isolated by bisect (tested prefixes 4 fail, 2 pass, 3 fail), A+B
  pushed, C bounced with the failing output, D re-stacked in round 2; revert one change of a
  batch; stacking conflict dropped and bounced; lone change and `batch: false` use the old
  path; linger. Sequencer: claim atomicity, no stealing, release, journal replay. Gateway:
  the claim route over HTTP → DO, agents refused.
- Live (preview, repo `weft-batch`, `demo/evidence/batch-live/run.json`, AE rows in
  `analytics-engine.json`; synthetic suite of 6 node:test files, ~1.5 s work each, ~12–14 s
  per presubmit run in a standard-1 container):

  | run | queue | presubmit runs | outcome |
  |---|---|---|---|
  | warm-up W (alone) | #1 | 1 (12.3 s) | landed by the old single path |
  | A, C, B, D (queued behind W) | #2 leads #3–#5 | 1 (13.9 s) for 4 | 4 land ops #17–#20, one CAS push, chained ranges; saved 3 runs |
  | warm-up Y (alone) | #6 | 1 (11.7 s) | landed |
  | F, E, H, G (G = planted failure) | #7 leads #8–#10 | 3 (13.5 + 12.6 + 12.7 s) for 4 | tip 4 fail, prefix 2 pass, prefix 3 pass → G isolated; F, E, H landed in one push; G bounced with `round2: 1.2 !== 1.23`; saved 1 run |
  | revert B (one change of the first batch) | | | revert op #47; trunk keeps W, A, C, D, Y, E, F, H; B's file gone |

  Each phase's five landings finished about 100 s after the land requests (the warm-up's own
  presubmit first, then the batch; queue poll interval 10 s).
- Caveats: same preview restore as t_609507d0 (sandbox, its R2 bucket, push queue + gateway
  consumer re-created for the run and wound down again; Artifacts `pushed` events did not
  arrive, the script used the queue fallback). The leader's linger only happens when it
  already has company; changes that arrive while the head is mid-presubmit join the next
  batch. A dead leader workflow leaves its claimed entries `landing` until their own
  workflows time out (1 h at the default poll); they are not re-queued automatically.

## Update 2026-11-20 (t_959cd359, Hermes terminal capture by structure)
- The Hermes adapter no longer relies on parsing a terminal command to find the worktrees it
  can change. Around every `terminal` and `execute_code` call it snapshots the worktrees the call
  names (leading `cd`/`git -C`, workdir, literal paths), every worktree the conversation worked
  in before, and, when the call is opaque (any `$`/backquote expansion, an unparsed directory
  change, `..`, an absolute glob, inline code, `eval`/`xargs`/`source`, an unbalanced quote, a
  word or path bound hit, every `execute_code`), every worktree of every repo the conversation
  works in plus every project whose folder name the call mentions. Bounds make a call opaque;
  they never drop paths. A snapshot keeps a stat signature (ctime included) of every dirty file,
  so a change is detected however many files are dirty; only the before text is bounded.
- Exactly-once attribution: each session publishes capture windows (terminal: between its two
  snapshots of a worktree; edit tools: between the before and after reads of a file) in its
  status file. A change whose ctime falls inside another live session's window is left to that
  session. Two concurrent opaque calls can still both report a change in a worktree neither
  works in.
- Residual: a program that writes into a repo the conversation never touched, without naming
  that repo's folder anywhere in the command, is not captured. Cost: 4-12 worktrees snapshot in
  about 35 ms before and 35 ms after an opaque call (parallel `git status`).

## Update 2026-11-26 (issue #17, conflicts cannot be cleared or bypassed)
- `release` never clears an open error (wcp-v0 §6.5). Before, an agent's release cleared
  `check`- and `push`-origin entries on the released keys. A `check` origin only says the
  coordinator denied the edit, not that the code stayed out of the workspace (an agent can
  rewrite the file from the shell after a denied edit tool call), and a wounded change's
  accepted code is in its workspace. Only an accepted edit touching the key, a landing, a
  transfer/share or a merge clears an entry. A release still gives up the named claims.
- `bye` stays allowed and clears nothing (already true since 2026-10-09); the next `hello`
  of the change gets its open errors redelivered.
- A change is bound to the agent whose `hello` created it: a `hello` naming another agent's
  change is `403 forbidden` (`details.change`) and appends nothing (§3, §8.2). Change ids
  default to `<agent>/<task>` and are guessable, and a joined session would receive the
  change's open errors, owed negotiations and owner notices.
- Adapter escape hatches stay local and visible: the Hermes adapter's retreat after repeated
  gate refusals still records a `release` (reason `abandoned`) and lets the action through,
  and the Claude Code / Codex stop gates still give up after their refusal limit, but the
  errors stay open on the change, in the feed and in the coordinator's gates. The feed's
  squiggles (`packages/feed` `openSquiggles`) follow the same rule: a release clears only
  warnings/infos on accepted records, never an error.
- Scenario `conflict-bypass` (both coordinators and the gateway DO) checks the commit gate
  after each of the three submissions.

## Update 2026-11-26 (t_bc837869, Claude Code subagents in worktrees: #8, #10, #18)
- A Claude Code session runs the hooks of the checkout it was started in; a session in the main
  checkout never runs a joined worktree's `.claude/` hooks, and its subagents work in its cwd.
  Subagent work in a worktree is coordinated by a per-worktree worker: `install-agent --worktree W`
  writes `.claude/agents/weft-worker-<dir>.md` into the orchestrating checkout, whose frontmatter
  hooks run `hook --root W` pinned to the session's coordinator (url, repo, mode). The worktree is
  explicit, so calls without a file path act for it: the worker's Bash `git commit` is gated
  against W's session, and its frontmatter `Stop` (run by Claude Code as `SubagentStop`) is the
  stop gate and then the worker's session end (bye). Each subagent gets its own state and WCP
  session (`session_id` + `agent_id`). Edits in another checkout and Bash commands that do not
  start in W are denied. `hook --by-path` stays for the path-inferred worker (no stop gate).
- Worker hooks never fall back to another checkout's agent: a config that exists but does not
  load is logged with its reason in that checkout's `.weft/log/adapter.log` and the call is not
  coordinated (the agent is told on PreToolUse).
- Bash reconcile is opaque, like the Hermes adapter's: after a worker's Bash call every joined
  checkout the command names anywhere in its text is reconciled as its own agent, instead of
  parsing the shell beyond the leading `cd`/`git -C` that decides whether the command may run.
- Pre-call snapshots are bounded (dropped after 15 min without PostToolUse; at most 8 Bash
  snapshots, 8 MiB), and an Edit running in parallel with a Bash call is submitted once.
- No protocol or coordinator change: the events are the same `edit`/`leave` shapes as before.
- Residual: project subagents' frontmatter hooks run only in a folder trusted in Claude Code's
  trust dialog (`claude -p` is never trusted); headless runs pass the definition through
  `claude --agents` (`install-agent --print-json`).

## Update 2026-11-26 (t_7016c4d3, path routing for Codex, OpenCode, Cursor and Gemini: #11)
- These harnesses have no per-subagent hook layer: one hook config serves a session and the work
  it delegates, which runs in the session's directory. `install --by-path` (opt-in) writes the
  hook command as `hook --by-path --url U --repo R --mode M`, pinned to the coordinator the
  checkout joined. A call whose file lies in ANOTHER joined checkout then acts as that checkout's
  agent. That covers the edited file (Cursor/Gemini/OpenCode edit tools, Cursor `afterFileEdit`),
  each file of an `apply_patch` (Codex, and OpenCode after the fact), and a Bash command's leading
  `cd <dir> &&` / `git -C <dir>`.
- One shared rule: `routeTargets` in `adapters/claude-code/src/config.ts`, called from `Host.load`
  (Cursor, OpenCode, Gemini) and from the Codex hook in place of its own `loadConfig`. It reuses
  `configStarts`' rule (the target's own checkout is the nearest `.git`) and the worker's trust
  rules (pin match, token confined to `.weft/`, parent env overrides dropped). Unlike a Claude
  Code worker, a target outside every other joined checkout falls back to the plain hook rather
  than being refused. The same hook also serves the parent session, so `--by-path` never
  coordinates a call less than the plain hook did. The one exception is a joined checkout whose
  config is broken or unpinned: it is logged there and not coordinated, never reported as the
  parent's agent.
- Codex refuses one patch that writes into two checkouts (each needs its own agent); the Host
  harnesses' edit tools name one file per call. OpenCode routes each file of a patch on its own.
- Not covered: the stop gate and session end stay with the session's checkout. Codex subagents
  share the parent's session id and `SubagentStop` names no worktree. Cursor and Gemini agent
  definitions carry no hooks. A routed worktree's session never gets a SessionStart, so no
  heartbeat loop runs for it: like a Claude Code `--by-path` worker's, it lives while calls arrive
  and the coordinator expires it when they stop (`session_expired`, spec §7.5). Its `pre-commit`
  git hook still gates commits there. Per-harness detail:
  [harness-coverage.md §1a](harness-coverage.md#1a-delegated-work-subagents-child-sessions-background-agents-issue-11).
- No protocol or coordinator change: routed calls submit the same `edit` events, as the routed
  checkout's agent.

## Update 2026-11-26 (issues #5–#7, dependencies on unlanded changes)
- An accepted commit-mode `edit` that relies on code only a neighbor's unlanded change has (it
  calls a function the neighbor added, or the neighbor's new signature; or it writes a symbol
  whose declaration exists only there) gets a coordinator-stamped `depends_on` (wcp-v0 §6.7):
  one `{change, agent, task?, seq, keys}` per neighbor. It is an annotation, computed after the
  verdict: it never accepts or rejects. Both changes writing one symbol is a conflict for claims,
  not reliance; a body-only change is not relied on. The field is optional in the schema
  (backward compatible) and never copied from a draft (a client cannot forge or drop it). The
  events API returns it in list views and full records.
- `weft deps` lists a change's dependencies and whether they hold its landing; `weft deps --pr`
  (and the MCP tool `weft_deps` with `pr`) prints the pull request lines, `Relies on <change>
  (<agent>, task <task>), not yet in main: <symbols>`, from the record only (no GitHub access),
  read from `GET /v1/repos/{repo}/dependencies?change=` (§9.8; agent token of the repo or observe
  scope, like history). The CLI uses the checkout's agent
  token, else the space's viewer key, else the Hermes adapter's shared human token.
- The landing queue holds a change while a recorded dependency is pending: queue entries carry
  `held_by`, the turn goes to the first entry not held (a held change does not block the ones
  behind it), and a batch never takes a held entry. It lands once its dependencies land.
  Mutual dependencies (a cycle, or one merged group) do not hold each other: they would wait
  forever; presubmit decides whether they build. A landing workflow that times out while held
  fails naming the dependencies.
- Abandonment: a system `release` with reason `abandoned` and no keys (the gateway appends one
  on `DELETE /v1/repos/{repo}/changes/{id}`), or the landing of an alternative candidate,
  abandons a change. Its dependents stop being held, and each dependent's owner gets one system
  `message` (logged, so an offline owner sees it on the next hello) naming the change, the
  record and the symbols. An agent's own release is a retreat, not an abandonment.
- One shared module (`packages/protocol/src/deps.ts`) holds the rules for both coordinators;
  scenario `dependencies-hold-landing` runs against the reference, the SqlCoordinator and the
  gateway DO. The DO's RPC method `queue()` is now `landingQueue()`: `queue` is a reserved
  handler name, so `GET /v1/repos/{repo}/system/queue` failed on the DO stub.
## Update 2026-11-26 (issue #18, block mode, claims and conflicts follow-ups)
- A `claim_wait` is a wait, not a conflict: it never opens an error (wcp-v0 §6.5), so a
  requester denied by a firm claim or by `enforcement: block` keeps its stop and commit gates
  open; it works elsewhere, negotiates, or escalates naming the held key (`negotiate.escalate`
  `keys` now count as the conflict, §7.6). Block mode is never weaker than advise this way:
  under advise the same edit is accepted with a warning.
- Under `block` an agent's own claim (its other task's change) never denies its edit; advise
  output is unchanged. Block never refuses a claim: an overlapping claim is accepted with a
  `claim_wait` warning naming the holder (only a firm holder refuses a claim).
- Claim renewal: kept as the claims policy (2026-10-09) defines it, rather than capping every
  claim at its requested `--ttl`: firm claims already have a hard deadline
  (`min(ttl, firm_max_ms)`, never renewed), and soft claims have no requested deadline by
  design (leases of `lease_ms`, renewed only while the agent is active, released at once when
  the change's last session ends, so `bye` releases them). Capping soft leases would drop the
  holds of an agent in the middle of its work. Repos created before the policy keep the old
  renewable TTL until the operator applies it, so old journals replay unchanged.
- `conflicts: continue` owner notices: once per (owner change, editor, symbol, causing record)
  and never for a check (SqlCoordinator table `owner_notices`); the `claim_wait` suggestion no
  longer says to wait under continue. Defaults and parsing of `conflicts`/`enforcement` live in
  one module (`@weft/protocol` `modes.ts`), used by both coordinators, the gateway registry and
  the local demo coordinator. Both modes are stored with the repo config at init, so a journal
  replayed against the stored config reproduces them.
- `.weft/bin/weft negotiate | claim | inbox` act as the agent the checkout's config names (its
  token is that agent's): state files now record the agent and change of their WCP session, the
  command uses this agent's newest session, and refuses (pointing at `--session <id>|new`) when
  the checkout's sessions are another agent's (adapters installed for different agents in one
  checkout). `npx @celador/weft init` installs every harness with one agent id, so it is unchanged.
