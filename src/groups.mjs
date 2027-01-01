// A group chat is a session that hands on what a member writes to it to all the others. To the agents it is an address like any
// other, so they write to it, and answer it, with whatever they use for sessions.
import { BridgeError, excerpt, GROUP, HUMAN, NeedsUser, withoutAdvice } from './core.mjs';
import { spelled, usable } from './names.mjs';
import { say } from './text.mjs';

/** A group none of whose members is there any more is closed after this long without a message. */
const FORGOTTEN = 7 * 86_400_000;

export class Groups {
  constructor(core) { this.core = core; }

  get store() { return this.core.store; }

  live() { return this.store.live().filter((s) => s.agent === GROUP); }

  /** The sessions in a group, each as its window is now. Those that have ended stay in it: they may be resumed. */
  members(group) { return group.meta.members.map((lineage) => this.core.current(this.store.session(lineage))); }

  /** The live group of that name or id. */
  find(ref) {
    const wanted = spelled(String(ref)).toLowerCase();
    const named = this.live().filter((g) => [g.id, g.nativeId, g.name].some((name) => name.toLowerCase() === wanted));
    const group = named[0] ?? this.core.resolve(ref);
    if (group.agent !== GROUP) throw new BridgeError(say('no group', { id: group.id }));
    if (group.status !== 'live') throw new BridgeError(say('group closed', { id: group.id }));
    return group;
  }

  /** `by` is the session that asks for it, and is in it unless it is the user, who reads every group on the dashboard. */
  create({ name, members = [], by }) {
    const clean = usable(name) && spelled(usable(name));
    if (!clean) throw new BridgeError(say('group name'));
    const taken = this.live().find((g) => g.name.toLowerCase() === clean.toLowerCase());
    if (taken) throw new BridgeError(say('group exists', { id: taken.id }));
    const lineages = this.lineages(by.agent === HUMAN ? members : ['me', ...members], by);
    // An earlier group of that name keeps its messages to itself.
    let nativeId = clean;
    for (let n = 2; this.store.session(`${GROUP}:${nativeId}`); n += 1) nativeId = `${clean}-${n}`;
    return this.core.upsertSession({ agent: GROUP, nativeId, name: clean, activity: 'idle', meta: { members: lineages } });
  }

  /** Without `members`, the one that asks joins. */
  add({ group: ref, members, by }) {
    const group = this.find(ref);
    const lineages = this.lineages(members?.length ? members : ['me'], by);
    if (lineages.some((lineage) => lineage !== by.lineage)) this.mustBelong(group, by);
    return this.set(group, [...new Set([...group.meta.members, ...lineages])]);
  }

  /** Without `members`, the one that asks leaves. The last one out closes it. */
  remove({ group: ref, members, by }) {
    const group = this.find(ref);
    this.mustBelong(group, by);
    const lineages = this.lineages(members?.length ? members : ['me'], by);
    const stranger = lineages.find((lineage) => !group.meta.members.includes(lineage));
    if (stranger) throw new BridgeError(say('not a member', { id: stranger, group: group.id }));
    const left = this.set(group, group.meta.members.filter((lineage) => !lineages.includes(lineage)));
    if (!left.meta.members.length) this.core.endSession(group.id, 'closed');
    return this.store.session(group.id);
  }

  close({ group: ref, by }) {
    const group = this.find(ref);
    this.mustBelong(group, by);
    this.core.endSession(group.id, 'closed');
    return this.store.session(group.id);
  }

  /** What was said in it, oldest first. */
  history(group, limit) { return this.store.saidTo(group.id, limit); }

  lineages(refs, by) {
    const sessions = refs.map((ref) => this.core.whom(ref, by.id)).filter((s) => s.agent !== HUMAN);
    if (!sessions.length && by.agent === HUMAN && refs.length === 1 && refs[0] === 'me') throw new BridgeError(say('group who'));
    const wrong = sessions.find((s) => s.agent === GROUP || s.kind !== 'session');
    if (wrong) throw new BridgeError(say('cannot join', { id: wrong.id }));
    return [...new Set(sessions.map((s) => s.lineage))];
  }

  mustBelong(group, { agent, lineage }) {
    if (agent !== HUMAN && !group.meta.members.includes(lineage)) throw new BridgeError(say('not in group', { id: group.id }));
  }

  set(group, members) { return this.core.upsertSession({ agent: GROUP, nativeId: group.nativeId, meta: { members } }); }

  // --- messages -----------------------------------------------------------

  /** Hand a message on. Whoever did not get it is reported to its sender one by one, unless nobody did. */
  async deliver(group, message, sender) {
    if (group.status !== 'live') throw new BridgeError(say('group closed', { id: group.id }));
    this.mustBelong(group, sender);
    const others = this.members(group).filter((s) => s.lineage !== sender.lineage);
    const here = others.filter((s) => s.status === 'live');
    if (!here.length) throw new BridgeError(say('nobody in group', { id: group.id }));
    const copies = await Promise.all(here.map((s) => this.core.post(group, s, message.body, { batch: message.id })));
    const failed = copies.filter((c) => c.state === 'failed');
    const reasons = failed.map((c) => `${c.to}: ${withoutAdvice(c.detail)}`).join('\n');
    if (failed.length === copies.length) throw new (failed.some((c) => c.needsUser) ? NeedsUser : BridgeError)(say('group unreached', { reasons }));
    for (const copy of failed) this.tell(copy);
    const away = others.filter((s) => !here.includes(s)).map((s) => s.name ?? s.id);
    return { state: 'confirmed', detail: [reasons, away.length && say('away', { names: away.join(', ') })].filter(Boolean).join('\n') || undefined };
  }

  /** What a member reads: who said it, and where. */
  wrap(group, { batch, body }) {
    const { from, replyTo } = this.store.message(batch);
    const by = this.core.current(this.store.session(from));
    // Only the user picks what to answer; for agents it is worked out, and they say themselves what they mean.
    const about = by.agent === HUMAN && replyTo && say('about message', { text: excerpt(this.store.message(replyTo).body) });
    const who = by.agent === HUMAN ? say('group user') : say('group peer', { name: by.name ?? say('unnamed'), id: by.id });
    return [say('in group', { group: group.name, count: group.meta.members.length, who }), ...(about ? [about] : []), '', body].join('\n');
  }

  /** Tell whoever wrote it what became of a copy. */
  tell(copy) {
    const { from, body } = this.store.message(copy.batch);
    const sender = this.core.current(this.store.session(from));
    Promise.resolve(this.core.adapters.get(sender.agent)?.notify?.(sender, { message: { ...copy, body }, recipient: this.store.session(copy.to) }))
      .catch((error) => this.core.log('warn', `could not notify ${sender.id}`, error));
  }

  // --- upkeep -------------------------------------------------------------

  /** Who is in what, as edges of the graph. */
  edges(id) {
    const { agent, lineage, meta, createdAt: at } = this.store.session(id);
    if (agent === GROUP) return meta.members.length ? this.members({ meta }).map((s) => ({ parent: id, child: s.id, kind: 'member', at })) : [];
    return this.live().filter((g) => g.meta.members.includes(lineage)).map((g) => ({ parent: g.id, child: id, kind: 'member', at: g.createdAt }));
  }

  reap() {
    for (const group of this.live()) {
      if (this.core.now() - (group.activeAt ?? group.createdAt) > FORGOTTEN && !this.members(group).some((s) => s.status === 'live')) this.core.endSession(group.id, 'gone');
    }
  }
}
