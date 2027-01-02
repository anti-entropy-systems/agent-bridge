// Where Claude Code sessions are registered: <folder>/sessions/<pid>.json, with the key of each inbox in a file beside it.
// Every account has a folder of its own, ~/.claude or the one CLAUDE_CONFIG_DIR names, and sees no sessions but those in it.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

const WINDOWS = process.platform === 'win32';
/** `entrypoint` of the entries any bridge writes, so that no bridge takes them for Claude sessions. */
export const MARK = 'agent-bridge';

export const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const real = (path) => { try { return realpathSync.native(path); } catch { return resolve(path); } };
const same = (a, b) => (WINDOWS ? real(a).toLowerCase() === real(b).toLowerCase() : real(a) === real(b));
const sessionsOf = (folder) => join(folder, 'sessions');
/** Accounts may share their sessions through a link, and then need nothing from the bridge to see each other. */
const sameSessions = (a, b) => same(a, b) || same(sessionsOf(a), sessionsOf(b));

/**
 * The folders to serve, starting with the one new sessions get: those in AGENT_BRIDGE_CLAUDE_DIRS or in `claude.dirs` of
 * config.json, and without either CLAUDE_CONFIG_DIR, ~/.claude, and every ~/.claude* that has a sessions folder.
 */
export function claudeFolders({ dirs, env = process.env, home = homedir() } = {}) {
  let paths = (env.AGENT_BRIDGE_CLAUDE_DIRS ?? '').split(delimiter).map((path) => path.trim()).filter(Boolean);
  if (!paths.length) paths = dirs ?? [];
  if (!paths.length) {
    let beside = [];
    try { beside = readdirSync(home).filter((name) => name.startsWith('.claude') && existsSync(sessionsOf(join(home, name)))).sort(); } catch { /* no home folder */ }
    paths = [env.CLAUDE_CONFIG_DIR, '~/.claude', ...beside.map((name) => join(home, name))].filter(Boolean);
  }
  const folders = [];
  for (const path of paths.map((p) => resolve(p.replace(/^~(?=[\\/]|$)/, () => home)))) {
    if (!folders.some((folder) => sameSessions(folder, path))) folders.push(path);
  }
  return folders;
}

/**
 * What CLAUDE_CONFIG_DIR has to be for a session of that folder. Naming ~/.claude there is not the same as leaving it out:
 * Claude then looks for .claude.json inside the folder instead of beside it.
 */
function variableFor(folder, { env = process.env, home = homedir() } = {}) {
  const usual = join(home, '.claude');
  return same(folder, usual) && !(env.CLAUDE_CONFIG_DIR && same(env.CLAUDE_CONFIG_DIR, usual)) ? undefined : folder;
}

/** `env` for a Claude that is to use that folder. */
export function envFor(folder, env, where) {
  const { CLAUDE_CONFIG_DIR: _, ...rest } = env;
  const variable = variableFor(folder, where);
  return variable ? { ...rest, CLAUDE_CONFIG_DIR: variable } : rest;
}

export const settingsFile = (folder) => join(variableFor(folder) ?? homedir(), '.claude.json');

/** npm puts Claude on PATH as a .cmd file on Windows, which starts only through a shell that would mangle the arguments. */
export function claudeProgram(path = process.env.PATH ?? '') {
  if (!WINDOWS) return 'claude';
  return path.split(delimiter).filter(Boolean)
    .flatMap((dir) => [join(dir, 'claude.exe'), join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')])
    .find((file) => existsSync(file)) ?? 'claude';
}

export class Registry {
  constructor(folders) { this.folders = folders; }

  /** A session reported itself from this folder. */
  add(folder) {
    if (!this.folders.some((known) => sameSessions(known, folder))) this.folders.push(resolve(folder));
  }

  /** The folders that exist: Claude Code need not be installed, and not every account need have been used. */
  present() { return this.folders.filter((folder) => existsSync(folder)); }

  /** What Claude itself registered, each with its `folder`. */
  entries() {
    return this.folders.flatMap((folder) => {
      let files = [];
      try { files = readdirSync(sessionsOf(folder)); } catch { /* no session has run there */ }
      return files.filter((name) => /^\d+\.json$/.test(name)).map((name) => readJson(join(sessionsOf(folder), name)))
        .filter((entry) => entry && entry.entrypoint !== MARK).map((entry) => ({ ...entry, folder }));
    });
  }

  at(pipe) { return this.entries().find((entry) => entry.messagingSocketPath === pipe); }
  of(pid) { return this.entries().find((entry) => String(entry.pid) === String(pid)); }

  entryFile(folder, pid) { return join(sessionsOf(folder), `${pid}.json`); }
  keyFile(folder, pid, pipe) {
    return join(sessionsOf(folder), `${pid}.${createHash('sha256').update(WINDOWS ? pipe.toLowerCase() : pipe).digest('hex')}.key`);
  }

  key({ folder, pid, messagingSocketPath: pipe }) { return readJson(this.keyFile(folder, pid, pipe)); }

  /** Show a session in a folder that is not its own. */
  show(folder, entry, key) {
    if (key) writeFileSync(this.keyFile(folder, entry.pid, entry.messagingSocketPath), JSON.stringify(key), { mode: 0o600 });
    writeFileSync(this.entryFile(folder, entry.pid), JSON.stringify({ ...entry, folder: undefined, entrypoint: MARK }), { mode: 0o600 });
  }

  /** Clear away what a session left behind that could not do so itself. */
  forget(folder, { pid, messagingSocketPath: pipe }) {
    if (readJson(this.entryFile(folder, pid))?.messagingSocketPath === pipe) rmSync(this.entryFile(folder, pid), { force: true });
    rmSync(this.keyFile(folder, pid, pipe), { force: true });
  }

  shows(folder, pid) { return existsSync(this.entryFile(folder, pid)); }

  /** Take back what `show` wrote. The process id may have gone to a Claude session since. */
  hide(folder, pid, pipe) {
    const entry = readJson(this.entryFile(folder, pid));
    if (entry?.entrypoint === MARK && entry.messagingSocketPath === pipe) rmSync(this.entryFile(folder, pid), { force: true });
    rmSync(this.keyFile(folder, pid, pipe), { force: true });
  }
}
