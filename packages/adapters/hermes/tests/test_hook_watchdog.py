"""A tool hook never holds a tool call past ``hook_watchdog_s``, whatever it is doing.

Hermes fails ``pre_tool_call`` CLOSED when a callback passes 30 s and then refuses every tool
call of every chat for a minute ("pre_tool_call plugin callback timed out or is still running").
On 2026-12-21 three research chats ran opaque ``execute_code`` calls at once on a Mac whose api
repo has 19 worktrees; one capture passed 30 s and one chat's web searches (which Weft has
nothing to do with) all came back with that error. Now:

- tools Weft has nothing to capture or gate (``web_search``, ``read_file``...) return from the
  hook at once;
- the hook's work runs on its own thread and the hook returns after ``hook_watchdog_s`` at most
  (fail open); a late capture is dropped when it ends, so it is never diffed against a tool run
  it did not precede;
- other sessions' status files are read once per change, not on every check.

Run: python3 -m unittest discover -s tests -v   (from packages/adapters/hermes)
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "plugin"))

from test_adapter import FakeClient, git  # noqa: E402
from test_multirepo import Workspace, commit_all  # noqa: E402
from weft import adapter as weft_adapter  # noqa: E402
from weft import legacy_config, standalone  # noqa: E402
from weft.adapter import MAX_HOOK_THREADS, MAX_LATE_HOOKS, WeftRouter, status_snapshots  # noqa: E402


class WatchdogCase(Workspace):
    def setUp(self):
        super().setUp()
        self.alpha = self.gh / "alpha"
        self.wt = self.alpha / ".worktrees" / "t_2"
        git(self.alpha, "worktree", "add", "-q", "-b", "wt/t_2", str(self.wt))
        self.release = threading.Event()
        self.addCleanup(self.release.set)

    def tearDown(self):
        self.release.set()
        if hasattr(self, "router"):
            self.router.close()
        super().tearDown()

    def make_router(self, **kw):
        self.router = WeftRouter(self.config({"alpha": "ta"}, **kw), client_factory=lambda cfg: FakeClient(),
                                 heartbeat=False)
        return self.router

    def stall(self, method):
        """Make the router's own ``method`` wait for ``self.release`` before doing its work."""
        self.stall_method(self.router, method)

    def log_text(self):
        return self.log.read_text() if self.log.exists() else ""

    def settle(self, what=lambda r: r._running == 0, seconds=5.0):
        """Wait until the router's hook threads (or ``what``) are done."""
        deadline = time.monotonic() + seconds
        while not what(self.router) and time.monotonic() < deadline:
            time.sleep(0.02)
        return what(self.router)

    def stall_method(self, obj, method):
        """Make ``obj.method`` wait for ``self.release`` first (an adapter's, not the router's)."""
        real = getattr(obj, method)

        def slow(*a, **kw):
            self.release.wait(10)
            return real(*a, **kw)

        setattr(obj, method, slow)


class WatchdogTests(WatchdogCase):
    def test_tools_weft_does_not_capture_return_at_once(self):
        r = self.make_router(hook_watchdog_s=5.0)
        self.stall("_pre_tool_call")
        for tool in ("web_search", "read_file", "search_files", "browser_exec", "mcp__webflow__data_sites_tool"):
            t0 = time.monotonic()
            self.assertIsNone(r.pre_tool_call(tool_name=tool, args={"query": "x"}, tool_call_id="w1",
                                              session_id="s", conversation_id="c"))
            self.assertLess(time.monotonic() - t0, 0.5, tool)
        self.assertEqual(r._late, 0, "no hook thread was left behind for them")
        self.assertEqual(r._conversations.get("s"), "c", "the session -> conversation pair is still learnt")

    def test_a_slow_pre_tool_call_fails_open_at_the_watchdog_and_its_capture_is_dropped(self):
        r = self.make_router(hook_watchdog_s=0.5)
        self.stall("_pre_tool_call")
        cmd = f"cd {self.wt} && echo hi > src/late.md"
        t0 = time.monotonic()
        out = r.pre_tool_call(tool_name="terminal", args={"command": cmd}, tool_call_id="c1")
        took = time.monotonic() - t0
        self.assertIsNone(out, "fail open: the tool runs")
        self.assertLess(took, 1.5, f"returned after {took:.2f} s")
        self.assertIn("still running after the 0.5s watchdog", self.log_text())
        self.assertEqual(r._late, 1)
        # the tool runs and ends while the capture is still going
        (self.wt / "src" / "late.md").write_text("hi\n")
        r.post_tool_call(tool_name="terminal", args={"command": cmd}, tool_call_id="c1")
        self.release.set()  # now the late capture finishes, after the tool ran
        deadline = time.monotonic() + 5
        while r._late and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertEqual(r._late, 0)
        self.assertIn("the late hook finished", self.log_text())
        a = r.adapter_for("alpha", "")
        self.assertEqual(a.pending, {}, "a capture taken after the tool ran is not a before-picture: dropped")
        self.assertNotIn("c1", a._watch)
        self.assertFalse(any(w[-1] == "c1" for act in a.activity.values() for w in act["runs"]),
                         "and its capture window is gone")

    def test_a_fast_hook_is_unchanged(self):
        r = self.make_router(hook_watchdog_s=5.0)
        cmd = f"cd {self.wt} && echo hi > src/fast.md"
        self.assertIsNone(r.pre_tool_call(tool_name="terminal", args={"command": cmd}, tool_call_id="c1"))
        (self.wt / "src" / "fast.md").write_text("hi\n")
        r.post_tool_call(tool_name="terminal", args={"command": cmd}, tool_call_id="c1")
        self.assertTrue(r.flush(5))
        a = r.adapter_for("alpha", "")
        self.assertEqual([s[3]["files"] for s in a.client.submits("commit")], [["src/fast.md"]])
        self.assertEqual(r._late, 0)

    def test_a_blocking_verdict_still_comes_back_through_the_watchdog(self):
        r = self.make_router(hook_watchdog_s=5.0)
        r._pre_tool_call = lambda *a, **kw: {"action": "block", "message": "no"}
        self.assertEqual(r.pre_tool_call(tool_name="write_file", args={}, tool_call_id="e1"),
                         {"action": "block", "message": "no"})

    def test_an_exception_in_the_hook_fails_open(self):
        r = self.make_router(hook_watchdog_s=5.0)

        def boom(*a, **kw):
            raise RuntimeError("bug")

        r._pre_tool_call = boom
        self.assertIsNone(r.pre_tool_call(tool_name="terminal", args={"command": "ls"}, tool_call_id="c1"))
        self.assertIn("failed open: RuntimeError('bug')", self.log_text())

    def test_late_hooks_are_capped_then_weft_is_skipped_until_one_ends(self):
        r = self.make_router(hook_watchdog_s=0.2)
        self.stall("_pre_tool_call")
        for i in range(MAX_LATE_HOOKS):
            r.pre_tool_call(tool_name="terminal", args={"command": "ls"}, tool_call_id=f"c{i}")
        self.assertEqual(r._late, MAX_LATE_HOOKS)
        t0 = time.monotonic()
        self.assertIsNone(r.pre_tool_call(tool_name="terminal", args={"command": "ls"}, tool_call_id="cx"))
        self.assertLess(time.monotonic() - t0, 0.1, "skipped outright: no new thread, no wait")
        self.assertIn("earlier hook call(s) still running", self.log_text())
        self.release.set()
        deadline = time.monotonic() + 5
        while r._late and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertEqual(r._late, 0, "every late hook ended and released its slot")

    def test_a_slow_post_tool_call_is_bounded_too(self):
        r = self.make_router(hook_watchdog_s=0.3)
        self.stall("_post_tool_call")
        t0 = time.monotonic()
        r.post_tool_call(tool_name="terminal", args={"command": "ls"}, tool_call_id="c1")
        self.assertLess(time.monotonic() - t0, 1.0)
        self.assertIn("post_tool_call terminal c1: still running", self.log_text())

    def test_watchdog_zero_runs_the_hook_inline(self):
        r = self.make_router(hook_watchdog_s=0)
        seen = []
        r._pre_tool_call = lambda *a, **kw: seen.append(threading.current_thread()) or None
        r.pre_tool_call(tool_name="terminal", args={"command": "ls"}, tool_call_id="c1")
        self.assertEqual(seen, [threading.current_thread()])

    def test_the_default_watchdog_ends_well_before_hermes_fails_the_hook_closed(self):
        self.assertLessEqual(weft_adapter.Config(url="", repo="", token="", agent="", profile="",
                                                 roots=[]).hook_watchdog_s, 20.0)
        for raw, want in ((None, 20.0), ("", 20.0), ("x", 20.0), (0, 0.0), (999, 25.0), ("7", 7.0)):
            st = standalone.Settings.read(lambda k, d=None, raw=raw: {"hook_watchdog_s": raw}.get(k, d))
            self.assertEqual(st.hook_watchdog_s, want, raw)

    def test_the_adapter_config_file_sets_the_watchdog(self):
        path = self.tmp / "hermes-adapter.json"
        base = {"url": "http://fake", "agents": {"test": {"agent": "hermes-test", "tokens": {"alpha": "ta"}}}}
        for raw, want in ((None, 20.0), (3, 3.0), (99, 25.0), (-1, 0.0)):
            cfg = dict(base, **({} if raw is None else {"hook_watchdog_s": raw}))
            path.write_text(json.dumps(cfg))
            self.assertEqual(legacy_config.load(path, "test").hook_watchdog_s, want, raw)


class ReviewFindingTests(WatchdogCase):
    """What the first version of the watchdog got wrong (PR review)."""

    # -- enforce repos fail closed ------------------------------------------------------------

    def edit(self, r, path, call_id="e1"):
        return r.pre_tool_call(tool_name="write_file", args={"path": str(path), "content": "two\n"},
                               tool_call_id=call_id)

    def test_an_enforce_edit_that_passes_the_watchdog_is_refused_not_run_unchecked(self):
        r = self.make_router(hook_watchdog_s=0.3, modes={"alpha": "enforce"})
        self.stall("_pre_tool_call")
        t0 = time.monotonic()
        out = self.edit(r, self.alpha / "src" / "a.md")
        self.assertLess(time.monotonic() - t0, 1.5)
        self.assertEqual((out or {}).get("action"), "block", "the unchecked edit must not run")
        self.assertIn("Retry it shortly", out["message"])
        self.assertNotIn("hook", out["message"], "plain words for the agent, no adapter internals")
        self.assertIn("the call is refused (an enforce repo: fail closed)", self.log_text())
        self.release.set()
        self.assertTrue(self.settle())
        self.assertEqual(r.adapter_for("alpha", "").pending, {}, "nothing is kept for a call that never ran")

    def test_enforce_fails_closed_for_a_commit_and_a_completion_but_not_a_plain_command(self):
        r = self.make_router(hook_watchdog_s=0.2, modes={"alpha": "enforce"})
        self.stall("_pre_tool_call")
        commit = r.pre_tool_call(tool_name="terminal", args={"command": f"cd {self.alpha} && git commit -qm x"},
                                 tool_call_id="g1")
        self.assertEqual((commit or {}).get("action"), "block")
        done = r.pre_tool_call(tool_name="kanban_complete", args={}, tool_call_id="k1")
        self.assertEqual((done or {}).get("action"), "block")
        for i, spelt in enumerate(("git ci -qm x", 'git co""mmit -qm x', "g\\it commit -qm x", "'git' -c a.b=c ci",
                                   "$'\\x67it' ci -m x", "sh -c 'git ci -m x'", "/usr/bin/git -C . commit -qm x",
                                   "X=commit; git $X", "git status; git ci", "git 'unbalanced",
                                   """sh -c "g'i't ci -m x\"""", "python3 -c \"run(['gi'+'t','ci'])\"",
                                   "env A=1 bash -c 'x'", "eval gi''t ci", "echo ci | xargs git", ". ./ship.sh",
                                   """perl5.36 -e 'system("git commit -m x")'""", "lua5.4 -e x", "pypy3 -c x",
                                   """gawk 'BEGIN{system("git ci")}'""", "env -S 'git ci -m x'", "make release",
                                   "./ship.sh", "ls\ngit ci", "ls;>f git ci", "cat <(git ci)", "PATH=/x ls",
                                   "git -c core.fsmonitor=./x status", "find . -name x -exec git ci ;",
                                   "/tmp/ls", "sort --compress-program=x f", "git --git-dir=.git ci", "git",
                                   "git status", "git log --grep=commit", "git -C . diff --stat", "git -p log",
                                   "git log -p --ext-diff HEAD", "git --exec-path=/x status",
                                   "git --config-env=core.pager=X log")):
            out = r.pre_tool_call(tool_name="terminal", args={"command": f"cd {self.alpha} && {spelt}"},
                                  tool_call_id=f"g2{i}")
            self.assertEqual((out or {}).get("action"), "block", f"an aliased or quoted commit: {spelt}")
        code = r.pre_tool_call(tool_name="execute_code", args={"code": "run(['g' + 'it', 'ci'])"}, tool_call_id="x1")
        self.assertEqual((code or {}).get("action"), "block", "code is never parsed: it may commit")
        for i, plain in enumerate(("ls", "grep -r commit src/", "echo ''", "grep -r '' src/",
                                   "echo 'commit'", "cat ~/github/notes.md",
                                   'echo "use git here"', "ls . src", "grep -r exec src/", "ls /bin/sh",
                                   "grep node package.json", "echo source", "ls -la 2>&1 | head -5",
                                   "find . -name '*.md' > /dev/null; ls", "'l's -la", "echo x >> notes.md")):
            self.assertIsNone(r.pre_tool_call(tool_name="terminal", args={"command": f"cd {self.alpha} && {plain}"},
                                              tool_call_id=f"t{i}"), f"cannot commit, so fails open: {plain}")

    def test_advise_repos_still_fail_open(self):
        r = self.make_router(hook_watchdog_s=0.2)
        self.stall("_pre_tool_call")
        self.assertIsNone(self.edit(r, self.alpha / "src" / "a.md"))

    def test_an_edit_resolved_to_an_advise_repo_fails_open_beside_an_enforce_repo(self):
        r = WeftRouter(self.config({"alpha": "ta", "beta": "tb"}, modes={"alpha": "enforce"},
                                   hook_watchdog_s=0.3), client_factory=lambda cfg: FakeClient(), heartbeat=False)
        self.router = r
        beta = r.adapter_for("beta", "")
        self.stall_method(beta, "pre_tool_call")  # stuck after the call resolved to beta (advise)
        self.assertIsNone(self.edit(r, self.gh / "beta" / "src" / "a.md"),
                          "the repo is known and it is advise: no reason to refuse")

    def test_an_enforce_edit_is_refused_while_no_hook_thread_is_to_be_had(self):
        r = self.make_router(hook_watchdog_s=0.2, modes={"alpha": "enforce"})
        self.stall("_pre_tool_call")
        for i in range(MAX_LATE_HOOKS):
            r.pre_tool_call(tool_name="terminal", args={"command": "ls"}, tool_call_id=f"c{i}")
        t0 = time.monotonic()
        out = self.edit(r, self.alpha / "src" / "a.md")
        self.assertLess(time.monotonic() - t0, 0.1)
        self.assertEqual((out or {}).get("action"), "block", "skipped is not the same as checked")

    # -- the settings -------------------------------------------------------------------------

    def test_a_nan_watchdog_is_the_default_not_a_crash_on_every_hook(self):
        path = self.tmp / "hermes-adapter.json"
        base = '{"url": "http://fake", "agents": {"test": {"agent": "hermes-test", "tokens": {"alpha": "ta"}}}'
        for raw, want in (("NaN", 20.0), ("Infinity", 25.0), ("-Infinity", 0.0), ('"x"', 20.0),
                          ("true", 20.0), ("false", 20.0), ("null", 20.0), ("1" + "0" * 400, 20.0)):
            path.write_text(base + ', "hook_watchdog_s": ' + raw + "}")  # json.loads takes a bare NaN
            self.assertEqual(legacy_config.load(path, "test").hook_watchdog_s, want, raw)
        st = standalone.Settings.read(lambda k, d=None: {"hook_watchdog_s": float("nan")}.get(k, d))
        self.assertEqual(st.hook_watchdog_s, 20.0)
        # and a config built with one anyway (not through a loader) still runs its hooks
        r = self.make_router(hook_watchdog_s=float("nan"))
        cmd = f"cd {self.wt} && ls"
        self.assertIsNone(r.pre_tool_call(tool_name="terminal", args={"command": cmd}, tool_call_id="c1"))
        r.post_tool_call(tool_name="terminal", args={"command": cmd}, tool_call_id="c1")
        self.assertNotIn("ValueError", self.log_text())

    # -- the thread bound ---------------------------------------------------------------------

    def test_hooks_that_start_together_cannot_exceed_the_thread_bound(self):
        r = self.make_router(hook_watchdog_s=0.4)
        self.stall("_pre_tool_call")
        burst = MAX_HOOK_THREADS + 8
        go = threading.Barrier(burst)
        peak = []

        def call(i):
            go.wait(5)  # all inside one watchdog window: none is late yet when the others start
            r.pre_tool_call(tool_name="terminal", args={"command": "ls"}, tool_call_id=f"b{i}")

        callers = [threading.Thread(target=call, args=(i,)) for i in range(burst)]
        for t in callers:
            t.start()
        while any(t.is_alive() for t in callers):
            peak.append((r._running, r._late, sum(t.name == "weft-pre_tool_call" for t in threading.enumerate())))
            time.sleep(0.01)
        for t in callers:
            t.join(5)
        peak.append((r._running, r._late, sum(t.name == "weft-pre_tool_call" for t in threading.enumerate())))
        self.assertEqual(max(p[0] for p in peak), MAX_HOOK_THREADS, "the bound was reached, so the burst was real")
        # MAX_LATE_HOOKS is a trip-wire for NEW pre hooks, not a bound on late ones: these all
        # started before any was late, so all of them may go late. The slots are the bound.
        self.assertLessEqual(max(p[1] for p in peak), MAX_HOOK_THREADS)
        self.assertGreater(max(p[1] for p in peak), MAX_LATE_HOOKS, "(which this burst shows)")
        t0 = time.monotonic()
        self.assertIsNone(r.pre_tool_call(tool_name="terminal", args={"command": "ls"}, tool_call_id="after"))
        self.assertLess(time.monotonic() - t0, 0.1, "and once tripped, a new pre hook gets no thread")
        self.assertLessEqual(max(p[2] for p in peak), MAX_HOOK_THREADS, "no thread beyond the slots")
        self.assertIn("skipped", self.log_text())
        self.release.set()
        self.assertTrue(self.settle(lambda r: r._running == 0 and r._late == 0), "every slot came back")

    def test_a_late_hooks_slot_is_freed_only_after_its_cleanup(self):
        r = self.make_router(hook_watchdog_s=0.2)
        cleaning, cleaned = threading.Event(), threading.Event()

        def on_late():
            cleaning.set()
            cleaned.wait(5)

        r._guarded("pre_tool_call", "terminal c1", lambda: self.release.wait(5), on_late=on_late)
        self.assertEqual((r._late, r._running), (1, 1))
        self.release.set()
        self.assertTrue(cleaning.wait(5))
        time.sleep(0.1)
        self.assertEqual((r._late, r._running), (1, 1), "the cleanup is still running: the slot is not free")
        self.assertIn("the late hook finished", self.log_text(), "logged before the slot is given back")
        cleaned.set()
        self.assertTrue(self.settle(lambda r: r._running == 0 and r._late == 0))

    # -- post_tool_call -----------------------------------------------------------------------

    def test_post_tool_call_still_reports_while_late_hooks_hold_the_cap(self):
        r = self.make_router(hook_watchdog_s=0.2)
        path = self.alpha / "src" / "a.md"
        self.assertIsNone(self.edit(r, path, "e1"))
        self.stall("_pre_tool_call")
        for i in range(MAX_LATE_HOOKS):
            r.pre_tool_call(tool_name="terminal", args={"command": "ls"}, tool_call_id=f"c{i}")
        self.assertEqual(r._late, MAX_LATE_HOOKS)
        path.write_text("two\n")
        r.post_tool_call(tool_name="write_file", args={}, tool_call_id="e1")
        a = r.adapter_for("alpha", "")
        self.assertTrue(a.flush(5))
        self.assertEqual([s[3]["files"] for s in a.client.submits("commit")], [["src/a.md"]],
                         "the edit its pre hook captured is reported, late hooks or not")
        self.assertEqual(a.pending, {})
        self.assertTrue(all(w[-2] is not None for act in a.activity.values() for w in act["edits"]),
                        "and its capture window is closed")

    def test_a_post_tool_call_that_finds_no_thread_drops_what_its_pre_hook_opened(self):
        r = self.make_router(hook_watchdog_s=0.2)
        path = self.alpha / "src" / "a.md"
        self.assertIsNone(self.edit(r, path, "e1"))
        a = r.adapter_for("alpha", "")
        self.assertIn("e1", a.pending)
        with r._late_lock:
            r._running += MAX_HOOK_THREADS  # every slot taken
        try:
            r.post_tool_call(tool_name="write_file", args={}, tool_call_id="e1")
            self.assertTrue(self.settle(lambda r: "e1" not in a.pending), "the before-picture is forgotten")
            self.assertTrue(self.settle(lambda r: not any(w[-1] == "e1" for act in a.activity.values()
                                                          for w in act["edits"])), "no window left open")
            self.assertTrue(self.settle(lambda r: "post_tool_call skipped" in self.log_text()))
            # another, id-less terminal call is mid-run: an id-less post of some other tool that
            # finds no thread must leave its HEAD watch alone
            a._watch["anon"] = {"heads": {}, "owner": "anon-1"}
            for tool in ("web_search", "write_file", "terminal"):
                r.post_tool_call(tool_name=tool, args={}, tool_call_id="")
            done = threading.Event()
            r._cleanup(done.set)
            self.assertTrue(done.wait(5), "the cleanup worker got through what was queued")
            self.assertIn("anon", a._watch, "not even an id-less terminal post that has no before-picture of its own")
        finally:
            with r._late_lock:
                r._running -= MAX_HOOK_THREADS
        # an id-less terminal call's own skipped post drops its own watch, and only that
        a._watch.clear()
        cmd = f"cd {self.wt} && ls"
        self.assertIsNone(r.pre_tool_call(tool_name="terminal", args={"command": cmd}, tool_call_id=""))
        (key,) = a.pending
        self.assertEqual(a._watch["anon"]["owner"], key, "the watch knows the before-picture it was begun with")
        with r._late_lock:
            r._running += MAX_HOOK_THREADS
        try:
            r.post_tool_call(tool_name="terminal", args={"command": cmd}, tool_call_id="")
            self.assertTrue(self.settle(lambda r: "anon" not in a._watch and not a.pending))
        finally:
            with r._late_lock:
                r._running -= MAX_HOOK_THREADS

    def test_a_late_post_tool_call_does_not_report_a_picture_the_next_call_may_have_changed(self):
        r = self.make_router(hook_watchdog_s=0.3)
        path = self.alpha / "src" / "a.md"
        self.assertIsNone(self.edit(r, path, "e1"))
        a = r.adapter_for("alpha", "")
        self.stall_method(a, "_current")  # the after-picture read is stuck past the watchdog
        path.write_text("two\n")
        r.post_tool_call(tool_name="write_file", args={}, tool_call_id="e1")
        path.write_text("two\nand the next call's line\n")  # Hermes went on: the next tool call ran
        self.release.set()
        self.assertTrue(self.settle())
        self.assertTrue(a.flush(5))
        self.assertEqual(a.client.submits("commit"), [], "never reported as the first call's change")
        self.assertIn("passed its watchdog before the after-picture was read", self.log_text())

    def test_a_late_post_tool_call_in_an_enforce_repo_still_reports_the_edit(self):
        # Dropped, the coordinator never sees the change and its gates cannot refuse what follows.
        r = self.make_router(hook_watchdog_s=0.3, modes={"alpha": "enforce"})
        path = self.alpha / "src" / "a.md"
        self.assertIsNone(self.edit(r, path, "e1"))
        a = r.adapter_for("alpha", "")
        self.stall_method(a, "_current")  # the after-picture read is stuck past the watchdog
        path.write_text("two\n")
        r.post_tool_call(tool_name="write_file", args={}, tool_call_id="e1")
        self.release.set()
        self.assertTrue(self.settle())
        self.assertTrue(a.flush(5))
        self.assertEqual(len(a.client.submits("commit")), 1, "the enforce coordinator gets the change")
        self.assertIn("its changes are reported late (an enforce repo", self.log_text())

    def test_a_late_terminal_post_in_an_enforce_repo_still_reports_its_changes(self):
        r = self.make_router(hook_watchdog_s=0.3, modes={"alpha": "enforce"})
        a = r.adapter_for("alpha", "")
        path = self.alpha / "src" / "a.md"
        args = {"command": f"echo two > {path}", "workdir": str(self.alpha)}
        self.assertIsNone(r.pre_tool_call(tool_name="terminal", args=args, tool_call_id="t1"))
        path.write_text("two\n")
        self.stall_method(a, "_close_window")  # the post hook is stuck before its after-picture
        r.post_tool_call(tool_name="terminal", args=args, tool_call_id="t1")
        self.release.set()
        self.assertTrue(self.settle())
        self.assertTrue(a.flush(5))
        self.assertEqual(len(a.client.submits("commit")), 1, "the terminal change reaches the coordinator")
        self.assertEqual(self.log_text().count("its changes are reported late (an enforce repo"), 1,
                         "logged once for the call, not once per place that asks")

    def test_a_post_that_goes_late_while_reading_heads_posts_no_checkpoint(self):
        r = self.make_router(hook_watchdog_s=5.0)
        a = r.adapter_for("alpha", "")
        before = weft_adapter.git(str(self.wt), "rev-parse", "HEAD").strip()
        (self.wt / "src" / "c.md").write_text("c\n")
        commit_all(self.wt)
        a.worktrees[str(self.wt)] = None
        a._watch["h1"] = {"t": time.time(), "tips": {}, "heads": {str(self.wt): before}, "writes": [],
                          "placed": [], "pull": False, "owner": ""}
        call = weft_adapter.HookCall()
        real = a._workspace_owner

        def owner(wt):  # one of the reads watch_end makes: the watchdog fires during it
            call.late.set()
            return real(wt)

        a._workspace_owner = owner
        token = weft_adapter._HOOK_CALL.set(call)
        try:
            a.watch_end("h1", "terminal")
        finally:
            weft_adapter._HOOK_CALL.reset(token)
        self.assertTrue(a.flush(5))
        self.assertEqual(a.work_shas, [], "the HEAD move is not recorded as this call's")
        self.assertFalse([s for s in a.client.submits("commit") if s[3].get("kind") == "checkpoint"],
                         "and no checkpoint is posted")

    def test_a_late_head_move_is_dropped_in_an_enforce_repo_too(self):
        # Changes are reported late in an enforce repo; a checkpoint names one commit as this
        # call's, so a HEAD read after the watchdog is dropped in every mode.
        r = self.make_router(hook_watchdog_s=5.0, modes={"alpha": "enforce"})
        a = r.adapter_for("alpha", "")
        before = weft_adapter.git(str(self.wt), "rev-parse", "HEAD").strip()
        (self.wt / "src" / "c.md").write_text("c\n")
        commit_all(self.wt)
        a.worktrees[str(self.wt)] = None
        a._watch["h1"] = {"t": time.time(), "tips": {}, "heads": {str(self.wt): before}, "writes": [],
                          "placed": [], "pull": False, "owner": ""}
        call = weft_adapter.HookCall()
        call.late.set()
        token = weft_adapter._HOOK_CALL.set(call)
        try:
            a.watch_end("h1", "terminal")
        finally:
            weft_adapter._HOOK_CALL.reset(token)
        self.assertTrue(a.flush(5))
        self.assertEqual(a.work_shas, [])
        self.assertFalse([s for s in a.client.submits("commit") if s[3].get("kind") == "checkpoint"])
        self.assertIn("HEAD moves during it are not reported", self.log_text())
        self.assertIn("HEAD moves during it are not reported", self.log_text())

    # -- a call without an id -----------------------------------------------------------------

    def test_a_late_capture_is_dropped_also_when_hermes_gave_the_call_no_id(self):
        r = self.make_router(hook_watchdog_s=0.3)
        a = r.adapter_for("alpha", "")
        self.stall_method(a, "watch_begin")  # stuck after the snapshot was kept (under anon-...)
        cmd = f"cd {self.wt} && echo hi > src/late.md"
        self.assertIsNone(r.pre_tool_call(tool_name="terminal", args={"command": cmd}, tool_call_id=""))
        self.assertEqual(len(a.pending), 1, "the snapshot was kept before the watchdog fired")
        self.release.set()
        self.assertTrue(self.settle())
        self.assertEqual(a.pending, {}, "dropped with the late hook, id or not")
        self.assertEqual(a._watch, {}, "and the HEAD watch a late hook would have begun is not kept")
        self.assertFalse(any(act["runs"] for act in a.activity.values()), "and its capture window")


class StatusReadTests(WatchdogCase):
    def write(self, name, snap, age=0.0):
        p = self.dir / name
        p.write_text(json.dumps(snap))
        if age:
            t = time.time() - age
            os.utime(p, (t, t))
        return p

    def setUp(self):
        super().setUp()
        self.dir = self.tmp / "status"
        self.dir.mkdir()

    def test_files_are_parsed_once_per_change_and_old_ones_are_not_opened(self):
        a = self.write("a-1.json", {"change": "a"})
        self.write("b-1.json", {"change": "b"}, age=7200)
        self.write("mine-1.json", {"change": "me"})
        (self.dir / "junk.json").write_text("{not json")
        (self.dir / "a-1.tmp").write_text("{}")
        opened = []
        real_open = open

        def spy(path, *args, **kw):
            opened.append(os.path.basename(str(path)))
            return real_open(path, *args, **kw)

        weft_adapter.open = spy  # module-global lookup: only status_snapshots' own open sees it
        self.addCleanup(lambda: delattr(weft_adapter, "open"))
        got = status_snapshots(self.dir, self.dir / "mine-1.json", time.time() - 3600)
        self.assertEqual([s["change"] for s in got], ["a"])
        self.assertEqual(sorted(opened), ["a-1.json", "junk.json"], "the old file and our own were never opened")
        opened.clear()
        self.assertEqual(sorted(s["change"] for s in status_snapshots(self.dir, None, time.time() - 3600)),
                         ["a", "me"])
        self.assertEqual(opened, ["mine-1.json"], "unchanged files come from the cache")
        opened.clear()
        time.sleep(0.01)
        a.write_text(json.dumps({"change": "a2"}))
        got = status_snapshots(self.dir, self.dir / "mine-1.json", time.time() - 3600)
        self.assertEqual([s["change"] for s in got], ["a2"], "a rewritten file is read again")
        self.assertEqual(opened, ["a-1.json"])

    def test_no_directory_or_a_missing_one_is_empty(self):
        self.assertEqual(status_snapshots(None, None, 0), [])
        self.assertEqual(status_snapshots(self.tmp / "nope", None, 0), [])


if __name__ == "__main__":
    unittest.main()
