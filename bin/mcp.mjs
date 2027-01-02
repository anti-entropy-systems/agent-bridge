// stdio MCP server: node mcp.mjs <agent>[-window]
// It only forwards to the daemon, so a daemon restart never breaks the agent's MCP connection.
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { call } from '../src/client.mjs';
import { loadConfig } from '../src/config.mjs';
import { explain, NeedsUser } from '../src/core.mjs';
import { createMcp } from '../src/mcp.mjs';
import { languageOf, say, speak } from '../src/text.mjs';

// Windows deletes no folder a program works in. This one runs as long as its session, and may be in that of the plugin.
try { process.chdir(homedir()); } catch { /* it only makes updates easier */ }

const kind = process.argv[2];
const agent = kind?.split('-')[0];
const ENV = ['CLAUDE_CODE_MESSAGING_SOCKET'];
const env = Object.fromEntries(ENV.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));

const answer = createMcp({
  agent: kind,
  async run(name, args, meta) {
    try { return (await call('POST', '/tool', { agent, name, args, env, meta }, { timeout: 120_000 })).text; }
    catch (error) {
      if (error.status) throw error; // the bridge answered, and its text is meant for the agent already
      try { speak(languageOf(loadConfig())); } catch { /* the error itself may be about the config */ }
      throw new Error(explain(new NeedsUser(say('unreachable', { reason: error.message }))));
    }
  },
});

const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  let request;
  try { request = JSON.parse(line); } catch { return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
  const response = await answer(request);
  if (response) write(response);
}).on('close', () => process.exit(0));
