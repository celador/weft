"""The one way the plugin runs git: bounded in time and in number. Stdlib only, no relative imports.

``subprocess.run(timeout=)`` does not hold its timeout on a loaded machine: the time to start the
child is not counted, and after the kill it waits without a limit for the child (and for whoever
still holds its output pipe) to go away. A ``git status`` with a 10 s limit came back after 48 s on
2026-12-30 (load average 130-250). Here:

- the clock starts before the child does, and before the wait for a slot;
- a child runs in its own process group; past the limit the whole group is killed and the caller
  returns at once. A background thread reaps the child whenever it does end;
- at most ``MAX_GIT_PROCS`` gits run at once in this process, for every session and repo. A killed
  child keeps its slot until it is really gone; when only such children are left, calls give up at
  once instead of waiting for a slot.

(The time the OS takes to start a child cannot be cut short from here: a hook's own deadline,
``WeftRouter._guarded``, covers it.)
"""

from __future__ import annotations

import os
import signal
import subprocess
import threading
import time
from typing import Any, List, NamedTuple, Optional

MAX_GIT_PROCS = 8
REAP_EVERY_S = 0.1

_SLOTS = threading.BoundedSemaphore(MAX_GIT_PROCS)
_LOCK = threading.Lock()
_killed: List[Any] = []  # killed children not reaped yet; each still holds its slot
_reaper: Optional[threading.Thread] = None


class Result(NamedTuple):
    returncode: int
    stdout: str


def unreaped() -> int:
    """Killed children that have not ended yet."""
    return len(_killed)


def run_git(directory: Any, *args: str, timeout: float) -> Optional[Result]:
    """``git -C directory args...``; None when it could not run or did not end within ``timeout``
    seconds (waiting for a slot and starting it included). Never raises, never waits longer."""
    until = time.monotonic() + timeout
    if timeout <= 0 or unreaped() >= MAX_GIT_PROCS or not _SLOTS.acquire(timeout=timeout):
        return None
    handed_over = False
    try:
        if time.monotonic() >= until:
            return None
        proc = subprocess.Popen(
            ["git", "-C", str(directory), *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True, start_new_session=True,  # (its own group, for the kill)
            # GIT_OPTIONAL_LOCKS=0: a read-only call killed by the timeout must not leave index.lock behind.
            env={**os.environ, "GIT_OPTIONAL_LOCKS": "0"})
        try:
            out, _ = proc.communicate(timeout=max(0.0, until - time.monotonic()))
            return Result(proc.returncode, out)
        finally:
            if proc.returncode is None:  # timed out (or reading it failed)
                handed_over = True
                _kill(proc)
    except (OSError, ValueError, subprocess.SubprocessError):  # (ValueError: output that is not text)
        return None
    finally:
        if not handed_over:
            _SLOTS.release()


def _kill(proc: Any) -> None:
    """Kill ``proc``'s group and leave the waiting to the reaper thread."""
    global _reaper
    try:
        os.killpg(proc.pid, signal.SIGKILL)  # (not reaped yet, so the pid is still this child's)
    except OSError:
        pass
    with _LOCK:
        _killed.append(proc)
        if _reaper is None or not _reaper.is_alive():
            _reaper = threading.Thread(target=_reap, name="weft-git-reaper", daemon=True)
            try:
                _reaper.start()
            except RuntimeError:  # no thread to be had: the next kill tries again
                _reaper = None


def _reap() -> None:
    global _reaper
    while True:
        with _LOCK:
            if not _killed:
                _reaper = None
                return
            batch = list(_killed)
        for proc in batch:
            if proc.poll() is None:
                continue
            try:
                proc.stdout.close()
            except OSError:
                pass
            with _LOCK:
                _killed.remove(proc)
            _SLOTS.release()
        time.sleep(REAP_EVERY_S)
