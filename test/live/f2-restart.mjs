// F, second part: the bridge itself is restarted, stopped and killed while sessions are open. Not at the same time as other tests.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cleanEnv } from '../../src/client.mjs';
import { api, ask, calls, close, heard, kill, log, messagesSince, nameOf, openClaude, openCodex, recordOf, row, sleep, startAll, tell, until } from './lib.mjs';

const G = 'F bridge 重启';
const cli = (...args) => spawnSync(process.execPath, [join(process.env.APPDATA ?? '', 'npm/node_modules/agent-bridge/bin/agent-bridge.mjs'), ...args], { encoding: 'utf8', env: cleanEnv(), windowsHide: true }).stdout.trim();
/** The last one that said it was listening, as long as it runs. */
const pid = () => {
  const last = readFileSync(join(homedir(), '.agent-bridge/daemon.log'), 'utf8').matchAll(/listening on \S+ pid (\d+)/g).toArray().at(-1)?.[1];
  try { process.kill(Number(last), 0); return Number(last); } catch { return undefined; }
};
const times = (id, word) => recordOf(id).filter((e) => { const s = JSON.stringify(e); return s.includes(word) && /cross-session-message|codex_delegation|SYSTEM_MESSAGE/.test(s) && !/queue-operation|api-request|assistant|item_completed|chunks/.test(`${e.type} ${e.payload?.type} ${e.file}`) && !(e.file && !e.file.includes('transcript_full')); }).length;

const [c1, x1, p1] = await Promise.all([openClaude('rc'), openCodex('rx'), openCodex('rp', { plain: true })]);
const [a1, x2] = await startAll([['antigravity', 'ra'], ['codex', 'rx2']]);
const all = [['Claude 窗口', c1.id], ['Codex 窗口', x1.id], ['Codex 普通窗口', p1.id], ['Antigravity', a1.id], ['Codex 派出', x2.id]];
await until(async () => { const { sessions } = await api('GET', '/api/sessions?limit=500'); return all.every(([, id]) => sessions.find((s) => s.id === id)?.activity === 'idle'); }, 20_000);
const round = async (when, tag) => Promise.all(all.map(async ([label, id], i) => {
  const word = `${tag}-${i}-${process.pid}`;
  const said = await ask(id, `Reply with exactly: ${word}`, 40);
  row(G, `${when}：用户 ↔ ${label}`, said?.includes(word) && times(id, word) >= 1, `${said}; ${times(id, word)}× in its record`);
}));

// 1. A message is waiting for busy sessions while the bridge is restarted.
const nap = process.platform === 'win32' ? 'Start-Sleep 15' : 'sleep 15';
const t0 = Date.now();
await Promise.all(all.map(([, id]) => tell(id, `Run exactly this shell command in the foreground and wait for it, then reply with NAPPED: ${nap}`)));
await sleep(6000);
const waiting = await Promise.all(all.map(async ([label, id], i) => ({ label, id, word: `WAIT-${i}-${process.pid}`, m: await tell(id, `Reply with exactly: WAIT-${i}-${process.pid}`) })));
const old = await pid();
log(cli('restart').split('\n')[0]);
row(G, '重启后是新进程', (await pid()) !== old, `${old} → ${await pid()}`);
await Promise.all(waiting.map(async (w) => {
  await until(() => times(w.id, w.word), 45_000);
  await sleep(4000);
  const state = messagesSince(t0).find((m) => m.id === w.m.id);
  const answers = await until(() => { const a = messagesSince(t0).filter((m) => m.sender === w.id && m.body.includes(w.word)); return a.length && a; }, 25_000);
  row(G, `重启时正忙：发给 ${w.label} 的消息只到一次并得到回答`, times(w.id, w.word) === 1 && answers?.length === 1 && state.state === 'confirmed', `${times(w.id, w.word)}× in its record; ${state.state} ${state.detail ?? ''}; answers ${JSON.stringify(answers?.map((a) => a.body.slice(0, 60)))}`);
}));
await round('重启之后', 'AFTER');

// 2. The bridge is killed. The next tool call of an open session brings it back.
await Promise.all([[c1.id, 'mcp list'], [x1.id, 'x'], [p1.id, 'p'], [a1.id, 'a']].map(async ([id]) => { await until(async () => (await api('GET', '/api/sessions?limit=500')).sessions.find((s) => s.id === id)?.activity === 'idle', 20_000); }));
const order = `In 15 seconds from now, not earlier: wait with the shell command "${nap}", then send the session "${nameOf('rx2')}" this text with your messaging tool for sessions of other agents: NOTE`;
await Promise.all([[c1.id, 'KC'], [p1.id, 'KP'], [a1.id, 'KA']].map(([id, w]) => tell(id, `${order} ${w}-${process.pid}`)));
await sleep(8000);
const dead = await pid();
process.kill(dead, 'SIGKILL');
await sleep(300);
row(G, '强杀后服务确实没了', !(await pid()), String(dead));
await Promise.all([['Claude 窗口', c1.id, 'KC'], ['Codex 普通窗口', p1.id, 'KP'], ['Antigravity', a1.id, 'KA']].map(async ([label, id, w]) => {
  const hit = await until(() => heard(x2.id, `NOTE ${w}-${process.pid}`), 50_000);
  row(G, `bridge 被强杀后：${label} 照常发消息，服务自动拉起`, hit, hit ? `pid ${await pid()}` : JSON.stringify(calls(id).slice(-2)).slice(0, 400));
}));
await round('强杀之后', 'KILL');

// 3. Stopped by the user, while all are at work. They finish before it is there again.
const t1 = Date.now();
const done = all.map(([label, id], i) => ({ label, id, word: `DOWN-${i}-${process.pid}` }));
await Promise.all(done.map((w) => tell(w.id, `Run exactly this shell command in the foreground and wait for it, then reply with exactly ${w.word}: ${nap.replace('15', '9')}`)));
await until(() => done.every((w) => calls(w.id).some((c) => c.input.includes(nap.replace('15', '9')))), 15_000);
log(cli('stop'));
row(G, 'agent-bridge stop 后服务停止', !(await pid()), '');
await until(() => done.every((w) => recordOf(w.id).some((e) => { const text = JSON.stringify(e); return text.includes(w.word) && !text.includes(nap.replace('15', '9')); })), 15_000);
await sleep(1500);
log(cli('start').split('\n')[0]);
await Promise.all(done.map(async (w) => {
  const find = () => messagesSince(t1).filter((m) => m.sender === w.id && m.body.includes(w.word));
  await until(() => find().length, 19_000);
  await sleep(4000);
  row(G, `服务停着时 ${w.label} 做完了事：启动后回答到达，只到一次`, find().length === 1, `${find().length} answers`);
}));
await round('停止再启动之后', 'STOP');
for (const w of [c1, x1, p1]) kill(w.pid);
await Promise.all([a1, x2].map((s) => close(s.id)));
