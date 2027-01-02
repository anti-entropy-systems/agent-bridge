import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { lacksElevation, loadConfig, loadToken } from './config.mjs';
import { say } from './text.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

/** Variables that would make the daemon, and every agent it later launches, look like a child of this session, or give them its name. */
const INHERITED = /^(CLAUDE|CODEX_THREAD|CODEX_SANDBOX|ANTIGRAVITY|AGENT_BRIDGE_PEER$)/i;

export const cleanEnv = (env = process.env) =>
  Object.fromEntries(Object.entries(env).filter(([key]) => !INHERITED.test(key) || key === 'CLAUDE_CONFIG_DIR'));

async function request(config, method, path, body, timeout) {
  const res = await fetch(`http://127.0.0.1:${config.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${loadToken()}`, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const data = await res.json();
  if (res.status === 401) throw Object.assign(new Error(`port ${config.port} belongs to another bridge, such as one of another user. Set a different one as {"port":…} in ${join(config.home, 'config.json')}`), { status: 401 });
  if (!res.ok) throw Object.assign(new Error(data.error ?? `HTTP ${res.status}`), { status: res.status });
  return data;
}

/** The one that answered is just going away. Only what changes nothing may be asked twice. */
const cutOff = (error) => ['ECONNRESET', 'UND_ERR_SOCKET'].includes(error.cause?.code);
const notUp = (error) => error.cause?.code === 'ECONNREFUSED' || error.status === 503;

function spawnDaemon(config) {
  if (lacksElevation(config)) {
    throw new Error(say('may not start'));
  }
  const script = join(HERE, 'daemon.mjs');
  const options = { windowsHide: true, stdio: 'ignore', cwd: config.home, env: cleanEnv() };
  if (process.platform !== 'win32') return void spawn(process.execPath, [script], { ...options, detached: true }).unref();
  // Agents end their process tree, or a job that `detached` does not leave, when a command or the App itself ends.
  // A process created by WMI belongs to neither, and keeps the caller's rights and desktop.
  const command = `"${process.execPath}" "${script}"`.replaceAll("'", "''");
  spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $env = [string[]](Get-ChildItem Env: | ForEach-Object { "$($_.Name)=$($_.Value)" })
    $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0; EnvironmentVariables = $env }
    Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
      CommandLine = '${command}'; CurrentDirectory = (Get-Location).Path; ProcessStartupInformation = $startup }`], options).unref();
  return undefined;
}

/** Call the daemon, starting it first if nothing is listening. */
export async function call(method, path, body, { timeout = 10_000, start = true } = {}) {
  const config = loadConfig();
  const deadline = Date.now() + timeout;
  let spawned = false;
  for (;;) {
    try { return await request(config, method, path, body, Math.max(1, deadline - Date.now())); }
    catch (error) {
      const again = method === 'GET' && cutOff(error);
      if (!start || !(notUp(error) || again) || Date.now() + 100 >= deadline) throw error;
      if (!spawned && !again && error.status !== 503) { spawnDaemon(config); spawned = true; }
      await sleep(100);
    }
  }
}
