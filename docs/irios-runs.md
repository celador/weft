# Irios Cloud runs on Cloudflare Weft

How Irios Cloud (otto-cloud) uses production `weft-gateway` + `weft-workflows` for its cloud runs: claims while a run
edits, checks on every push, and the landing gate for `landByPush`. No Mac in the loop.

Source: `apps/gateway/src/irios.ts` (API), `apps/gateway/src/artifacts.ts` (namespace routing, queue consumer),
`apps/workflows/src/artifacts-ns.ts` (token minting per namespace), `packages/sequencer` `claimStatus`.
Design on the otto-cloud side: `otto-cloud/docs/RUNS.md` §4, `docs/TASKS.md` §5.

## Names

| Thing | Name |
|---|---|
| Artifacts namespace | `irios` (binding `IRIOS_ARTIFACTS` on both Workers; `weft` stays on `ARTIFACTS`) |
| Project (Artifacts repo) = Weft repo | `<tenant>.<project>` |
| Weft agent for all of a tenant's runs | `<tenant>-runs` |
| Weft change (one per task) | `<tenant>-runs/<task>` |
| Run fork | `<tenant>.weft-<project>-<run id>` (otto-cloud's), default `<tenant>.weft-<project>-<task>` |
| Run branch on the fork (the revisions Weft checks) | `wt/<task>` (override with `branch`) |
| Queue | `weft-artifacts-events` (id `570c4108375b472d929ce459b8eea6b7`), consumer `weft-gateway` |

A push to the run branch → per-fork event subscription → queue → `checkpoint` in the repo log + `revisions` row →
`ProcessRevision` (weft-workflows) rebases it onto trunk in `weft-sandbox` and records the trunk sha (`onto_sha`) and
the rebased commit (pushed to the fork's `refs/heads/weft/rebased` when it differs). Pushes to other refs of the fork
(the frozen copy on `main`, `weft/*`) are ignored.

## Auth

Every route takes `Authorization: Bearer <token>`: a gateway token with scope `system` covering the repo. otto-cloud's
token (principal `irios-cloud`, repos `"*"`) is in `~/.config/weft/prod-irios-cloud-token` (mode 600; never print it).
Mint another with `POST /v1/admin/tokens {"principal":"irios-cloud","scopes":["system"],"repos":"*"}` (admin token:
`~/.config/weft/prod-admin-token`).

Over a service binding: `[[services]] binding = "WEFT_GATEWAY", service = "weft-gateway"` and
`env.WEFT_GATEWAY.fetch("https://weft-gateway.elier.ai/v1/irios/...", {headers: {authorization: ...}})`. Over the
internet: `https://weft-gateway.elier.ai` (send a browser-like `User-Agent` from Python urllib, or Cloudflare's bot
rules answer 403).

## API

All bodies JSON; errors are WCP errors `{type:"error", error:{code, message}}` (400 invalid_message, 401, 403
forbidden, 404 not_found/repo_not_found, 422 invalid_reference, 503 unavailable).

### `POST /v1/irios/runs` — ensure project + change

```json
{"tenant":"john-kathryn","project":"otto-cloud","task":"t_15e7d81c",
 "fork":"john-kathryn.weft-otto-cloud-t_15e7d81c-r1",   // optional; must start with "<tenant>."
 "branch":"wt/t_15e7d81c",                              // optional
 "priority":0, "title":"…", "rotate_agent_token":false}  // optional
```

Idempotent. Creates what is missing: the Weft repo (Registry + coordinator), the trunk binding (namespace `irios`;
404 if the Artifacts project does not exist), the change on the fork (the fork is adopted, or forked from the project
when it does not exist; a different `fork`/`branch` moves the change to it and re-subscribes), the fork's push
subscription, the change registered for `<tenant>-runs` with `priority` (its WCP seniority; only the first call sets
it), and, the first time per repo (or with `rotate_agent_token`), the `<tenant>-runs` agent token.

201 when the repo or change was created, else 200:

```json
{"type":"irios.run","namespace":"irios","repo":"john-kathryn.otto-cloud","change":"john-kathryn-runs/t_15e7d81c",
 "agent":"john-kathryn-runs","task":"t_15e7d81c","status":"open","branch":"wt/t_15e7d81c",
 "trunk":{"name":"john-kathryn.otto-cloud","remote":"https://…/git/irios/john-kathryn.otto-cloud.git","default_branch":"main"},
 "fork":{"namespace":"irios","name":"…","remote":"…","default_branch":"wt/t_15e7d81c"},
 "subscription":{"status":"active","id":"…"},       // pending = no WEFT_CF_API_TOKEN on the gateway; failed = see error
 "trailers":{"Change-Id":"john-kathryn-runs/t_15e7d81c","Task-Id":"t_15e7d81c","Agent-Id":"john-kathryn-runs"},
 "agent_token":{"plaintext":"…","id":"tok_…"},       // only when issued; else "agent_token_id"
 "created":{"repo":true,"trunk":true,"change":true,"fork":false,"registered":true}}
```

The run container's Weft adapter uses `gateway_url = https://weft-gateway.elier.ai`, `repo = <tenant>.<project>`,
the agent token, and `hello` with agent `<tenant>-runs`, change `<tenant>-runs/<task>`, `task.priority`.
Refused: a non-open change (422), a project bound to another namespace (403), a fork outside the tenant prefix (403).

### `GET /v1/irios/runs/status?tenant=&project=&task=`

The change (as above), the newest revision `{sha, status: recorded|queued|processing|processed|conflict|failed|superseded,
onto_sha, rebased_sha, layer, workflow_id, processed_at, tests?}` and `claims`:

```json
{"type":"claim.status","known":true,"state":"claim_wait","policy":"wound-wait",
 "claims":[{"key":"src/x.ts#f","firm":false,"source":"edit","seq":12,"expires_at":"…"}],
 "waits":[{"key":"src/x.ts#f","change":"john-kathryn-runs/t_other","agent":"…","outcome":"wait","firm":false,"seq":9,"expires_at":"…"}],
 "contended":[], "open_errors":[], "held_by":[]}
```

`state` (first that applies): `landed`, `blocked` (open Weft errors), `claim_wait` / `claim_die` (a senior change
holds a key this change needs: park the task in `scheduled` and requeue when that change lands or releases),
`held` (relies on an unlanded change), `claim_contended` (this change is senior; the holder must yield), `clear`,
`unknown` (never registered).

### `POST /v1/irios/runs/land-ok` — the landing gate

`{"tenant","project","task","sha"?}` (`sha` = the run branch head the container pushed; optional) →

```json
{"type":"irios.land_ok","allow":true,"reason":"ok","repo":"…","change":"…",
 "trunkSha":"<40 hex>",          // --force-with-lease=main:<trunkSha>
 "sha":"<40 hex>",               // the commit to push to main
 "ref":"refs/heads/wt/<task>",   // fork ref holding sha (refs/heads/weft/rebased when ProcessRevision rebased)
 "claims":{…}}
```

`allow:false` reasons: `unknown_change`, `not_open`, `no_revision` (no push event yet), `stale_revision` (Weft's newest
revision is not `sha`: wait for the event or push again), `processing` (retry in a few seconds), `conflict`, `failed`,
`tests_failed`, `blocked`, `claim_wait`, `claim_die`, `held`. `detail` says it in words; for `failed` and `conflict` it
ends with the error ProcessRevision recorded, when there is one (redacted, at most 500 characters). Only on `allow:true` does otto-cloud mint the 5-minute
project write token; the container then runs
`git fetch <fork> <ref> && git push --force-with-lease=main:<trunkSha> <project remote> <sha>:refs/heads/main`.
A stale lease (`rejected (stale info)` / `fetch first`) means trunk moved: rebase, push the run branch again, ask again.

### `POST /v1/irios/runs/push` — queue fallback

`{"tenant","project","task","sha","before"?,"subject"?}`: report a run-branch push the queue has not delivered. Same
path as the event (checkpoint, revision, ProcessRevision), idempotent per (change, sha); 201 `recorded`, 200
`duplicate`. Measured live (2026-12-03): pushes made 2 s and 32 s after the fork's subscription was created were never
delivered; pushes 5-8 min later arrived in 2.4-5.3 s (branch creation and updates alike). So call `ensure` when the run
starts (minutes before its first push), and if `land-ok` still says `no_revision` (or `stale_revision` for the sha you
pushed) ~60 s after the push, report it here.

Live proof timings (throwaway `john-kathryn.weft-smoke-test`, deleted afterwards): queue-delivered push → revision
recorded 5.3 s → ProcessRevision done (sandbox rebase, cold container) 26.8 s → land-ok `allow` 27.5 s → landByPush +
`landed` 32 s. With the fallback (event not yet deliverable): reported at 64 s, processed 13.4 s later.

### `POST /v1/irios/runs/landed`

`{"tenant","project","task","sha":"<new main>","before":"<trunkSha>","note"?}` after the push succeeded. Logs WCP
`land` (claims released, op log), a `landings` row, marks the change/task landed and drops the fork's subscription
(the fork stays; otto-cloud deletes it after 7 days). Repeating it answers 200 `duplicate:true`.

### After landing: GitHub

A landing moves only the Artifacts project's `main` (`<tenant>.<project>`); Weft itself never pushes anywhere else.
When a repo's source of truth stays on GitHub, the operator mirrors it: otto-cloud's `scripts/project-sync` (run from the
operator's Mac) fast-forwards the GitHub branch to the landed `main` within about 5 minutes, fast-forwards Artifacts when
GitHub moved, makes one merge commit when both moved, and never force-pushes either side.
So GitHub CI (the Gate) runs after that sync, not at land time.

### `DELETE /v1/irios/runs?tenant=&project=&task=[&delete_fork=1]`

Abandon: unsubscribe, system `release` (abandoned) in the coordinator, change `abandoned`. The fork is kept unless
`delete_fork=1`.

## Operations

- Secrets on `weft-gateway`: `WEFT_ADMIN_TOKEN` (`~/.config/weft/prod-admin-token`), `WEFT_CF_API_TOKEN` (Cloudflare API
  token that can create Queues event subscriptions; without it new forks stay `subscription: pending` and nothing they
  push reaches Weft). Reconcile a pending fork by hand: create the subscription with any token that can
  (`POST /accounts/<id>/event_subscriptions/subscriptions {name, enabled, source:{type:"artifacts.repo",namespace:"irios",repo_name:<fork>}, destination:{type:"queues.queue",queue_id:"570c4108375b472d929ce459b8eea6b7"}, events:["pushed"]}`),
  then `POST /v1/admin/artifacts/subscriptions {change, subscription_id}`.
- Secrets on `weft-workflows`: `WEFT_SYSTEM_TOKEN` (`~/.config/weft/prod-workflows-system-token`), `WEFT_WORKFLOWS_TOKEN`
  (`~/.config/weft/prod-workflows-token`). `weft-sandbox` (prod) runs the git jobs.
- Preview (`weft-gateway-preview`) has no `IRIOS_ARTIFACTS`: `/v1/irios/*` answers 503 there.
- Evidence previews/screenshots are not wired for `irios` repos (weft-previews reads its own namespace); the preview
  step records `fail` and the revision is still processed.
