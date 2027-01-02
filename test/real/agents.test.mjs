// The real Claude Code and Codex, with a model that follows orders in place of theirs. Needs both on PATH, and no account.
// AGENT_BRIDGE_VISIBLE=1 also opens windows, which stay open when a test fails.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { DISPATCH, answer, at, cleanUp, endLeads, heard, lead, order, until } from './setup.mjs';

const { call } = await import('../../src/client.mjs');

before(() => call('GET', '/health', undefined, { timeout: 60_000 }));
after(async () => { await endLeads(); await call('POST', '/stop', {}, { start: false }).catch(() => {}); await cleanUp(); });

const tool = async (name, args) => (await call('POST', '/tool', { name, args }, { timeout: 60_000 })).text;
/** The id of the live session of that name. One that is still starting is listed too, but has no id yet. */
const idOf = async (name) => (await tool('list_sessions', { query: name })).split('\n').find((line) => /^(claude|codex):/.test(line) && line.split('  ')[1] === name)?.split(' ')[0];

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

test('Claude does not get a message of more than 100 words out, and reads why', async () => {
  const [said] = await boss.say(order('SendMessage', { to: 'codex: helper', message: `LONG ${'word '.repeat(100)}` }));
  assert.match(said, /Too long: 101 words, at most 100/);
});

test('Codex dispatches Claude, whose answer finds its way back', async () => {
  await boss.say(order('SendMessage', { to: 'codex: helper', message: order('mcp__codex_tui.dispatch', { agent: 'claude', visible: false, name: 'second', cwd: at('work'), prompt: '[[say PONG-3]]' }) }));
  const second = await until('the second Claude', () => idOf('second'));
  await heard('codex', 'PONG-3', 'codex_delegation', second);
});

test('in a group, what one says reaches all the others, each through its own messaging', async () => {
  const GROUP = 'mcp__plugin_agent-bridge_agent-bridge__group';
  const from = `from ${await idOf('boss')} in group:team`;
  const [made] = await boss.say(order(GROUP, { action: 'create', group: 'team', members: ['helper', 'second'] }));
  assert.match(made, /group:team, 3 members: boss, helper, second/);
  await until('the group among the sessions Claude lists', async () => /group: team/.test((await boss.say(order('ListAgents', {})))[0]));
  const [sent] = await boss.say(order('SendMessage', { to: 'group: team', message: `GROUP-1 ${answer('GROUP-2')}` }));
  assert.match(sent, /success.{0,5}:true/);
  await heard('codex', 'GROUP-1', '<source_thread_id>group:team', from);
  await heard('claude', 'GROUP-1', 'from-name=\\"group: team', from);
  await boss.heard('GROUP-2\\n</cross-session-message>');
  const [said] = await boss.say(order(GROUP, { action: 'history', group: 'team' }));
  assert.match(said, /boss: GROUP-1 .*helper: GROUP-2/s);
  assert.match((await boss.say(order(GROUP, { action: 'close', group: 'team' })))[0], /Closed group:team/);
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

test('a daemon that a session started goes on when that session is killed with all it started', async () => {
  const health = () => call('GET', '/health', undefined, { start: false }).catch(() => null);
  await call('POST', '/stop', {}, { start: false });
  await until('the end of the first daemon', async () => !(await health()));
  // On Unix a group of its own, as a terminal gives it one.
  const starter = lead('starter', { detached: process.platform !== 'win32' });
  await starter.say('');
  const { pid } = await until('a daemon', health);
  assert.equal(starter.child.exitCode, null);
  const killed = once(starter.child, 'exit', { signal: AbortSignal.timeout(10_000) });
  if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(starter.child.pid)]); // fails if a child ended by itself meanwhile
  else process.kill(-starter.child.pid, 'SIGKILL');
  await killed;
  await until('the session unregistered', async () => !(await idOf('starter')), 30_000);
  assert.equal((await health())?.pid, pid);
});
