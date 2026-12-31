// More ways to read what the agents have on record: how often something came in, how many turns it caused, what a tool answered.
import { recordOf } from './lib.mjs';

const agentOf = (id) => id.slice(0, id.indexOf(':'));
const flat = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => flat(p.text ?? p.content ?? p.output ?? '')).join('\n') : c == null ? '' : JSON.stringify(c));
const transcript = (id) => recordOf(id).filter((e) => agentOf(id) !== 'antigravity' || /^logs.transcript\.jsonl$/.test(e.file));
/** What the bridge writes above everything said in a group. */
export const inGroup = (name) => (text) => text.includes(`群聊“${name}”`) || text.includes(`In the group chat "${name}"`);

/** Each message from outside that a session has in context and that has all of `words` in it. */
export function incoming(id, ...words) {
  const agent = agentOf(id);
  const all = agent === 'claude' ? recordOf(id).flatMap((e) => {
    if (e.type === 'user' && !(Array.isArray(e.message.content) && e.message.content.some((c) => c.type === 'tool_result'))) return [{ text: flat(e.message.content), form: 'cross-session-message', origin: e.origin?.kind }];
    return e.type === 'attachment' && e.attachment.origin ? [{ text: flat(e.attachment.prompt ?? e.attachment), form: `attachment ${e.attachment.type}`, origin: e.attachment.origin.kind }] : [];
  }) : agent === 'codex' ? recordOf(id).filter((e) => e.type === 'response_item').map((e) => e.payload).flatMap((p) => {
    const text = flat(p.content) || flat(p.output);
    return /^(function_call|custom_tool_call|reasoning)$/.test(p.type) || p.role === 'assistant' || !text.trimStart().startsWith('<codex_delegation>') ? [] : [{ text, form: `${p.type} codex_delegation` }];
  }) : transcript(id).filter((e) => e.type === 'SYSTEM_MESSAGE').map((e) => ({ text: flat(e.content), form: 'agent message' }));
  return all.filter(({ text }) => words.every((w) => (typeof w === 'function' ? w(text) : text.includes(w))));
}

/** How many turns a session has finished. */
export const turns = (id) => transcript(id).filter((e) => (agentOf(id) === 'claude' ? e.subtype === 'stop_hook_summary'
  : agentOf(id) === 'codex' ? e.payload?.type === 'task_complete' : e.type === 'PLANNER_RESPONSE' && !e.tool_calls?.length)).length;

/** Every tool a session has called, with what it was told in return. Codex may call several from one script; `names` has them all. */
export function results(id) {
  const agent = agentOf(id);
  const entries = transcript(id);
  if (agent === 'antigravity') return entries.flatMap((e, i) => (e.tool_calls ?? []).map((c, n) => ({ names: [String(c.args?.ToolName ?? c.name).replaceAll('"', '')], input: JSON.stringify(c.args), output: flat(entries.slice(i + 1).filter((x) => x.source === 'MODEL' && x.type !== 'PLANNER_RESPONSE')[n]?.content) })));
  if (agent === 'claude') {
    const back = new Map(entries.flatMap((e) => (Array.isArray(e.message?.content) ? e.message.content.filter((c) => c.type === 'tool_result').map((c) => [c.tool_use_id, flat(c.content)]) : [])));
    return entries.filter((e) => e.type === 'assistant').flatMap((e) => e.message.content.filter((c) => c.type === 'tool_use').map((c) => ({ names: [c.name], input: JSON.stringify(c.input), output: back.get(c.id) ?? '' })));
  }
  const items = entries.filter((e) => e.type === 'response_item').map((e) => e.payload);
  return items.filter((p) => /^(function|custom_tool)_call$/.test(p.type)).map((p) => {
    const input = flat(p.arguments ?? p.input);
    return { names: [p.name, ...[...input.matchAll(/tools\.(\w+)/g)].map((m) => m[1])], input, output: items.filter((o) => o.call_id === p.call_id && /output$/.test(o.type)).map((o) => flat(o.output)).join('\n') };
  });
}
/** What a session said itself last. */
export const lastWords = (id) => transcript(id).flatMap((e) => (agentOf(id) === 'claude' ? (e.type === 'assistant' ? e.message.content.filter((c) => c.type === 'text').map((c) => c.text) : [])
  : agentOf(id) === 'codex' ? (e.payload?.type === 'task_complete' ? [e.payload.last_agent_message] : []) : e.type === 'PLANNER_RESPONSE' && e.content ? [e.content] : [])).at(-1) ?? '';
