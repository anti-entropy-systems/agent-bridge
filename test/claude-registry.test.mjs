import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, test } from 'node:test';
import { claudeFolders, envFor } from '../src/adapters/claude-registry.mjs';

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-folders-')));
after(() => rmSync(home, { recursive: true, force: true }));
const at = (name) => join(home, name);
for (const name of ['.claude', '.claude-work', '.claude-shared']) mkdirSync(at(name));
mkdirSync(join(at('.claude'), 'sessions'));
mkdirSync(join(at('.claude-work'), 'sessions'));
symlinkSync(join(at('.claude'), 'sessions'), join(at('.claude-shared'), 'sessions'), 'junction');

test('without a list, every account folder that has sessions is served once', () => {
  assert.deepEqual(claudeFolders({ home, env: {} }), [at('.claude'), at('.claude-work')]);
  assert.deepEqual(claudeFolders({ home, env: { CLAUDE_CONFIG_DIR: at('.claude-work') } }), [at('.claude-work'), at('.claude')]);
});

test('a list is taken as it is, from the environment before config.json', () => {
  const dirs = ['~/.claude-work'];
  assert.deepEqual(claudeFolders({ home, dirs, env: { CLAUDE_CONFIG_DIR: at('.claude') } }), [at('.claude-work')]);
  assert.deepEqual(claudeFolders({ home, dirs, env: { AGENT_BRIDGE_CLAUDE_DIRS: [at('new'), '', at('.claude')].join(delimiter) } }), [at('new'), at('.claude')]);
  assert.deepEqual(claudeFolders({ home, dirs, env: { AGENT_BRIDGE_CLAUDE_DIRS: '' } }), [at('.claude-work')]);
});

test('a new session gets the variable of its account, and none for ~/.claude unless it is in use there', () => {
  const env = { A: '1', CLAUDE_CONFIG_DIR: at('.claude-work') };
  assert.deepEqual(envFor(at('.claude'), env, { home, env }), { A: '1' });
  assert.deepEqual(envFor(at('.claude-work'), { A: '1' }, { home, env: {} }), env);
  const inside = { CLAUDE_CONFIG_DIR: at('.claude') };
  assert.deepEqual(envFor(at('.claude'), { A: '1' }, { home, env: inside }), { A: '1', ...inside });
});
