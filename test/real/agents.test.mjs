// The real Claude Code and Codex, with a model that follows orders in place of theirs. Needs both on PATH, and no account.
// AGENT_BRIDGE_VISIBLE=1 also opens windows, which stay open when a test fails.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { DISPATCH, answer, at, cleanUp, endLeads, heard, lead, order, until } from './setup.mjs';

const { call } = await import('../../src/client.mjs');

before(() => call('GET', '/health', undefined, { timeout: 20_000 }));
after(async () => { await endLeads(); await call('POST', '/stop', {}, { start: false }).catch(() => {}); await cleanUp(); });

const tool = async (name, args) => (await call('POST', '/tool', { name, args }, { timeout: 60_000 })).text;
/** The id of the live session of that name. */
const idOf = async (name) => (await tool('list_sessions', { query: name })).split('\n').find((line) => line.split('  ')[1] === name)?.split(' ')[0];

let boss;
test('a Claude session registers, with its tools', async () => {
  boss = lead('boss');
  await boss.say('');
  assert.match(await until('registration', () => idOf('boss')), /^claude:/);
  const [text] = await boss.say(order('mcp__plugin_agent-bridge_agent-bridge__list_sessions', {}));
  assert.match(text, /boss/);
});

let codex;
test('Claude dispatches Codex, which answers with its own send_message_to_thread', async () => {
  const [text] = await boss.say(order(DISPATCH, { agent: 'codex', visible: false, name: 'helper', prompt: answer('PONG-1') }));
  assert.match(text, /Started codex:/);
  await boss.heard('PONG-1');
  codex = await idOf('helper');
});

test('Claude sees the Codex session among its own, and writes to it by name', async () => {
  const [listed] = await boss.say(order('ListAgents', {}));
  assert.match(listed, /codex: helper/);
  const [sent] = await boss.say(order('SendMessage', { to: 'codex: helper', message: answer('PONG-2') }));
  assert.match(sent, /success.{0,5}:true/);
  await boss.heard('PONG-2');
});

test('Codex dispatches Claude, whose answer finds its way back', async () => {
  await boss.say(order('SendMessage', { to: 'codex: helper', message: order('mcp__codex_tui.dispatch', { agent: 'claude', visible: false, name: 'second', cwd: at('work'), prompt: '[[say PONG-3]]' }) }));
  const second = await until('the second Claude', () => idOf('second'));
  await heard('codex', 'PONG-3', 'codex_delegation', second);
});

test('the graph has all of it', async () => {
  const text = await tool('session_graph', { session: codex });
  assert.match(text, /claude:\S+ -dispatched-> codex:/);
  assert.match(text, /codex:\S+ -dispatched-> claude:/);
});

test('sessions of two accounts see each other, and write to each other without the bridge in between', async () => {
  const second = lead('elsewhere', { account: 'claude-2' });
  await second.say('');
  await until('registration', () => idOf('elsewhere'));
  const [listed] = await until('the other account in the list', async () => { const found = await boss.say(order('ListAgents', {})); return /elsewhere/.test(found[0]) && found; });
  assert.match(listed, /codex: helper/);
  const [sent] = await boss.say(order('SendMessage', { to: 'elsewhere', message: order('SendMessage', { to: '$$FROM', message: 'PONG-4' }) }));
  assert.match(sent, /success.{0,5}:true/);
  await boss.heard('PONG-4');
  second.child.stdin.end();
});

test('sessions that end are unregistered', async () => {
  boss.child.stdin.end();
  await until('boss gone', async () => !(await idOf('boss')));
});
