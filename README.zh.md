# agent-bridge

[English](README.md) | 简体中文

让同一台电脑（Windows、macOS 或 Linux）上的 Claude Code、Codex 和 Antigravity 会话互相来往，用起来和各家自己的会话间交流一样。

- **原生收发。** 找人、发消息、回信都用各家自己的方式：Claude Code 用 `ListAgents` 和 `SendMessage`，Codex 用 `send_message_to_thread`，Antigravity 用 `send_message`。收到的是会话间消息，不会记成用户输入。
- **不用手动加入。** 会话打开时自动登记，关闭时自动注销。
- **可检索的会话图谱。** 谁派出了谁、subagent、fork、`/clear` 前后的接续、谁和谁发过消息。
- **dispatch。** 任意一家都能启动另一家的独立会话并交代任务，结果以消息送回。
- **发不到就直接报错。** 不排队。agent 解决不了的，会要求它转告你。

## 安装

需要 Windows、macOS 或 Linux，[Node.js](https://nodejs.org) 24 以上，以及你要接入的 agent。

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

`~/.local/bin` 在 `PATH` 里要排在 `codex` 所在的目录前面，不对的话 `agent-bridge install` 会告诉你要加什么。已经开着的 Codex 窗口要重开。更新就是把这两条命令再跑一遍。

只想在 Claude Code 里用插件的话，`/plugin install agent-bridge --marketplace anti-entropy-systems/agent-bridge` 就够了。

**Windows 上的管理员权限。** 有管理员权限和没有的会话之间无法互通，所以 bridge 默认你的 agent 都以管理员身份运行。如果全都不是，在 `~/.agent-bridge/config.json` 里写 `{"requireElevation": false}`。

**macOS 和 Linux 上用同一个用户。** 所有 agent 都用你自己的账号运行，不要加 `sudo`：不同用户的会话无法互通，bridge 也会拒绝以 root 身份在你的主目录里工作。

**多个 Claude 账号。** Claude Code 的每个账号各用一个文件夹，bridge 会全部接入：`CLAUDE_CONFIG_DIR` 指定的、`~/.claude`，以及每个有过会话的 `~/.claude*`。不同账号的会话能互相看到、互相发消息，和同一账号下一样。想自己指定文件夹，就写在 `AGENT_BRIDGE_CLAUDE_DIRS` 里，分隔符和 `PATH` 相同；或者在 `config.json` 里写 `{"claude": {"dirs": ["~/.claude", "~/.claude-work"]}}`。由 Claude 派出的会话沿用派出者的账号，其他的用第一个文件夹。

**dispatch 打开的窗口。** Windows 上开在 Windows Terminal 里，没装就开普通控制台窗口；macOS 上开在 Terminal 里，如果 bridge 是从 iTerm 启动的就开在 iTerm 里（iTerm 执行前会先问你，勾选「Suppress this message permanently」再确认）；Linux 上用找到的第一个终端程序。在 macOS 和 Linux 上可以用 `config.json` 的 `terminal` 换成别的，写名字，或者写命令，例如 `["kitty", "--hold"]`。没有图形界面就开不了窗口，bridge 会告诉 agent 改用不开窗口的方式。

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
- **Claude Code**：用 `--safe-mode` 打开的窗口能收发消息，但没有 dispatch 等工具。你自己开的会话，只能在它的窗口里中断或换模型。
- **Antigravity**：App 要开着。每个给它发过消息的会话，会在相关项目里留一个已归档的会话当地址，那个会话结束 7 天后自动删除。和 App 的配合只在 Windows 上测试过。
- 由 bridge 在后台启动的 Claude Code 会话，会随 bridge 重启一起结束；开成窗口的不受影响。
- Claude Code 的会话登记和 Antigravity 的信箱没有官方文档，升级后可能失效。`agent-bridge status` 会指出哪里不对。

## 各家能做到什么

| | 新会话可选的权限模式 | 给命令行加参数 | 运行中换 model 或 effort | 关闭 |
|---|---|---|---|---|
| Claude Code | `plan`、`manual`、`dontAsk`、`acceptEdits`、`auto`、`bypassPermissions` | 可以 | 只限没有窗口的会话；有窗口的在窗口里输入 `/model` | 可以 |
| Codex | `read-only`、`workspace-write`、`danger-full-access` | 只限开窗口的会话 | 可以，从下一个 turn 开始生效 | 可以，没经过启动器打开的窗口除外 |
| Antigravity | 没有，由 App 的设置决定 | 不行 | 只能在 App 里换 | 停下并归档 |

agent 派出的会话，权限不能比它自己大。你自己可以随便选。

## 开发

```
npm test
npm run test:real    用本机装的 Claude Code 和 Codex 测试，模型由替身扮演；设 AGENT_BRIDGE_VISIBLE=1 会连窗口一起测
agent-bridge install --from <文件夹或 owner/repo@branch>
```

没有任何依赖。设计和 adapter 写法见 [DESIGN.md](DESIGN.md)。

0.2 是另一个程序：带仪表盘的 Python 服务，还支持 DeepSeek Harness。需要的话仍可使用 [v0.2.2](https://github.com/anti-entropy-systems/agent-bridge/tree/v0.2.2)。

MIT 许可证。
