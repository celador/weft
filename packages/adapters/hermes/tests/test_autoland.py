"""Auto-land (plugin/weft/land.py + the adapter's HEAD/trunk watch): trunk detection, merge and
fast-forward landings, idempotency, no land for unmerged work, fail-open on gateway errors."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "plugin" / "weft"))
sys.path.insert(0, str(HERE))

import land as L  # noqa: E402
from adapter import Config, Root, WeftAdapter, WeftRouter  # noqa: E402
from test_adapter import FakeClient  # noqa: E402

REPO = "proj"
CHANGE = "hermes-default/t_aaaaaaaa"


def g(cwd, *args) -> str:
    return subprocess.run(["git", "-c", "user.email=t@t", "-c", "user.name=t", *args], cwd=cwd, check=True,
                          capture_output=True, text=True).stdout.strip()


def commit(cwd, name, text="x\n", msg=None) -> str:
    Path(cwd, name).parent.mkdir(parents=True, exist_ok=True)
    Path(cwd, name).write_text(text)
    g(cwd, "add", "-A")
    g(cwd, "commit", "-qm", msg or f"add {name}")
    return g(cwd, "rev-parse", "HEAD")


def new_repo(root: Path, branch: str = "master") -> Path:
    r = root / REPO
    r.mkdir(parents=True)
    g(r, "init", "-q", "-b", branch)
    commit(r, "README.md", "hi\n", "init")
    return r


class FakeGW(L.Gateway):
    """In-memory gateway log: GET events (kind/change filters) + POST system land."""

    def __init__(self, records=None, repo=REPO):
        super().__init__("http://fake", "sys", repo)
        self.log = []
        self.posts = []
        self.fail = None
        for r in records or []:
            self.add(**r)

    def add(self, kind, change=CHANGE, payload=None, status="accepted", ts=None, files=None):
        seq = len(self.log) + 1
        self.log.append({"seq": seq, "kind": kind, "change": change, "status": status, "payload": payload or {},
                         "files": list(files or []),
                         "ts": ts or time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())})
        return seq

    def events(self, start=0, **filters):
        if self.fail:
            raise L.GatewayError(self.fail)
        kinds = set((filters.get("kind") or "").split(",")) - {""}
        return [e for e in self.log if e["seq"] > start and (not kinds or e["kind"] in kinds)], len(self.log)

    def head(self):
        if self.fail:
            raise L.GatewayError(self.fail)
        return len(self.log)

    def land(self, draft):
        self.posts.append(draft)
        if self.fail:
            return 0, {"error": {"code": "transport", "message": self.fail}}
        seq = self.add("land", draft["change"], draft["payload"])
        return 200, {"status": "accepted", "seq": seq, "writes": []}


def work_history(gw: FakeGW, shas, x_work=True, change=CHANGE):
    gw.add("edit", change)
    for s in shas:
        gw.add("checkpoint", change, {"sha": s, "x_work": x_work})


class TmpCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="weft-autoland-")).resolve()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)


class TrunkDetection(TmpCase):
    def test_main(self):
        r = new_repo(self.tmp, "main")
        self.assertEqual(L.detect_trunk(r), "main")
        self.assertEqual(list(L.trunk_tips(r, "main")), ["refs/heads/main"])

    def test_master(self):
        r = new_repo(self.tmp, "master")
        g(r, "branch", "feature")
        self.assertEqual(L.detect_trunk(r), "master")

    def test_custom_default_branch_from_origin_head(self):
        upstream = new_repo(self.tmp / "up", "develop")
        clone = self.tmp / "clone"
        subprocess.run(["git", "clone", "-q", str(upstream), str(clone)], check=True, capture_output=True)
        self.assertEqual(g(clone, "symbolic-ref", "refs/remotes/origin/HEAD"), "refs/remotes/origin/develop")
        g(clone, "branch", "main")  # a stray main must not win over origin/HEAD
        self.assertEqual(L.detect_trunk(clone), "develop")
        tips = L.trunk_tips(clone, "develop")
        self.assertEqual(set(tips), {"refs/heads/develop", "refs/remotes/origin/develop"})

    def test_override_and_none(self):
        r = new_repo(self.tmp, "trunk")
        self.assertIsNone(L.detect_trunk(r))
        self.assertEqual(L.detect_trunk(r, "refs/heads/trunk"), "trunk")
        self.assertEqual(L.trunk_tips(r, None), {})


class Landing(TmpCase):
    def setUp(self):
        super().setUp()
        self.r = new_repo(self.tmp)

    def test_merge_commit(self):
        g(self.r, "checkout", "-qb", "milestone-2")
        s1 = commit(self.r, "a.txt")
        s2 = commit(self.r, "b.txt")
        g(self.r, "checkout", "-q", "master")
        commit(self.r, "other.txt")
        g(self.r, "merge", "-q", "--no-ff", "milestone-2", "-m", "Merge milestone 2")
        m = g(self.r, "rev-parse", "HEAD")
        commit(self.r, "later.txt")
        tip = g(self.r, "rev-parse", "master")
        self.assertEqual(L.landing_commit(self.r, s1, tip), m)
        self.assertEqual(L.landing_commit(self.r, s2, tip), m)

    def test_fast_forward(self):
        g(self.r, "checkout", "-qb", "graphql")
        s1 = commit(self.r, "a.txt")
        s2 = commit(self.r, "b.txt")
        g(self.r, "checkout", "-q", "master")
        g(self.r, "merge", "-q", "--ff-only", "graphql")
        tip = g(self.r, "rev-parse", "master")
        self.assertEqual(L.landing_commit(self.r, s2, tip), s2)
        self.assertEqual(L.landing_commit(self.r, s1, tip), s1)

    def test_unmerged(self):
        g(self.r, "checkout", "-qb", "wip")
        s = commit(self.r, "a.txt")
        self.assertIsNone(L.landing_commit(self.r, s, g(self.r, "rev-parse", "master")))
        self.assertIsNone(L.find_landing(self.r, s, L.trunk_tips(self.r, "master")))

    def test_rebase_then_merge_is_found_by_patch_equivalence(self):
        g(self.r, "checkout", "-qb", "card")
        s = commit(self.r, "a.txt")
        g(self.r, "checkout", "-q", "master")
        commit(self.r, "other.txt")
        g(self.r, "checkout", "-q", "card")
        g(self.r, "rebase", "-q", "master")
        g(self.r, "checkout", "-q", "master")
        g(self.r, "merge", "-q", "--no-ff", "card", "-m", "Merge card")
        m = g(self.r, "rev-parse", "HEAD")
        self.assertIsNone(L.landing_commit(self.r, s, m))  # the original commit is not on trunk
        self.assertEqual(L.find_landing(self.r, s, L.trunk_tips(self.r, "master")), (m, "refs/heads/master"))


class Sweep(TmpCase):
    def setUp(self):
        super().setUp()
        self.r = new_repo(self.tmp)

    def merged_branch(self, ff=False):
        g(self.r, "checkout", "-qb", "milestone-2")
        s = commit(self.r, "a.txt")
        g(self.r, "checkout", "-q", "master")
        if ff:
            g(self.r, "merge", "-q", "--ff-only", "milestone-2")
        else:
            g(self.r, "merge", "-q", "--no-ff", "milestone-2", "-m", "Merge")
        return s, g(self.r, "rev-parse", "master")

    def test_merge_commit_lands_once_with_stable_op_id(self):
        s, m = self.merged_branch()
        gw = FakeGW()
        work_history(gw, [s])
        out = L.sweep(gw, REPO, self.r, state={})
        self.assertEqual([(x["change"], x["result"], x["sha"]) for x in out], [(CHANGE, "landed", m)])
        p = gw.posts[0]
        self.assertEqual(p["payload"], {"sha": m, "op_id": L.op_id(REPO, CHANGE, m), "trunk_ref": "refs/heads/master"})
        self.assertEqual(p["kind"], "land")

    def test_fast_forward_lands_at_the_commit(self):
        s, tip = self.merged_branch(ff=True)
        self.assertEqual(s, tip)
        gw = FakeGW()
        work_history(gw, [s])
        out = L.sweep(gw, REPO, self.r, state={})
        self.assertEqual(out[0]["result"], "landed")
        self.assertEqual(gw.posts[0]["payload"]["sha"], s)

    def test_rerun_and_double_detection_post_nothing_new(self):
        s, m = self.merged_branch()
        gw = FakeGW()
        work_history(gw, [s])
        state = {}
        L.sweep(gw, REPO, self.r, state=state)
        L.sweep(gw, REPO, self.r, state=state)              # cached state (plugin rerun)
        L.sweep(gw, REPO, self.r, state={})                 # fresh state (another detector)
        L.sweep(gw, REPO, self.r, hints={CHANGE: [s]})      # the session's own hint
        self.assertEqual(len(gw.posts), 1)
        # a land posted by someone else at the same landing commit (same op_id) is recognised
        gw2 = FakeGW()
        work_history(gw2, [s])
        gw2.add("edit", CHANGE)
        gw2.add("land", CHANGE, {"sha": m, "op_id": L.op_id(REPO, CHANGE, m)})
        gw2.add("edit", CHANGE)  # work after it, still nothing new on trunk for this commit
        out = L.sweep(gw2, REPO, self.r, state={})
        self.assertEqual(gw2.posts, [])
        self.assertIn("no commit", out[0]["reason"])

    def test_unmerged_change_is_not_landed(self):
        g(self.r, "checkout", "-qb", "wip")
        s = commit(self.r, "a.txt")
        g(self.r, "checkout", "-q", "master")
        gw = FakeGW()
        work_history(gw, [s])
        out = L.sweep(gw, REPO, self.r, state={})
        self.assertEqual(gw.posts, [])
        self.assertEqual(out[0]["result"], "skip")
        self.assertIn("not on trunk", out[0]["reason"])

    def test_session_without_commits_is_not_landed(self):
        # the smoke change: edits, then the session ended (released), never merged
        gw = FakeGW()
        gw.add("join", "hermes-default/adhoc-api_1")
        gw.add("edit", "hermes-default/adhoc-api_1")
        gw.add("release", "hermes-default/adhoc-api_1", {"reason": "session_ended"})
        out = L.sweep(gw, REPO, self.r, state={})
        self.assertEqual(gw.posts, [])
        self.assertEqual(out[0]["reason"], "no commit recorded after its last edit")

    def test_edits_after_the_last_commit_keep_the_change_open(self):
        s, _ = self.merged_branch()
        gw = FakeGW()
        work_history(gw, [s])
        gw.add("edit")  # edited again after its commit: not known to be on trunk
        out = L.sweep(gw, REPO, self.r, state={})
        self.assertEqual(gw.posts, [])
        self.assertEqual(out[0]["reason"], "no commit recorded after its last edit")

    def test_a_change_waiting_for_a_commit_is_reported_once_until_it_has_one(self):
        gw, state = FakeGW(), {}
        gw.add("edit", CHANGE)
        first = L.sweep(gw, REPO, self.r, state=state)
        self.assertEqual([r["reason"] for r in first], ["no commit recorded after its last edit"])
        state = json.loads(json.dumps(state))  # (kept in a file between runs)
        commit(self.r, "other.txt")  # trunk moves: nothing to do with this change
        self.assertEqual(L.sweep(gw, REPO, self.r, state=state), [])
        gw.add("edit", CHANGE)  # more edits, still no commit of its own
        self.assertEqual(L.sweep(gw, REPO, self.r, state=state), [])
        s, _ = self.merged_branch()  # its worktree's HEAD moves: a checkpoint, already on trunk
        gw.add("checkpoint", CHANGE, {"sha": s, "x_work": True})
        self.assertEqual([r["result"] for r in L.sweep(gw, REPO, self.r, state=state)], ["landed"])
        gw.add("edit", CHANGE)  # reopened: a new wait, reported again
        self.assertEqual([r["result"] for r in L.sweep(gw, REPO, self.r, state=state)], ["skip"])
        # a session's own commit (a hint) is looked at whatever the state says
        self.assertEqual(len(L.sweep(gw, REPO, self.r, state=state, hints={CHANGE: [s]})), 1)

    def test_checkout_of_trunk_is_not_work(self):
        # HEAD moved onto trunk by a checkout: x_work false -> never a reason to land
        gw = FakeGW()
        work_history(gw, [g(self.r, "rev-parse", "master")], x_work=False)
        L.sweep(gw, REPO, self.r, state={})
        self.assertEqual(gw.posts, [])

    def test_changes_without_edits_are_not_landed(self):
        s, _ = self.merged_branch()
        gw = FakeGW()
        gw.add("checkpoint", "hermes-default/pm", {"sha": s, "x_work": True})  # the PM's merge session
        self.assertEqual(L.sweep(gw, REPO, self.r, state={}), [])
        self.assertEqual(gw.posts, [])

    def test_legacy_checkpoints_count_only_when_fresh(self):
        s, m = self.merged_branch()
        gw = FakeGW()
        gw.add("edit")
        gw.add("checkpoint", CHANGE, {"sha": s})  # adapter < 0.3: no x_work; commit is fresh
        self.assertEqual(L.sweep(gw, REPO, self.r, state={})[0]["result"], "landed")
        gw2 = FakeGW()
        gw2.add("edit")
        gw2.add("checkpoint", CHANGE, {"sha": s}, ts="2030-01-01T00:00:00Z")  # commit far older
        self.assertEqual(L.sweep(gw2, REPO, self.r, state={})[0]["result"], "skip")

    def test_since_filters_backfill(self):
        s, _ = self.merged_branch()
        gw = FakeGW()
        work_history(gw, [s])
        self.assertEqual(L.sweep(gw, REPO, self.r, since_ts=time.time() + 3600, dry_run=True), [])
        out = L.sweep(gw, REPO, self.r, since_ts=time.time() - 3600, dry_run=True)
        self.assertEqual(out[0]["result"], "would_land")
        self.assertEqual(gw.posts, [])


OTHER = "hermes-default/t_bbbbbbbb"


class SomeoneElsesCommit(TmpCase):
    """hermes-ios 2026-11-29 (seq 4085-4090): t_a125bf68's land_card.sh merged into the shared main
    checkout while two other cards' sessions (whose edits were still uncommitted in their own
    worktrees) had a command running. Both saw that checkout's HEAD move to the new merge commit
    and checkpointed it with x_work: true; land.py then landed both cards at that sha, though
    none of their files were in it."""

    def setUp(self):
        super().setUp()
        self.r = new_repo(self.tmp)
        g(self.r, "checkout", "-qb", "other")
        self.o = commit(self.r, "ios/Other.swift", "other\n")
        g(self.r, "checkout", "-q", "master")
        g(self.r, "merge", "-q", "--no-ff", "other", "-m", "Merge other [t_bbbbbbbb]")
        self.tip = g(self.r, "rev-parse", "master")

    def gw(self):
        gw = FakeGW()
        gw.add("edit", OTHER, files=["ios/Other.swift"])
        gw.add("checkpoint", OTHER, {"sha": self.o, "x_work": True})
        gw.add("edit", CHANGE, files=["ios/Mine.swift"])  # uncommitted in its own worktree
        return gw

    def test_checkpoint_at_trunk_tip_then_the_other_change_lands_there(self):
        # the card's sequence: edit -> checkpoint at the trunk tip with x_work -> another change
        # lands at that sha -> no land for the first change
        gw = self.gw()
        gw.add("checkpoint", CHANGE, {"sha": self.tip, "x_work": True})
        gw.add("land", OTHER, {"sha": self.tip, "op_id": L.op_id(REPO, OTHER, self.tip)})
        out = {r["change"]: r for r in L.sweep(gw, REPO, self.r, state={})}
        self.assertEqual(gw.posts, [])
        self.assertEqual(out[CHANGE]["result"], "skip")
        self.assertIn("touches none of the change's 1 edited file(s)", out[CHANGE]["reason"])
        # the session's own hint for that sha (adapters before this fix sent one) changes nothing
        out = {r["change"]: r for r in L.sweep(gw, REPO, self.r, hints={CHANGE: [self.tip]}, state={})}
        self.assertEqual((gw.posts, out[CHANGE]["result"]), ([], "skip"))

    def test_checkpoint_recorded_after_the_other_change_landed(self):
        # the live order: land #4085 at the merge, then the bogus checkpoint #4086 at the same sha
        gw = self.gw()
        land = [r for r in L.sweep(gw, REPO, self.r, state={}) if r["result"] == "landed"]
        self.assertEqual([(r["change"], r["sha"]) for r in land], [(OTHER, self.tip)])
        gw.add("checkpoint", CHANGE, {"sha": self.tip, "x_work": True})
        out = {r["change"]: r for r in L.sweep(gw, REPO, self.r, state={})}
        self.assertEqual(len(gw.posts), 1)
        self.assertIn("was already on trunk", out[CHANGE]["reason"])

    def test_cached_state_from_before_the_fix_is_refolded(self):
        gw = self.gw()
        gw.add("checkpoint", CHANGE, {"sha": self.tip, "x_work": True})
        gw.add("land", OTHER, {"sha": self.tip, "op_id": L.op_id(REPO, OTHER, self.tip)})
        old = {"url": gw.base, "cursor": len(gw.log), "floor_ts": 123.0, "changes": {}}
        L.summarize(gw.log, old["changes"])
        for s in old["changes"].values():  # a v1 cache: no file lists, no repo-wide lands
            s.pop("files")
        L.sweep(gw, REPO, self.r, state=old)
        self.assertEqual(gw.posts, [])
        self.assertEqual((old["v"], old["floor_ts"]), (L.STATE_VERSION, 123.0))
        self.assertEqual(old["changes"][CHANGE]["files"], {"ios/Mine.swift": 3})

    def test_its_real_commit_still_lands_and_a_bogus_newer_one_is_passed_over(self):
        gw = self.gw()
        g(self.r, "checkout", "-qb", "mine", "master~1")
        mine = commit(self.r, "ios/Mine.swift", "mine\n")
        gw.add("checkpoint", CHANGE, {"sha": mine, "x_work": True})
        gw.add("checkpoint", CHANGE, {"sha": self.tip, "x_work": True})  # someone else's, newer
        g(self.r, "checkout", "-q", "master")
        g(self.r, "merge", "-q", "--no-ff", "mine", "-m", "Merge mine")
        m = g(self.r, "rev-parse", "master")
        out = {r["change"]: r for r in L.sweep(gw, REPO, self.r, state={})}
        self.assertEqual((out[CHANGE]["result"], out[CHANGE]["sha"]), ("landed", m))
        self.assertEqual(out[OTHER]["sha"], self.tip)

    def test_a_shared_commit_lands_both_changes(self):
        # two sessions in one worktree, one commit holding both changes' files, fast-forwarded
        g(self.r, "checkout", "-qb", "pair")
        both = self.tmp / REPO / "ios"
        (both / "Mine.swift").write_text("mine\n")
        (both / "Other.swift").write_text("both\n")
        g(self.r, "add", "-A")
        g(self.r, "commit", "-qm", "pair work")
        pair = g(self.r, "rev-parse", "HEAD")
        g(self.r, "checkout", "-q", "master")
        g(self.r, "merge", "-q", "--ff-only", "pair")
        gw = FakeGW()
        gw.add("land", "hermes-default/t_cccccccc", {"sha": self.tip})  # an earlier land on trunk
        gw.add("edit", CHANGE, files=["ios/Mine.swift"])
        gw.add("edit", OTHER, files=["ios/Other.swift"])
        gw.add("checkpoint", CHANGE, {"sha": pair, "x_work": True})
        gw.add("checkpoint", OTHER, {"sha": pair, "x_work": True})
        out = {r["change"]: r for r in L.sweep(gw, REPO, self.r, state={})}
        self.assertEqual([out[c]["result"] for c in (CHANGE, OTHER)], ["landed", "landed"])
        self.assertEqual({p["payload"]["sha"] for p in gw.posts}, {pair})

    def test_paths_match_across_a_root_prefix(self):
        self.assertTrue(L.paths_overlap(["ios/A.swift"], ["app/ios/A.swift"]))
        self.assertTrue(L.paths_overlap(["app/ios/A.swift"], ["ios/A.swift"]))
        self.assertFalse(L.paths_overlap(["ios/A.swift"], ["ios/AA.swift", "A.swift/x"]))


class RunAutoFailOpen(TmpCase):
    def setUp(self):
        super().setUp()
        self.r = new_repo(self.tmp)
        g(self.r, "checkout", "-qb", "b")
        self.s = commit(self.r, "a.txt")
        g(self.r, "checkout", "-q", "master")
        g(self.r, "merge", "-q", "--no-ff", "b", "-m", "Merge b")
        self.cfg = {"url": "http://fake", "land_tokens": {REPO: {"url": "http://fake", "token": "sys"}}}
        self.cache = self.tmp / "cache"
        self.logs = []

    def run_auto(self, gw, hints=None):
        orig = L.Gateway
        L.Gateway = lambda *a, **k: gw  # type: ignore[assignment]
        try:
            return L.run_auto(REPO, str(self.r), dict(hints or {}), cfg=self.cfg, base=self.cache,
                              log=self.logs.append, sleep=lambda s: None)
        finally:
            L.Gateway = orig  # type: ignore[assignment]

    def test_gateway_outage_fails_open_and_retries_from_pending(self):
        gw = FakeGW()
        gw.add("edit")  # the checkpoint never reached the gateway: only the session's hint has it
        gw.fail = "connection refused"
        code, _ = self.run_auto(gw, {CHANGE: [self.s]})
        self.assertEqual(code, 1)
        pend = json.loads(L.pending_path(REPO, self.cache).read_text())
        self.assertEqual(pend["hints"], {CHANGE: [self.s]})
        self.assertEqual(self.logs[-1]["result"], "deferred")
        gw.fail = None
        code, results = self.run_auto(gw)  # next opportunity: no hints passed, pending supplies them
        self.assertEqual(code, 0)
        self.assertEqual([r["result"] for r in results], ["landed"])
        self.assertFalse(L.pending_path(REPO, self.cache).exists())
        self.assertEqual(len(gw.posts), 1)  # the outage run never got to post
        self.assertEqual(sum(1 for e in gw.log if e["kind"] == "land"), 1)

    def test_auto_mode_leaves_the_old_backlog_to_the_reviewed_backfill(self):
        gw = FakeGW()
        gw.add("edit", ts="2026-01-01T00:00:00.000Z")  # unlanded since long before auto-land existed
        gw.add("checkpoint", CHANGE, {"sha": self.s, "x_work": True}, ts="2026-01-01T00:00:01.000Z")
        code, results = self.run_auto(gw)
        self.assertEqual((code, results, gw.posts), (0, [], []))
        state = json.loads(L.state_path(REPO, self.cache).read_text())
        self.assertGreater(state["floor_ts"], time.time() - L.AUTO_LOOKBACK_S - 60)
        self.assertEqual(L.sweep(gw, REPO, self.r, dry_run=True)[0]["result"], "would_land")  # --all-repos
        code, results = self.run_auto(gw, {CHANGE: [self.s]})  # ...a live session's own commit still lands
        self.assertEqual([r["result"] for r in results], ["landed"])

    def test_no_land_token_is_a_logged_skip(self):
        self.cfg = {"url": "http://fake"}
        code, results = self.run_auto(FakeGW())
        self.assertEqual((code, results), (0, []))
        self.assertIn("no land token", self.logs[-1]["reason"])

    def test_concurrent_runs_are_serialised(self):
        with L.RepoLock(REPO, self.cache):
            with self.assertRaises(TimeoutError):
                with L.RepoLock(REPO, self.cache, wait_s=0.3):
                    pass


class AdapterWatch(TmpCase):
    """The plugin side: checkpoints for HEAD moves wherever the command ran, land on trunk move."""

    def setUp(self):
        super().setUp()
        self.r = new_repo(self.tmp)
        self.scratch = self.tmp / "scratch"
        self.scratch.mkdir()
        os.environ["HERMES_KANBAN_WORKSPACE"] = str(self.scratch)  # like a scratch kanban card
        os.environ["HERMES_KANBAN_TASK"] = "t_aaaaaaaa"
        self.cfg = Config(url="http://fake", repo=REPO, token="t", agent="hermes-default", profile="default",
                          roots=[Root(str(self.r), "", REPO)], analyzer=None, log_path=self.tmp / "default.log",
                          auto_land=True)
        self.client = FakeClient()
        self.spawned = []
        self.router = WeftRouter(self.cfg, client_factory=lambda c: self.client, heartbeat=False)

    def tearDown(self):
        os.environ.pop("HERMES_KANBAN_TASK", None)
        os.environ.pop("HERMES_KANBAN_WORKSPACE", None)
        self.router.close()
        super().tearDown()

    def adapter(self) -> WeftAdapter:
        a = self.router.adapter_for(REPO)
        a.spawner = self.spawned.append
        return a

    def edit(self, name, text, cid):
        path = self.r / name
        args = {"path": str(path), "content": text}
        self.router.pre_tool_call(tool_name="write_file", args=args, tool_call_id=cid)
        path.write_text(text)
        self.router.post_tool_call(tool_name="write_file", args=args, tool_call_id=cid)

    def shell(self, command, cid, run):
        args = {"command": command, "workdir": str(self.scratch)}  # out of scope: cd's into the repo
        self.assertIsNone(self.router.pre_tool_call(tool_name="terminal", args=args, tool_call_id=cid))
        run()
        self.router.post_tool_call(tool_name="terminal", args=args, tool_call_id=cid)
        self.assertTrue(self.router.flush(5.0))  # advise repo: checkpoints + land check run deferred

    def checkpoints(self):
        return [c[3] for c in self.client.submits("commit") if c[3]["kind"] == "checkpoint"]

    def test_cd_commit_and_merge_from_a_scratch_dir(self):
        self.adapter()
        g(self.r, "checkout", "-qb", "milestone-2")
        self.edit("a.txt", "work\n", "e1")
        self.shell(f"cd {self.r} && git add -A && git commit -m work", "t1",
                   lambda: (g(self.r, "add", "-A"), g(self.r, "commit", "-qm", "work")))
        s = g(self.r, "rev-parse", "HEAD")
        cps = self.checkpoints()
        self.assertEqual([c["payload"] for c in cps], [{"sha": s, "x_work": True}])
        self.assertEqual(self.spawned, [], "trunk did not move: no land check yet")
        self.shell(f"cd {self.r} && git checkout master", "t2", lambda: g(self.r, "checkout", "-q", "master"))
        self.assertFalse(self.checkpoints()[-1]["payload"]["x_work"], "a checkout of trunk is not work")
        self.shell(f"cd {self.r} && git merge --no-ff milestone-2", "t3",
                   lambda: g(self.r, "merge", "-q", "--no-ff", "milestone-2", "-m", "Merge"))
        self.assertEqual(len(self.spawned), 1)
        args = self.spawned[0]
        self.assertIn("--auto", args)
        self.assertEqual(args[args.index("--repo") + 1], REPO)
        self.assertIn(f"hermes-default/t_aaaaaaaa={s}", args)
        self.assertTrue(args[args.index("--git-dir") + 1].endswith(REPO))
        self.assertNotIn("sys", args, "the plugin never handles the land token")

    def test_another_process_merging_in_a_watched_checkout_is_not_this_sessions_work(self):
        # hermes-ios 2026-11-29: a card's land_card.sh merged into the shared main checkout while
        # this session (its own edits still uncommitted) had a command running there
        g(self.r, "checkout", "-qb", "other")
        commit(self.r, "other.txt")
        g(self.r, "checkout", "-q", "master")
        self.adapter()
        self.edit("a.txt", "work\n", "e1")  # uncommitted
        self.shell(f"cd {self.r} && sleep 1", "t1",
                   lambda: g(self.r, "merge", "-q", "--no-ff", "other", "-m", "Merge other [t_bbbbbbbb]"))
        tip = g(self.r, "rev-parse", "master")
        self.assertEqual([c["payload"] for c in self.checkpoints()], [{"sha": tip, "x_work": False}])
        self.assertEqual(self.adapter().work_shas, [])
        self.assertTrue(self.spawned, "trunk moved: the land check still runs")
        self.assertFalse(any(a.startswith("hermes-default/t_aaaaaaaa=") for a in self.spawned[-1]))
        self.assertIn("touching none of this change's edited files", (self.tmp / "default.log").read_text())
        # ...and this session's own commit of its file in the same checkout still is
        self.shell(f"cd {self.r} && git commit -am work", "t2",
                   lambda: (g(self.r, "add", "-A"), g(self.r, "commit", "-qm", "work")))
        own = g(self.r, "rev-parse", "HEAD")
        self.assertEqual(self.checkpoints()[-1]["payload"], {"sha": own, "x_work": True})

    # -- t_6532575a: a worktree the session only names is not its own ---------------------------

    def worktree(self, name):
        wt = self.r / ".worktrees" / name
        g(self.r, "worktree", "add", "-q", "-b", f"wt/{name}", str(wt))
        return wt

    def test_cd_edit_and_commit_from_a_scratch_dir_without_edit_tools(self):
        # lawnstarter: a scratch-dir worker that edits and commits in a repo from the terminal
        # alone still works there (checkpoint x_work, then the repo is its own)
        a = self.adapter()
        g(self.r, "checkout", "-qb", "milestone-2")
        self.shell(f"cd {self.r} && echo work > a.txt && git add -A && git commit -m work", "t1",
                   lambda: ((self.r / "a.txt").write_text("work\n"), g(self.r, "add", "-A"),
                            g(self.r, "commit", "-qm", "work")))
        s = g(self.r, "rev-parse", "HEAD")
        self.assertEqual([c["payload"] for c in self.checkpoints()], [{"sha": s, "x_work": True}])
        self.assertIn(str(self.r), a.worktrees)
        self.shell("git checkout master && git merge --no-ff milestone-2", "t2",
                   lambda: (g(self.r, "checkout", "-q", "master"),
                            g(self.r, "merge", "-q", "--no-ff", "milestone-2", "-m", "Merge")))
        self.assertIn(f"hermes-default/t_aaaaaaaa={s}", self.spawned[-1])

    def test_a_named_sibling_worktree_is_not_watched_or_checkpointed(self):
        own, sib = self.worktree("t_aaaaaaaa"), self.worktree("t_bbbbbbbb")
        os.environ["HERMES_KANBAN_WORKSPACE"] = str(own)
        a = self.adapter()
        self.assertEqual(list(a.worktrees), [str(own)])
        # reads the sibling's diff and the main checkout (the kanban-worker skill says to)
        self.shell(f"git -C {sib} log --oneline -3", "t1", lambda: None)
        self.shell(f"ls {self.r}/README.md && cd {self.r} && git log -1", "t2", lambda: None)
        self.assertEqual(list(a.worktrees), [str(own)], "naming a worktree does not make it the session's")
        # the sibling commits while this session runs a build; another card merges into main
        self.shell("sleep 0", "t3", lambda: commit(sib, "b.txt", msg="b [t_bbbbbbbb]"))
        g(self.r, "merge", "-q", "--no-ff", "wt/t_bbbbbbbb", "-m", "Merge t_bbbbbbbb")
        self.shell(f"git -C {sib} status && git -C {self.r} log -1", "t4",
                   lambda: commit(sib, "b2.txt", msg="b2 [t_bbbbbbbb]"))
        self.assertEqual(self.checkpoints(), [], "no HEAD move of a worktree it only read is its checkpoint")
        self.assertEqual(a.work_shas, [])
        # its own commit in its own worktree still is
        self.shell(f"cd {own} && echo work > a.txt && git add -A && git commit -m mine", "t5",
                   lambda: ((own / "a.txt").write_text("work\n"), g(own, "add", "-A"), g(own, "commit", "-qm", "mine")))
        mine = g(own, "rev-parse", "HEAD")
        self.assertEqual([c["payload"] for c in self.checkpoints()], [{"sha": mine, "x_work": True}])

    def test_a_merge_in_a_named_checkout_by_another_process_is_not_checkpointed(self):
        # hermes-ios #4043: a session that once ran `cd <main checkout> && ...` checkpointed the
        # merges other cards made there for itself
        own = self.worktree("t_aaaaaaaa")
        os.environ["HERMES_KANBAN_WORKSPACE"] = str(own)
        self.adapter()
        self.edit(".worktrees/t_aaaaaaaa/a.txt", "work\n", "e1")
        g(self.r, "checkout", "-qb", "other")
        commit(self.r, "a.txt", "theirs\n", "theirs touches the same file [t_bbbbbbbb]")
        g(self.r, "checkout", "-q", "master")
        self.shell(f"cd {self.r} && git log --oneline -3", "t1", lambda: None)
        self.shell(f"cd {self.r} && git status", "t2",
                   lambda: g(self.r, "merge", "-q", "--no-ff", "other", "-m", "Merge other [t_bbbbbbbb]"))
        self.assertEqual(self.checkpoints(), [])
        self.assertTrue(self.spawned, "trunk moved: the land check still runs")
        self.assertFalse(any(x.startswith("hermes-default/t_aaaaaaaa=") for x in self.spawned[-1]))

    def test_a_live_sibling_cards_workspace_is_never_checkpointed(self):
        # hermes-ios #4083: t_d647d617's worktree had become t_a125bf68's through a wrong capture,
        # and its WIP commit was checkpointed as t_a125bf68's work
        own, sib = self.worktree("t_aaaaaaaa"), self.worktree("t_bbbbbbbb")
        os.environ["HERMES_KANBAN_WORKSPACE"] = str(own)
        a = self.adapter()
        self.edit(".worktrees/t_bbbbbbbb/a.txt", "edited there\n", "e1")  # an edit tool: its worktree now
        self.assertIn(str(sib), a.worktrees)
        status_dir = self.tmp / "status"
        status_dir.mkdir(exist_ok=True)
        (status_dir / "sibling-1.json").write_text(json.dumps({
            "v": 1, "pid": os.getppid(), "change": "hermes-default/t_bbbbbbbb", "ended": False,
            "workspace": str(sib), "worktrees": {}}))
        a._owners = None
        self.shell("sleep 0", "t1", lambda: (g(sib, "add", "-A"), g(sib, "commit", "-qm", "wip [t_bbbbbbbb]")))
        self.assertEqual(self.checkpoints(), [])
        self.assertIn("whose kanban workspace it is (no checkpoint)", (self.tmp / "default.log").read_text())
        # a commit this session's own command makes there is still its own
        (sib / "a.txt").write_text("edited there again\n")
        self.shell(f"git -C {sib} commit -qam mine", "t2", lambda: g(sib, "commit", "-qam", "mine"))
        self.assertEqual([c["payload"] for c in self.checkpoints()],
                         [{"sha": g(sib, "rev-parse", "HEAD"), "x_work": True}])

    def test_a_kanban_workspace_lookup_that_fails_is_fail_open(self):
        os.environ["HERMES_KANBAN_WORKSPACE"] = str(self.r)

        class BadScope:
            def __getattr__(self, name):
                raise AttributeError(name)
        a = WeftAdapter(self.cfg, client=FakeClient(), analyzer=object(), heartbeat=False,  # type: ignore[arg-type]
                        scope=BadScope())  # type: ignore[arg-type]
        self.assertIsNone(a.home)
        self.assertEqual(a.workspace, str(self.r))
        a.close(close_analyzer=False)

    def test_trunk_moved_by_another_process_triggers_a_check(self):
        self.adapter()
        self.edit("a.txt", "work\n", "e1")
        self.shell("ls", "t1", lambda: None)
        commit(self.r, "pm.txt")  # someone else commits on master between two tool calls
        self.shell("ls", "t2", lambda: None)
        self.assertEqual(len(self.spawned), 1)

    def test_merge_made_while_no_session_watched_is_noticed_on_first_look(self):
        old_tip = g(self.r, "rev-parse", "master")
        state = L.state_path(REPO, self.tmp)  # cache dir = log_path.parent
        state.parent.mkdir(parents=True, exist_ok=True)
        state.write_text(json.dumps({"swept_tips": {"refs/heads/master": old_tip}}))
        commit(self.r, "by-hand.txt")  # a human merged/committed with no Hermes session around
        self.adapter()
        self.edit("a.txt", "work\n", "e1")
        self.shell("ls", "t1", lambda: None)
        self.assertEqual(len(self.spawned), 1)

    def test_kanban_completion_triggers_a_check(self):
        self.adapter()
        self.edit("a.txt", "work\n", "e1")
        self.router.pre_tool_call(tool_name="kanban_complete", args={}, tool_call_id="k1")
        self.assertEqual(len(self.spawned), 1)

    def test_spawn_failure_fails_open(self):
        a = self.adapter()

        def boom(_args):
            raise OSError("fork failed")
        a.spawner = boom
        self.edit("a.txt", "work\n", "e1")
        self.shell("git commit", "t1", lambda: (g(self.r, "add", "-A"), g(self.r, "commit", "-qm", "c")))
        self.assertIsNone(self.router.pre_tool_call(tool_name="kanban_complete", args={}, tool_call_id="k1"))
        self.assertIn("auto-land spawn failed open", (self.tmp / "default.log").read_text())

    def test_gateway_down_still_hints_the_commit(self):
        a = self.adapter()
        self.edit("a.txt", "work\n", "e1")

        def down(*_a, **_k):
            from wcp import WcpError
            raise WcpError("transport", "connection refused")
        self.client.submit = down  # type: ignore[assignment]
        g(self.r, "checkout", "-qb", "b")
        self.shell("git commit", "t1", lambda: (g(self.r, "add", "-A"), g(self.r, "commit", "-qm", "c")))
        s = g(self.r, "rev-parse", "HEAD")
        self.shell("git checkout master && git merge b", "t2",
                   lambda: (g(self.r, "checkout", "-q", "master"), g(self.r, "merge", "-q", "--no-ff", "b", "-m", "M")))
        self.assertEqual(a.work_shas[0], s)
        self.assertIn(f"hermes-default/t_aaaaaaaa={s}", self.spawned[-1])

    def test_auto_land_off_spawns_nothing(self):
        self.cfg.auto_land = False
        self.router = WeftRouter(self.cfg, client_factory=lambda c: self.client, heartbeat=False)
        self.adapter()
        self.edit("a.txt", "work\n", "e1")
        commit(self.r, "pm.txt")
        self.shell("ls", "t1", lambda: None)
        self.router.pre_tool_call(tool_name="kanban_complete", args={}, tool_call_id="k1")
        self.assertEqual(self.spawned, [])


if __name__ == "__main__":
    unittest.main()
