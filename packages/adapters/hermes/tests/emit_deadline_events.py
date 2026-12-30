"""Print the Submit bodies an enforce repo's plugin sends around its hook deadline, as JSON: the
check of an edit, and the edit and terminal changes a late ``post_tool_call`` reports.

Driven by src/deadline-schema.test.ts, which validates each body with @weft/protocol's validator.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "plugin"))
sys.path.insert(0, str(HERE))

from test_hook_deadline import DeadlineCase  # noqa: E402


class Emit(DeadlineCase):
    bodies: list = []

    def runTest(self) -> None:
        r = self.make_router(modes={"alpha": "enforce"}, hook_watchdog_s=2.0)
        a = r.adapter_for("alpha", "")
        path = self.alpha / "src" / "a.md"
        for call, method in ((self.edit(), "_current"), (self.terminal("t1"), "_close_window")):
            assert r.pre_tool_call(**call) is None
            real = getattr(a, method)
            self.release.clear()
            setattr(a, method, lambda *x, real=real, **kw: self.release.wait(10) and real(*x, **kw))
            path.write_text(path.read_text() + "more\n")
            r.post_tool_call(**call)  # passes its deadline
            setattr(a, method, real)
            self.release.set()
            assert self.settle(lambda: r._running == 0) and r.flush(5)
        Emit.bodies = [{"type": "submit", "mode": c[2], "event": c[3]} for c in a.client.submits()]


if __name__ == "__main__":
    result = Emit().run()
    if not result.wasSuccessful():
        sys.exit("\n".join(t for _, t in result.failures + result.errors))
    print(json.dumps(Emit.bodies))
