// What the tests with the real agents share: a throwaway folder for all they keep, a model that follows orders, and a user.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { claudeProgram } from '../../src/adapters/claude-registry.mjs';
import { startMock } from './mock-model.mjs';
import { pathWithPrograms } from './programs.mjs';

export const root = join(import.meta.dirname, '..', '..');
// Codex wants its home outside the system's temporary folder.
const base = realpathSync.native(mkdtempSync(join(homedir(), '.bridge-real-')));
export const at = (...path) => join(base, ...path);
for (const dir of ['bridge', 'claude', 'claude-2', 'codex', 'work', 'other']) mkdirSync(at(dir));

const RECORD = at('model.jsonl');
const mock = await startMock({ record: RECORD });
const LOG = at('window.log');

for (const key of Object.keys(process.env)) if (/^(CLAUDE|ANTHROPIC|OPENAI|CODEX|AGENT_BRIDGE_(?!VISIBLE|KEEP))/.test(key)) delete process.env[key];
export const PORT = 40_000 + 2 * Math.floor(Math.random() * 3500);
Object.assign(process.env, {
  PATH: pathWithPrograms(),
  AGENT_BRIDGE_HOME: at('bridge'), AGENT_BRIDGE_PORT: String(PORT), AGENT_BRIDGE_ADAPTERS: 'claude,codex', AGENT_BRIDGE_LANG: 'en',
  // Without this the bridge would also serve the real ~/.claude.
  AGENT_BRIDGE_CLAUDE_DIRS: [at('claude'), at('claude-2')].join(delimiter), CLAUDE_CONFIG_DIR: at('claude'), CODEX_HOME: at('codex'),
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}`, ANTHROPIC_AUTH_TOKEN: 'none', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
});
for (const dir of ['claude', 'claude-2']) writeFileSync(at(dir, '.claude.json'), '{"hasCompletedOnboarding":true,"theme":"dark"}');
writeFileSync(at('codex', 'config.toml'), `model = "mock"
model_provider = "mock"
approval_policy = "never"
[model_providers.mock]
name = "mock"
base_url = "http://127.0.0.1:${mock.port}/v1"
wire_api = "responses"
`);
// xterm can write down what it shows, which is the only way to see a window on a runner.
if (process.platform === 'linux' && process.env.AGENT_BRIDGE_VISIBLE) writeFileSync(at('bridge', 'config.json'), JSON.stringify({ terminal: ['xterm', '-l', '-lf', LOG, '-e'] }));

const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '');
/** What the bridge, Codex and a window have to say, for the output of a failed test. */
export const logs = () => [at('bridge', 'daemon.log'), at('bridge', 'codex-window.log'), at('bridge', 'codex', 'server.log'), LOG]
  .map((file) => [file, read(file)]).filter(([, text]) => text).map(([file, text]) => `--- ${file}\n${JSON.stringify(text.slice(-3000)).replaceAll('\\n', '\n')}`).join('\n')
  + ['claude', 'codex'].map((agent) => `\n--- last asked by ${agent}\n${requests(agent).slice(-2).map((line) => { const { body, step } = JSON.parse(line); return `${JSON.stringify((body.input ?? body.messages).slice(-2)).slice(-1200)} => ${JSON.stringify(step)}`; }).join('\n')}`).join('');

export async function until(what, probe, timeout = 20_000) {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) { const hit = await probe(); if (hit) return hit; }
  throw new Error(`never happened: ${what}\n${logs()}`);
}

/** What the agents have asked their models, newest last. */
export const requests = (agent) => read(RECORD).split('\n').filter((line) => line.includes(agent === 'codex' ? '/responses"' : '/messages"'));
export const heard = (agent, ...words) => until(`${agent} hears ${words}`, () => requests(agent).find((line) => words.every((word) => line.includes(word))));

const leads = [];
/** A Claude session with the plugin, which a test talks to as its user. */
export function lead(name, { account = 'claude', env = {}, options = [], detached = false } = {}) {
  const child = spawn(claudeProgram(), [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--plugin-dir', root, '--name', name,
    '--allowedTools', 'ListAgents,SendMessage,mcp__plugin_agent-bridge_agent-bridge', ...options,
  ], { cwd: at('work'), env: { ...process.env, CLAUDE_CONFIG_DIR: at(account), ...env }, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, detached });
  const seen = [];
  let text = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    const lines = (text + chunk).split('\n');
    text = lines.pop();
    seen.push(...lines.filter(Boolean).map((line) => JSON.parse(line)));
  });
  leads.push(child);
  return {
    child,
    /** Say something and wait until all of it is done; a turn may be under way already. Resolves with the results of the tools it called. */
    async say(orders, timeout) {
      const from = seen.length;
      const end = `END-${randomUUID()}`;
      child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: `${orders} [[say ${end}]]` } })}\n`);
      await until(`${name} carries out ${orders.slice(0, 80)}`, () => seen.slice(from).some((m) => m.type === 'assistant' && JSON.stringify(m.message.content).includes(end)), timeout);
      return seen.slice(from).filter((m) => m.type === 'user' && Array.isArray(m.message.content))
        .flatMap((m) => m.message.content.filter((part) => part.type === 'tool_result').map((part) => JSON.stringify(part.content)));
    },
    heard: (word) => heard('claude', word, 'cross-session-message'),
  };
}

export const order = (name, input) => `[[call ${name} ${JSON.stringify(input)}]]`;
export const DISPATCH = 'mcp__plugin_agent-bridge_agent-bridge__dispatch';
/** An order for Codex to answer whoever sends it. */
export const answer = (word) => order('mcp__codex_tui.send_message_to_thread', { threadId: '$$FROM', prompt: word });

/** Before the bridge stops: what is left of a session would start another one. */
export async function endLeads() {
  await Promise.all(leads.map((child) => { child.stdin.end(); return child.exitCode === null && child.signalCode === null && once(child, 'exit'); }));
}

/** After the bridge has stopped. */
export async function cleanUp() {
  const { Rpc, isServing } = await import('../../src/adapters/codex-server.mjs');
  const config = { home: at('bridge'), port: PORT };
  if (await isServing(config)) {
    const rpc = await Rpc.open(config);
    const { process: server } = await rpc.call('server/diagnostics');
    rpc.close();
    // With the git it may be running to fetch its plugins.
    if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(server.id)]); else process.kill(server.id);
  }
  mock.close();
  if (process.env.AGENT_BRIDGE_KEEP) return console.log(`kept ${base}`);
  // What the server had started takes a moment to end, and until then Windows does not let go of its files.
  for (let left = 40; ; left -= 1) {
    try { return rmSync(base, { recursive: true, force: true }); } catch (error) { if (!left) return console.log(`left behind, because something still runs in it: ${base} (${error.message})`); }
    await sleep(250);
  }
}
