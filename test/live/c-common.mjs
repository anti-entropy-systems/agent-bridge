// What the tests of dispatch need on top of lib.mjs: who a message came from, how often it came, and with what a session really runs.
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.OUT ??= join(homedir(), '.agent-bridge-live');
export const HOME_OF_C = join(process.env.OUT, 'zz-c-work');
mkdirSync(HOME_OF_C, { recursive: true });
process.env.CODEX_DIR = HOME_OF_C;
const L = await import('./lib.mjs');
const { query, recordOf, sessionOf, adopt } = L;

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p.text ?? (typeof p.content === 'string' ? p.content : textOf(p.content)) ?? '').join('\n') : c?.text ?? '');
export const agentOf = (id) => id.slice(0, id.indexOf(':'));
const nativeOf = (id) => id.slice(id.indexOf(':') + 1);

/** Every message from another session that is in the record of this one: how it is marked, from whom, its text. */
export function incoming(id, word = '') {
  const found = recordOf(id).flatMap((e) => {
    if (agentOf(id) === 'claude') {
      const text = e.type === 'user' ? textOf(e.message.content) : e.type === 'attachment' && e.attachment.type === 'queued_command' ? textOf(e.attachment.prompt) : '';
      const at = text.indexOf('<cross-session-message from=');
      if (at < 0 || (Array.isArray(e.message?.content) && e.message.content.some((c) => c.type === 'tool_result'))) return [];
      return [{ form: 'cross-session-message', from: /from-name="([^"]*)"/.exec(text)?.[1], text: text.slice(at) }];
    }
    if (agentOf(id) === 'codex') {
      if (e.type !== 'response_item' || !(e.payload.type === 'message' || /output$/.test(e.payload.type))) return [];
      const text = textOf(e.payload.content) || (typeof e.payload.output === 'string' ? e.payload.output : '');
      if (!text.startsWith('<codex_delegation>')) return [];
      return [{ form: e.payload.type === 'message' ? 'codex_delegation (queue)' : `codex_delegation as ${e.payload.name}`, from: /<source_thread_id>([^<]*)/.exec(text)?.[1], text }];
    }
    return e.file.startsWith('messages') && e.content && e.sender ? [{ form: 'agent message', from: e.sender, text: e.content }] : [];
  });
  // A notice of the bridge about a message quotes that message.
  return found.filter((m) => (word instanceof RegExp ? word.test(m.text) : m.text.includes(word)) && !m.text.includes('[agent-bridge] '));
}

/** Whether `from`, as a record gives it, is this session. */
export function isFrom(from, session) {
  if (!from) return false;
  if ([session.id, nativeOf(session.id)].includes(from)) return true;
  const [avatar] = query('SELECT value FROM kv WHERE key = ?', `avatar:${from}`);
  if (avatar) return JSON.parse(avatar.value).lineage === sessionOf(session.id)?.lineage;
  const { name, cwd } = sessionOf(session.id) ?? {};
  // The first part of the id of a Codex thread is the time, which others share.
  const short = nativeOf(session.id).slice(0, 8);
  // What it wrote before it had its name goes by its folder.
  return Boolean((name && from.includes(name)) || (!name && from.includes(short)) || (cwd && from.endsWith(`${basename(cwd)} ${short}`)));
}

/** The calls of one tool of the bridge, and what came back, as the session has them on record. */
export function bridgeCalls(id, tool) {
  const record = recordOf(id);
  if (agentOf(id) === 'claude') {
    const results = new Map(record.filter((e) => e.type === 'user' && Array.isArray(e.message.content)).flatMap((e) => e.message.content.filter((c) => c.type === 'tool_result').map((c) => [c.tool_use_id, { text: textOf(c.content), error: Boolean(c.is_error) }])));
    return record.filter((e) => e.type === 'assistant').flatMap((e) => e.message.content.filter((c) => c.type === 'tool_use' && c.name.endsWith(`__${tool}`)).map((c) => ({ input: c.input, ...results.get(c.id) })));
  }
  if (agentOf(id) === 'codex') {
    return record.filter((e) => e.type === 'event_msg' && e.payload.item?.type === 'McpToolCall' && e.payload.item.tool === tool)
      .map(({ payload: { item } }) => ({ input: item.arguments, text: textOf(item.result?.content ?? item.result ?? item.error?.message ?? item.error) || JSON.stringify(item.result ?? item.error), error: item.status !== 'completed' || Boolean(item.result?.isError ?? item.result?.is_error) }));
  }
  const steps = record.filter((e) => e.file.endsWith('transcript_full.jsonl'));
  return steps.flatMap((e, i) => (e.tool_calls ?? []).filter((c) => JSON.stringify(c).includes(`"${tool}"`)).map((c) => ({ input: c.args ?? c, text: steps.slice(i + 1).filter((s) => s.source !== 'MODEL' || s.type !== 'PLANNER_RESPONSE').slice(0, 4).map((s) => s.content ?? '').join('\n') })));
}

// The App itself, for what its files do not say.
const daemon = join(homedir(), '.gemini/antigravity/daemon');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const hub = existsSync(daemon) ? readdirSync(daemon).filter((f) => /^hub_\d+\.json$/.test(f)).map((f) => JSON.parse(readFileSync(join(daemon, f), 'utf8'))).find((h) => alive(h.pid)) : null;
export async function app(path, body) {
  const r = await fetch(`http://127.0.0.1:${hub.httpPort}/${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'connect-protocol-version': '1', 'x-antigravity-csrf-token': hub.csrfToken } });
  return { ok: r.ok, body: await r.json().catch(() => ({})) };
}
export const projectFile = (id) => { const file = join(homedir(), '.gemini/config/projects', `${id}.json`); return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null; };

/** With what a session really runs, from its own record. */
export async function facts(id) {
  const record = recordOf(id);
  if (agentOf(id) === 'claude') {
    const said = record.filter((e) => e.type === 'assistant' && e.message.model !== '<synthetic>').at(-1);
    const modes = record.filter((e) => e.permissionMode).map((e) => e.permissionMode);
    return { cwd: said?.cwd, model: said?.message.model, effort: said?.effort, mode: modes.at(-1) ?? record.findLast((e) => e.type === 'permission-mode')?.permissionMode, name: record.findLast((e) => e.type === 'custom-title')?.customTitle };
  }
  if (agentOf(id) === 'codex') {
    const turn = record.findLast((e) => e.type === 'turn_context')?.payload;
    return { cwd: turn?.cwd, model: turn?.model, effort: turn?.effort, mode: turn?.sandbox_policy?.type, approval: turn?.approval_policy, summary: turn?.summary, source: record[0]?.payload.thread_source ?? record[0]?.payload.source };
  }
  const { body } = await app('product.v1.ConversationService/GetConversation', { conversationId: nativeOf(id) });
  const project = body.projectId ?? body.conversation?.projectId ?? body.metadata?.projectId;
  const uri = projectFile(project ?? sessionOf(id)?.meta.project)?.projectResources?.resources?.[0]?.folderUri;
  return { cwd: uri && fileURLToPath(uri), model: record.findLast((e) => e.model)?.model, name: body.annotations?.title ?? body.title, project, raw: body };
}
/** Everything this part has started, and what that has started. */
export function family() { for (const id of L.made) if (/^\w+:/.test(id)) childrenOf(id); return [...L.made].filter((id) => /^\w+:/.test(id) && sessionOf(id)?.status === 'live'); }
export const samePath = (a, b) => Boolean(a && b) && a.replaceAll('/', '\\').toLowerCase() === b.replaceAll('/', '\\').toLowerCase();

const known = new Set();
/** What a session has dispatched, oldest first. All of it is remembered, to be removed afterwards. */
export function childrenOf(id) {
  const children = query("SELECT s.id, s.name, s.agent, s.cwd, s.status FROM edges e JOIN sessions s ON s.id = e.child WHERE e.parent = ? AND e.kind = 'dispatched' ORDER BY s.created_at", id).filter((s) => id !== 'human:dashboard' || s.name?.startsWith(`zz-${L.LANE}-`));
  for (const c of children) if (!known.has(c.id)) { known.add(c.id); if (id !== 'human:dashboard') adopt(c.agent, c.id); }
  return children;
}
/** What stands for a joined word: small models sometimes forget the hyphen. */
export const joined = (code) => new RegExp(code.replace('-', '-?'));
export const word = (code) => `Join these two parts with a hyphen: ${code.split('-')[0]} and ${code.split('-')[1]}.`;

/** Claude Code with a real user, who types nothing but these words: what comes through the bridge it marks as not typed by its user. */
export async function lead(tag, args = []) {
  const [{ claudeProgram }, { cleanEnv }, { spawn }] = await Promise.all([import('../../src/adapters/claude-registry.mjs'), import('../../src/client.mjs'), import('node:child_process')]);
  const name = L.nameOf(tag);
  const from = Date.now();
  const child = spawn(claudeProgram(), ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', 'haiku', '--permission-prompts', 'none', '--name', name, ...args], { cwd: HOME_OF_C, env: cleanEnv(), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  let ended = 0;
  let text = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { const lines = (text + chunk).split('\n'); text = lines.pop(); ended += lines.filter((l) => l.includes('"type":"result"') && JSON.parse(l).type === 'result').length; });
  const say = async (words, ms = 90_000) => { const before = ended; child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: words } })}\n`); return L.until(() => ended > before, ms); };
  await say('Say OK.');
  const session = await L.until(() => query('SELECT id FROM sessions WHERE name = ? AND created_at > ? ORDER BY created_at DESC LIMIT 1', name, from)[0], 15_000);
  if (session) adopt('claude', session.id);
  return { id: session?.id, name, agent: 'claude', say, end: () => child.stdin.end() };
}
