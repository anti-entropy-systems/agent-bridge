import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { Groups } from './groups.mjs';
import { beginning, forgetOld, keep, lengthOf, LIMIT } from './length.mjs';
import { nameInFolder, spelled, usable } from './names.mjs';
import { ADVICE, say } from './text.mjs';

/** A problem the calling agent can solve itself: a wrong id, a session that has ended, an empty message. */
export class BridgeError extends Error {}

/** A problem only the person at the machine can solve. Any error that is not a BridgeError counts as one too. */
export class NeedsUser extends BridgeError {}

const forUser = (error) => !(error instanceof BridgeError) || error instanceof NeedsUser;

/** What an agent is told about an error. */
/** What a sender is told about a message that did not simply arrive. */
export const noticeOf = ({ state, detail, body }, to) => `[agent-bridge] ${say(`told ${state}`, { to: to.id, detail, text: body.slice(0, 200) })}`;
export const explain = (error) => (forUser(error) ? say('advice', { error: error.message.replace(/[.。\s]*$/, '') }) : error.message);

/** The same for the user, who needs no advice to tell the user. */
export const withoutAdvice = (text) => ADVICE.reduce((left, advice) => left?.replace(advice, ''), text) ?? null;

const ALARMING = new Set(['held', 'failed']);

/** The `agent` of the session that stands for the person at the dashboard. It has no adapter: whatever is sent to it is shown there. */
export const HUMAN = 'human';

/** The `agent` of a session that is a group chat. It has no adapter either: groups.mjs hands on what is sent to it. */
export const GROUP = 'group';

/** Text for a place where only one line fits, and in Claude Code's case one inside a tag. */
export const oneLine = (text) => text.replace(/[\s"<>&]+/g, ' ').trim();
/** What a session goes by among those of another agent. */
export const labelOf = (s) => (s.agent === HUMAN ? s.name : `${s.agent}: ${oneLine(s.name || `${s.cwd ? basename(s.cwd) : 'session'} ${s.nativeId.slice(0, 8)}`)}`);

export const excerpt = (text) => { const line = text.replace(/\s+/g, ' ').trim(); return line.length > 160 ? `${line.slice(0, 160)}…` : line; };

/** A message under one line that says who wrote it, for where the agent's own form does not. */
export const signed = (by, body, { group, about } = {}) => `from ${by.agent === HUMAN ? 'user' : by.id}${group ? ` in ${group.id}` : ''}${about ? `\nre: ${excerpt(about)}` : ''}\n\n${body}`;

/** Only the user may write as much as they like. */
export function mustBeShort(sender, body) {
  const count = sender.agent === HUMAN ? 0 : lengthOf(body);
  if (count > LIMIT) throw new BridgeError(say('too many words', { count, max: LIMIT }));
}

const isNumbered = (alias, name) => alias === name || (alias?.startsWith(`${name}-`) && /^\d+$/.test(alias.slice(name.length + 1)));

export class Core {
  /** Two sessions that exchange more than `loopGuard.messages` within `loopGuard.seconds` are paused until the user resumes them. */
  constructor({ store, log = () => {}, now = Date.now, syncDelay = 200, loopGuard = { messages: 12, seconds: 120 }, answers }) {
    this.store = store;
    this.answers = answers; // the folder for last words too long to pass on
    this.loopGuard = loopGuard;
    this.log = log;
    this.now = now;
    this.syncDelay = syncDelay;
    this.adapters = new Map();
    this.lanes = new Map();
    this.workingSince = new Map();
    this.missing = new Map(); // sender and group -> who did not get the last message
    this.groups = new Groups(this);
  }

  register(adapter) { this.adapters.set(adapter.agent, adapter); }

  /** `method` is something not every adapter can do, and `lacking` the text that says so. */
  adapter(agent, method, lacking) {
    const adapter = this.adapters.get(agent);
    if (!adapter) throw new BridgeError(say('unknown agent', { agent, known: [...this.adapters.keys()].join(', ') }));
    if (method && !adapter[method]) throw new BridgeError(say(lacking, { agent }));
    return adapter;
  }

  async start() {
    if (this.answers) forgetOld(this.answers);
    for (const m of this.store.messagesIn('sending')) {
      this.store.setMessage(m.id, { state: 'unconfirmed', detail: say('restarted') }, this.now());
    }
    for (const l of this.store.launches({ states: ['starting'], limit: 1000 })) {
      this.store.setLaunch(l.id, { state: 'failed', detail: say('launch interrupted') }, this.now());
    }
    for (const session of this.store.live()) if (!session.alias) this.store.updateSession(session.id, { alias: this.aliasFor(session) });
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
   * `alias` is a fixed name given to the session itself (AGENT_BRIDGE_PEER); one in its folder needs no mention.
   */
  upsertSession({ agent, nativeId, kind = 'session', continues, parent, name, alias, cwd, pid, activity, meta }) {
    const id = `${agent}:${nativeId}`;
    const at = this.now();
    const known = this.store.session(id);
    const given = usable(alias);
    if (given) meta = { ...meta, alias: given };
    if (known) {
      // A later change of folder is only the session moving about.
      const renamed = known.status !== 'live' || (cwd && !known.cwd) || (given && given !== known.meta.alias);
      this.store.updateSession(id, {
        alias: renamed ? this.aliasFor({ ...known, cwd: cwd ?? known.cwd, meta: { ...known.meta, ...meta } }) : undefined,
        name, cwd, pid, activity, seenAt: at, status: 'live', endedAt: null, endReason: null, activeAt: this.stirred(known, activity),
        meta: meta && { ...known.meta, ...meta },
      });
    } else {
      const previous = continues && this.store.session(`${agent}:${continues}`);
      if (previous?.meta.alias) meta = { alias: previous.meta.alias, ...meta };
      const session = {
        id, agent, nativeId, kind, name: name ?? previous?.nativeName, alias: previous?.alias, cwd, pid, meta,
        lineage: previous?.lineage ?? id, activity: activity ?? 'unknown', createdAt: at,
      };
      this.store.insertSession({ ...session, alias: this.aliasFor(session) });
      if (previous) {
        this.store.link(previous.id, id, 'continued', at);
        this.endSession(previous.id, 'continued');
      }
    }
    if (parent) this.store.link(parent.id, id, parent.kind, at);

    const session = this.store.session(id);
    if (session.kind === 'session') {
      if (known && known.status !== 'live') this.log('info', `${id} is back`);
      if (!known || known.status !== 'live' || known.name !== session.name) this.scheduleSync();
    }
    return session;
  }

  /** It turns out only now that a new session goes on with another one. */
  follow(id, previousId) {
    const [session, previous] = [this.store.session(id), this.store.session(previousId)];
    if (!previous || session.lineage !== id || previous.lineage === id) return;
    const meta = { ...(previous.meta.alias && { alias: previous.meta.alias }), ...session.meta };
    this.store.link(previousId, id, 'continued', this.now());
    this.store.updateSession(id, { lineage: previous.lineage, name: session.nativeName ?? previous.nativeName, alias: previous.alias, meta });
    if (previous.status === 'live') this.endSession(previousId, 'continued');
    else this.store.updateSession(previousId, { endReason: 'continued' });
    this.store.updateSession(id, { alias: this.aliasFor(this.store.session(id)) });
    this.scheduleSync();
  }

  /** The fixed name a session goes by, numbered if another live window has it, or null. It keeps the number it has. */
  aliasFor({ agent, kind, lineage, cwd, alias, meta }) {
    const name = kind === 'session' ? usable(meta?.alias) ?? this.nameInFolder(agent, cwd) : null;
    if (!name) return null;
    const taken = new Set(this.store.live().filter((s) => s.lineage !== lineage).map((s) => s.alias));
    if (isNumbered(alias, name) && !taken.has(alias)) return alias;
    let free = name;
    for (let n = 2; taken.has(free); n += 1) free = `${name}-${n}`;
    return free;
  }

  nameInFolder(agent, cwd) { return nameInFolder(agent, cwd, (problem) => this.log('warn', problem)); }

  endSession(id, reason) {
    const session = this.store.session(id);
    if (!session || session.status !== 'live') return;
    this.excuse(id, say('ended unanswered'), this.workingSince.get(id));
    this.store.updateSession(id, { status: 'ended', activity: 'unknown', endedAt: this.now(), endReason: reason });
    if (session.kind === 'session') { this.log('info', `${id} ended: ${reason}`); this.scheduleSync(); }
  }

  /** For a session that stops in the middle of its work: whoever wrote to it since it began that, and was read, would wait forever. */
  excuse(id, body, since) {
    if (since === undefined) return;
    const waiting = this.store.readBy(id, since - 5000).filter((m) => this.owesWords(m) && this.store.unanswered(m.from, id).some((q) => q.id === m.id));
    for (const [to, m] of new Map(waiting.map((one) => [one.from, one]))) {
      this.send({ from: id, to, body, replyTo: m.id, passedOn: true }).catch((error) => this.log('warn', `could not excuse ${id}`, error));
    }
  }

  setActivity(id, activity) {
    this.store.updateSession(id, { activity, seenAt: this.now(), activeAt: this.stirred(this.store.session(id), activity) });
  }

  /** The new time of last activity, if this is a change of it. */
  stirred(known, activity) {
    if (!known || !activity || activity === known.activity) return undefined;
    if (['idle', 'unknown'].includes(activity)) this.workingSince.delete(known.id);
    else if (!this.workingSince.has(known.id)) this.workingSince.set(known.id, this.now());
    return this.now();
  }

  /** The session the user's own messages come from. */
  user() { return this.upsertSession({ agent: HUMAN, nativeId: 'dashboard', name: say('user name'), activity: 'idle' }); }

  /** Sessions by what they go by among those of another agent, which is all that one may know of them. Claude Code tells namesakes apart by something behind it. */
  labelled(ref) {
    const label = ref.replace(/ \[[0-9a-f]{4,}\]$/, '');
    const agent = [...this.adapters.keys(), GROUP].find((name) => label.startsWith(`${name}: `));
    return agent ? this.store.search({ agent, limit: 5000 }).filter((s) => labelOf(s) === label) : [];
  }

  /** The session a reference means now: `/clear` moves a window's address to its new session. */
  resolve(ref) {
    if (typeof ref !== 'string' || !ref) throw new BridgeError(say('no match', { ref }));
    if (ref === 'user') return this.user();
    const exact = this.store.session(ref) ?? (ref.startsWith(`${GROUP}:`) && this.store.session(spelled(ref)));
    let hits = exact ? [exact] : this.store.match(ref);
    if (!hits.length) hits = this.labelled(ref);
    const isLive = (s) => s.status === 'live';
    // A name stays good after /clear, even where the new session has another one.
    if (!hits.some(isLive)) hits = hits.map((s) => this.current(s));
    if (hits.some(isLive)) hits = hits.filter(isLive);
    if (hits.some((s) => s.alias === ref)) hits = hits.filter((s) => s.alias === ref);
    const lineages = new Set(hits.map((s) => s.lineage));
    if (!lineages.size) throw new BridgeError(say('no match', { ref }));
    if (lineages.size > 1) {
      const list = [...lineages].slice(0, 8).map((lineage) => hits.find((s) => s.lineage === lineage)).map((s) => [s.id, s.name ?? say('unnamed'), s.cwd].filter(Boolean).join('  ')).join('\n');
      throw new BridgeError(say('ambiguous', { ref, list }));
    }
    return this.current(hits[0]);
  }

  /** The session behind a native address, as `sender` sees it on a message it wants to answer. */
  at(address, sender) {
    const lineage = address && this.adapters.get(sender.agent)?.lineageAt?.(address);
    const [first] = lineage ? this.store.lineage(lineage) : [];
    return first && this.current(first);
  }

  /** Like resolve, but it also takes "user", and "me" for a caller. */
  whom(ref, caller) {
    if (ref !== 'me') return this.resolve(ref);
    if (!caller) throw new BridgeError(say('no address'));
    return this.store.session(caller);
  }

  current(session) {
    if (session.status === 'live') return session;
    return this.store.lineage(session.lineage).find((s) => s.status === 'live') ?? session;
  }

  /** Ask each adapter which sessions still exist. Only a definite "gone" ends one. */
  async reap() {
    this.groups.reap();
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
          if (seen.name && seen.name !== session.nativeName) this.scheduleSync();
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
      const live = this.store.live();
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
   * `clientId` is the sender's own id for it: sending the same one again only tells what became of it.
   * It is on record before this first gives way: two calls with one id, or a turn that ends right after, must find it.
   */
  async send({ from, to, body, replyTo, clientId, passedOn }) {
    const sender = this.sender(from, body);
    if (replyTo) this.message(replyTo);
    if (this.sentAs(sender, clientId).length) return (await this.settled(sender, clientId))[0];
    const recipient = this.at(to, sender) ?? this.resolve(to);
    if (recipient.lineage === sender.lineage) throw new BridgeError(say('to itself'));
    if (passedOn && recipient.agent !== HUMAN) body = this.shortened(body);
    else if (!passedOn) mustBeShort(sender, body);
    return this.post(sender, recipient, body, { replyTo, clientId, passedOn });
  }

  /** Send to every live session of an agent. Resolves with one message for each; some may have failed. */
  async broadcast({ from, body, clientId }) {
    const sender = this.sender(from, body);
    if (this.sentAs(sender, clientId).length) return this.settled(sender, clientId);
    mustBeShort(sender, body);
    const others = this.store.live().filter((s) => s.lineage !== sender.lineage && s.agent !== HUMAN && s.agent !== GROUP);
    if (!others.length) throw new BridgeError(say('nobody else'));
    const batch = randomUUID();
    return Promise.all(others.map((recipient) => this.post(sender, recipient, body, { batch, clientId })));
  }

  /** Last words, which nobody can be asked to put shorter any more. */
  shortened(words) {
    if (lengthOf(words) <= LIMIT) return words;
    let file;
    try { file = keep(this.answers, words); } catch (error) { this.log('error', 'could not keep the full text of an answer', error); }
    return `${beginning(words)}…${file ? `\n\n\`${file}\`` : ''}`;
  }

  sentAs(sender, clientId) { return clientId ? this.store.sentAs(sender.id, clientId) : []; }

  /** What was sent under `clientId`, once each has been handed over or failed. */
  async settled(sender, clientId) {
    await Promise.all(this.sentAs(sender, clientId).map((m) => this.lanes.get(this.store.session(m.to).lineage)));
    return this.sentAs(sender, clientId);
  }

  message(id) {
    const message = typeof id === 'string' && this.store.message(id);
    if (!message) throw new BridgeError(say('no message', { id }));
    return message;
  }

  /** Wait up to `ms` for the first message back from the session that got `id`, or for its end. */
  async answer(id, ms = 0) {
    const asked = this.message(id);
    const { promise, resolve } = Promise.withResolvers();
    const look = () => {
      const answer = this.store.answerTo(id);
      const session = this.current(this.store.session(asked.to));
      // One that had ended before and took the message all the same is about to be opened by it, or just not listed again yet.
      const opening = session.endedAt < asked.createdAt && this.store.message(id).state !== 'failed';
      const ended = session.status !== 'live' && !opening;
      if (answer) resolve({ answer, ended });
      // Its last words may still be on their way.
      else if (ended) setTimeout(() => resolve({ answer: this.store.answerTo(id) ?? null, ended }), 1000);
    };
    this.store.listeners.add(look);
    const timer = setTimeout(resolve, ms, { answer: null, ended: false });
    try { look(); return await promise; } finally { this.store.listeners.delete(look); clearTimeout(timer); }
  }

  sender(from, body) {
    const sender = from && this.store.session(from);
    if (!sender) throw new BridgeError(say('unknown sender', { id: from }));
    if (typeof body !== 'string' || !body.trim()) throw new BridgeError(say('empty'));
    return sender;
  }

  /** What `to` can be answering: `asked` is the last message `from` the other that it has read. `unread` says whether more is waiting. */
  open(from, to) {
    const unread = new Set(this.adapters.get(this.store.session(to)?.agent)?.unread?.(this.store.session(to)));
    const open = this.store.unanswered(from, to);
    const waits = (m) => unread.has(m.id) || ['sending', 'held'].includes(m.state);
    return { asked: open.find((m) => !waits(m)), unread: open.some(waits) };
  }

  async post(sender, recipient, body, { replyTo, batch, clientId, passedOn }) {
    const id = randomUUID();
    this.store.insertMessage({
      id, from: sender.id, to: recipient.id, body, batch, clientId, passedOn, state: 'sending', createdAt: this.now(),
      replyTo: replyTo ?? (sender.agent === HUMAN || sender.agent === GROUP ? null : this.open(recipient.id, sender.id).asked?.id),
    });
    // Last words end an exchange, and whoever asked for them is still waiting when the two are paused.
    const refusal = passedOn ? null : this.loops(sender, recipient);
    if (refusal) this.store.setMessage(id, { state: 'failed', detail: explain(refusal) }, this.now());
    else await this.enqueue(id);
    return this.store.message(id);
  }

  /** Note a message two sessions of one agent exchanged natively. The bridge does not deliver it. */
  recordMessage({ id, from, to, body }) {
    if (this.store.message(id) || !this.store.session(from) || !this.store.session(to)) return;
    this.store.insertMessage({ id, from, to, body, state: 'sent', native: true, replyTo: this.open(to, from).asked?.id, createdAt: this.now() });
  }

  /** Two agents answering each other never stop by themselves. The error for a message that must not go out, if any. */
  loops(sender, recipient) {
    if (sender.agent === HUMAN || recipient.agent === HUMAN || sender.agent === GROUP) return null;
    // In a group everybody talks to everybody, so it is the group that is paused, and it may take twice as much.
    const group = recipient.agent === GROUP;
    const seconds = this.loopGuard.seconds;
    const messages = this.loopGuard.messages * (group ? 2 : 1);
    const pair = this.store.pair(group ? recipient.lineage : sender.lineage, recipient.lineage);
    if (!pair.pausedAt) {
      const since = this.now() - seconds * 1000;
      if ((group ? this.store.saidBySessions(recipient.id, pair.resetSeq, since) : this.store.exchanged(pair, since)) <= messages) return null;
      this.store.pause(pair, this.now());
      this.log('warn', `paused ${pair.a} and ${pair.b}: more than ${messages} messages in ${seconds} s`);
    }
    return new NeedsUser(say(group ? 'paused group' : 'paused', { from: sender.id, to: recipient.id, messages, seconds }));
  }

  resume(one, other) {
    const pair = this.store.pair(one, other);
    if (!pair.pausedAt) throw new BridgeError(say('not paused'));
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
      const body = sender.agent === HUMAN && recipient.agent !== GROUP ? signed(sender, message.body, { about: message.replyTo && this.store.message(message.replyTo).body })
        : sender.agent === GROUP ? this.groups.wrap(sender, message) : message.body;
      const { state, detail } = recipient.agent === HUMAN ? { state: 'confirmed' }
        : recipient.agent === GROUP ? await this.groups.deliver(recipient, message, sender)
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
    const error = ALARMING.has(state) ? (reason instanceof Error ? reason : new NeedsUser(reason ?? say('no reason'))) : null;
    this.store.setMessage(id, { state, detail: error ? explain(error) : reason, needsUser: Boolean(error) && forUser(error) }, this.now());
    if (!notify || !error || before.state === 'sending') return;
    const sender = this.current(this.store.session(before.from));
    if (sender.agent === GROUP) return void this.groups.tell(this.store.message(id));
    const recipient = this.store.session(before.to);
    Promise.resolve(this.adapters.get(sender.agent)?.notify?.(sender, { message: this.store.message(id), recipient }))
      .catch((error) => this.log('warn', `could not notify ${sender.id}`, error));
  }

  /**
   * Whether a sender whose own tool only says "sent" has to be told what became of its message. Who is missing in a group is
   * told once, and again when that changes: each notice wakes the sender.
   */
  isNews({ from, to, state, detail }) {
    if (ALARMING.has(state)) return true;
    const key = `${from} ${to}`;
    const before = this.missing.get(key);
    if (!detail) { this.missing.delete(key); return false; }
    this.missing.set(key, detail);
    return detail !== before;
  }

  // --- dispatch -----------------------------------------------------------

  /** Start an independent session and hand it its task as a message from the dispatching session. */
  async dispatch({ from, agent, prompt, cwd, model, effort, name, permissionMode, args, visible = true }) {
    let parent = this.sender(from, prompt);
    mustBeShort(parent, prompt);
    const adapter = this.adapter(agent);
    const own = this.adapters.get(parent.agent)?.modeOf?.(parent); // it may have changed since the session was last heard of
    if (own && own !== parent.meta.permissionMode) parent = this.upsertSession({ agent: parent.agent, nativeId: parent.nativeId, meta: { permissionMode: own } });
    const folder = cwd ?? parent.cwd;
    if (!folder) throw new BridgeError(say('no folder'));
    if (args && !(Array.isArray(args) && args.every((arg) => typeof arg === 'string'))) throw new BridgeError(say('bad arguments'));
    const launch = { id: randomUUID(), parent: parent.id, agent, name, cwd: folder, state: 'starting', createdAt: this.now() };
    this.store.insertLaunch(launch);
    const launched = await Promise.try(() => adapter.launch({ cwd: folder, model, effort, name, permissionMode, args, visible, parent })).catch((error) => {
      this.store.setLaunch(launch.id, { state: 'failed', detail: error.message }, this.now());
      throw error;
    });
    const child = this.upsertSession({
      agent, name, cwd: folder, ...launched, parent: { id: parent.id, kind: 'dispatched' },
      // The name chosen for this one session comes before the one its folder gives to all.
      alias: this.nameInFolder(agent, folder) && name,
    });
    this.store.setLaunch(launch.id, { state: 'started', session: child.id }, this.now());
    const message = await this.send({ from: parent.id, to: child.id, body: prompt });
    if (message.state === 'failed') this.store.setLaunch(launch.id, { state: 'started', session: child.id, detail: withoutAdvice(message.detail) }, this.now());
    return { session: this.store.session(child.id), message };
  }

  /** Who is told the last words of a session: the one that dispatched it, and the user if they have asked it something. In its own window it often just says the answer. */
  listeners(id) {
    const user = `${HUMAN}:dashboard`;
    return [...new Set([this.store.parentOf(id, 'dispatched'), this.store.unanswered(user, id).length && user])].filter(Boolean);
  }

  /**
   * Whether the sender of a message is owed what its reader says last, should that answer it no other way. Not for an answer
   * to the reader, whose words are for somebody else then.
   */
  owesWords(message) {
    const { agent } = this.store.session(message.from);
    return agent === HUMAN || (agent !== GROUP && !this.isAnswer(message));
  }

  /** Two sessions take turns: what is said to a question is its answer, and what is said to an answer is the next question. */
  isAnswer(message) {
    let turns = 0;
    let first = message;
    for (; first?.replyTo && !first.passedOn; first = this.store.message(first.replyTo)) turns += 1;
    return Boolean(first?.passedOn) === (turns % 2 === 0);
  }

  /**
   * A turn finished. Its final text goes to whoever waits for an answer and got none. `text` may be a function: several may
   * have asked in one turn. `at`: when it ended, if that is noticed later. It is no answer to what was asked after that.
   */
  async turnEnded(id, { text, to = this.listeners(id), at = Infinity } = {}) {
    this.setActivity(id, 'idle');
    for (const asker of to) {
      const boss = this.current(this.store.session(asker));
      // What it has not read yet gets its own turn, and these words are no answer to it.
      const { asked, unread } = this.open(boss.id, id);
      if (boss.status !== 'live' || asked?.createdAt > at || (!asked && (unread || this.store.hasReplied(id, boss.id)))) continue;
      const said = typeof text === 'function' ? text(boss) : text;
      // That it said nothing matters to those who wait for it, not to one who may only have told it something.
      if (!said?.trim() && !this.listeners(id).includes(asker)) continue;
      await this.send({ from: id, to: boss.id, body: said?.trim() || say('silent end'), replyTo: asked?.id, passedOn: true });
    }
  }

  // --- control ------------------------------------------------------------

  controlled(ref) {
    const session = this.resolve(ref);
    if (session.agent === HUMAN) throw new BridgeError(say('is user', { id: session.id }));
    if (session.agent === GROUP) throw new BridgeError(say('is group', { id: session.id }));
    if (session.status !== 'live') throw new BridgeError(say('ended', { id: session.id }));
    return session;
  }

  async interrupt(ref) {
    const session = this.controlled(ref);
    await this.adapter(session.agent, 'interrupt', 'cannot interrupt').interrupt(session);
    return session;
  }

  /** End a session and its window. An agent may only close what was dispatched; the rest are windows the user opened. */
  async close(ref, { by }) {
    if (this.resolve(ref).agent === GROUP) return this.groups.close({ group: ref, by: this.store.session(by) });
    const session = this.controlled(ref);
    const { agent, lineage } = this.store.session(by);
    if (lineage === session.lineage) throw new BridgeError(say('close itself'));
    if (agent !== HUMAN && !this.store.lineage(session.lineage).some((s) => this.store.parentOf(s.id, 'dispatched'))) {
      throw new BridgeError(say('close others', { id: session.id }));
    }
    await this.adapter(session.agent, 'close', 'cannot close').close(session);
    this.endSession(session.id, 'closed');
    return session;
  }

  /** Change the model or effort a running session continues with. */
  async setEngine(ref, { model, effort }) {
    if (!model && !effort) throw new BridgeError(say('no engine'));
    const session = this.controlled(ref);
    await this.adapter(session.agent, 'setEngine', 'cannot set model').setEngine(session, { model, effort });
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
        // The user is linked to nearly everything, which says nothing about how two sessions relate.
        if (hop && nodes.get(id)?.agent === HUMAN) continue;
        for (const edge of [...this.store.edges(id), ...this.groups.edges(id), ...this.store.conversations(id)]) {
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
