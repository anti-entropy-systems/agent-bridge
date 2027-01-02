// What the bridge does to sessions it started, with the real Claude Code and Codex. The bridge runs in this process, so that
// the adapters can be called directly. See agents.test.mjs for what else is needed.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { after, afterEach, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { answer, at, cleanUp, endLeads, heard, lead, logs, order, PORT, requests, until } from './setup.mjs';

const { loadConfig, loadToken, logger } = await import('../../src/config.mjs');
const { BridgeError, Core, NeedsUser } = await import('../../src/core.mjs');
const { createHttp } = await import('../../src/daemon.mjs');
const { Store } = await import('../../src/store.mjs');

const log = logger('daemon');
const store = new Store(':memory:');
const core = new Core({ store, log });
const adapters = {};
const http = createHttp({ core, token: loadToken(), log, version: 'test' });
let boss;

before(async () => {
  const config = loadConfig();
  for (const agent of ['claude', 'codex']) {
    const { default: create } = await import(`../../src/adapters/${agent}.mjs`);
    adapters[agent] = create({ core, config, kv: store.kv(agent), log: (level, text, error) => log(level, `${agent}: ${text}`, error) });
    core.register(adapters[agent]);
  }
  await new Promise((resolve) => { http.listen(PORT, '127.0.0.1', resolve); });
  await core.start();
  const claude = lead('boss', { env: { AGENT_BRIDGE_PEER: 'the-boss' }, options: ['--permission-mode', 'acceptEdits'] });
  await claude.say('');
  boss = await until('the boss', () => store.live().find((s) => s.agent === 'claude' && s.meta.permissionMode));
});
afterEach((t) => { if (t.error) console.log(logs()); });
after(async () => { await endLeads(); await core.stop(); http.close(); http.closeAllConnections(); await cleanUp(); });

const live = (session) => store.session(session.id).status === 'live';
/** What core.dispatch does, with everything an adapter takes. */
async function launch(agent, options) {
  const parent = store.session(boss.id);
  const launched = await adapters[agent].launch({ cwd: at('other'), parent, ...options });
  return core.upsertSession({ agent, name: options.name, cwd: at('other'), ...launched, parent: { id: parent.id, kind: 'dispatched' } });
}
/** Give it something to do, and look at the request that `sign` appears in. Ends with the turn: a message would join it, with its engine. */
async function turn(session, orders, sign = orders) {
  await core.send({ from: boss.id, to: session.id, body: orders });
  const request = await heard(session.agent, sign);
  await until(`the end of the turn with ${sign}`, async () => { await sleep(300); return (await adapters[session.agent].check(session)).activity === 'idle'; });
  return JSON.parse(request).body;
}
const say = (session, word) => turn(session, `[[say ${word}]]`, word);

test('the permission mode of the asking session is known, and is the limit', async () => {
  assert.equal(boss.meta.permissionMode, 'acceptEdits');
  await assert.rejects(launch('claude', { visible: false, permissionMode: 'bypassPermissions' }), BridgeError);
  await assert.rejects(launch('codex', { visible: false, permissionMode: 'danger-full-access' }), BridgeError);
  await assert.rejects(launch('codex', { visible: false, args: ['--search'] }), BridgeError);
});

test('Claude without a window can answer its user, in the mode the user has set as the default', async () => {
  const user = core.user();
  const settings = at('claude', 'settings.json');
  const before = existsSync(settings) ? readFileSync(settings, 'utf8') : null;
  const answered = async (name) => {
    const session = await launch('claude', { visible: false, name, parent: user });
    await core.send({ from: user.id, to: session.id, body: order('Bash', { command: `echo x > ${name}` }) });
    await until(`the end of ${name}'s turn`, async () => { await sleep(300); return (await adapters.claude.check(session)).activity === 'idle'; });
    await core.send({ from: user.id, to: session.id, body: order('SendMessage', { to: '$FROM', message: `ANSWER-${name}`, summary: 'answer' }) });
    await until(`the answer of ${name}`, () => store.messages({ lineage: user.lineage, limit: 50 }).some((m) => m.from === session.id && m.body === `ANSWER-${name}`));
    await adapters.claude.close(session);
  };
  try {
    await answered('careful');
    assert.equal(existsSync(at('other', 'careful')), false);
    writeFileSync(settings, JSON.stringify({ ...JSON.parse(before ?? '{}'), permissions: { defaultMode: 'bypassPermissions' }, skipDangerousModePermissionPrompt: true }));
    await answered('trusted');
    assert.equal(existsSync(at('other', 'trusted')), true);
  } finally { if (before === null) rmSync(settings, { force: true }); else writeFileSync(settings, before); }
});

test('Claude without a window: options, a new engine, and closing it in the middle of a turn', async () => {
  const session = await launch('claude', { visible: false, name: 'c1', permissionMode: 'plan', effort: 'low', args: ['--append-system-prompt', 'EXTRA-c1'] });
  const first = await say(session, 'ONE-c1');
  assert.equal(first.output_config.effort, 'low');
  assert.match(JSON.stringify(first.system), /EXTRA-c1/);
  assert.match(JSON.stringify(first.messages), /[Pp]lan mode/);
  await adapters.claude.setEngine(session, { model: 'claude-haiku-5-5', effort: 'high' });
  const second = await say(session, 'TWO-c1');
  assert.deepEqual([second.model, second.output_config.effort], ['claude-haiku-5-5', 'high']);

  // To interrupt an idle session does nothing, not even to what it begins right after. Whoever waits for one that is cut off hears of it.
  const told = () => { const last = store.lastTo(boss.id); return last?.replyTo === asked && last.body; };
  await adapters.claude.interrupt(session);
  const { id: asked } = await core.send({ from: boss.id, to: session.id, body: order('Bash', { command: 'sleep 60', timeout: 90_000 }) });
  await sleep(1500);
  await core.reap(); // what the daemon does by itself: it sees that the session is at work
  await sleep(3500);
  assert.equal(told(), false);
  await adapters.claude.interrupt(session);
  assert.match(await until('word of the interruption', told), /interrupted before it answered/);

  await core.send({ from: boss.id, to: session.id, body: order('Bash', { command: 'sleep 60', timeout: 90_000 }) });
  await sleep(500);
  const before = Date.now();
  await adapters.claude.close(session);
  assert.ok(Date.now() - before < 5000);
  await until('its end', () => !live(session));
});

test('Codex without a window: options, a new engine, and closing it for good', async () => {
  const session = await launch('codex', { visible: false, name: 'x1', permissionMode: 'read-only', effort: 'low' });
  const first = await say(session, 'ONE-x1');
  assert.equal(first.reasoning?.effort, 'low');
  assert.match(JSON.stringify(first.input), /read-only/);
  // It becomes known when the session uses the bridge, and is then the limit for what that session may ask for.
  await turn(session, order('mcp__codex_tui.dispatch', { agent: 'claude', prompt: 'x', cwd: at('nowhere') }), 'there is no folder');
  assert.equal(store.session(session.id).meta.permissionMode, 'read-only');
  await adapters.codex.setEngine(session, { model: 'mock-2', effort: 'high' });
  const second = await say(session, 'TWO-x1');
  assert.deepEqual([second.model, second.reasoning?.effort], ['mock-2', 'high']);
  await adapters.codex.close(session);
  core.endSession(session.id, 'closed');
  await sleep(1500);
  assert.equal(live(session), false);
  assert.equal((await core.send({ from: boss.id, to: session.id, body: '[[say THREE-x1]]' }).catch(() => ({ state: 'failed' }))).state, 'failed');
});

const visible = { skip: !process.env.AGENT_BRIDGE_VISIBLE && 'opens windows; set AGENT_BRIDGE_VISIBLE=1' };

test('a Claude window: options, no new engine, and closing it', visible, async () => {
  const session = await launch('claude', { visible: true, name: 'c2', permissionMode: 'plan', args: ['--append-system-prompt', 'EXTRA-c2'] });
  assert.match(JSON.stringify((await say(session, 'ONE-c2')).system), /EXTRA-c2/);
  await assert.rejects(adapters.claude.setEngine(session, { effort: 'high' }), NeedsUser);
  await adapters.claude.close(session);
  assert.equal((await adapters.claude.check(session)).alive, false);
});

test('a Codex window: options, a new engine, and closing it', visible, async () => {
  // The shared server runs already, so only the window has this. Its commands have to see it.
  process.env.ONLY_IN_THE_WINDOW = 'seen-by-x2';
  const session = await launch('codex', { visible: true, name: 'x2', permissionMode: 'danger-full-access', parent: { agent: 'human' }, args: ['-c', 'tool_output_token_limit=9000'] });
  const first = await say(session, 'ONE-x2');
  assert.match(JSON.stringify(first.input), /danger-full-access/);
  await until('its window', () => store.session(session.id).meta.window);
  await turn(session, order('exec_command', { cmd: process.platform === 'win32' ? 'echo "is $env:ONLY_IN_THE_WINDOW"' : 'echo "is $ONLY_IN_THE_WINDOW"' }), 'is seen-by-x2');
  await adapters.codex.setEngine(session, { model: 'mock-2', effort: 'high' });
  const second = await say(session, 'TWO-x2');
  assert.deepEqual([second.model, second.reasoning?.effort], ['mock-2', 'high']);
  await adapters.codex.close(store.session(session.id));
  await until('its end', () => !live(session));
});
