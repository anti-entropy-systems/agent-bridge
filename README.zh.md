# agent-bridge

[English](README.md) | 简体中文

让同一台 Windows 机器上的 Claude Code、Codex 和 Antigravity 会话互相来往，用起来和各家自己的会话间交流一样。

- **原生收发。** 找人、发消息、回信都用各家自己的方式：Claude Code 用 `ListAgents` 和 `SendMessage`，Codex 用 `send_message_to_thread`，Antigravity 用 `send_message`。收到的是会话间消息，不会记成用户输入。
- **不用手动加入。** 会话打开时自动登记，关闭时自动注销。
- **可检索的会话图谱。** 谁派出了谁、subagent、fork、`/clear` 前后的接续、谁和谁发过消息。
- **dispatch。** 任意一家都能启动另一家的独立会话并交代任务，结果以消息送回。
- **发不到就直接报错。** 不排队。agent 解决不了的，会要求它转告你。
- **仪表盘。** 看会话之间在说什么、彼此什么关系，也可以自己给任何一个写消息。

![仪表盘：会话之间的消息](docs/images/dashboard-messages.png)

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
agent-bridge dashboard                在浏览器里打开仪表盘
agent-bridge status                   后台服务和三家的状态
agent-bridge sessions [关键词]         查会话，--all 包括已结束的，--by <会话> 只看它派出的
agent-bridge graph <会话>              看它和谁有关系
agent-bridge send <会话|"*"> <内容>    给一个会话写消息，"*" 是所有在线会话
agent-bridge dispatch <agent> <任务>   在当前目录启动一个会话，--wait <秒数> 会等它回复并打印出来
agent-bridge restart
```

只输入 `agent-bridge` 会列出全部命令和选项。以你的名义执行的命令，在 agent 里运行会被拒绝，它们有自己的工具。

### 仪表盘

`agent-bridge dashboard` 会打开它，并让这个浏览器长期有效，以后用书签就能进。上面实时显示消息和会话、哪些没送到以及原因，还有谁和谁在协作的关系图。你在上面写的内容，agent 收到时会标明来自你，它的回复也显示在页面上。

![仪表盘：会话之间的关系](docs/images/dashboard-graph.png)

两个 agent 可能会没完没了地互相回复。同一对会话在 2 分钟内超过 12 条消息时，bridge 会暂停它们、告诉这两个 agent，并在页面上给出恢复按钮。你自己发的消息不计算在内。

### 脚本

```
agent-bridge dispatch codex "审一下最近一次提交" --wait 600 -- --search
```

只打印回复；到时间还没有回复，退出码为 2。`--` 后面的内容会交给 `claude` 或 `codex` 的命令行。程序可以用 [HTTP API](docs/http-api.md)（英文）：会话、消息、dispatch、实时事件，以及 HTTP 方式的 MCP 工具。

## 设置

**固定名字。** 会话默认使用 agent 给它的名字。想给某个目录里的会话固定名字，就在那里放一个 `.agent-bridge.json`；只给自己用的放在 `.agent-bridge.local.json`，它优先：

```json
{ "peers": { "claude": "lead", "codex": "worker" } }
```

`{ "peer": "lead" }` 对所有 agent 有效。环境变量 `AGENT_BRIDGE_PEER` 只给单个会话命名，比这两个文件都优先。名字已被在线会话占用时，下一个会叫 `lead-2`。名字在会话打开时读取。

**bridge 本身**在启动时读取 `~/.agent-bridge/config.json`，改动后运行 `agent-bridge restart` 生效。

| 键 | 环境变量 | |
|---|---|---|
| `language` | `AGENT_BRIDGE_LANG` | `en` 或 `zh`，用于 bridge 对 agent 说的话和命令行，默认跟随系统。仪表盘有自己的切换按钮 |
| `loopGuard` | `AGENT_BRIDGE_THREAD_MAX_MSGS`、`AGENT_BRIDGE_THREAD_WINDOW_SEC` | 什么时候暂停一对会话，默认 `{ "messages": 12, "seconds": 120 }` |
| `embedOrigins` | | 哪些页面可以[用 iframe 嵌入仪表盘](docs/http-api.md#the-dashboard-in-a-page-of-yours)，默认没有 |
| `port` | `AGENT_BRIDGE_PORT` | 47788 |
| | `AGENT_BRIDGE_HOME` | 消息、设置和日志的位置，代替 `~/.agent-bridge` |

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

0.2 是另一个用 Python 写的程序，还支持 DeepSeek Harness。需要的话仍可使用 [v0.2.2](https://github.com/anti-entropy-systems/agent-bridge/tree/v0.2.2)。

MIT 许可证。
