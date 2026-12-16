"""The terminal capture and both tool hooks have a wall-clock budget.

Hermes fails ``pre_tool_call`` CLOSED when the hook runs past 30 s, then suppresses the callback
for a minute (every tool call of every session errors). The opaque-call rule snapshots every
worktree of a repo, so on a loaded Mac with dozens of worktrees the capture used to pass 30 s.
Now: ``named`` / ``own`` worktrees are captured first and always; ``wide`` ones are best effort
within ``capture_budget_s`` (the rest is dropped from the plan and logged once); every git /
network wait inside a hook is clamped to ``hook_budget_s``; an idle wide worktree whose HEAD and
index did not change since it was last seen clean costs a stat, not a ``git status``.

Run: python3 -m unittest discover -s tests -v   (from packages/adapters/hermes)
"""

from __future__ import annotations

import os
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "installer"))
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "plugin"))

from test_adapter import FakeClient, git  # noqa: E402
from test_multirepo import Workspace  # noqa: E402
from weft import adapter as weft_adapter  # noqa: E402
from weft import standalone  # noqa: E402
from weft.adapter import WeftRouter  # noqa: E402
from weft.wcp import CircuitBreaker, WcpClient, WcpError, hook_budget, hook_left  # noqa: E402


OPQ = "echo $X alpha"  # opaque (a variable) and names the project: every alpha worktree is captured


class BudgetCase(Workspace):
    EXTRA = 6

    def setUp(self):
        super().setUp()
        weft_adapter._CLEAN.clear()
        self.alpha = self.gh / "alpha"
        self.wt = self.alpha / ".worktrees" / "t_2"
        git(self.alpha, "worktree", "add", "-q", "-b", "wt/t_2", str(self.wt))
        self.idle = []
        for i in range(self.EXTRA):
            wt = self.alpha / ".worktrees" / f"p{i}"
            git(self.alpha, "worktree", "add", "-q", "-b", f"wt/p{i}", str(wt))
            self.idle.append(wt)
        self.clients = []
        self.release = threading.Event()
        self.addCleanup(self.release.set)
        self.n = 0
        os.environ["HERMES_KANBAN_WORKSPACE"] = str(self.tmp / "scratch")
        (self.tmp / "scratch").mkdir()

    def tearDown(self):
        self.release.set()
        if hasattr(self, "router"):
            self.router.close()
        super().tearDown()

    def make_router(self, **kw):
        def factory(cfg):
            c = FakeClient()
            self.clients.append(c)
            return c
        self.router = WeftRouter(self.config({"alpha": "ta", "beta": "tb"}, **kw), client_factory=factory,
                                 heartbeat=False)
        return self.router

    def pre(self, command=OPQ, tool="terminal", **kw):
        self.n += 1
        self.cid = f"c{self.n}"
        t0 = time.monotonic()
        out = self.router.pre_tool_call(tool_name=tool, args={"command": command}, tool_call_id=self.cid, **kw)
        return out, time.monotonic() - t0

    def post(self, command=OPQ, tool="terminal", **kw):
        t0 = time.monotonic()
        self.router.post_tool_call(tool_name=tool, args={"command": command}, tool_call_id=self.cid, **kw)
        took = time.monotonic() - t0
        self.assertTrue(self.router.flush(5))
        return took

    def edits(self):
        return [s[3]["files"] for c in self.clients for s in c.submits("commit") if s[3].get("kind") == "edit"]

    def log_text(self):
        return self.log.read_text() if self.log.exists() else ""

    def own(self):
        """The session now works in t_2 (a call that changes a file there makes it its own)."""
        self.make_router(capture_budget_s=0.6) if not hasattr(self, "router") else None
        self.pre(f"cd {self.wt} && echo hi > src/own.md")
        (self.wt / "src" / "own.md").write_text("hi\n")
        self.post(f"cd {self.wt} && echo hi > src/own.md")
        a = self.router.adapter_for("alpha", "")
        self.assertIn(str(self.wt), a.worktrees)
        self.assertEqual(self.edits(), [["src/own.md"]])

    def snapshot_stub(self, slow_for):
        """dirty_snapshot that blocks (until the test ends) for the worktrees ``slow_for`` names."""
        real = weft_adapter.dirty_snapshot
        calls = []

        def stub(wt, texts=True):
            calls.append((wt, texts))
            if slow_for(wt):
                self.release.wait(30)
            return real(wt, texts)
        weft_adapter.dirty_snapshot = stub
        self.addCleanup(setattr, weft_adapter, "dirty_snapshot", real)
        return calls


class CaptureBudgetTests(BudgetCase):
    def test_wide_capture_is_cut_at_the_budget_and_named_and_own_are_kept(self):
        self.make_router(capture_budget_s=0.6)
        self.own()
        calls = self.snapshot_stub(lambda wt: wt != str(self.wt))  # every other worktree hangs
        out, took = self.pre()
        self.assertIsNone(out)
        self.assertLess(took, 0.6 + 1.0, f"pre_tool_call took {took:.2f} s")
        a = self.router.adapter_for("alpha", "")
        pend = a.pending[self.cid]
        kept = [pend.worktree] + [p.worktree for p in pend.more]
        self.assertEqual(kept, [str(self.wt)], "the own worktree is kept, every cut wide one is dropped")
        self.assertEqual(self.log_text().count("wide capture cut"), 1, "logged once per call")
        self.assertRegex(self.log_text(), r"wide capture cut: captured 0 of \d+ in \d+\.\ds")
        self.assertTrue(any(wt == str(self.wt) for wt, _ in calls))
        # the call changes the own worktree and a dropped wide one: only the kept part is reported
        (self.wt / "src" / "a.md").write_text("own change\n")
        (self.idle[0] / "src" / "a.md").write_text("dropped change\n")
        before = len(self.edits())
        self.release.set()  # the hung snapshots end now; post still has no part for their worktrees
        self.post()
        self.assertEqual(self.edits()[before:], [["src/a.md"]])

    def test_wide_worktrees_captured_before_the_deadline_are_kept(self):
        self.make_router(capture_budget_s=1.0)
        self.own()
        slow = {str(self.idle[0]), str(self.idle[1])}
        self.snapshot_stub(lambda wt: wt in slow)
        out, took = self.pre()
        self.assertLess(took, 2.0)
        pend = self.router.adapter_for("alpha", "").pending[self.cid]
        kept = {p.worktree for p in [pend, *pend.more]}
        self.assertTrue(set(map(str, self.idle[2:])) <= kept, "the fast wide worktrees are captured")
        self.assertFalse(kept & slow)
        self.assertIn(f"captured {len(kept) - 1} of {self.EXTRA + 1}", self.log_text().replace("wide capture cut: ", ""))

    def test_no_cut_no_log_line(self):
        self.make_router(capture_budget_s=5.0)
        out, took = self.pre()
        self.assertNotIn("wide capture cut", self.log_text())
        self.post()

    def test_a_call_with_only_wide_worktrees_cut_leaves_nothing_pending(self):
        self.make_router(capture_budget_s=0.5)
        self.snapshot_stub(lambda wt: True)
        out, took = self.pre()
        self.assertIsNone(out)
        self.assertLess(took, 1.5)
        self.assertEqual(self.router.adapter_for("alpha", "").pending, {})
        self.assertIn("wide capture cut: captured 0 of", self.log_text())
        self.assertLess(self.post(), 1.0)  # nothing to diff

    def test_post_tool_call_diff_is_bounded_too(self):
        self.make_router(capture_budget_s=0.6)
        self.own()
        self.pre()  # all captured: nothing hangs yet
        a = self.router.adapter_for("alpha", "")
        self.assertEqual(len(a.pending[self.cid].more), self.EXTRA + 1)  # main checkout + idle ones
        (self.wt / "src" / "a.md").write_text("own change\n")
        self.snapshot_stub(lambda wt: wt != str(self.wt))
        before = len(self.edits())
        took = self.post()
        self.assertLess(took, 0.6 + 1.0, f"post_tool_call took {took:.2f} s")
        self.assertEqual(self.edits()[before:], [["src/a.md"]], "the own worktree is still diffed")
        self.assertRegex(self.log_text(), r"wide diff cut: diffed 0 of \d+ in \d+\.\ds")

    def test_capture_budget_setting_reaches_the_config(self):
        st = standalone.Settings.read(lambda k, d=None: {"capture_budget_s": 3}.get(k, d))
        self.assertEqual(st.capture_budget_s, 3.0)
        for raw, want in ((None, 8.0), ("", 8.0), ("x", 8.0), (0, 0.5), (999, 20.0), (True, 8.0), ("2.5", 2.5)):
            self.assertEqual(standalone.Settings.read(lambda k, d=None, raw=raw: {"capture_budget_s": raw}.get(k, d)
                                                      ).capture_budget_s, want, raw)


class SlowGitTests(BudgetCase):
    """A real slow ``git`` binary on PATH: the hook clamps every git wait to its budget."""

    def shim(self, delay):
        bindir = self.tmp / "shim"
        bindir.mkdir(exist_ok=True)
        real = shutil.which("git")
        script = bindir / "git"
        script.write_text(f"#!/bin/sh\nsleep {delay}\nexec {real} \"$@\"\n")
        script.chmod(script.stat().st_mode | stat.S_IXUSR)
        old = os.environ["PATH"]
        os.environ["PATH"] = f"{bindir}{os.pathsep}{old}"
        self.addCleanup(os.environ.__setitem__, "PATH", old)

    def test_git_waits_are_clamped_inside_a_hook_only(self):
        self.shim(3)
        t0 = time.monotonic()
        with hook_budget(0.5):
            self.assertIsNone(weft_adapter.git(str(self.alpha), "rev-parse", "HEAD", timeout=10.0))
            self.assertIsNone(weft_adapter.git(str(self.alpha), "rev-parse", "HEAD"), "spent: no process at all")
        self.assertLess(time.monotonic() - t0, 1.5)
        self.assertIsNone(hook_left())
        self.assertTrue(weft_adapter.git(str(self.alpha), "rev-parse", "HEAD", timeout=10.0))

    def test_land_py_git_calls_are_clamped_too(self):
        self.shim(3)
        t0 = time.monotonic()
        with hook_budget(0.5):
            self.assertIsNone(weft_adapter._land.git(str(self.alpha), "rev-parse", "HEAD"))
            self.assertFalse(weft_adapter._land.is_ancestor(str(self.alpha), "HEAD", "HEAD"))
        self.assertLess(time.monotonic() - t0, 1.5)

    def test_both_hooks_end_inside_the_hook_budget_with_a_slow_git(self):
        self.make_router(capture_budget_s=1.0, hook_budget_s=2.0)
        self.own()
        self.shim(1.5)  # every git process takes 1.5 s
        weft_adapter._CLEAN.clear()
        out, took = self.pre()
        self.assertIsNone(out)
        self.assertLess(took, 2.0 + 1.0, f"pre_tool_call took {took:.2f} s")
        took = self.post()
        self.assertLess(took, 2.0 + 1.0, f"post_tool_call took {took:.2f} s")
        a = self.router.adapter_for("alpha", "")
        self.assertEqual(a.pending, {})


class FakeHangingGateway:
    """Accepts connections and never answers."""

    def __init__(self):
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(8)
        self.port = self.sock.getsockname()[1]
        self.conns = []
        threading.Thread(target=self.run, daemon=True).start()

    def run(self):
        while True:
            try:
                c, _ = self.sock.accept()
            except OSError:
                return
            self.conns.append(c)

    def close(self):
        self.sock.close()
        for c in self.conns:
            c.close()


class NetworkBudgetTests(unittest.TestCase):
    def test_a_gateway_wait_ends_with_the_hook_budget_and_does_not_open_the_breaker(self):
        gw = FakeHangingGateway()
        self.addCleanup(gw.close)
        breaker = CircuitBreaker(cooldown=60)
        client = WcpClient(f"http://127.0.0.1:{gw.port}", "tok", "r", timeout=4.0, breaker=breaker)
        t0 = time.monotonic()
        with hook_budget(0.4):
            with self.assertRaises(WcpError) as ctx:
                client.gate("s", "stop")
            self.assertEqual(ctx.exception.code, "budget")
            with self.assertRaises(WcpError) as ctx:  # budget spent: not even a connection
                client.gate("s", "stop")
            self.assertEqual(ctx.exception.code, "budget")
        self.assertLess(time.monotonic() - t0, 1.5)
        self.assertFalse(breaker.is_open, "our own deadline says nothing about the gateway")
        self.assertEqual(breaker.failures, 0)

    def test_without_a_budget_the_client_timeout_applies_and_trips_the_breaker(self):
        gw = FakeHangingGateway()
        self.addCleanup(gw.close)
        breaker = CircuitBreaker(cooldown=60)
        client = WcpClient(f"http://127.0.0.1:{gw.port}", "tok", "r", timeout=0.3, breaker=breaker)
        with self.assertRaises(WcpError) as ctx:
            client.gate("s", "stop")
        self.assertEqual(ctx.exception.code, "transport")
        self.assertTrue(breaker.is_open)

    def test_nested_budgets_only_tighten(self):
        with hook_budget(5.0):
            with hook_budget(60.0):
                self.assertLess(hook_left(), 5.1)
            with hook_budget(0.5):
                self.assertLess(hook_left(), 0.6)
            self.assertGreater(hook_left(), 4.0)
        self.assertIsNone(hook_left())


class CleanCacheTests(BudgetCase):
    def test_git_state_matches_git(self):
        def rev(wt):
            return subprocess.run(["git", "-C", str(wt), "rev-parse", "HEAD"], capture_output=True, text=True,
                                  check=True).stdout.strip()
        for wt in (self.alpha, self.wt, self.idle[0]):
            self.assertEqual(weft_adapter.git_state(str(wt))[0], rev(wt), wt)
        git(self.alpha, "pack-refs", "--all")  # branch tips move into packed-refs
        for wt in (self.alpha, self.wt, self.idle[0]):
            self.assertEqual(weft_adapter.git_state(str(wt))[0], rev(wt), f"packed {wt}")
        git(self.idle[1], "checkout", "-q", "--detach")
        self.assertEqual(weft_adapter.git_state(str(self.idle[1]))[0], rev(self.idle[1]))
        sig = weft_adapter.git_state(str(self.idle[0]))[1]
        (self.idle[0] / "src" / "new.md").write_text("x\n")
        git(self.idle[0], "add", "-A")
        self.assertNotEqual(weft_adapter.git_state(str(self.idle[0]))[1], sig, "the index moved")
        self.assertFalse(weft_adapter.merge_in_progress(str(self.idle[0])))
        self.assertIsNone(weft_adapter.git_state(str(self.tmp)), "not a worktree")

    def test_idle_clean_wide_worktrees_cost_a_stat_not_a_git_status(self):
        self.make_router(capture_budget_s=5.0)
        calls = self.snapshot_stub(lambda wt: False)
        self.pre()
        self.post()
        first = [wt for wt, texts in calls if texts]
        self.assertEqual(len(first), self.EXTRA + 2, "main checkout, t_2 and every idle worktree")
        calls.clear()
        self.pre()
        reread = {wt for wt, texts in calls if texts}
        self.assertLessEqual(reread, {str(self.alpha)}, "only the main checkout (never clean) is read again")
        # the post-call diff still looks at every worktree: an opaque call may have written anywhere
        written = self.idle[2] / "src" / "a.md"
        written.write_text("written by the call\n")
        before = len(self.edits())
        self.post()
        self.assertEqual(self.edits()[before:], [["src/a.md"]], "a change in a reused-as-clean worktree is reported")
        self.assertEqual(len([1 for wt, texts in calls if not texts]), self.EXTRA + 2)

    def test_a_moved_head_or_index_is_snapshotted_again(self):
        self.make_router(capture_budget_s=5.0)
        calls = self.snapshot_stub(lambda wt: False)
        self.pre()
        self.post()
        git(self.idle[0], "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "move HEAD")
        (self.idle[1] / "src" / "b.md").write_text("b\n")
        git(self.idle[1], "add", "b.md" if False else "src/b.md")
        calls.clear()
        self.pre()
        reread = {wt for wt, texts in calls if texts} - {str(self.alpha)}
        self.assertEqual(reread, {str(self.idle[0]), str(self.idle[1])})
        self.post()

    def test_the_clean_snapshot_expires(self):
        self.make_router(capture_budget_s=5.0)
        calls = self.snapshot_stub(lambda wt: False)
        self.pre()
        self.post()
        old = weft_adapter.CLEAN_TTL_S
        weft_adapter.CLEAN_TTL_S = 0.05
        self.addCleanup(setattr, weft_adapter, "CLEAN_TTL_S", old)
        time.sleep(0.1)
        calls.clear()
        self.pre()
        self.assertEqual(len([1 for wt, texts in calls if texts]), self.EXTRA + 2)
        self.post()

    def test_a_file_dirtied_before_a_reused_clean_snapshot_is_not_this_calls_change(self):
        self.make_router(capture_budget_s=5.0)
        self.pre()
        self.post()
        # someone edits a tracked file in an idle worktree (no index change), then an opaque call
        # that does not touch it runs: the stale clean snapshot must not make it this call's edit
        (self.idle[3] / "src" / "a.md").write_text("somebody else's earlier edit\n")
        time.sleep(0.4)
        before = len(self.edits())
        self.pre()
        self.post()
        self.assertEqual(self.edits()[before:], [])


if __name__ == "__main__":
    unittest.main()
