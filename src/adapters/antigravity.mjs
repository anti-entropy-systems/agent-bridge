// The Antigravity App runs one language server. Its address and token are in <data>/daemon/hub_<port>.json, a new file per
// start. ConversationService is documented. The agent messages, the mailbox folders and conversation_summaries.db were
// observed on 2.43.1. No hooks: everything here is read from the App's own database, mailboxes and transcripts.
//
// An avatar is an archived conversation that never ran. The App stores mail for it without waking it or calling a model, so
// what agents send with their own send_message waits on disk until the bridge has taken it, whether or not the bridge is up.
// That tool only reaches conversations of the sender's project, so a lineage has one avatar per project that needs it. This
// goes for Antigravity's own sessions too: in other projects than their own they appear as an avatar.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { BridgeError, explain, GROUP, HUMAN, labelOf, NeedsUser, oneLine } from '../core.mjs';
import { say } from '../text.mjs';

const CONVERSATIONS = 'product.v1.ConversationService';
const SERVER = 'exa.language_server_pb.LanguageServerService';
const MARK = '[agent-bridge]';
const NO_PROJECT = 'outside-of-project';
const TICK = 1000;
/** How long an avatar outlives its session, so that a resumed session keeps its address. */
/** So long after its end, somebody may still be about to write to a session. */
const RECENT = 3_600_000;
const KEEP = 7 * 86_400_000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** `last_modified_time` of a conversation that never ran is in year 1. Must not look like a number: the column would compare it as one. */
const EVER = '0002-01-01';

const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const list = (dir) => { try { return readdirSync(dir); } catch { return []; } };
const running = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
const pathOf = (uri) => resolve(decodeURIComponent(uri.replace(/^file:\/\/\/?(?=[a-z](?::|%3a))/i, '').replace(/^file:\/\//, '')));
const samePath = (a, b) => (process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));
const titleOf = (s) => `${MARK} ${labelOf(s)} (address only, do not type here)`;

export default function create({ core, log, config, kv }) {
  const { store } = core;
  const data = config.antigravity?.data ?? join(homedir(), '.gemini', 'antigravity');
  const projects = config.antigravity?.projects ?? join(homedir(), '.gemini', 'config', 'projects');
  const avatars = new Map(); // conversation id -> { lineage, project, title, retired? }
  const opening = new Map(); // lineage|project -> Promise<conversation id>
  const seen = new Map(); // conversation id -> its row as last handled
  const stopped = new Set(); // conversations interrupted through the bridge whose work is not over yet
  const noted = new Set(); // mail between Antigravity conversations already looked at
  const unread = new Map(); // mail id -> { message, to, pid of the App that has it }
  const strange = new Set();
  let hub = null; // { pid, port, token, version, since }; memory only
  let served = null; // the hub whose start has been handled
  let timer;

  // --- the App ----------------------------------------------------------------

  async function rpc(at, path, body, timeout = 15_000) {
    const res = await fetch(`http://127.0.0.1:${at.port}/${path}`, {
      method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
      headers: { 'content-type': 'application/json', 'connect-protocol-version': '1', 'x-antigravity-csrf-token': at.token },
    });
    const reply = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(`Antigravity: ${reply.message ?? `HTTP ${res.status}`}`), { code: reply.code });
    return reply;
  }

  /** The running App, or null. Files of earlier runs stay behind; a dead pid or a refused token tells them apart. */
  async function connect() {
    if (hub && running(hub.pid)) return hub;
    hub = null;
    const files = list(join(data, 'daemon')).filter((f) => /^hub_\d+\.json$/.test(f)).map((f) => join(data, 'daemon', f));
    for (const file of files) {
      const found = readJson(file);
      if (!found || !running(found.pid)) continue;
      const at = {
        pid: found.pid, port: found.httpPort, token: found.csrfToken, version: found.lsVersion,
        since: statSync(file).mtime.toISOString().replace('T', ' ').slice(0, 19),
      };
      try { await rpc(at, `${SERVER}/Heartbeat`, {}, 3000); return (hub = at); } catch { /* the pid belongs to something else now */ }
    }
    return null;
  }

  async function app(service, method, body) {
    const at = await connect();
    if (!at) throw new NeedsUser(say('app off'));
    try { return await rpc(at, `${service}/${method}`, body); }
    catch (error) {
      if (error.cause?.code !== 'ECONNREFUSED') throw error;
      if (hub === at) hub = null;
      throw new NeedsUser(say('app off'));
    }
  }
  const server = (method, body) => app(SERVER, method, body);

  const conversation = (id) => app(CONVERSATIONS, 'GetConversation', { conversationId: id })
    .catch((error) => { if (error.code === 'not_found') return null; throw error; });

  function query(where, ...args) {
    const db = new DatabaseSync(join(data, 'conversation_summaries.db'), { readOnly: true, timeout: 1000 });
    try {
      return db.prepare(`SELECT conversation_id AS id, title, status, not_fully_idle AS working, killed, last_modified_time AS at,
        parent_conversation_id AS parent, project_id AS project, workspace_uris AS folders
        FROM conversation_summaries WHERE app_data_dir = 'antigravity' AND ${where} ORDER BY nesting_depth`).all(...args);
    } finally { db.close(); }
  }
  const rowOf = (id) => query('conversation_id = ?', id)[0];

  const system = (id, ...path) => join(data, 'brain', id, '.system_generated', ...path);
  const mailNames = (id) => list(system(id, 'messages')).filter((f) => f.endsWith('.json') && f !== 'read.json');
  const mailIn = (id, names = mailNames(id)) => names.map((f) => readJson(system(id, 'messages', f))).filter(Boolean)
    .sort((a, b) => (a.timestamp < b.timestamp ? -1 : 1));
  const isRead = (id, mail) => readJson(system(id, 'messages', 'read.json'))?.[mail] === true;
  /** A person's own input goes through the same mailbox, but has the sender "user" and no content. */
  const fromAgent = (mail) => typeof mail.content === 'string' && UUID.test(mail.sender);

  // --- sessions -----------------------------------------------------------------

  const activityOf = (row) => (row.status === 'CASCADE_RUN_STATUS_RUNNING' ? 'busy' : 'idle');
  const isArchived = (id) => {
    try { return /\barchived:\s*true/.test(readFileSync(join(data, 'annotations', `${id}.pbtxt`), 'utf8')); } catch { return false; }
  };
  /**
   * The App keeps every conversation for ever and has no notion of an open one. In use means: it ran since the App started,
   * and is neither archived nor killed. Others can still be messaged by id; that makes them run, and so registers them.
   */
  const inUse = (row) => row.at >= hub.since && !row.killed && !isArchived(row.id);

  function adopt(row) {
    if (avatars.has(row.id) || row.title?.startsWith(MARK)) return null;
    const parent = row.parent && store.session(`antigravity:${row.parent}`);
    const folder = JSON.parse(row.folders || '[]')[0];
    return core.upsertSession({
      agent: 'antigravity', nativeId: row.id, kind: row.parent ? 'subagent' : 'session', name: row.title || undefined,
      cwd: folder && pathOf(folder), activity: activityOf(row), meta: { project: row.project || NO_PROJECT },
      parent: parent ? { id: parent.id, kind: 'subagent' } : undefined,
    });
  }

  function scan() {
    const stateOf = (row) => [row.at, row.status, row.working, row.title].join('|');
    const changed = query('last_modified_time >= ?', hub.since).filter((row) => seen.get(row.id) !== stateOf(row));
    const found = changed.map((row) => [row, inUse(row) && adopt(row)]).filter(([, session]) => session);
    for (const [row, session] of found) {
      noteMail(row.id);
      if (activityOf(row) === 'idle' && !row.working) finished(row, session);
    }
    for (const row of changed) seen.set(row.id, stateOf(row));
  }

  /** `working` covers subagents, so this is the end of the work and not only of a turn. */
  function finished(row, session) {
    if (session.kind === 'subagent') return core.endSession(session.id, 'finished');
    // One that waits for a command in the background has said so and no more when it is stopped.
    const cut = stopped.delete(row.id) ? say('stopped unanswered') : '';
    const listeners = core.listeners(session.id);
    if (!listeners.length || kv.get(`turn:${row.id}`) === row.at) return undefined;
    collect();
    for (const id of listeners) if (id.startsWith('antigravity:')) noteMail(id.slice('antigravity:'.length));
    const text = (asker) => { const words = finalText(row.id, asker); return words.endsWith(cut) ? words : `${words}\n\n${cut}`; };
    core.turnEnded(session.id, { text, at: Date.parse(row.at) }).catch((error) => log('error', `${session.id}: end of turn`, error));
    return kv.set(`turn:${row.id}`, row.at);
  }

  /** What the last run of a conversation said to one session: the last words before the message of another came in, or else the last of all. */
  function finalText(id, asker) {
    const mailboxes = asker.agent === 'antigravity' ? [asker.nativeId] : [];
    for (const [avatar, { lineage }] of avatars) if (lineage === asker.lineage) mailboxes.push(avatar);
    let lines = [];
    try { lines = readFileSync(system(id, 'logs', 'transcript_full.jsonl'), 'utf8').split('\n').filter(Boolean); }
    catch (error) { log('warn', `${id}: no transcript`, error); }
    let mine = false;
    let answer = '';
    let last = '';
    let cut = false; // a turn that nobody stops ends with words, not with a call
    for (const line of lines) {
      const step = JSON.parse(line);
      if (step.type === 'PLANNER_RESPONSE') cut = Boolean(step.tool_calls?.length) || step.status === 'CANCELED';
      if (step.type === 'USER_INPUT') mine = false;
      else if (step.type === 'SYSTEM_MESSAGE') {
        const sender = / sender=(\S+) /.exec(step.content)?.[1];
        // Its own timers and background commands write to it as well.
        if (sender?.startsWith(`${id}/`)) continue;
        mine = mailboxes.includes(sender);
        last = '';
        if (mine) answer = '';
      } else if (step.type === 'PLANNER_RESPONSE' && step.content) {
        last = step.content;
        if (mine && !step.tool_calls?.length) answer = step.content;
      }
    }
    return answer || (cut ? say('stopped unanswered') : last);
  }

  /** Conversations of one project message each other without the bridge; note it so that the graph and `hasReplied` know. */
  function noteMail(id) {
    const fresh = mailNames(id).filter((f) => !noted.has(f));
    for (const f of fresh) noted.add(f);
    for (const mail of mailIn(id, fresh)) {
      if (!fromAgent(mail) || mail.renderDetails?.messageTitle?.startsWith(MARK)) continue;
      core.recordMessage({ id: mail.id, from: `antigravity:${mail.sender}`, to: `antigravity:${id}`, body: mail.content });
    }
  }

  // --- avatars --------------------------------------------------------------------

  const saveAvatar = (id, avatar) => { avatars.set(id, avatar); kv.set(`avatar:${id}`, avatar); };
  const dropAvatar = (id) => { avatars.delete(id); kv.delete(`avatar:${id}`); };
  /** Whether agents in `project` can write to the session itself. */
  const isLocal = (session, project) => session.agent === 'antigravity' && session.meta.project === project;
  const avatarAt = (lineage, project) => [...avatars].find(([, a]) => a.lineage === lineage && a.project === project && !a.retired)?.[0];

  /** False if the user has deleted that conversation in the App. The next message from its session opens a new one. */
  async function changeAvatar(method, body) {
    try { await app(CONVERSATIONS, method, body); return true; }
    catch (error) { if (error.code !== 'not_found') throw error; return false; }
  }

  async function openAvatar(session, project) {
    const title = titleOf(session);
    const { conversation: { id } } = await app(CONVERSATIONS, 'CreateConversation', {
      title, tags: ['agent-bridge'], ...(project !== NO_PROJECT && { projectId: project }),
    });
    saveAvatar(id, { lineage: session.lineage, project, title });
    await app(CONVERSATIONS, 'UpdateConversation', { conversationId: id, annotations: { archived: true } });
    return id;
  }

  function avatarFor(session, project) {
    const known = avatarAt(session.lineage, project);
    if (known) return known;
    const key = `${session.lineage}|${project}`;
    if (!opening.has(key)) opening.set(key, openAvatar(session, project).finally(() => opening.delete(key)));
    return opening.get(key);
  }

  /**
   * Somebody typed into an avatar, so it is an ordinary conversation now and would answer mail itself. Later messages come
   * from a new avatar. Mail to the old address is still passed on.
   */
  function retireUsed() {
    const ids = [...avatars].filter(([, a]) => !a.retired).map(([id]) => id);
    if (!ids.length) return;
    for (const { id } of query('last_modified_time > ? AND conversation_id IN (SELECT value FROM json_each(?))', EVER, JSON.stringify(ids))) {
      log('info', `avatar ${id} was typed into; it will be replaced`);
      saveAvatar(id, { ...avatars.get(id), retired: true });
    }
  }

  // --- what Antigravity agents send to an avatar -----------------------------------

  let mark = null;
  let idleTicks = 0;
  /** Whether mail may have been sent since the last look: only a conversation that runs sends any, and there can be thousands of mailboxes. */
  function stirred() {
    const db = new DatabaseSync(join(data, 'conversation_summaries.db'), { readOnly: true, timeout: 1000 });
    let now;
    try { now = db.prepare("SELECT max(last_modified_time) AS at, sum(status = 'CASCADE_RUN_STATUS_RUNNING') AS running FROM conversation_summaries").get(); } finally { db.close(); }
    const same = now.at === mark && !now.running;
    mark = now.at;
    idleTicks = same ? idleTicks + 1 : 0;
    // Once more after the last change, and now and then in case the App has written something down late.
    return idleTicks < 2 || idleTicks % 60 === 0;
  }

  const lastLive = new Map(); // lineage -> when it was last seen live
  let turn = 0;
  /** The mailboxes to look into: while the App is at work, those of sessions long over take turns, for there may be very many. */
  function due(all) {
    const now = Date.now();
    for (const { lineage } of store.live()) lastLive.set(lineage, now);
    const [often, seldom] = [[], []];
    for (const entry of avatars) (all || now - (lastLive.get(entry[1].lineage) ?? 0) < RECENT ? often : seldom).push(entry);
    if (turn >= seldom.length) turn = 0;
    const next = seldom.slice(turn, turn + 100);
    turn += 100;
    return [...often, ...next];
  }

  function collect(all = false) {
    for (const [id, avatar] of due(all)) {
      // Mail between two Antigravity sessions stays where the App keeps it until the App is there to take it to the other one.
      if (!hub && avatar.lineage.startsWith('antigravity:')) continue;
      for (const mail of mailIn(id)) if (fromAgent(mail)) relay(id, avatar, mail);
    }
  }

  const taking = new Set();
  function relay(id, avatar, mail) {
    if (taking.has(mail.id)) return;
    taking.add(mail.id);
    const slot = `mail:${mail.id}`;
    const pass = async () => {
      if (!kv.get(slot)) {
        const from = `antigravity:${mail.sender}`;
        const row = store.session(from) ? null : rowOf(mail.sender);
        if (row) adopt(row);
        // send() stores the message before it first waits, so no crash can come between the two.
        const sending = core.send({ from, to: avatar.lineage, body: mail.content });
        kv.set(slot, true);
        sending.then((message) => {
          if (core.isNews(message)) tell(mail.sender, message, store.session(message.to));
        }, (error) => {
          log('warn', `mail ${mail.id} refused`, error);
          tell(mail.sender, { state: 'failed', detail: explain(error), body: mail.content }, store.session(avatar.lineage));
        });
      }
      if (!hub) return;
      await server('DeleteAgentMessage', { messageId: mail.id, recipient: id });
      kv.delete(slot);
    };
    pass().catch((error) => log('error', `mail ${mail.id} to avatar ${id}`, error)).finally(() => taking.delete(mail.id));
  }

  /** Report on a message to the conversation that sent it. Without a senderId it comes from "system", not from the other session. */
  function tell(to, message, recipient) {
    const text = say(`told ${message.state}`, {
      to: recipient ? labelOf(recipient) : say('that session'), detail: message.detail, text: oneLine(message.body).slice(0, 120),
    });
    kv.set(`tell:${randomUUID()}`, { to, text });
  }

  async function report() {
    for (const [slot, { to, text }] of kv.entries('tell:')) {
      kv.delete(slot);
      await server('SendAgentMessage', { recipient: to, content: text, displayTitle: MARK })
        .catch((error) => { if (error.message === say('app off')) kv.set(slot, { to, text }); else log('warn', `could not notify ${to}`, error); });
    }
  }

  // --- upkeep -----------------------------------------------------------------------

  const mine = () => store.live().filter((s) => s.agent === 'antigravity');

  function awaitReading(mail, entry) { unread.set(mail, entry); kv.set(`unread:${mail}`, entry); }

  function checkUnread() {
    for (const [mail, { message, to, pid }] of unread) {
      const read = isRead(to, mail);
      const closed = !read && isArchived(to);
      if (!read && !closed && running(pid)) continue;
      unread.delete(mail);
      kv.delete(`unread:${mail}`);
      if (read) core.messageStatus(message, 'confirmed');
      else if (closed) {
        // Taken back, or it would be read when the user opens that conversation again some day.
        if (hub) server('DeleteAgentMessage', { messageId: mail, recipient: to }).catch((error) => log('warn', `could not take back ${mail}`, error));
        core.messageStatus(message, 'failed', new BridgeError(say('not read', { reason: say('conversation archived') })));
      } else core.messageStatus(message, 'failed', new NeedsUser(say('app left')));
    }
  }

  async function tick() {
    const at = await connect();
    if (at !== served) {
      served = at;
      seen.clear();
      if (at) core.scheduleSync();
      else for (const s of mine()) core.setActivity(s.id, 'unknown');
    }
    if (stirred()) collect(idleTicks > 0);
    checkUnread();
    if (!at) return;
    scan();
    retireUsed();
    await report();
  }

  // --- delivery and launch --------------------------------------------------------------

  /** Whether the App took up a conversation's new mail by itself. */
  async function stirs(id, mail) {
    for (let i = 0; i < 20; i += 1) {
      if (mail && isRead(id, mail)) return true;
      if ((await conversation(id))?.state?.runState !== 'RUN_STATE_IDLE') return true;
      await sleep(150);
    }
    return false;
  }

  function projectOf(cwd) {
    return list(projects).map((f) => f.endsWith('.json') && readJson(join(projects, f))).filter((p) => p && !p.archived).find((p) => {
      const folders = (p.projectResources?.resources ?? []).map((r) => r.folderUri ?? r.gitFolder?.folderUri).filter(Boolean);
      return folders.length === 1 && samePath(pathOf(folders[0]), cwd);
    })?.id;
  }

  /** Leaves one file, <projects>/<id>.json, with the folder and its name; the folder then shows in the App's project list. */
  async function createProject(cwd) {
    const id = randomUUID();
    // The App refuses a second project of the same name, and many folders are called "src".
    const names = [basename(cwd), `${basename(cwd)} (${basename(dirname(cwd))})`, cwd].filter(Boolean);
    for (const [i, name] of names.entries()) {
      try { await server('CreateProject', { project: { id, name, projectResources: { resources: [{ folderUri: pathToFileURL(cwd).href }] } } }); break; }
      catch (error) { if (error.code !== 'already_exists' || i === names.length - 1) throw error; }
    }
    log('info', `created project ${id} for ${cwd}`);
    return id;
  }

  async function trust(projectId, cwd) {
    const trusted = async () => (await server('GetProjectTrustStatus', { projectId })).status?.isProjectTrusted;
    if (await trusted()) return;
    await server('SetWorkspaceTrust', { paths: [cwd], trusted: true, projectId });
    log('info', `marked ${cwd} as trusted`);
    if (!(await trusted())) log('warn', `${cwd} is still restricted: its own hooks and MCP servers will not load`);
  }

  // --- the adapter ----------------------------------------------------------------------

  return {
    agent: 'antigravity',

    async start() {
      for (const [slot, avatar] of kv.entries('avatar:')) avatars.set(slot.slice('avatar:'.length), avatar);
      for (const [slot, entry] of kv.entries('unread:')) unread.set(slot.slice('unread:'.length), entry);
      const loop = async () => {
        try { await tick(); strange.delete('upkeep'); } catch (error) {
          if (!strange.has('upkeep')) log('error', 'upkeep failed', error);
          strange.add('upkeep');
        }
        if (timer !== null) timer = setTimeout(loop, config.antigravity?.tick ?? TICK).unref();
      };
      await loop();
    },

    /** Avatars stay: they run nothing, and they keep mail safe while the bridge is down. */
    async stop() {
      clearTimeout(timer);
      timer = null;
    },

    async identify({ meta }) {
      const id = meta?.['antigravity.google/conversation_id'];
      if (!id || avatars.has(id)) return null;
      const row = rowOf(id);
      const project = row?.project || (await conversation(id))?.metadata.projectId;
      if (!project) return null;
      const session = row ? adopt(row) : core.upsertSession({ agent: 'antigravity', nativeId: id, meta: { project } });
      if (!session) return null;
      // Its project needs the avatars now: list_sessions is about to show their addresses.
      await Promise.all(store.live().filter((s) => !isLocal(s, project)).map((s) => avatarFor(s, project)))
        .catch((error) => log('error', `avatars for project ${project}`, error));
      return session.id;
    },

    lineageAt: (id) => avatars.get(id)?.lineage,

    addressOf(session, caller) {
      const project = store.session(caller).meta.project;
      return isLocal(session, project) ? session.nativeId : avatarAt(session.lineage, project);
    },

    async check(session) {
      if (!(await connect())) return { alive: null };
      const row = rowOf(session.nativeId);
      if (!row) return { alive: (await conversation(session.nativeId)) ? null : false };
      if (row.at < EVER) return { alive: null };
      return inUse(row) ? { alive: true, activity: activityOf(row), name: row.title || undefined } : { alive: false };
    },

    async syncAvatars(foreign) {
      if (!(await connect())) return;
      const live = new Map([...foreign, ...mine()].map((s) => [s.lineage, s]));
      for (const [id, avatar] of avatars) {
        const session = live.get(avatar.lineage);
        const last = store.lineage(avatar.lineage)[0];
        if (session) {
          const title = titleOf(session);
          if (avatar.retired || title === avatar.title) continue;
          if (await changeAvatar('UpdateConversation', { conversationId: id, annotations: { title } })) saveAvatar(id, { ...avatar, title });
          else dropAvatar(id);
        } else if (last?.status !== 'live' && Date.now() - (last?.endedAt ?? 0) > KEEP && !mailIn(id).some(fromAgent)) {
          // One that was typed into holds somebody's conversation, so only the bridge forgets it.
          if (!avatar.retired) await changeAvatar('DeleteConversation', { conversationId: id });
          dropAvatar(id);
        }
      }
    },

    unread(session) {
      checkUnread();
      return [...unread.values()].filter((u) => u.to === session.nativeId).map((u) => u.message);
    },

    async deliver(session, message, sender) {
      const id = session.nativeId;
      const target = await conversation(id);
      if (!target) throw new BridgeError(say('conversation deleted'));
      // It would run all the same, out of sight, and nobody would hear what it says.
      if (target.annotations?.archived || isArchived(id)) throw new BridgeError(say('conversation archived'));
      const { pid } = hub ?? {};
      const project = target.metadata.projectId;
      let from = sender.nativeId;
      let content = message.body;
      if (sender.agent !== 'antigravity' || (await conversation(from))?.metadata.projectId !== project) {
        from = await avatarFor(sender, project);
        if (!(await conversation(from))) { dropAvatar(from); from = await avatarFor(sender, project); }
        // The agent only sees a conversation id as the sender, which does not say who that is.
        if (sender.agent !== HUMAN && sender.agent !== GROUP) {
          const from = say(sender.cwd ? 'from session in' : 'from session', { agent: sender.agent, name: oneLine(sender.name || sender.nativeId), cwd: sender.cwd });
          content = say('text of session', { from, text: message.body });
        }
      }
      content = content.replace(/<(?=\/?SYSTEM_MESSAGE\b)/gi, '&lt;'); // what the App puts around it
      const before = new Set(mailNames(id));
      await server('SendAgentMessage', {
        senderId: from, recipient: id, content, displayTitle: `${MARK} ${labelOf(sender)}`,
        sourceMetadata: { conversationId: from, rootConversationId: from, contentKind: 'CONTENT_KIND_CONVERSATION' },
      });
      const mail = mailIn(id, mailNames(id).filter((f) => !before.has(f))).find((m) => m.sender === from && m.content === content)?.id;
      if (mail) awaitReading(mail, { message: message.id, to: id, pid });
      else strange.add('messages it accepts do not show up in the mailbox folder');
      // Mail alone does not start a conversation that has never run. An empty turn does, and adds no user message.
      try {
        if (!target.state?.updateTime || !(await stirs(id, mail))) await server('SendUserCascadeMessage', { cascadeId: id, items: [] });
      } catch (error) {
        if (error.message === say('app off')) throw new NeedsUser(say('app left'));
        throw new Error(`The message is in the conversation's mailbox, but Antigravity could not start the conversation: ${error.message}`);
      }
      return { state: 'sent' };
    },

    async notify(session, { message, recipient }) { tell(session.nativeId, message, recipient); },

    /** `visible` has no effect: the App lists every conversation. */
    async launch({ cwd, model, effort, name, permissionMode, args }) {
      if (permissionMode !== undefined) throw new BridgeError(say('app has no mode'));
      if (args?.length) throw new BridgeError(say('app has no args'));
      if (!(await connect())) throw new NeedsUser(say('app off'));
      if (!cwd || !existsSync(cwd)) throw new BridgeError(say('not a folder', { folder: cwd }));
      if (effort && !model) throw new BridgeError(say('effort needs model'));
      const projectId = projectOf(cwd) ?? await createProject(cwd);
      await trust(projectId, cwd);
      const { conversation: { id } } = await app(CONVERSATIONS, 'CreateConversation', {
        projectId, title: name, model: model && (effort ? `${model}-${effort}` : model),
      }).catch((error) => { throw model && error.code === 'invalid_argument' ? new BridgeError(error.message) : error; });
      return { nativeId: id, cwd, meta: { project: projectId } };
    },

    async interrupt(session) {
      const [row] = query('conversation_id = ?', session.nativeId);
      if (row?.working || (row && activityOf(row) === 'busy')) stopped.add(session.nativeId);
      await server('CancelCascadeInvocation', { cascadeId: session.nativeId, killBackgroundTasks: true });
    },

    /** Stops it with its subagents and puts it in the App's archive, from where the user can take it up again. */
    async close(session) {
      await server('ForceStopCascadeTree', { conversationId: session.nativeId });
      await app(CONVERSATIONS, 'UpdateConversation', { conversationId: session.nativeId, annotations: { archived: true } });
    },

    async setEngine() {
      throw new NeedsUser(say('app sets model'));
    },

    async health() {
      if (!(await connect())) return { ok: true, degraded: 'the App is not running, so messages to it fail' };
      const problems = [...strange];
      try { await app(CONVERSATIONS, 'ListConversations', { pageSize: 1 }); } catch (error) { problems.push(error.message); }
      try { query('conversation_id = ?', ''); } catch (error) { problems.push(`its conversation database: ${error.message}`); }
      return { ok: !problems.length, version: hub?.version, ...(problems.length && { degraded: `App ${hub?.version}: ${problems.join('; ')}` }) };
    },
  };
}
