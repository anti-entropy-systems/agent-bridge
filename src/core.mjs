import { randomUUID } from 'node:crypto';

/** A problem the calling agent can solve itself: a wrong id, a session that has ended, an empty message. */
export class BridgeError extends Error {}

/** A problem only the person at the machine can solve. Any error that is not a BridgeError counts as one too. */
export class NeedsUser extends BridgeError {}

/** What an agent is told about an error. */
export const explain = (error) => (error instanceof BridgeError && !(error instanceof NeedsUser) ? error.message
  : `${error.message.replace(/[.\s]*$/, '.')} You cannot fix this yourself: tell your user what happened and what is needed from them.`);

const ALARMING = new Set(['held', 'failed']);

export class Core {
  constructor({ store, log = () => {}, now = Date.now, syncDelay = 200 }) {
    this.store = store;
    this.log = log;
    this.now = now;
    this.syncDelay = syncDelay;
    this.adapters = new Map();
    this.lanes = new Map();
  }

  register(adapter) { this.adapters.set(adapter.agent, adapter); }

  adapter(agent) {
    const adapter = this.adapters.get(agent);
    if (!adapter) throw new BridgeError(`unknown agent "${agent}"; available: ${[...this.adapters.keys()].join(', ')}`);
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
        name, cwd, pid, activity, seenAt: at, status: 'live', endedAt: null, endReason: null,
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

  setActivity(id, activity) { this.store.updateSession(id, { activity, seenAt: this.now() }); }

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
          this.store.updateSession(session.id, { activity: seen.activity, name: seen.name, seenAt: this.now() });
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

  /** Deliver a message now or fail; nothing is kept for later. Resolves with the message in its resulting state. */
  async send({ from, to, body }) {
    const sender = this.store.session(from);
    if (!sender) throw new BridgeError(`sender "${from}" is not a registered session`);
    if (!body?.trim()) throw new BridgeError('message is empty');
    const recipient = this.resolve(to);
    if (recipient.lineage === sender.lineage) throw new BridgeError('a session cannot message itself');
    const message = { id: randomUUID(), from: sender.id, to: recipient.id, body, state: 'sending', createdAt: this.now() };
    this.store.insertMessage(message);
    await this.enqueue(message.id);
    return this.store.message(message.id);
  }

  /** Note a message two sessions of one agent exchanged natively. The bridge does not deliver it. */
  recordMessage({ id, from, to, body }) {
    if (this.store.message(id) || !this.store.session(from) || !this.store.session(to)) return;
    this.store.insertMessage({ id, from, to, body, state: 'sent', createdAt: this.now() });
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
      const { state, detail } = await this.adapter(recipient.agent).deliver(recipient, { ...message, to: recipient.id }, sender);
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
    const detail = ALARMING.has(state) ? explain(reason instanceof Error ? reason : new NeedsUser(reason ?? 'no reason was given')) : reason;
    this.store.setMessage(id, { state, detail }, this.now());
    if (!notify || !ALARMING.has(state) || before.state === 'sending') return;
    const sender = this.current(this.store.session(before.from));
    const recipient = this.store.session(before.to);
    Promise.resolve(this.adapters.get(sender.agent)?.notify?.(sender, { message: this.store.message(id), recipient }))
      .catch((error) => this.log('warn', `could not notify ${sender.id}`, error));
  }

  // --- dispatch -----------------------------------------------------------

  /** Start an independent session and hand it its task as a message from the dispatching session. */
  async dispatch({ from, agent, prompt, cwd, model, effort, name, visible = true }) {
    const parent = this.store.session(from);
    if (!parent) throw new BridgeError(`dispatching session "${from}" is not registered`);
    if (!prompt?.trim()) throw new BridgeError('prompt is empty');
    const adapter = this.adapter(agent);
    const launched = await adapter.launch({
      cwd: cwd ?? parent.cwd, model, effort, name, visible, parent,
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

  async interrupt(ref) {
    const session = this.resolve(ref);
    if (session.status !== 'live') throw new BridgeError(`${session.id} has ended`);
    await this.adapter(session.agent).interrupt(session);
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
