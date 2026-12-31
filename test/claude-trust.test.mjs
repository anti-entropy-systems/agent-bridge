import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { trustFolder } from '../src/adapters/claude-trust.mjs';

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-trust-')));
after(() => rmSync(dir, { recursive: true, force: true }));
const key = (path) => path.replaceAll('\\', '/');
const folder = (...parts) => { const p = join(dir, ...parts); mkdirSync(p, { recursive: true }); return p; };
let n = 0;
const configWith = (projects) => {
  const file = join(folder(`cfg${n += 1}`), '.claude.json');
  writeFileSync(file, JSON.stringify({ numStartups: 7, projects, last: '修' }, null, 2));
  return file;
};
const load = (file) => JSON.parse(readFileSync(file, 'utf8'));

test('a repository is marked at its root, and nothing else changes', async () => {
  const repo = folder('repo'); folder('repo', '.git');
  const other = { allowedTools: ['x'], hasTrustDialogAccepted: false };
  const file = configWith({ 'C:/other': other, [key(repo)]: { lastCost: 1 } });
  assert.equal(await trustFolder(folder('repo', 'src', 'deep'), file), key(repo));
  assert.deepEqual(load(file), { numStartups: 7, projects: { 'C:/other': other, [key(repo)]: { lastCost: 1, hasTrustDialogAccepted: true } }, last: '修' });
  assert.equal(await trustFolder(repo, file), null);
  assert.deepEqual(readdirSync(join(file, '..')), ['.claude.json']);
});

test('a trusted parent covers a plain folder but not a repository', async () => {
  const file = configWith({ [key(dir)]: { hasTrustDialogAccepted: true } });
  const repo = folder('repo2'); folder('repo2', '.git');
  assert.equal(await trustFolder(folder('plain'), file), null);
  assert.equal(await trustFolder(repo, file), key(repo));
});

test('it waits for a Claude window that is writing', async () => {
  const file = configWith({});
  mkdirSync(`${file}.lock`);
  setTimeout(() => { writeFileSync(file, JSON.stringify({ projects: {}, fromClaude: true })); rmdirSync(`${file}.lock`); }, 200);
  const marked = await trustFolder(folder('plain2'), file);
  assert.equal(load(file).fromClaude, true);
  assert.equal(load(file).projects[marked].hasTrustDialogAccepted, true);
  assert.equal(existsSync(`${file}.lock`), false);
});

test('an unreadable config is left alone', async () => {
  const file = configWith({});
  writeFileSync(file, '{ broken');
  await assert.rejects(trustFolder(folder('plain3'), file), SyntaxError);
  assert.equal(readFileSync(file, 'utf8'), '{ broken');
  assert.equal(existsSync(`${file}.lock`), false);
});
