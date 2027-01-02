import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { opener, script } from '../src/terminal.mjs';

const unix = { skip: process.platform === 'win32' && 'needs a Unix shell' };
const dir = mkdtempSync(join(tmpdir(), 'bridge-terminal-'));
after(() => rmSync(dir, { recursive: true, force: true }));

test('the script runs the command as given, in its folder and environment, and removes itself', unix, () => {
  const cwd = join(dir, `it's a "folder"`);
  mkdirSync(cwd);
  const file = join(dir, 'run.command');
  const args = ['two words', `it's`, '$HOME', '`id`', '', 'a\nb'];
  const code = 'console.log(JSON.stringify([process.argv.slice(1), process.cwd(), process.env.ODD, process.env.TERM]))';
  writeFileSync(file, script({ command: process.execPath, args: ['-e', code, '--', ...args], cwd, env: { ODD: `a'b $c\nd`, TERM: 'theirs', 'not a name': 'x', PATH: process.env.PATH } }), { mode: 0o700 });
  const [got, where, odd, term] = JSON.parse(execFileSync(file, { env: { PATH: process.env.PATH, TERM: 'ours' }, encoding: 'utf8' }));
  assert.deepEqual([got, where.endsWith(`it's a "folder"`), odd, term], [args, true, `a'b $c\nd`, 'ours']);
  assert.equal(existsSync(file), false);
});

test('macOS opens Terminal, or iTerm when that is in use or asked for', () => {
  const at = (choice, env = {}) => opener({ title: 't', file: 'F', platform: 'darwin', choice, env });
  assert.deepEqual(at(), ['open', ['-a', 'Terminal', 'F']]);
  assert.deepEqual(at(undefined, { TERM_PROGRAM: 'iTerm.app' }), ['open', ['-a', 'iTerm', 'F']]);
  assert.deepEqual(at('Ghostty'), ['open', ['-a', 'Ghostty', 'F']]);
  assert.deepEqual(at(['my-term', '-x']), ['my-term', ['-x', 'F']]);
});

test('Linux uses the first terminal there is, and says what to do without one or without a display', unix, () => {
  const at = (env, choice) => opener({ title: 't', file: 'F', platform: 'linux', env, choice });
  assert.throws(() => at({ PATH: dir }), /no display.*visible: false/);
  assert.throws(() => at({ PATH: dir, DISPLAY: ':0' }), /no terminal program.*visible: false/);
  for (const name of ['xterm', 'konsole']) { writeFileSync(join(dir, name), ''); chmodSync(join(dir, name), 0o755); }
  assert.deepEqual(at({ PATH: dir, WAYLAND_DISPLAY: 'w' }), ['konsole', ['-p', 'tabtitle=t', '-e', 'F']]);
  assert.deepEqual(at({ PATH: dir, DISPLAY: ':0', TERMINAL: 'xterm' }), ['xterm', ['-T', 't', '-e', 'F']]);
  assert.deepEqual(at({ PATH: dir, DISPLAY: ':0' }, 'st'), ['st', ['-e', 'F']]);
});

test('the runner on Windows hands on what a terminal would spoil', () => {
  const runner = join(import.meta.dirname, '..', 'bin', 'window.mjs');
  const args = ['two words', 'say "hi"', '', 'C:\\ends with\\', '%PATH%', '; new-tab', '中文'];
  const probe = join(dir, 'probe.mjs');
  writeFileSync(probe, 'console.log(JSON.stringify(process.argv.slice(2)))');
  const line = (command, list) => Buffer.from(JSON.stringify({ command, args: list })).toString('base64url');
  assert.match(line(process.execPath, args), /^[\w-]+$/);
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, [runner, line(process.execPath, [probe, ...args])])), args);
});
