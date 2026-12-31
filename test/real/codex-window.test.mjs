// A real Codex that runs on its own, as a plain `codex` window or an editor does: no shared server, no launcher.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { answer, at, cleanUp, endLeads, heard, lead, order, requests, root, until } from './setup.mjs';

const { findCodex } = await import('../../src/adapters/codex-server.mjs');
const { call } = await import('../../src/client.mjs');

const { launcher, program } = findCodex();
const [file, args] = launcher ? [process.execPath, [launcher]] : [program, []];
const codex = (...rest) => { const { status, stdout, stderr } = spawnSync(file, [...args, ...rest], { encoding: 'utf8', windowsHide: true }); assert.equal(status, 0, stdout + stderr); };

/** What an editor does with Codex: one app-server of its own, spoken to over stdio. */
async function openWindow() {
  // Not through the launcher of npm: ending that would let Codex itself say goodbye first, which no closed window does.
  const child = spawn(program, ['app-server'], { cwd: at('work'), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const waiting = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => { const { id, result, error } = JSON.parse(line); waiting.get(id)?.(error ? Promise.reject(new Error(error.message)) : result); });
  let last = 0;
  const ask = (method, params) => new Promise((resolve) => { last += 1; waiting.set(last, resolve); child.stdin.write(`${JSON.stringify({ id: last, method, params })}\n`); });
  await ask('initialize', { clientInfo: { name: 'editor', version: '1' }, capabilities: { experimentalApi: true } });
  child.stdin.write('{"method":"initialized"}\n');
  const { thread } = await ask('thread/start', { cwd: at('work') });
  return {
    id: `codex:${thread.id}`,
    say: (text) => ask('turn/start', { threadId: thread.id, input: [{ type: 'text', text, text_elements: [] }] }),
    async close() { child.kill('SIGKILL'); if (child.exitCode === null && child.signalCode === null) await once(child, 'exit'); },
  };
}

const api = (method, path, body) => call(method, path, body, { timeout: 60_000 });
const sessionOf = async (id) => (await api('GET', '/api/sessions?include_ended=true')).sessions.find((s) => s.id === id);
const answerTo = async (message) => (await api('GET', `/api/answer?message=${message.id}&wait=20`)).answer?.body;
const write = async (to, body) => (await api('POST', '/api/messages', { from: 'user', to, body })).messages[0];

let window;
let boss;
before(async () => { codex('plugin', 'marketplace', 'add', root); codex('plugin', 'add', 'agent-bridge@agent-bridge'); await call('GET', '/health', undefined, { timeout: 20_000 }); });
after(async () => { await window?.close(); await endLeads(); await call('POST', '/stop', {}, { start: false }).catch(() => {}); await cleanUp(); });

test('it is a session like any other, idle and busy', async () => {
  window = await openWindow();
  await window.say('[[say HELLO]]');
  await until('registration', async () => (await sessionOf(window.id))?.activity === 'idle');
});

test('a message wakes it, and its last words are the answer', async () => {
  const message = await write(window.id, '[[say HERE-1]]');
  assert.match(message.state, /sent|confirmed/);
  assert.match(await answerTo(message), /HERE-1/);
  await heard('codex', 'HERE-1', 'codex_delegation', 'human:dashboard');
});

test('it answers a Claude session with the tool of the plugin, and writes to it by itself', async () => {
  boss = lead('boss');
  await boss.say('');
  const id = await until('the Claude session', async () => (await api('GET', '/api/sessions?query=boss')).sessions[0]?.id);
  const send = (word) => order('mcp__agent_bridge.send_message', { to: id, message: word });
  const [sent] = await boss.say(order('mcp__plugin_agent-bridge_agent-bridge__send_message', { to: window.id, message: send('PONG-W1') }));
  assert.doesNotMatch(sent, /NOT delivered|no session/);
  // Its own order holds the word too, so what counts is the message that came back.
  await until('the answer', async () => (await api('GET', '/api/messages?limit=20')).messages.some((m) => m.from === window.id && m.to === id && m.body === 'PONG-W1' && m.state === 'confirmed'));
  await window.say(send('PING-W2'));
  await boss.heard('PING-W2');
  codex('plugin', 'add', 'agent-bridge@agent-bridge'); // an update does not have to wait until the window is closed
});

test('windows on the shared server do not get the tools twice', async () => {
  const { session } = await api('POST', '/api/dispatch', { from: 'user', agent: 'codex', cwd: at('work'), visible: false, name: 'shared', prompt: answer('SHARED-1') });
  const asked = JSON.parse(await heard('codex', 'SHARED-1', 'codex_delegation')).body;
  const names = JSON.stringify(asked.tools);
  assert.match(names, /codex_tui/);
  assert.doesNotMatch(names, /mcp__agent_bridge/);
  await api('POST', '/api/close', { session: session.id });
});

test('what it has not read when it closes is taken back, and reported at once', async () => {
  await window.say('[[hang on]]');
  await until('busy', async () => (await sessionOf(window.id)).activity === 'busy');
  const message = await write(window.id, '[[say UNREAD-W3]]');
  assert.equal(message.state, 'sent');
  await window.close();
  await until('the end', async () => (await sessionOf(window.id)).live === false);
  const { messages } = await api('GET', '/api/messages?limit=20');
  assert.equal(messages.find((m) => m.id === message.id).state, 'failed');
  assert.ok(!requests('codex').some((line) => line.includes('UNREAD-W3')));
});
