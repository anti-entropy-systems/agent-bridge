// stdio MCP server: node mcp.mjs <agent>
// It only forwards to the daemon, so a daemon restart never breaks the agent's MCP connection.
import { createInterface } from 'node:readline';
import { call } from '../src/client.mjs';
import { explain, NeedsUser } from '../src/core.mjs';
import { toolsFor } from '../src/tools.mjs';

const agent = process.argv[2];
const ENV = ['CLAUDE_CODE_MESSAGING_SOCKET'];
const env = Object.fromEntries(ENV.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));

const handlers = {
  initialize: ({ protocolVersion }) => ({
    protocolVersion: protocolVersion ?? '2025-06-18',
    capabilities: { tools: {} },
    serverInfo: { name: 'agent-bridge', version: '1.0.0' },
  }),
  ping: () => ({}),
  'tools/list': () => ({ tools: toolsFor(agent) }),
  async 'tools/call'({ name, arguments: args, _meta: meta }) {
    try {
      const { text } = await call('POST', '/tool', { agent, name, args, env, meta }, { timeout: 120_000 });
      return { content: [{ type: 'text', text }] };
    } catch (error) {
      // With a status the bridge answered, and its text is meant for the agent already.
      const text = error.status ? error.message : explain(new NeedsUser(`agent-bridge cannot be reached: ${error.message}`));
      return { isError: true, content: [{ type: 'text', text }] };
    }
  },
};

const write = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  let request;
  try { request = JSON.parse(line); } catch { return write({ id: null, error: { code: -32700, message: 'parse error' } }); }
  const { id, method, params = {} } = request;
  if (id === undefined) return undefined;
  const handler = handlers[method];
  if (!handler) return write({ id, error: { code: -32601, message: `unknown method ${method}` } });
  try { return write({ id, result: await handler(params) }); }
  catch (error) { return write({ id, error: { code: -32603, message: error.message } }); }
}).on('close', () => process.exit(0));
