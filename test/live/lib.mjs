// For the tests with the real agents, real models and the installed bridge. They cost a little and use your accounts.
// Every result is judged by what the agents themselves have on record, not by what the bridge says about it.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanEnv } from '../../src/client.mjs';
import { claudeProgram } from '../../src/adapters/claude-registry.mjs';
import { findCodex } from '../../src/adapters/codex-server.mjs';

export { sleep };
export const LANE = process.env.LANE ?? 'x';
export const OUT = process.env.OUT ?? join(homedir(), '.agent-bridge-live');
export const WORK = join(OUT, 'zz-user-work');
export const CODEX_DIR = process.env.CODEX_DIR ?? process.cwd();
mkdirSync(WORK, { recursive: true });
const bridge = join(homedir(), '.agent-bridge');
const token = readFileSync(join(bridge, 'token'), 'utf8').trim();
const t0 = Date.now();
export const log = (...a) => console.log(`[${LANE} ${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
export const nameOf = (tag) => `zz-${LANE}-${tag}`;

export async function api(method, path, body) {
  const r = await fetch(`http://127.0.0.1:47788${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(90_000) });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error);
  return j;
}
/** The first truthy result of `probe`, or null once `ms` are over. */
/** When much is asked of a model at once, it may take most of a minute before it begins. Whoever waits for one waits three times as long. */
export async function until(probe, ms = 30_000) {
  if (ms >= 20_000) ms *= 3;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(300)) { const hit = await probe(); if (hit) return hit; }
  return null;
}

// Results: one line each, for the table.
export function row(group, what, ok, evidence = '') {
  const text = typeof evidence === 'string' ? evidence : JSON.stringify(evidence);
  appendFileSync(join(OUT, 'results.jsonl'), `${JSON.stringify({ group, what, ok: Boolean(ok), evidence: text, lane: LANE, at: Date.now() })}\n`);
  log(ok ? 'PASS' : 'FAIL', `${group} | ${what}`, text.replaceAll('\n', ' ').slice(0, 260));
  return Boolean(ok);
}
/** What was created, so that it can be removed afterwards: nothing else is. */
const created = (kind, id) => { made.add(id); appendFileSync(join(OUT, 'created.jsonl'), `${JSON.stringify({ kind, id, lane: LANE })}\n`); };
/** The same, of this part alone: others may be running next to it. */
export const made = new Set();

// The bridge
const db = (sql, ...args) => { const d = new DatabaseSync(join(bridge, 'bridge.db'), { readOnly: true }); try { return d.prepare(sql).all(...args); } finally { d.close(); } };
export const query = db;
export const sessionOf = (id) => { const [s] = db('SELECT * FROM sessions WHERE id = ?', id); return s && { ...s, meta: JSON.parse(s.meta ?? '{}') }; };
export const messagesSince = (at) => db('SELECT * FROM messages WHERE created_at >= ? ORDER BY seq', at);
export const tell = async (to, body, more = {}) => (await api('POST', '/api/messages', { from: 'user', to, body, ...more })).messages[0];
/** Under load the models' services take up to a minute for the first word, which says nothing about the bridge. */
export const answerTo = async (message, wait = 45) => {
  for (const end = Date.now() + 2.5 * wait * 1000; ;) {
    const { answer, ended } = await api('GET', `/api/answer?message=${message.id}&wait=${Math.min(wait, 45)}`);
    if (answer || ended || Date.now() > end) return answer?.body ?? null;
  }
};
/** Ask as the user and wait for the answer. */
export const ask = async (to, body, wait = 45) => { const m = await tell(to, body); return m.state === 'failed' ? `NOT SENT: ${m.detail}` : answerTo(m, wait); };

export const MODELS = { claude: { model: process.env.CLAUDE_MODEL ?? 'haiku' }, codex: { model: process.env.CODEX_MODEL ?? 'gpt-6.2-sol', effort: 'medium' }, antigravity: { model: process.env.ANTIGRAVITY_MODEL ?? 'flash' } };
export const READY = 'This is an automated test of messaging between sessions. Do not read, create or change files unless a message of your user says so. Do exactly what your user asks, nothing more. Do not reply to messages that begin with NOTE. First say READY, and nothing else; after that, every message that comes in is a new task of its own';
/** The tests never use the largest models: they cost their user most, and a session that names none gets the user's default, which may be one. */
function affordable(model) {
  if (!model || /opus|fable|astra|\bpro\b/i.test(model)) throw new Error(`the live tests do not use ${model ?? 'an unnamed model'}`);
  return model;
}
export async function start(agent, tag, { from = 'user', prompt = READY, cwd = agent === 'codex' ? CODEX_DIR : WORK, visible = false, ...more } = {}) {
  affordable(more.model ?? MODELS[agent].model);
  const { session, message } = await api('POST', '/api/dispatch', { from, agent, name: nameOf(tag), prompt, cwd, ...(agent !== 'antigravity' && { visible }), ...MODELS[agent], ...more });
  created(agent, session.id);
  return { ...session, message };
}
/** Sessions and an answer from each, so that they are idle afterwards. */
export async function startAll(list) {
  return Promise.all(list.map(async ([agent, tag, options]) => { const s = await start(agent, tag, options); if (!(await answerTo(s.message, 55))) log('no READY from', s.name); return s; }));
}
export const close = (id) => api('POST', '/api/close', { session: id }).then(() => 'closed', (error) => error.message);
export const adopt = (agent, id) => created(agent, id);

// What the agents have on record
const lines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : []);
const files = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map((f) => join(dir, f)) : []);
/** There are thousands of them, in a folder for each day. The id of a thread begins with the time it was made, and it keeps its file. */
const threads = new Map();
const threadFiles = (native) => {
  if (threads.get(native)?.length) return threads.get(native);
  const born = parseInt(native.replaceAll('-', '').slice(0, 12), 16);
  const days = [-1, 0, 1].map((day) => { const d = new Date(born + day * 86_400_000); return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')); });
  threads.set(native, days.flatMap((day) => files(join(homedir(), '.codex/sessions', ...day))).filter((f) => f.includes(native) && f.endsWith('.jsonl')).sort());
  return threads.get(native);
};
export const recordOf = (id) => {
  const [agent, native] = [id.slice(0, id.indexOf(':')), id.slice(id.indexOf(':') + 1)];
  if (agent === 'claude') {
    const file = sessionOf(id)?.meta.transcript ?? files(join(homedir(), '.claude/projects')).find((f) => f.endsWith(`${native}.jsonl`));
    return file ? lines(file) : [];
  }
  if (agent === 'codex') return threadFiles(native).flatMap(lines);
  return files(join(homedir(), '.gemini/antigravity/brain', native, '.system_generated')).filter((f) => /\.jsonl?$/.test(f)).flatMap((f) => lines(f).map((e) => ({ file: f.replace(/^.*system_generated./, ''), ...e })));
};
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p.text ?? p.content ?? '').join('\n') : c?.text ?? '');
/** The entry with which a message came into the context of a session: how it is marked, and its text. Null if it is not there. */
export function heard(id, word) {
  const agent = id.slice(0, id.indexOf(':'));
  for (const e of recordOf(id)) {
    if (!JSON.stringify(e).includes(word)) continue;
    if (agent === 'claude') {
      if (e.type === 'user' && !(Array.isArray(e.message.content) && e.message.content.some((c) => c.type === 'tool_result'))) { const text = textOf(e.message.content); if (text.includes(word)) return { form: text.includes('<cross-session-message') ? 'cross-session-message' : 'USER TEXT', origin: e.origin?.kind ?? null, text }; }
      if (e.type === 'attachment') { const text = JSON.stringify(e.attachment); if (text.includes('cross-session') || e.attachment.origin) return { form: `attachment ${e.attachment.type}`, origin: e.attachment.origin?.kind ?? null, text }; }
    } else if (agent === 'codex') {
      if (e.type !== 'response_item') continue;
      const p = e.payload;
      if (/^(function_call|custom_tool_call|reasoning)$/.test(p.type) || p.role === 'assistant') continue;
      // What comes from outside stands there as if a tool had returned it, which is how Codex marks messages between its own threads.
      if (/output$/.test(p.type) && !String(p.output).startsWith('<codex_delegation>')) continue;
      const text = textOf(p.content) || String(p.output ?? '');
      if (text.includes(word)) return { form: `${p.type}${p.role ? `/${p.role}` : ''}${text.includes('codex_delegation') ? ' codex_delegation' : ''}`, text };
    } else if (e.file.startsWith('messages') && String(e.content).includes(word)) {
      return { form: 'agent message', sender: e.sender, text: e.content };
    }
  }
  return null;
}
/** The tools a session has called itself, oldest first. */
export function calls(id) {
  const agent = id.slice(0, id.indexOf(':'));
  return recordOf(id).flatMap((e) => {
    if (agent === 'claude') return e.type === 'assistant' ? e.message.content.filter((c) => c.type === 'tool_use').map((c) => ({ tool: c.name, input: JSON.stringify(c.input) })) : [];
    if (agent === 'codex') return e.type === 'response_item' && /^(function|custom_tool)_call$/.test(e.payload.type) ? [{ tool: [e.payload.namespace, e.payload.name].filter(Boolean).join('.'), input: e.payload.arguments ?? e.payload.input ?? '' }] : [];
    return (e.tool_calls ?? e.toolCalls ?? []).map((c) => ({ tool: c.name ?? c.toolName, input: JSON.stringify(c.args ?? c.arguments ?? c) }));
  });
}

// Real windows, opened as a user does, but hidden, and typed into
/** PowerShell, which now and then never returns. What it printed until then counts. */
function shell(args, options) {
  const r = spawnSync('powershell', ['-NoProfile', ...args], { encoding: 'utf8', windowsHide: true, timeout: 25_000, ...options });
  if (r.error?.code === 'ETIMEDOUT') log('PowerShell did not return:', args.slice(0, 6).join(' ').slice(0, 260), '| it printed', JSON.stringify(r.stdout?.slice(0, 80)));
  return r;
}
const ps = (script) => shell(['-Command', script], { env: cleanEnv() });
const quote = (a) => `'${String(a).replaceAll("'", "''")}'`;
const native = (a) => (/[\s"]/.test(a) ? `"${a.replaceAll('"', '\\"')}"` : a);
export function openWindow(file, args = [], cwd = WORK) {
  const list = args.length ? ` -ArgumentList ${quote(args.map(native).join(' '))}` : '';
  const { stdout, stderr } = ps(`(Start-Process -PassThru -WindowStyle Hidden -WorkingDirectory ${quote(cwd)} -FilePath ${quote(file)}${list}).Id`);
  const pid = Number(stdout.trim());
  if (!pid) throw new Error(stderr);
  appendFileSync(join(OUT, 'created.jsonl'), `${JSON.stringify({ kind: 'window', id: pid, lane: LANE })}\n`);
  return pid;
}
const con = (pid, ...rest) => { const r = shell(['-ExecutionPolicy', 'Bypass', '-File', join(import.meta.dirname, 'console.ps1'), String(pid), ...rest]); if (r.status !== 0) throw new Error(r.stderr || 'the console of the window did not answer'); return r.stdout; };
const press = (pid, text) => con(pid, 'type', Buffer.from(text).toString('base64'));
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** On a busy computer, Codex takes an Enter right behind other keys for part of something pasted, and the text stays where it was typed. */
export function entered(pid, text) {
  const start = text.trim().slice(0, 24);
  // It may be a while until the window shows what was typed at all. After a command like /clear, it never does.
  for (const end = Date.now() + (text.startsWith('/') ? 3000 : 12_000); Date.now() < end; pause(300)) {
    let shown;
    try { shown = screen(pid); } catch { return; } // that was the command to close it
    if (!shown.includes(start)) continue;
    const line = shown.split('\n').filter((l) => /^\W{0,3}[›❯>]\s/.test(l)).at(-1) ?? '';
    if (!line.includes(start)) return;
    press(pid, '\r');
  }
}
export const type = (pid, text) => { press(pid, text); if (/.\r$/.test(text)) entered(pid, text); };
/** The same without waiting for it, to do something else at that moment. */
export const typeMeanwhile = (pid, text) => { spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(import.meta.dirname, 'console.ps1'), String(pid), 'type', Buffer.from(text).toString('base64')], { stdio: 'ignore', windowsHide: true }); };
export const screen = (pid) => con(pid, 'read').replace(/\n{3,}/g, '\n\n').trim();
/** End a window as one does with the cross in its corner: at once, with all that runs in it. */
export const kill = (pid) => spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { encoding: 'utf8' }).status === 0;
const live = async () => (await api('GET', '/api/sessions?limit=500')).sessions;
/** The session that belongs to a window of ours: it carries our name, or was opened with it. Never one of somebody else. */
async function opened(agent, open, name, ms = 40_000) {
  const before = new Set((await live()).map((x) => x.id)); // a run that was cut off may have left one of the same name
  const pid = open();
  const s = await until(async () => (await live()).find((x) => !before.has(x.id) && x.agent === agent && (x.name === name || JSON.stringify(recordOf(x.id).slice(0, 30)).includes(`${name}:`))), ms);
  if (s) created(agent, s.id);
  return { pid, id: s?.id, session: s, name };
}
export async function openClaude(tag, args = [], cwd = WORK, model = MODELS.claude.model) {
  return opened('claude', () => openWindow(claudeProgram(), ['--name', nameOf(tag), '--model', affordable(model), '--dangerously-skip-permissions', ...args], cwd), nameOf(tag));
}
/** `plain`: without the launcher of the bridge, as an editor or an old window. */
export async function openCodex(tag, { plain = false, args = [], model = MODELS.codex.model, prompt = `${nameOf(tag)}: ${READY}` } = {}) {
  const file = plain ? findCodex().program : join(homedir(), '.local/bin/codex.cmd');
  return opened('codex', () => openWindow(file, ['-m', affordable(model), '-c', `model_reasoning_effort=${MODELS.codex.effort}`, ...args, prompt], CODEX_DIR), nameOf(tag));
}
