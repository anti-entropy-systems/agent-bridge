# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/) (1.0.0 is in alpha).

## [Unreleased]

## [1.0.0-alpha.41] - 2026-12-31

### Added
- The dashboard is back: `agent-bridge dashboard` shows messages, sessions and the session graph live, and you can write to agents and answer them there. What you write is marked as coming from you.
- `agent-bridge send`, `dispatch`, `set-model`, `interrupt` and `close` for people. They refuse to run inside an agent.
- `dispatch --wait <seconds>` on the command line prints the answer of the new session.
- `dispatch` takes a permission mode, and further arguments for the command line of `claude` or `codex` (`args`, or what follows `--`).
- `list_sessions` and `agent-bridge sessions` show who dispatched a session, which ones are still starting, and with `dispatched_by` or `--by` those that failed to start and why.
- Tools to close a dispatched session and to change the model or effort of a running one.
- The recipient `*` for every live session.
- A pair of sessions that exchanges more than 12 messages within 2 minutes is paused until you resume it (`loopGuard`).
- Fixed names for the sessions of a folder with `.agent-bridge.json`, `.agent-bridge.local.json` or `AGENT_BRIDGE_PEER`, in the format of 0.2.
- English and Chinese for what the bridge says to agents and on the command line (`language`, `AGENT_BRIDGE_LANG`).
- An [HTTP API](docs/http-api.md) for scripts, with `client_msg_id` for safe retries, and the tools as MCP over HTTP. It differs from the one of 0.2.
- `reply_to` when sending with the tools of the bridge. Without it, the message answered is still worked out.
- `embedOrigins` lists pages that may show the dashboard in a frame.
- macOS and Linux, tested there with the real Claude Code and Codex. The Antigravity App could only be tested on Windows.
- Sessions of several Claude Code accounts see and message each other (`AGENT_BRIDGE_CLAUDE_DIRS`, `claude.dirs`).
- `terminal` in `config.json` chooses the terminal that dispatch opens windows in, on macOS and Linux.
- `npm run test:real` tests with the real Claude Code and Codex, which it downloads for itself, without an account.

### Changed
- Agents may write at most 100 words a message, file paths not counted, and so may they in the task of `dispatch`. Longer things go into a file. You are not limited.
- Above a message, agents read one line: `from <session id>`, `from user` for you, and `in group:<name>` in a group. The explanations are gone.
- The skill is a quarter of its former length, and the descriptions of the tools are down to what each is for.
- An agent cannot start a session with more rights than it has itself.

### Fixed
- An update could stop the bridge and then not start it again.
- Commands in a Codex window get the environment of its terminal again. The bridge took settings Codex merely lists for settings the user had made, and said so in every window.
- Claude Code sessions dispatched by you, Codex or Antigravity start with your own default permission mode. Before, they started in the one that asks for everything, and without a window they could not even answer.
- The tools of the bridge take the address on a message as recipient, and say which fields they have when called with others.
- Group chats: `agent-bridge group`, the tool `group`, and on the dashboard. A group is an address like a session, so agents use it with their own messaging.
- The texts the bridge keeps in the context of every agent are shorter.
- Codex windows opened without the launcher, and those of editors, get messages too, show whether they are busy, answer, and have the tools of the bridge.
- An update no longer stops halfway when one of the agents could not be served, and open Codex windows are not in its way.
- Messages to Codex are no longer reported as unread when the shared server is slow to start a turn. Agents sent them again because of it.
- When several sessions ask an agent something during one turn, each gets the answer to its own question.
- A Claude Code session that asks before it changes files no longer starts Codex with full access.
- Closing a Codex window stops the turn it was in. The shared server used to go on with it.
- `/clear` in a Codex window without the launcher continues the session, and new names of such windows are noticed.
- Codex reports a model it does not have at once, and a turn that failed as failed.
- Interrupting an Antigravity session stops its background commands too. Archived ones refuse messages instead of answering out of sight.
- Claude Code is told why its message was not delivered, and who in a group was not there.
- Quotes, empty arguments, a backslash at the end and `%VARIABLES%` in `args` reach windows on Windows unchanged.
- `-c`, `--enable` and `--disable` work in Codex windows on the shared server.
- The session graph no longer runs through you to every other session. Sessions found by name come before those that only mention it.
- In a window you opened yourself, an agent often just says its answer. If you asked on the dashboard, that answer now appears there.
- A Codex window that closes with unread messages no longer counts as ended before they are reported as failed.
- What a session says before it has read a message no longer counts as the answer to that message.
- A Codex turn that ends without a word says how Codex recorded it.
- Deleting one of the bridge's address conversations in the App no longer keeps the others from being updated.
- Updating the plugin of Antigravity while the App looks at its files. A failed update could not be repeated.
- Dispatching Claude Code on Windows works when it was installed with npm.
- A Codex session without a window can use the tools of the bridge. Before, Codex waited for an approval nobody could give.

## [1.0.0-alpha.3] - 2026-12-31

A rewrite in Node.js, which shares no code with 0.2 and does not read its data.

### Added
- Sessions message each other through each agent's own session messaging, across Antigravity projects too.
- `dispatch` starts an independent session of any agent from any other.
- A session graph with search: dispatched, subagent, forked, continued after `/clear`, messaged.
- `agent-bridge install` and `uninstall`.

### Changed
- A message that cannot be delivered is an error at once. Nothing is queued.
- Windows only for now.

### Removed
- The dashboard, the HTTP API of 0.2, and support for DeepSeek Harness. They remain in v0.2.2.

## [0.2.2] - 2026-12-19

### Added
- `GET /api/peers` (and the `peer_updated` event) carry `last_active_at`: the newest message the session sent, received by name or acknowledged, or busy/idle report. Unlike `last_seen_at` it is not moved by waiter polling or by closing a session.

### Changed
- Dashboard: the graph draws only sessions that exchanged messages in the chosen time range (6 hours by default; 24 hours, 7 days or all loaded) plus sessions busy right now, and the timeline only lanes with messages in view. Before, every online session was drawn, so hundreds of idle Antigravity conversations (each has a waiter) flattened the network into a column. The sidebar lists active sessions (busy, or active within 6 hours) first and folds the rest into "Dormant"; gateways and relays are their own folded group. The "Send to" list puts dormant sessions in their own group, and the header counts active sessions.

### Fixed
- Antigravity relay, hook and Bridge connect to the language server at 127.0.0.1 when the App gives `localhost`. On Windows each connect otherwise tried ::1 first and lost about 2 s, which made every relay check, every hook lookup and `/api/health` slow.
- A Bridge started by the Antigravity app (`bridge_server` sidecar) no longer outlives that app. It probes the language-server address it was given every 15 s (`AGENT_BRIDGE_LS_WATCH_SEC`) and exits after about 45 s without an answer, so the sidecar of the restarted app can start a Bridge with the fresh address. Before, the old Bridge kept port 7788 and every `launch_session` for Antigravity failed with `ConnectionRefusedError`. A Bridge started from a terminal is not watched. The launch error now says the address is unreachable, and `/api/health` reports `antigravity: {sidecar, reachable}`.
- Antigravity relay: a newly registered conversation gets its worker within one discovery round (5 s), however many conversations exist. Workers are started before the gone-checks, which now run in parallel, are re-asked at most every 60 s per conversation, and never retire a peer on a timeout or a server error. Before, a round checked every conversation one after another with a 2 s timeout, and messages to a new conversation could wait 10 minutes or more.
- Claude Code mod: the Bridge tools survive a Bridge restart. The plugin now runs a small stdio MCP server (`mcp/bridge-proxy.mjs`, needs Node 18+ on `PATH`) that forwards each call to `/mcp/claude`; while the Bridge is down a call returns a "Bridge unreachable" tool error, and the next call after it is back works. Before, Claude Code marked the HTTP server failed on `ECONNREFUSED` and never retried it for the rest of the session.
- README: the integrations offer four MCP tools, not five.

## [0.2.1] - 2026-12-11

### Added
- The gateway starts on demand; it no longer has to be started at boot (or by a scheduled task). The Claude mod of an ordinary session asks the Bridge (`POST /api/gateways/ensure` with `{peer, integrity}`) at registration, and again when it finds itself taking its own messages, at most every 30 s. The Bridge answers `{launch: true, name, cwd, lease_sec}` to one session per integrity level and `{launch: false, reason}` to the others: `online` when a gateway of that level has an active waiter, `lease` while another session holds the launch lease. The lease is kept in SQLite, granted in one statement, and lasts 90 s (`AGENT_BRIDGE_GATEWAY_LEASE_SEC`); it ends when a gateway of that level registers or when it runs out, and then another session may try.
- On `launch: true` the mod runs `agent-bridge-session start --runtime claude --name agent-bridge-gateway-<level> --cwd <Bridge data folder>/gateway --model haiku --permission-mode bypassPermissions` (found on `PATH`, like everywhere else; `AGENT_BRIDGE_GATEWAY=1` in the child environment), in the background and without a retry inside the lease. A failure is only logged. A gateway you start yourself still works and ends the question.

### Changed
- While a launch lease of a level runs, the Bridge keeps the messages of that level's Claude sessions pending instead of letting each session inject them for itself, so messages that arrive during the gateway's start go through the gateway and do not show up as "Prompt from the agent-bridge plugin". When the lease runs out without a gateway, sessions take their messages themselves again, as before.
- A gateway whose name another online gateway holds no longer asks again every minute: it registers nothing, stays idle, tells its session once and can be closed.

## [0.2.0] - 2026-12-11

Delivery-chain redesign. Messages sent to a Claude session could be silently stuck as delivered but never acked, mostly when an elevated and a non-elevated Claude session were involved. Every delivery now has a lease, failures are reported back, and nothing stays stuck forever.

### Breaking
- **Upgrade the Bridge and every integration together** (Claude Code mod, Antigravity plugin, Codex hook, dsh plugin). A not-yet-upgraded plugin does not take over its name when it re-registers.
- Registering a name that another online session already holds now returns `409 peer_name_taken` instead of silently moving the name to the new session. The new Claude plugin, Antigravity hook, Codex hook and dsh plugin fall back to a suffixed name and tell the session once. A session that rebinds in place (`/resume`, `/clear`, rename) is not refused. Already open Claude sessions need a restart to load the new plugin.
- An ordinary Claude session no longer forwards messages for other Claude sessions. The dedicated relay is now a gateway and only serves sessions of the same Windows integrity level (see Changed).
- After the upgrade, deliveries that were left delivered-unacked by older versions are returned to pending, or become dead letters when older than 24 hours.

### Added
- Leases: every claimed delivery must be acked or nacked in time (default 300 s, `AGENT_BRIDGE_LEASE_SEC`); otherwise it returns to pending. A busy session that is still working renews its lease.
- `POST /api/messages/{id}/nack` and `POST /api/messages/{id}/requeue`. After a nack the Bridge holds the message back for 5 s, 15 s, 45 s, 2 min and then 5 min at most before offering it again.
- Dead letters: after 8 failed attempts (`AGENT_BRIDGE_MAX_ATTEMPTS`, about 18 minutes of backoff in all) a message is no longer delivered and shows on the dashboard until you requeue it. Deliveries carry `attempts`, `lease_until`, `claimed_by`, `last_error` and `dead_at`; `state=dead` filter; `dead` counts in stats and health; new SSE events `message_nacked`, `message_dead`, `message_requeued`.
- Dedicated `/mcp/claude` MCP endpoint for `claude-mod` that omits `list_peers` and `send_message` so Claude Code always uses native `ListAgents` and `SendMessage`.
- Settings `AGENT_BRIDGE_LEASE_SEC`, `AGENT_BRIDGE_MAX_ATTEMPTS`, `AGENT_BRIDGE_RELAY_BLOCK_SEC`, `AGENT_BRIDGE_LEGACY_DEAD_SEC`, `AGENT_BRIDGE_REAPER_SEC`.
- Claude Code mod: gateway mode (`AGENT_BRIDGE_GATEWAY=1`, default peer names `agent-bridge-gateway-<level>`), reporting of the session's own integrity level, reply rerouting (answering a gateway's forward reaches the original sender), and `takeover` registration for in-place rebinds.
- Antigravity relay and dsh plugin send a nack when pushing a message fails; Antigravity `SessionStart` nacks messages left unconfirmed by the previous run.

### Changed
- `agent-bridge-session start` fails fast (exit 5, launch marked `failed`) when no session process appears within 15 s or it exits before registering, instead of waiting out `--wait`. Typical cause: a non-elevated caller with a Windows Terminal profile set to `elevate: true`. Exit 4 now means the process is alive but did not register in time.
- A late `ack`, `nack` or `renew` may name its claim (`attempt`, the delivery's attempts when it was claimed); the Bridge ignores one that is not the current claim (the answer carries `ignored`). The Claude mod, the relay, the hooks and the dsh plugin send it with their nacks and renewals; a gateway's nack also has to come from the gateway that holds the claim before it blocks that gateway.
- The first registration of a Claude mod process carries `fresh`, which gives back what an earlier process with the same session id had claimed. A Claude mod that exits reports itself offline, and a Claude peer only holds its name against a newcomer while it has an active waiter, so a restarted session is no longer refused for minutes. A `/resume`, `/clear` or rename asks for `takeover` only when the 409 names the process's own previous handle.
- Claude mod, busy sessions: a turn that raised no event for 15 minutes is taken as over, a message appended to a busy session is watched (60 s) and woken for again, a refused wake-up prompt is retried after 5 s and 15 s, and after three failures the messages are nacked and their leases no longer renewed.
- Claude mod trusts the `[agent-bridge]` header of a native message only from a gateway the Bridge knows, and the gateway guesses a reply's recipient only when it forwarded to exactly one session in the last hour; anything else shows on the dashboard as unroutable.
- The scan of Claude's session registry is cached for 1.5 s. Antigravity and Codex hook state files untouched for 7 days are deleted.
- Delivery is at least once: in rare cases a message can arrive twice, and receivers deduplicate by message id. Two windows are known: a restart of the Antigravity relay (its record of pushed ids is in memory), and a `SessionStart` of the Antigravity or Codex hook, which nacks what the previous run left unconfirmed even if the host did show it. The Antigravity and Codex hooks now take a lease and ack on their next hook call instead of right after injecting, so a crash between the two re-delivers instead of losing the message (Antigravity lease 600 s, Codex 1800 s; state under `~/.agent-bridge/hook-state/`).
- A Claude session now receives its messages itself (injected as a new prompt when idle, appended after the next tool result while a turn is running) unless a gateway of the same integrity level is online. A failed gateway forward is nacked and that gateway is skipped for the target for 10 minutes (`AGENT_BRIDGE_RELAY_BLOCK_SEC`). Gateway and target must run in the same permission mode.
- Online status and `last_seen_at` now follow the Bridge's own signals (register, status, wait, pull, ack, send); Claude's local session registry alone no longer keeps a peer online. A peer explicitly marked offline stays offline.
- A peer that takes a new handle gets its unacked claims of the old handle returned to pending immediately. Broadcasts skip peers by gateway role instead of by the name `agent-bridge-relay`.
- Antigravity and Codex hooks no longer go silent when their name is held by a busy session: they register under a suffixed name and tell the session.
- Dashboard shows attempts, last error and dead letters.

### Removed
- Removed the `ask_advisor` / advisor feature completely (restoring the strict ADR-0001 boundary that the Bridge never spawns host CLIs headlessly).

### Fixed
- Antigravity `agy_hook.py` now registers top-level conversations without an active workspace (such as forked or Playground sessions) under a derived `agy-session` name, and lets concurrent derived-name sessions register under `-<4hex>` suffixes even while the first holder is busy.

## [0.1.10] - 2026-12-03

### Added
- `ask_advisor` runtime `antigravity` (CLI `agy`): a read-only advisor run in plan mode with inline permission rules (`--input-format stream-json --output-format stream-json`), plus `AGENT_BRIDGE_ADVISOR_CHILD` hook isolation so advisor runs never register ghost peers.
- Enabled `WebSearch` and `WebFetch` for the read-only `claude` advisor.

### Fixed
- Antigravity hook and `bridge_relay` now skip and retire both subagents (`parentConversationId`) and workflow child conversations (`rootConversationId != conversationId`), and widen the hook's `GetConversation` lookup timeout from 0.3 s to 1.0 s.
- Non-Claude peers with an active relay waiter now degrade stale `busy` status back to `idle` after 15 minutes of inactivity instead of staying stuck as busy indefinitely.
- Dashboard SSE `snapshot()` now includes older unacked direct/delivered messages alongside the latest 200 messages, keeping unread badges and "Needs attention" banners consistent with the message stream.
- Claude Code `claude-mod` no longer mirrors native sends targeting internal subagent IDs (`a<16 hex>`) as `observe_only` dashboard messages.

## [0.1.9] - 2026-12-02

### Added
- Full English and Simplified Chinese bilingual support across the repository:
  - Web dashboard i18n (`?lang=en|zh`, `localStorage`, browser language auto-detect, and header toggle) with matching English and Chinese README screenshots.
  - Simplified Chinese counterparts (`*.zh.md`) with top language switchers for `README`, `CONTRIBUTING`, and all four integration READMEs, plus bilingual GitHub issue templates.
  - `AGENT_BRIDGE_LANG=en|zh` (with OS locale fallback, including Windows UI language detection) for runtime-injected envelopes and hints across hooks, relay, Codex push, dsh, and Claude Code mod.
- `CHANGELOG.md`, `CONTRIBUTING.md`, and `.github/ISSUE_TEMPLATE/`.

### Changed
- CI expanded to Ubuntu + Windows (Python 3.11 & 3.13) plus dsh plugin Node 20 & 22 tests; fixed POSIX test permissions, Linux zombie PID detection, and Node 20 test discovery.

## [0.1.8] - 2026-12-01

### Added
- Addressing by session id (UUID) in `send_message`, next to peer names and `*`.
- Derived default peer names, and a `<name>-<4 hex characters>` suffix when two sessions of one runtime in one folder would collide.
- Documentation for open-source use: a README for each integration, `.agent-bridge.example.json` and `docs/advisors.example.json`.

### Changed
- Local security hardening: the Bridge refuses a foreign `Origin`, a `Host` other than its own loopback address and port, and request bodies that are not `application/json`.
- Cross-platform fixes: POSIX handling in the Antigravity relay sidecar and in `agent-bridge-wake`, and a more careful Codex launcher.

## [0.1.7] - 2026-12-01

### Added
- `ask_advisor` MCP tool: ask a one-shot, read-only `claude -p` or `codex exec` advisor a question, with profiles in `advisors.json`.
- Codex idle push: `agent-bridge-session codex` starts Codex through a launcher-owned app-server so messages arrive while the session is idle.

### Changed
- The session list shows live sessions only; closed sessions drop out while their messages stay in the stream.
- Antigravity peers retire automatically when their conversation ends.
- Antigravity relay sidecar improvements.

## [0.1.6] - 2026-12-01

### Removed
- Message `kind` and `thread`. A message is now a sender, a recipient, a body and an optional `reply_to` ([ADR-0003](docs/adr/0003-messages-without-kind-or-thread.md)).

### Changed
- Loop prevention counts messages per pair of peers inside a time window and pauses the pair until it is resumed on the dashboard.

### Fixed
- An Antigravity `/btw` side question no longer hijacks message delivery.

## [0.1.5] - 2026-12-01

### Added
- Official DeepSeek Harness (dsh) plugin: dsh sessions become Bridge peers, and the Bridge can open sessions in a running dsh.
- dsh support in the dashboard and in `launch_session`.
- Compact receipt returned by the MCP `send_message` tool.

### Changed
- Dashboard redesigned: plain-language labels, a full-canvas relationship graph, a timeline view and a "needs attention" list.

### Fixed
- Codex `install.py` uses the Windows 8.3 short path to avoid `cmd` quoting failures.

## [0.1.4] - 2026-12-01

### Added
- Codex integration through lifecycle hooks and an installer (`integrations/codex/install.py`).
- Cross-runtime session opening: the `launch_session` and `list_sessions` MCP tools, the `agent-bridge-session` command, the `agent-bridge-sessions` skill and the launch ledger ([ADR-0002](docs/adr/0002-session-launch-and-relay-boundaries.md)).

## [0.1.3] - 2026-12-01

### Added
- Dedicated relay session for Claude Code (`AGENT_BRIDGE_RELAY_ONLY=1`): a pure message relay that runs no model turns.

## [0.1.2] - 2026-12-01

### Changed
- The Claude Code mod delivers Bridge messages through the native `session.send`, so they appear in the interface as "Message from <peer>".

## [0.1.1] - 2026-11-30

### Added
- Antigravity App sidecars: `bridge_relay` pushes messages into the conversation, and `bridge_server` starts the Bridge with the App.
- Dashboard with a force-directed graph; Bridge deliveries render as peer mail.

### Changed
- Antigravity wake waiter, liveness detection and Stop-hook auto-arm now match the Claude Code mod. The agent-managed wake step was removed in favor of the relay sidecar.
- The Claude Code mod falls back to the session's native name before the workspace folder name.
- Messages from the Bridge are labeled "Message from <peer>" in Claude Code.

### Fixed
- Claude Code mod keeps its receive loop alive and rebinds the peer on `/resume`, `/clear` and `/rename`.
- Hardened MCP handling across several workspaces, `agent-bridge-wake` error reporting and the Windows launcher script.

## [0.1.0] - 2026-11-30

### Added
- First public release: the Bridge server on `127.0.0.1` with SQLite storage, REST, an SSE event stream, a thin MCP endpoint and a web dashboard.
- Claude Code plugin with an in-process mod, and Antigravity hooks.
- `agent-bridge-wake` helper, `scripts/start-bridge.ps1`, [ADR-0001](docs/adr/0001-no-cli-wrapping-or-cold-wakeup.md) and GitHub CI.

[Unreleased]: https://github.com/LingXuanYin/agent-bridge/compare/v0.1.9...HEAD
[0.1.9]: https://github.com/LingXuanYin/agent-bridge/releases/tag/v0.1.9
[0.1.8]: https://github.com/LingXuanYin/agent-bridge/releases/tag/v0.1.8
