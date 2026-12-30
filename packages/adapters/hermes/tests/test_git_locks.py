"""A read-only git call the adapter kills at its timeout leaves no ``index.lock`` behind.

``git status`` takes ``.git/index.lock`` to refresh the index; killed while it holds the lock, it
leaves the empty file and every later commit/rebase/pull in that checkout fails. Real git does
this (reproduced: kill ``git status`` once the lock appears, 8 of 8 runs leave it), but only in a
narrow window, so these tests put a stub ``git`` first on PATH that takes the lock exactly as
real git does unless ``GIT_OPTIONAL_LOCKS=0`` is set, then hangs until the timeout kills it.

Run: python3 -m unittest discover -s tests -v   (from packages/adapters/hermes)
"""

from __future__ import annotations

import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "plugin"))

from weft import adapter, gitproc, land, worktrees  # noqa: E402

STUB = """#!/bin/sh
# usage: git -C <dir> ...  (takes the index lock like a refreshing git, unless told not to)
if [ "$GIT_OPTIONAL_LOCKS" != "0" ]; then : > "$2/.git/index.lock"; fi
exec sleep 5
"""


class KilledReadOnlyGitCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.repo = root / "repo"
        (self.repo / ".git").mkdir(parents=True)
        bindir = root / "bin"
        bindir.mkdir()
        stub = bindir / "git"
        stub.write_text(STUB)
        stub.chmod(stub.stat().st_mode | stat.S_IXUSR)
        self._path, self._opt = os.environ.get("PATH"), os.environ.pop("GIT_OPTIONAL_LOCKS", None)
        os.environ["PATH"] = f"{bindir}{os.pathsep}{self._path}"
        self.lock = self.repo / ".git" / "index.lock"

    def tearDown(self) -> None:
        os.environ["PATH"] = self._path or ""
        if self._opt is not None:
            os.environ["GIT_OPTIONAL_LOCKS"] = self._opt
        self.tmp.cleanup()

    def test_stub_takes_the_lock_without_the_setting(self) -> None:
        # the control: the stub does leave a lock when the call is killed with the default environment
        import subprocess
        with self.assertRaises(subprocess.TimeoutExpired):
            subprocess.run(["git", "-C", str(self.repo), "status"], capture_output=True, timeout=0.5)
        self.assertTrue(self.lock.exists())

    def test_adapter_git(self) -> None:
        self.assertIsNone(adapter.git(str(self.repo), "status", "--porcelain", timeout=0.5))
        self.assertFalse(self.lock.exists())

    def test_callers_own_value_does_not_win(self) -> None:
        os.environ["GIT_OPTIONAL_LOCKS"] = "1"
        try:
            adapter.git(str(self.repo), "status", "--porcelain", timeout=0.5)
        finally:
            del os.environ["GIT_OPTIONAL_LOCKS"]
        self.assertFalse(self.lock.exists())

    def test_land_git(self) -> None:
        self.assertIsNone(land.git(self.repo, "status", timeout=0.5))
        self.assertFalse(self.lock.exists())

    def test_ls_files_checks(self) -> None:
        # both ls-files helpers time out after 10 s in real use: shortened here
        real = gitproc.run_git

        def quick(*a, **kw):
            return real(*a, **{**kw, "timeout": 0.5})

        with mock.patch.object(adapter, "run_git", quick), mock.patch.object(worktrees, "run_git", quick):
            self.assertTrue(adapter._git_tracks(str(self.repo), "x"))
            self.assertTrue(worktrees.tracks_weft_dir(str(self.repo)))
        self.assertFalse(self.lock.exists())


if __name__ == "__main__":
    unittest.main()
