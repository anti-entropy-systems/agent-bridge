"""The Bridge's link to the Antigravity App: a sidecar Bridge exits when its LS address stays dead (so the new
sidecar can take over after an App restart), shows the link in /api/health, and says so plainly when a launch
hits a dead address. A Bridge without the address is never watched."""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import threading
import time

import pytest

from agent_bridge import antigravity_link, service
from agent_bridge.service import BridgeError

from conftest_http import live, start_server  # noqa: F401 (fixtures)
from test_entrypoint import bridge_env, free_port


def dead_port() -> int:
    return free_port()  # nothing listens once the probe socket is closed


def listener() -> socket.socket:
    srv = socket.socket()
    srv.bind(("127.0.0.1", 0))
    srv.listen()
    return srv


@pytest.mark.parametrize("addr, expected", [
    ("127.0.0.1:5555", ("127.0.0.1", 5555)), ("http://127.0.0.1:5555", ("127.0.0.1", 5555)),
    ("https://localhost", ("127.0.0.1", 443)), ("", None), (None, None), ("host:notaport", None),
])
def test_ls_endpoint(addr, expected):
    assert antigravity_link.ls_endpoint(addr) == expected


def test_link_state_standalone_has_no_link():
    assert antigravity_link.link_state({}) == {"sidecar": False, "reachable": None}
    assert antigravity_link.link_state({"ANTIGRAVITY_LS_ADDRESS": "127.0.0.1:1"}) == {"sidecar": False,
                                                                                    "reachable": None}


def test_link_state_reports_reachable_and_unreachable():
    srv = listener()
    env = {"ANTIGRAVITY_CSRF_TOKEN": "t", "ANTIGRAVITY_LS_ADDRESS": f"127.0.0.1:{srv.getsockname()[1]}"}
    try:
        assert antigravity_link.link_state(env) == {"sidecar": True, "reachable": True}
    finally:
        srv.close()
    state = antigravity_link.link_state(env)
    assert state["sidecar"] is True and state["reachable"] is False
    assert "probably restarted" in state["detail"]


def test_health_shows_the_antigravity_link(live, monkeypatch):
    for name in ("ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_CSRF_TOKEN"):
        monkeypatch.delenv(name, raising=False)
    with live.client() as client:
        assert client.get("/api/health").json()["antigravity"] == {"sidecar": False, "reachable": None}
        monkeypatch.setenv("ANTIGRAVITY_CSRF_TOKEN", "t")
        monkeypatch.setenv("ANTIGRAVITY_LS_ADDRESS", f"127.0.0.1:{dead_port()}")
        health = client.get("/api/health").json()
    assert health["ok"] is True
    assert health["antigravity"]["reachable"] is False and "probably restarted" in health["antigravity"]["detail"]


def test_a_launch_against_a_dead_ls_address_says_the_app_probably_restarted():
    with pytest.raises(BridgeError) as info:
        service._create_conversation(f"127.0.0.1:{dead_port()}", "tok", {})
    assert info.value.code == "antigravity_launch_failed" and info.value.status == 502
    assert "Antigravity LS address unreachable" in info.value.detail and "probably restarted" in info.value.detail


def run_watch(addr: str | None, probe, failures: int = 3, wait: float = 1.0):
    gone = threading.Event()
    env = {"ANTIGRAVITY_LS_ADDRESS": addr} if addr else {}
    stop = antigravity_link.watch(gone.set, env, interval=0.01, failures=failures, probe=probe)
    fired = gone.wait(wait)
    if stop:
        stop.set()
    return stop, fired


def test_watch_fires_after_consecutive_misses():
    _, fired = run_watch("127.0.0.1:1", lambda endpoint: False)
    assert fired


def test_watch_resets_on_a_successful_probe():
    answers = iter([False, False, True] * 3 + [True] * 1000)
    _, fired = run_watch("127.0.0.1:1", lambda endpoint: next(answers), wait=0.5)
    assert not fired


def test_watch_does_nothing_without_a_usable_address():
    assert run_watch(None, lambda endpoint: False, wait=0.2) == (None, False)
    assert run_watch("host:notaport", lambda endpoint: False, wait=0.2) == (None, False)


def sidecar_env(tmp_path, port: int, ls_addr: str | None) -> dict[str, str]:
    env = bridge_env(tmp_path, port)
    env["AGENT_BRIDGE_LS_WATCH_SEC"] = "1"
    for name in ("ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_CSRF_TOKEN"):
        env.pop(name, None)
    if ls_addr:
        env.update({"ANTIGRAVITY_LS_ADDRESS": ls_addr, "ANTIGRAVITY_CSRF_TOKEN": "tok"})
    return env


def wait_listening(port: int, proc: subprocess.Popen, seconds: float = 60) -> None:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        assert proc.poll() is None, "the Bridge exited early"
        with socket.socket() as probe:
            probe.settimeout(0.5)
            if probe.connect_ex(("127.0.0.1", port)) == 0:
                return
        time.sleep(0.2)
    raise AssertionError("the Bridge never listened")


def test_a_sidecar_bridge_exits_cleanly_when_its_ls_goes_away(tmp_path):
    ls = listener()
    port = free_port()
    proc = subprocess.Popen([sys.executable, "-m", "agent_bridge"], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                            env=sidecar_env(tmp_path, port, f"127.0.0.1:{ls.getsockname()[1]}"))
    try:
        wait_listening(port, proc)
        time.sleep(2.5)  # LS still up: the Bridge keeps running
        assert proc.poll() is None
        ls.close()  # the App restarted
        assert proc.wait(timeout=30) == 0
        assert "Antigravity" in proc.stderr.read().decode("utf-8", "replace")
    finally:
        ls.close()
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=30)


def test_a_standalone_bridge_is_not_watched(tmp_path):
    port = free_port()
    proc = subprocess.Popen([sys.executable, "-m", "agent_bridge"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            env=sidecar_env(tmp_path, port, None))
    try:
        wait_listening(port, proc)
        time.sleep(4.5)  # longer than 3 one-second probes would need
        assert proc.poll() is None
    finally:
        proc.terminate()
        proc.wait(timeout=30)
