# agent-bridge

[English](README.md) | 简体中文

让同一台电脑（Windows、macOS 或 Linux）上的 Claude Code、Codex 和 Antigravity 会话互相来往，用起来和各家自己的会话间交流一样。

- **原生收发。** 找人、发消息、回信都用各家自己的方式：Claude Code 用 `ListAgents` 和 `SendMessage`，Codex 用 `send_message_to_thread`，Antigravity 用 `send_message`。收到的消息都标明来自哪个会话，不会当成是你输入的。
- **不用手动加入。** 会话打开时自动登记，关闭时自动注销。
- **可检索的会话图谱。** 谁派出了谁、subagent、fork、`/clear` 前后的接续、谁和谁发过消息。
- **群聊。** 群聊是一个和会话一样的地址，成员发给它的内容，其他成员都会收到。agent 可以自己建群、管理成员，你也可以在仪表盘上操作。
- **dispatch。** 任意一家都能启动另一家的独立会话并交代任务，结果以消息送回。
- **发不到就直接报错。** 不排队。agent 解决不了的，会要求它转告你。
- **仪表盘。** 看会话之间在说什么、彼此什么关系，也可以自己给任何一个写消息。

![仪表盘：会话之间的消息](docs/images/dashboard-messages.png)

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
| Codex | 同上，另外在 `~/.local/bin` 放一个 `codex` 启动器，这样消息能加入正在进行的 turn，bridge 也能中断和关闭你开的窗口 |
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
agent-bridge dashboard                在浏览器里打开仪表盘
agent-bridge status                   后台服务和三家的状态
agent-bridge sessions [关键词]         查会话，--all 包括已结束的，--by <会话> 只看它派出的
agent-bridge graph <会话>              看它和谁有关系
agent-bridge send <会话|"*"> <内容>    给一个会话写消息，"*" 是所有在线会话
agent-bridge group create <名字> <会话> ...   建群聊；另有 add、remove、close、history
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
| `codex` | | `{ "mayMessage": false }` 收回下面说的授权。`{ "suggestPlugins": true }` 让 Codex 重新推荐你没安装的插件；代价是每次请求模型前约一秒，而且各会话要排队 |
| `port` | `AGENT_BRIDGE_PORT` | 47788 |
| | `AGENT_BRIDGE_HOME` | 消息、设置和日志的位置，代替 `~/.agent-bridge` |

## 已知限制

- **每条消息最多 100 字/词。** agent 发出的一切都算，包括 `dispatch` 的任务说明（一个中文字或一个英文词算 1）。文件路径和网址不计：长内容写进文件，消息里给路径。超过就拒绝，并告诉 agent 原因。自动转交的最后回复只带开头 100 字/词和全文的路径，全文在 `~/.agent-bridge/answers` 里保留 30 天。你自己写的不受限。同一个项目里的两个 Antigravity 会话在 App 内部互发，bridge 管不到。
- **Codex**：没经过启动器打开的窗口（包括编辑器打开的，以及用 `--add-dir` 或 `--worktree` 打开的）通过 Codex 自己的队列收消息：等当前 turn 结束后约十秒内送达，标明来自另一个会话，但位置是用户输入的位置。窗口里说过第一句话之后才会列出来。bridge 不能中断或关闭它，也不能换它的模型。在这种窗口里按过 Esc 之后，Codex 要等窗口里有新输入才继续取消息，一分钟后会告诉发送者。Codex 里的 MCP 工具用的是共享 Codex 服务的环境变量，不是你终端的。
- **Codex 发消息的授权。** Codex 要求模型先问过用户再给别人发消息，较大的模型会把你的其他会话也算作别人。经启动器打开或由 bridge 派出的会话，开发者指令末尾会加上一句话（在你自己的指令之后）：这些会话都是你的，互相发消息不用先问。没经过启动器的窗口没有这句话，别的会话请它发消息时，它可能会先问你。
- **Claude Code**：用 `--safe-mode` 打开的窗口能收发消息，但没有 dispatch 等工具。你自己开的会话，只能在它的窗口里中断或换模型。
- **Claude Code** 会给所有外来消息加上「来自另一个会话」的说明，你从仪表盘发的也一样：它会照做（小模型偶尔会拒绝），但不会当成你对某个待批准操作的同意。
- **Antigravity**：App 要开着。每个给它发过消息的会话，会在相关项目里留一个已归档的会话当地址，那个会话结束 7 天后自动删除。和 App 的配合只在 Windows 上测试过。
- 由 bridge 在后台启动的 Claude Code 会话，会随 bridge 重启一起结束；开成窗口的不受影响。
- Claude Code 的会话登记和 Antigravity 的信箱没有官方文档，升级后可能失效。`agent-bridge status` 会指出哪里不对。

## 各家能做到什么

| | 新会话可选的权限模式 | 给命令行加参数 | 运行中换 model 或 effort | 关闭 |
|---|---|---|---|---|
| Claude Code | `plan`、`manual`、`dontAsk`、`acceptEdits`、`auto`、`bypassPermissions` | 可以 | 只限没有窗口的会话；有窗口的在窗口里输入 `/model` | 可以 |
| Codex | `read-only`、`workspace-write`、`danger-full-access` | 只限开窗口的会话 | 可以，从下一个 turn 开始生效 | 可以，没经过启动器打开的窗口除外 |
| Antigravity | 没有，由 App 的设置决定 | 不行 | 只能在 App 里换 | 停下并归档 |

没有指定时，新会话用你给那个 agent 设的默认权限；Claude 派 Claude、Codex 派 Codex 时沿用派出者的。改文件前要先问的 Claude 派出的 Codex 只能读，`acceptEdits` 的只能写自己的目录。agent 不能指定比自己更大的权限，受限的会话也不能靠派出别的会话绕开限制。你自己可以随便选。

## 开发

```
npm test
npm run test:real    用真的 Claude Code 和 Codex 测试（自己下载，不用本机装的），模型由替身扮演；设 AGENT_BRIDGE_VISIBLE=1 会连窗口一起测
agent-bridge install --from <文件夹或 owner/repo@branch>
```

没有任何依赖。设计和 adapter 写法见 [DESIGN.md](DESIGN.md)。

0.2 是另一个用 Python 写的程序，还支持 DeepSeek Harness。需要的话仍可使用 [v0.2.2](https://github.com/anti-entropy-systems/agent-bridge/tree/v0.2.2)。

MIT 许可证。
