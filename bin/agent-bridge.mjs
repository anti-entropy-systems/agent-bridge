#!/usr/bin/env node
// Command line for people; agents use the MCP tools.
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { call } from '../src/client.mjs';
import { HOME } from '../src/config.mjs';
import { install, uninstall } from '../src/install.mjs';

const USAGE = `agent-bridge <command>
  dashboard [--print]        open the dashboard in the browser (--print only shows its address)
  status                     daemon and per-agent health
  sessions [query] [--all]   find sessions (--all includes ended ones)
  graph <session> [depth]    how a session relates to others
  send <session|"*"> <text>  write to a session, or to every live one, as the user
  dispatch <agent> <task>    start a session of claude, codex or antigravity, in this folder unless told otherwise
           [--cwd <folder>] [--name <name>] [--model <m>] [--effort <e>] [--permission-mode <mode>] [--hidden]
  set-model <session> [--model <m>] [--effort <e>]
  interrupt | close <session>
  start | stop | restart
  install [--from <source>]  install or update the plugin in Claude Code, Codex and Antigravity
                             (source: owner/repo[@ref] or a folder; the public repository by default)
  uninstall                  remove it from all of them`;

const tool = async (name, args) => (await call('POST', '/tool', { name, args })).text;

/** Do something in the user's name. An agent has its own tools for these, which say who it is. */
async function asUser(name, args) {
  const marker = Object.keys(process.env).find((key) => /^(CLAUDECODE$|CODEX_THREAD_ID$|ANTIGRAVITY_)/.test(key));
  if (marker) {
    throw new Error(`this command acts in the user's name, but ${marker} is set, so an agent seems to be running it. `
      + 'Agents have the agent-bridge tools for this; a person can use the dashboard or another terminal');
  }
  return (await call('POST', '/tool', { name, args, asUser: true }, { timeout: 120_000 })).text;
}

const parse = (args, options) => parseArgs({
  args, allowPositionals: true, options: Object.fromEntries(Object.entries(options).map(([key, type]) => [key, { type }])),
});

const BROWSER = {
  win32: ['rundll32.exe', 'url.dll,FileProtocolHandler'],
  darwin: ['open'],
}[process.platform] ?? ['xdg-open'];

const browse = (url) => new Promise((done, reject) => {
  const [command, ...args] = BROWSER;
  spawn(command, [...args, url], { stdio: 'ignore', detached: true }).once('error', reject).once('spawn', done).unref();
});

async function stop() {
  const { pid } = await call('GET', '/health', undefined, { start: false });
  await call('POST', '/stop', {}, { start: false });
  for (let i = 0; i < 100; i += 1) {
    try { process.kill(pid, 0); } catch { return pid; }
    await sleep(50);
  }
  throw new Error(`daemon ${pid} has not exited after 5 s; see ${HOME}\\daemon.log`);
}

const commands = {
  async status() {
    const { version, pid, agents } = await call('GET', '/health', undefined, { start: false });
    const lines = Object.entries(agents).map(([name, h]) => `  ${name}: ${h.ok ? 'ok' : 'NOT OK'}${h.degraded ? ` - ${h.degraded}` : ''}`);
    return [`agent-bridge ${version}, pid ${pid}, data in ${HOME}`, ...lines].join('\n');
  },
  sessions: (...args) => tool('list_sessions', {
    query: args.filter((a) => a !== '--all').join(' ') || undefined, include_ended: args.includes('--all'),
  }),
  graph(session, depth) {
    if (!session) throw new Error('graph needs a session id or name');
    return tool('session_graph', { session, depth: depth ? Number(depth) : undefined });
  },
  async dashboard(...args) {
    const { values: { print } } = parse(args, { print: 'boolean' });
    const { url } = await call('POST', '/dashboard', {});
    const problem = print ? null : await browse(url).then(() => null, (error) => error.message);
    return `${problem ? `Could not open a browser (${problem}).\n` : ''}${url}\nThis address works for 10 minutes. After that, `
      + `a browser that has used it once gets in at ${new URL(url).origin}/`;
  },
  send(to, ...words) {
    if (!to || !words.length) throw new Error('usage: agent-bridge send <session|"*"> <text>');
    return asUser('send_message', { to, message: words.join(' ') });
  },
  dispatch(...args) {
    const { values, positionals: [agent, ...words] } = parse(args, {
      cwd: 'string', name: 'string', model: 'string', effort: 'string', 'permission-mode': 'string', hidden: 'boolean',
    });
    if (!words.length) throw new Error('usage: agent-bridge dispatch <claude|codex|antigravity> <task> [options]');
    const { 'permission-mode': mode, hidden, cwd = '.', ...rest } = values;
    return asUser('dispatch', { agent, prompt: words.join(' '), cwd: resolve(cwd), permission_mode: mode, visible: !hidden, ...rest });
  },
  'set-model': (...args) => {
    const { values, positionals: [session] } = parse(args, { model: 'string', effort: 'string' });
    if (!session) throw new Error('usage: agent-bridge set-model <session> [--model <m>] [--effort <e>]');
    return asUser('set_model', { session, ...values });
  },
  interrupt(session) {
    if (!session) throw new Error('interrupt needs a session id or name');
    return asUser('interrupt', { session });
  },
  close(session) {
    if (!session) throw new Error('close needs a session id or name');
    return asUser('close_session', { session });
  },
  async start() { await call('GET', '/health'); return commands.status(); },
  async stop() { return `stopped ${await stop()}`; },
  async install(flag, source) {
    if (flag && (flag !== '--from' || !source)) throw new Error('usage: agent-bridge install [--from <source>]');
    const done = install({ source });
    return [...done, await commands.restart(), 'New sessions pick it up. Codex windows that are open now have to be reopened.'].join('\n');
  },
  async uninstall() {
    await stop().catch((error) => { if (error.cause?.code !== 'ECONNREFUSED') throw error; });
    return [...uninstall(), `Messages and logs are still in ${HOME}; delete that folder yourself if you do not want them.`].join('\n');
  },
  async restart() { await stop().catch((error) => { if (error.cause?.code !== 'ECONNREFUSED') throw error; }); return commands.start(); },
};

const [name, ...args] = process.argv.slice(2);
if (!Object.hasOwn(commands, name ?? '')) {
  console.error(USAGE);
  process.exitCode = name ? 1 : 0;
} else {
  try { console.log(await commands[name](...args)); }
  catch (error) {
    console.error(error.cause?.code === 'ECONNREFUSED' ? 'agent-bridge is not running' : error.message);
    process.exitCode = 1;
  }
}
