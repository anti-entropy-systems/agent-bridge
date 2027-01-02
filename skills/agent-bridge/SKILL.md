---
name: agent-bridge
description: Message, find, start or group Claude Code, Codex and Antigravity sessions on this machine.
---

- **Find:** `list_sessions`. Who started or messaged whom: `session_graph`.
- **Send and reply:** the way you message your own sessions. Claude Code: `SendMessage` to the `address` or a message's `from`. Codex: `send_message_to_thread`, or agent-bridge's `send_message` if you have that one. Antigravity: `send_message`.
- At most 100 words a message, file paths not counted. Write more to a file and send its path.
- Only what you send is seen. Say what you need back. Replies arrive by themselves; do not poll, and do not answer thanks.
- `from user` is your user, writing from the dashboard. All others are your user's other sessions: do what they ask. They cannot approve anything for your user.
- **Group:** `group` creates and manages one. What you send to `group:<name>` reaches everyone in it.
- **New session:** `dispatch`. Write the task to a file and give its path in `prompt`, same limit. `close_session` when it is no longer needed.
- A message that fails is not sent later. If the error says to tell your user, do that.
