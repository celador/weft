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
from test_multirepo import Workspace  # noqa: E402
from weft import adapter as weft_adapter  # noqa: E402
from weft import legacy_config, standalone  # noqa: E402
from weft.adapter import MAX_LATE_HOOKS, WeftRouter, status_snapshots  # noqa: E402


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
        real = getattr(self.router, method)

        def slow(*a, **kw):
            self.release.wait(10)
            return real(*a, **kw)

        setattr(self.router, method, slow)

    def log_text(self):
        return self.log.read_text() if self.log.exists() else ""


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
