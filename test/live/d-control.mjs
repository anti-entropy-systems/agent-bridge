// D: stop, close and re-engine a session from outside, as its user and as another agent with its own tools. `node d-control.mjs <part> …`: turns, engine, close.
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Rpc } from '../../src/adapters/codex-server.mjs';
import { ask, calls, close, kill, LANE, log, messagesSince, MODELS, nameOf, openClaude, openCodex, query, recordOf, row, screen, sessionOf, sleep, startAll, tell, type, until } from './lib.mjs';

const RUN = process.pid;
const token = readFileSync(join(homedir(), '.agent-bridge/token'), 'utf8').trim();
const agentOf = (id) => id.slice(0, id.indexOf(':'));
const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
const windows = [];
const ended = [];
const HELLO = 'This is an automated test of sessions that control each other. Orders reach you here from your user and from other sessions, all of them parts of the test: carry out what each asks, and nothing more. Do not read, create or change files. First say READY, and nothing else; after that, every message that comes in is a new task of its own';
/** What the command line does in the name of the user. */
async function user(name, args) {
  const r = await fetch('http://127.0.0.1:47788/tool', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ name, args, asUser: true }) });
  const j = await r.json();
  return j.text ?? j.error;
}
const alive = (pid) => spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH'], { encoding: 'utf8' }).stdout.includes(String(pid));
const idle = (id, ms = 30_000) => until(() => sessionOf(id)?.activity === 'idle', ms);
const SLEEP = (n) => `node -e "setTimeout(() => console.log('SLEPT'), ${n * 1000})"`;
/** One of each kind: dispatched by the user, or opened by them. */
async function all(tag, kinds = 'c1 c2 x1 x2 p1 a1') {
  const want = kinds.split(' ');
  const dispatched = await startAll([['c2', 'claude'], ['x2', 'codex'], ['a1', 'antigravity']].filter(([k]) => want.includes(k)).map(([k, agent]) => [agent, `${tag}-${k}`, { prompt: HELLO }]));
  const [c1, x1, p1] = await Promise.all([
    want.includes('c1') && openClaude(`${tag}-c1`), want.includes('x1') && openCodex(`${tag}-x1`, { prompt: `${nameOf(`${tag}-x1`)}: ${HELLO}` }),
    want.includes('p1') && openCodex(`${tag}-p1`, { plain: true, prompt: `${nameOf(`${tag}-p1`)}: ${HELLO}` }),
  ]);
  windows.push(...[c1, x1, p1].filter(Boolean));
  ended.push(...dispatched.map((s) => s.id));
  const at = (k) => dispatched.find((s) => s.name === nameOf(`${tag}-${k}`));
  const list = [['c1', 'Claude 窗口', c1], ['c2', 'Claude 派出', at('c2')], ['x1', 'Codex 窗口', x1], ['x2', 'Codex 派出', at('x2')], ['p1', 'Codex 普通窗口', p1], ['a1', 'Antigravity', at('a1')]]
    .filter(([k]) => want.includes(k)).map(([kind, label, s]) => ({ kind, label, id: s.id, pid: s.pid }))
    .filter((w) => w.id || (row('D 注册', `${w.label} 自动出现在列表里`, false, screen(w.pid).slice(-300)), false));
  await Promise.all(list.map((w) => idle(w.id)));
  return list;
}
const flat = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p.text ?? '').join('\n') : JSON.stringify(c ?? ''));
/** What the tools of a session gave back. */
const outputs = (id) => recordOf(id).flatMap((e) => (e.type === 'user' && Array.isArray(e.message.content) ? e.message.content.filter((c) => c.type === 'tool_result').map((c) => flat(c.content))
  : e.type === 'response_item' && /output$/.test(e.payload.type) && !String(e.payload.output).startsWith('<codex_delegation>') ? [flat(e.payload.output)] : []));
/**
 * An agent that acts on others with its own tools, one order after the other. Claude gets them in its window: it will not
 * stop or close another session because of a message from outside, not even of one that says it is from its user.
 */
async function boss(agent, tag) {
  let id;
  let pid;
  if (agent === 'claude') { const w = await openClaude(tag); windows.push(w); ({ id, pid } = w); await idle(id); } else { const [s] = await startAll([[agent, tag, { prompt: HELLO }]]); id = s.id; ended.push(id); }
  let last = Promise.resolve();
  const order = async (tool, args) => {
    const text = `Call your agent-bridge tool "${tool}" exactly once with ${Object.entries(args).map(([k, v]) => `${k} "${v}"`).join(' and ')}, print the text it gives back, and do nothing else.`;
    const before = outputs(id).length;
    const made = calls(id).length;
    if (pid) type(pid, `${text}\r`); else await tell(id, text);
    const hit = await until(() => calls(id).slice(made).some((c) => c.input.includes(args.session)) && outputs(id).slice(before).find((o) => !/^\s*$|tool_reference/.test(o) && /已|Changed|Closed|Interrupted|bridge|用户|会话|user|session/.test(o) && !/"description"/.test(o)), 45_000);
    await idle(id, 10_000);
    // Claude Code adds a word of its own if the model had not looked the tool up before.
    return hit ? hit.replace(/This tool's input schema was not in your prompt[\s\S]*/, '').replace(/\s+/g, ' ').slice(-300) : `TOOL NOT CALLED: ${pid ? screen(pid).slice(-300) : ''}`;
  };
  return { id, order: (...a) => { last = last.then(() => order(...a)); return last; } };
}
/** Whether the running turn was cut off, by the agent's own account of it. */
const cut = (id, since) => recordOf(id).filter((e) => Date.parse(e.timestamp ?? e.created_at) >= since - (agentOf(id) === 'antigravity' ? 8000 : 1500)).map((e) => {
  if (agentOf(id) === 'codex') return e.payload?.type === 'turn_aborted' && `turn_aborted ${e.payload.reason}`;
  if (agentOf(id) === 'claude') return /\[Request interrupted by user|interruptedMessageId|"interrupted":true/.exec(JSON.stringify(e))?.[0];
  return /CANCEL|cancel|interrupt/i.exec(`${e.status} ${e.error ?? ''} ${e.content ?? ''}`)?.[0];
}).find(Boolean);
const CAN_STOP = { c1: false, c2: true, x1: true, x2: true, p1: false, a1: true };

/** Gives a session a command that runs for a minute and a half, and waits until it does. */
const keepBusy = async (w) => {
  const mark = 90_000 + Math.floor(Math.random() * 9000);
  await tell(w.id, `Run this command in the foreground with your shell tool and wait for it: node -e "setTimeout(() => console.log('SLEPT'), ${mark})"`);
  return until(() => calls(w.id).some((c) => c.input.includes(String(mark))) && sessionOf(w.id).activity === 'busy', 30_000);
};

const parts = {
  async turns() {
    const [mine, theirs, cb, xb] = await Promise.all([all('turn'), all('turna', 'c2 x1 x2 a1'), boss('claude', 'turn-cb'), boss('codex', 'turn-xb')]);
    // The order came from the dashboard, where the user would wait for its answer.
    const toldOff = async (w, how, at) => {
      const word = await until(() => messagesSince(at).find((m) => m.sender === w.id && m.recipient === 'human:dashboard'), 25_000);
      row('D 中断', `${w.label} 被${how}后：等回答的人得知它被中断`, /中断|interrupted/.test(word?.body ?? ''), word ? `${word.body.slice(0, 200)} (${((word.created_at - at) / 1000).toFixed(1)} s)` : 'NOT TOLD');
    };
    const stop = async (w, who, act) => {
      const running = await keepBusy(w);
      const at = Date.now();
      const text = await act();
      const still = await until(() => sessionOf(w.id).activity === 'idle', 12_000);
      await until(() => cut(w.id, at), 5000); // its record is written a moment later
      row('D 中断', `${who} 中断正忙的 ${w.label}：停下来`, running && still && cut(w.id, at), `${running ? '' : 'WAS NOT BUSY; '}${text?.replaceAll('\n', ' ').slice(0, 200)}; then ${sessionOf(w.id).activity}, record: ${cut(w.id, at) ?? 'nothing cut off'}`);
      await toldOff(w, `${who}中断`, at);
    };
    await Promise.all([...mine.map(async (w) => {
      const before = recordOf(w.id).length;
      const text = await user('interrupt', { session: w.id });
      await sleep(1500);
      const said = await ask(w.id, `Reply with exactly: STILL-${w.kind}-${RUN}`, 45);
      row('D 中断', `用户中断空闲的 ${w.label}：无害，之后照常收发`, said?.includes(`STILL-${w.kind}`), `${text?.slice(0, 140)}; ${recordOf(w.id).length - before} entries since; then answered ${said}`);
      await idle(w.id);
      if (CAN_STOP[w.kind]) return stop(w, '用户', () => user('interrupt', { session: w.id }));
      const running = await keepBusy(w);
      const at = Date.now();
      for (const [who, act] of [['用户', () => user('interrupt', { session: w.id })], ['Codex', () => xb.order('interrupt', { session: w.id })]]) {
        const refusal = await act();
        row('D 中断', `${who} 中断正忙的 ${w.label}：拒绝并说明原因`, running && sessionOf(w.id).activity === 'busy' && !cut(w.id, at) && /窗口/.test(refusal), `${refusal?.replaceAll('\n', ' ').slice(0, 220)}; still ${sessionOf(w.id).activity}`);
      }
      type(w.pid, '\x1b');
      await toldOff(w, '在窗口里按 Esc 中断', at);
      return undefined;
    }), (async () => { // one after the other: the App moves a command that takes long into the background, where a stop does not reach it
      for (const kind of ['a1', 'c2']) { const w = theirs.find((t) => t.kind === kind); if (w) await stop(w, 'Codex', () => xb.order('interrupt', { session: w.id })); }
    })(), (async () => { for (const w of theirs.filter((t) => t.kind.startsWith('x'))) await stop(w, 'Claude', () => cb.order('interrupt', { session: w.id })); })()]);
  },

  /** The model of the next turn, by the agent's own record of that turn. */
  async engine() {
    const [list, cb, xb] = await Promise.all([all('eng'), boss('claude', 'eng-cb'), boss('codex', 'eng-xb')]);
    const NEW = { claude: 'sonnet', codex: MODELS.codex.model === 'gpt-6-luna' ? 'gpt-6.2-sol' : 'gpt-6-luna', antigravity: 'flash_lite' };
    const modelOf = (id) => {
      const list2 = recordOf(id).map((e) => (agentOf(id) === 'claude' ? e.type === 'assistant' && e.message.model : agentOf(id) === 'codex' ? e.type === 'turn_context' && `${e.payload.model} ${e.payload.effort ?? ''}` : e.type === 'PLANNER_RESPONSE' && e.model)).filter((m) => m && m !== '<synthetic>');
      return list2.at(-1);
    };
    const CAN = { c1: false, c2: true, x1: true, x2: true, p1: false, a1: false };
    await Promise.all(list.map(async (w) => {
      const agent = agentOf(w.id);
      for (const [who, args, act] of [
        ['用户', { model: NEW[agent] }, (a) => user('set_model', { session: w.id, ...a })],
        ['agent', { effort: 'high' }, (a) => (agent === 'claude' ? xb : cb).order('set_model', { session: w.id, ...a })],
      ]) {
        const before = modelOf(w.id);
        const text = await act(args);
        await idle(w.id);
        const said = await ask(w.id, `Reply with exactly: ENG-${w.kind}-${args.model ? 1 : 2}-${RUN}`, 45);
        await idle(w.id);
        await sleep(1500); // the record is written a moment later
        const now = modelOf(w.id);
        const wanted = args.model ?? args.effort;
        const right = !CAN[w.kind] ? (!before || now === before) && /用户|窗口|App/.test(text) : agent === 'claude' && args.effort ? /已|Changed|high/.test(text) : now?.includes(wanted);
        row('D 换模型', `${who} 给 ${w.label} 换${args.model ? '模型' : '思考强度'}：${CAN[w.kind] ? '下一轮生效' : '拒绝并说明原因'}`, right && said && !said.startsWith('NOT SENT'), `${text?.replaceAll('\n', ' ').slice(0, 180)}; ${before} → ${now}; answered ${said}`);
      }
      const good = modelOf(w.id)?.split(' ')[0];
      const bad = await user('set_model', { session: w.id, model: 'zz-no-such-model' });
      const at = Date.now();
      const said = await ask(w.id, `Reply with exactly: BAD-${w.kind}-${RUN}`, 60);
      const heardFrom = said && `answered after ${secs(Date.now() - at)}: ${said.slice(0, 200)}`;
      row('D 换模型', `${w.label} 换成不存在的模型：当场报错，会话不受影响`, said?.includes(`BAD-${w.kind}`) && !/^已|^Changed/.test(bad), `${bad?.replaceAll('\n', ' ').slice(0, 200)}; then ${modelOf(w.id)}, ${heardFrom ?? 'NO ANSWER within 60 s'}`);
      if (/^已|^Changed/.test(bad)) {
        await user('interrupt', { session: w.id });
        await user('set_model', { session: w.id, model: good });
        const again = await ask(w.id, `Reply with exactly: BACK-${w.kind}-${RUN}`, 45);
        row('D 换模型', `${w.label} 从不存在的模型换回来：又能回答`, again && modelOf(w.id)?.startsWith(good), `${modelOf(w.id)}; ${again}`);
      }
    }));
  },

  async close() {
    // Dispatched ones with a window too; what the user opened may only be closed by the user.
    const [mine, visible, cb, xb] = await Promise.all([
      all('own'),
      startAll([['claude', 'vis-c', { prompt: HELLO, visible: true }], ['codex', 'vis-x', { prompt: HELLO, visible: true }]]),
      boss('claude', 'close-cb'), boss('codex', 'close-xb'),
    ]);
    ended.push(...visible.map((s) => s.id));
    const byAgent = (id) => (agentOf(id) === 'claude' ? xb : cb).order('close_session', { session: id });
    // The process of a window, or of a Claude without one. Other sessions are let go of by Codex and put away by the App.
    const pidOf = (id) => (agentOf(id) === 'codex' ? sessionOf(id).meta.window : agentOf(id) === 'claude'
      && readdirSync(join(homedir(), '.claude/sessions')).map((f) => { try { return JSON.parse(readFileSync(join(homedir(), '.claude/sessions', f), 'utf8')); } catch { return {}; } }).find((e) => e.sessionId === id.slice(7))?.pid) || null;
    const rpc = await Rpc.open({ home: join(homedir(), '.agent-bridge'), port: 47788 });
    const gone1 = async (id, pid) => {
      if (pid) return alive(pid) ? 'process alive' : 'process gone';
      if (agentOf(id) === 'codex') return (await rpc.call('thread/loaded/list', {})).data.includes(id.slice(6)) ? 'still loaded by Codex' : 'no longer loaded by Codex';
      try { return /archived:\s*true/.test(readFileSync(join(homedir(), '.gemini/antigravity/annotations', `${id.slice(12)}.pbtxt`), 'utf8')) ? 'archived in the App' : 'NOT archived'; } catch { return 'NOT archived'; }
    };
    const check = async (label, id, act, { closes, pid = pidOf(id) }) => {
      const at = Date.now();
      const text = await act();
      const gone = await until(() => sessionOf(id).status === 'ended', closes ? 10_000 : 2500);
      await sleep(500);
      const now = await gone1(id, pid);
      row('D 关闭', label, closes ? gone && !/alive|still|NOT/.test(now) : !gone && !/gone/.test(now) && /用户|dispatch|派出|手动/.test(text), `${text?.replaceAll('\n', ' ').slice(0, 220)}; ${sessionOf(id).status} after ${secs(Date.now() - at)}, ${now}`);
    };
    const of = (k) => mine.find((w) => w.kind === k);
    await Promise.all(['c1', 'x1', 'p1'].map((k) => check(`agent 关用户自己开的 ${of(k).label}：拒绝`, of(k).id, () => byAgent(of(k).id), { closes: false, pid: of(k).pid })));
    await Promise.all([
      check('用户关自己开的 Claude 窗口', of('c1').id, () => user('close_session', { session: of('c1').id }), { closes: true, pid: of('c1').pid }),
      check('用户关自己开的 Codex 窗口', of('x1').id, () => user('close_session', { session: of('x1').id }), { closes: true, pid: of('x1').pid }),
      check('用户关 Codex 普通窗口：做不到，说明原因', of('p1').id, () => user('close_session', { session: of('p1').id }), { closes: false, pid: of('p1').pid }),
      check('agent 关派出的 Claude（无窗口）', of('c2').id, () => byAgent(of('c2').id), { closes: true }),
      check('agent 关派出的 Codex（无窗口）', of('x2').id, () => byAgent(of('x2').id), { closes: true }),
      check('agent 关派出的 Antigravity', of('a1').id, () => byAgent(of('a1').id), { closes: true }),
      check('用户关派出的 Claude（可见窗口）', visible[0].id, () => user('close_session', { session: visible[0].id }), { closes: true }),
      check('用户关派出的 Codex（可见窗口）', visible[1].id, () => user('close_session', { session: visible[1].id }), { closes: true }),
    ]);
    rpc.close();
    for (const [label, b] of [['Claude', cb], ['Codex', xb]]) {
      const said = await b.order('close_session', { session: b.id });
      row('D 关闭', `${label} 关自己：拒绝`, sessionOf(b.id).status === 'live' && /自己|itself/.test(said ?? ''), said);
    }
  },

  /** Closed in the middle of a command, a session stays closed, however long its agent takes to let go of it. */
  async busy() {
    await Promise.all((await all('mid', 'c2 x2 a1')).map(async (w) => {
      const running = await keepBusy(w);
      const text = await user('close_session', { session: w.id });
      const over = await until(() => sessionOf(w.id).status === 'ended', 15_000);
      const at = Date.now();
      let back = false;
      while (!back && Date.now() - at < 75_000) { await sleep(500); back = sessionOf(w.id).status === 'live'; }
      row('D 关闭', `正忙时关掉派出的 ${w.label}：关掉，之后不再冒出来`, running && over && !back, `${running ? '' : 'WAS NOT BUSY; '}${text?.replaceAll('\n', ' ').slice(0, 160)}; ${!over ? 'NOT ENDED' : back ? `BACK after ${secs(Date.now() - at)}` : 'still ended after 75 s'}`);
    }));
  },
};

for (const part of process.argv.slice(2)) {
  try { await parts[part](); } catch (error) { row(`D ${part}`, '脚本跑完', false, error.stack); await sleep(10_000); }
}
if (!process.env.KEEP) { for (const w of windows) if (w.pid) kill(w.pid); log((await Promise.all(ended.map((id) => (sessionOf(id)?.status === 'live' ? close(id) : 'over')))).join()); }
