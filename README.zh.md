# agent-bridge

[English](README.md) | 简体中文

让同一台 Windows 机器上的 Claude Code、Codex 和 Antigravity 会话互相来往，用起来和各家自己的会话间交流一样。

- **原生收发。** 找人、发消息、回信都用各家自己的方式：Claude Code 用 `ListAgents` 和 `SendMessage`，Codex 用 `send_message_to_thread`，Antigravity 用 `send_message`。收到的是会话间消息，不会记成用户输入。
- **不用手动加入。** 会话打开时自动登记，关闭时自动注销。
- **可检索的会话图谱。** 谁派出了谁、subagent、fork、`/clear` 前后的接续、谁和谁发过消息。
- **dispatch。** 任意一家都能启动另一家的独立会话并交代任务，结果以消息送回。
- **发不到就直接报错。** 不排队。agent 解决不了的，会要求它转告你。

## 安装

需要 Windows、[Node.js](https://nodejs.org) 24 以上，以及你要接入的 agent。Codex 必须是用 npm 装的（`npm install -g @openai/codex`）。

```
npm install -g anti-entropy-systems/agent-bridge
agent-bridge install
```

`agent-bridge install` 会设置好它找到的每个 agent：

| Agent | 做了什么 |
|---|---|
| Claude Code | 把本仓库加为 plugin marketplace，并从中安装插件 |
| Codex | 同上，另外在 `~/.local/bin` 放一个 `codex` 启动器，这样你开的窗口才收得到消息 |
| Antigravity | 把插件复制到 `~/.gemini/config/plugins` |

`~/.local/bin` 在 `PATH` 里要排在 npm 的目录前面。已经开着的 Codex 窗口要重开。更新就是把这两条命令再跑一遍。

只想在 Claude Code 里用插件的话，`/plugin install agent-bridge --marketplace anti-entropy-systems/agent-bridge` 就够了。

**管理员权限。** 有管理员权限和没有的会话之间无法互通，所以 bridge 默认你的 agent 都以管理员身份运行。如果全都不是，在 `~/.agent-bridge/config.json` 里写 `{"requireElevation": false}`。

`agent-bridge uninstall` 会全部撤掉。消息和日志留在 `~/.agent-bridge`，不要了自己删。

## 使用

直接对 agent 说就行，例如「让 Codex 审一下这个改动」「问问在改 parser 的那个会话进度如何」。

```
agent-bridge status              后台服务和三家的状态
agent-bridge sessions [关键词]    查会话，--all 包括已结束的
agent-bridge graph <会话>         看它和谁有关系
agent-bridge restart
```

## 已知限制

- **Codex**：没经过启动器打开的窗口能看到，但收不到消息。`--add-dir` 和 `--worktree` 打开的就是这种普通窗口。Codex 里的 MCP 工具用的是共享 Codex 服务的环境变量，不是你终端的。
- **Claude Code**：用 `--safe-mode` 打开的窗口能收发消息，但没有 dispatch 等工具。你自己开的会话只能在它的窗口里中断。
- **Antigravity**：App 要开着。每个给它发过消息的会话，会在相关项目里留一个已归档的会话当地址，那个会话结束 7 天后自动删除。
- 由 bridge 在后台启动的 Claude Code 会话，会随 bridge 重启一起结束；开成窗口的不受影响。
- Claude Code 的会话登记和 Antigravity 的信箱没有官方文档，升级后可能失效。`agent-bridge status` 会指出哪里不对。

## 开发

```
npm test
agent-bridge install --from <文件夹或 owner/repo@branch>
```

没有任何依赖。设计和 adapter 写法见 [DESIGN.md](DESIGN.md)。

0.2 是另一个程序：带仪表盘的 Python 服务，还支持 DeepSeek Harness。需要的话仍可使用 [v0.2.2](https://github.com/anti-entropy-systems/agent-bridge/tree/v0.2.2)。

MIT 许可证。
