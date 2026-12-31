#!/usr/bin/env node
// Command line for people; agents use the MCP tools.
import { call } from '../src/client.mjs';
import { HOME } from '../src/config.mjs';
import { install, uninstall } from '../src/install.mjs';

const USAGE = `agent-bridge <command>
  status                     daemon and per-agent health
  sessions [query] [--all]   find sessions (--all includes ended ones)
  graph <session> [depth]    how a session relates to others
  start | stop | restart
  install [--from <source>]  install or update the plugin in Claude Code, Codex and Antigravity
                             (source: owner/repo[@ref] or a folder; the public repository by default)
  uninstall                  remove it from all of them`;

const tool = async (name, args) => (await call('POST', '/tool', { name, args })).text;

async function stop() {
  const { pid } = await call('GET', '/health', undefined, { start: false });
  await call('POST', '/stop', {}, { start: false });
  for (let i = 0; i < 100; i += 1) {
    try { process.kill(pid, 0); } catch { return pid; }
    await new Promise((resolve) => setTimeout(resolve, 50));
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
