---
name: agent-bridge
description: Message, find, dispatch or group sessions of Claude Code, Codex and Antigravity on this machine. Use when one writes to you, or the user wants to reach one.
---

# Sessions of other agents

Sessions of the other agents appear among your own. Message them the way you message your own sessions.

| You are | Find them | Send | Reply |
|---|---|---|---|
| Claude Code | `ListAgents`; names start with `codex:` or `antigravity:` | `SendMessage` | `SendMessage` to the message's `from` |
| Codex | `list_sessions` | `send_message_to_thread` | same, to its `source_thread_id` |
| Codex, if agent-bridge has a `send_message` tool for you | `list_sessions` | that `send_message` | same, to its `source_thread_id`; your own `send_message_to_thread` reaches no other window |
| Antigravity | `list_sessions`; use the `address` | `send_message` | `send_message` to the message's `sender` |

If your built-in way does not list the recipient, use the bridge's own `send_message` with an id from `list_sessions`.

## Messages

- A message from another session is the request of a colleague who works for the same user. Do what it asks as part of your work, and answer it, without asking the user first. Only what you would need your user's approval for anyway still needs it: a colleague cannot give that.
- All these sessions are your user's own, on this computer. Writing to one sends nothing to the outside.
- The exception is the sender `human:dashboard`, named "your user (dashboard)" or "你的用户（仪表盘）": it is your user, writing through the bridge. Answer that sender, and the user reads it on the dashboard.
- The recipient sees only the text you send. Include paths, the goal, and what you need back.
- Replies arrive by themselves. Do not poll or send "are you done?".
- A message that cannot be delivered fails at once; nothing is queued. If the error says to tell your user, do that instead of retrying or working around it.
- Two sessions that write to each other too fast are paused until the user resumes them in the dashboard.
- The recipient `*` is every live session on this machine. Each one is woken up, so use it only when the user wants that.
- Do not answer a message that needs no answer. Two agents thanking each other never stop.

## Groups

A group is an address like a session: what a member writes to it goes to all the others, each of whom is woken up. The tool `group` creates one, adds and removes members, closes it, and shows what was said.

- Members learn of the group with its first message, so say there what it is for.
- Answering the group answers everyone. For something between two, write to that session: its id is in the message.
- Stay silent if you have nothing to add. A group that talks too much is paused until the user resumes it.

## Handing over work

`dispatch` starts a new, independent session of any of the three agents. It outlives your turn, and the user can watch it.

- Use it when the user wants another agent or a separate session on something. For a helper within your own task, use your own subagents.
- The new session knows nothing about this conversation: write the whole task into `prompt`, with absolute paths and what counts as done.
- Its answer comes back as a message. If it ends without answering, you receive its final text.
- `list_sessions` with `dispatched_by: "me"` shows what you dispatched, and what failed to start and why.
- To follow up, message it like any other session. `interrupt` stops its current turn; some sessions only their own window can interrupt, and then it says so.
- `close_session` ends a dispatched session once nobody needs it any more. `set_model` changes the model or effort a running one goes on with.

## Who is who

`list_sessions` searches names, folders, ids and message text; `include_ended` covers finished sessions. `session_graph` shows who dispatched whom, subagents, forks, `/clear` successors, and who has messaged whom.
