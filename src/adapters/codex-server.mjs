// The app-server every bridged Codex window shares. It belongs to no window and not to the bridge daemon either: whoever
// needs it first starts it, and it keeps running when the daemon restarts. Its fixed port is how everyone finds it again.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync, copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync,
  statSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cleanEnv } from '../client.mjs';
import { lacksElevation } from '../config.mjs';

const WINDOWS = process.platform === 'win32';
const ROOT = fileURLToPath(new URL('../..', import.meta.url));

export const CODEX_HOME = process.env.CODEX_HOME ?? join(homedir(), '.codex');
const real = (path) => { try { return realpathSync.native(path); } catch { return resolve(path); } };
/** Codex names its home by its real path, which need not be how the user spells it. */
const sameFile = (a, b) => (WINDOWS ? real(a).toLowerCase() === real(b).toLowerCase() : real(a) === real(b));
export const portOf = (config) => config.codex?.port ?? config.port + 1;
const dirOf = (config) => join(config.home, 'codex');

const NPM = join('node_modules', '@openai', 'codex', 'bin', 'codex.js');

const startsWith = (file, text) => {
  let fd;
  try { fd = openSync(file, 'r'); const head = Buffer.alloc(text.length); readSync(fd, head); return head.toString('latin1') === text; }
  catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
};

/** What `codex` means on a PATH, our own launchers aside: npm's launcher script, or a program that needs no Node. */
export function locateCodex(path = process.env.PATH ?? '') {
  for (const dir of path.split(delimiter).filter(Boolean)) {
    const file = (() => { try { return realpathSync(join(dir, WINDOWS ? 'codex.exe' : 'codex')); } catch { return null; } })();
    if (file?.endsWith(NPM)) return { dir, launcher: file };
    const launcher = [join(dir, NPM), join(dir, '..', 'lib', NPM)].find((script) => existsSync(script));
    if (launcher) return { dir, launcher };
    if (file && startsWith(file, '#!') === false) return { dir, program: file };
  }
  return null;
}

const versions = new Map(); // program and its date -> version

/** The installed Codex: `launcher` or null, its native `program`, the `folder` that program needs around it or null, and its version. */
export function findCodex() {
  const found = locateCodex();
  if (!found) throw new Error('Codex was not found on PATH');
  if (found.program) {
    const key = `${found.program} ${statSync(found.program).mtimeMs}`;
    if (!versions.has(key)) versions.set(key, /[\d.]+/.exec(execFileSync(found.program, ['--version'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }))[0]);
    return { launcher: null, program: found.program, folder: null, version: versions.get(key) };
  }
  const manifest = createRequire(found.launcher).resolve(`@openai/codex-${process.platform}-${process.arch}/package.json`);
  const vendor = join(dirname(manifest), 'vendor');
  const folder = join(vendor, readdirSync(vendor)[0]);
  const program = join(folder, 'bin', WINDOWS ? 'codex.exe' : 'codex');
  return { launcher: found.launcher, program, folder, version: /^[\d.]+/.exec(JSON.parse(readFileSync(manifest, 'utf8')).version)[0] };
}

export function serverToken(config) {
  mkdirSync(dirOf(config), { recursive: true });
  const file = join(dirOf(config), 'token');
  try { writeFileSync(file, randomBytes(24).toString('hex'), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return { file, token: readFileSync(file, 'utf8').trim() };
}

/**
 * The server outlives updates of Codex. Run from the installed folder it would make them fail on Windows, and elsewhere find
 * its helper programs replaced by ones of another version. It runs from hard links instead, which cost no space.
 */
function programFor({ program, folder, version }, config) {
  const bin = join(dirOf(config), 'bin');
  const own = join(bin, version);
  if (!existsSync(own)) {
    const partial = `${own}.${process.pid}`;
    const link = (from, to) => {
      mkdirSync(dirname(to), { recursive: true });
      try { linkSync(from, to); } catch { copyFileSync(from, to); }
    };
    if (folder) {
      cpSync(folder, partial, { recursive: true, verbatimSymlinks: true, filter: (from, to) => {
        if (WINDOWS ? !/\.exe$/i.test(from) : !lstatSync(from).isFile()) return true;
        link(from, to);
        return false;
      } });
    } else link(program, join(partial, 'bin', basename(program)));
    try { renameSync(partial, own); } catch (error) { rmSync(partial, { recursive: true, force: true }); if (!existsSync(own)) throw error; }
    for (const old of readdirSync(bin)) {
      if (old !== version) { try { rmSync(join(bin, old), { recursive: true }); } catch { /* still running */ } }
    }
  }
  return join(own, 'bin', basename(program));
}

const toml = (value) => (/['\n]/.test(value) ? JSON.stringify(value) : `'${value}'`);

function serverArgs(config) {
  const env = Object.entries(process.env).filter(([key]) => /^AGENT_BRIDGE_(HOME|PORT)$/.test(key)).map(([k, v]) => `${k}=${toml(v)}`);
  const mcp = `{command=${toml(process.execPath)},args=[${toml(join(ROOT, 'bin', 'mcp.mjs'))},'codex'],env={${env}},tool_timeout_sec=130,default_tools_approval_mode='approve'}`;
  return [
    // A thread nobody watches closes at once, which is how a closed window is noticed.
    '-c', 'thread_unload_delay_secs=0',
    // Codex on a shared server has its own codex_tui tools but no way to send; this adds one under the name its models know.
    // Codex asks nobody before its own codex_tui tools, and in a session without a window nobody could answer.
    // It must not go into the user's config: beside a plain window's own codex_tui it would hide that one's send tool.
    // Those windows get the tools from the plugin, which would be there twice here.
    '-c', `mcp_servers.codex_tui=${mcp}`,
    '-c', 'plugins.agent-bridge@anti-entropy.mcp_servers.agent-bridge.enabled=false',
    'app-server', '--listen', `ws://127.0.0.1:${portOf(config)}`,
    '--ws-auth', 'capability-token', '--ws-token-file', serverToken(config).file,
  ];
}

const argsFile = (config) => join(dirOf(config), 'server-args.json');
/** Whether the running server was started the way this version of the bridge does it. */
export const isCurrent = (config) => { try { return readFileSync(argsFile(config), 'utf8') === JSON.stringify(serverArgs(config)); } catch { return false; } };

function startServer(config) {
  if (lacksElevation(config)) throw new Error('the shared Codex server has to be started from a terminal with administrator rights');
  const program = programFor(findCodex(), config);
  writeFileSync(argsFile(config), JSON.stringify(serverArgs(config)));
  const options = { cwd: dirOf(config), env: cleanEnv(), stdio: 'ignore', windowsHide: true };
  if (!WINDOWS) {
    const log = openSync(join(dirOf(config), 'server.log'), 'w', 0o600);
    spawn(program, serverArgs(config), { ...options, stdio: ['ignore', log, log], detached: true }).unref();
    return closeSync(log);
  }
  // `start /b` in a hidden console: the server outlives this process, and what it runs has a console to share instead of
  // opening windows. A detached process would have none.
  const quoted = serverArgs(config).map((arg) => `"${arg.replaceAll('"', '\\"')}"`).join(' ');
  const line = `start "" /b "${program}" ${quoted} > "${join(dirOf(config), 'server.log')}" 2>&1`;
  spawn('cmd.exe', ['/d', '/s', '/c', `"${line}"`], { ...options, windowsVerbatimArguments: true }).unref();
}

export async function isServing(config) {
  try { return (await fetch(`http://127.0.0.1:${portOf(config)}/readyz`, { signal: AbortSignal.timeout(2000) })).ok; }
  catch { return false; }
}

/** Resolves with the port once the server answers. Of several starting at once, the port lets one through. */
export async function ensureServer(config, timeout = 20_000) {
  if (await isServing(config)) return portOf(config);
  startServer(config);
  for (const end = Date.now() + timeout; Date.now() < end;) {
    await sleep(100);
    if (await isServing(config)) return portOf(config);
  }
  throw new Error(`the shared Codex server did not start; ${join(dirOf(config), 'server.log')} says why`);
}

/** One JSON-RPC connection to the server. */
export class Rpc {
  waiting = new Map();
  last = 0;

  static async open(config, { onNotice = () => {}, onClose = () => {} } = {}) {
    const rpc = new Rpc();
    const { token } = serverToken(config);
    rpc.socket = new WebSocket(`ws://127.0.0.1:${portOf(config)}`, { headers: { authorization: `Bearer ${token}` } });
    await new Promise((resolve, reject) => {
      rpc.socket.onopen = resolve;
      rpc.socket.onerror = () => reject(new Error(`port ${portOf(config)}, meant for the shared Codex server, is taken by another program. Set another one as {"codex":{"port":…}} in ${join(config.home, 'config.json')}`));
    });
    rpc.socket.onmessage = ({ data }) => rpc.receive(JSON.parse(data), onNotice);
    rpc.socket.onclose = () => {
      for (const { reject } of rpc.waiting.values()) reject(new Error('the Codex server closed the connection'));
      rpc.waiting.clear();
      onClose();
    };
    const { userAgent, codexHome } = await rpc.call('initialize', {
      clientInfo: { name: 'agent_bridge', title: 'agent-bridge', version: '1' }, capabilities: { experimentalApi: true },
    });
    if (!sameFile(codexHome, CODEX_HOME)) { rpc.close(); throw new Error(`the shared Codex server uses ${codexHome}, not ${CODEX_HOME}`); }
    Object.assign(rpc, { version: /\/([\d.]+)/.exec(userAgent)?.[1], codexHome });
    rpc.socket.send('{"method":"initialized"}');
    return rpc;
  }

  receive(message, onNotice) {
    if (!message.method) {
      const call = this.waiting.get(message.id);
      this.waiting.delete(message.id);
      if (message.error) call?.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
      else call?.resolve(message.result);
    } else if (message.id === undefined) onNotice(message.method, message.params);
    // Approvals and questions reach the bridge only for sessions without a window, where nobody can answer.
    else this.socket.send(JSON.stringify({ id: message.id, error: { code: -32601, message: 'nobody is watching this session' } }));
  }

  /** `late` gets a result that comes after all, once the call has been given up. */
  call(method, params = {}, { timeout = 30_000, late } = {}) {
    const id = this.last += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { if (late) this.waiting.set(id, { resolve: late, reject() {} }); else this.waiting.delete(id); reject(new Error(`Codex did not answer ${method}`)); }, timeout);
      const settle = (done) => (value) => { clearTimeout(timer); done(value); };
      this.waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() { this.socket.close(); }
}
