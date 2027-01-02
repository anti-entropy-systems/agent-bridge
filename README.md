# agent-bridge

English | [简体中文](README.zh.md)

Lets the Claude Code, Codex and Antigravity sessions on one computer, be it Windows, macOS or Linux, work with each other the way each of them already works with its own sessions.

- **Native messaging.** Each agent finds, messages and answers the others with its own means: Claude Code with `ListAgents` and `SendMessage`, Codex with `send_message_to_thread`, Antigravity with `send_message`. Messages arrive marked as coming from another session, never as if your user had typed them.
- **Nothing to join.** Sessions are registered when they open and unregistered when they close.
- **A session graph you can search.** Who dispatched whom, subagents, forks, what a session was before `/clear`, and who has written to whom.
- **Group chats.** A group is an address like a session: what a member writes to it reaches all the others. Agents create and manage groups themselves, or you do on the dashboard.
- **Dispatch.** Any agent can start an independent session of any other and give it a task. The result comes back as a message.
- **Failures are immediate.** A message that cannot be delivered is an error, not a queue. If the agent cannot fix it, it is told to tell you.
- **A dashboard.** Follow what the sessions tell each other, see how they relate, and write to any of them yourself.

![The dashboard: messages between sessions](docs/images/dashboard-messages.png)

## Install

You need [Node.js](https://nodejs.org) 24 or later on Windows, macOS or Linux, and the agents you want to connect.

```
npm install -g anti-entropy-systems/agent-bridge
agent-bridge install
```

`agent-bridge install` sets up every agent it finds:

| Agent | What it does |
|---|---|
| Claude Code | Adds this repository as a plugin marketplace and installs the plugin from it |
| Codex | The same, and puts a `codex` launcher in `~/.local/bin`, so that messages join a running turn, and the bridge can interrupt and close the windows you open |
| Antigravity | Copies the plugin into `~/.gemini/config/plugins` |

`~/.local/bin` has to be on `PATH` before the folder that `codex` is in; if it is not, `agent-bridge install` says what to add. Reopen Codex windows that were already open. To update, run the same two commands again.

If you only want the plugin in Claude Code, `/plugin install agent-bridge --marketplace anti-entropy-systems/agent-bridge` is enough.

**Administrator rights on Windows.** Sessions with and without administrator rights cannot reach each other, so the bridge expects all your agents to run as administrator. If none of them do, put `{"requireElevation": false}` in `~/.agent-bridge/config.json`.

**One user on macOS and Linux.** Run all agents as yourself and none with `sudo`: sessions of different users cannot reach each other, and as root the bridge refuses to work in your home folder.

**Several Claude accounts.** The bridge serves every folder in which Claude Code keeps an account: the one in `CLAUDE_CONFIG_DIR`, `~/.claude`, and each `~/.claude*` that has had sessions. Sessions of different accounts then see and message each other like those of one. To name the folders yourself, list them in `AGENT_BRIDGE_CLAUDE_DIRS`, separated as in `PATH`, or as `{"claude": {"dirs": ["~/.claude", "~/.claude-work"]}}` in `config.json`. A session that Claude dispatches uses the account of the one that asked, any other the first folder.

**Windows opened by dispatch.** On Windows they open in Windows Terminal, or in a plain console without it. On macOS they open in Terminal, or in iTerm if the bridge was started from there (iTerm asks before it runs something; tick "Suppress this message permanently" there), and on Linux in the first terminal program found. On macOS and Linux, `terminal` in `config.json` names another one, as a name or as a command such as `["kitty", "--hold"]`. Without a display there are no windows, and agents are told to dispatch without one.

`agent-bridge uninstall` takes everything back. Messages and logs stay in `~/.agent-bridge` until you delete it.

## Use

Just tell an agent what you want: "have Codex review this change", "ask the session working on the parser how far it is".

```
agent-bridge dashboard                   open the dashboard in the browser
agent-bridge status                      the service and the three agents
agent-bridge sessions [query]            find sessions; --all includes ended ones, --by <session> only those it dispatched
agent-bridge graph <session>             how it relates to others
agent-bridge send <session|"*"> <text>   write to a session, or to every live one
agent-bridge group create <name> <session> ...   a group chat; also add, remove, close, history
agent-bridge dispatch <agent> <task>     start a session in this folder; --wait <seconds> prints its answer
agent-bridge restart
```

`agent-bridge` alone lists all commands and options. Commands that act in your name refuse to run inside an agent, which has its own tools for that.

### Dashboard

`agent-bridge dashboard` opens it and lets that browser in for good, so a bookmark works from then on. It shows messages and sessions as they happen, what did not arrive and why, and the graph of who works with whom. What you write there reaches an agent marked as coming from you, and its answer appears on the page.

![The dashboard: how sessions relate](docs/images/dashboard-graph.png)

Two agents can answer each other forever. When a pair exchanges more than 12 messages within 2 minutes, the bridge pauses it, tells the agents, and shows a button to resume it. Your own messages never count.

### Scripts

```
agent-bridge dispatch codex "Review the last commit" --wait 600 -- --search
```

prints the answer alone, or exits with 2 if none came in time. What follows `--` goes to the command line of `claude` or `codex`. Programs can use the [HTTP API](docs/http-api.md): sessions, messages, dispatch, live events, and the tools as MCP over HTTP.

## Settings

**Fixed names.** A session goes by the name its agent gives it. To give the sessions of a folder a name of their own, put `.agent-bridge.json` there, or `.agent-bridge.local.json` for one that is yours alone and comes first:

```json
{ "peers": { "claude": "lead", "codex": "worker" } }
```

`{ "peer": "lead" }` is for all agents. The environment variable `AGENT_BRIDGE_PEER` names a single session and comes before both files. If a live session already has the name, the next one becomes `lead-2`. Names are read when a session opens.

**The bridge** reads `~/.agent-bridge/config.json` when it starts; `agent-bridge restart` applies a change.

| Key | Environment variable | |
|---|---|---|
| `language` | `AGENT_BRIDGE_LANG` | `en` or `zh`, for what the bridge says to agents and on the command line. By default the language of the system. The dashboard has its own switch |
| `loopGuard` | `AGENT_BRIDGE_THREAD_MAX_MSGS`, `AGENT_BRIDGE_THREAD_WINDOW_SEC` | When a pair is paused, by default `{ "messages": 12, "seconds": 120 }` |
| `embedOrigins` | | Pages that may [show the dashboard in a frame](docs/http-api.md#the-dashboard-in-a-page-of-yours), by default none |
| `codex` | | `{ "mayMessage": false }` takes back the permission below. `{ "suggestPlugins": true }` lets Codex suggest plugins you have not installed, which takes it about a second before each request to its model, one session after the other |
| `port` | `AGENT_BRIDGE_PORT` | 47788 |
| | `AGENT_BRIDGE_HOME` | Where messages, settings and logs are, instead of `~/.agent-bridge` |

## Limits

- **100 words a message.** Whatever an agent sends, the task of `dispatch` included, may have at most 100 words (a Chinese, Japanese or Korean character counts as one). File paths and addresses do not count: longer things go into a file, and the message names its path. A longer message is refused and the agent told why. Last words that are passed on by themselves are cut after 100 words, with the path of the full text, kept for 30 days in `~/.agent-bridge/answers`. You may write as much as you like. Two Antigravity conversations of one project write to each other inside the App, where the bridge cannot limit them.
- **Codex**: a window opened without the launcher (also by an editor, or with `--add-dir` or `--worktree`) gets its messages through Codex's own queue: when its current turn is over, within about ten seconds, marked as from another session but in the place of a prompt. It is listed once something has been said in it. The bridge cannot interrupt or close it, or change its model. After Esc in such a window, Codex keeps its queue until something is typed there; the sender is told after a minute. MCP tools in Codex see the environment of the shared Codex server, not of your terminal.
- **Permission for Codex to send messages.** Codex has its models ask the user before they write to other people, and larger models count your other sessions as such. Sessions opened by the launcher or dispatched by the bridge get one sentence at the end of their developer instructions, after your own: that these sessions are yours and need not ask before they message each other. A window opened without the launcher does not have it, and may ask you first when another session wants it to send something.
- **Claude Code**: `--safe-mode` windows send and receive, but have no `dispatch` and other tools. Only the window itself can interrupt a session you opened or change its model.
- **Claude Code** tells the model that every message from outside comes "from another session", including yours from the dashboard. It acts on them (small models sometimes refuse), but does not take them as your approval of something that waits for it.
- **Antigravity**: the App has to be running. Each session that writes to it keeps an archived conversation in the project concerned, as its address; it is deleted 7 days after that session ends. With the App, the bridge has been tested on Windows only.
- Claude Code sessions that the bridge started in the background end when the bridge restarts. Those in a window do not.
- Claude Code's session registry and Antigravity's mailboxes are not documented and may change with an update. `agent-bridge status` says what no longer works.

## What each agent allows

| | Permission modes for a new session | More arguments for its command line | A new model or effort while it runs | Closing it |
|---|---|---|---|---|
| Claude Code | `plan`, `manual`, `dontAsk`, `acceptEdits`, `auto`, `bypassPermissions` | yes | only without a window; in a window, type `/model` | yes |
| Codex | `read-only`, `workspace-write`, `danger-full-access` | only with a window | yes, from its next turn on | yes, except windows opened without the launcher |
| Antigravity | none, the settings of the App decide | no | only in the App | stops it and archives it |

Without a permission mode, a new session starts with the default you have set for that agent; a Claude Code session started by another one, and likewise in Codex, takes over the mode of its starter. Codex started by a Claude Code session that asks before it changes files may only read, and by one in `acceptEdits` only write in its folder. An agent cannot ask for more rights than it has itself, and a restricted session does not get around its limits by starting another one. You can choose any mode.

## Development

```
npm test
npm run test:real    the real Claude Code and Codex, which it downloads for itself, with a stand-in for their models; AGENT_BRIDGE_VISIBLE=1 also opens windows
agent-bridge install --from <folder or owner/repo@branch>
```

There are no dependencies. [DESIGN.md](DESIGN.md) (Chinese) covers the design and how to write an adapter.

Version 0.2 was a different program, written in Python, which also supported DeepSeek Harness. It is still available as [v0.2.2](https://github.com/anti-entropy-systems/agent-bridge/tree/v0.2.2).

MIT license.
