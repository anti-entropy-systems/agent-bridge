// Installs the plugin into the real Claude Code and Codex and takes it out again, in a home folder of its own.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, test } from 'node:test';
import { pathWithPrograms } from './programs.mjs';

const root = join(import.meta.dirname, '..', '..');
const home = realpathSync.native(mkdtempSync(join(homedir(), '.bridge-real-')));
after(() => { try { bridge('stop'); } catch { /* it was not running */ } rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); });
for (const dir of ['.claude', '.claude-work/sessions', '.codex', '.gemini/config', '.local/bin']) mkdirSync(join(home, dir), { recursive: true });

const own = join(home, '.local', 'bin');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CLAUDE|CODEX|AGENT_BRIDGE|PATH$)/i.test(key)));
// A bridge of its own too: installing restarts it.
Object.assign(env, { AGENT_BRIDGE_PORT: String(40_000 + 2 * Math.floor(Math.random() * 3500)), AGENT_BRIDGE_ADAPTERS: '', HOME: home, USERPROFILE: home, PATH: [own, pathWithPrograms()].join(delimiter) });
const options = (more) => ({ env: { ...env, ...more }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, maxBuffer: 1e8 });
const bridge = (...args) => execFileSync(process.execPath, [join(root, 'bin', 'agent-bridge.mjs'), ...args], options());
/** As typed in a terminal, so that PATH decides what runs. */
const typed = (line, more) => execFileSync(line, { ...options(more), shell: true });

test('install and uninstall with the real agents', () => {
  bridge('install', '--from', root);
  assert.match(typed('claude plugin list'), /agent-bridge/);
  assert.match(typed('claude plugin list', { CLAUDE_CONFIG_DIR: join(home, '.claude-work') }), /agent-bridge/);
  assert.match(typed('codex plugin list'), /agent-bridge/);
  assert.ok(existsSync(join(own, 'codex')));
  assert.match(typed('codex --version'), /^codex-cli \d/m);
  assert.ok(existsSync(join(home, '.gemini', 'config', 'plugins', 'agent-bridge', 'plugin.json')));

  bridge('uninstall');
  assert.doesNotMatch(typed('claude plugin list'), /agent-bridge/);
  assert.equal(existsSync(join(own, 'codex')), false);
  assert.match(typed('codex --version'), /^codex-cli \d/m);
});
