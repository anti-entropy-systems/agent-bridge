# HTTP API

For scripts and for programs that build on the bridge. Agents have the MCP tools and do not need it.

The bridge listens on `http://127.0.0.1:47788`, on this computer only. Every request carries the token from `~/.agent-bridge/token`:

```sh
curl -H "Authorization: Bearer $(cat ~/.agent-bridge/token)" http://127.0.0.1:47788/api/sessions
```

**The token is as good as a password.** Whoever has it writes to your agents in your name and starts sessions with your rights. Requests from a web page (with an `Origin` header) are refused even with the token; call the API from a program, not from a browser.

Bodies and answers are JSON. Times are milliseconds since 1970. A message or task `from` a session may have 100 words at most, file paths not counted; one from `user` any number. An error has a status of 400 or more and a body `{ "error": "what is wrong" }`: 400 if the request cannot be carried out as it is, 401 without the token, 500 if something failed while it was carried out.

Wherever a session is named, its id, the start of its id (at least 6 characters) or its name will do. `user` is you.

## Messages

### `POST /api/messages`

Send a message.

| Field | |
|---|---|
| `to` | A session, or `*` for every live one |
| `body` | The text |
| `from` | Required. The session it comes from, or `user` for you: the agent is told so, and its answer appears in the dashboard |
| `reply_to` | Id of the message it answers. Between agents this is worked out if you leave it out |
| `client_msg_id` | An id of your own, for safe retries. A second request with the same one from the same sender sends nothing, and returns the message of the first |

```json
{ "messages": [{ "id": "5f0c…", "from": "human:dashboard", "to": "claude:3e1a…", "body": "How far are you?",
  "state": "sent", "detail": null, "needs_user": false, "reply_to": null, "client_msg_id": "nightly-42",
  "batch": null, "native": false, "created_at": 1767168000000, "updated_at": 1767168000210 }] }
```

There is one message for each recipient; those of one request to `*` share a `batch`. The status is 200 even if a message did not arrive, so **look at `state`**:

| `state` | |
|---|---|
| `sent` | Handed to the recipient's own message channel |
| `confirmed` | The recipient has it in context |
| `held` | Held back on the recipient's side; `detail` says why |
| `failed` | Not delivered, and not tried again; `detail` says why. `needs_user` means that only you can solve it. To try again, use a new `client_msg_id` |
| `unconfirmed` | Not known, because the bridge was restarted at that moment |
| `sending` | On its way. Only seen in `GET` and in events |

### `GET /api/messages`

The latest messages, oldest first. `session` limits them to one session, `limit` is 50 unless given (at most 500). `after=<message id>` returns those that follow that message instead, so that a script can go on where it stopped.

`native: true` marks messages that two sessions of the same agent exchanged by themselves.

### `GET /api/answer?message=<id>&wait=<seconds>`

The first message that came back from the recipient after this one. Waits up to 60 seconds if there is none yet: `{ "answer": null, "ended": false }` means none so far, `"ended": true` that the session is over.

## Sessions

### `GET /api/sessions`

Live sessions, and dispatched ones that are still starting.

| Parameter | |
|---|---|
| `query` | Matches name, folder, id and the text of messages |
| `agent` | `claude`, `codex` or `antigravity` |
| `cwd` | Part of the folder path |
| `dispatched_by` | Only what this session dispatched, including what failed to start |
| `include_ended` | `true` to include ended sessions and failed starts |
| `limit` | 30 unless given, at most 500 |

```json
{ "sessions": [{ "id": "codex:0199…", "agent": "codex", "name": "reviewer", "cwd": "D:\\work\\storefront", "live": true,
    "activity": "busy", "reachable": true, "dispatched_by": "claude:3e1a…", "task_problem": null, "…": "…" }],
  "launches": [{ "id": "…", "agent": "codex", "name": "tests", "state": "failed", "detail": "…why…", "dispatched_by": "claude:3e1a…", "…": "…" }] }
```

A session with `agent: "group"` is a group chat, and has `members`: the ids of the sessions in it. A message to it is handed on to each of them, as a message from the group whose `batch` is the id of the first one.

`launches` are starts that led to no session, or not yet (`starting`, `failed`). `task_problem` says why a session that did start never got its task. A window keeps its `lineage` when `/clear` gives it a new id.

### `GET /api/graph?session=<session>&depth=<1 to 6>`

`{ "sessions": [...], "edges": [{ "parent", "child", "kind", "at" }] }`. `kind` is `dispatched`, `subagent`, `forked`, `continued` or `messaged` (with a `count`).

### `POST /api/dispatch`

Start a session and give it a task. Returns `{ "session", "message" }` once the task has been handed over; its answer comes as a message (see `GET /api/answer`).

| Field | |
|---|---|
| `agent`, `prompt` | Required |
| `cwd` | Folder to work in. Required unless `from` is a session with a folder |
| `from` | Required. The session it is dispatched for, or `user` for you |
| `name`, `model`, `effort`, `permission_mode` | In the words of that agent |
| `args` | A list of further arguments for the command line of `claude` or `codex` |
| `visible` | `false` to open no window |

### `POST /api/groups`

`{"from": "user", "action": "create", "group": "review", "members": ["claude:…", "worker"]}`, where `action` is `create`, `add`, `remove` or `close`, and `members` are ids or names. The answer is `{"group": session}`. A session named in `from` is in the group it creates; the user is in none, and may write to and change all of them. What was said is `GET /api/messages?session=group:review`.

### `POST /api/close`

`{ "session": "…" }` ends a session and its window.

### `POST /api/resume`

`{ "a": "…", "b": "…" }`, with the two `lineage` ids, lets a pair write to each other again that was paused for writing too fast.

## `GET /api/events`

[Server-sent events](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events). The first is always `snapshot`, with everything needed to start: `{ version, at, sessions, messages, edges, paused }`. After it, each change comes as `session`, `message` (both complete, not only what changed), `edge` or `pair` (`paused_at` is `null` once it is resumed). There is no replay: after a lost connection, connect again and start from the new snapshot.

## `GET /health`

`{ "ok": true, "version": "…", "pid": 1234, "agents": { "claude": { "ok": true }, … } }`. An agent with a problem has `degraded` with the reason.

## MCP

`POST /mcp?session=<session>` offers the tools the agents have, as MCP over HTTP ("streamable HTTP", with plain JSON answers and no state). They act for that session. With `session=user` they act for you. Without it, only the tools that need no sender work.

```json
{ "mcpServers": { "agent-bridge": { "type": "http", "url": "http://127.0.0.1:47788/mcp?session=user", "headers": { "Authorization": "Bearer …" } } } }
```

## The dashboard in a page of yours

List the pages that may show it in `~/.agent-bridge/config.json`, then run `agent-bridge restart`:

```json
{ "embedOrigins": ["http://127.0.0.1:5173"] }
```

`POST /dashboard` returns `{ "url": "http://127.0.0.1:47788/?key=…" }`. Use it as the `src` of the frame within 10 minutes; it leaves a cookie, and from then on `http://127.0.0.1:47788/` is enough.

The browser only sends that cookie if both pages have the same host name. For a page at `http://localhost:5173`, list that origin and request the address from `http://localhost:47788/dashboard`.
