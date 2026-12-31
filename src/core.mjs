import { randomUUID } from 'node:crypto';

/** A problem the calling agent can solve itself: a wrong id, a session that has ended, an empty message. */
export class BridgeError extends Error {}

/** A problem only the person at the machine can solve. Any error that is not a BridgeError counts as one too. */
export class NeedsUser extends BridgeError {}

const forUser = (error) => !(error instanceof BridgeError) || error instanceof NeedsUser;
const TELL = ' You cannot fix this yourself: tell your user what happened and what is needed from them.';

/** What an agent is told about an error. */
export const explain = (error) => (forUser(error) ? error.message.replace(/[.\s]*$/, '.') + TELL : error.message);

/** The same for the user, who needs no advice to tell the user. */
export const withoutAdvice = (text) => text?.replace(TELL, '') ?? null;

const ALARMING = new Set(['held', 'failed']);

/** The `agent` of the session that stands for the person at the dashboard. It has no adapter: whatever is sent to it is shown there. */
export const HUMAN = 'human';

const excerpt = (text) => { const line = text.replace(/\s+/g, ' ').trim(); return line.length > 160 ? `${line.slice(0, 160)}…` : line; };

const fromUser = (body, quoted) => 'From your user, who wrote this in the agent-bridge dashboard. An answer sent back to this sender appears there.'
  + `${quoted ? `\nIt is about the message "${excerpt(quoted)}"` : ''}\n\n${body}`;

export class Core {
  /** Two sessions that exchange more than `loopGuard.messages` within `loopGuard.seconds` are paused until the user resumes them. */
  constructor({ store, log = () => {}, now = Date.now, syncDelay = 200, loopGuard = { messages: 12, seconds: 120 } }) {
    this.store = store;
    this.loopGuard = loopGuard;
    this.log = log;
    this.now = now;
    this.syncDelay = syncDelay;
    this.adapters = new Map();
    this.lanes = new Map();
  }

  register(adapter) { this.adapters.set(adapter.agent, adapter); }

  /** `method` and `what` name something not every adapter can do. */
  adapter(agent, method, what) {
    const adapter = this.adapters.get(agent);
    if (!adapter) throw new BridgeError(`unknown agent "${agent}"; available: ${[...this.adapters.keys()].join(', ')}`);
    if (method && !adapter[method]) throw new BridgeError(`the bridge cannot ${what} a ${agent} session`);
    return adapter;
  }

  async start() {
    for (const m of this.store.messagesIn('sending')) {
      this.store.setMessage(m.id, { state: 'unconfirmed', detail: 'bridge restarted during delivery' }, this.now());
    }
    for (const adapter of this.adapters.values()) {
      try { await adapter.start?.(); } catch (error) { this.log('error', `${adapter.agent}: start failed`, error); }
    }
    await this.reap();
    this.scheduleSync();
  }

  async stop() {
    clearTimeout(this.syncTimer);
    this.stopped = true;
    for (const adapter of this.adapters.values()) {
      try { await adapter.stop?.(); } catch (error) { this.log('error', `${adapter.agent}: stop failed`, error); }
    }
  }

  // --- sessions -----------------------------------------------------------

  /**
   * Record that a session is alive. Safe to repeat; only the given fields change.
   * `continues` is the native id this session replaced in the same window (/clear).
   */
  upsertSession({ agent, nativeId, kind = 'session', continues, parent, name, cwd, pid, activity, meta }) {
    const id = `${agent}:${nativeId}`;
    const at = this.now();
    const known = this.store.session(id);
    if (known) {
      this.store.updateSession(id, {
        name, cwd, pid, activity, seenAt: at, status: 'live', endedAt: null, endReason: null, activeAt: this.stirred(known, activity),
        meta: meta && { ...known.meta, ...meta },
      });
    } else {
      const previous = continues && this.store.session(`${agent}:${continues}`);
      this.store.insertSession({
        id, agent, nativeId, kind, name: name ?? previous?.name, cwd, pid, meta,
        lineage: previous?.lineage ?? id, activity: activity ?? 'unknown', createdAt: at,
      });
      if (previous) {
        this.store.link(previous.id, id, 'continued', at);
        this.endSession(previous.id, 'continued');
      }
    }
    if (parent) this.store.link(parent.id, id, parent.kind, at);

    const session = this.store.session(id);
    if (session.kind === 'session') {
      if (!known || known.status !== 'live' || known.name !== session.name) this.scheduleSync();
    }
    return session;
  }

  endSession(id, reason) {
    const session = this.store.session(id);
    if (!session || session.status !== 'live') return;
    this.store.updateSession(id, { status: 'ended', activity: 'unknown', endedAt: this.now(), endReason: reason });
    if (session.kind === 'session') this.scheduleSync();
  }

  setActivity(id, activity) {
    this.store.updateSession(id, { activity, seenAt: this.now(), activeAt: this.stirred(this.store.session(id), activity) });
  }

  /** The new time of last activity, if this is a change of it. */
  stirred(known, activity) { return known && activity && activity !== known.activity ? this.now() : undefined; }

  /** The session the user's own messages come from. */
  user() { return this.upsertSession({ agent: HUMAN, nativeId: 'dashboard', name: 'your user (dashboard)', activity: 'idle' }); }

  /** The session a reference means now: `/clear` moves a window's address to its new session. */
  resolve(ref) {
    const exact = this.store.session(ref);
    let hits = exact ? [exact] : this.store.match(ref);
    if (hits.some((s) => s.status === 'live')) hits = hits.filter((s) => s.status === 'live');
    const lineages = new Set(hits.map((s) => s.lineage));
    if (!lineages.size) throw new BridgeError(`no session matches "${ref}"`);
    if (lineages.size > 1) {
      const list = hits.slice(0, 8).map((s) => `${s.id} (${s.name ?? 'unnamed'}, ${s.cwd ?? 'no cwd'})`).join('\n');
      throw new BridgeError(`"${ref}" matches several sessions; use an id:\n${list}`);
    }
    return this.current(hits[0]);
  }

  current(session) {
    if (session.status === 'live') return session;
    return this.store.lineage(session.lineage).find((s) => s.status === 'live') ?? session;
  }

  /** Ask each adapter which sessions still exist. Only a definite "gone" ends one. */
  async reap() {
    await Promise.all(this.store.live().map(async (session) => {
      const adapter = this.adapters.get(session.agent);
      if (!adapter) return;
      try {
        const seen = await adapter.check(session);
        if (seen.alive === false) this.endSession(session.id, 'gone');
        else if (seen.alive && this.store.session(session.id)?.status === 'live') {
          this.store.updateSession(session.id, {
            activity: seen.activity, name: seen.name, seenAt: this.now(), activeAt: this.stirred(this.store.session(session.id), seen.activity),
          });
          if (seen.name && seen.name !== session.name) this.scheduleSync();
        }
      } catch (error) { this.log('warn', `${session.id}: check failed`, error); }
    }));
    for (const child of this.store.live('subagent')) {
      const parent = this.store.parentOf(child.id, 'subagent');
      if (parent && this.store.session(parent)?.status !== 'live') this.endSession(child.id, 'parent ended');
    }
  }

  // --- avatars ------------------------------------------------------------

  scheduleSync() {
    if (this.stopped) return;
    clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => this.sync(), this.syncDelay);
    this.syncTimer.unref?.();
  }

  sync() {
    this.syncing = (this.syncing ?? Promise.resolve()).then(async () => {
      const live = this.store.live().filter((s) => !s.meta.unreachable);
      await Promise.all([...this.adapters.values()].map(async (adapter) => {
        try { await adapter.syncAvatars?.(live.filter((s) => s.agent !== adapter.agent)); }
        catch (error) { this.log('error', `${adapter.agent}: avatar sync failed`, error); }
      }));
    });
    return this.syncing;
  }

  // --- messages -----------------------------------------------------------

  /**
   * Deliver a message now or fail; nothing is kept for later. Resolves with the message in its resulting state.
   * `replyTo` is the id of the message it answers. Agents answer without naming one, so theirs is worked out.
   */
  async send({ from, to, body, replyTo }) {
    const sender = this.sender(from, body);
    if (replyTo && !this.store.message(replyTo)) throw new BridgeError(`no message ${replyTo}`);
    const recipient = this.resolve(to);
    if (recipient.lineage === sender.lineage) throw new BridgeError('a session cannot message itself');
    return this.post(sender, recipient, body, { replyTo });
  }

  /** Send to every live session that can be reached. Resolves with one message for each; some may have failed. */
  async broadcast({ from, body }) {
    const sender = this.sender(from, body);
    const others = this.store.live().filter((s) => s.lineage !== sender.lineage && s.agent !== HUMAN && !s.meta.unreachable);
    if (!others.length) throw new BridgeError('there is no other live session');
    const batch = randomUUID();
    return Promise.all(others.map((recipient) => this.post(sender, recipient, body, { batch })));
  }

  sender(from, body) {
    const sender = this.store.session(from);
    if (!sender) throw new BridgeError(`sender "${from}" is not a registered session`);
    if (!body?.trim()) throw new BridgeError('message is empty');
    return sender;
  }

  async post(sender, recipient, body, { replyTo, batch }) {
    const id = randomUUID();
    this.store.insertMessage({
      id, from: sender.id, to: recipient.id, body, batch, state: 'sending', createdAt: this.now(),
      replyTo: replyTo ?? (sender.agent === HUMAN ? null : this.store.unanswered(recipient.id, sender.id)?.id),
    });
    const refusal = this.loops(sender, recipient);
    if (refusal) this.store.setMessage(id, { state: 'failed', detail: explain(refusal) }, this.now());
    else await this.enqueue(id);
    return this.store.message(id);
  }

  /** Note a message two sessions of one agent exchanged natively. The bridge does not deliver it. */
  recordMessage({ id, from, to, body }) {
    if (this.store.message(id) || !this.store.session(from) || !this.store.session(to)) return;
    this.store.insertMessage({ id, from, to, body, state: 'sent', native: true, replyTo: this.store.unanswered(to, from)?.id, createdAt: this.now() });
  }

  /** Two agents answering each other never stop by themselves. The error for a message that must not go out, if any. */
  loops(sender, recipient) {
    if (sender.agent === HUMAN || recipient.agent === HUMAN) return null;
    const { messages, seconds } = this.loopGuard;
    const pair = this.store.pair(sender.lineage, recipient.lineage);
    if (!pair.pausedAt) {
      if (this.store.exchanged(pair, this.now() - seconds * 1000) <= messages) return null;
      this.store.pause(pair, this.now());
      this.log('warn', `paused ${pair.a} and ${pair.b}: more than ${messages} messages in ${seconds} s`);
    }
    return new NeedsUser(`messages between ${sender.id} and ${recipient.id} are paused, because more than ${messages} within ${seconds} seconds look like a loop. `
      + 'The user can resume them in the dashboard, which "agent-bridge dashboard" opens');
  }

  resume(one, other) {
    const pair = this.store.pair(one, other);
    if (!pair.pausedAt) throw new BridgeError('these two sessions are not paused');
    this.store.resume(pair);
  }

  /** One lane per recipient keeps messages in order. */
  enqueue(id) {
    const message = this.store.message(id);
    const lane = this.store.session(message.to).lineage;
    const run = (this.lanes.get(lane) ?? Promise.resolve()).then(() => this.attempt(id));
    this.lanes.set(lane, run);
    run.finally(() => { if (this.lanes.get(lane) === run) this.lanes.delete(lane); });
    return run;
  }

  async attempt(id) {
    const message = this.store.message(id);
    const recipient = this.current(this.store.session(message.to));
    const sender = this.store.session(message.from);
    this.store.setMessage(id, { state: 'sending', to: recipient.id }, this.now());
    try {
      const body = sender.agent === HUMAN ? fromUser(message.body, message.replyTo && this.store.message(message.replyTo).body) : message.body;
      const { state, detail } = recipient.agent === HUMAN ? { state: 'confirmed' }
        : await this.adapter(recipient.agent).deliver(recipient, { ...message, body, to: recipient.id }, sender);
      // The adapter may already have reported a later state while deliver() was running.
      if (this.store.message(id).state === 'sending') this.messageStatus(id, state, detail);
    } catch (error) {
      this.log('warn', `message ${id} to ${recipient.id} failed`, error);
      this.messageStatus(id, 'failed', error, { notify: false });
    }
  }

  /**
   * Update a message. A held or failed one is reported to its sender unless they are still waiting on send().
   * `reason` is an error, or text about something only the user can solve.
   */
  messageStatus(id, state, reason, { notify = true } = {}) {
    const before = this.store.message(id);
    if (!before || before.state === state || before.state === 'confirmed') return;
    const error = ALARMING.has(state) ? (reason instanceof Error ? reason : new NeedsUser(reason ?? 'no reason was given')) : null;
    this.store.setMessage(id, { state, detail: error ? explain(error) : reason, needsUser: Boolean(error) && forUser(error) }, this.now());
    if (!notify || !error || before.state === 'sending') return;
    const sender = this.current(this.store.session(before.from));
    const recipient = this.store.session(before.to);
    Promise.resolve(this.adapters.get(sender.agent)?.notify?.(sender, { message: this.store.message(id), recipient }))
      .catch((error) => this.log('warn', `could not notify ${sender.id}`, error));
  }

  // --- dispatch -----------------------------------------------------------

  /** Start an independent session and hand it its task as a message from the dispatching session. */
  async dispatch({ from, agent, prompt, cwd, model, effort, name, permissionMode, visible = true }) {
    const parent = this.sender(from, prompt);
    const adapter = this.adapter(agent);
    if (!cwd && !parent.cwd) throw new BridgeError('say which folder the new session should work in');
    const launched = await adapter.launch({
      cwd: cwd ?? parent.cwd, model, effort, name, permissionMode, visible, parent,
    });
    const child = this.upsertSession({
      agent, name, cwd: cwd ?? parent.cwd, ...launched, parent: { id: parent.id, kind: 'dispatched' },
    });
    const message = await this.send({ from: parent.id, to: child.id, body: prompt });
    return { session: this.store.session(child.id), message };
  }

  /** A turn finished. A dispatched session that did not answer its dispatcher has its final text sent back. */
  async turnEnded(id, { text } = {}) {
    this.setActivity(id, 'idle');
    const parent = this.store.parentOf(id, 'dispatched');
    if (!parent) return;
    const boss = this.current(this.store.session(parent));
    if (boss.status !== 'live' || this.store.hasReplied(id, boss.id)) return;
    await this.send({ from: id, to: boss.id, body: text?.trim() || '(finished without a final message)' });
  }

  // --- control ------------------------------------------------------------

  controlled(ref) {
    const session = this.resolve(ref);
    if (session.agent === HUMAN) throw new BridgeError(`${session.id} is your user, not a session of an agent`);
    if (session.status !== 'live') throw new BridgeError(`${session.id} has ended`);
    return session;
  }

  async interrupt(ref) {
    const session = this.controlled(ref);
    await this.adapter(session.agent, 'interrupt', 'interrupt').interrupt(session);
    return session;
  }

  /** End a session and its window. An agent may only close what was dispatched; the rest are windows the user opened. */
  async close(ref, { by }) {
    const session = this.controlled(ref);
    const { agent, lineage } = this.store.session(by);
    if (lineage === session.lineage) throw new BridgeError('a session cannot close itself');
    if (agent !== HUMAN && !this.store.lineage(session.lineage).some((s) => this.store.parentOf(s.id, 'dispatched'))) {
      throw new BridgeError(`${session.id} was not started with dispatch, so only your user may close it`);
    }
    await this.adapter(session.agent, 'close', 'close').close(session);
    this.endSession(session.id, 'closed');
    return session;
  }

  /** Change the model or effort a running session continues with. */
  async setEngine(ref, { model, effort }) {
    if (!model && !effort) throw new BridgeError('give a model, an effort, or both');
    const session = this.controlled(ref);
    await this.adapter(session.agent, 'setEngine', 'change the model or effort of').setEngine(session, { model, effort });
    return session;
  }

  // --- graph --------------------------------------------------------------

  /** Everything within `depth` hops of a session, across relations and messages. */
  graph(ref, depth = 2) {
    const root = this.resolve(ref);
    const nodes = new Map([[root.id, root]]);
    const edges = new Map();
    let frontier = [root.id];
    for (let hop = 0; hop < depth && frontier.length; hop += 1) {
      const next = [];
      for (const id of frontier) {
        for (const edge of [...this.store.edges(id), ...this.store.conversations(id)]) {
          edges.set(`${edge.parent}|${edge.child}|${edge.kind}`, edge);
          for (const other of [edge.parent, edge.child]) {
            if (nodes.has(other)) continue;
            nodes.set(other, this.store.session(other));
            next.push(other);
          }
        }
      }
      frontier = next;
    }
    return { root: root.id, nodes: [...nodes.values()].filter(Boolean), edges: [...edges.values()] };
  }
}
