// Sits between one Codex window and the shared app-server, inside the process that started the window.
// The server runs every shell command with its own environment. Codex lets a client set a thread's environment only in the
// requests that open a thread, and its window has no option for that but the command line, where any process can read it.
import { connect, createServer } from 'node:net';
import { resolve } from 'node:path';
import { say } from '../text.mjs';

const OPENS = /"method":"thread\/(start|resume|fork)"/;
const TEXT = 1;

/** Split a client's WebSocket byte stream into frames; `raw` is the frame as it came. */
export function frames(onFrame) {
  let held = Buffer.alloc(0);
  return (chunk) => {
    held = held.length ? Buffer.concat([held, chunk]) : chunk;
    for (;;) {
      if (held.length < 2) return;
      const short = held[1] & 0x7f;
      const lengthEnd = short === 127 ? 10 : short === 126 ? 4 : 2;
      const start = lengthEnd + (held[1] & 0x80 ? 4 : 0);
      if (held.length < start) return;
      const size = short === 127 ? Number(held.readBigUInt64BE(2)) : short === 126 ? held.readUInt16BE(2) : short;
      if (held.length < start + size) return;
      const raw = held.subarray(0, start + size);
      held = held.subarray(start + size);
      onFrame({
        raw, fin: Boolean(raw[0] & 0x80), opcode: raw[0] & 0x0f,
        text: () => unmask(raw.subarray(start), start > lengthEnd ? raw.subarray(lengthEnd, start) : null).toString('utf8'),
      });
    }
  };
}

/** Follow a server's WebSocket byte stream, which can carry whole threads, by the first `size` bytes of each message alone. */
export function heads(onHead, size = 400) {
  let header = Buffer.alloc(0);
  let left = 0;
  let head = null;
  return (chunk) => {
    for (let at = 0; at < chunk.length;) {
      if (!left) {
        header = Buffer.concat([header, chunk.subarray(at, at += 1)]);
        if (header.length < 2) continue;
        const short = header[1] & 0x7f;
        if (header.length < (short === 127 ? 10 : short === 126 ? 4 : 2)) continue;
        left = short === 127 ? Number(header.readBigUInt64BE(2)) : short === 126 ? header.readUInt16BE(2) : short;
        head = (header[0] & 0x0f) === TEXT && left ? Buffer.alloc(0) : null;
        header = Buffer.alloc(0);
        continue;
      }
      const part = chunk.subarray(at, at + left);
      at += part.length;
      left -= part.length;
      if (head) head = Buffer.concat([head, part.subarray(0, size - head.length)]);
      if (head && (head.length === size || !left)) { onHead(head.toString('utf8')); head = null; }
    }
  };
}

function unmask(payload, mask) {
  const out = Buffer.from(payload);
  if (mask) for (let i = 0; i < out.length; i += 1) out[i] ^= mask[i & 3];
  return out;
}

/** A whole client text frame. Its mask is zero: the mask only guards proxies, and this never leaves the machine. */
export function textFrame(text) {
  const payload = Buffer.from(text);
  const head = Buffer.alloc(payload.length < 126 ? 6 : payload.length < 65536 ? 8 : 14);
  head[0] = 0x80 | TEXT;
  if (payload.length < 126) head[1] = 0x80 | payload.length;
  else if (payload.length < 65536) { head[1] = 0x80 | 126; head.writeUInt16BE(payload.length, 2); }
  else { head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(payload.length), 2); }
  return Buffer.concat([head, payload]);
}

/**
 * `target()` resolves to the server's port, starting the server if it has to; the window reconnects by itself when that fails.
 * `edit({ method, params })` changes a request that opens a thread, in place. `opened(threadId)` tells which one it opened.
 */
export async function startRelay({ target, edit, opened = () => {}, log = () => {} }) {
  const relay = createServer(async (window) => {
    window.on('error', () => {}).pause();
    let server;
    try { server = connect(await target(), '127.0.0.1'); }
    catch (error) { log('warn', 'no Codex server to connect a window to', error); return window.destroy(); }
    server.on('error', () => {}).on('close', () => window.destroy());
    window.on('close', () => server.destroy());
    server.pipe(window);

    const opening = new Set();
    let greeted = false;
    const answers = heads((text) => {
      const [, id, threadId] = /^\{"id":("[^"]*"|\d+),"result":\{"thread":\{"id":"([^"]+)"/.exec(text) ?? [];
      if (id && opening.delete(id)) opened(threadId);
    });
    server.on('data', (chunk) => {
      if (greeted) return answers(chunk);
      // The answer to the handshake is short and comes alone, or with the first frames behind it.
      const end = chunk.indexOf('\r\n\r\n');
      if (end < 0) return undefined;
      greeted = true;
      return answers(chunk.subarray(end + 4));
    });

    let parts = null;
    const read = frames((frame) => {
      if (frame.opcode === TEXT && !frame.fin) { parts = [frame]; return; }
      if (parts && frame.opcode === 0) { parts.push(frame); if (!frame.fin) return; }
      const whole = parts && frame.opcode === 0 ? parts : [frame];
      if (whole === parts) parts = null;
      const text = whole[0].opcode === TEXT ? whole.map((f) => f.text()).join('') : '';
      if (!OPENS.test(text.slice(0, 4096)) && !OPENS.test(text.slice(-4096))) { for (const f of whole) server.write(f.raw); return; }
      const request = JSON.parse(text);
      if (/^thread\/(start|resume|fork)$/.test(request.method)) {
        edit(request);
        if (!request.params.ephemeral) opening.add(JSON.stringify(request.id));
      }
      server.write(textFrame(JSON.stringify(request)));
    });

    let handshake = Buffer.alloc(0);
    const greet = (chunk) => {
      handshake = Buffer.concat([handshake, chunk]);
      const end = handshake.indexOf('\r\n\r\n');
      if (end < 0) return;
      window.off('data', greet).on('data', read);
      // Without extensions the server cannot agree to compress, so frames stay readable.
      server.write(handshake.subarray(0, end + 4).toString('latin1').replace(/^sec-websocket-extensions:.*\r\n/gim, ''), 'latin1');
      if (handshake.length > end + 4) read(handshake.subarray(end + 4));
    };
    window.on('data', greet).resume();
  });
  await new Promise((resolve, reject) => relay.once('error', reject).listen(0, '127.0.0.1', resolve));
  return { port: relay.address().port, close: () => relay.close() };
}

// --- the command line -------------------------------------------------------

const TAKES_VALUE = /^(-[cmpsa]|--(config|enable|disable|model|profile|sandbox|ask-for-approval))$/;
const LEFT_ALONE = /^(--(remote|remote-auth-token-env|no-daemon|help|version)(=.*)?|-h|-V)$/;
/** Codex refuses these together with a shared server, or cannot carry them over to one. */
const UNSHARED = /^--(add-dir|worktree|oss|local-provider|cloud|env)(=.*)?$/;

/**
 * The command line that puts a window on the shared server, given `remote`, the options that name it.
 * Returns null for everything that is not a window, and `{ because }` for a window that has to stay a plain one.
 */
export function windowArgs(args, cwd, remote) {
  const kept = [];
  const words = [];
  let folder;
  let command = -1;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') { kept.push(...args.slice(i)); break; }
    if (LEFT_ALONE.test(arg)) return null;
    if (UNSHARED.test(arg)) return { because: `${arg.split('=')[0]} does not work with the shared server` };
    const inline = /^(?:--cd=|-C=?)(.+)$/s.exec(arg);
    if (inline) { folder = inline[1]; continue; }
    if (arg === '-C' || arg === '--cd') { folder = args[i += 1]; continue; }
    kept.push(arg);
    if (TAKES_VALUE.test(arg)) { if (i + 1 < args.length) kept.push(args[i += 1]); continue; }
    if (arg === '-i' || arg === '--image') { while (i + 1 < args.length && !args[i + 1].startsWith('-')) kept.push(args[i += 1]); continue; }
    if (arg.startsWith('-')) continue;
    // One bare word is a subcommand, including ones this list has never heard of. Only two of them open a window.
    if (!words.length && /^[a-z][a-z-]*$/.test(arg)) {
      if (arg !== 'resume' && arg !== 'fork') return null;
      command = kept.length;
    }
    words.push(arg);
  }
  // A session named by id keeps its own folder. Everything else would start in the server's.
  const reopened = command > 0 && words.length > 1 && !kept.includes('--last');
  const place = folder ? ['-C', resolve(cwd, folder)] : reopened ? [] : ['-C', cwd];
  kept.splice(Math.max(command, 0), 0, ...remote, ...place);
  return { args: kept };
}

/** A value as TOML writes it. What is no TOML is taken as text, as Codex does. */
export function tomlValue(text) {
  const token = /\s*(?:("(?:[^"\\]|\\.)*")|'([^']*)'|(true|false)\b|([+-]?\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)(?![\w.:-])|([A-Za-z0-9_.-]+)|([[\]{},=]))/y;
  const next = () => {
    const [all, basic, literal, bool, number, bare, sign] = token.exec(text) ?? [];
    if (all === undefined) throw new Error('not TOML');
    if (basic !== undefined) return { value: JSON.parse(basic) };
    if (literal !== undefined) return { value: literal };
    if (bool) return { value: bool === 'true' };
    if (number) return { value: Number(number.replaceAll('_', '')), bare: number };
    return bare ? { bare } : { sign };
  };
  const value = (t = next()) => {
    if ('value' in t) return t.value;
    if (t.sign === '[') {
      const list = [];
      for (let item = next(); item.sign !== ']';) { list.push(value(item)); item = next(); if (item.sign === ',') item = next(); else if (item.sign !== ']') throw new Error('not TOML'); }
      return list;
    }
    if (t.sign === '{') {
      const table = {};
      for (let key = next(); key.sign !== '}';) {
        if (next().sign !== '=') throw new Error('not TOML');
        table[key.bare ?? key.value] = value();
        key = next(); if (key.sign === ',') key = next(); else if (key.sign !== '}') throw new Error('not TOML');
      }
      return table;
    }
    throw new Error('not TOML');
  };
  try {
    const result = value();
    if (text.slice(token.lastIndex).trim()) throw new Error('not TOML');
    return result;
  } catch { return text.trim(); }
}

/** What a window sends along itself, and may change later, or what concerns only the window. */
const ITS_OWN = /^(model|model_reasoning_effort|model_reasoning_summary|sandbox_mode|approval_policy|tui|notify)(\.|$)/;

/** The settings given on a command line with -c, --enable and --disable. A window on a shared server keeps them to itself. */
export function settingsIn(args) {
  const settings = {};
  for (let i = 0; i < args.length && args[i] !== '--'; i += 1) {
    const [, option, inline] = /^(-c|--config|--enable|--disable)(?:=(.*))?$/s.exec(args[i]) ?? /^(-c)(.+)$/s.exec(args[i]) ?? [];
    if (!option) continue;
    const given = inline ?? args[i += 1] ?? '';
    if (option.endsWith('able')) { settings[`features.${given}`] = option === '--enable'; continue; }
    const at = given.indexOf('=');
    const key = given.slice(0, at).trim();
    if (at > 0 && !ITS_OWN.test(key)) settings[key] = tomlValue(given.slice(at + 1));
  }
  return settings;
}

/**
 * For a thread of its own, such as the one that finds a title, Codex turns every MCP server off by name. Ours is known to the
 * shared server only, and its settings do not reach such a request, which would fail for want of a command.
 */
export function completeServer({ config }) {
  const ours = config?.mcp_servers?.codex_tui;
  if (ours && !ours.command && !ours.url) config.mcp_servers.codex_tui = { command: 'agent-bridge', ...ours };
}

/**
 * Codex asks its user before it writes to anybody, and does not believe a message that says it need not. That the user's sessions
 * write to each other is what the user has the bridge for, so it is said where the user's own instructions are, and after those.
 */
export function permitMessages(params, usual) {
  if (params.ephemeral) return;
  const own = params.developerInstructions ?? params.config?.developer_instructions ?? usual;
  params.developerInstructions = [own, say('codex permission')].filter(Boolean).join('\n\n');
}

/**
 * To be able to suggest plugins, Codex reads the whole catalogue of ChatGPT (hundreds of megabytes) before each request to its
 * model. That takes a second, and all threads of a server wait for each other. What is installed or connected stays available.
 */
export function skipCatalogue(params, { suggestPlugins } = {}) {
  if (!suggestPlugins) params.config = { 'features.tool_suggest': false, ...params.config };
}

/** Give a thread the environment of the terminal its window is in, as if Codex itself ran there. */
export function useEnvironment({ params }, env, platform = process.platform) {
  const config = params.config ?? {};
  if (params.ephemeral || Object.keys(config).some((key) => key.startsWith('shell_environment_policy'))) return;
  params.config = { ...config, 'shell_environment_policy.inherit': 'none', 'shell_environment_policy.set': env };
  // Once Codex has its snapshot of the shell, it writes all of these variables into the text of every command. A hundred of
  // them make that longer than the 128 KiB that Linux takes as one argument, and then no command runs any more.
  if (platform === 'linux') params.config['features.shell_snapshot'] = false;
}
