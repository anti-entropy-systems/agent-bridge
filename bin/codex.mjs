#!/usr/bin/env node
// Use in place of `codex`: node codex.mjs <codex arguments>
// New, resumed and forked windows open on the shared Codex server, where other sessions can reach them. Everything else,
// and every window when that server is not to be had, goes to Codex unchanged.
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Rpc, ensureServer, findCodex, serverToken } from '../src/adapters/codex-server.mjs';
import { completeServer, permitMessages, settingsIn, skipCatalogue, startRelay, useEnvironment, windowArgs } from '../src/adapters/codex-window.mjs';
import { call } from '../src/client.mjs';
import { lacksElevation, loadConfig, logger } from '../src/config.mjs';
import { languageOf, speak } from '../src/text.mjs';

const TOKEN = 'AGENT_BRIDGE_CODEX_TOKEN';
/** The bridge passes this when it opens a window itself, to recognise the session that appears. */
const LAUNCH = '--bridge-launch';

const args = process.argv.slice(2);
const launch = args[0] === LAUNCH ? args.splice(0, 2)[1] : null;
const { launcher, program } = findCodex();

async function share() {
  const cwd = process.cwd();
  if (!process.stdin.isTTY || windowArgs(args, cwd, []) === null) return args;
  const plan = windowArgs(args, cwd, []);
  if (plan.because) throw new Error(plan.because);

  const config = loadConfig();
  speak(languageOf(config));
  if (lacksElevation(config)) throw new Error('this terminal has no administrator rights');
  await ensureServer(config);
  const rpc = await Rpc.open(config);
  let policy;
  let instructions;
  try {
    // Codex lists every setting there is, with null for those the user has not made.
    const { config: usual } = await rpc.call('config/read', { cwd });
    policy = Object.values(usual.shell_environment_policy ?? {}).some((value) => value !== null);
    instructions = usual.developer_instructions;
  } finally { rpc.close(); }
  if (policy) process.stderr.write('agent-bridge: config.toml sets shell_environment_policy, so commands get the shared server\'s environment, not this terminal\'s\n');

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CODEX_THREAD_ID|AGENT_BRIDGE_CODEX_TOKEN)$/i.test(key)));
  const settings = settingsIn(args);
  let tag = launch && `agent_bridge_${launch}`;
  const relay = await startRelay({
    target: () => ensureServer(config),
    log: logger('codex-window'),
    edit(request) {
      if (!request.params.ephemeral) request.params.config = { ...request.params.config, ...settings };
      skipCatalogue(request.params, config.codex);
      if (!policy) useEnvironment(request, env);
      completeServer(request.params);
      if (config.codex?.mayMessage !== false) permitMessages(request.params, instructions);
      if (tag && request.method === 'thread/start' && !request.params.ephemeral) { request.params.threadSource = tag; tag = null; }
    },
    // The bridge learns here which window a session is in, and what the user calls it.
    opened(threadId) {
      const { AGENT_BRIDGE_PEER } = process.env;
      call('POST', '/hook', { agent: 'codex', event: 'window', payload: { threadId, pid: process.pid }, env: { AGENT_BRIDGE_PEER } })
        .catch((error) => logger('codex-window')('warn', `could not report the window of ${threadId}`, error));
    },
  });
  process.env[TOKEN] = serverToken(config).token;
  // The daemon notices windows by watching the server, so it has to be running.
  call('GET', '/health').catch((error) => logger('codex-window')('warn', 'the bridge daemon did not start', error));
  return windowArgs(args, cwd, ['--remote', `ws://127.0.0.1:${relay.port}`, '--remote-auth-token-env', TOKEN]).args;
}

const final = await share().catch((error) => {
  process.stderr.write(`agent-bridge: opening plain Codex, which gets messages only between its turns (${error.message})\n`);
  return args;
});

// This process stays for as long as the window is open, because the relay lives in it. Only on Windows does Codex's own
// launcher leave it that way; elsewhere it turns the process into Codex.
if (launcher && process.platform === 'win32') {
  process.argv = [process.execPath, launcher, ...final];
  await import(pathToFileURL(launcher));
} else {
  const codex = launcher ? spawn(process.execPath, [launcher, ...final], { stdio: 'inherit' }) : spawn(program, final, { stdio: 'inherit' });
  for (const signal of ['SIGTERM', 'SIGHUP']) process.on(signal, () => codex.kill(signal));
  process.on('SIGINT', () => {}); // Ctrl+C reaches Codex by itself
  codex.once('error', (error) => { process.stderr.write(`agent-bridge: could not start Codex (${error.message})\n`); process.exit(1); });
  codex.once('exit', (code, signal) => {
    if (signal) {
      // Killed, it leaves the terminal set up for itself: other screen, mouse reports, no cursor, no echo.
      process.stdout.write('\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[?25h');
      spawnSync('stty', ['sane'], { stdio: 'inherit' });
    }
    process.exit(code ?? 1);
  });
}
