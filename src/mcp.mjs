// The bridge's tools as MCP, the same over stdio (bin/mcp.mjs) and HTTP (POST /mcp).
import { readFileSync } from 'node:fs';
import { toolsFor } from './tools.mjs';

export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/** `run(name, args, meta)` resolves with the text of a tool, or rejects with what its caller should read. */
export function createMcp({ agent, run }) {
  const methods = {
    initialize: ({ protocolVersion }) => ({
      protocolVersion: protocolVersion ?? '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'agent-bridge', version: VERSION },
    }),
    ping: () => ({}),
    'tools/list': () => ({ tools: toolsFor(agent) }),
    async 'tools/call'({ name, arguments: args, _meta: meta }) {
      try { return { content: [{ type: 'text', text: await run(name, args, meta) }] }; }
      catch (error) { return { isError: true, content: [{ type: 'text', text: error.message }] }; }
    },
  };

  /** The response to one message, or undefined if it asks for none. */
  return async ({ id, method, params = {} }) => {
    if (id === undefined) return undefined;
    const head = { jsonrpc: '2.0', id };
    if (!Object.hasOwn(methods, method)) return { ...head, error: { code: -32601, message: `unknown method ${method}` } };
    try { return { ...head, result: await methods[method](params) }; }
    catch (error) { return { ...head, error: { code: -32603, message: error.message } }; }
  };
}
