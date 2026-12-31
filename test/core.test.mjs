import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { BridgeError, Core, NeedsUser } from '../src/core.mjs';
import { Store } from '../src/store.mjs';
import { tools, toolsFor } from '../src/tools.mjs';

function setup({ store = new Store(':memory:') } = {}) {
  const core = new Core({ store, syncDelay: 0 });
  const fakes = {};
  for (const agent of ['claude', 'codex']) {
    const fake = {
      agent, delivered: [], notices: [], avatars: [], launched: [], gone: new Set(), result: { state: 'sent' },
      async deliver(session, message, sender) {
        await sleep(message.body.startsWith('slow') ? 20 : 0);
        if (fake.result instanceof Error) throw fake.result;
        fake.delivered.push({ to: session.id, from: sender.id, body: message.body });
        return fake.result;
      },
      check: async (s) => (fake.gone.has(s.id) ? { alive: false } : fake.seen ?? { alive: null }),
      syncAvatars: async (foreign) => { fake.avatars = foreign.map((s) => s.id).sort(); },
      notify: async (session, { message }) => { fake.notices.push({ to: session.id, state: message.state }); },
      launch: async (options) => { fake.launched.push(options); return { nativeId: `child${fake.launched.length}` }; },
      interrupt: async () => {},
    };
    core.register(fake);
    fakes[agent] = fake;
  }
  const add = (agent, nativeId, extra = {}) => core.upsertSession({ agent, nativeId, ...extra });
  return { core, store, add, ...fakes };
}

test('a message goes to the recipient and records its state', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  const message = await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: 'hi' });
  assert.equal(message.state, 'sent');
  assert.deepEqual(codex.delivered, [{ to: 'codex:bbb', from: 'claude:aaa', body: 'hi' }]);
});

test('a new session never inherits mail from a dead one with the same name', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa'); add('codex', 'old', { name: 'worker' });
  codex.result = new Error('unreachable');
  await core.send({ from: 'claude:aaa', to: 'worker', body: 'old task' });
  core.endSession('codex:old', 'gone');
  codex.result = { state: 'sent' };
  add('codex', 'new', { name: 'worker' });
  await sleep(10);
  assert.deepEqual(codex.delivered.filter((d) => d.to === 'codex:new'), []);
  await core.send({ from: 'claude:aaa', to: 'worker', body: 'new task' });
  assert.equal(codex.delivered.at(-1).to, 'codex:new');
});

test('mail follows a window across /clear', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa'); add('codex', 'one', { name: 'w' });
  add('codex', 'two', { continues: 'one' });
  const message = await core.send({ from: 'claude:aaa', to: 'codex:one', body: 'x' });
  assert.equal(message.to, 'codex:two');
  assert.equal(codex.delivered[0].to, 'codex:two');
  assert.equal(core.store.session('codex:one').status, 'ended');
  assert.equal(core.store.session('codex:two').name, 'w');
});

test('the late end of an old session does not touch its successor', () => {
  const { core, add } = setup();
  add('codex', 'one'); add('codex', 'two', { continues: 'one' });
  core.endSession('codex:one', 'SessionEnd');
  assert.equal(core.store.session('codex:two').status, 'live');
});

test('a message that cannot be delivered fails at once and is never tried again', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  codex.result = new Error('app closed');
  assert.equal((await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: '1' })).state, 'failed');
  core.endSession('codex:bbb', 'gone');
  codex.result = { state: 'sent' };
  add('codex', 'bbb');
  await sleep(20);
  assert.deepEqual(codex.delivered, []);
});

test('an agent is told to involve its user only for what it cannot solve', async () => {
  const { core, add, codex, claude } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  const detail = async (error) => { codex.result = error; return (await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: 'x' })).detail; };
  assert.equal(await detail(new BridgeError('it has ended')), 'it has ended');
  assert.match(await detail(new NeedsUser('the App is closed')), /^the App is closed\. .*tell your user/);
  assert.match(await detail(new Error('connect EPIPE')), /^connect EPIPE\. .*tell your user/);
  codex.result = { state: 'sent' };
  const { id } = await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: 'x' });
  core.messageStatus(id, 'held');
  assert.match(core.store.message(id).detail, /tell your user/);
  assert.equal(claude.notices.length, 1);
});

test('concurrent sends keep their order', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  await Promise.all(['slow 1', '2', 'slow 3', '4'].map((body) => core.send({ from: 'claude:aaa', to: 'codex:bbb', body })));
  assert.deepEqual(codex.delivered.map((d) => d.body), ['slow 1', '2', 'slow 3', '4']);
});

test('a failure is returned to the waiting sender and does not block later mail', async () => {
  const { core, add, codex, claude } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  codex.result = new Error('pipe gone');
  const failed = await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: '1' });
  assert.equal(failed.state, 'failed');
  assert.match(failed.detail, /^pipe gone/);
  assert.deepEqual(claude.notices, []);
  codex.result = { state: 'sent' };
  assert.equal((await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: '2' })).state, 'sent');
});

test('a message held after it was sent is reported to the sender', async () => {
  const { core, add, claude } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  const { id } = await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: '1' });
  core.messageStatus(id, 'held', 'needs approval');
  assert.deepEqual(claude.notices, [{ to: 'claude:aaa', state: 'held' }]);
});

test('delivery interrupted by a restart is not repeated', async () => {
  const { store, core, add } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  const { id } = await core.send({ from: 'claude:aaa', to: 'codex:bbb', body: '1' });
  store.setMessage(id, { state: 'sending' }, 1);
  const next = setup({ store });
  await next.core.start();
  assert.equal(store.message(id).state, 'unconfirmed');
  assert.deepEqual(next.codex.delivered, []);
});

test('only a definite answer ends a session', async () => {
  const { core, add, codex } = setup();
  add('codex', 'bbb', { activity: 'busy' }); add('codex', 'ccc');
  codex.gone.add('codex:ccc');
  await core.reap();
  assert.equal(core.store.session('codex:bbb').status, 'live');
  assert.equal(core.store.session('codex:bbb').activity, 'busy');
  assert.equal(core.store.session('codex:ccc').endReason, 'gone');
});

test('each agent gets avatars for exactly the live foreign sessions', async () => {
  const { core, add, claude, codex } = setup();
  add('claude', 'aaa'); add('codex', 'bbb'); add('codex', 'sub', { kind: 'subagent' });
  add('codex', 'plain', { meta: { unreachable: true } });
  await core.sync();
  assert.deepEqual([claude.avatars, codex.avatars], [['codex:bbb'], ['claude:aaa']]);
  core.endSession('codex:bbb', 'exit');
  await core.sync();
  assert.deepEqual(claude.avatars, []);
});

test('dispatch sends the task as a message from the dispatcher', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa', { cwd: 'K:/x' });
  const { session } = await core.dispatch({ from: 'claude:aaa', agent: 'codex', prompt: 'do it' });
  assert.equal(session.cwd, 'K:/x');
  assert.equal(codex.launched[0].parent.id, 'claude:aaa');
  assert.deepEqual(codex.delivered, [{ to: 'codex:child1', from: 'claude:aaa', body: 'do it' }]);
});

test('a dispatched session reports back once per task, and only if it stayed silent', async () => {
  const { core, add, claude } = setup();
  add('claude', 'aaa');
  await core.dispatch({ from: 'claude:aaa', agent: 'codex', prompt: 'do it' });
  await core.turnEnded('codex:child1', { text: 'done' });
  await core.turnEnded('codex:child1', { text: 'done again' });
  assert.deepEqual(claude.delivered.map((d) => d.body), ['done']);
  await core.send({ from: 'claude:aaa', to: 'codex:child1', body: 'more' });
  await core.send({ from: 'codex:child1', to: 'claude:aaa', body: 'my reply' });
  await core.turnEnded('codex:child1', { text: 'final text' });
  assert.deepEqual(claude.delivered.map((d) => d.body), ['done', 'my reply']);
});

test('graph and search find related sessions', async () => {
  const { core, add } = setup();
  add('claude', 'aaa', { name: 'lead', cwd: 'K:\\proj' });
  await core.dispatch({ from: 'claude:aaa', agent: 'codex', prompt: 'fix the zebra bug', name: 'fixer' });
  add('codex', 'other');
  const graph = core.graph('lead', 1);
  assert.deepEqual(graph.nodes.map((n) => n.id).sort(), ['claude:aaa', 'codex:child1']);
  assert.deepEqual(graph.edges.map((e) => e.kind).sort(), ['dispatched', 'messaged']);
  assert.equal(core.store.search({ query: 'zebra' }).length, 2);
  assert.equal(core.store.search({ cwd: 'k:/PROJ' }).length, 2);
  assert.deepEqual(core.store.search({ query: '100%' }), []);
});

test('an ambiguous name is refused with the candidates', async () => {
  const { core, add } = setup();
  add('claude', 'aaa'); add('codex', 'one', { name: 'w' }); add('codex', 'two', { name: 'w' });
  await assert.rejects(core.send({ from: 'claude:aaa', to: 'w', body: 'x' }), /codex:one[\s\S]*codex:two|codex:two[\s\S]*codex:one/);
});

test('list_sessions shows foreign sessions at the address the caller can message', () => {
  const { core, add, claude } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  claude.addressOf = (s) => `native-${s.nativeId}`;
  const list = (caller) => tools.find((t) => t.name === 'list_sessions').run(core, {}, caller);
  assert.match(list('claude:aaa'), /codex:bbb.*address: native-bbb/);
  assert.match(list('claude:aaa'), /claude:aaa.*<- you$/m);
  assert.doesNotMatch(list(null), /address/);
});

test('each agent sees one way to send, under the name it knows', async () => {
  const names = (agent) => toolsFor(agent).map((t) => t.name).filter((n) => n.startsWith('send'));
  assert.deepEqual([names('claude'), names('antigravity'), names('codex')], [['send_message'], ['send_message'], ['send_message_to_thread']]);
  assert.deepEqual(Object.keys(toolsFor('codex')[0]), ['name', 'description', 'inputSchema']);

  const { core, add, claude } = setup();
  add('claude', 'aaa'); add('codex', 'bbb');
  const run = (threadId) => tools.find((t) => t.name === 'send_message_to_thread').run(core, { threadId, prompt: 'hi' }, 'codex:bbb');
  assert.equal(await run('claude:aaa'), '{"threadId":"claude:aaa"}');
  assert.deepEqual(claude.delivered, [{ to: 'claude:aaa', from: 'codex:bbb', body: 'hi' }]);
  claude.result = { state: 'held', detail: 'needs approval' };
  assert.match(await run('claude:aaa'), /Not delivered yet.*needs approval.*tell your user/);
  claude.result = new Error('pipe gone');
  await assert.rejects(run('claude:aaa'), /NOT delivered: pipe gone/);
});

test('dispatch is an error when the new session did not get its task', async () => {
  const { core, add, codex } = setup();
  add('claude', 'aaa');
  codex.result = new Error('pipe gone');
  const dispatch = tools.find((t) => t.name === 'dispatch');
  await assert.rejects(dispatch.run(core, { agent: 'codex', prompt: 'x' }, 'claude:aaa'), /Started codex:child1, but without its task\. NOT delivered: pipe gone\. .*tell your user/);
});
