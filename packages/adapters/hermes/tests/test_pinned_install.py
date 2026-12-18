"""A pinned git install of plugin/weft (what ``hermes plugins install <repo>#<subdir> --ref <sha>``
places) runs adapter-config mode on its own: no development installer, no analyze.mjs.

Irios Cloud's runner names its config with ``WEFT_HERMES_CONFIG``; before legacy_config.py lived in
the plugin tree, ``Config.load`` found no reader there and silently turned Weft off.

Run: python3 -m unittest discover -s tests -v   (from packages/adapters/hermes)
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

PKG = Path(__file__).resolve().parents[1]
PLUGIN = PKG / "plugin" / "weft"

# The same shape otto-cloud's container/cloud_worker.py writes (agent hermes-cloud, one token per repo).
SAMPLE = {
    "url": "http://127.0.0.1:9",
    "agents": {
        "cloud": {"agent": "hermes-cloud", "tokens": {"otto-cloud": {"token": "test-token-not-secret"}}},
        "default": {"agent": "hermes-cloud", "tokens": {"otto-cloud": {"token": "test-token-not-secret"}}},
    },
    "projects": {"dirs": [], "repos": {}},
    "roots": [],
    "modes": {"otto-cloud": "advise"},
    "default_mode": "advise",
    "auto_land": False,
    "land_tokens": {"otto-cloud": {"url": "http://127.0.0.1:9", "token": "land-token-not-secret"}},
}

PROBE = r"""
import json, sys
import weft
import weft.adapter as a
import weft.land as land
import weft.legacy_config as lc
assert a.installer_managed(), "WEFT_HERMES_CONFIG set -> adapter-config mode"
cfg = a.Config.load()
assert cfg is not None, "Config.load returned None: adapter-config mode is off"
chosen = a._load_config()
raw = land.load_config()
print(json.dumps({
    "weft_file": weft.__file__, "adapter_file": a.__file__, "legacy_file": lc.__file__,
    "url": cfg.url, "agent": cfg.agent, "profile": cfg.profile, "repos": sorted(cfg.tokens),
    "mode": cfg.mode_for("otto-cloud"), "auto_land": cfg.auto_land, "analyzer": cfg.analyzer,
    "chosen_standalone": chosen.links is not None, "land_raw_keys": sorted(raw),
    "land_tokens_repos": sorted(raw.get("land_tokens") or {}),
}))
"""


def tracked_files() -> list[str]:
    p = subprocess.run(["git", "ls-files", "-z", "--", "."], cwd=PLUGIN, capture_output=True, text=True)
    if p.returncode != 0:
        raise unittest.SkipTest(f"not a git checkout: {p.stderr.strip()}")
    return [f for f in p.stdout.split("\0") if f]


class PinnedInstallTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="weft-pinned-")).resolve()
        self.home = self.tmp / "hermes"
        self.dest = self.home / "plugins" / "weft"
        for rel in tracked_files():
            (self.dest / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(PLUGIN / rel, self.dest / rel)
        self.config = self.tmp / "weft" / "hermes-adapter.json"
        self.config.parent.mkdir(parents=True)
        self.config.write_text(json.dumps(SAMPLE, indent=1))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def env(self, **extra: str) -> dict:
        # A Weft-launched host (cloud runner, kanban worker) pins these; the probe must not inherit them.
        env = {k: v for k, v in os.environ.items()
               if not k.startswith(("WEFT_", "HERMES_", "PYTHON"))}
        env.update({"HERMES_HOME": str(self.home), "HERMES_PROFILE": "cloud",
                    "WEFT_HERMES_CACHE": str(self.tmp / "cache"), "PYTHONDONTWRITEBYTECODE": "1"}, **extra)
        return env

    def probe(self, **extra: str) -> subprocess.CompletedProcess:
        # -I: isolated (no user site, no PYTHONPATH); only the installed plugins dir is importable.
        return subprocess.run([sys.executable, "-I", "-c", f"import sys; sys.path.insert(0, {str(self.dest.parent)!r})\n" + PROBE],
                              cwd=self.tmp, env=self.env(**extra), capture_output=True, text=True, timeout=60)

    def test_git_tree_is_complete_for_adapter_config_mode(self):
        names = {p.name for p in self.dest.iterdir()}
        # otto-cloud container/cloud_worker.py PLUGIN_REQUIRED
        for f in ("plugin.yaml", "__init__.py", "adapter.py", "wcp.py", "legacy_config.py"):
            self.assertIn(f, names)
        self.assertNotIn("INSTALLED.json", names, "a git install has no installer manifest")
        self.assertNotIn("analyze.mjs", names, "built bundles are never committed to the plugin tree")

    def test_config_load_from_git_only_copy(self):
        p = self.probe(WEFT_HERMES_CONFIG=str(self.config))
        self.assertEqual(p.returncode, 0, p.stderr)
        out = json.loads(p.stdout.strip().splitlines()[-1])
        for key in ("weft_file", "adapter_file", "legacy_file"):
            self.assertTrue(out[key].startswith(str(self.dest)), (key, out[key]))
        self.assertEqual((out["url"], out["agent"], out["profile"]), ("http://127.0.0.1:9", "hermes-cloud", "cloud"))
        self.assertEqual(out["repos"], ["otto-cloud"])
        self.assertEqual(out["mode"], "advise")
        self.assertFalse(out["auto_land"])
        self.assertIsNone(out["analyzer"], "no analyze.mjs in a git install: the built-in pyanalyze is used")
        self.assertFalse(out["chosen_standalone"], "WEFT_HERMES_CONFIG selects adapter-config mode")
        self.assertIn("land_tokens", out["land_raw_keys"])
        self.assertEqual(out["land_tokens_repos"], ["otto-cloud"])
        self.assertNotIn("test-token-not-secret", p.stdout + p.stderr)

    def test_without_config_env_stays_standalone(self):
        # A catalog user (no WEFT_HERMES_CONFIG, no INSTALLED.json) never reaches legacy_config.
        code = (f"import sys; sys.path.insert(0, {str(self.dest.parent)!r})\n"
                "import weft.adapter as a\n"
                "print(a.installer_managed())\n")
        p = subprocess.run([sys.executable, "-I", "-c", code], cwd=self.tmp, env=self.env(),
                           capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(p.stdout.strip(), "False")


if __name__ == "__main__":
    unittest.main()
