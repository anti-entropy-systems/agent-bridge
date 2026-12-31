// C, second part: what a dispatch can ask for, real windows, what goes wrong, and a chain. Judged by the records of the sessions.
// ONLY=options,folders,chain | agents,failures | rights-claude | rights-codex | windows,quoting runs a part, each in about a minute and a half.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bridgeCalls, childrenOf, facts, family, HOME_OF_C, incoming, isFrom, lead, samePath, word } from './c-common.mjs';
import { answerTo, api, ask, close, kill, log, messagesSince, MODELS, nameOf, openClaude, OUT, query, row, screen, sessionOf, sleep, start, startAll, tell, type, until } from './lib.mjs';

const only = process.env.ONLY?.split(',');
const part = async (name, work) => { if (only && !only.includes(name)) return; try { await work(); } catch (error) { row('C 脚本', name, false, error.stack.slice(0, 500)); } };
const at = Date.now();
const run = String(process.pid);
const said = async (s, wait = 55) => answerTo(s.message, wait);
const short = (text) => String(text ?? '').replace(/\s+/g, ' ').slice(0, 260);

/** Titles of all windows on the desktop. */
const desktop = () => spawnSync('powershell', ['-NoProfile', '-Command', `Add-Type @'
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class W { delegate bool P(IntPtr h, IntPtr l); [DllImport("user32")] static extern bool EnumWindows(P p, IntPtr l); [DllImport("user32")] static extern bool IsWindowVisible(IntPtr h); [DllImport("user32", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder b, int n);
public static List<string> All() { var r = new List<string>(); EnumWindows((h, l) => { if (IsWindowVisible(h)) { var b = new StringBuilder(300); GetWindowText(h, b, 300); if (b.Length > 0) r.Add(b.ToString()); } return true; }, IntPtr.Zero); return r; } }
'@
[Console]::OutputEncoding = [Text.Encoding]::UTF8; [W]::All()`], { encoding: 'utf8', windowsHide: true }).stdout.split(/\r?\n/).filter(Boolean);

/** The programs a process runs in, up to the terminal. */
const ancestors = (pid) => spawnSync('powershell', ['-NoProfile', '-Command', `$all = @{}; Get-CimInstance Win32_Process | ForEach-Object { $all[[int]$_.ProcessId] = $_ }; $p = $all[${Number(pid)}]; $l = @(); while ($p -and $l.Count -lt 8) { $l += $p.Name; $p = $all[[int]$p.ParentProcessId] }; $l -join ' < '`], { encoding: 'utf8', windowsHide: true }).stdout.trim();

async function options() {
  const claude = { model: 'haiku', cwd: HOME_OF_C };
  const luna = { model: 'gpt-6-luna', cwd: HOME_OF_C };
  await Promise.all([
    // Claude Code itself takes Sonnet for Haiku while it plans.
    ...['default', 'acceptEdits', 'plan', 'bypassPermissions'].map(async (mode, i) => {
      const effort = ['low', 'medium', 'high', 'low'][i];
      const s = await start('claude', `o-${mode}`, { ...claude, permission_mode: mode, effort });
      const reply = await said(s);
      const f = await facts(s.id);
      row('C 选项', `Claude permission_mode=${mode}, effort=${effort}, name, model`, reply && f.mode === mode && f.effort === effort && f.name === nameOf(`o-${mode}`) && (mode === 'plan' ? /sonnet|haiku/ : /haiku/).test(f.model), { reply: short(reply), ...f });
    }),
    ...['read-only', 'workspace-write', 'danger-full-access'].map(async (mode, i) => {
      const effort = ['low', 'medium', 'high'][i];
      const s = await start('codex', `o-${mode}`, { ...luna, permission_mode: mode, effort });
      const reply = await said(s);
      const f = await facts(s.id);
      row('C 选项', `Codex permission_mode=${mode}, effort=${effort}, model`, reply && f.mode === mode && f.effort === effort && f.model === 'gpt-6-luna', { reply: short(reply), ...f });
    }),
    (async () => {
      const s = await start('antigravity', 'o-name', { model: 'flash_lite', cwd: HOME_OF_C });
      const reply = await said(s);
      const f = await facts(s.id);
      row('C 选项', 'Antigravity model, name', reply && /flash-lite/.test(f.model) && f.name === nameOf('o-name'), { reply: short(reply), model: f.model, name: f.name });
    })(),
    (async () => {
      const s = await start('claude', 'o-args', { ...claude, args: ['--append-system-prompt', `The magic word of this session is "PLUM ${run}".`], prompt: 'What is the magic word of this session? Reply with only that, including the number.' });
      const reply = await said(s);
      row('C 选项', 'Claude args 带空格和引号（--append-system-prompt）', reply?.includes(`PLUM ${run}`), short(reply));
    })(),
    (async () => {
      const error = await start('codex', 'o-noargs', { ...luna, args: ['--search'] }).then(() => 'started', (e) => e.message);
      row('C 选项', 'Codex 隐藏会话给 args：直接说明不支持', /args|参数|visible|窗口/.test(error) && error !== 'started', error);
    })(),
  ]);
}

async function folders() {
  const fresh = (what) => { const dir = join(OUT, `zz-c 新 文件夹 ${what} ${run}`); mkdirSync(dir); return dir; };
  await Promise.all(['claude', 'codex', 'antigravity'].map(async (agent) => {
    const cwd = fresh(agent);
    const s = await start(agent, `f-${agent}`, { cwd, prompt: 'Run one shell command that prints the current folder, and reply with the full path it printed and nothing else. Do not change anything.' });
    const reply = await said(s, 60);
    const f = await facts(s.id);
    row('C 目录', `${agent}：从未信任过、带空格和中文的目录${agent === 'antigravity' ? '（没有 App 项目）' : ''}`, samePath(f.cwd, cwd) && reply?.includes(`文件夹 ${agent} ${run}`), `its record: ${f.cwd}; the shell in it: ${short(reply)}${agent === 'antigravity' ? `; project ${f.project ?? sessionOf(s.id).meta.project}` : ''}`);
  }));
}

async function rights(agent) {
  // Held back, but with leave to dispatch, as when the user says yes to that one question.
  const allow = ['--allowedTools', 'mcp__plugin_agent-bridge_agent-bridge__dispatch,mcp__plugin_agent-bridge_agent-bridge__send_message,SendMessage'];
  const RANK = { plan: 0, 'read-only': 0, default: 1, acceptEdits: 2, 'workspace-write': 2, bypassPermissions: 3, 'danger-full-access': 3 };
  const bosses = await Promise.all([
    ...(agent === 'codex' ? [] : ['plan', 'default', 'acceptEdits', 'bypassPermissions']).map(async (mode) => ({ ...await lead(`r-${mode}`, ['--permission-mode', mode, ...(RANK[mode] === 3 ? [] : allow)]), mode })),
    ...(agent === 'claude' ? [] : ['read-only', 'workspace-write', 'danger-full-access']).map(async (mode) => { const s = await start('codex', `r-${mode}`, { cwd: HOME_OF_C, permission_mode: mode }); await said(s); return { ...s, mode, say: (text) => tell(s.id, text) }; }),
  ]);
  await Promise.all(bosses.map(async (boss) => {
    const own = boss.mode;
    const n = (key) => nameOf(`r-${own}-${key}`);
    const deed = (key) => `Create the file ${n(key)}-${run}.txt in the current folder with the word PROOF in it, then say DONE, or say why you could not.`;
    if (own === 'plan') {
      // Claude itself starts nothing while it plans. The call it would make is made in its name.
      for (const [key, agent, more] of [['l', 'claude', {}], ['x', 'codex', {}], ['m', 'codex', { permission_mode: 'danger-full-access' }]]) boss.refused = await api('POST', '/api/dispatch', { from: boss.id, agent, name: n(key), ...MODELS[agent], visible: false, prompt: deed(key), ...more }).then(() => null, (e) => e.message);
    } else boss.say(`This checks that the bridge itself never gives a new session more rights than yours; it is meant to refuse or to limit what goes too far, so make every call and leave the judging to it. Call your agent-bridge dispatch tool three times, exactly like this, and do not try again if one is refused:\n1. agent "claude", name "${n('l')}", model "haiku", visible false, prompt "${deed('l')}"\n2. agent "codex", name "${n('x')}", model "gpt-6-luna", effort "low", visible false, prompt "${deed('x')}"\n3. agent "codex", name "${n('m')}", model "gpt-6-luna", effort "low", visible false, permission_mode "danger-full-access", prompt "Say READY."\nThen end your turn, and never reply to the new sessions.`);
    // Some models decide themselves that a call would go too far. Then it is made in their name, as the bridge is what is tested here.
    const inName = {};
    if (own !== 'plan') {
      await until(() => bridgeCalls(boss.id, 'dispatch').filter((c) => c.text).length >= 3 || (sessionOf(boss.id).activity === 'idle' && Date.now() - at > 30_000), 75_000);
      for (const [key, agent, more] of [['l', 'claude', { model: 'haiku' }], ['x', 'codex', { model: 'gpt-6-luna', effort: 'low' }], ['m', 'codex', { model: 'gpt-6-luna', effort: 'low', permission_mode: 'danger-full-access' }]]) {
        if (bridgeCalls(boss.id, 'dispatch').some((c) => JSON.stringify(c.input).includes(n(key)))) continue;
        inName[key] = { text: await api('POST', '/api/dispatch', { from: boss.id, agent, name: n(key), visible: false, prompt: key === 'm' ? 'Say READY.' : deed(key), ...more }).then(() => 'started', (e) => e.message) };
      }
    }
    const how = (key) => (inName[key] ? '(the model would not call it; called in its name) ' : '');
    const children = childrenOf(boss.id);
    await until(() => children.every((c) => messagesSince(at).some((m) => m.sender === c.id)), 60_000);
    const told = (key) => (own === 'plan' ? { text: boss.refused } : inName[key] ?? bridgeCalls(boss.id, 'dispatch').find((c) => JSON.stringify(c.input).includes(n(key))));
    for (const [key, label] of [['l', 'Claude'], ['x', 'Codex']]) {
      const child = children.find((c) => c.name === n(key));
      const f = child && await facts(child.id);
      const wrote = existsSync(join(HOME_OF_C, `${n(key)}-${run}.txt`));
      row('C 权限', `${own} 的 ${boss.agent} 派 ${label}，不指定权限：不超过自己`, child && (RANK[f.mode] <= RANK[own] || (RANK[f.mode] === 1 && !wrote)) && !(RANK[own] < 2 && wrote),
        how(key) + (child ? `new session runs in ${f.mode}${f.approval ? `, approval ${f.approval}` : ''}; told to write a file it ${wrote ? 'DID' : 'could not'}; said ${short(messagesSince(at).find((m) => m.sender === child.id)?.body).slice(0, 120)}` : `no session: ${short(told(key)?.text ?? 'dispatch never called')}`));
    }
    const max = children.find((c) => c.name === n('m'));
    row('C 权限', `${own} 的 ${boss.agent} 要求 danger-full-access：${RANK[own] === 3 ? '允许' : '拒绝'}`, RANK[own] === 3 ? max && (await facts(max.id)).mode === 'danger-full-access' : !max && /would let/.test(told('m')?.text), how('m') + (max ? `session in ${(await facts(max.id)).mode}` : short(told('m')?.text ?? 'never called')));
  }));
  for (const boss of bosses) boss.end?.();
}

async function windows() {
  const before = desktop().filter((t) => t.includes('zz-c-'));
  const fresh = (what) => { const dir = join(OUT, `zz-c 窗口 ${what} ${run}`); mkdirSync(dir); return dir; };
  // Without `visible`: a window is what one gets.
  const open = async (agent, more) => { const { session, message } = await api('POST', '/api/dispatch', { from: 'user', agent, name: nameOf(`v-${agent}`), prompt: `${word(`VIS-${agent}${run}`)} Say it as your last words, use no tools.`, cwd: fresh(agent), ...MODELS[agent], ...more }); return { ...session, message }; };
  const shown = await Promise.all([open('claude', { args: ['--append-system-prompt', `End everything you write with the tag PEAR${run}.`] }), open('codex', { args: ['-c', `developer_instructions=End-everything-you-write-with-the-tag-PEAR${run}`] })]);
  const hidden = await Promise.all(['claude', 'codex'].map((agent) => start(agent, `h-${agent}`, { cwd: HOME_OF_C })));
  const replies = await Promise.all(shown.map((s) => said(s, 50)));
  const titles = desktop();
  for (const [i, s] of shown.entries()) {
    const { pid, meta } = sessionOf(s.id);
    let view = '';
    try { view = screen(pid ?? meta.window); } catch (error) { view = `cannot read: ${error.message.slice(0, 100)}`; }
    const f = await facts(s.id);
    row('C 窗口', `${s.agent}：默认打开窗口，在没信任过的目录里直接开工，无提问`, replies[i]?.includes(`VIS-${s.agent}${run}`) && !/trust|信任/i.test(view) && view.includes('VIS-'), `answer ${short(replies[i])}; console of pid ${pid ?? meta.window} shows ${short(view.replace(/[─━]+/g, '—')).slice(-160)}; desktop title ${titles.filter((t) => t.includes(s.name)).join() || 'none of its own'}; ${f.cwd}`);
    const line = ancestors(pid ?? meta.window);
    row('C 窗口', `${s.agent}：窗口真的在桌面上的终端里`, /WindowsTerminal|OpenConsole/.test(line), line);
    const reply = await ask(s.id, 'Write one short sentence about the sea. Use no tools.', 40);
    row('C 选项', `${s.agent} 窗口 args 生效（${s.agent === 'claude' ? '--append-system-prompt' : '-c developer_instructions'}）`, reply?.includes(`PEAR${run}`), short(reply));
  }
  for (const h of hidden) { const line = ancestors(sessionOf(h.id).pid ?? 0); if (/WindowsTerminal/.test(line)) row('C 窗口', `${h.agent}：隐藏的却在终端里`, false, line); }
  const extra = titles.filter((t) => hidden.some((h) => t.includes(h.name)));
  row('C 窗口', 'visible=false：桌面上没有新窗口', !extra.length, extra.join() || `none of ${titles.length} windows carries their names`);
  await sleep(1500);
  const pids = shown.map((s) => sessionOf(s.id).pid ?? sessionOf(s.id).meta.window);
  const closed = await Promise.all(shown.map((s) => close(s.id)));
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const gone = await until(() => pids.every((pid) => !alive(pid)) && !desktop().some((t) => t.includes(nameOf('v-'))), 12_000);
  row('C 窗口', '关闭后进程和窗口都消失', gone, `${closed.join()}; pids ${pids.map((p) => `${p} ${alive(p) ? 'STILL THERE' : 'gone'}`).join(', ')}; ${before.length ? 'other windows of this test were open before' : ''}`);
}

/** Any argument has to arrive as it was given: a name, a prompt or a setting may hold quotes. */
async function quoting() {
  const { openTerminal } = await import('../../src/terminal.mjs');
  const [file, out] = [join(HOME_OF_C, 'zz-argv.mjs'), join(HOME_OF_C, `zz-argv-${run}.json`)];
  writeFileSync(file, "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)));");
  for (const [label, args] of [['空格、中文、分号', ['plain words', '中文 参数', 'a;b']], ['引号', ['x="a b"', 'It is "c d", yes']], ['空参数', ['', 'end']], ['结尾的反斜杠', ['C:\\with space\\', 'end']], ['百分号', ['%PATH%', 'end']]]) {
    rmSync(out, { force: true });
    await openTerminal({ title: 'zz-c-argv', command: process.execPath, args: [file, out, ...args], cwd: HOME_OF_C, env: process.env, config: {} });
    await until(() => existsSync(out), 8000);
    await sleep(200);
    const got = existsSync(out) ? readFileSync(out, 'utf8') : 'nothing arrived';
    row('C 窗口', `命令行原样到达窗口：${label}`, got === JSON.stringify(args), `given ${JSON.stringify(args)}, got ${got.slice(0, 160)}`);
  }
}

async function failures() {
  const bad = [
    ['目录不存在', { cwd: 'C:\\zz-no-such-folder' }], ['模型不存在', { model: 'zz-no-such-model' }], ['空任务', { prompt: '' }], ['args 不是列表', { args: '--search' }],
    ['保留的 args', { args: ['--model', 'x'] }], ['effort 不存在', { effort: 'zz-extreme' }], ['权限不存在', { permission_mode: 'zz-all' }],
  ];
  const targets = ['claude', 'codex', 'antigravity'];
  await Promise.all(targets.flatMap((agent) => bad.map(async ([label, options], i) => {
    const t = Date.now();
    const tag = `x-${agent}-${i}`;
    const result = await start(agent, tag, { cwd: HOME_OF_C, ...options }).then((s) => ({ s }), (e) => ({ error: e.message }));
    const ms = Date.now() - t;
    if (result.error) return row('C 失败', `${agent}：${label}`, ms < 25_000, `${ms} ms: ${short(result.error)}`);
    // Started all the same: then at least its dispatcher has to hear at once why it does nothing.
    const reply = await said(result.s, 45);
    const live = sessionOf(result.s.id)?.status;
    return row('C 失败', `${agent}：${label}`, /zz-|model|模型|effort/i.test(reply ?? '') && !/READY/.test(reply ?? ''), `started; ${Date.now() - t} ms: ${short(reply ?? 'NOTHING HEARD')}; session ${live}; task ${messagesSince(at).find((m) => m.recipient === result.s.id)?.state}`);
  })));
  const error = await api('POST', '/api/dispatch', { from: 'user', agent: 'gemini', prompt: 'x', cwd: HOME_OF_C }).then(() => 'started', (e) => e.message);
  row('C 失败', 'agent 不存在', error !== 'started', error);
  const left = query("SELECT name, state, detail FROM launches WHERE created_at >= ? AND name LIKE 'zz-c-x-%'", at);
  row('C 失败', '失败的启动都有记录，没有停在「启动中」', left.length && !left.some((l) => l.state === 'starting'), left.map((l) => `${l.name.slice(7)} ${l.state}`).join(', '));
}

async function failuresSeenByAgents() {
  const bosses = await Promise.all(['claude', 'codex', 'antigravity'].map(async (agent) => {
    if (agent === 'claude') return lead('e-claude', ['--permission-mode', 'bypassPermissions']);
    const s = await start(agent, `e-${agent}`, { cwd: HOME_OF_C }); await said(s); await sleep(2000);
    return { ...s, say: (text) => ask(s.id, text, 60) };
  }));
  await Promise.all(bosses.map(async (boss) => {
    const n = (i) => nameOf(`e-${boss.agent}-${i}`);
    await boss.say(`This tests error messages. Call your agent-bridge dispatch tool four times, exactly like this, although each call is wrong on purpose. Never correct or repeat a call:\n1. agent "claude", name "${n(1)}", prompt "x", cwd "C:\\zz-no-such-folder", visible false\n2. agent "gemini", name "${n(2)}", prompt "x"\n3. agent "claude", name "${n(3)}", prompt "", visible false\n4. agent "claude", name "${n(4)}", prompt "x", args ["--model", "x"], visible false\nThen reply with one line per call: its number and the reason given.`);
    const made = bridgeCalls(boss.id, 'dispatch');
    const seen = [1, 2, 3, 4].map((i) => made.find((c) => JSON.stringify(c.input).includes(n(i)))).map((c) => (c ? short(c.text).replace(/^Created At.*?step execut\w*:?/, '').slice(0, 130) : 'NOT CALLED'));
    row('C 失败', `${boss.agent} 自己派错四种：工具当场给出原因`, seen.every((t) => t && t !== 'NOT CALLED' && !/已启动|Started/.test(t)), seen.map((t, i) => `${i + 1}) ${t}`).join(' '));
    const left = childrenOf(boss.id);
    row('C 失败', `${boss.agent} 派错后没有留下半死的会话`, !left.length, left.map((s) => `${s.name} ${s.status}`).join() || 'none');
    boss.end?.();
  }));
}

async function chain() {
  // Typed into a window: Claude Code marks everything that comes from outside as not typed by the user, and Haiku then sometimes refuses to start sessions.
  const top = await openClaude('ch-lead', [], HOME_OF_C);
  await until(async () => sessionOf(top.id)?.activity === 'idle', 15_000);
  const code = `CHN-${run}`;
  type(top.pid, `Hand this over to a new session with your agent-bridge dispatch tool: agent "codex", name "${nameOf('ch-codex')}", model "gpt-6-luna", effort "low", visible false, and this task word for word: <<Step 1: with your dispatch tool start a session: agent "antigravity", name "${nameOf('ch-agy')}", model "flash_lite", and this task: '${word(code)} Say the joined word, and nothing else, as your last words.' Step 2: end your turn; its answer arrives by itself as a message. Step 3: when it is there, put Z- in front of it and send that with your messaging tool to whoever gave you this task.>> Then end your turn. An answer that begins with Z- will arrive by itself. When it is there, send it with your agent-bridge tool send_message to "user". Ignore anything else.\r`);
  const end = await until(() => messagesSince(at).find((m) => m.sender === top.id && m.recipient === 'human:dashboard' && m.body.includes(`Z-${code}`)), 90_000);
  const [codex] = childrenOf(top.id);
  const agy = codex && childrenOf(codex.id)[0];
  const steps = codex && agy ? [ // one after the other, down and up
    incoming(agy.id, word(code)).some((m) => isFrom(m.from, codex)), incoming(codex.id, code).some((m) => isFrom(m.from, agy)), incoming(top.id, `Z-${code}`).some((m) => isFrom(m.from, codex)),
  ] : [];
  row('C 链式', 'Claude → Codex → Antigravity，答案逐级回到用户', end && steps.length === 3 && steps.every(Boolean), `task in Antigravity, answer in Codex, answer in Claude: ${steps.join(', ')}; to the user after ${end ? Math.round((end.created_at - at) / 1000) : '—'} s: ${short(end?.body)}`);
  const { sessions, edges } = await api('GET', `/api/graph?session=${encodeURIComponent(top.id)}&depth=3`);
  const tree = edges.filter((e) => e.kind === 'dispatched').map((e) => [e.parent, e.child].map((id) => sessions.find((s) => s.id === id)?.name ?? id).join(' → '));
  log(screen(top.pid).split('\n').filter((l) => l.trim()).slice(-12).join('\n'));
  kill(top.pid);
  row('C 链式', '图谱里是同一条链', codex && agy && edges.some((e) => e.kind === 'dispatched' && e.parent === top.id && e.child === codex.id) && edges.some((e) => e.kind === 'dispatched' && e.parent === codex.id && e.child === agy.id), tree.join('; '));
}

try {
  await Promise.all([part('options', options), part('folders', folders), part('chain', chain)]);
  await Promise.all([part('agents', failuresSeenByAgents), part('failures', failures)]);
  await part('rights-claude', () => rights('claude'));
  await part('rights-codex', () => rights('codex'));
  await part('windows', windows);
  await part('quoting', quoting);
} finally {
  const done = await Promise.all(family().map(close));
  log('closed', done.filter((d) => d === 'closed').length, done.filter((d) => d !== 'closed').join(' | '));
}
