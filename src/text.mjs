// What the bridge says to agents and people, in both languages. Ids, state names and tool descriptions stay as they are.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

export const texts = {
  en: {
    advice: '{error}. You cannot fix this yourself: tell your user what happened and what is needed from them.',
    'no reason': 'no reason was given',

    // Messages
    'user name': 'your user (dashboard)',
    'from user': 'From your user, sent through agent-bridge. An answer sent back to this sender appears in its dashboard.',
    'about message': 'It is about the message "{text}"',
    'silent end': '(finished without a final message)',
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
    ended: '{id} has ended',
    'close itself': 'a session cannot close itself',
    'close others': '{id} was not started with dispatch, so only your user may close it',
    'no engine': 'give a model, an effort, or both',
    'launch interrupted': 'the bridge was restarted while it was starting',
    'no address': 'this session is not registered with the bridge, so it has no address to send from',
    'unknown tool': 'unknown tool "{name}"',
    'bad arguments': '"args" has to be a list of texts',
    'bad number': '"{name}" has to be a whole number from {min} to {max}',
    'not json': 'the body of the request is not a JSON object',

    // Outcomes
    'is sent': 'Handed to the recipient\'s own message channel.',
    'is confirmed': 'Delivered: the recipient has it in context.',
    'is held': 'Not delivered yet, held on the recipient\'s side: {detail}',
    'is failed': 'NOT delivered: {detail}',
    'is unconfirmed': 'It is not known whether it was delivered: {detail}',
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
  send <session|"*"> <text>  write to a session, or to every live one, as the user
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
  },
  zh: {
    advice: '{error}。这不是你能解决的问题：请告诉你的用户发生了什么、需要他们做什么。',
    'no reason': '没有给出原因',

    'user name': '你的用户（仪表盘）',
    'from user': '这是你的用户通过 agent-bridge 发来的。直接回复这个发送者，回复会显示在它的仪表盘上。',
    'about message': '说的是这条消息：“{text}”',
    'silent end': '（已结束，没有最后的回复）',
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
    ended: '{id} 已结束',
    'close itself': '会话不能关闭自己',
    'close others': '{id} 不是用 dispatch 打开的，只有你的用户可以关闭它',
    'no engine': '请给出 model 或 effort，也可以两个都给',
    'launch interrupted': '启动过程中 bridge 重启了',
    'no address': '本会话没有在 bridge 登记，所以没有可用来发送的地址',
    'unknown tool': '没有叫“{name}”的工具',
    'bad arguments': '“args”必须是由文本组成的列表',
    'bad number': '“{name}”必须是 {min} 到 {max} 之间的整数',
    'not json': '请求的内容不是 JSON 对象',

    'is sent': '已交给对方自己的消息通道。',
    'is confirmed': '已送达：对方已经读到。',
    'is held': '还没送达，被对方那边扣下了：{detail}',
    'is failed': '没有送达：{detail}',
    'is unconfirmed': '不知道有没有送达：{detail}',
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
  send <会话|"*"> <内容>     以用户身份给一个会话写消息，"*" 是所有在线会话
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
