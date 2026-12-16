"""Minimal WCP v0.1 HTTP client (stdlib only; runs inside the Hermes Python process).

Spec: docs/protocol/wcp-v0.md (§2 transport, §8.2 session lifecycle, §11 errors).
Every call has a short timeout because Hermes bounds ``pre_tool_call`` hooks and fails
*closed* on timeout; the adapter itself fails *open* on any WcpError it gets from here.
"""

from __future__ import annotations

import contextlib
import json
import threading
import time
import urllib.error
import urllib.request
from typing import Any, Callable, Dict, Iterator, Optional

PROTOCOL = "wcp/0.1"
WCP_VERSION = "0.1"


class WcpError(Exception):
    """A protocol error (§11) or a transport failure (code ``transport``)."""

    def __init__(self, code: str, message: str, status: int = 0, details: Optional[dict] = None):
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message
        self.status = status
        self.details = details or {}


# ---------------------------------------------------------------------------- hook budget
# Hermes fails a ``pre_tool_call`` hook CLOSED when it runs past 30 s (and then suppresses the
# callback for a minute: every tool call of every session returns an error). The adapter
# therefore gives each hook call a wall-clock budget; every git / network wait on the hook's
# thread (and on the pool workers it hands work to) is clamped to what is left of it, and
# gives up (fails open) once it is spent.

_HOOK = threading.local()


def hook_deadline() -> Optional[float]:
    """The monotonic deadline of the hook call this thread is serving (None: not in a hook)."""
    return getattr(_HOOK, "deadline", None)


def hook_left() -> Optional[float]:
    """Seconds left of this thread's hook budget (None: no budget; may be <= 0)."""
    d = hook_deadline()
    return None if d is None else d - time.monotonic()


def hook_expired() -> bool:
    left = hook_left()
    return left is not None and left <= 0


def hook_share() -> int:
    """How many adapters the current hook call is still to serve, this one included."""
    return max(1, int(getattr(_HOOK, "share", 1) or 1))


@contextlib.contextmanager
def hook_budget(seconds: Optional[float] = None, until: Optional[float] = None,
                share: Optional[int] = None) -> Iterator[None]:
    """Bound this thread's git / network waits: ``seconds`` from now or until the monotonic
    ``until``. Nested budgets only ever tighten (the earliest deadline wins)."""
    old_deadline, old_share = hook_deadline(), getattr(_HOOK, "share", None)
    new = until if until is not None else (time.monotonic() + seconds if seconds is not None else None)
    if new is not None and (old_deadline is None or new < old_deadline):
        _HOOK.deadline = new
    if share is not None:
        _HOOK.share = share
    try:
        yield
    finally:
        _HOOK.deadline, _HOOK.share = old_deadline, old_share


def clamp_timeout(timeout: float) -> float:
    """``timeout`` limited to the hook budget left; <= 0 means the budget is spent."""
    left = hook_left()
    return timeout if left is None else min(timeout, left)


class CircuitBreaker:
    """Fail fast while the gateway is unreachable: a dead or slow gateway costs at most one
    timeout per ``cooldown`` seconds (shared by every repo session of the process).

    Closed -> a transport failure / 5xx opens it for ``cooldown`` s; every call in that window
    raises ``WcpError("circuit_open")`` without touching the network. After the window ONE
    trial call goes through (the window is re-armed first, so concurrent callers keep failing
    fast); success closes the breaker, failure keeps it open for another window.
    """

    def __init__(self, cooldown: float = 300.0, clock: Callable[[], float] = time.monotonic):
        self.cooldown = cooldown
        self.clock = clock
        self.open_until = 0.0
        self.failures = 0
        self.lock = threading.Lock()

    @property
    def is_open(self) -> bool:
        return self.open_until > self.clock()

    def before(self) -> None:
        with self.lock:
            if not self.failures:
                return
            now = self.clock()
            if now < self.open_until:
                raise WcpError("circuit_open", f"gateway unreachable; retrying in {int(self.open_until - now)}s")
            self.open_until = now + self.cooldown  # half-open: this caller is the trial

    def success(self) -> None:
        with self.lock:
            self.failures, self.open_until = 0, 0.0

    def failure(self) -> None:
        with self.lock:
            self.failures += 1
            self.open_until = self.clock() + self.cooldown


_BREAKERS: Dict[str, CircuitBreaker] = {}
_BREAKERS_LOCK = threading.Lock()


def breaker_for(base_url: str, cooldown: float = 300.0) -> CircuitBreaker:
    with _BREAKERS_LOCK:
        b = _BREAKERS.get(base_url)
        if b is None:
            b = _BREAKERS[base_url] = CircuitBreaker(cooldown)
        return b


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Never forward a repo-scoped credential or edit diff through a gateway redirect."""
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class WcpClient:
    def __init__(self, base_url: str, token: str, repo: str, timeout: float = 4.0,
                 breaker: Optional[CircuitBreaker] = None, breaker_cooldown: float = 300.0):
        self.base = base_url.rstrip("/")
        if not self.base.endswith("/v1"):
            self.base += "/v1"
        self.token = token
        self.repo = repo
        self.timeout = timeout
        self.breaker = breaker or breaker_for(self.base, breaker_cooldown)

    # -- transport -------------------------------------------------------------------------

    def _request(self, method: str, path: str, body: Any = None,
                 headers: Optional[Dict[str, str]] = None) -> Any:
        if hook_expired():  # before the breaker: a spent budget must not use up its trial call
            raise WcpError("budget", "hook time budget spent")
        self.breaker.before()
        try:
            out = self._send(method, path, body, headers)
        except WcpError as err:
            if err.code == "budget":
                raise  # our own deadline, not the gateway's health: the breaker learns nothing
            if err.code == "transport" or err.status >= 500:
                self.breaker.failure()
            else:
                self.breaker.success()  # the gateway answered: it is up
            raise
        self.breaker.success()
        return out

    def _send(self, method: str, path: str, body: Any = None,
              headers: Optional[Dict[str, str]] = None) -> Any:
        data = None if body is None else json.dumps(body).encode("utf-8")
        req = urllib.request.Request(self.base + path, data=data, method=method)
        req.add_header("Authorization", f"Bearer {self.token}")
        req.add_header("WCP-Version", WCP_VERSION)
        req.add_header("User-Agent", "weft-hermes-adapter/0.1")
        if data is not None:
            req.add_header("Content-Type", "application/json")
        for key, value in (headers or {}).items():
            req.add_header(key, value)
        timeout = max(0.05, clamp_timeout(self.timeout))
        clamped = timeout < self.timeout
        try:
            with urllib.request.build_opener(NoRedirect()).open(req, timeout=timeout) as resp:
                raw = resp.read()
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as err:
            try:
                payload = json.loads(err.read() or b"{}")
            except Exception:
                payload = {}
            finally:
                err.close()
            e = payload.get("error") if isinstance(payload, dict) else None
            if isinstance(e, dict):
                raise WcpError(str(e.get("code", "http")), str(e.get("message", "")), err.code,
                               e.get("details") if isinstance(e.get("details"), dict) else None)
            raise WcpError("http", f"HTTP {err.code}", err.code)
        except (urllib.error.URLError, TimeoutError, OSError, ValueError) as err:
            if clamped and (hook_left() or 0) < 0.1:  # we cut it short: not evidence the gateway is down
                raise WcpError("budget", "hook time budget spent")
            raise WcpError("transport", str(err))

    def _session_path(self, session: str, suffix: str = "") -> str:
        return f"/repos/{self.repo}/sessions/{session}{suffix}"

    # -- session lifecycle (§8.2) ---------------------------------------------------------

    def hello(self, agent: dict, capabilities: dict, task: Optional[dict] = None,
              change: Optional[str] = None, resume_session: Optional[str] = None) -> dict:
        body: Dict[str, Any] = {"type": "hello", "protocol": PROTOCOL, "agent": agent,
                                "capabilities": capabilities}
        if task:
            body["task"] = task
        if change:
            body["change"] = change
        if resume_session:
            body["resume_session"] = resume_session
        return self._request("POST", f"/repos/{self.repo}/sessions", body)

    def submit(self, session: str, mode: str, event: dict, inbox_ack: Optional[int] = None,
               idempotency_key: Optional[str] = None) -> dict:
        body: Dict[str, Any] = {"type": "submit", "mode": mode, "event": event}
        if inbox_ack:
            body["inbox_ack"] = inbox_ack
        headers = {"Idempotency-Key": idempotency_key[:128]} if idempotency_key else None
        return self._request("POST", self._session_path(session, "/events"), body, headers)

    def drain(self, session: str, ack: Optional[int] = None) -> dict:
        body: Dict[str, Any] = {"type": "inbox.drain"}
        if ack:
            body["ack"] = ack
        return self._request("POST", self._session_path(session, "/inbox"), body)

    def event(self, seq: int) -> dict:
        """One event of this client's repo (§9.3 observer read; needs the ``observe`` scope, which
        space agent tokens carry). Used to quote the change behind a diagnostic."""
        return self._request("GET", f"/repos/{self.repo}/events/{int(seq)}")

    def heartbeat(self, session: str) -> dict:
        return self._request("POST", self._session_path(session, "/heartbeat"), {"type": "heartbeat"})

    def gate(self, session: str, gate: str) -> dict:
        return self._request("POST", self._session_path(session, "/gate"), {"type": "gate", "gate": gate})

    def bye(self, session: str, reason: str = "") -> None:
        body = {"type": "bye", "reason": reason} if reason else {"type": "bye"}
        self._request("DELETE", self._session_path(session), body)
