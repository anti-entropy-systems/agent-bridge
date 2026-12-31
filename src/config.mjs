import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const HOME = process.env.AGENT_BRIDGE_HOME ?? join(homedir(), '.agent-bridge');

const readJson = (file) => {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw new Error(`${file}: ${error.message}`); }
};

/**
 * Root with a user's home, as `sudo` can leave it, would start a daemon whose files and sessions that user cannot reach.
 * Root with a home of its own has a bridge of its own.
 */
function openHome() {
  if (process.getuid?.() === 0) {
    const { uid } = statSync(existsSync(HOME) ? HOME : dirname(HOME));
    if (uid !== 0) throw new Error(`${HOME} belongs to another user (uid ${uid}), and this process runs as root. Run the agent without sudo, or with root's own home (sudo -H)`);
  }
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
}

export function loadConfig() {
  openHome();
  const file = readJson(join(HOME, 'config.json'));
  const adapters = process.env.AGENT_BRIDGE_ADAPTERS?.split(',').filter(Boolean) ?? file.adapters;
  const loopGuard = {
    messages: Number(process.env.AGENT_BRIDGE_THREAD_MAX_MSGS ?? file.loopGuard?.messages ?? 12),
    seconds: Number(process.env.AGENT_BRIDGE_THREAD_WINDOW_SEC ?? file.loopGuard?.seconds ?? 120),
  };
  return { ...file, adapters, loopGuard, port: Number(process.env.AGENT_BRIDGE_PORT ?? file.port ?? 47788), home: HOME };
}

export function loadToken() {
  const file = join(HOME, 'token');
  // 'wx' lets exactly one of several processes starting together create the token.
  try { writeFileSync(file, randomBytes(24).toString('hex'), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return readFileSync(file, 'utf8').trim();
}

/** Every agent the daemon launches inherits its rights, so on Windows it must have been started as administrator. */
export function lacksElevation(config) {
  if (process.platform !== 'win32' || config.requireElevation === false) return false;
  // By full path: Git Bash puts an unrelated whoami first.
  const whoami = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe');
  const groups = execFileSync(whoami, ['/groups', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  return !/S-1-16-(12288|16384)/.test(groups);
}

export function logger(name) {
  try { openHome(); } catch (error) { return (level, text) => process.stderr.write(`agent-bridge ${level}: ${text} (${error.message})\n`); }
  const file = join(HOME, `${name}.log`);
  return (level, text, error) => {
    const suffix = error ? `: ${error.stack ?? error}` : '';
    appendFileSync(file, `${new Date().toISOString()} ${level} ${text}${suffix}\n`);
  };
}
