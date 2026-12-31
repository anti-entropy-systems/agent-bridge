// The app-server every bridged Codex window shares. It belongs to no window and not to the bridge daemon either: whoever
// needs it first starts it, and it keeps running when the daemon restarts. Its fixed port is how everyone finds it again.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cleanEnv } from '../client.mjs';
import { lacksElevation } from '../config.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

export const CODEX_HOME = process.env.CODEX_HOME ?? join(homedir(), '.codex');
export const portOf = (config) => config.codex?.port ?? config.port + 1;
const dirOf = (config) => join(config.home, 'codex');

/** The npm install of Codex on PATH: its launcher script, version, and the folder holding the native program. */
export function findCodex() {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    for (const modules of [join(dir, 'node_modules'), join(dir, '..', 'lib', 'node_modules')]) {
      const launcher = join(modules, '@openai', 'codex', 'bin', 'codex.js');
      if (!existsSync(launcher)) continue;
      const manifest = createRequire(launcher).resolve(`@openai/codex-${process.platform}-${process.arch}/package.json`);
      const vendor = join(dirname(manifest), 'vendor');
      const native = join(vendor, readdirSync(vendor)[0]);
      return { launcher, native, version: /^[\d.]+/.exec(JSON.parse(readFileSync(manifest, 'utf8')).version)[0] };
    }
  }
  throw new Error('Codex was not found on PATH. The bridge needs its npm install: npm install -g @openai/codex');
}

export function serverToken(config) {
  mkdirSync(dirOf(config), { recursive: true });
  const file = join(dirOf(config), 'token');
  try { writeFileSync(file, randomBytes(24).toString('hex'), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return { file, token: readFileSync(file, 'utf8').trim() };
}

/**
 * Windows cannot replace a running program, so a server running from the npm folder would make `npm install` fail.
 * It runs from hard links instead, which cost no space.
 */
function programFor({ native, version }, config) {
  const name = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const bin = join(dirOf(config), 'bin');
  const own = join(bin, version);
  if (!existsSync(own)) {
    const partial = `${own}.${process.pid}`;
    const link = (from, to) => { try { linkSync(from, to); } catch { copyFileSync(from, to); } };
    cpSync(native, partial, { recursive: true, filter: (from, to) => {
      if (!/\.exe$/i.test(from)) return true;
      mkdirSync(dirname(to), { recursive: true });
      link(from, to);
      return false;
    } });
    try { renameSync(partial, own); } catch (error) { rmSync(partial, { recursive: true, force: true }); if (!existsSync(own)) throw error; }
    for (const old of readdirSync(bin)) {
      if (old !== version) { try { rmSync(join(bin, old), { recursive: true }); } catch { /* still running */ } }
    }
  }
  return join(own, 'bin', name);
}

const toml = (value) => (/['\n]/.test(value) ? JSON.stringify(value) : `'${value}'`);

function serverArgs(config) {
  const env = Object.entries(process.env).filter(([key]) => /^AGENT_BRIDGE_(HOME|PORT)$/.test(key)).map(([k, v]) => `${k}=${toml(v)}`);
  const mcp = `{command=${toml(process.execPath)},args=[${toml(join(ROOT, 'bin', 'mcp.mjs'))},'codex'],env={${env}},tool_timeout_sec=130}`;
  return [
    // A thread nobody watches closes at once, which is how a closed window is noticed.
    '-c', 'thread_unload_delay_secs=0',
    // Codex on a shared server has its own codex_tui tools but no way to send; this adds one under the name its models know.
    // It must not go into the user's config: beside a plain window's own codex_tui it would hide that one's send tool.
    '-c', `mcp_servers.codex_tui=${mcp}`,
    'app-server', '--listen', `ws://127.0.0.1:${portOf(config)}`,
    '--ws-auth', 'capability-token', '--ws-token-file', serverToken(config).file,
  ];
}

function startServer(config) {
  if (lacksElevation(config)) throw new Error('the shared Codex server has to be started from a terminal with administrator rights');
  const program = programFor(findCodex(), config);
  const options = { cwd: dirOf(config), env: cleanEnv(), stdio: 'ignore', windowsHide: true };
  if (process.platform !== 'win32') return void spawn(program, serverArgs(config), { ...options, detached: true }).unref();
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

  call(method, params = {}, timeout = 30_000) {
    const id = this.last += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error(`Codex did not answer ${method}`)); }, timeout);
      const settle = (done) => (value) => { clearTimeout(timer); done(value); };
      this.waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() { this.socket.close(); }
}
