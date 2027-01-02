// An adapter without an agent, for tests of the daemon as a program: AGENT_BRIDGE_ADAPTERS=../../test/stand-in
import { BridgeError } from '../src/core.mjs';

export default ({ core }) => ({
  agent: 'codex',
  health: async () => ({ ok: true }),
  check: async () => ({ alive: null }),
  identify: async () => null,
  async launch({ cwd, args = [] }) {
    if (args.includes('--broken')) throw new BridgeError('unknown argument --broken');
    return { nativeId: `stand-in-${Date.now()}`, name: args.join(' ') || undefined, cwd };
  },
  /** Answers "echo ..." and ignores the rest. */
  async deliver(session, message, sender) {
    const text = /\n\necho (.*)$/s.exec(message.body)?.[1];
    if (text) setTimeout(() => core.send({ from: session.id, to: sender.id, body: text }), 50);
    return { state: 'sent' };
  },
});
