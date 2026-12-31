import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Core } from '../src/core.mjs';
import { createHttp } from '../src/daemon.mjs';
import { Store } from '../src/store.mjs';

const TOKEN = 'the-token';
const adapters = {};
let core;
let server;
let origin;

const ask = async (method, path, body, headers = {}) => {
  const res = await fetch(`${origin}${path}`, {
    method, body: body && (typeof body === 'string' ? body : JSON.stringify(body)), headers: { authorization: `Bearer ${TOKEN}`, ...headers },
  });
  const text = await res.text();
  return { status: res.status, ...(text && JSON.parse(text)) };
};

before(async () => {
  core = new Core({ store: new Store(':memory:') });
  for (const agent of ['claude', 'codex']) {
    adapters[agent] = {
      agent, delivered: [], launched: [], closed: [],
      check: async () => ({ alive: null }), health: async () => ({ ok: true }),
      async deliver(session, message) { this.delivered.push({ to: session.id, body: message.body }); return { state: 'sent' }; },
      async launch(options) {
        if (options.model === 'none') throw new Error('no such model');
        this.launched.push(options);
        return { nativeId: `child${this.launched.length}` };
      },
      async close(session) { this.closed.push(session.id); },
    };
    core.register(adapters[agent]);
    core.upsertSession({ agent, nativeId: 'one', name: `${agent} one`, cwd: 'K:/x' });
  }
  server = createHttp({ core, token: TOKEN, version: '1', log: () => {}, onStop: () => {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

test('every route wants the token', async () => {
  for (const path of ['/health', '/api/sessions', '/api/graph?session=claude:one', '/api/messages', '/api/answer?message=x', '/api/events']) {
    assert.equal((await fetch(origin + path)).status, 401, path);
  }
  for (const path of ['/api/messages', '/api/dispatch', '/api/close', '/api/resume', '/mcp', '/tool', '/stop', '/dashboard']) {
    assert.equal((await fetch(origin + path, { method: 'POST', body: '{}' })).status, 401, path);
  }
});

test('a script writes as the user or for a session, and may repeat a request', async () => {
  const send = { from: 'user', to: 'claude one', body: 'hello', client_msg_id: 'nightly 1' };
  const { messages: [first] } = await ask('POST', '/api/messages', send);
  const { messages: [again] } = await ask('POST', '/api/messages', send);
  assert.deepEqual([first.from, first.to, first.state, first.client_msg_id], ['human:dashboard', 'claude:one', 'sent', 'nightly 1']);
  assert.deepEqual(again, first);
  assert.equal(adapters.claude.delivered.length, 1);

  const { messages: [answer] } = await ask('POST', '/api/messages', { from: 'claude:one', to: first.from, body: 'done', reply_to: first.id });
  assert.deepEqual([answer.from, answer.reply_to], ['claude:one', first.id]);
  assert.deepEqual(await ask('GET', `/api/answer?message=${first.id}`), { status: 200, answer, ended: false });
  assert.deepEqual((await ask('GET', `/api/messages?session=user&after=${first.id}`)).messages, [answer]);
  assert.deepEqual((await ask('GET', '/api/messages?session=codex:one')).messages, []);
  assert.deepEqual((await ask('GET', '/api/messages?limit=1')).messages, [answer]);
});

test('a script dispatches, finds and closes sessions', async () => {
  const { session, message } = await ask('POST', '/api/dispatch', { from: 'user', agent: 'codex', prompt: 'task', cwd: 'K:/y', permission_mode: 'on-request', args: ['--search'] });
  assert.equal(message.state, 'sent');
  const { cwd, permissionMode, args } = adapters.codex.launched[0];
  assert.deepEqual({ cwd, permissionMode, args }, { cwd: 'K:/y', permissionMode: 'on-request', args: ['--search'] });
  const failed = await ask('POST', '/api/dispatch', { from: 'claude:one', agent: 'codex', prompt: 'task', model: 'none' });
  assert.deepEqual([failed.status, failed.error], [500, 'no such model']);

  const mine = await ask('GET', '/api/sessions?dispatched_by=user');
  assert.deepEqual([mine.sessions.map((s) => [s.id, s.dispatched_by]), mine.launches], [[[session.id, 'human:dashboard']], []]);
  const theirs = await ask('GET', '/api/sessions?dispatched_by=claude:one');
  assert.deepEqual([theirs.sessions, theirs.launches.map((l) => [l.state, l.detail])], [[], [['failed', 'no such model']]]);
  const { sessions, edges } = await ask('GET', `/api/graph?session=${session.id}&depth=1`);
  assert.deepEqual(sessions.map((s) => s.id).sort(), [session.id, 'human:dashboard'].sort());
  assert.ok(edges.some((e) => e.kind === 'dispatched' && e.child === session.id));

  assert.deepEqual(await ask('POST', '/api/close', { session: session.id }), { status: 200, closed: session.id });
  assert.deepEqual((await ask('GET', '/api/sessions?dispatched_by=user')).sessions, []);
  assert.equal((await ask('GET', '/api/sessions?dispatched_by=user&include_ended=true')).sessions[0].live, false);
});

test('a wrong request is told what is wrong with it', async () => {
  const wrong = async (...request) => { const { status, error } = await ask(...request); assert.equal(status, 400, error); return error; };
  assert.match(await wrong('POST', '/api/messages', '{'), /not a JSON object/);
  assert.match(await wrong('POST', '/api/messages', '[]'), /not a JSON object/);
  assert.match(await wrong('POST', '/api/messages', { to: 'claude:one', body: 'x' }), /who it comes from/);
  assert.match(await wrong('POST', '/api/dispatch', { agent: 'codex', prompt: 'x', cwd: 'K:/y' }), /who it comes from/);
  assert.match(await wrong('POST', '/api/messages', { from: 'user', body: 'x' }), /no session matches ""/);
  assert.match(await wrong('POST', '/api/messages', { from: 'user', to: 'claude:one', body: 5 }), /empty/);
  assert.match(await wrong('POST', '/api/messages', { to: 'claude:one', body: 'x', from: 'nobody' }), /no session matches "nobody"/);
  assert.match(await wrong('GET', '/api/messages?limit=many'), /"limit" has to be a whole number from 1 to 500/);
  assert.match(await wrong('GET', '/api/messages?after=x'), /no message x/);
  assert.match(await wrong('GET', '/api/answer'), /no message/);
  assert.match(await wrong('POST', '/api/dispatch', { from: 'user', agent: 'codex', prompt: 'x' }), /which folder/);
  assert.equal((await ask('GET', '/api/nothing')).status, 404);
});

test('the tools are there as MCP over HTTP, for the session the address names', async () => {
  const mcp = async (query, method, params) => (await ask('POST', `/mcp${query}`, { jsonrpc: '2.0', id: 1, method, params }, { accept: 'application/json, text/event-stream' })).result;
  const names = async (query) => (await mcp(query, 'tools/list')).tools.map((t) => t.name);
  assert.equal((await mcp('', 'initialize', { protocolVersion: '2025-06-18' })).serverInfo.name, 'agent-bridge');
  assert.equal((await ask('POST', '/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  assert.equal((await ask('GET', '/mcp')).status, 405);
  assert.ok((await names('')).includes('send_message'));
  assert.ok((await names('?session=codex:one')).includes('send_message_to_thread'));

  const send = (query) => mcp(query, 'tools/call', { name: 'send_message', arguments: { to: 'codex:one', message: 'over http' } });
  const refused = await send('');
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /not registered/);
  assert.match((await send('?session=claude:one')).content[0].text, /^Handed to/);
  assert.deepEqual(core.store.messages({ limit: 1 }).map((m) => [m.from, m.body]), [['claude:one', 'over http']]);
  await send('?session=user');
  assert.equal(core.store.messages({ limit: 1 })[0].from, 'human:dashboard');
  assert.equal((await ask('POST', '/mcp?session=nobody', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 400);
});
