// Hook entry for Claude Code: node hook.mjs claude. The other agents are followed without hooks.
// Never blocks the agent: a bridge failure is logged, and shown once at session start.
import { call } from '../src/client.mjs';
import { loadConfig, logger } from '../src/config.mjs';
import { languageOf, say, speak } from '../src/text.mjs';

const agent = process.argv[2];
const ENV = ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_PID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CONFIG_DIR', 'AGENT_BRIDGE_PEER'];

let event;
try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  event = payload.hook_event_name;
  const env = Object.fromEntries(ENV.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  const { output } = await call('POST', '/hook', { agent, event, payload, env, ppid: process.ppid }, { timeout: 8000, start: event !== 'SessionEnd' });
  if (output) process.stdout.write(JSON.stringify(output));
} catch (error) {
  logger('hook')('error', `${agent} ${event}`, error);
  if (event === 'SessionStart') {
    try { speak(languageOf(loadConfig())); } catch { /* the error itself may be about the config */ }
    process.stdout.write(JSON.stringify({ systemMessage: say('unregistered', { reason: error.message }) }));
  }
}
