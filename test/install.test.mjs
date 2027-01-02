import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { after, test } from 'node:test';
import { install, uninstall } from '../src/install.mjs';

const root = join(import.meta.dirname, '..');
const WINDOWS = process.platform === 'win32';
const made = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function machine({ agents = ['.claude', '.codex', '.gemini/config'], order = ['own', 'npm'], fails = () => false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'bridge-install-'));
  made.push(home);
  for (const dir of agents) mkdirSync(join(home, dir), { recursive: true });
  const dirs = { own: join(home, '.local', 'bin'), npm: join(home, 'npm') };
  mkdirSync(dirs.own, { recursive: true });
  const codex = join(dirs.npm, 'node_modules', '@openai', 'codex', 'bin');
  mkdirSync(codex, { recursive: true });
  writeFileSync(join(codex, 'codex.js'), '');
  const ran = [];
  const run = (agent, args, env) => { const line = [...(env?.CLAUDE_CONFIG_DIR ? [basename(env.CLAUDE_CONFIG_DIR)] : []), agent, ...args].join(' '); ran.push(line); if (fails(line, ran)) throw new Error('no'); };
  return { home, env: {}, claudeDirs: [], path: order.map((name) => dirs[name]).join(delimiter), dirs, run, ran, plugin: join(home, '.gemini/config/plugins/agent-bridge') };
}

test('every agent gets the plugin its own way, repeatedly, and uninstall takes it all back', () => {
  const at = machine();
  for (let i = 0; i < 2; i += 1) assert.equal(install(at).length, 3);
  assert.deepEqual(at.ran.slice(0, at.ran.length / 2), [
    // As long as the former name is there, the agents do not take the present one.
    'claude plugin uninstall agent-bridge@agent-bridge',
    'claude plugin marketplace remove agent-bridge',
    'claude plugin marketplace add anti-entropy-systems/agent-bridge',
    'claude plugin marketplace update anti-entropy',
    'claude plugin install agent-bridge@anti-entropy',
    'claude plugin update agent-bridge@anti-entropy',
    'codex plugin remove agent-bridge@agent-bridge',
    'codex plugin marketplace remove agent-bridge',
    'codex plugin marketplace add anti-entropy-systems/agent-bridge',
    'codex plugin marketplace upgrade anti-entropy',
    'codex plugin add agent-bridge@anti-entropy',
  ]);
  assert.ok(existsSync(join(at.plugin, 'bin', 'mcp.mjs')) && existsSync(join(at.plugin, 'skills', 'agent-bridge', 'SKILL.md')));
  assert.deepEqual(readdirSync(at.dirs.own), WINDOWS ? ['codex', 'codex.cmd', 'codex.ps1'] : ['codex']);
  at.ran.length = 0;
  uninstall(at);
  assert.deepEqual(at.ran, [
    'claude plugin uninstall agent-bridge@anti-entropy', 'claude plugin marketplace remove anti-entropy',
    'codex plugin remove agent-bridge@anti-entropy', 'codex plugin marketplace remove anti-entropy',
  ]);
  assert.deepEqual([existsSync(at.plugin), readdirSync(at.dirs.own)], [false, []]);
});

test('every account of Claude Code gets the plugin', () => {
  const at = machine({ agents: ['.claude', '.claude-work/sessions'] });
  assert.equal(install(at).length, 2);
  assert.deepEqual(at.ran.filter((line) => line.includes('plugin install')), ['claude plugin install agent-bridge@anti-entropy', '.claude-work claude plugin install agent-bridge@anti-entropy']);
  at.ran.length = 0;
  uninstall(at);
  assert.equal(at.ran.length, 4);
});

test('an update leaves no file of the old version behind', () => {
  const at = machine();
  install(at);
  writeFileSync(join(at.plugin, 'src', 'gone.mjs'), '');
  install(at);
  assert.equal(existsSync(join(at.plugin, 'src', 'gone.mjs')), false);
});

test('an update waits for a program that is still in the folder', { skip: process.platform !== 'win32' }, async () => {
  const at = machine();
  install(at);
  const reader = spawn(process.execPath, ['-e', 'console.log(1); setTimeout(() => {}, 1000)'], { cwd: join(at.plugin, 'src'), stdio: ['ignore', 'pipe', 'ignore'] });
  await once(reader.stdout, 'data');
  install(at);
  assert.ok(existsSync(join(at.plugin, 'plugin.json')) && existsSync(join(at.plugin, 'src', 'core.mjs')));
});

test('an update that could not empty the folder can be repeated', { skip: process.platform !== 'win32' }, async () => {
  const at = machine();
  install(at);
  const reader = spawn(process.execPath, ['-e', 'console.log(1); process.stdin.resume()'], { cwd: join(at.plugin, 'src'), stdio: ['pipe', 'pipe', 'ignore'] });
  await once(reader.stdout, 'data');
  assert.throws(() => install(at), /EBUSY|EPERM/);
  reader.stdin.end();
  await once(reader, 'exit');
  install(at);
  assert.ok(existsSync(join(at.plugin, 'src', 'core.mjs')));
});

test('a linked plugin folder is unlinked, never emptied', () => {
  const at = machine();
  const work = join(at.home, 'work');
  mkdirSync(work);
  writeFileSync(join(work, 'precious'), '');
  mkdirSync(join(at.plugin, '..'), { recursive: true });
  symlinkSync(work, at.plugin, 'junction');
  install(at);
  assert.deepEqual(readdirSync(work), ['precious']);
  assert.ok(existsSync(join(at.plugin, 'plugin.json')));
});

test('something else in the way is left alone', () => {
  const at = machine();
  writeFileSync(join(at.dirs.own, 'codex'), '#!/bin/sh\necho mine');
  assert.throws(() => install(at), /codex exists and is not this bridge's/);
  assert.deepEqual(at.ran, []);
  const other = machine({ agents: ['.gemini/config'] });
  mkdirSync(other.plugin, { recursive: true });
  writeFileSync(join(other.plugin, 'mine'), '');
  assert.throws(() => install(other), /not this bridge's/);
  assert.deepEqual(readdirSync(other.plugin), ['mine']);
});

test('one agent that cannot be served keeps no other from it', () => {
  const at = machine({ fails: (line) => line.includes('codex plugin add') });
  const problems = [];
  assert.deepEqual(install({ ...at, failed: (error) => problems.push(error.message) }).map((line) => line.split(':')[0]), ['Claude Code', 'Antigravity']);
  assert.deepEqual(problems, ['no']);
  // Codex says no as well when all it could not do is to delete the version before.
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const manifest = join(at.home, '.codex/plugins/cache/anti-entropy/agent-bridge', version, '.codex-plugin');
  mkdirSync(manifest, { recursive: true });
  writeFileSync(join(manifest, 'plugin.json'), '{}');
  assert.equal(install(at).length, 3);
});

test('the server of the tools keeps no folder in use', { skip: !WINDOWS }, async () => {
  const folder = mkdtempSync(join(tmpdir(), 'bridge-plugin-'));
  const child = spawn(process.execPath, [join(root, 'bin', 'mcp.mjs'), 'codex-window'], { cwd: folder, stdio: ['pipe', 'pipe', 'inherit'] });
  child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
  await once(child.stdout, 'data');
  rmSync(folder, { recursive: true });
  child.stdin.end();
  await once(child, 'exit');
});

test('a new source replaces the one Codex already has', () => {
  let refused = false;
  const at = machine({ agents: ['.codex'], fails: (line) => line.includes('marketplace add') && !refused && (refused = true) });
  install({ ...at, source: 'someone/fork@v2' });
  assert.deepEqual(at.ran.slice(2, 5), ['codex plugin marketplace add someone/fork@v2', 'codex plugin marketplace remove anti-entropy', 'codex plugin marketplace add someone/fork@v2']);
});

test('agents that are not on the machine are left out, and a useless PATH order is refused', () => {
  const at = machine({ agents: ['.claude'], order: ['own'] });
  assert.equal(install(at).length, 1);
  assert.ok(at.ran.every((line) => line.startsWith('claude ')));
  assert.throws(() => install(machine({ order: ['npm', 'own'] })), /has to be on PATH before/);
});

test('every manifest carries the same version', () => {
  const versions = ['package.json', 'plugin.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json'].map((f) => JSON.parse(readFileSync(join(root, f), 'utf8')).version);
  assert.equal(new Set(versions).size, 1, versions.join());
});

test('a Codex that is a program of its own counts, a launcher of ours does not', () => {
  const at = machine({ agents: ['.codex'], order: ['own', 'npm'] });
  rmSync(join(at.dirs.npm, 'node_modules'), { recursive: true });
  assert.deepEqual(install(at), []);
  const program = join(at.dirs.npm, WINDOWS ? 'codex.exe' : 'codex');
  copyFileSync(process.execPath, program);
  chmodSync(program, 0o755);
  for (let i = 0; i < 2; i += 1) assert.equal(install(at).length, 1);
});

test('the launchers pass arguments through unchanged', () => {
  const at = machine();
  install(at);
  const probe = join(at.home, 'probe.mjs');
  writeFileSync(probe, 'console.log(JSON.stringify(process.argv.slice(2)))');
  const args = ['exec', 'two words', 'a=b', '--flag'];
  for (const [name, run] of !WINDOWS ? [['codex', (file) => execFileSync(file, args)]] : [
    ['codex.cmd', (file) => execFileSync('cmd.exe', ['/d', '/c', file, ...args])],
    ['codex.ps1', (file) => execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, ...args])],
  ]) {
    const file = join(at.dirs.own, name);
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll(join(root, 'bin', 'codex.mjs'), probe));
    assert.deepEqual(JSON.parse(run(file).toString()), args, name);
  }
});
