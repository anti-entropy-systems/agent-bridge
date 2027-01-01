// F: every way to open and to end a session, and how long it takes until the bridge knows.
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { claudeProgram } from '../../src/adapters/claude-registry.mjs';
import { findCodex } from '../../src/adapters/codex-server.mjs';
import { cleanEnv } from '../../src/client.mjs';
import { adopt, api, ask, close, CODEX_DIR, kill, log, nameOf, openClaude, openCodex, openWindow, recordOf, row, screen, sessionOf, sleep, startAll, tell, type, until, WORK } from './lib.mjs';

const live = async (id) => (await api('GET', '/api/sessions?limit=500')).sessions.find((s) => s.id === id);
const G = 'F 生命周期';
/** Do something to a session and measure how long it stays listed. */
async function ends(what, w, act) {
  if (!w?.id) return row(G, what, false, 'was never registered');
  await act();
  const t = Date.now();
  const gone = await until(async () => !(await live(w.id)), 30_000);
  return row(G, what, gone, gone ? `gone after ${((Date.now() - t) / 1000).toFixed(1)} s, reason "${sessionOf(w.id).end_reason}"` : `still listed; screen: ${(() => { try { return screen(w.pid).slice(-300); } catch (e) { return e.message; } })()}`);
}
const back = async (agent, id, pid) => { const s = await until(() => live(id), 40_000); return s && { id, pid, session: s }; };

const jobs = {
  async claude() {
    const w = await openClaude('exit');
    row(G, 'Claude 窗口：打开即注册', w.id && w.session.cwd, `${w.session?.name} ${w.session?.cwd}`);
    if (!w.id) return;
    await ask(w.id, 'Answer with exactly: ONE'); // without a word said there is nothing to resume
    await ends('Claude 窗口：输入 /exit', w, () => type(w.pid, '/exit\r'));
    const again = await back('claude', w.id, openWindow(claudeProgram(), ['--resume', w.id.slice(7), '--model', 'haiku', '--dangerously-skip-permissions'], WORK));
    row(G, 'Claude 窗口：--resume 后还是同一个会话', again, again ? (await ask(w.id, 'Answer with exactly: TWO')) : 'not listed again');
    if (again) await ends('Claude 窗口：点关闭按钮（强杀）', { ...w, pid: again.pid }, () => kill(again.pid));
  },
  async oneShot() {
    const name = nameOf('oneshot');
    const child = spawn(claudeProgram(), ['-p', 'Use the Bash tool to run: sleep 8. Then say OK.', '--name', name, '--model', 'haiku', '--dangerously-skip-permissions'], { cwd: WORK, env: cleanEnv(), stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    const s = await until(async () => (await api('GET', `/api/sessions?query=${name}`)).sessions[0], 20_000);
    if (s) adopt('claude', s.id);
    row(G, 'claude -p 一次性任务：运行中可见', s, s?.activity ?? 'not listed');
    await new Promise((done) => { child.on('exit', done); });
    row(G, 'claude -p 一次性任务：结束即注销', s && await until(async () => !(await live(s.id)), 15_000), s && sessionOf(s.id).end_reason);
  },
  async codex() {
    const w = await openCodex('exit');
    row(G, 'Codex 窗口（launcher）：打开即注册', w.id, w.session?.cwd);
    if (!w.id) return;
    await until(async () => (await live(w.id))?.activity === 'idle', 20_000);
    await ends('Codex 窗口（launcher）：输入 /quit', w, () => type(w.pid, '/quit\r'));
    const again = await back('codex', w.id, openWindow(join(homedir(), '.local/bin/codex.cmd'), ['resume', w.id.slice(6)], CODEX_DIR));
    row(G, 'Codex 窗口（launcher）：resume 后还是同一个会话', again, again ? (await ask(w.id, 'Answer with exactly: TWO')) : 'not listed again');
    if (again) await ends('Codex 窗口（launcher）：点关闭按钮（强杀）', { ...w, pid: again.pid }, () => kill(again.pid));
  },
  async plain() {
    const w = await openCodex('plain', { plain: true });
    row(G, 'Codex 普通窗口：打开即注册', w.id, w.session?.cwd);
    if (!w.id) return;
    await until(async () => (await live(w.id))?.activity === 'idle', 20_000);
    await ends('Codex 普通窗口：输入 /quit', w, () => type(w.pid, '/quit\r'));
    const again = await back('codex', w.id, openWindow(findCodex().program, ['resume', w.id.slice(6)], CODEX_DIR));
    row(G, 'Codex 普通窗口：resume 后还是同一个会话', again, again ? (await ask(w.id, 'Answer with exactly: TWO')) : 'not listed again');
    if (again) await ends('Codex 普通窗口：点关闭按钮（强杀）', { ...w, pid: again.pid }, () => kill(again.pid));
  },
  async exec() {
    const name = `${nameOf('exec')}:`;
    const before = Date.now();
    const child = spawn(findCodex().program, ['exec', '-m', 'gpt-6-luna', '-c', 'model_reasoning_effort=low', '--skip-git-repo-check', `${name} run the shell command "Start-Sleep 8" and then say OK`], { cwd: CODEX_DIR, env: cleanEnv(), stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    const s = await until(async () => (await api('GET', '/api/sessions?agent=codex&limit=500')).sessions.find((x) => x.created_at > before && JSON.stringify(recordOf(x.id).slice(0, 30)).includes(name)), 25_000); // it is over in seconds, and reading the records of all others takes as long
    if (s) adopt('codex', s.id);
    row(G, 'codex exec 一次性任务：运行中可见', s, s?.activity ?? 'not listed');
    if (child.exitCode === null) await new Promise((done) => { child.on('exit', done); });
    if (s) row(G, 'codex exec 一次性任务：结束即注销', await until(async () => !(await live(s.id)), 20_000), sessionOf(s.id).end_reason);
  },
  async headless() {
    const [c, x, a] = await startAll([['claude', 'hc'], ['codex', 'hx'], ['antigravity', 'ha']]);
    for (const [label, s] of [['Claude 无窗口', c], ['Codex 无窗口', x], ['Antigravity', a]]) {
      const t = Date.now();
      const said = await close(s.id);
      const gone = await until(async () => !(await live(s.id)), 20_000);
      row(G, `${label}：派出后关闭`, gone, `${said}, gone after ${((Date.now() - t) / 1000).toFixed(1)} s`);
      const m = await tell(s.id, 'Answer with exactly: LATE');
      row(G, `${label}：给已关闭的会话发消息，立即失败`, m.state === 'failed', m.detail);
    }
  },
};
await Promise.all(Object.entries(jobs).map(async ([name, job]) => { try { await job(); } catch (error) { row(G, `${name} 脚本`, false, error.stack); } }));
await sleep(500);
log('done');
