// Names people give the sessions of a folder: .agent-bridge.local.json, then .agent-bridge.json, in the folder itself.
//   { "peers": { "claude": "lead", "codex": "worker" } }   or   { "peer": "lead" }
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const FILES = ['.agent-bridge.local.json', '.agent-bridge.json'];
const UNSAFE = /[\\/:*?"<>|\x00-\x1f]/;
/** Words with a meaning of their own where a session can be named. */
const RESERVED = new Set(['me', 'user', 'human', 'control']);

/** The name as it can be used, or undefined. */
export function usable(name) {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  return trimmed && !UNSAFE.test(trimmed) && !RESERVED.has(trimmed.toLowerCase()) ? trimmed : undefined;
}

/** `problem` is told about a file that cannot be used. */
export function nameInFolder(agent, cwd, problem = () => {}) {
  for (const file of cwd ? FILES : []) {
    let settings;
    try { settings = JSON.parse(readFileSync(join(cwd, file), 'utf8').replace(/^\uFEFF/, '')); }
    catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) problem(`${join(cwd, file)} is ignored: ${error.message}`);
      continue;
    }
    const name = usable(settings?.peers?.[agent]) ?? usable(settings?.peer);
    if (name) return name;
  }
  return undefined;
}

/** The name of a group as it stands in its address, which has no spaces. Who made one as "our team" goes on calling it that. */
export const spelled = (name) => name.trim().replace(/\s+/g, '-');
