#!/usr/bin/env node
// Command line for people; agents use the MCP tools.
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { call } from '../src/client.mjs';
import { HOME, loadConfig } from '../src/config.mjs';
import { install, uninstall } from '../src/install.mjs';
import { languageOf, say, speak } from '../src/text.mjs';

const tool = async (name, args) => (await call('POST', '/tool', { name, args })).text;

/** An agent has its own tools for what is done in the user's name here; those say who it is. */
function onlyUser() {
  const marker = Object.keys(process.env).find((key) => /^(CLAUDECODE$|CODEX_THREAD_ID$|ANTIGRAVITY_)/.test(key));
  if (marker) throw new Error(say('agent acts', { marker }));
}

async function asUser(name, args) {
  onlyUser();
  return (await call('POST', '/tool', { name, args, asUser: true }, { timeout: 120_000 })).text;
}

const misused = (usage) => new Error(say('usage of', { usage }));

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

/** Dispatch and wait for what comes back. Only the answer goes to standard output, so that a script can use it. */
async function answerTo(order, seconds) {
  onlyUser();
  const { session: { id }, message } = await call('POST', '/api/dispatch', { ...order, from: 'user' }, { timeout: 120_000 });
  if (message.state === 'failed') throw new Error(say('without task', { started: say('started', { session: id }), outcome: say('is failed', message) }));
  console.error(say('started', { session: id }));
  const until = Date.now() + seconds * 1000;
  for (;;) {
    const wait = Math.min(30, Math.max(0, Math.ceil((until - Date.now()) / 1000)));
    const { answer, ended } = await call('GET', `/api/answer?message=${message.id}&wait=${wait}`, undefined, { timeout: 60_000 });
    if (answer) return answer.body;
    if (ended || Date.now() >= until) throw Object.assign(new Error(say(ended ? 'ended silent' : 'no answer', { id, seconds })), { exitCode: 2 });
  }
}

async function stop() {
  const { pid } = await call('GET', '/health', undefined, { start: false });
  await call('POST', '/stop', {}, { start: false }).catch(() => {}); // it may be gone before its answer is here; what counts is whether it goes
  for (let i = 0; i < 100; i += 1) {
    try { process.kill(pid, 0); } catch { return pid; }
    await sleep(50);
  }
  throw new Error(say('still there', { pid, log: join(HOME, 'daemon.log') }));
}

const commands = {
  async status() {
    const { version, pid, agents } = await call('GET', '/health', undefined, { start: false });
    const lines = Object.entries(agents).map(([name, h]) => `  ${name}: ${say(h.ok ? 'ok' : 'not ok')}${h.degraded ? ` - ${h.degraded}` : ''}`);
    return [say('status', { version, pid, home: HOME }), ...lines].join('\n');
  },
  sessions(...args) {
    const { values: { all, by, agent }, positionals } = parse(args, { all: 'boolean', by: 'string', agent: 'string' });
    return tool('list_sessions', { query: positionals.join(' ') || undefined, include_ended: all, dispatched_by: by, agent });
  },
  graph(session, depth) {
    if (!session) throw misused('graph <session> [depth]');
    return tool('session_graph', { session, depth: depth ? Number(depth) : undefined });
  },
  async dashboard(...args) {
    const { values: { print } } = parse(args, { print: 'boolean' });
    const { url } = await call('POST', '/dashboard', {});
    const problem = print ? null : await browse(url).then(() => null, (error) => error.message);
    const address = say('dashboard address', { url, plain: `${new URL(url).origin}/` });
    return problem ? `${say('no browser', { reason: problem })}\n${address}` : address;
  },
  send(to, ...words) {
    if (!to || !words.length) throw misused('send <session|"*"> <text>');
    return asUser('send_message', { to, message: words.join(' ') });
  },
  group(action, group, ...members) {
    if (!action || !group) throw misused('group <create|add|remove|close|history> <name> [<session> ...]');
    return action === 'history' ? tool('group', { action, group }) : asUser('group', { action, group, members });
  },
  async dispatch(...all) {
    const end = all.indexOf('--');
    const { values, positionals: [agent, ...words] } = parse(end < 0 ? all : all.slice(0, end), {
      cwd: 'string', name: 'string', model: 'string', effort: 'string', 'permission-mode': 'string', hidden: 'boolean', wait: 'string',
    });
    if (!words.length) throw misused('dispatch <claude|codex|antigravity> <task> [options] [-- <arguments>]');
    const { 'permission-mode': mode, hidden, cwd = '.', wait, ...rest } = values;
    const seconds = Number(wait ?? 0);
    if (wait?.trim() === '' || !(seconds >= 0)) throw new Error(say('bad seconds'));
    const order = {
      agent, prompt: words.join(' '), cwd: resolve(cwd), permission_mode: mode, visible: !hidden, args: end < 0 ? undefined : all.slice(end + 1), ...rest,
    };
    return wait === undefined ? asUser('dispatch', order) : answerTo(order, seconds);
  },
  'set-model': (...args) => {
    const { values, positionals: [session] } = parse(args, { model: 'string', effort: 'string' });
    if (!session) throw misused('set-model <session> [--model <m>] [--effort <e>]');
    return asUser('set_model', { session, ...values });
  },
  interrupt(session) {
    if (!session) throw misused('interrupt <session>');
    return asUser('interrupt', { session });
  },
  close(session) {
    if (!session) throw misused('close <session>');
    return asUser('close_session', { session });
  },
  async start() { await call('GET', '/health'); return commands.status(); },
  async stop() { return say('stopped', { pid: await stop() }); },
  async install(flag, source) {
    if (flag && (flag !== '--from' || !source)) throw misused('install [--from <source>]');
    const problems = [];
    const done = install({ source, failed: (error) => problems.push(error.message) });
    const status = await commands.restart();
    if (!problems.length) return [...done, status, say('installed')].join('\n');
    process.exitCode = 1;
    return [...done, status, ...problems].join('\n');
  },
  async uninstall() {
    await stop().catch((error) => { if (error.cause?.code !== 'ECONNREFUSED') throw error; });
    return [...uninstall(), say('uninstalled', { home: HOME })].join('\n');
  },
  async restart() { await stop().catch((error) => { if (error.cause?.code !== 'ECONNREFUSED') throw error; }); return commands.start(); },
};

const [name, ...args] = process.argv.slice(2);
try {
  speak(languageOf(loadConfig()));
  if (Object.hasOwn(commands, name ?? '')) console.log(await commands[name](...args));
  else {
    console.error(say('usage'));
    process.exitCode = name ? 1 : 0;
  }
} catch (error) {
  console.error(error.cause?.code === 'ECONNREFUSED' ? say('not running') : error.message);
  process.exitCode = error.exitCode ?? 1;
}
