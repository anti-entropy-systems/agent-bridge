"""The Bridge's link to the Antigravity App it runs under.

The App injects ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN into the bridge_server sidecar's environment
once, at start. They name one language_server process. When the App restarts, that language_server is gone, but
the Bridge (a child of it) keeps running with the dead address and holds the port, so the new sidecar's Bridge
can never start. So a sidecar Bridge watches its LS address and exits once it stays unreachable; the App's
sidecar restart brings up a Bridge with the fresh address. A Bridge started without the address (a terminal,
pipx) has no link and is never watched.
"""

from __future__ import annotations

import os
import socket
import threading
from typing import Callable, Mapping
from urllib.parse import urlsplit

WATCH_INTERVAL_SEC = 15
WATCH_FAILURES = 3  # consecutive unreachable probes before the Bridge gives up (about 45 s)
PROBE_TIMEOUT_SEC = 2
UNREACHABLE_HINT = "Antigravity LS address unreachable - Antigravity probably restarted"


def ls_endpoint(addr: str | None) -> tuple[str, int] | None:
    """(host, port) of an LS address given as host:port or a URL; None when it is empty or unusable."""
    if not addr:
        return None
    parts = urlsplit(addr if addr.startswith(("http://", "https://")) else "http://" + addr)
    try:
        port = parts.port or (443 if parts.scheme == "https" else 80)
    except ValueError:
        return None
    if not parts.hostname:
        return None
    # The App gives `localhost`, the LS listens on 127.0.0.1 only, and on Windows a connect to ::1 first costs ~2 s.
    return ("127.0.0.1" if parts.hostname == "localhost" else parts.hostname, port)


def reachable(endpoint: tuple[str, int], timeout: float = PROBE_TIMEOUT_SEC) -> bool:
    """Whether something accepts a TCP connection at the endpoint."""
    try:
        with socket.create_connection(endpoint, timeout=timeout):
            return True
    except OSError:
        return False


def link_state(env: Mapping[str, str] = os.environ) -> dict:
    """What /api/health shows: {"sidecar": bool, "reachable": bool | None} (None: not a sidecar, or an address
    that cannot be probed), plus a plain "detail" when the LS is unreachable."""
    sidecar = bool(env.get("ANTIGRAVITY_LS_ADDRESS") and env.get("ANTIGRAVITY_CSRF_TOKEN"))
    endpoint = ls_endpoint(env.get("ANTIGRAVITY_LS_ADDRESS")) if sidecar else None
    if endpoint is None:
        return {"sidecar": sidecar, "reachable": None}
    up = reachable(endpoint)
    state: dict = {"sidecar": True, "reachable": up}
    if not up:
        state["detail"] = UNREACHABLE_HINT
    return state


def watch(on_gone: Callable[[], None], env: Mapping[str, str] = os.environ, interval: float = WATCH_INTERVAL_SEC,
          failures: int = WATCH_FAILURES, probe: Callable[[tuple[str, int]], bool] = reachable
          ) -> threading.Event | None:
    """Start a daemon thread that calls on_gone() once after `failures` consecutive unreachable probes of the
    LS address, then stops. Returns an Event that stops the watch, or None when there is nothing to watch."""
    endpoint = ls_endpoint(env.get("ANTIGRAVITY_LS_ADDRESS"))
    if endpoint is None:
        return None
    stop = threading.Event()

    def loop() -> None:
        missed = 0
        while not stop.wait(interval):
            missed = 0 if probe(endpoint) else missed + 1
            if missed >= failures:
                on_gone()
                return

    threading.Thread(target=loop, name="antigravity-link-watch", daemon=True).start()
    return stop
