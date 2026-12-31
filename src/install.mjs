// Installs the plugin the way each agent's own users would: Claude Code and Codex take it from a marketplace, Antigravity
// reads it from its plugin folder. On top of that come launchers, because Codex windows have to be opened through the bridge.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findCodex, locateCodex } from './adapters/codex-server.mjs';
import { claudeFolders, claudeProgram, envFor } from './adapters/claude-registry.mjs';
import { cleanEnv } from './client.mjs';
import { loadConfig } from './config.mjs';
import { VERSION } from './mcp.mjs';

const WINDOWS = process.platform === 'win32';
const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');
const SOURCE = 'anti-entropy-systems/agent-bridge';
// Not called like the plugin: Codex shows its models the folder of the skill, and they take a name that comes twice in a row for one.
const MARKET = 'anti-entropy';
const PLUGIN = `agent-bridge@${MARKET}`;
/** What it was called before that. */
const FORMER = { market: 'agent-bridge', plugin: 'agent-bridge@agent-bridge' };
const MARK = 'agent-bridge launcher';
const FOR_ANTIGRAVITY = ['plugin.json', 'mcp_config.json', 'package.json', 'skills', 'bin', 'src', 'web'];

/** Run an agent's own command line. A session's variables would make it act as that session's child. */
function runAgent(agent, args, env = cleanEnv()) {
  const { launcher, program } = agent === 'codex' ? findCodex() : { program: claudeProgram() };
  const [file, before] = launcher ? [process.execPath, [launcher]] : [program, []];
  try { return execFileSync(file, [...before, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, windowsHide: true }); }
  catch (error) { throw new Error(`"${agent} ${args.join(' ')}" failed: ${(error.stderr || error.stdout || error.message).trim()}`); }
}

const same = (a, b) => (WINDOWS ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));

function launchers() {
  const script = join(ROOT, 'bin', 'codex.mjs');
  const shell = { codex: `#!/bin/sh\n# ${MARK}\nexec node "${script.replaceAll('\\', '/')}" "$@"\n` };
  if (!WINDOWS) return shell;
  return {
    ...shell,
    'codex.cmd': `@rem ${MARK}\r\n@node "${script}" %*\r\n`,
    'codex.ps1': `# ${MARK}\r\nif ($MyInvocation.ExpectingInput) { $input | & node "${script}" $args } else { & node "${script}" $args }\r\nexit $LASTEXITCODE\r\n`,
  };
}

/** The launcher files and what is there now. Throws if they could not work, or would replace something else. */
function launcherFiles(home, path) {
  const own = join(home, '.local', 'bin');
  const folders = path.split(delimiter).filter(Boolean);
  const elsewhere = locateCodex(folders.filter((dir) => !same(dir, own)).join(delimiter));
  if (!elsewhere) return [];
  const at = folders.findIndex((dir) => same(dir, own));
  if (at < 0 || at > folders.indexOf(elsewhere.dir)) {
    throw new Error(`${own} has to be on PATH before ${elsewhere.dir}, so that "codex" opens windows on the shared Codex server${
      WINDOWS ? '' : '. Add this to your shell\'s startup file, open a new terminal and try again: export PATH="$HOME/.local/bin:$PATH"'}`);
  }
  return Object.entries(launchers()).map(([name, text]) => {
    const file = join(own, name);
    const present = existsSync(file);
    if (present && !readFileSync(file, 'utf8').includes(MARK)) throw new Error(`${file} exists and is not this bridge's; move it away first`);
    return { file, text, present };
  });
}

const antigravityFolder = (home) => join(home, '.gemini', 'config', 'plugins', 'agent-bridge');

/** The App looks at the files whenever they change, and Windows deletes nothing that is in use. `maxRetries` ignores EPERM. */
function remove(path) {
  for (let tries = 20; ; tries -= 1) {
    try { return rmSync(path, { recursive: true }); }
    catch (error) { if (!tries || !/^(EPERM|EBUSY|EACCES|ENOTEMPTY)$/.test(error.code)) throw error; }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
}

/** Empties the folder but keeps it: the App runs the plugin's server from inside it, so Windows would not delete it. */
function clearAntigravity(folder) {
  const found = lstatSync(folder, { throwIfNoEntry: false });
  if (!found) return false;
  // What a link leads to belongs to somebody else.
  if (found.isSymbolicLink()) { unlinkSync(folder); return true; }
  const manifest = join(folder, 'plugin.json');
  if (readdirSync(folder).length && (!existsSync(manifest) || JSON.parse(readFileSync(manifest, 'utf8')).name !== 'agent-bridge')) {
    throw new Error(`${folder} exists and is not this bridge's; move it away first`);
  }
  // The manifest goes last, so that a folder that could not be emptied is still known as the bridge's.
  const names = readdirSync(folder).sort((a, b) => (a === 'plugin.json') - (b === 'plugin.json'));
  for (const name of names) remove(join(folder, name));
  return true;
}

/** One plugin per account of Claude Code: each has its own settings. */
const accountsOf = (home, env, dirs) => claudeFolders({ dirs, env, home }).filter((folder) => existsSync(folder))
  .map((folder) => ({ folder, env: envFor(folder, cleanEnv(env), { env, home }) }));

/** Both agents know a marketplace by its source: as long as the former name is there, the present one cannot be added. */
function retire(run, agent, env) {
  for (const args of [[agent === 'claude' ? 'uninstall' : 'remove', FORMER.plugin], ['marketplace', 'remove', FORMER.market]]) {
    try { run(agent, ['plugin', ...args], env); } catch { /* was not there */ }
  }
}

/** Codex reports an error if it cannot delete the folder of the old version, which an open session may be using. The new one is in place by then. */
function addToCodex(home, run) {
  try { run('codex', ['plugin', 'add', PLUGIN]); }
  catch (error) {
    const manifest = join(home, '.codex', 'plugins', 'cache', MARKET, PLUGIN.split('@')[0], VERSION, '.codex-plugin', 'plugin.json');
    if (!existsSync(manifest)) throw error;
  }
}

/** `failed` is told about an agent that could not be served. The others still are. */
export function install({
  source = SOURCE, home = homedir(), path = process.env.PATH ?? '', env = process.env, claudeDirs = loadConfig().claude?.dirs, run = runAgent,
  failed = (error) => { throw error; },
} = {}) {
  const done = [];
  const files = existsSync(join(home, '.codex')) ? launcherFiles(home, path) : [];
  const serve = (work) => { try { done.push(work()); } catch (error) { failed(error); } };

  for (const account of accountsOf(home, env, claudeDirs)) {
    serve(() => {
      retire(run, 'claude', account.env);
      run('claude', ['plugin', 'marketplace', 'add', source], account.env);
      run('claude', ['plugin', 'marketplace', 'update', MARKET], account.env);
      run('claude', ['plugin', 'install', PLUGIN], account.env);
      run('claude', ['plugin', 'update', PLUGIN], account.env);
      return `Claude Code: ${PLUGIN} in ${account.folder}`;
    });
  }
  if (files.length) {
    serve(() => {
      retire(run, 'codex');
      try { run('codex', ['plugin', 'marketplace', 'add', source]); }
      catch {
        // Codex keeps a marketplace's first source; Claude Code moves to the new one by itself.
        run('codex', ['plugin', 'marketplace', 'remove', MARKET]);
        run('codex', ['plugin', 'marketplace', 'add', source]);
      }
      if (!existsSync(source)) run('codex', ['plugin', 'marketplace', 'upgrade', MARKET]);
      addToCodex(home, run);
      mkdirSync(join(home, '.local', 'bin'), { recursive: true });
      for (const { file, text } of files) writeFileSync(file, text, { mode: 0o755 });
      return `Codex: ${PLUGIN}, and "codex" in ${join(home, '.local', 'bin')}`;
    });
  }
  if (existsSync(join(home, '.gemini', 'config'))) {
    serve(() => {
      const folder = antigravityFolder(home);
      clearAntigravity(folder);
      mkdirSync(folder, { recursive: true });
      for (const name of FOR_ANTIGRAVITY) cpSync(join(ROOT, name), join(folder, name), { recursive: true });
      return `Antigravity: ${folder}`;
    });
  }
  return done;
}

export function uninstall({ home = homedir(), path = process.env.PATH ?? '', env = process.env, claudeDirs = loadConfig().claude?.dirs, run = runAgent } = {}) {
  const done = [];
  const attempt = (agent, commands, ...more) => {
    for (const args of commands) {
      try { run(agent, ['plugin', ...args], ...more); done.push(`${agent}: ${args.join(' ')}`); }
      catch (error) { done.push(`${agent}: nothing removed (${error.message})`); }
    }
  };
  for (const account of accountsOf(home, env, claudeDirs)) attempt('claude', [['uninstall', PLUGIN], ['marketplace', 'remove', MARKET]], account.env);
  if (existsSync(join(home, '.codex'))) {
    attempt('codex', [['remove', PLUGIN], ['marketplace', 'remove', MARKET]]);
    for (const { file, present } of launcherFiles(home, path)) if (present) { rmSync(file); done.push(`removed ${file}`); }
  }
  const folder = antigravityFolder(home);
  if (clearAntigravity(folder)) {
    try { rmSync(folder, { recursive: true, force: true }); } catch { /* empty, and gone once the App lets go of it */ }
    done.push(`removed ${folder}`);
  }
  return done;
}
