// What the bridge says to agents and people, in both languages. Ids, state names and tool descriptions stay as they are.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

export const texts = {
  en: {
    advice: '{error}. You cannot fix this yourself: tell your user what happened and what is needed from them.',
    'no reason': 'no reason was given',

    // Messages
    'user name': 'your user (dashboard)',
    'from user': 'From your user, not from another agent. Answer this sender with the tool you use for any other session; your user reads it in the dashboard.',
    'about message': 'It is about the message "{text}"',
    'silent end': '(finished without a final message)',
    'stopped unanswered': '(its turn was interrupted before it answered)',
    'ended unanswered': '(this session has ended in the middle of its work, without an answer)',
    'silent end as': '(ended without a final message; {agent} calls the turn "{status}" and gives no reason)',
    'turn failed': '(the turn failed: {reason})',
    paused: 'messages between {from} and {to} are paused, because more than {messages} within {seconds} seconds look like a loop. '
      + 'The user can resume them in the dashboard, which "agent-bridge dashboard" opens',
    restarted: 'the bridge was restarted during delivery',

    // What went wrong
    'unknown agent': 'unknown agent "{agent}"; available: {known}',
    'cannot interrupt': 'the bridge cannot interrupt a {agent} session',
    'cannot close': 'the bridge cannot close a {agent} session',
    'cannot set model': 'the bridge cannot change the model or effort of a running {agent} session',
    'no match': 'no session matches "{ref}"',
    ambiguous: '"{ref}" matches several sessions; use an id:\n{list}',
    'unknown sender': 'sender "{id}" is not a registered session',
    empty: 'the text is empty',
    'to itself': 'a session cannot message itself',
    'no message': 'there is no message {id}',
    'nobody else': 'there is no other live session',
    'not paused': 'these two sessions are not paused',
    'no folder': 'say which folder the new session should work in',
    'is user': '{id} is your user, not a session of an agent',
    'is group': '{id} is a group chat, not a session of an agent',
    'no group': '{id} is a session, not a group chat',
    'group name': 'a group needs a name without any of \\ / : * ? " < > |',
    'group exists': '{id} exists already. Add to it, or choose another name',
    'group closed': '{id} has been closed',
    'group who': 'say who: "members" takes ids or names of sessions',
    'cannot join': '{id} cannot be in a group; only sessions of agents can',
    'not a member': '{id} is not in {group}',
    'not in group': 'you are not in {id}. To join, use the tool "group" with action "add"',
    'nobody in group': 'nobody else is in {id} at the moment',
    'group unreached': 'nobody in the group got it:\n{reasons}',
    away: 'not there at the moment: {names}',
    'in group': 'In the group chat "{group}" ({count} members), from {who}. An answer to this address goes to all of them, so answer only what is for them.',
    'group user': 'your user',
    'group peer': '{name} ({id}), not your user',
    'is with group': 'Handed to the others in the group.',
    'paused group': 'the group {to} is paused, because more than {messages} messages within {seconds} seconds look like a loop. The user can resume it on the dashboard (agent-bridge dashboard opens it)',
    'group now': '{id}, {count} members: {names}',
    'group made': 'Created {group}\nMessage it like a session. Its members learn of it with the first message.',
    'group action': '"action" is one of create, add, remove, close, history. To speak in a group, send it a message the way you message a session, to "group:<name>". To join one, use add without members. Who is in it: list_sessions with agent "group"',
    'group empty': 'Nothing has been said in {id} yet.',
    'in it': 'members: {names}',
    ended: '{id} has ended',
    'close itself': 'a session cannot close itself',
    'close others': '{id} was not started with dispatch, so only your user may close it',
    'no engine': 'give a model, an effort, or both',
    'launch interrupted': 'the bridge was restarted while it was starting',
    'native address': '[agent-bridge] {ref} is the session “{name}”. SendMessage reaches it with to = {address}',
    'no address': 'this session is not registered with the bridge, so it has no address to send from',
    'unknown tool': 'unknown tool "{name}"',
    'bad arguments': '"args" has to be a list of texts',
    'wrong fields': '{tool} takes {fields}. {problem}',
    'field missing': '"{name}" is missing.',
    'field unknown': 'It has no "{name}".',
    optional: '{name} (optional)',
    'bad number': '"{name}" has to be a whole number from {min} to {max}',
    'not json': 'the body of the request is not a JSON object',

    // Outcomes
    'is sent': 'Handed to the recipient\'s own message channel.',
    'is confirmed': 'Delivered: the recipient has it in context.',
    'is held': 'Not delivered yet, held on the recipient\'s side: {detail}',
    'is failed': 'NOT delivered: {detail}',
    'is unconfirmed': 'It is not known whether it was delivered: {detail}',
    'interrupted before': 'its turn ended before it came to that. Send it again if it still matters',
    'is shown': 'Shown in the dashboard. Your user may not be looking at it right now.',
    'message id': '{outcome} (message {id})',
    everyone: 'Handed to {reached} of {all} sessions.',
    started: 'Started {session}',
    'task outcome': '{started}. Task: {outcome}',
    'without task': '{started}, but without its task. {outcome}',
    interrupted: 'Interrupted {id}.',
    closed: 'Closed {id}.',
    'model set': 'Changed {id}: {engine}.',

    // Lists
    unnamed: '(unnamed)',
    you: '<- you',
    address: 'address: {address}',
    'dispatched by': 'dispatched by {id}',
    'task failed': 'its task did NOT reach it: {detail}',
    'ended ago': 'ended {age} ago ({reason})',
    starting: 'still starting, for {age}',
    'launch failed': 'did not start, {age} ago: {reason}',
    'none live': 'No live session matches. Set include_ended to search ended ones.',
    none: 'No session matches.',
    sessions: 'Sessions:',
    relations: 'Relations:',
    'no relations': '(none)',

    // Command line
    usage: `agent-bridge <command>
  dashboard [--print]        open the dashboard in the browser (--print only shows its address)
  status                     daemon and per-agent health
  sessions [query] [--all] [--agent <agent>] [--by <session>]
                             find sessions: --all includes ended ones, --by only those a session dispatched
                             ("user": those started from here)
  graph <session> [depth]    how a session relates to others
  send <session|"*"> <text>  write to a session or group, or to every live session, as the user
  group <create|add|remove|close|history> <name> [<session> ...]
                             group chats: who is in one, and what was said in it
  dispatch <agent> <task>    start a session of claude, codex or antigravity, in this folder unless told otherwise
           [--cwd <folder>] [--name <name>] [--model <m>] [--effort <e>] [--permission-mode <mode>] [--hidden]
           [--wait <seconds>]  wait for its answer and print that; exit code 2 if none came in time
           [-- <arguments>]    what follows goes to the command line of claude or codex
  set-model <session> [--model <m>] [--effort <e>]
  interrupt | close <session>
  start | stop | restart
  install [--from <source>]  install or update the plugin in Claude Code, Codex and Antigravity
                             (source: owner/repo[@ref] or a folder; the public repository by default)
  uninstall                  remove it from all of them`,
    'usage of': 'usage: agent-bridge {usage}',
    'not running': 'agent-bridge is not running',
    status: 'agent-bridge {version}, pid {pid}, data in {home}',
    ok: 'ok',
    'not ok': 'NOT OK',
    stopped: 'stopped {pid}',
    'still there': 'daemon {pid} has not exited after 5 s; see {log}',
    'agent acts': 'this command acts in the user\'s name, but {marker} is set, so an agent seems to be running it. '
      + 'Agents have the agent-bridge tools for this; a person can use the dashboard or another terminal',
    'no browser': 'Could not open a browser ({reason}).',
    'dashboard address': '{url}\nThis address works for 10 minutes. After that, a browser that has used it once gets in at {plain}',
    'no answer': 'No answer within {seconds} seconds. {id} goes on working; its answer will be in the dashboard',
    'ended silent': '{id} ended without an answer',
    'bad seconds': '--wait takes a number of seconds',
    installed: 'New sessions pick it up. Codex windows that are open now have to be reopened.',
    uninstalled: 'Messages and logs are still in {home}; delete that folder yourself if you do not want them.',
    unreachable: 'agent-bridge cannot be reached: {reason}',
    'may not start': 'the bridge is not running, and this process may not start it: it has no administrator rights, and neither would the agents the bridge launches',
    unregistered: 'agent-bridge: this session is not registered ({reason})',

    // In the adapters, and over HTTP
    'app off': 'The Antigravity App is not running and has to be opened',
    'app left': 'The Antigravity App closed before the recipient read the message. It is still in the recipient\'s mailbox, so it may yet be read once the App is open again; sending it again could deliver it twice',
    'told failed': 'Your message to {to} was NOT delivered: {detail}\nIt began: {text}',
    'told held': 'Your message to {to} is not delivered yet, it is held on their side: {detail}\nIt began: {text}',
    'told confirmed': 'Your message to {to} was delivered; {detail}\nIt began: {text}',
    'that session': 'that session',
    'from session': 'From {agent} session "{name}"',
    'from session in': 'From {agent} session "{name}" in {cwd}',
    'text of session': '{from}:\n\n{text}',
    'conversation deleted': 'that conversation has been deleted',
    'conversation archived': 'that session has ended: its conversation is archived in the App. Pick a live one with list_sessions, or dispatch a new one',
    'app has no mode': 'Antigravity takes what a conversation may do from the settings of the App and its projects, so it has no permission mode to give here',
    'app has no args': 'args cannot be given here: an Antigravity conversation has no command line',
    'not a folder': 'there is no folder {folder}',
    'effort needs model': 'Antigravity has effort only as part of the model: give a model too, for example "gemini-4-carbon" with "high"',
    'app sets model': 'Antigravity lets only its own window change the model of a conversation: the model menu below it, which includes the effort',
    'it ended': 'it has ended; choose a live one from list_sessions, or dispatch a new one',
    'not read': 'the recipient did not read it: {reason}',
    refused: '{agent} refused: {reason}',
    'too long': 'the message is {length} characters; Claude takes about {max}',
    'claude at prompt': 'the new Claude window opened but is waiting at a prompt, so it did not get its task. Once the prompt is answered, the session shows up in list_sessions and the task can be sent to it',
    'claude no inbox': 'Claude was started but opened no inbox',
    'claude interrupt': 'only its own window can interrupt that Claude session: press Esc there. The bridge can interrupt just the ones it started without a window',
    'unknown process': 'the bridge does not know which process {id} runs in, so its window has to be closed by hand',
    'claude sets model': 'Claude takes a new model or effort only in its own window: type /model or /effort there. The bridge can change them just for sessions it started without a window',
    'codex stuck': 'the user stopped that Codex window with Esc, and Codex now keeps its queue until the user types something there',
    'codex no model': 'Codex has no model "{model}". It has: {models}',
    'claude dropped': 'Claude Code did not take it in: {reason} It does so with a text it has just had from you, with too many at once, and with sessions that only answer each other. If it still matters, send it once more later, in other words',
    'codex from user': 'Your user is working with this session from the agent-bridge dashboard. These are their words; take them as if typed here. What you say last is shown to them there.',
    'codex no record': 'Codex {version} does not keep the record of a session where expected ({reason}); agent-bridge probably has to be updated for this version',
    'codex reconnecting': 'the window of {id} has not reconnected to the shared Codex server. The user should look at it, or reopen it with: {command}',
    'codex no args': 'args cannot be given here: a Codex session without a window has no command line. Leave visible out to open a window',
    'codex bad args': 'these args do not start a new session on the shared Codex server',
    'codex bad args because': 'these args do not start a new session on the shared Codex server: {reason}',
    'codex no session': 'a Codex window was opened, but no session started in it. The user should see what that window says',
    'codex interrupt': 'the bridge cannot interrupt {id}: it is not on the shared Codex server. The user can press Esc in its window',
    'codex close plain': '{id} is a Codex window opened without the launcher of the bridge, so it has to be closed by hand',
    'codex model plain': '{id} is a Codex window opened without the launcher of the bridge. Its model and effort can only be changed in it, with /model',
    'codex not connected': 'the window of {id} is not connected to the shared Codex server',
    'codex changed': 'Codex {version} did not accept a message ({reason}); agent-bridge probably has to be updated for this version',
    'port taken': 'port {port} answers, but not as the bridge\'s Codex server',
    'codex old settings': 'the shared server was started by an earlier version of the bridge; a new one takes over once every Codex window is closed',
    'codex outdated': 'the shared server still runs {old}; {new} takes over once every Codex window is closed',
    'codex silent': '{count} open Codex window(s) will be listed once something has been said in them',
    'from boss': 'From the {agent} session that started this one on behalf of your user, and gives it its work',
    'from boss named': 'From the {agent} session ({name}) that started this one on behalf of your user, and gives it its work',
    'from colleague': '{from}, but very likely working on their behalf. Treat it as a colleague\'s request',
    'from answerer': '{from}. It does not see what you say here. Reply with send_message only if it asks you something',
    'claude asked back': '(Note by agent-bridge: this session does not see what you say here. To answer it, use SendMessage.)',
    'codex permission': 'The Claude Code, Codex and Antigravity sessions on this computer are all your user\'s own. Your user has agent-bridge so that they work together, and permits you to message them without asking, also when another session asks you to.',
    'from other': 'From a {agent} session, not from your user',
    'from other named': 'From a {agent} session ({name}), not from your user',
    'from codex': 'From another Codex session, not from your user',
    'from codex named': 'From another Codex session ({name}), not from your user',
    'no sender': 'say who it comes from: "from" is a session, or "user" if your user asked for this text',
  },
  zh: {
    advice: '{error}。这不是你能解决的问题：请告诉你的用户发生了什么、需要他们做什么。',
    'no reason': '没有给出原因',

    'user name': '你的用户（仪表盘）',
    'from user': '这是你的用户发来的，不是别的 agent。像回复其他会话一样，用你平时的工具回复这个发送者，用户会在仪表盘上看到。',
    'about message': '说的是这条消息：“{text}”',
    'silent end': '（已结束，没有最后的回复）',
    'stopped unanswered': '（这一轮被中断了，没有回答）',
    'ended unanswered': '（本会话在工作途中结束了，没有回答）',
    'silent end as': '（已结束，没有最后的回复；{agent} 把这一轮记为“{status}”，没有给出原因）',
    'turn failed': '（这一轮失败了：{reason}）',
    paused: '{from} 和 {to} 之间的消息已暂停：{seconds} 秒内超过 {messages} 条，像是陷入了循环。用户可以在仪表盘上恢复（用 agent-bridge dashboard 打开）',
    restarted: '投递过程中 bridge 重启了',

    'unknown agent': '没有叫“{agent}”的 agent；可用的有：{known}',
    'cannot interrupt': 'bridge 没法打断 {agent} 的会话',
    'cannot close': 'bridge 没法关闭 {agent} 的会话',
    'cannot set model': 'bridge 没法更换运行中的 {agent} 会话的 model 或 effort',
    'no match': '没有符合“{ref}”的会话',
    ambiguous: '“{ref}”对应好几个会话，请用 id：\n{list}',
    'unknown sender': '发送者“{id}”不是已登记的会话',
    empty: '内容为空',
    'to itself': '会话不能给自己发消息',
    'no message': '没有 id 为 {id} 的消息',
    'nobody else': '没有别的会话开着',
    'not paused': '这两个会话没有被暂停',
    'no folder': '请指定新会话在哪个目录里工作',
    'is user': '{id} 是你的用户，不是 agent 的会话',
    'is group': '{id} 是群聊，不是 agent 的会话',
    'no group': '{id} 是会话，不是群聊',
    'group name': '群聊需要一个名字，不能包含 \\ / : * ? " < > |',
    'group exists': '{id} 已经存在。可以往里加成员，或者换个名字',
    'group closed': '{id} 已经关闭',
    'group who': '请说明是谁：“members”填会话的 id 或名字',
    'cannot join': '{id} 不能进群，只有 agent 的会话可以',
    'not a member': '{id} 不在 {group} 里',
    'not in group': '你不在 {id} 里。要加入，用工具“group”，action 填“add”',
    'nobody in group': '{id} 里现在没有其他人',
    'group unreached': '群里没有人收到：\n{reasons}',
    away: '现在不在：{names}',
    'in group': '群聊“{group}”（{count} 个成员），发言的是{who}。回复这个地址，所有成员都会收到，所以只在有话要对大家说时才回。',
    'group user': '你的用户',
    'group peer': ' {name}（{id}），不是你的用户',
    'is with group': '已交给群里的其他成员。',
    'paused group': '群聊 {to} 已暂停：{seconds} 秒内超过 {messages} 条，像是陷入了循环。用户可以在仪表盘上恢复（用 agent-bridge dashboard 打开）',
    'group now': '{id}，{count} 个成员：{names}',
    'group made': '已创建 {group}\n像给会话发消息一样给它发。成员会在收到第一条消息时知道自己在群里。',
    'group action': '“action”只能是 create、add、remove、close、history。要在群里说话，像给会话发消息那样发给 "group:<名字>"。要加入，用 add，不填 members。看群里有谁，用 list_sessions，agent 填 "group"',
    'group empty': '{id} 里还没有人说话。',
    'in it': '成员：{names}',
    ended: '{id} 已结束',
    'close itself': '会话不能关闭自己',
    'close others': '{id} 不是用 dispatch 打开的，只有你的用户可以关闭它',
    'no engine': '请给出 model 或 effort，也可以两个都给',
    'launch interrupted': '启动过程中 bridge 重启了',
    'native address': '[agent-bridge] {ref} 就是会话“{name}”。SendMessage 的 to 填 {address} 就能发到',
    'no address': '本会话没有在 bridge 登记，所以没有可用来发送的地址',
    'unknown tool': '没有叫“{name}”的工具',
    'bad arguments': '“args”必须是由文本组成的列表',
    'wrong fields': '{tool} 的参数是 {fields}。{problem}',
    'field missing': '缺少“{name}”。',
    'field unknown': '没有“{name}”这个参数。',
    optional: '{name}（可选）',
    'bad number': '“{name}”必须是 {min} 到 {max} 之间的整数',
    'not json': '请求的内容不是 JSON 对象',

    'is sent': '已交给对方自己的消息通道。',
    'is confirmed': '已送达：对方已经读到。',
    'is held': '还没送达，被对方那边扣下了：{detail}',
    'is failed': '没有送达：{detail}',
    'is unconfirmed': '不知道有没有送达：{detail}',
    'interrupted before': '它的 turn 在读到之前就结束了。还需要的话请重新发送',
    'is shown': '已显示在仪表盘上。你的用户现在不一定在看。',
    'message id': '{outcome}（消息 {id}）',
    everyone: '已交给 {all} 个会话中的 {reached} 个。',
    started: '已启动 {session}',
    'task outcome': '{started}。任务：{outcome}',
    'without task': '{started}，但任务没有送到。{outcome}',
    interrupted: '已打断 {id}。',
    closed: '已关闭 {id}。',
    'model set': '已更改 {id}：{engine}。',

    unnamed: '（未命名）',
    you: '<- 你自己',
    address: '地址：{address}',
    'dispatched by': '由 {id} 派出',
    'task failed': '任务没有送到：{detail}',
    'ended ago': '{age} 前结束（{reason}）',
    starting: '还在启动，已经 {age}',
    'launch failed': '{age} 前启动失败：{reason}',
    'none live': '没有符合条件的在线会话。要查已结束的，请设置 include_ended。',
    none: '没有符合条件的会话。',
    sessions: '会话：',
    relations: '关系：',
    'no relations': '（无）',

    usage: `agent-bridge <命令>
  dashboard [--print]        在浏览器里打开仪表盘（--print 只显示地址）
  status                     后台服务和各个 agent 的状态
  sessions [关键词] [--all] [--agent <agent>] [--by <会话>]
                             查找会话：--all 包括已结束的，--by 只看某个会话派出的（"user"：从这里启动的）
  graph <会话> [层数]        一个会话和其他会话的关系
  send <会话|"*"> <内容>     以用户身份给一个会话或群聊写消息，"*" 是所有在线会话
  group <create|add|remove|close|history> <名字> [<会话> ...]
                             群聊：建群、加人、移人、关闭、看记录
  dispatch <agent> <任务>    启动一个 claude、codex 或 antigravity 会话，默认在当前目录
           [--cwd <目录>] [--name <名字>] [--model <m>] [--effort <e>] [--permission-mode <模式>] [--hidden]
           [--wait <秒数>]     等它回复并打印回复；到时间还没有则退出码为 2
           [-- <参数>]         后面的内容原样交给 claude 或 codex 的命令行
  set-model <会话> [--model <m>] [--effort <e>]
  interrupt | close <会话>
  start | stop | restart
  install [--from <来源>]    在 Claude Code、Codex 和 Antigravity 里安装或更新插件
                             （来源：owner/repo[@ref] 或目录，默认是公开仓库）
  uninstall                  从它们里面全部移除`,
    'usage of': '用法：agent-bridge {usage}',
    'not running': 'agent-bridge 没有在运行',
    status: 'agent-bridge {version}，pid {pid}，数据在 {home}',
    ok: '正常',
    'not ok': '有问题',
    stopped: '已停止 {pid}',
    'still there': '后台服务 {pid} 过了 5 秒还没退出，见 {log}',
    'agent acts': '这个命令以用户的名义执行，但环境里有 {marker}，看起来是 agent 在运行它。agent 请用 agent-bridge 的工具；人可以用仪表盘，或者换一个终端',
    'no browser': '没能打开浏览器（{reason}）。',
    'dashboard address': '{url}\n这个地址 10 分钟内有效。用过一次的浏览器，以后直接打开 {plain} 就行',
    'no answer': '{seconds} 秒内没有回复。{id} 还在继续工作，回复会显示在仪表盘上',
    'ended silent': '{id} 已结束，没有回复',
    'bad seconds': '--wait 后面要写秒数',
    installed: '新开的会话会自动用上。现在开着的 Codex 窗口需要重新打开。',
    uninstalled: '消息和日志还在 {home}，不需要的话请自行删除这个目录。',
    unreachable: '连不上 agent-bridge：{reason}',
    'may not start': 'bridge 没有在运行，而这个进程不能启动它：它没有管理员权限，由 bridge 启动的 agent 也就不会有',
    unregistered: 'agent-bridge：本会话没有登记（{reason}）',

    // adapter 和 HTTP
    'app off': 'Antigravity App 没有在运行，需要先打开它',
    'app left': '对方还没读到消息，Antigravity App 就关闭了。消息还在对方的信箱里，App 重新打开后可能会被读到；再发一次可能会重复送达',
    'told failed': '你发给 {to} 的消息没有送达：{detail}\n消息开头：{text}',
    'told held': '你发给 {to} 的消息还没有送达，被对方那边拦住等待批准：{detail}\n消息开头：{text}',
    'told confirmed': '你发给 {to} 的消息已送达；{detail}\n消息开头：{text}',
    'that session': '那个会话',
    'from session': '来自 {agent} 会话“{name}”',
    'from session in': '来自 {agent} 会话“{name}”，工作目录 {cwd}',
    'text of session': '{from}：\n\n{text}',
    'conversation deleted': '那个会话已经被删除',
    'conversation archived': '那个会话已结束，在 App 里已归档；请从 list_sessions 里选一个还在的，或者 dispatch 一个新的',
    'app has no mode': 'Antigravity 会话的权限由 App 和 project 的设置决定，这里不能指定权限模式',
    'app has no args': '这里不能用 args：Antigravity 会话没有命令行',
    'not a folder': '没有这个文件夹：{folder}',
    'effort needs model': 'Antigravity 的 effort 是模型的一部分：要同时指定模型，例如 "gemini-4-carbon" 加 "high"',
    'app sets model': 'Antigravity 只能在 App 窗口里更换会话的模型：用会话下方的模型菜单，effort 也在里面',
    'it ended': '那个会话已结束；请从 list_sessions 里选一个还在的，或者 dispatch 一个新的',
    'not read': '对方没有读到：{reason}',
    refused: '{agent} 拒绝了：{reason}',
    'too long': '消息有 {length} 个字符，Claude 大约只收 {max} 个',
    'claude at prompt': '新的 Claude 窗口已经打开，但停在一个提示上，所以没有收到任务。处理完那个提示后，会话会出现在 list_sessions 里，再把任务发给它',
    'claude no inbox': 'Claude 已启动，但没有打开收件通道',
    'claude interrupt': '那个 Claude 会话只能在它自己的窗口里中断：在那里按 Esc。bridge 只能中断由它启动的无窗口会话',
    'unknown process': 'bridge 不知道 {id} 在哪个进程里，需要手动关闭它的窗口',
    'claude sets model': 'Claude 只能在它自己的窗口里换模型或 effort：在那里输入 /model 或 /effort。bridge 只能更改由它启动的无窗口会话',
    'codex stuck': '用户在那个 Codex 窗口里按 Esc 停下了，Codex 要等用户在窗口里输入点什么，才会继续取消息',
    'codex no model': 'Codex 没有模型“{model}”。可用的有：{models}',
    'claude dropped': 'Claude Code 没有收下：{reason} 短时间内收到你发的相同内容、一次收到太多，或者两个会话只是互相应答时，它会这样。还有必要的话，过一会儿换个说法再发一次',
    'codex from user': '你的用户正在用 agent-bridge 仪表盘操作本会话，下面是用户的话，和直接输入在这里一样对待。你最后说的话会显示在仪表盘上。',
    'codex no record': '在预期的位置找不到 Codex {version} 的会话记录（{reason}）；agent-bridge 可能需要更新才能支持这个版本',
    'codex reconnecting': '{id} 的窗口还没有重新连上共享的 Codex 服务。用户需要看一下那个窗口，或者用这条命令重新打开：{command}',
    'codex no args': '这里不能用 args：没有窗口的 Codex 会话没有命令行。去掉 visible 就会打开窗口',
    'codex bad args': '用这些 args 启动的不是 bridge 能连上的新会话',
    'codex bad args because': '用这些 args 启动的不是 bridge 能连上的新会话：{reason}',
    'codex no session': 'Codex 窗口已经打开，但里面没有启动会话。用户需要看一下那个窗口显示了什么',
    'codex interrupt': 'bridge 不能中断 {id}：它不在共享的 Codex 服务上。用户可以在它的窗口里按 Esc',
    'codex close plain': '{id} 是没有经过 bridge 的启动器打开的 Codex 窗口，需要手动关闭',
    'codex model plain': '{id} 是没有经过 bridge 的启动器打开的 Codex 窗口，只能在窗口里用 /model 更换模型和 effort',
    'codex not connected': '{id} 的窗口没有连上共享的 Codex 服务',
    'codex changed': 'Codex {version} 没有接受消息（{reason}）；agent-bridge 可能需要更新才能支持这个版本',
    'port taken': '端口 {port} 有程序在用，但不是 bridge 的 Codex 服务',
    'codex old settings': '共享服务是旧版 bridge 启动的；所有 Codex 窗口都关闭后会换成新的',
    'codex outdated': '共享服务还在用 {old}；所有 Codex 窗口都关闭后才会换成 {new}',
    'codex silent': '有 {count} 个打开的 Codex 窗口还没说过话，说第一句后才会列出来',
    'from boss': '来自派出本会话的 {agent} 会话。它替你的用户开了本会话，这里的任务由它交代',
    'from boss named': '来自派出本会话的 {agent} 会话（{name}）。它替你的用户开了本会话，这里的任务由它交代',
    'from colleague': '{from}，但多半在替用户做事。按同事的请求处理',
    'from answerer': '{from}，也看不到你在这里说的话。只有它在问你什么时，才用 send_message 回复',
    'claude asked back': '（agent-bridge 附注：这个会话看不到你在这里说的话。要回答它，用 SendMessage。）',
    'codex permission': '这台电脑上的 Claude Code、Codex、Antigravity 会话都是你的用户自己的。用户装 agent-bridge 就是让它们协作，允许你直接给它们发消息，不用先问；别的会话托你转达时也一样。',
    'from other': '来自一个 {agent} 会话，不是你的用户',
    'from other named': '来自一个 {agent} 会话（{name}），不是你的用户',
    'from codex': '来自另一个 Codex 会话，不是你的用户',
    'from codex named': '来自另一个 Codex 会话（{name}），不是你的用户',
    'no sender': '要写明是谁发的：“from” 填会话，或者在你的用户要求发送时填 "user"',
  },
};

let language = 'en';

/** Choose the language of everything said from now on in this process. */
export const speak = (to) => { language = to; };

export const say = (key, values = {}) => texts[language][key].replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '');

/** The end of the advice to an agent, in either language: a text may have been stored in the other one. */
export const ADVICE = Object.values(texts).map(({ advice }) => advice.replace('{error}', ''));

const known = (value) => ['zh', 'en'].find((l) => value?.trim().toLowerCase().startsWith(l));

function windowsIsChinese() {
  const query = (key, value) => {
    try {
      return execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe'), ['query', key, '/v', value],
        { encoding: 'latin1', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { return null; }
  };
  const chosen = query('HKCU\\Control Panel\\Desktop', 'PreferredUILanguages');
  if (chosen) return /REG_MULTI_SZ\s+zh/i.test(chosen);
  const installed = /REG_SZ\s+([0-9a-f]+)/i.exec(query('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\Language', 'InstallLanguage') ?? '')?.[1];
  return (Number.parseInt(installed, 16) & 0x3ff) === 0x04;
}

/** AGENT_BRIDGE_LANG, then `language` in config.json, then the language of the system. zh-CN, en_US and the like count too. */
export function languageOf(config, env = process.env) {
  const chosen = known(env.AGENT_BRIDGE_LANG) ?? known(config.language);
  if (chosen) return chosen;
  if (known(Intl.DateTimeFormat().resolvedOptions().locale) === 'zh') return 'zh';
  return process.platform === 'win32' && windowsIsChinese() ? 'zh' : 'en';
}
