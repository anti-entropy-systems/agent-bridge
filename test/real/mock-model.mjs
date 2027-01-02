// A model that does as it is told, for running the real agents without an account. It speaks enough of the Anthropic
// Messages API for Claude Code and of the OpenAI Responses API for Codex.
//
// Orders stand in the newest input that has any: [[call TOOL {json}]] and [[say text]], carried out one per request. [[hang on]] never gets an answer.
// $FROM in an order is the address of the session the input came from. An order inside an order writes it as $$FROM.
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

const ORDERS = /\[\[(call|say|hang) /;

export function* ordersIn(text) {
  for (let at = 0; ;) {
    const found = ORDERS.exec(text.slice(at));
    if (!found) return;
    const start = at + found.index + found[0].length;
    let end = text.indexOf(']]', start);
    if (found[1] !== 'call') yield { [found[1]]: text.slice(start, end) };
    else {
      const space = text.indexOf(' ', start);
      // The JSON may hold further orders, so it ends at the first ]] that leaves it whole.
      for (;; end = text.indexOf(']]', end + 1)) {
        if (end < 0) throw new Error(`order without an end: ${text.slice(start, start + 200)}`);
        try { yield { call: text.slice(start, space), input: JSON.parse(text.slice(space, end)) }; break; } catch { /* go on to the next */ }
      }
    }
    at = end + 2;
  }
}

/** `inputs` holds every input text with the number of answers the model gave after it. */
function next(inputs) {
  const last = inputs.at(-1);
  if (!last) return { say: 'nothing to do' };
  const from = [...last.text.matchAll(/from="(uds:[^"]+)"|<source_thread_id>([^<]+)</g)].at(-1);
  const order = [...ordersIn(last.text)][last.answers] ?? { say: 'done' };
  return JSON.parse(JSON.stringify(order).replaceAll(/\$?\$FROM/g, (sign) => (sign === '$FROM' ? (from?.[1] ?? from?.[2] ?? 'nobody').replaceAll('\\', '\\\\') : '$FROM')));
}

const textOf = (content) => (typeof content === 'string' ? content : (content ?? []).map((part) => part.text ?? '').join('\n'));

function forClaude({ messages, model }) {
  const inputs = [];
  for (const { role, content } of messages) {
    if (role === 'assistant') { if (inputs.length) inputs.at(-1).answers += 1; } else {
      const text = textOf(content);
      // What comes with a tool result is not a new input, unless it brings orders of its own.
      if (ORDERS.test(text)) inputs.push({ text, answers: 0 });
    }
  }
  const step = next(inputs);
  const block = step.call ? { type: 'tool_use', id: `toolu_${randomUUID().replaceAll('-', '')}`, name: step.call, input: {} } : { type: 'text', text: '' };
  const delta = step.call ? { type: 'input_json_delta', partial_json: JSON.stringify(step.input) } : { type: 'text_delta', text: step.say };
  const usage = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const stop = step.call ? 'tool_use' : 'end_turn';
  const message = { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage };
  return {
    step,
    whole: { ...message, stop_reason: stop, content: [step.call ? { ...block, input: step.input } : { ...block, text: step.say }] },
    events: [
      { type: 'message_start', message }, { type: 'content_block_start', index: 0, content_block: block },
      { type: 'content_block_delta', index: 0, delta }, { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage }, { type: 'message_stop' },
    ],
  };
}

function forCodex({ input, tools = [], model }) {
  const inputs = [];
  for (const item of input) {
    if (/^(function_call|custom_tool_call)$/.test(item.type) || (item.type === 'message' && item.role === 'assistant')) {
      if (inputs.length) inputs.at(-1).answers += 1;
      continue;
    }
    const text = item.type === 'message' ? textOf(item.content) : typeof item.output === 'string' ? item.output : textOf(item.output);
    if (ORDERS.test(text) && item.role !== 'developer') inputs.push({ text, answers: 0 });
  }
  const step = next(inputs);
  const [name, namespace] = (step.call ?? '').split('.').reverse();
  const id = randomUUID();
  const item = step.call
    ? { type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, name, ...(namespace && { namespace }), arguments: JSON.stringify(step.input), status: 'completed' }
    : { type: 'message', id: `msg_${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: step.say, annotations: [] }] };
  const response = { id: `resp_${id}`, object: 'response', model, status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
  return {
    step, whole: response, tools: tools.length,
    events: [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item }, { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response },
    ],
  };
}

/** Starts it. With `record`, every request and answer is appended to that file. */
export async function startMock({ port = 0, record } = {}) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const path = req.url.split('?')[0];
    const body = (() => { try { return JSON.parse(Buffer.concat(chunks)); } catch { return null; } })();
    const answer = path.endsWith('/messages') ? forClaude(body) : path.endsWith('/responses') && req.method === 'POST' ? forCodex(body) : null;
    if (record) appendFileSync(record, `${JSON.stringify({ at: Date.now(), method: req.method, path, body, step: answer?.step })}\n`);
    if (!answer) { res.writeHead(path.endsWith('/count_tokens') || req.method !== 'GET' ? 200 : 404, { 'content-type': 'application/json' }); return res.end('{"input_tokens":1}'); }
    if (answer.step.hang) return undefined;
    if (!body.stream) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(answer.whole)); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of answer.events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    return res.end();
  });
  await new Promise((resolve) => { server.listen(port, '127.0.0.1', resolve); });
  return { port: server.address().port, close: () => { server.closeAllConnections(); server.close(); } };
}

if (process.argv[1] === import.meta.filename) {
  const { port } = await startMock({ port: Number(process.argv[2] ?? 0), record: process.argv[3] });
  console.log(port);
}
