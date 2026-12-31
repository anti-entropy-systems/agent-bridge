// The real Claude Code and Codex, with a model that follows orders in place of theirs. Needs both on PATH, and no account.
// Everything they keep goes to a throwaway folder. AGENT_BRIDGE_VISIBLE=1 also opens windows.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { startMock } from './mock-model.mjs';

const root = join(import.meta.dirname, '..', '..');
// Codex wants its home outside the system's temporary folder.
const base = realpathSync.native(mkdtempSync(join(homedir(), '.bridge-real-')));
const at = (...path) => join(base, ...path);
for (const dir of ['bridge', 'claude', 'codex', 'work', 'other']) mkdirSync(at(dir));
const work = at('work');

for (const key of Object.keys(process.env)) if (/^(CLAUDE|ANTHROPIC|OPENAI|CODEX|AGENT_BRIDGE_(?!VISIBLE|KEEP))/.test(key)) delete process.env[key];
const PORT = 40_000 + 2 * Math.floor(Math.random() * 3500);
Object.assign(process.env, {
  AGENT_BRIDGE_HOME: at('bridge'), AGENT_BRIDGE_PORT: String(PORT), AGENT_BRIDGE_ADAPTERS: 'claude,codex',
  CLAUDE_CONFIG_DIR: at('claude'), CODEX_HOME: at('codex'), ANTHROPIC_AUTH_TOKEN: 'none', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
});
const { call } = await import('../../src/client.mjs');

let mock;
const leads = [];

before(async () => {
  mock = await startMock({ record: at('model.jsonl') });
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${mock.port}`;
  writeFileSync(at('claude', '.claude.json'), '{"hasCompletedOnboarding":true}');
  writeFileSync(at('codex', 'config.toml'), `model = "mock"\nmodel_provider = "mock"\n[model_providers.mock]\nname = "mock"\nbase_url = "http://127.0.0.1:${mock.port}/v1"\nwire_api = "responses"\n`);
  await call('GET', '/health', undefined, { timeout: 20_000 });
});

after(async () => {
  for (const { child } of leads) child.stdin.end();
  await call('POST', '/stop', {}, { start: false }).catch(() => {});
  const { Rpc, isServing } = await import('../../src/adapters/codex-server.mjs');
  const config = { home: at('bridge'), port: PORT };
  if (await isServing(config)) {
    const rpc = await Rpc.open(config);
    const { process: server } = await rpc.call('server/diagnostics');
    rpc.close();
    process.kill(server.id);
  }
  mock.close();
  await sleep(1500);
  if (process.env.AGENT_BRIDGE_KEEP) return console.log(`kept ${base}`);
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
});

const until = async (what, probe, timeout = 20_000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) { const hit = await probe(); if (hit) return hit; }
  throw new Error(`never happened: ${what}\n--- daemon.log\n${existsSync(at('bridge', 'daemon.log')) ? readFileSync(at('bridge', 'daemon.log'), 'utf8').slice(-4000) : '(none)'}`);
};
const tool = async (name, args) => (await call('POST', '/tool', { name, args }, { timeout: 60_000 })).text;
/** The id of the live session of that name. */
const idOf = async (name) => (await tool('list_sessions', { query: name })).split('\n').find((line) => line.split('  ')[1] === name)?.split(' ')[0];

/** A Claude session with the plugin that this test talks to as its user. */
function lead(name, ...options) {
  const child = spawn('claude', [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--plugin-dir', root, '--name', name, '--allowedTools', 'ListAgents,SendMessage,mcp__plugin_agent-bridge_agent-bridge', ...options,
  ], { cwd: work, env: process.env, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const seen = [];
  let text = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    const lines = (text + chunk).split('\n');
    text = lines.pop();
    seen.push(...lines.filter(Boolean).map((line) => JSON.parse(line)));
  });
  const self = {
    child, seen,
    /** Say something and wait until all of it is done; a turn may be under way already. Resolves with the results of the tools it called. */
    async say(orders) {
      const from = seen.length;
      const end = `END-${randomUUID()}`;
      child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: `${orders} [[say ${end}]]` } })}\n`);
      await until(`${name} carries out ${orders.slice(0, 80)}`, () => seen.slice(from).some((m) => m.type === 'assistant' && JSON.stringify(m.message.content).includes(end)));
      return seen.slice(from).filter((m) => m.type === 'user' && Array.isArray(m.message.content))
        .flatMap((m) => m.message.content.filter((part) => part.type === 'tool_result').map((part) => JSON.stringify(part.content)));
    },
    heard: (word) => until(`${name} hears ${word}`, () => existsSync(at('model.jsonl')) && readFileSync(at('model.jsonl'), 'utf8').split('\n').some((line) => line.includes('/messages"')
      && line.includes(word) && line.includes('cross-session-message'))),
  };
  leads.push(self);
  return self;
}

const DISPATCH = 'mcp__plugin_agent-bridge_agent-bridge__dispatch';
const order = (name, input) => `[[call ${name} ${JSON.stringify(input)}]]`;
const answer = (word) => order('mcp__codex_tui.send_message_to_thread', { threadId: '$$FROM', prompt: word });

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
  await boss.say(order('SendMessage', { to: 'codex: helper', message: order('mcp__codex_tui.dispatch', { agent: 'claude', visible: false, name: 'second', cwd: work, prompt: '[[say PONG-3]]' }) }));
  const second = await until('the second Claude', () => idOf('second'));
  await until('its answer in Codex', () => readFileSync(at('model.jsonl'), 'utf8').split('\n').some((line) => line.includes('/responses"') && line.includes('PONG-3') && line.includes('codex_delegation')
    && line.includes(second)));
});

test('the graph has all of it', async () => {
  const text = await tool('session_graph', { session: codex });
  assert.match(text, /claude:\S+ -dispatched-> codex:/);
  assert.match(text, /codex:\S+ -dispatched-> claude:/);
});

test('sessions that end are unregistered', async () => {
  boss.child.stdin.end();
  await until('boss gone', async () => !(await idOf('boss')));
});

const visible = { skip: !process.env.AGENT_BRIDGE_VISIBLE && 'opens windows; set AGENT_BRIDGE_VISIBLE=1' };
for (const agent of ['codex', 'claude']) {
  test(`a visible ${agent} window gets its task`, visible, async () => {
    const starter = lead(`starter-${agent}`);
    const prompt = agent === 'codex' ? answer('WINDOW-codex') : '[[say WINDOW-claude]]';
    const [text] = await starter.say(order(DISPATCH, { agent, visible: true, name: `window-${agent}`, cwd: at('other'), prompt }));
    assert.match(text, /Started/, text);
    await starter.heard(`WINDOW-${agent}`);
  });
}
