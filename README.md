# agent-bridge

English | [简体中文](README.zh.md)

Lets the Claude Code, Codex and Antigravity sessions on one Windows machine work with each other the way each of them already works with its own sessions.

- **Native messaging.** Each agent finds, messages and answers the others with its own means: Claude Code with `ListAgents` and `SendMessage`, Codex with `send_message_to_thread`, Antigravity with `send_message`. Messages arrive as messages between sessions, never as user input.
- **Nothing to join.** Sessions are registered when they open and unregistered when they close.
- **A session graph you can search.** Who dispatched whom, subagents, forks, what a session was before `/clear`, and who has written to whom.
- **Dispatch.** Any agent can start an independent session of any other and give it a task. The result comes back as a message.
- **Failures are immediate.** A message that cannot be delivered is an error, not a queue. If the agent cannot fix it, it is told to tell you.

## Install

You need Windows, [Node.js](https://nodejs.org) 24 or later, and the agents you want to connect. Codex has to be the npm install (`npm install -g @openai/codex`).

```
npm install -g anti-entropy-systems/agent-bridge
agent-bridge install
```

`agent-bridge install` sets up every agent it finds:

| Agent | What it does |
|---|---|
| Claude Code | Adds this repository as a plugin marketplace and installs the plugin from it |
| Codex | The same, and puts a `codex` launcher in `~/.local/bin`, so that the windows you open can be reached |
| Antigravity | Copies the plugin into `~/.gemini/config/plugins` |

`~/.local/bin` has to be on `PATH` before npm's folder. Reopen Codex windows that were already open. To update, run the same two commands again.

If you only want the plugin in Claude Code, `/plugin install agent-bridge --marketplace anti-entropy-systems/agent-bridge` is enough.

**Administrator rights.** Sessions with and without administrator rights cannot reach each other, so the bridge expects all your agents to run as administrator. If none of them do, put `{"requireElevation": false}` in `~/.agent-bridge/config.json`.

`agent-bridge uninstall` takes everything back. Messages and logs stay in `~/.agent-bridge` until you delete it.

## Use

Just tell an agent what you want: "have Codex review this change", "ask the session working on the parser how far it is".

```
agent-bridge status              the service and the three agents
agent-bridge sessions [query]    find sessions; --all includes ended ones
agent-bridge graph <session>     how it relates to others
agent-bridge restart
```

## Limits

- **Codex**: a window opened without the launcher is listed but cannot be messaged. `--add-dir` and `--worktree` open such a plain window. MCP tools in Codex see the environment of the shared Codex server, not of your terminal.
- **Claude Code**: `--safe-mode` windows send and receive, but have no `dispatch` and other tools. Only the window itself can interrupt a session you opened.
- **Antigravity**: the App has to be running. Each session that writes to it keeps an archived conversation in the project concerned, as its address; it is deleted 7 days after that session ends.
- Claude Code sessions that the bridge started in the background end when the bridge restarts. Those in a window do not.
- Claude Code's session registry and Antigravity's mailboxes are not documented and may change with an update. `agent-bridge status` says what no longer works.

## Development

```
npm test
agent-bridge install --from <folder or owner/repo@branch>
```

There are no dependencies. [DESIGN.md](DESIGN.md) (Chinese) covers the design and how to write an adapter.

Version 0.2 was a different program: a Python server with a dashboard, and support for DeepSeek Harness. It is still available as [v0.2.2](https://github.com/anti-entropy-systems/agent-bridge/tree/v0.2.2).

MIT license.
