"""The Claude Code plugin's stdio MCP server (integrations/claude-mod/mcp/bridge-proxy.mjs) against a real Bridge.

Claude Code keeps this server for the whole session and it forwards to the Bridge's /mcp/claude endpoint, so the tools
survive a Bridge restart. Each test runs the real script under Node and talks MCP to it over stdio; the Bridge is a
live uvicorn (stopped and started again where a test needs a restart). Skipped when Node is not installed."""

from __future__ import annotations

import itertools
import json
import os
import queue
import shutil
import socket
import subprocess
import threading
from collections.abc import Callable, Iterator
from pathlib import Path

import pytest
import uvicorn

from agent_bridge.api import create_app
from conftest_http import live, make_settings, start_server, wait_until  # noqa: F401 (fixtures)

PROXY = Path(__file__).resolve().parents[1] / "integrations" / "claude-mod" / "mcp" / "bridge-proxy.mjs"
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(NODE is None, reason="Node is not installed")


class Proxy:
    """One running proxy process: MCP over its stdin/stdout, a line per message."""

    def __init__(self, url: str) -> None:
        env = {**os.environ, "AGENT_BRIDGE_URL": url}
        self.process = subprocess.Popen([NODE, str(PROXY)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.PIPE, text=True, encoding="utf-8", env=env)
        self.lines: queue.Queue[str | None] = queue.Queue()
        self.notifications: list[dict] = []
        self.ids = itertools.count(1)
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        for line in self.process.stdout:  # type: ignore[union-attr]
            self.lines.put(line)
        self.lines.put(None)

    def request(self, method: str, params: dict | None = None, timeout: float = 30) -> dict:
        rid = next(self.ids)
        message: dict = {"jsonrpc": "2.0", "id": rid, "method": method}
        if params is not None:
            message["params"] = params
        self.process.stdin.write(json.dumps(message) + "\n")  # type: ignore[union-attr]
        self.process.stdin.flush()  # type: ignore[union-attr]
        while True:
            line = self.lines.get(timeout=timeout)
            assert line is not None, "the proxy exited: " + self.process.stderr.read()  # type: ignore[union-attr]
            answer = json.loads(line)
            if answer.get("id") == rid:
                return answer
            self.notifications.append(answer)

    def call(self, tool: str, arguments: dict | None = None) -> dict:
        return self.request("tools/call", {"name": tool, "arguments": arguments or {}})["result"]

    def close(self) -> None:
        self.process.stdin.close()  # type: ignore[union-attr]
        try:
            self.process.wait(10)
        except subprocess.TimeoutExpired:
            self.process.kill()


@pytest.fixture
def proxy_for() -> Iterator[Callable[[str], Proxy]]:
    started: list[Proxy] = []

    def _start(url: str) -> Proxy:
        proxy = Proxy(url)
        started.append(proxy)
        proxy.request("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                     "clientInfo": {"name": "test", "version": "0"}})
        return proxy

    yield _start
    for proxy in started:
        proxy.close()


def text_of(result: dict) -> str:
    return "".join(block["text"] for block in result["content"])


def free_url() -> str:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    return f"http://127.0.0.1:{port}"


def test_calls_are_forwarded_to_the_bridge(live, proxy_for):
    proxy = proxy_for(live.base_url)
    listed = proxy.request("tools/list")["result"]["tools"]
    assert sorted(tool["name"] for tool in listed) == ["launch_session", "list_sessions"]
    assert all(tool["description"] for tool in listed)
    result = proxy.call("list_sessions")
    assert not result.get("isError")
    assert json.loads(text_of(result)) == {"launches": []}


def test_the_bridges_own_tool_errors_come_through(live, proxy_for):
    proxy = proxy_for(live.base_url)
    result = proxy.call("launch_session", {"runtime": "nonsense", "cwd": "C:/w", "name": "x", "from_peer": "me"})
    assert result["isError"] is True
    assert "Bridge unreachable" not in text_of(result)


def test_the_bridge_mcp_endpoint_is_stateless(live):
    """The proxy never sends `initialize` to the Bridge or a session id: this is what lets it survive a restart."""
    with live.client() as client:
        answer = client.post("/mcp/claude", headers={"accept": "application/json, text/event-stream"},
                             json={"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                                   "params": {"name": "list_sessions", "arguments": {}}})
    assert answer.status_code == 200
    assert "mcp-session-id" not in answer.headers
    assert answer.json()["result"]["isError"] is False


def test_bridge_down_is_a_tool_error_and_the_server_stays(proxy_for):
    url = free_url()
    proxy = proxy_for(url)
    result = proxy.call("list_sessions")
    assert result["isError"] is True
    assert f"Bridge unreachable at {url}/mcp/claude" in text_of(result)
    assert proxy.process.poll() is None
    assert proxy.request("ping")["result"] == {}  # still serving
    # the tools exist even when the session started with the Bridge down
    assert sorted(t["name"] for t in proxy.request("tools/list")["result"]["tools"]) == ["launch_session", "list_sessions"]


def test_a_bridge_restart_is_survived(tmp_path, live, proxy_for):
    proxy = proxy_for(live.base_url)
    assert not proxy.call("list_sessions").get("isError")

    live.server.should_exit = True  # the Bridge goes away
    live.thread.join(10)
    assert not live.thread.is_alive()
    down = proxy.call("list_sessions")
    assert down["isError"] is True and "Bridge unreachable" in text_of(down)

    config = uvicorn.Config(create_app(make_settings(tmp_path)), host="127.0.0.1", port=live.port, log_level="warning",
                            timeout_graceful_shutdown=2)
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        assert wait_until(lambda: server.started, timeout=10)
        back = proxy.call("list_sessions")  # no reconnect, no new session: the same proxy process
        assert not back.get("isError")
        assert json.loads(text_of(back)) == {"launches": []}
    finally:
        server.should_exit = True
        thread.join(10)


def test_the_list_after_a_start_with_the_bridge_down_is_replaced_once_it_is_back(tmp_path, proxy_for):
    port = int(free_url().rsplit(":", 1)[1])
    proxy = proxy_for(f"http://127.0.0.1:{port}")
    fallback = proxy.request("tools/list")["result"]["tools"]
    server = uvicorn.Server(uvicorn.Config(create_app(make_settings(tmp_path)), host="127.0.0.1", port=port,
                                           log_level="warning", timeout_graceful_shutdown=2))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        assert wait_until(lambda: server.started, timeout=10)
        assert not proxy.call("list_sessions").get("isError")
        proxy.request("ping")
        assert any(n.get("method") == "notifications/tools/list_changed" for n in proxy.notifications)
        live_list = proxy.request("tools/list")["result"]["tools"]
        assert "alive now" in next(t for t in live_list if t["name"] == "list_sessions")["description"]
        assert len(live_list) == len(fallback)
    finally:
        server.should_exit = True
        thread.join(10)


def shape(tool: dict) -> tuple[str, list[str], list[str]]:
    schema = tool["inputSchema"]
    return tool["name"], sorted(schema.get("properties", {})), sorted(schema.get("required", []))


def test_the_fallback_tools_have_the_arguments_the_bridge_declares(live, proxy_for):
    """The list the proxy answers with while the Bridge is down must not drift from the Bridge's own."""
    with live.client() as client:
        real = client.post("/mcp/claude", headers={"accept": "application/json, text/event-stream"},
                           json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"}).json()["result"]["tools"]
    proxy = proxy_for(free_url())
    fallback = proxy.request("tools/list")["result"]["tools"]
    assert sorted(shape(t) for t in fallback) == sorted(shape(t) for t in real)
