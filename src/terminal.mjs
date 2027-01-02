// Opens a command in a terminal window of its own, where the user can watch it and take over.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { BridgeError } from './core.mjs';

/** How the usual terminals of Linux take a title and a command. The first one found is used. */
const LINUX = [
  ['x-terminal-emulator', (title, file) => ['-T', title, '-e', file]],
  ['gnome-terminal', (title, file) => ['--title', title, '--', file]],
  ['ptyxis', (title, file) => ['--new-window', '--title', title, '--', file]],
  ['konsole', (title, file) => ['-p', `tabtitle=${title}`, '-e', file]],
  ['xfce4-terminal', (title, file) => ['-T', title, '-x', file]],
  ['kitty', (title, file) => ['--title', title, file]],
  ['alacritty', (title, file) => ['-T', title, '-e', file]],
  ['ghostty', (title, file) => [`--title=${title}`, '-e', file]],
  ['foot', (title, file) => ['-T', title, file]],
  ['wezterm', (title, file) => ['start', '--', file]],
  ['xterm', (title, file) => ['-T', title, '-e', file]],
];
/** Belongs to the terminal a process runs in, not to the process. */
const OF_A_TERMINAL = /^(TERM|TERM_.*|COLORTERM|COLUMNS|LINES|SHLVL|PWD|OLDPWD|_|WINDOWID|TTY|VTE_VERSION|TMUX.*|STY|KITTY_.*|ITERM_.*|LC_TERMINAL.*)$/;

const RUNNER = fileURLToPath(new URL('../bin/window.mjs', import.meta.url));

const quote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;
const onPath = (name, path) => path.split(delimiter).some((dir) => {
  try { accessSync(join(dir, name), constants.X_OK); return true; } catch { return false; }
});

/** Terminals differ in whether they pass on arguments, folder and environment, so all of that goes into a script. */
export function script({ command, args, cwd, env }) {
  const exports = Object.entries(env).filter(([key]) => /^[A-Za-z_]\w*$/.test(key) && !OF_A_TERMINAL.test(key));
  return ['#!/bin/sh', 'rm -f "$0"', ...exports.map(([key, value]) => `export ${key}=${quote(value)}`),
    `cd ${quote(cwd)} || exit`, `exec ${[command, ...args].map(quote).join(' ')}`, ''].join('\n');
}

/** The program that opens the window, and its arguments. `choice` is `terminal` in config.json. */
export function opener({ title, file, choice, platform = process.platform, env = process.env }) {
  if (Array.isArray(choice)) return [choice[0], [...choice.slice(1), file]];
  if (platform === 'darwin') return ['open', ['-a', choice ?? (env.TERM_PROGRAM === 'iTerm.app' ? 'iTerm' : 'Terminal'), file]];
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
    throw new BridgeError('the bridge has no display to open a window on (neither DISPLAY nor WAYLAND_DISPLAY is set). Dispatch with visible: false instead');
  }
  const name = choice ?? env.TERMINAL;
  const [program, line] = LINUX.find(([known]) => (name ? known === name : onPath(known, env.PATH ?? ''))) ?? [name, (_, path) => ['-e', path]];
  if (!program) {
    throw new BridgeError(`found no terminal program to open a window with. Dispatch with visible: false instead, or have the user name one as "terminal" in config.json: ${LINUX.map(([known]) => known).join(', ')}, or a list such as ["myterm", "-e"]`);
  }
  return [program, line(title, file)];
}

/** Resolves once the terminal has been asked to open; the command may take a little longer to run. */
export async function openTerminal({ title, command, args, cwd, env, config }) {
  if (process.platform === 'win32') {
    const runs = [process.execPath, RUNNER, Buffer.from(JSON.stringify({ command, args })).toString('base64url')];
    const line = ['-w', '0', 'new-tab', `--title=${title}`, '-d', cwd, '--', ...runs].map((arg) => arg.replaceAll(';', '\\;'));
    const options = { cwd, env, stdio: 'ignore', windowsHide: true };
    try { return await run('wt.exe', line, options); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    // Without Windows Terminal, a console window. cmd.exe has no way to escape a quote.
    const plain = [title, '/d', cwd, ...runs].map((arg) => (arg === '/d' ? arg : `"${arg.replaceAll('"', "'")}"`)).join(' ');
    return run('cmd.exe', ['/d', '/s', '/c', `"start ${plain}"`], { ...options, windowsVerbatimArguments: true });
  }
  const folder = join(config.home, 'windows');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, `${randomUUID()}.command`);
  const [program, line] = opener({ title, file, choice: config.terminal });
  // The script holds this environment. It removes itself when it runs; this is for a window that
  // never opens. iTerm asks the user first whether to run it, so there has to be time to answer.
  writeFileSync(file, script({ command, args, cwd, env }), { mode: 0o700 });
  setTimeout(() => rmSync(file, { force: true }), 10 * 60_000).unref();
  try { return await run(program, line, { cwd, env, stdio: ['ignore', 'ignore', 'pipe'], detached: true }); }
  catch (error) { rmSync(file, { force: true }); throw error; }
}

/** Some of these programs are the window and stay, others only ask one to open. Failing means doing so right away. */
async function run(program, args, options) {
  const child = spawn(program, args, options);
  let complaint = '';
  child.stderr?.setEncoding('utf8').on('data', (text) => { complaint = (complaint + text).slice(-500); });
  child.stderr?.unref?.();
  child.unref();
  const failed = new Promise((resolve, reject) => {
    child.once('error', (error) => reject(Object.assign(new BridgeError(`could not open a terminal window (${error.message}). Dispatch with visible: false instead`), { code: error.code })));
    child.once('exit', (code) => (code ? reject(new BridgeError(`${program} could not open a window: ${complaint.trim() || `exit code ${code}`}. Dispatch with visible: false instead`)) : resolve()));
  });
  await Promise.race([failed, sleep(1500)]);
  failed.catch(() => {});
}
