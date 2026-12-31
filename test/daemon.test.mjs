import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = join(import.meta.dirname, '..');
const cli = join(root, 'bin', 'agent-bridge.mjs');
let env;

before(async () => {
  const probe = createServer();
  const port = await new Promise((resolve) => probe.listen(0, '127.0.0.1', () => resolve(probe.address().port)));
  await new Promise((resolve) => probe.close(resolve));
  env = { ...process.env, AGENT_BRIDGE_HOME: mkdtempSync(join(tmpdir(), 'bridge-test-')), AGENT_BRIDGE_PORT: String(port), AGENT_BRIDGE_ADAPTERS: '', AGENT_BRIDGE_LANG: 'en' };
});

after(async () => {
  await run(process.execPath, [cli, 'stop'], { env }).catch(() => {});
  rmSync(env.AGENT_BRIDGE_HOME, { recursive: true, force: true });
});

const health = async (headers = {}) => fetch(`http://127.0.0.1:${env.AGENT_BRIDGE_PORT}/health`, { headers });

test('parallel first calls start exactly one daemon', async () => {
  const results = await Promise.all(Array.from({ length: 4 }, () => run(process.execPath, [cli, 'start'], { env })));
  const pids = new Set(results.map((r) => /pid (\d+)/.exec(r.stdout)[1]));
  assert.equal(pids.size, 1);
});

test('the API refuses callers without the token, and browsers even with it', async () => {
  const token = readFileSync(join(env.AGENT_BRIDGE_HOME, 'token'), 'utf8');
  assert.equal((await health()).status, 401);
  assert.equal((await health({ authorization: `Bearer ${token}`, origin: 'http://evil.example' })).status, 401);
  const { status, headers } = await health({ authorization: `Bearer ${token}` });
  assert.deepEqual([status, headers.get('connection')], [200, 'close'], 'a connection kept for the next call is dead after a restart');
});

test('the MCP server lists tools and keeps working across a daemon restart', async () => {
  const mcp = spawn(process.execPath, [join(root, 'bin', 'mcp.mjs')], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const ask = async (method, params) => {
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: (id += 1), method, params })}\n`);
    return JSON.parse((await lines.next()).value).result;
  };
  try {
    assert.equal((await ask('initialize', { protocolVersion: '2025-06-18' })).serverInfo.name, 'agent-bridge');
    const { tools } = await ask('tools/list');
    assert.deepEqual(tools.map((t) => t.name), ['list_sessions', 'session_graph', 'dispatch', 'group', 'interrupt', 'close_session', 'set_model']);
    const list = () => ask('tools/call', { name: 'list_sessions', arguments: {} });
    assert.match((await list()).content[0].text, /No live session/);
    await run(process.execPath, [cli, 'stop'], { env });
    assert.match((await list()).content[0].text, /No live session/);
    const refused = await ask('tools/call', { name: 'send_message', arguments: { to: 'x', message: 'y' } });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /not registered/);
  } finally { mcp.kill(); }
});

test('the dashboard command prints an address that lets a browser in', async () => {
  const { stdout } = await run(process.execPath, [cli, 'dashboard', '--print'], { env });
  const entered = await fetch(stdout.split('\n')[0], { redirect: 'manual' });
  assert.equal(entered.status, 303);
  const page = await fetch(new URL('/', entered.url), { headers: { cookie: entered.headers.get('set-cookie').split(';')[0] } });
  assert.match(await page.text(), /<title>Agent Bridge<\/title>/);
});

test('commands that speak for the user are refused to an agent', async () => {
  const person = Object.fromEntries(Object.entries(env).filter(([name]) => !/^(CLAUDECODE|CODEX_THREAD_ID|ANTIGRAVITY_)/.test(name)));
  const send = (environment) => run(process.execPath, [cli, 'send', 'nobody', 'hello', 'there'], { env: environment });
  await assert.rejects(send({ ...person, CLAUDECODE: '1' }), /CLAUDECODE is set, so an agent seems to be running it/);
  await assert.rejects(send(person), /no session matches "nobody"/);
});

test('the command line dispatches, waits for the answer and lists what it started', async () => {
  const person = Object.fromEntries(Object.entries(env).filter(([name]) => !/^(CLAUDECODE|CODEX_THREAD_ID|ANTIGRAVITY_)/.test(name)));
  person.AGENT_BRIDGE_ADAPTERS = '../../test/stand-in';
  const bridge = (...args) => run(process.execPath, [cli, ...args], { env: person });
  await bridge('restart');

  const answered = await bridge('dispatch', 'codex', 'echo', 'all', 'done', '--wait', '20', '--', '--search', '--name');
  assert.equal(answered.stdout, 'all done\n');
  assert.match(answered.stderr, /^Started codex:stand-in-/);
  await assert.rejects(bridge('dispatch', 'codex', 'say nothing', '--wait', '0.2'), (error) => error.code === 2 && /No answer within 0.2 seconds/.test(error.stderr));
  await assert.rejects(bridge('dispatch', 'codex', 'x', '--wait', 'long'), /--wait takes a number of seconds/);
  await assert.rejects(bridge('dispatch', 'codex', 'x', '--', '--broken'), /unknown argument --broken/);

  const listed = (await bridge('sessions', '--by', 'user')).stdout.trim().split('\n');
  assert.equal(listed.length, 3);
  assert.match(listed[0], /did not start, .*: unknown argument --broken/);
  assert.ok(listed.some((line) => line.includes('--search --name')), 'what follows -- is passed on as it is');
  assert.equal((await bridge('sessions', '--agent', 'claude')).stdout, 'No live session matches. Set include_ended to search ended ones.\n');
});

test('the command line speaks the language of the settings', async () => {
  const status = async (language) => (await run(process.execPath, [cli, 'status'], { env: { ...env, AGENT_BRIDGE_LANG: language } })).stdout;
  assert.match(await status('zh'), /数据在/);
  assert.match(await status('en'), /data in/);
});

test('a hook never fails the agent, even when the bridge rejects it', async () => {
  const hook = spawn(process.execPath, [join(root, 'bin', 'hook.mjs'), 'claude'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  hook.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'x' }));
  let out = '';
  hook.stdout.on('data', (d) => { out += d; });
  assert.equal(await new Promise((resolve) => hook.on('close', resolve)), 0);
  assert.match(JSON.parse(out).systemMessage, /not registered/);
});
