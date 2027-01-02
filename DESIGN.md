# agent-bridge 设计

让 Claude Code、Codex、Antigravity App 的会话互相来往，用起来和各家自己的会话间交流一样。

## 硬性要求

1. **收**：进入对方上下文的必须是会话间消息，看得出发件人，能照原生方式回信。会记成用户输入的入口不合格。
2. **发**：agent 用自己平时联系其他会话的工具发给外部会话。
3. **dispatch**：新会话收到的第一条任务也是会话间消息，发件人是派出它的会话。
4. **状态**只取自原生信号。取不到就是 `unknown`，不用超时去猜。
5. **发不到就直接报错**：不排队，不稍后重试。agent 能自己解决的（id 错、会话已结束）告诉 agent；其余的要求 agent 转告用户，写明需要用户做什么。
6. **Windows 上全程管理员权限**：默认用户的所有 agent 都以管理员身份运行。daemon、占位进程、dispatch 出来的会话都不得降权，也不采用依赖普通权限的方案。
7. **不反复弹信任**：hook 命令固定不变，逻辑放在 daemon 里；dispatch 到新目录时不弹信任确认。

## 结构

```
hook / MCP（各 agent 进程内，瘦客户端）、CLI、脚本        仪表盘（web/index.html）
        │ 127.0.0.1 HTTP + token                          │ 同一端口，cookie
        ▼                                                 ▼
daemon ── api（/api，见 docs/http-api.md）
        ├─ core（登记、图谱、路由、dispatch）── store（SQLite）
        └─ adapters/{claude,codex,antigravity}
```

daemon 由第一个 hook 或 MCP 调用拉起，全机一个。

对 agent 和人说的话都在 `src/text.mjs`，中英各一份，用 `say(key, values)` 取。id、状态名、工具说明和日志不翻译。

## 概念

- **session**：主键是 `<agent>:<原生 id>`。名字只用来显示和查找，可以重复。
- **固定名字**（alias）：来自 `AGENT_BRIDGE_PEER` 或会话目录里的 `.agent-bridge(.local).json`，会话登记时读取，显示和查找都优先于原生名字。被别的在线窗口占用时加 `-2`、`-3`。
- **用户**：`human:dashboard`，从仪表盘、CLI 或脚本发消息时的发件人。发给 agent 的正文前会注明来自用户；发给它的消息只显示在仪表盘上，不经过 adapter。agent 之间的限制（暂停、只能关闭 dispatch 出来的会话）对它不适用。
- **lineage**：同一个窗口里 `/clear` 前后的会话属于同一条 lineage。发给已结束会话的消息，会转给同一 lineage 里还活着的那个；绝不转给别的 lineage。
- **avatar**：某个外部会话在某一家里的原生替身，以 lineage 为单位。
  - Claude：会话登记文件 + 本地 socket（Windows 上是 named pipe）+ 一个占位进程。别的账号的 Claude 会话不用 avatar：把它的登记文件和 key 复制过去，双方就能直接来往。
  - Antigravity：一个已归档、从没跑过的 conversation，信件由 App 存着，不唤醒也不跑模型。App 禁止跨项目发消息，所以每条 lineage 在每个用到它的项目里各一个。
  - Codex：没有替身。窗口都连在一个共享的 app-server 上，外部消息由它直接放进 thread，用 `<codex_delegation>` 信封写明来自哪个会话。信封放在输入里，不放在 `toolOutput` 里：thread 里已经有过对话时，模型看到单独的工具输出，多半会把用户的上一句话再答一遍（`gpt-6.2-sol` 实测 12 次错 8 次，信封放在输入里 12 次全对）；Codex 往外发用 bridge 补上的 `send_message_to_thread`。Codex 的系统提示要求没有授权就不要给别人发消息，较大的模型把用户的其他会话也算在内；写在消息里的授权它不认（实测 0/27），写在开发者指令里就认（20/20），所以由启动器和 dispatch 加在用户自己的指令后面。server 独立于 daemon，daemon 重启不影响窗口。
- **plain 窗口**：没连在共享 app-server 上的 Codex（直接开的 `codex`、编辑器里的）。别的进程写不了它的 thread，但它闲下来会自己取 Codex 队列（`thread/queue/add`，同 `codex queue`）里的内容。队列只收用户输入，所以正文用 `<codex_delegation>` 信封标明来源。忙闲、已读和最后的回复从它的 rollout 文件读（`codex-record.mjs`）。窗口没读就关了，要从队列撤回并报 `failed`，否则以后恢复那个 thread 时会冒出旧消息。它的工具来自插件的 `codex.mcp.json`；没有工具的旧窗口，由最后的回复代答。
- **群聊**：`group:<名字>`，`src/groups.mjs`。和用户一样是没有 adapter 的特殊会话，但各家都给它做 avatar，所以 agent 用原生工具就能发。成员记的是 lineage。一条消息先记成「发言人 → 群」，再逐个转成「群 → 成员」，转发的那些以原消息的 id 为 `batch`。建群不唤醒任何人；最后的回复不会自动转进群，要说话必须主动发，否则每个 turn 结束都会吵醒所有人。循环保护按整个群计，上限是两人对话的两倍。
- **edge**：`dispatched`（派出）、`subagent`、`forked`、`continued`（/clear 接续）。`messaged` 由消息记录算出，`member` 由群聊的成员算出，都不单独存。

- **消息开头**：只有一行，`from <会话 id>`；用户从仪表盘发的是 `from user`，群聊里加 ` in group:<名字>`，用户针对某条消息说话时下一行是 `re: <原文>`。写法在 `core.mjs` 的 `signed`。Claude 的原生标签和同项目的 Antigravity 会话已经写明发送者，不再加。其余说明放在 skill 里，不进每条消息。
- **长度上限**：agent 每条消息最多 100 字/词，写死，`src/length.mjs` 计数，`core.mjs` 的 `mustBeShort` 在 `send`、`broadcast`、`dispatch` 里检查（`dispatch` 在启动任何东西之前）。路径不计：裸路径只认 ASCII，引号、反引号、链接里的才允许空格和中文。Claude 的 `SendMessage` 由 `PreToolUse` 拦下，Claude 之间直连的也一样；hook 没跑到时由 avatar 拒绝并通知。最后的回复没法让 agent 重写，所以截到上限，全文存进 `answers/`，按时间清理。用户不受限。

## 消息状态

`sending` → `sent` 已交给原生管线 → `confirmed` 已在对方上下文里看到。
异常：`held`（对方那边等用户批准）、`failed`（包括对方没读就结束了）、`unconfirmed`（daemon 在投递途中重启，不重发，避免重复）。
同一收件人按顺序投递。

同一对会话来往太密时会被暂停：再发就是 `failed`，直到用户恢复。原生管线里的消息只记录，不计数也不拦。

## adapter 接口

`src/adapters/<agent>.mjs` 默认导出 `create({ core, log, config, kv })`，返回：

| 成员 | 说明 |
|---|---|
| `agent` | `'claude' \| 'codex' \| 'antigravity'` |
| `start()` / `stop()` | daemon 启动与退出。`stop` 收回自己放出去的 avatar；Antigravity 的例外，它们要在停机时存信 |
| `onHook({ event, payload, env })` | 可选，只有 Claude 用。归一化 hook，调用 `core.upsertSession` / `endSession` / `turnEnded`。返回值原样写到 hook 的 stdout |
| `identify({ env, meta })` | 由 MCP 请求的环境变量或 `_meta` 得出调用者的 session id，认不出返回 `null` |
| `check(session)` | 返回 `{ alive: true \| false \| null, activity?, name? }`。`null` 表示无法判断，保持现状 |
| `deliver(session, message, sender)` | 投递，返回 `{ state: 'sent' \| 'confirmed' \| 'held', detail? }`。发不到就 throw：`BridgeError` 是 agent 能解决的，`NeedsUser` 和其他错误会附上「转告用户」 |
| `syncAvatars(foreign)` | 参数是应当出现在这一家的全部外部会话（每条 lineage 一个），增删都以它为准，要幂等 |
| `launch({ cwd, model, effort, name, permissionMode, args, visible, parent })` | 启动空会话，返回 `{ nativeId, pid?, cwd?, meta? }`。不带任务，任务由 core 随后投递。`permissionMode` 和 `args`（额外的命令行参数，字符串数组）原样来自调用者；用不上的要 throw `BridgeError`，不能默默忽略 |
| `interrupt(session)` | 中断当前 turn |
| `close(session)` | 可选。结束会话并关掉它的窗口 |
| `setEngine(session, { model, effort })` | 可选。更换运行中会话的 model 或 effort |
| `unread(session)` | 可选。已经交给这个会话、但它还没读到的消息 id。它这时说的话不算对这些消息的回复 |
| `lineageAt(address)` | 可选。原生地址（来信上的发件人）属于哪条 lineage，用 bridge 的工具按来信地址回复时要用 |
| `addressOf(session, caller)` | 可选。某个外部会话在这一家里的原生地址，供 `list_sessions` 显示；没有就返回 `undefined` |
| `notify(session, { message, recipient })` | 可选。告诉发件人那条消息变成了 `held` / `failed` |
| `health()` | 返回 `{ ok, degraded? }` |
| `routes` | 可选。`{ 'POST /codex/...': (req, res) => {} }`，挂到 daemon 的 HTTP 上，自行鉴权 |

adapter 收到本家会话发给某个 avatar 的消息时，调用 `core.send({ from, to, body })`。`AGENT_BRIDGE_PEER` 由 adapter 从会话的环境变量取得，以 `alias` 传给 `core.upsertSession`。

token、peerToken 之类的凭据不进 store、日志和 API 输出。
