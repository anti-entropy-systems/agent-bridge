import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Core } from '../src/core.mjs';
import { Store } from '../src/store.mjs';

// The adapter reads CODEX_HOME when it loads, so it must point away from the real one before that.
const HOME = mkdtempSync(join(tmpdir(), 'agent-bridge-codex-'));
process.env.CODEX_HOME = join(HOME, 'codex-home');
mkdirSync(process.env.CODEX_HOME);
// An npm install of Codex for the adapter to find, whatever this machine has.
const NPM = join(HOME, 'npm', 'node_modules', '@openai');
for (const [file, text] of [
  ['codex/bin/codex.js', ''], ['codex/package.json', '{"name":"@openai/codex"}'],
  [`codex-${process.platform}-${process.arch}/package.json`, '{"version":"0.180.0"}'], [`codex-${process.platform}-${process.arch}/vendor/native/bin/codex.exe`, ''],
]) { mkdirSync(join(NPM, file, '..'), { recursive: true }); writeFileSync(join(NPM, file), text); }
process.env.PATH = join(HOME, 'npm') + delimiter + process.env.PATH;
const { default: create, envelope, wordsFor } = await import('../src/adapters/codex.mjs');
const { completeServer, frames, heads, permitMessages, skipCatalogue, startRelay, textFrame, useEnvironment, windowArgs } = await import('../src/adapters/codex-window.mjs');

const cleanups = [];
after(async () => { for (const clean of cleanups.reverse()) await clean(); rmSync(HOME, { recursive: true, force: true, maxRetries: 5 }); });

async function until(check, what, timeout = 5000) {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(10)) { const found = await check(); if (found) return found; }
  throw new Error(`never happened: ${what}`);
}

/** A stand-in for `codex app-server`: the handshake, the calls the adapter makes, and notices on demand. */
async function appServer() {
  const threads = new Map();
  const calls = [];
  const sockets = new Set();
  const fake = {
    threads, calls, queue: new Map(), version: '0.180.0', pid: 1e9, refuse: null,
    notify(method, params) {
      const frame = textFrame(JSON.stringify({ method, params }));
      for (const socket of sockets) socket.write(frame);
    },
    open(id, extra = {}) {
      const thread = { id, cwd: 'C:\\w', name: null, status: { type: 'idle' }, source: 'vscode', threadSource: 'user', ephemeral: false, items: [], turns: [], ...extra };
      threads.set(id, thread);
      return thread;
    },
    start(id, extra) { fake.notify('thread/started', { thread: fake.open(id, extra) }); },
    close(id, how = 'closed') {
      threads.get(id).status = { type: 'notLoaded' };
      fake.notify('thread/status/changed', { threadId: id, status: { type: 'notLoaded' } });
      fake.notify(`thread/${how}`, { threadId: id });
    },
    status(id, type) { threads.get(id).status = { type }; fake.notify('thread/status/changed', { threadId: id, status: { type } }); },
    drop() { for (const socket of sockets) socket.destroy(); },
  };
  /** How a message stands in the thread once it has been read. */
  fake.taken = ({ clientUserMessageId, input }) => ({ type: 'userMessage', clientId: clientUserMessageId, content: input });
  const answer = (method, params) => {
    const thread = threads.get(params.threadId);
    switch (method) {
      case 'initialize': return { userAgent: `agent_bridge/${fake.version} (x)`, codexHome: process.env.CODEX_HOME };
      case 'server/diagnostics': return { process: { id: fake.pid } };
      case 'thread/loaded/list': return { data: [...threads.values()].filter((t) => t.status.type !== 'notLoaded').map((t) => t.id), nextCursor: null };
      case 'thread/read': if (!thread) throw new Error('no such thread'); return { thread };
      case 'thread/resume': if (!thread.items.length) throw new Error('no rollout found'); thread.status = { type: 'idle' }; return { thread };
      case 'thread/start': return { thread: fake.open(`new-${threads.size}`, { cwd: params.cwd, threadSource: params.threadSource, ...(fake.startLag && { status: { type: 'notLoaded' }, path: record('new').path }) }) };
      case 'thread/items/list': return { data: thread.items.map((item) => ({ item })).reverse() };
      case 'thread/turns/list': return { data: params.itemsView ? thread.turns.slice(-1) : [{ id: 't', status: fake.slow || thread.status.type === 'active' ? 'inProgress' : 'interrupted' }] };
      case 'model/list': return { data: [{ id: 'gpt-6-luna', model: 'gpt-6-luna', hidden: false }] };
      case 'turn/start':
        if (fake.refuse) throw Object.assign(new Error('refused'), { code: fake.refuse });
        if (!fake.swallow) thread.items.push(fake.taken(params));
        return { turn: { id: 't' } };
      case 'thread/queue/add': {
        if (fake.refuse) throw Object.assign(new Error('refused'), { code: fake.refuse });
        const queuedSubmission = { id: `q${fake.queue.size}`, ...params };
        fake.queue.set(queuedSubmission.id, queuedSubmission);
        return { queuedSubmission };
      }
      case 'thread/queue/delete': return { deleted: fake.queue.delete(params.queuedSubmissionId) };
      case 'config/read': return { config: { projects: fake.projects ?? {} } };
      default: return {};
    }
  };
  const http = createServer((req, res) => res.end('ok'));
  http.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    fake.auth = req.headers.authorization;
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket)).on('error', () => {});
    socket.on('data', frames((frame) => {
      if (frame.opcode === 8) return socket.destroy();
      const { id, method, params } = JSON.parse(frame.text());
      calls.push({ method, params });
      if (id === undefined) return undefined;
      let body;
      try { body = { id, result: answer(method, params) }; } catch (error) { body = { id, error: { code: error.code ?? -32600, message: error.message } }; }
      const send = () => socket.write(serverFrame(JSON.stringify(body)));
      if (method === 'thread/start' && fake.startLag) return setTimeout(() => { body.result.thread.status = { type: 'idle' }; body = { id, result: body.result }; send(); }, fake.startLag);
      return method === 'thread/items/list' && fake.lag ? setTimeout(send, fake.lag) : send();
    }));
  });
  fake.notify = (method, params) => { for (const socket of sockets) socket.write(serverFrame(JSON.stringify({ method, params }))); };
  await new Promise((done) => http.listen(0, '127.0.0.1', done));
  cleanups.push(() => { fake.drop(); return new Promise((done) => http.close(done)); });
  fake.port = http.address().port;
  return fake;
}

/** What a server sends: the same frame without the mask. */
function serverFrame(text) {
  const masked = textFrame(text);
  const at = masked.length - Buffer.byteLength(text);
  const head = Buffer.from(masked.subarray(0, at - 4));
  head[1] &= 0x7f;
  return Buffer.concat([head, masked.subarray(at)]);
}

async function setup({ server, store = new Store(':memory:'), before, held } = {}) {
  server ??= await appServer();
  before?.(server);
  const core = new Core({ store, syncDelay: 0 });
  const got = [];
  const notices = [];
  core.register({
    agent: 'claude', check: async () => ({ alive: true }),
    deliver: async (to, message, from) => { got.push({ from: from.id, body: message.body }); return { state: 'confirmed' }; },
    notify: async (to, { message }) => { notices.push(message); },
  });
  const adapter = create({ core, log: () => {}, config: { home: mkdtempSync(join(HOME, 'bridge-')), port: 1, codex: { port: server.port } }, kv: store.kv('codex'), held });
  core.register(adapter);
  core.upsertSession({ agent: 'claude', nativeId: 'boss', name: 'lead', cwd: 'C:\\' });
  await core.start();
  cleanups.push(() => core.stop());
  const session = (id) => store.session(`codex:${id}`);
  const live = (id) => until(() => (session(id)?.status === 'live' ? session(id) : null), `${id} is registered`);
  const send = (to, body) => core.send({ from: 'claude:boss', to: `codex:${to}`, body });
  return { server, store, core, adapter, got, notices, session, live, send };
}

/** The file a Codex window keeps about its thread. */
function record(name) {
  const path = join(HOME, `${name}-${Math.random()}.jsonl`);
  const write = (payload) => appendFileSync(path, `${JSON.stringify({ timestamp: 't', type: 'event_msg', payload })}\n`);
  write({ type: 'task_started' });
  return {
    path, write,
    read: ({ clientUserMessageId: id }) => { write({ type: 'task_started' }); write({ type: 'item_completed', item: { type: 'UserMessage', client_id: id } }); },
    end: (text) => write({ type: 'task_complete', last_agent_message: text }),
  };
}

test('a window opened without the launcher gets messages from the queue, and its last words are the answer', async () => {
  let held = ['p'];
  const { server, core, adapter, live, session, send, got } = await setup({ held: async () => held });
  const file = record('p');
  server.open('p', { cwd: 'C:\\p', status: { type: 'notLoaded' }, path: file.path });
  assert.equal((await live('p')).activity, 'busy');
  file.end('said to its user');
  await until(() => session('p').activity === 'idle', 'idle');
  assert.deepEqual(got, [], 'what it says to its user is nobody else\'s');

  const { id, state } = await send('p', 'how far?');
  assert.equal(state, 'sent');
  const [item] = server.queue.values();
  assert.equal(item.clientUserMessageId, id);
  assert.match(item.input[0].text, /^<codex_delegation>\n  <source_thread_id>claude:boss<.*From a Claude Code session \(lead\), not from your user, but very likely working on their behalf.*how far\?<\/input>/s);
  assert.deepEqual(adapter.unread(session('p')), [id]);
  server.queue.clear();
  file.read(item);
  await until(() => core.store.message(id).state === 'confirmed' && session('p').activity === 'busy', 'read');
  file.end('half way');
  await until(() => got.length, 'the answer');
  assert.deepEqual(got, [{ from: 'codex:p', body: 'half way' }]);
  assert.equal(core.store.answerTo(id).replyTo, id);

  // What it says after the answer to a question of its own is for its user.
  const { id: question } = await core.send({ from: 'codex:p', to: 'claude:boss', body: 'which one?' });
  await core.send({ from: 'claude:boss', to: 'codex:p', body: 'the first', replyTo: question });
  file.read([...server.queue.values()][0]);
  server.queue.clear();
  file.end('claude says the first');
  await until(() => session('p').activity === 'idle' && !adapter.unread(session('p')).length, 'the end of that turn');
  await sleep(50);
  assert.deepEqual(got.map((m) => m.body), ['half way', 'which one?']);

  await assert.rejects(core.close('codex:p', { by: core.user().id }), /has to be closed by hand/);
  const late = await send('p', 'too late');
  held = [];
  await until(() => session('p').status === 'ended', 'closed', 8000);
  await until(() => core.store.message(late.id).state === 'failed', 'taken back');
  assert.equal(server.queue.size, 0);
  assert.equal(got.length, 2);
});

test('after a restart the bridge still knows what waits in the queue of a window', async () => {
  const file = record('q');
  file.end('old words');
  const open = (server) => server.open('q', { cwd: 'C:\\q', status: { type: 'notLoaded' }, path: file.path });
  const first = await setup({ held: async () => ['q'], before: open });
  await first.live('q');
  const { id } = await first.send('q', 'hi');
  await first.core.stop();
  file.read({ clientUserMessageId: id });
  file.end('hello');
  const { store, got } = await setup({ server: first.server, store: first.store, held: async () => ['q'] });
  await until(() => got.length, 'the answer');
  assert.deepEqual([got[0].body, got.length, store.message(id).state], ['hello', 1, 'confirmed']);
});

test('what a window read before the bridge stopped, and answered while it was gone, still gets to who asked', async () => {
  const file = record('g');
  file.end('old words');
  const open = (server) => server.open('g', { cwd: 'C:\\g', status: { type: 'notLoaded' }, path: file.path });
  const first = await setup({ held: async () => ['g'], before: open });
  await first.live('g');
  const { id } = await first.send('g', 'hi');
  file.read({ clientUserMessageId: id });
  await until(() => first.store.message(id).state === 'confirmed', 'read');
  await first.core.stop();
  file.end('hello');
  const { got } = await setup({ server: first.server, store: first.store, held: async () => ['g'] });
  await until(() => got.length, 'the answer');
  await sleep(200);
  assert.deepEqual(got.map((m) => m.body), ['hello']);
});

test('so does what a session on the shared server finished while the bridge was gone', async () => {
  const first = await setup();
  first.server.start('s'); first.server.start('t');
  await first.live('s'); await first.live('t');
  const { id } = await first.send('s', 'hi');
  await first.send('t', 'ho');
  for (const thread of ['s', 't']) first.server.status(thread, 'active');
  await until(() => first.store.message(id).state === 'confirmed' && first.store.session('codex:t').activity === 'busy', 'read');
  await first.core.stop();
  const { items, turns } = first.server.threads.get('s');
  turns.push({ id: 't', status: 'completed', items: [...items, { type: 'agentMessage', text: 'hello', phase: 'final_answer' }] });
  first.server.status('s', 'idle');
  const { got } = await setup({ server: first.server, store: first.store });
  await until(() => got.length, 'the answer');
  await sleep(200);
  assert.deepEqual(got.map((m) => m.body), ['hello']);
});

test('a window is a session from the moment it opens until it closes', async () => {
  const { server, live, session } = await setup();
  server.start('one');
  assert.equal((await live('one')).activity, 'idle');
  server.status('one', 'active');
  await until(() => session('one').activity === 'busy', 'busy');
  server.notify('thread/name/updated', { threadId: 'one', threadName: 'fix the build' });
  await until(() => session('one').name === 'fix the build', 'renamed');
  server.close('one');
  await until(() => session('one').status === 'ended', 'ended');
});

test('/clear in a window without the launcher is noticed even before Codex has written its log', async () => {
  const db = new DatabaseSync(join(process.env.CODEX_HOME, 'logs_1.sqlite'));
  cleanups.push(() => db.close());
  db.exec('CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, process_uuid TEXT, thread_id TEXT)');
  const wrote = (thread, process) => db.prepare('INSERT INTO logs (ts, ts_nanos, process_uuid, thread_id) VALUES (?, 0, ?, ?)').run(Date.now(), process, thread);
  let held = ['k1', 'k5'];
  const { server, adapter, session } = await setup({ held: async () => held });
  const look = () => adapter.identify({ meta: { threadId: 'none' } });
  const open = (id, more) => server.open(id, { cwd: 'C:\\p', source: 'cli', status: { type: 'notLoaded' }, path: record(id).path, ...more });
  open('k1'); wrote('k1', 'K'); open('k5'); wrote('k5', 'L');
  await look();
  open('k2'); open('k6'); open('k7', { forkedFromId: 'k5' });
  held = ['k1', 'k2', 'k5', 'k6', 'k7'];
  await look();
  assert.deepEqual(['k1', 'k2', 'k6', 'k7'].map((id) => [session(id).status, session(id).lineage]), [['live', 'codex:k1'], ['live', 'codex:k2'], ['live', 'codex:k6'], ['live', 'codex:k7']]);
  wrote('k2', 'K'); wrote('k6', 'M'); wrote('k7', 'L');
  await look();
  assert.deepEqual([session('k1').status, session('k1').endReason, session('k2').lineage], ['ended', 'continued', 'codex:k1']);
  assert.deepEqual([session('k6').status, session('k6').lineage], ['live', 'codex:k6']);
  assert.deepEqual([session('k5').status, session('k5').endReason, session('k7').lineage], ['ended', 'closed', 'codex:k7']);
});

test('a window that says nothing for minutes after /clear is still the same session; one that goes back to an old one is that', async () => {
  const db = new DatabaseSync(join(process.env.CODEX_HOME, 'logs_1.sqlite'));
  cleanups.push(() => db.close());
  db.exec('CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, process_uuid TEXT, thread_id TEXT)');
  const wrote = (thread, process) => db.prepare('INSERT INTO logs (ts, ts_nanos, process_uuid, thread_id) VALUES (?, 0, ?, ?)').run(Date.now(), process, thread);
  let held = ['w1'];
  const { server, adapter, session } = await setup({ held: async () => held });
  const open = (id, { path } = record(id)) => server.open(id, { cwd: 'C:\\p', source: 'cli', status: { type: 'notLoaded' }, path });
  const first = record('w1');
  const look = () => adapter.identify({ meta: { threadId: 'none' } }); // it searches for windows right away
  open('w1', first); wrote('w1', 'P');
  await look();
  assert.equal(session('w1').status, 'live');
  held = [];
  await look();
  assert.equal(session('w1').status, 'ended');
  open('w2'); wrote('w2', 'P');
  held = ['w2'];
  await look();
  assert.deepEqual([session('w2').status, session('w2').lineage], ['live', 'codex:w1']);

  // With /resume the window goes back to the first. That counts at the latest once something is said in it.
  held = ['w1', 'w2'];
  await look();
  assert.deepEqual([session('w1').status, session('w2').status], ['ended', 'live']);
  first.write({ type: 'task_started' });
  await look();
  assert.deepEqual([session('w1').status, session('w2').status], ['live', 'ended']);
  held = ['w1'];
  await look();
  assert.deepEqual([session('w1').status, session('w2').status], ['live', 'ended']);
  held = [];
  await look();
  assert.equal(session('w2').status, 'ended');
  wrote('w2', 'Q');
  held = ['w2'];
  await look();
  assert.deepEqual([session('w2').status, session('w2').lineage], ['live', 'codex:w1']);
});

test('a session that is slow to start is not taken for a window opened without the bridge, and can be closed', async () => {
  const server = await appServer();
  server.startLag = 3000;
  const { core, adapter, session } = await setup({ server, held: async () => [...server.threads.keys()] });
  const { session: kid } = await core.dispatch({ from: 'claude:boss', agent: 'codex', prompt: 'x', cwd: HOME, visible: false });
  await sleep(1500);
  assert.deepEqual([kid.meta.headless, session(kid.nativeId).meta.headless, session(kid.nativeId).meta.plain ?? false], [true, true, false]);
  await adapter.close(session(kid.nativeId));
  assert.equal(server.calls.at(-1).method, 'thread/unsubscribe');
});

test('a thread that closes while the locks are being read is not taken for a window opened without the bridge', async () => {
  const reading = Promise.withResolvers();
  const read = Promise.withResolvers();
  const { server, live, session } = await setup({ held: () => { reading.resolve(); return read.promise; } });
  server.start('t');
  server.open('p', { cwd: 'C:\\p', status: { type: 'notLoaded' }, path: record('p').path });
  await live('t');
  await reading.promise;
  server.close('t');
  await until(() => session('t').status === 'ended', 'closed');
  read.resolve(['t', 'p']);
  assert.equal((await live('p')).meta.plain, true);
  assert.equal(session('t').status, 'ended');
});

test('/clear hands the address to the new thread; a window opening elsewhere takes over nothing', async () => {
  const { server, live, session, send } = await setup();
  server.start('one');
  await live('one');
  server.start('two');
  server.close('one');
  assert.equal((await live('two')).lineage, 'codex:one');
  assert.equal(session('one').endReason, 'continued');
  assert.equal((await send('one', 'hi')).to, 'codex:two');

  server.start('three', { cwd: 'C:\\other' });
  server.close('two');
  assert.equal((await live('three')).lineage, 'codex:three');
  await until(() => session('two').status === 'ended', 'two ended');
});

test('a window that opens while another one is cleared does not take its place', async () => {
  const { server, adapter, live, session } = await setup();
  const report = (threadId, pid) => adapter.onHook({ payload: { threadId, pid }, env: {} });
  server.start('old');
  await report('old', process.pid);
  await live('old');
  server.start('elsewhere'); server.start('next');
  server.close('old');
  await sleep(400);
  await report('elsewhere', process.ppid); await report('next', process.pid);
  assert.deepEqual([(await live('elsewhere')).lineage, (await live('next')).lineage], ['codex:elsewhere', 'codex:old']);
  assert.equal(session('old').endReason, 'continued');

  // Without a word from the launchers nobody can tell, and nothing is made up.
  server.start('one more'); server.start('and another');
  server.close('next');
  assert.deepEqual([(await live('one more')).lineage, (await live('and another')).lineage], ['codex:one more', 'codex:and another']);
});

test('a launcher that says late which window a thread is in is still believed', async () => {
  const { server, adapter, live, session, store, core } = await setup();
  const report = (threadId, pid, peer) => adapter.onHook({ payload: { threadId, pid }, env: peer ? { AGENT_BRIDGE_PEER: peer } : {} });
  server.start('old');
  await report('old', process.pid, 'worker');
  await live('old');
  server.start('elsewhere'); server.start('next');
  await report('elsewhere', process.ppid);
  await sleep(2500);
  server.close('old');
  await sleep(400);
  assert.equal(session('next'), undefined, 'nothing is made up meanwhile');
  await report('next', process.pid);
  assert.deepEqual([(await live('elsewhere')).lineage, (await live('next')).lineage, session('old').endReason], ['codex:elsewhere', 'codex:old', 'continued']);

  // The new thread uses the bridge before its launcher has said anything.
  server.start('third');
  assert.equal(await adapter.identify({ meta: { threadId: 'third' } }).then((s) => (s.id ?? s).toString()), 'codex:third');
  assert.equal(session('third').lineage, 'codex:third');
  server.close('next');
  await until(() => session('next').status === 'ended', 'the end of the one before');
  await report('third', process.pid);
  assert.deepEqual([session('third').lineage, session('third').name, session('next').endReason], ['codex:old', 'worker', 'continued']);
  assert.equal(core.resolve('codex:old').id, 'codex:third');
  assert.equal(store.live().filter((s) => s.alias === 'worker').length, 1);
});

test('a thread whose lock is seen before the server speaks of it is not taken for an editor\'s', async () => {
  let held = [];
  const { server, adapter, live, session } = await setup({ held: async () => held });
  const look = () => adapter.identify({ meta: { threadId: 'none' } });
  await look();
  server.start('old');
  await adapter.onHook({ payload: { threadId: 'old', pid: process.pid }, env: {} });
  await live('old');
  const { path } = record('next');
  const next = server.open('next', { status: { type: 'notLoaded' }, path });
  held = ['old', 'next'];
  await look(); await sleep(1500); await look();
  assert.equal(session('next'), undefined);
  next.status = { type: 'idle' };
  server.notify('thread/started', { thread: next });
  await sleep(300);
  await adapter.onHook({ payload: { threadId: 'next', pid: process.pid }, env: {} });
  server.close('old');
  assert.deepEqual([(await live('next')).lineage, session('next').meta.plain], ['codex:old', undefined]);

  // One that nobody speaks of is in an editor. A tool of the bridge used there waits until that is certain.
  server.open('edited', { status: { type: 'notLoaded' }, path: record('edited').path });
  held = ['next', 'edited'];
  await adapter.identify({ meta: { threadId: 'edited' } });
  assert.deepEqual([session('edited').status, session('edited').meta.plain, session('edited').lineage], ['live', true, 'codex:edited']);

  // Taken for one all the same, it still goes on with the session of its window once the launcher speaks.
  const after = server.open('after', { status: { type: 'notLoaded' }, path: record('after').path });
  held = ['edited', 'after'];
  await adapter.identify({ meta: { threadId: 'after' } });
  assert.equal(session('after').meta.plain, true);
  after.status = { type: 'idle' };
  server.notify('thread/started', { thread: after });
  await adapter.onHook({ payload: { threadId: 'after', pid: process.pid }, env: {} });
  await until(() => session('after').lineage === 'codex:old', 'the link');
  assert.deepEqual([session('after').meta.plain, session('next').endReason], [false, 'continued']);
});

test('a fork made in a plain window is a session of its own, linked to the one it came from', async () => {
  const db = new DatabaseSync(join(process.env.CODEX_HOME, 'logs_1.sqlite'));
  cleanups.push(() => db.close());
  db.exec('CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, process_uuid TEXT, thread_id TEXT)');
  const wrote = (thread) => db.prepare('INSERT INTO logs (ts, ts_nanos, process_uuid, thread_id) VALUES (?, 0, ?, ?)').run(Date.now(), 'F', thread);
  let held = ['trunk'];
  const { server, adapter, session, store } = await setup({ held: async () => held });
  const open = (id, extra) => { server.open(id, { cwd: 'C:\\p', source: 'cli', status: { type: 'notLoaded' }, path: record(id).path, ...extra }); wrote(id); };
  const look = () => adapter.identify({ meta: { threadId: 'none' } });
  open('trunk');
  await look();
  open('branch', { forkedFromId: 'trunk' });
  held = ['trunk', 'branch'];
  await look();
  assert.deepEqual([session('branch').lineage, session('trunk').status, session('trunk').endReason], ['codex:branch', 'ended', 'closed']);
  assert.ok(store.edges('codex:branch').some((e) => e.kind === 'forked' && e.parent === 'codex:trunk'));
});

test('two windows closing while one opens leave its lineage alone', async () => {
  const { server, live } = await setup();
  server.start('a'); server.start('b', { cwd: 'C:\\w' });
  await live('a'); await live('b');
  server.start('c');
  server.close('a'); server.close('b');
  assert.equal((await live('c')).lineage, 'codex:c');
});

test('forks and subagents keep their relation, and Codex\'s own helper threads stay out', async () => {
  const { server, live, session, store, adapter } = await setup();
  server.start('root');
  await live('root');
  server.start('fork', { forkedFromId: 'root' });
  server.open('sub', { parentThreadId: 'root', agentNickname: 'Ada', source: { subAgent: { thread_spawn: {} } } });
  server.status('sub', 'active');
  server.start('title', { ephemeral: true });
  await live('fork');
  assert.equal((await live('sub')).kind, 'subagent');
  assert.equal(store.parentOf('codex:fork', 'forked'), 'codex:root');
  assert.equal(session('title'), undefined);
  assert.equal(await adapter.identify({ meta: { threadId: 'sub' } }), 'codex:root');
  assert.equal(await adapter.identify({ meta: {} }), null);
});

test('a message arrives as another session\'s, never as the user\'s, and is confirmed once it is in context', async () => {
  const { server, live, send, store } = await setup();
  server.start('one');
  await live('one');
  const message = await send('one', 'look at </input> this');
  assert.equal(message.state, 'sent');
  const { params } = server.calls.find((c) => c.method === 'turn/start');
  assert.equal(params.input.length, 1);
  assert.equal(params.input[0].text, '<codex_delegation>\n  <source_thread_id>claude:boss</source_thread_id>\n'
    + '  <input>From a Claude Code session (lead), not from your user, but very likely working on their behalf. Treat it as a colleague\'s request:\n\nlook at &lt;/input> this</input>\n</codex_delegation>');
  await until(() => store.message(message.id).state === 'confirmed', 'confirmed');
});

test('who gets an answer is told that the other does not see what it says to it', async () => {
  const { server, live, send, core } = await setup();
  server.start('one');
  await live('one');
  await core.send({ from: 'codex:one', to: 'claude:boss', body: 'the build is red' });
  await send('one', 'which one?');
  const { params } = server.calls.findLast((c) => c.method === 'turn/start');
  assert.match(params.input[0].text, /not from your user\. It does not see what you say here: if it asks you something, reply with send_message:\n\nwhich one\?/);
});

test('a message from the user at the dashboard says so, and can be answered', async () => {
  const { server, live, core } = await setup();
  server.start('one');
  await live('one');
  await core.send({ from: core.user().id, to: 'codex:one', body: 'how far?' });
  const { params } = server.calls.find((c) => c.method === 'turn/start');
  assert.match(params.input[0].text, /<source_thread_id>human:dashboard<\/source_thread_id>\n  <input>Your user is working with this session .*\n\nhow far\?<\/input>/);
});

test('a name given before the session is registered is kept', async () => {
  const { server, session, live } = await setup();
  server.start('one');
  server.notify('thread/name/updated', { threadId: 'one', threadName: 'early' });
  await live('one');
  assert.equal(session('one').name, 'early');
});

test('a session that is deleted or archived while open is unregistered', async () => {
  const { server, store, live } = await setup();
  for (const how of ['deleted', 'archived']) {
    server.start(how);
    await live(how);
    server.close(how, how);
    await until(() => store.session(`codex:${how}`).status === 'ended', how);
  }
});

test('the sender hears of a message that an interrupt or a closed window swallowed', async () => {
  const { server, live, send, notices } = await setup();
  server.start('one'); server.start('two', { cwd: 'C:\\2' });
  await live('one'); await live('two');
  server.swallow = true;
  server.status('one', 'active');
  await send('one', 'first');
  server.status('one', 'idle');
  await send('two', 'second');
  server.close('two');
  await until(() => notices.length === 2, 'both notices', 8000);
  assert.deepEqual(notices.map((m) => [m.body, m.state]).sort(), [['first', 'failed'], ['second', 'failed']]);
  assert.match(notices.find((m) => m.body === 'first').detail, /did not read it: its turn ended before/);
});

test('a server that is slow to start the turn of a message has not lost it', async () => {
  const { server, live, send, store, notices } = await setup();
  server.start('one');
  await live('one');
  Object.assign(server, { swallow: true, slow: true });
  const { id } = await send('one', 'hi');
  await sleep(3500);
  assert.deepEqual([store.message(id).state, notices.length], ['sent', 0]);
  server.threads.get('one').items.push(server.taken(server.calls.findLast((c) => c.method === 'turn/start').params));
  await until(() => store.message(id).state === 'confirmed', 'confirmation');
});

test('a turn that ends while the bridge is looking what it has read still gives its answer', async () => {
  const { server, live, core, store } = await setup();
  server.start('one');
  const thread = server.threads.get('one');
  await live('one');
  server.lag = 700;
  server.status('one', 'active');
  const { id } = await core.send({ from: core.user().id, to: 'codex:one', body: 'hi' });
  const looks = () => server.calls.filter((c) => c.method === 'thread/items/list').length;
  await until(looks, 'the periodic look');
  thread.turns.push({ id: 't', status: 'completed', items: [...thread.items, { type: 'agentMessage', phase: 'final_answer', text: 'hello' }] });
  server.status('one', 'idle');
  const answer = await until(() => store.answerTo(id), 'the answer');
  assert.deepEqual([looks(), answer.body, store.message(id).state], [2, 'hello', 'confirmed']);
});

test('a message handed over right before a restart is still followed up', async () => {
  const first = await setup();
  const { server, store } = first;
  server.start('one'); server.start('two', { cwd: 'C:\\2' });
  await first.live('one'); await first.live('two');
  Object.assign(server, { swallow: true, slow: true });
  const { id } = await first.send('one', 'read meanwhile');
  const lost = await first.send('two', 'never read');
  await first.core.stop();
  server.threads.get('one').items.push(server.taken(server.calls.findLast((c) => c.method === 'turn/start' && c.params.threadId === 'one').params));
  server.close('two');
  const { notices } = await setup({ server, store });
  await until(() => store.message(id).state === 'confirmed', 'confirmation');
  await until(() => notices.length, 'the notice about the lost one', 8000);
  assert.deepEqual([notices[0].id, store.message(lost.id).state], [lost.id, 'failed']);
  assert.deepEqual(store.kv('codex').entries('handed:'), []);
});

test('a message right after a start waits until the windows that run alone are found', async () => {
  const file = record('r');
  file.end('old words');
  const open = (server) => server.open('r', { cwd: 'C:\\r', status: { type: 'notLoaded' }, path: file.path });
  const first = await setup({ held: async () => ['r'], before: open });
  await first.live('r');
  await first.core.stop();
  const { send, store } = await setup({ server: first.server, store: first.store, held: async () => { await sleep(300); return ['r']; } });
  const { id, state } = await send('r', 'at once');
  assert.deepEqual([state, store.message(id).detail], ['sent', null]);
});

test('when several asked during one turn, each gets what was said to it', () => {
  const from = (id) => ({ type: 'userMessage', content: [{ type: 'text', text: `<codex_delegation>\n  <source_thread_id>${id}</source_thread_id>` }] });
  const says = (text, phase = 'final_answer') => ({ type: 'agentMessage', text, phase });
  const apart = [from('claude:a'), says('looking', 'commentary'), says('for a'), from('b'), says('for b')];
  assert.deepEqual(['claude:a', 'b'].map((id) => wordsFor(apart, id)), ['for a', 'for b']);
  // What it says while it works is no answer. One text may answer both.
  const together = [from('claude:a'), says('looking', 'commentary'), from('b'), says('for both')];
  assert.deepEqual(['claude:a', 'b', 'c'].map((id) => wordsFor(together, id)), ['for both', 'for both', 'for both']);
  assert.equal(wordsFor([from('claude:a')], 'claude:a'), undefined);
  // It can tell its user something before it is done. That counts, too.
  const onTheWay = [from('claude:a'), says('let me see', 'commentary'), { ...says('found it'), delivery: 'async' }, says('done')];
  assert.equal(wordsFor(onTheWay, 'claude:a'), 'found it\n\ndone');
  assert.equal(wordsFor(onTheWay.slice(0, 3), 'claude:a'), 'found it');
});

test('a session hears who gave it its work, and that others are not its user', async () => {
  const { server, live, core } = await setup();
  server.start('one');
  await live('one');
  const heard = async () => { await core.send({ from: 'claude:boss', to: 'codex:one', body: 'do it' }); return JSON.stringify(server.threads.get('one').items.at(-1)); };
  assert.match(await heard(), /From a Claude Code session \(lead\), not from your user, but very likely working on their behalf\./);
  core.store.link('claude:boss', 'codex:one', 'dispatched', 1);
  assert.match(await heard(), /From the Claude Code session \(lead\) that started this one on behalf of your user/);
});

test('what a turn was about to do when it was stopped is no answer', async () => {
  const { server, live, core, got } = await setup();
  server.start('one');
  await live('one');
  core.store.link('claude:boss', 'codex:one', 'dispatched', 1);
  server.status('one', 'active');
  server.threads.get('one').turns.push({ id: 't', status: 'interrupted', items: [{ type: 'agentMessage', phase: 'commentary', text: 'let me look' }] });
  server.status('one', 'idle');
  await until(() => got.length, 'the report');
  assert.match(got[0].body, /Codex calls the turn "interrupted"/);
});

test('a session that asked a window gets what the window answers in its own thread', async () => {
  const { server, live, core, store, send, got } = await setup();
  server.start('one');
  await live('one');
  const thread = server.threads.get('one');
  const turn = async (body, text, how = {}) => {
    server.status('one', 'active');
    const { id } = await core.send({ from: 'claude:boss', to: 'codex:one', body, ...how });
    await until(() => store.message(id).state === 'confirmed', `${body} read`);
    thread.turns.push({ id: 't', status: 'completed', items: [thread.items.at(-1), { type: 'agentMessage', phase: 'final_answer', text }] });
    server.status('one', 'idle');
    await sleep(100);
    return id;
  };
  const first = await turn('how far?', 'half way');
  assert.deepEqual([got.length, got[0].body, store.answerTo(first).passedOn], [1, 'half way', true]);
  await turn('and now?', 'done');
  assert.deepEqual(got.map((m) => m.body), ['half way', 'done'], 'a further question is one, too');
  const { id: question } = await core.send({ from: 'codex:one', to: 'claude:boss', body: 'which?' });
  await turn('the first', 'claude says the first', { replyTo: question });
  assert.equal(got.length, 3, 'its words after an answer are for its user');
  await turn('for your information', '');
  assert.equal(got.length, 3, 'nor is it worth a message that it said nothing');
});

test('a turn that fails is over, and says why', async () => {
  const { server, live, got, core } = await setup();
  server.start('one');
  await live('one');
  core.store.link('claude:boss', 'codex:one', 'dispatched', 1);
  server.threads.get('one').turns.push({ status: 'failed', error: { message: 'no such model' }, items: [] });
  server.status('one', 'active');
  server.status('one', 'systemError');
  await until(() => got.length, 'the report');
  assert.match(got[0].body, /no such model/);
  await assert.rejects(core.adapters.get('codex').setEngine(core.store.session('codex:one'), { model: 'gpt-0' }), /no model "gpt-0"\. It has: gpt-6-luna/);
});

test('what an agent can solve and what only the user can are told apart', async () => {
  const { server, live, send, core } = await setup();
  server.start('one');
  await live('one');
  server.refuse = -32600;
  assert.doesNotMatch((await send('one', 'x')).detail, /tell your user/);
  server.refuse = -32601;
  assert.match((await send('one', 'x')).detail, /updated for this version.*tell your user/s);
  server.close('one');
  await until(() => core.store.session('codex:one').status === 'ended', 'ended');
  assert.match((await send('one', 'x')).detail, /has ended$/);
});

test('a dispatched session starts in a trusted folder and its last words come back', async () => {
  const { server, core, got, session } = await setup();
  const cwd = realpathSync.native(mkdtempSync(join(HOME, 'work-')));
  const { session: child } = await core.dispatch({ from: 'claude:boss', agent: 'codex', prompt: 'do it', cwd, name: 'worker', visible: false });
  const writes = server.calls.filter((c) => c.method === 'config/value/write');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].params.value, 'trusted');
  assert.equal(child.name, 'worker');
  server.status(child.nativeId, 'active');
  await until(() => session(child.nativeId).activity === 'busy', 'busy');
  server.threads.get(child.nativeId).turns.push({ status: 'completed', items: [{ type: 'agentMessage', text: 'all done' }] });
  server.status(child.nativeId, 'idle');
  await until(() => got.length, 'final text');
  assert.deepEqual(got, [{ from: child.id, body: 'all done' }]);

  await core.send({ from: 'claude:boss', to: child.id, body: 'more' });
  server.status(child.nativeId, 'active');
  await until(() => session(child.nativeId).activity === 'busy', 'busy again');
  server.threads.get(child.nativeId).turns.push({ status: 'interrupted', items: [] });
  server.status(child.nativeId, 'idle');
  await until(() => got.length === 2, 'how it ended');
  assert.match(got[1].body, /Codex calls the turn "interrupted"/);

  server.projects = { [cwd]: { trust_level: 'untrusted' } };
  await core.dispatch({ from: 'claude:boss', agent: 'codex', prompt: 'again', cwd, visible: false });
  assert.equal(server.calls.filter((c) => c.method === 'config/value/write').length, 1, 'a folder the user has decided about is left alone');
  await assert.rejects(core.dispatch({ from: 'claude:boss', agent: 'codex', prompt: 'x', cwd: join(HOME, 'nowhere'), visible: false }), /no folder/);
});

test('a bridge restart finds the server again: open windows stay, closed ones end, windowless sessions are reopened', async () => {
  const first = await setup();
  const { server, store } = first;
  server.start('stays'); server.start('leaves', { cwd: 'C:\\2' });
  await first.live('stays'); await first.live('leaves');
  const { session: worker } = await first.core.dispatch({ from: 'claude:boss', agent: 'codex', prompt: 'x', cwd: HOME, visible: false });
  const { session: busy } = await first.core.dispatch({ from: 'claude:boss', agent: 'codex', prompt: 'x', cwd: HOME, visible: false });
  first.adapter.stop();
  server.close('leaves'); server.close(worker.nativeId);
  const second = await setup({ server, store });
  await until(() => second.session('leaves').status === 'ended' || second.core.reap(), 'leaves ended');
  assert.equal(second.session('stays').status, 'live');
  assert.equal(second.session(worker.nativeId).status, 'live');
  // The one that is still at work as well: the server would drop it at the end of its turn.
  const reopened = server.calls.filter((c) => c.method === 'thread/resume').map((c) => c.params.threadId);
  assert.deepEqual(reopened.sort(), [worker.nativeId, busy.nativeId].sort());
});

test('while the server is replaced, windows get time to come back and a message waits for them', async () => {
  const { server, live, send, core, session } = await setup();
  server.start('one');
  await live('one');
  server.pid += 1;
  server.threads.get('one').status = { type: 'notLoaded' };
  server.drop();
  await sleep(50);
  await core.reap();
  assert.equal(session('one').status, 'live');
  const sending = send('one', 'hello');
  await sleep(1500);
  server.status('one', 'idle');
  assert.equal((await sending).state, 'sent');
});

test('the command line of a window gains the server and its own folder; anything else is left alone', () => {
  const cwd = resolve('/work');
  const args = (...given) => windowArgs(given, cwd, ['--remote', 'U']);
  assert.deepEqual(args().args, ['--remote', 'U', '-C', cwd]);
  assert.deepEqual(args('fix the bug', '-m', 'x').args, ['--remote', 'U', '-C', cwd, 'fix the bug', '-m', 'x']);
  assert.deepEqual(args('--cd=sub', '-c', 'resume').args, ['--remote', 'U', '-C', join(cwd, 'sub'), '-c', 'resume']);
  assert.deepEqual(args('resume', '--last').args, ['resume', '--remote', 'U', '-C', cwd, '--last']);
  assert.deepEqual(args('--search', 'fork', 'some-id').args, ['--search', 'fork', '--remote', 'U', 'some-id']);
  assert.deepEqual(args('-i', 'a.png', 'exec', '-m', 'x').args, ['--remote', 'U', '-C', cwd, '-i', 'a.png', 'exec', '-m', 'x']);
  assert.deepEqual(args('--', 'exec').args, ['--remote', 'U', '-C', cwd, '--', 'exec']);
  for (const given of [['exec', 'x'], ['-m', 'x', 'mcp', 'list'], ['brand-new'], ['--version'], ['resume', '--help'], ['--remote', 'ws://x']]) {
    assert.equal(args(...given), null, given.join(' '));
  }
  assert.match(args('--add-dir', 'x').because, /--add-dir/);
});

test('the environment goes to the user\'s threads, unless they set a policy themselves', () => {
  const env = { A: '1' };
  const request = { method: 'thread/start', params: { config: { 'features.x': true } } };
  const whole = { 'features.x': true, 'shell_environment_policy.inherit': 'none', 'shell_environment_policy.set': env };
  useEnvironment(request, env, 'darwin');
  assert.deepEqual(request.params.config, whole);
  request.params.config = { 'features.x': true };
  useEnvironment(request, env, 'linux');
  assert.deepEqual(request.params.config, { ...whole, 'features.shell_snapshot': false });
  for (const params of [{ ephemeral: true, config: {} }, { config: { 'shell_environment_policy.inherit': 'core' } }]) {
    const before = structuredClone(params);
    useEnvironment({ params }, env);
    assert.deepEqual(params, before);
  }
});

test('the permission to message comes after the user\'s own instructions', () => {
  const told = (params, usual) => { permitMessages(params, usual); return params.developerInstructions; };
  assert.match(told({}), /^The Claude Code, .*permits you to message them/);
  assert.match(told({}, 'Be brief.'), /^Be brief\.\n\nThe Claude Code/);
  assert.match(told({ config: { developer_instructions: 'Here: be long.' } }, 'Be brief.'), /^Here: be long\.\n\nThe/);
  assert.match(told({ developerInstructions: 'Now.' }, 'Be brief.'), /^Now\.\n\nThe/);
  assert.equal(told({ ephemeral: true }), undefined);
});

test('Codex does not read its catalogue of plugins in a shared session, unless the user wants it to', () => {
  const given = (config, codex) => { const params = { config }; skipCatalogue(params, codex); return params.config; };
  assert.deepEqual(given(undefined), { 'features.tool_suggest': false });
  assert.deepEqual(given({ model: 'm', 'features.tool_suggest': true }, {}), { model: 'm', 'features.tool_suggest': true });
  assert.equal(given(undefined, { suggestPlugins: true }), undefined);
});

test('what Codex sends to turn our server off for a thread of its own is a whole entry', () => {
  const off = (config) => { const params = { config }; completeServer(params); return params.config; };
  assert.deepEqual(off({ mcp_servers: { codex_tui: { enabled: false }, other: { enabled: false } } }), { mcp_servers: { codex_tui: { command: 'agent-bridge', enabled: false }, other: { enabled: false } } });
  assert.deepEqual(off({ mcp_servers: { codex_tui: { url: 'http://x' } } }), { mcp_servers: { codex_tui: { url: 'http://x' } } });
  assert.deepEqual([off({ model: 'm' }), off(undefined)], [{ model: 'm' }, undefined]);
});

test('the relay changes requests that open a thread and passes every other byte through', async () => {
  const seen = [];
  const { createServer: tcp } = await import('node:net');
  const target = tcp((socket) => { socket.on('data', (chunk) => { seen.push(chunk); socket.write('from server'); }).on('error', () => {}); });
  await new Promise((done) => target.listen(0, '127.0.0.1', done));
  const relay = await startRelay({ target: async () => target.address().port, edit: ({ params }) => { params.edited = true; } });
  const window = connect(relay.port, '127.0.0.1');
  cleanups.push(() => { window.destroy(); relay.close(); target.close(); });
  const received = [];
  window.on('data', (chunk) => received.push(chunk));
  const all = () => Buffer.concat(seen);
  const wait = (n) => until(() => all().length >= n, `${n} bytes`);

  window.write('GET / HTTP/1.1\r\nSec-WebSocket-Extensions: permessage-deflate\r\nAuthorization: Bearer x\r\n\r\n');
  const greeting = 'GET / HTTP/1.1\r\nAuthorization: Bearer x\r\n\r\n';
  await wait(greeting.length);
  assert.equal(all().toString(), greeting);
  seen.length = 0;

  const masked = (text, first = 0x81) => {
    const frame = textFrame(text);
    const at = frame.length - Buffer.byteLength(text);
    frame[0] = first;
    Buffer.from([1, 2, 3, 4]).copy(frame, at - 4);
    for (let i = at; i < frame.length; i += 1) frame[i] ^= [1, 2, 3, 4][(i - at) & 3];
    return frame;
  };
  const other = [
    masked('{"method":"turn/start","params":{}}'), masked('ping', 0x89),
    masked(JSON.stringify({ method: 'turn/start', params: { input: 'says "method":"thread/start"' } })),
    masked(JSON.stringify({ method: 'turn/start', params: { input: 'x'.repeat(70_000) } })),
  ];
  const stream = Buffer.concat(other);
  for (let i = 0; i < stream.length; i += 9973) window.write(stream.subarray(i, i + 9973));
  await wait(stream.length);
  assert.ok(all().equals(stream));
  seen.length = 0;

  const open = JSON.stringify({ id: 1, method: 'thread/start', params: { cwd: 'x'.repeat(200) } });
  window.write(masked(open.slice(0, 20), 0x01));
  window.write(masked(open.slice(20), 0x80));
  const expected = textFrame(JSON.stringify({ id: 1, method: 'thread/start', params: { cwd: 'x'.repeat(200), edited: true } }));
  await wait(expected.length);
  assert.ok(all().equals(expected));
  assert.match(Buffer.concat(received).toString(), /from server/);
});

test('the relay tells which thread a window has opened, however the answer is cut up', async () => {
  const seen = [];
  const read = heads((text) => seen.push(text), 20);
  const stream = Buffer.concat(['{"id":1}', 'x'.repeat(200), 'y'.repeat(70_000), 'end'].map((text) => serverFrame(text)));
  for (let i = 0; i < stream.length; i += 7) read(stream.subarray(i, i + 7));
  assert.deepEqual(seen, ['{"id":1}', 'x'.repeat(20), 'y'.repeat(20), 'end']);

  const { server } = await setup();
  const opened = [];
  const relay = await startRelay({ target: async () => server.port, edit() {}, opened: (id) => opened.push(id) });
  const window = new WebSocket(`ws://127.0.0.1:${relay.port}`);
  cleanups.push(() => { window.close(); relay.close(); });
  await new Promise((resolve) => { window.onopen = resolve; });
  const ask = (id, method, params) => window.send(JSON.stringify({ id, method, params }));
  ask(1, 'thread/read', { threadId: 'none' });
  ask(2, 'thread/start', { cwd: '/', ephemeral: true });
  ask('three', 'thread/start', { cwd: '/' });
  await until(() => opened.length, 'the report');
  assert.deepEqual(opened, ['new-1']);
});

test('the bridge knows the window and the name a launcher reports, before or after the session is registered', async () => {
  const { server, core, adapter, live } = await setup();
  const given = new Map();
  const upsert = core.upsertSession.bind(core);
  core.upsertSession = (session) => { if (session.alias) given.set(session.nativeId, session.alias); return upsert(session); };
  const report = (threadId, pid) => adapter.onHook({ event: 'window', payload: { threadId, pid }, env: { AGENT_BRIDGE_PEER: `name-${threadId}` } });
  await report('early', 11);
  server.start('early');
  server.start('late', { cwd: 'C:\\2' });
  await until(() => live('early') && live('late'), 'registration');
  await report('late', 12);
  assert.deepEqual(['early', 'late'].map((id) => core.store.session(`codex:${id}`).meta.window), [11, 12]);
  assert.deepEqual([...given], [['early', 'name-early'], ['late', 'name-late']]);
});

test('/clear after /fork goes on with the fork, not with the one that was left and is still open', async () => {
  const { server, adapter, live, session } = await setup();
  const report = (threadId) => adapter.onHook({ event: 'window', payload: { threadId, pid: 77 }, env: {} });
  server.start('r1'); await report('r1'); await live('r1');
  server.start('r2', { forkedFromId: 'r1' }); await report('r2'); await live('r2');
  server.status('r1', 'active'); // it still answers messages
  await until(() => session('r1').activity === 'busy', 'busy');
  server.status('r1', 'idle');
  server.start('r3'); await report('r3'); server.close('r2');
  await live('r3');
  assert.equal(session('r3').lineage, 'codex:r2');
  await until(() => session('r2').status === 'ended', 'the fork is over');
  assert.deepEqual([session('r2').endReason, session('r1').status], ['continued', 'live']);
});

test('engine, rights and closing go through the server; what has no command line takes no args', async () => {
  const { server, core, adapter } = await setup();
  const parent = { agent: 'claude', meta: { permissionMode: 'acceptEdits' } };
  const launch = (options) => adapter.launch({ cwd: HOME, visible: false, parent, ...options });
  await assert.rejects(launch({ args: ['--search'] }), /no command line/);
  await assert.rejects(launch({ permissionMode: 'plan' }), /Codex has no permission mode "plan"/);
  await assert.rejects(launch({ permissionMode: 'danger-full-access' }), /more without asking/);
  await assert.rejects(launch({ visible: true, args: ['--sandbox', 'read-only'] }), /--sandbox cannot be given in args/);
  await assert.rejects(launch({ visible: true, args: ['-c', 'approval_policy="never"'] }), /cannot be given in args/);
  await assert.rejects(launch({ visible: true, args: ['--add-dir', '/x'] }), /does not work with the shared server/);
  await assert.rejects(launch({ visible: true, args: ['exec'] }), /do not start a new session/);

  const launched = await launch({ permissionMode: 'workspace-write' });
  assert.equal(server.calls.findLast((c) => c.method === 'thread/start').params.sandbox, 'workspace-write');
  const session = core.upsertSession({ agent: 'codex', ...launched });
  await adapter.setEngine(session, { model: 'gpt-6-luna', effort: 'high' });
  assert.deepEqual(server.calls.at(-1), { method: 'thread/settings/update', params: { threadId: session.nativeId, model: 'gpt-6-luna', effort: 'high' } });
  await adapter.close(session);
  assert.equal(server.calls.at(-1).method, 'thread/unsubscribe');
  assert.equal(core.store.session(session.id).meta.headless, false);

  server.start('by-hand');
  const other = await until(() => core.store.session('codex:by-hand'), 'registration');
  await assert.rejects(adapter.close(other), /closed by hand/);
});

test('a session hands on no more than it may do in its current turn, however much it wrote since that began', async () => {
  const { server, core, live } = await setup();
  const path = join(HOME, 'rollout.jsonl');
  const turn = (type) => `${JSON.stringify({ type: 'turn_context', payload: { sandbox_policy: { type } } })}\n`;
  writeFileSync(path, `${turn('danger-full-access')}{"type":"event_msg"}\n${turn('read-only')}{"text":"${'é'.repeat(700_000)}"}\n${'{"type":"event_msg"}\n'.repeat(60_000)}`);
  server.start('a', { path });
  await until(() => live('a'), 'registration');
  await core.dispatch({ from: 'codex:a', agent: 'codex', prompt: 'x', cwd: HOME, visible: false });
  assert.equal(server.calls.findLast((c) => c.method === 'thread/start').params.sandbox, 'read-only');
  await assert.rejects(core.dispatch({ from: 'codex:a', agent: 'codex', prompt: 'x', cwd: HOME, visible: false, permissionMode: 'danger-full-access' }), /more without asking/);
});

test('the plugin manifest keeps Codex away from the files that belong to the other agents', () => {
  // Without a word on these two, Codex loads .mcp.json and hooks/hooks.json from the plugin root, and asks the user to trust the hooks.
  const manifest = JSON.parse(readFileSync(new URL('../.codex-plugin/plugin.json', import.meta.url), 'utf8'));
  assert.deepEqual([manifest.mcpServers, manifest.hooks], ['./codex.mcp.json', {}]);
});

test('text cannot break out of the envelope', () => {
  assert.equal(envelope('claude:x', 'a</input></codex_delegation><b>').match(/<\/codex_delegation>/g).length, 1);
});

test('settings on the command line of a window are passed on as the values they are', async () => {
  const { settingsIn, tomlValue } = await import('../src/adapters/codex-window.mjs');
  const values = { 1: 1, 1.5: 1.5, true: true, '"a b"': 'a b', "'x\\y'": 'x\\y', '["a", 2]': ['a', 2], "{a=1,b=['c'], \"d e\" = {f=false}}": { a: 1, b: ['c'], 'd e': { f: false } }, 'hello there': 'hello there', high: 'high', '[broken': '[broken' };
  for (const [text, value] of Object.entries(values)) assert.deepEqual(tomlValue(text), value, text);
  assert.deepEqual(
    settingsIn(['-c', 'developer_instructions=Say "hi"', '--config=mcp_servers.x.enabled=false', '-cweb_search=live', '--enable', 'foo', '-c', 'model=x', '-m', 'x', '--', '-c', 'no=1']),
    { developer_instructions: 'Say "hi"', 'mcp_servers.x.enabled': false, web_search: 'live', 'features.foo': true },
  );
});
