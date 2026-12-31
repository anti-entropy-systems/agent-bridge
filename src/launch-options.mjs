// What a dispatch may ask of a new session beyond its task. Whatever an agent does not have is refused, never dropped.
import { BridgeError } from './core.mjs';

/** What sessions do without asking, in the words of each agent, from least to most. */
const RIGHTS = [
  ['plan', 'read-only'],
  ['default', 'manual', 'dontAsk'],
  ['acceptEdits', 'auto', 'workspace-write'],
  ['bypassPermissions', 'danger-full-access'],
];
const rank = (mode) => RIGHTS.findIndex((modes) => modes.includes(mode));

/** An agent cannot hand out more rights than it has. The user can: a parent that is no agent has none of its own. */
export function checkMode(mode, { agent, modes, parent }) {
  if (mode === undefined) return;
  if (!modes.includes(mode)) throw new BridgeError(`${agent} has no permission mode "${mode}". It has: ${modes.join(', ')}`);
  if (!parent || parent.agent === 'human') return;
  const own = parent.meta?.permissionMode;
  if (rank(mode) > Math.max(rank(own), 1)) {
    throw new BridgeError(`"${mode}" would let the new session do more without asking than this one may (${own ?? 'its mode is not known to the bridge'}). `
      + 'Leave the permission mode out, or have the user start that session');
  }
}

/**
 * The mode of a session for which none was asked. `undefined` leaves it to the user's own settings for that agent, of which
 * `usual` is the mode if they have set one. A session known to be held back does not get around that by starting another one.
 */
export function modeFrom(parent, agent, usual) {
  const own = parent?.meta?.permissionMode;
  if (!own || parent.agent === agent) return own;
  if (agent === 'claude') return rank(own) < rank('bypassPermissions') ? 'default' : undefined;
  // Codex has nothing between looking and changing files, so one that asks before it changes them may only look.
  const most = ['read-only', 'read-only', 'workspace-write'][Math.max(rank(own), 0)];
  return most && (!usual || rank(usual) > rank(most)) ? most : undefined;
}

/** `reserved` matches options that the bridge sets itself, or that have a parameter of their own. */
export function checkArgs(args = [], { reserved }) {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) throw new BridgeError('args has to be a list of strings');
  const taken = args.find((arg) => reserved.test(arg));
  if (taken) throw new BridgeError(`${taken.split('=')[0]} cannot be given in args: the bridge sets it itself, or has a parameter for it (permission_mode, model, effort, cwd, name)`);
  return args;
}
