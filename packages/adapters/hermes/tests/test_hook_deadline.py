"""A tool hook returns on a hard deadline and lets the tool run, whatever the Mac is doing.

2026-12-30, load average 130-250: one ``git status`` with a 10 s limit came back after 48 s, the
hook passed Hermes's 30 s limit, and Hermes refused every tool call of every session for a minute.
Here git is a program that ignores SIGTERM and leaves a child holding its output pipe (what makes
``subprocess.run`` wait long after its timeout), locks are held by other threads, and the gateway
accepts a connection and never answers.

Run: python3 -m unittest discover -s tests -v   (from packages/adapters/hermes)
"""

from __future__ import annotations

import os
import re
import shutil
import socket
import stat
import subprocess
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "plugin"))

from test_adapter import FakeClient, git  # noqa: E402
from test_multirepo import Workspace  # noqa: E402
import weft  # noqa: E402
from weft import adapter as A  # noqa: E402
from weft import gitproc, land, legacy_config, standalone, worktrees  # noqa: E402
from weft.adapter import WeftRouter  # noqa: E402
from weft.wcp import WcpClient  # noqa: E402

LIMIT = 1.5          # the deadline used here
SLACK = 1.0          # what a loaded test machine may add to a wait
SLEEP = "61.0737"    # the stuck git's sleep: a value nothing else on the machine uses


def stuck_processes() -> int:
    out = subprocess.run(["ps", "-A", "-ww", "-o", "command="], capture_output=True, text=True).stdout
    return sum(line.strip() == f"sleep {SLEEP}" for line in out.splitlines())


class DeadlineCase(Workspace):
    def setUp(self):
        super().setUp()
        self.alpha = self.gh / "alpha"
        self.wt = self.alpha / ".worktrees" / "t_2"
        git(self.alpha, "worktree", "add", "-q", "-b", "wt/t_2", str(self.wt))
        # (a call names ``wt``, the main checkout is the session's own, only this one is ``wide``)
        git(self.alpha, "worktree", "add", "-q", "-b", "wt/t_3", str(self.alpha / ".worktrees" / "t_3"))
        # a git that hangs while ``self.stuck`` exists, and is the real one otherwise
        self.stuck = self.tmp / "git-is-stuck"
        self.count = self.tmp / "git-calls"
        bindir = self.tmp / "bin"
        bindir.mkdir()
        fake = bindir / "git"
        fake.write_text("#!/bin/sh\n"
                        f"if [ -e '{self.stuck}' ]; then\n"
                        f"  echo x >> '{self.count}'\n"
                        "  trap '' TERM\n"
                        f"  sleep {SLEEP}\n"
                        "  exit 0\n"
                        "fi\n"
                        f"exec '{shutil.which('git')}' \"$@\"\n")
        fake.chmod(fake.stat().st_mode | stat.S_IXUSR)
        env = mock.patch.dict(os.environ, {"PATH": f"{bindir}{os.pathsep}{os.environ['PATH']}"})
        env.start()
        self.addCleanup(env.stop)
        A._WIDE_SKIP_LOGGED_AT.clear()
        self.holding = []
        self.release = threading.Event()
        self.addCleanup(self.release.set)

    def tearDown(self):
        self.release.set()
        self.stuck.unlink(missing_ok=True)
        for t in self.holding:
            t.join(5)
        if hasattr(self, "router"):
            self.router.close()
        super().tearDown()

    def make_router(self, client=None, **kw):
        kw.setdefault("hook_watchdog_s", LIMIT)
        self.router = WeftRouter(self.config({"alpha": "ta"}, **kw),
                                 client_factory=client or (lambda cfg: FakeClient()), heartbeat=False)
        return self.router

    def hold(self, lock):
        """Another thread holds ``lock`` until ``self.release``."""
        held = threading.Event()

        def run():
            with lock:
                held.set()
                self.release.wait(30)

        t = threading.Thread(target=run, daemon=True)
        t.start()
        self.assertTrue(held.wait(5))
        self.holding.append(t)

    def timed(self, fn, *a, **kw):
        t0 = time.monotonic()
        out = fn(*a, **kw)
        return out, time.monotonic() - t0

    def log_text(self):
        return self.log.read_text() if self.log.exists() else ""

    def settle(self, what, seconds=8.0):
        deadline = time.monotonic() + seconds
        while not what() and time.monotonic() < deadline:
            time.sleep(0.02)
        return what()

    def terminal(self, call_id="c1", opaque=False, **ids):
        cmd = f"cd {self.wt} && echo hi > src/new.md" + ("; eval \"$X\"" if opaque else "")
        return dict(tool_name="terminal", args={"command": cmd}, tool_call_id=call_id, **ids)

    def edit(self, call_id="e1", **ids):
        return dict(tool_name="write_file", args={"path": str(self.alpha / "src" / "a.md"), "content": "two\n"},
                    tool_call_id=call_id, **ids)

    def assert_in_time(self, r, *calls, limit=LIMIT + SLACK):
        for kw in calls:
            out, took = self.timed(r.pre_tool_call, **kw)
            self.assertIsNone(out, f"no block: {kw['tool_name']}")
            self.assertLess(took, limit, f"pre_tool_call {kw['tool_name']}")
            _, took = self.timed(r.post_tool_call, **kw)
            self.assertLess(took, limit, f"post_tool_call {kw['tool_name']}")


class StuckTests(DeadlineCase):
    def test_a_git_that_ignores_sigterm_never_holds_a_tool_call(self):
        for mode in ("advise", "enforce"):
            with self.subTest(mode=mode):
                self.stuck.unlink(missing_ok=True)
                r = self.make_router(modes={"alpha": mode})
                r.adapter_for("alpha", "")
                self.stuck.touch()
                self.assert_in_time(r, self.terminal(), self.edit(), self.terminal("c2", opaque=True))
                self.stuck.unlink()
                self.assertTrue(self.settle(lambda: r._running == 0), "every hook thread ended")
                self.assertTrue(self.settle(lambda: stuck_processes() == 0), "no git (or its child) is left behind")

    def test_a_git_already_running_when_post_starts_is_no_problem_either(self):
        r = self.make_router()
        self.assertIsNone(r.pre_tool_call(**self.terminal()))
        self.stuck.touch()
        _, took = self.timed(r.post_tool_call, **self.terminal())
        self.assertLess(took, LIMIT + SLACK)

    def test_locks_held_by_another_thread(self):
        r = self.make_router(modes={"alpha": "enforce"})
        a = r.adapter_for("alpha", "")
        a.ensure_session()
        for lock in (r.lock, a.lock, a.hello_lock):
            with self.subTest(lock=[k for o in (r, a) for k, v in vars(o).items() if v is lock]):
                self.release.clear()
                self.hold(lock)
                self.assert_in_time(r, self.terminal(), self.edit())
                self.release.set()
                self.assertTrue(self.settle(lambda: r._running == 0))

    def test_a_held_lock_does_not_hold_the_hooks_of_other_tools(self):
        r = self.make_router(modes={"alpha": "enforce"})
        a = r.adapter_for("alpha", "")
        a.ensure_session()
        a.outbox.append(("[weft] note", 0, 0))
        self.hold(r.lock)
        self.hold(a.lock)
        for fn, kw in ((r.pre_tool_call, dict(tool_name="read_file", args={}, tool_call_id="r1", session_id="s",
                                              conversation_id="c")),
                       (r.transform_tool_result, dict(tool_name="read_file", result="text"))):
            out, took = self.timed(fn, **kw)
            self.assertIsNone(out)
            self.assertLess(took, 1.0 + SLACK)
        self.assertEqual(len(a.outbox), 1, "the note was not lost: it waits for the next tool result")
        out, took = self.timed(r.pre_verify)
        self.assertIsNone(out)
        self.assertLess(took, LIMIT + SLACK)
        self.release.set()
        self.assertTrue(self.settle(lambda: r._running == 0))
        self.assertIn("[weft] note", r.transform_tool_result(tool_name="read_file", result="text"))

    def test_a_gateway_that_accepts_and_never_answers(self):
        server = socket.socket()
        self.addCleanup(server.close)
        server.bind(("127.0.0.1", 0))
        server.listen(16)
        url = f"http://127.0.0.1:{server.getsockname()[1]}"
        r = self.make_router(client=lambda cfg: WcpClient(url, "t", cfg.repo, timeout=20.0),
                             modes={"alpha": "enforce"})
        self.assert_in_time(r, self.edit(), self.terminal())
        r.adapter_for("alpha", "").session = "s1"  # an open session: now the gates ask the gateway too
        self.assert_in_time(r, dict(tool_name="kanban_complete", args={}, tool_call_id="k1"))
        out, took = self.timed(r.pre_verify)
        self.assertIsNone(out)
        self.assertLess(took, LIMIT + SLACK)

    def test_loading_the_plugin_config_is_bounded_too(self):
        r = self.make_router()
        go = threading.Event()
        self.addCleanup(go.set)

        def slow_load():
            go.wait(10)
            return r.cfg

        with mock.patch.multiple(A, _ADAPTER=None, _LOADED=False, _LOAD_TRIED_AT=0.0, _load_config=slow_load,
                                 HOOK_LOAD_WAIT_S=0.3):
            for hook in (weft._pre_tool_call, weft._post_tool_call, weft._transform_tool_result, weft._pre_verify):
                out, took = self.timed(hook, tool_name="terminal", args={"command": "ls"}, tool_call_id="c1")
                self.assertIsNone(out)
                self.assertLess(took, 0.3 + SLACK, hook.__name__)
            go.set()
            self.assertTrue(self.settle(lambda: A._ADAPTER is not None), "the load went on in the background")
            A.shutdown(wait=True)


class LateVerdictTests(DeadlineCase):
    def slow_reject(self, r):
        """The enforce adapter of alpha, its ``check`` verdict a reject that arrives on release."""
        a = r.adapter_for("alpha", "")
        a.ensure_session()
        real = a.client.submit

        def submit(session, mode, event, **kw):
            if mode == "check":
                self.release.wait(10)
                a.client.script["check"] = [{"verdict": "reject", "context": "LATE", "diagnostics": [
                    {"code": "stale_overwrite", "severity": "error", "symbol": "src/a.md#x"}]}]
            return real(session, mode, event, **kw)

        a.client.submit = submit
        return a

    def test_a_verdict_after_the_deadline_is_dropped(self):
        r = self.make_router(modes={"alpha": "enforce"}, hook_watchdog_s=0.5)
        a = self.slow_reject(r)
        out, took = self.timed(r.pre_tool_call, **self.edit())
        self.assertIsNone(out, "enforce fails open at the deadline, like an unreachable gateway")
        self.assertLess(took, 0.5 + SLACK)
        self.assertTrue(self.settle(lambda: a.pending == {}), "its before-picture is dropped at the deadline...")
        self.assertFalse(any(act["edits"] for act in a.activity.values()), "...and its capture window")
        self.release.set()
        self.assertTrue(self.settle(lambda: r._running == 0))
        self.assertEqual(a.outbox, [], "the late verdict reaches nobody")
        self.assertEqual(dict(a.blocked_edits), {}, "and arms no retry guard")

        # the next call: checked, captured and reported as if nothing had happened
        a.client.script["check"] = []
        a.client.submit = FakeClient.submit.__get__(a.client)
        self.assertIsNone(r.pre_tool_call(**self.edit("e2")))
        (self.alpha / "src" / "a.md").write_text("two\n")
        r.post_tool_call(**self.edit("e2"))
        self.assertTrue(r.flush(5))
        events = [s[3] for s in a.client.submits("commit")]
        self.assertEqual([(e["files"], e["tool"]["call_id"]) for e in events], [(["src/a.md"], "e2")])
        self.assertIn("-one", events[0]["diff"])
        self.assertIn("+two", events[0]["diff"])

    def test_a_late_gate_refusal_is_dropped(self):
        r = self.make_router(modes={"alpha": "enforce"}, hook_watchdog_s=0.5)
        a = r.adapter_for("alpha", "")
        a.ensure_session()

        def gate(session, name):
            self.release.wait(10)
            return {"allow": False, "reason": "open errors", "open_errors": [{"symbol": "src/a.md#x"}]}

        a.client.gate = gate
        self.assertIsNone(r.pre_tool_call(tool_name="kanban_complete", args={}, tool_call_id="k1"))
        self.assertTrue(self.settle(lambda: r._late == 1))
        self.release.set()
        self.assertTrue(self.settle(lambda: r._running == 0))
        self.assertEqual(a.refusals, {}, "not counted as a refusal the agent insisted past")

    def test_a_late_enforce_report_is_sent_although_the_hooks_budget_is_spent(self):
        r = self.make_router(modes={"alpha": "enforce"}, hook_watchdog_s=0.5)
        a = r.adapter_for("alpha", "")
        a.ensure_session()
        self.assertIsNone(r.pre_tool_call(**self.edit()))
        (self.alpha / "src" / "a.md").write_text("two\n")
        real, budgets = a._current, []
        a._current = lambda p: self.release.wait(10) and real(p)
        submit = a.client.submit
        a.client.submit = lambda *x, **kw: budgets.append(A.hook_expired()) or submit(*x, **kw)
        r.post_tool_call(**self.edit())
        self.release.set()
        self.assertTrue(self.settle(lambda: r._running == 0))
        self.assertTrue(r.flush(5))
        self.assertEqual(budgets, [False], "a real client refuses to send once the hook's budget is spent")


class NoPileUpTests(DeadlineCase):
    def test_a_second_session_is_not_held_by_an_abandoned_run(self):
        r = self.make_router(modes={"alpha": "enforce"}, hook_watchdog_s=0.5)
        r.adapter_for("alpha", "")
        real = r._pre_tool_call
        first = threading.Event()

        def stuck_once(*a, **kw):
            if not first.is_set():
                first.set()
                with r.lock:  # the worst case: it hangs with the router's lock held
                    self.release.wait(20)
            return real(*a, **kw)

        r._pre_tool_call = stuck_once
        r.cfg.hook_watchdog_s = 0.5
        self.assertIsNone(r.pre_tool_call(**self.terminal("c1", session_id="one", conversation_id="one")))
        self.assertEqual(r._late, 1)
        r.cfg.hook_watchdog_s = 12.0
        ids = dict(session_id="two", conversation_id="two")
        for kw in (self.terminal("c2", **ids), self.edit("e2", **ids),
                   dict(tool_name="read_file", args={}, tool_call_id="r2", **ids)):
            for hook in (r.pre_tool_call, r.post_tool_call):
                out, took = self.timed(hook, **kw)
                self.assertIsNone(out)
                self.assertLess(took, 1.0, f"{hook.__name__} {kw['tool_name']}")

    def test_while_a_run_is_abandoned_named_worktrees_are_captured_and_wide_ones_are_not(self):
        r = self.make_router(hook_watchdog_s=12.0)
        a = r.adapter_for("alpha", "")
        r._late = 1
        try:
            self.assertIsNone(r.pre_tool_call(**self.terminal("c1", opaque=True)))
            pend = a.pending.get("c1")
            self.assertIsNotNone(pend, "a healthy git still gets the named worktree in time")
            self.assertEqual({p.reach for p in (pend, *pend.more)} - {"named", "own"}, set())
        finally:
            r._late = 0
        self.assertIn("wide capture skipped: an earlier hook is still running past its deadline", self.log_text())

    def test_git_processes_are_capped_for_the_whole_process(self):
        self.stuck.touch()
        n = gitproc.MAX_GIT_PROCS + 6
        threads = [threading.Thread(target=gitproc.run_git, args=(self.wt, "status"), kwargs={"timeout": 2.0})
                   for _ in range(n)]
        for t in threads:
            t.start()
        peak = 0
        while any(t.is_alive() for t in threads):
            peak = max(peak, stuck_processes())
            time.sleep(0.1)
        self.assertGreater(peak, 0)
        self.assertLessEqual(peak, gitproc.MAX_GIT_PROCS)
        self.assertLessEqual(len(self.count.read_text().split()), gitproc.MAX_GIT_PROCS)
        self.stuck.unlink()
        self.assertTrue(self.settle(lambda: gitproc.unreaped() == 0))
        self.assertIsNotNone(gitproc.run_git(self.wt, "status", timeout=5.0), "every slot came back")


class GitProcessTests(DeadlineCase):
    def test_a_killed_git_is_never_waited_for(self):
        waits = []
        real = subprocess.Popen.wait

        def wait(proc, timeout=None):
            waits.append((threading.current_thread().name, timeout))
            return real(proc, timeout)

        self.stuck.touch()
        with mock.patch.object(subprocess.Popen, "wait", wait), \
                mock.patch.object(gitproc.os, "killpg", lambda pgid, sig: None):  # state U: a kill does nothing
            out, took = self.timed(gitproc.run_git, self.wt, "status", timeout=0.5)
            self.assertIsNone(out)
            self.assertLess(took, 0.5 + SLACK)
            self.assertEqual([w for w in waits if w[1] is None], [], "no wait without a limit")
            self.assertEqual(gitproc.unreaped(), 1, "handed to the reaper, its slot still taken")
        subprocess.run(["pkill", "-KILL", "-f", f"sleep {SLEEP}"])
        self.assertTrue(self.settle(lambda: gitproc.unreaped() == 0), "reaped once it did end")

    def test_when_only_unkillable_gits_hold_the_slots_calls_give_up_at_once(self):
        with mock.patch.object(gitproc, "_killed", [object()] * gitproc.MAX_GIT_PROCS):
            out, took = self.timed(gitproc.run_git, self.wt, "status", timeout=10.0)
        self.assertIsNone(out)
        self.assertLess(took, 0.5)

    def test_every_git_call_of_the_plugin_goes_through_the_one_runner(self):
        plugin = HERE.parent / "plugin" / "weft"
        for path in sorted(plugin.glob("*.py")):
            if path.name != "gitproc.py":
                self.assertIsNone(re.search(r"\[\s*[\"']git[\"']", path.read_text()), path.name)

    def test_its_own_group_no_optional_locks_no_stdin(self):
        seen = {}
        real = subprocess.Popen

        def popen(args, **kw):
            seen.update(kw, args=args)
            return real(args, **kw)

        with mock.patch.object(gitproc.subprocess, "Popen", popen):
            for call in (lambda: A.git(str(self.wt), "status"), lambda: land.git(self.wt, "status"),
                         lambda: land.is_ancestor(self.wt, "HEAD", "HEAD"),
                         lambda: worktrees.tracks_weft_dir(str(self.wt)), lambda: A._git_tracks(str(self.wt), "x")):
                seen.clear()
                call()
                self.assertTrue(seen["start_new_session"])
                self.assertEqual(seen["env"]["GIT_OPTIONAL_LOCKS"], "0")
                self.assertEqual(seen["stdin"], subprocess.DEVNULL)
        self.assertTrue(land.is_ancestor(self.wt, "HEAD", "HEAD"))
        self.assertFalse(worktrees.tracks_weft_dir(str(self.wt)))


class LoadTests(DeadlineCase):
    def reaches(self, load, call_id, **kw):
        with mock.patch.object(A.os, "getloadavg", lambda: (load * (os.cpu_count() or 1), 0.0, 0.0)):
            self.assertIsNone(self.router.pre_tool_call(**self.terminal(call_id, opaque=True)))
        pend = self.router.adapter_for("alpha", "").pending.get(call_id)
        return {p.reach for p in (pend, *pend.more)}

    def test_wide_captures_are_shed_above_the_load_limit(self):
        self.make_router(hook_watchdog_s=12.0, shed_load_per_cpu=4.0)
        self.assertIn("wide", self.reaches(1.0, "c1"))
        self.assertNotIn("wide", self.reaches(9.0, "c2"))
        self.assertTrue(self.reaches(9.0, "c3"), "named / own worktrees are still captured")
        self.assertEqual(self.log_text().count("wide capture skipped: load 9.0 per CPU (limit 4)"), 1,
                         "logged at most once a minute")

    def test_the_setting(self):
        path = self.tmp / "hermes-adapter.json"
        base = '{"url": "http://fake", "agents": {"test": {"agent": "hermes-test", "tokens": {"alpha": "ta"}}}'
        for raw, want in (("", 4.0), (', "shed_load_per_cpu": 9', 9.0), (', "shed_load_per_cpu": 0', 0.0),
                          (', "shed_load_per_cpu": NaN', 4.0)):
            path.write_text(base + raw + "}")
            self.assertEqual(legacy_config.load(path, "test").shed_load_per_cpu, want, raw)
        self.assertEqual(standalone.Settings.read(lambda k, d=None: d).shed_load_per_cpu, 4.0)
        self.make_router(hook_watchdog_s=12.0, shed_load_per_cpu=0.0)
        self.assertIn("wide", self.reaches(500.0, "c1"), "0 never sheds")


class TimingLogTests(DeadlineCase):
    def test_a_slow_hook_is_logged_with_where_the_time_went(self):
        r = self.make_router(modes={"alpha": "enforce"}, hook_watchdog_s=12.0)
        a = r.adapter_for("alpha", "")
        a.ensure_session()
        real = a.client.submit
        a.client.submit = lambda *x, **kw: (time.sleep(0.5), real(*x, **kw))[1]
        with mock.patch.object(A, "SLOW_HOOK_S", 0.3):
            r.pre_tool_call(**self.edit())
        self.assertRegex(self.log_text(), r"hook pre_tool_call took \d+\.\ds: gateway 0\.\ds")
        n = self.log_text().count(" took ")
        r.pre_tool_call(tool_name="terminal", args={"command": "ls", "workdir": str(self.tmp)}, tool_call_id="q")
        self.assertEqual(self.log_text().count(" took "), n, "a quick one is not")

    def test_the_deadline_line_says_what_it_was_doing(self):
        r = self.make_router(hook_watchdog_s=0.6)
        r.adapter_for("alpha", "")
        with mock.patch.object(A.WeftAdapter, "_capture", lambda *a: self.release.wait(10) and []):
            self.assertIsNone(r.pre_tool_call(**self.terminal()))
            self.release.set()
            self.assertTrue(self.settle(lambda: r._running == 0))
        self.assertRegex(self.log_text(), r"hook pre_tool_call took 0\.\ds: capture 0\.\ds.*still running after the 0\.6s "
                                          r"deadline, in capture; the tool runs")


class SettingTests(unittest.TestCase):
    def test_the_default_is_12_s_and_nothing_above_20_s_or_unbounded_is_accepted(self):
        self.assertEqual(A.Config(url="", repo="", token="", agent="", profile="", roots=[]).hook_watchdog_s, 12.0)
        for raw, want in ((None, 12.0), (7, 7.0), (20, 20.0), (20.1, 12.0), (999, 12.0), (0, 12.0), (-1, 12.0),
                          (float("inf"), 12.0), (float("nan"), 12.0), (True, 12.0), ("x", 12.0)):
            self.assertEqual(standalone.deadline_seconds(raw), want, raw)
            self.assertEqual(standalone.Settings.read(lambda k, d=None: raw if k == "hook_watchdog_s" else d)
                             .hook_watchdog_s, want, raw)


if __name__ == "__main__":
    unittest.main()
