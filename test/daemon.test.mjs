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
  env = { ...process.env, AGENT_BRIDGE_HOME: mkdtempSync(join(tmpdir(), 'bridge-test-')), AGENT_BRIDGE_PORT: String(port), AGENT_BRIDGE_ADAPTERS: '' };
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
  assert.equal((await health({ authorization: `Bearer ${token}` })).status, 200);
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
    assert.deepEqual(tools.map((t) => t.name), ['list_sessions', 'session_graph', 'dispatch', 'interrupt', 'close_session', 'set_model']);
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

test('a hook never fails the agent, even when the bridge rejects it', async () => {
  const hook = spawn(process.execPath, [join(root, 'bin', 'hook.mjs'), 'claude'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  hook.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'x' }));
  let out = '';
  hook.stdout.on('data', (d) => { out += d; });
  assert.equal(await new Promise((resolve) => hook.on('close', resolve)), 0);
  assert.match(JSON.parse(out).systemMessage, /not registered/);
});
