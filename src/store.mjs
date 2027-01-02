import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, agent TEXT NOT NULL, native_id TEXT NOT NULL, lineage TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'session', name TEXT, cwd TEXT, pid INTEGER,
  status TEXT NOT NULL DEFAULT 'live', activity TEXT NOT NULL DEFAULT 'unknown',
  created_at INTEGER NOT NULL, seen_at INTEGER NOT NULL, ended_at INTEGER, end_reason TEXT,
  meta TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS sessions_lineage ON sessions(lineage);
CREATE INDEX IF NOT EXISTS sessions_status ON sessions(status, agent);
CREATE TABLE IF NOT EXISTS edges (
  parent TEXT NOT NULL, child TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (parent, child, kind)
);
CREATE INDEX IF NOT EXISTS edges_child ON edges(child);
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
  sender TEXT NOT NULL, recipient TEXT NOT NULL, body TEXT NOT NULL,
  state TEXT NOT NULL, detail TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_recipient ON messages(recipient, state);
CREATE INDEX IF NOT EXISTS messages_sender ON messages(sender);
CREATE TABLE IF NOT EXISTS pairs (
  a TEXT NOT NULL, b TEXT NOT NULL, paused_at INTEGER, reset_seq INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (a, b)
);
CREATE TABLE IF NOT EXISTS launches (
  id TEXT PRIMARY KEY, parent TEXT NOT NULL, agent TEXT NOT NULL, name TEXT, cwd TEXT,
  state TEXT NOT NULL, detail TEXT, session TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS launches_session ON launches(session);
CREATE TABLE IF NOT EXISTS kv (
  agent TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (agent, key)
);
`;

/** Columns that came after the first release, for databases made before. */
const ADDED = {
  sessions: { active_at: 'INTEGER', alias: 'TEXT' },
  messages: { reply_to: 'TEXT', batch: 'TEXT', client_id: 'TEXT', native: 'INTEGER NOT NULL DEFAULT 0', needs_user: 'INTEGER NOT NULL DEFAULT 0', passed_on: 'INTEGER NOT NULL DEFAULT 0' },
};

const COLUMNS = {
  activeAt: 'active_at', alias: 'alias', name: 'name', cwd: 'cwd', pid: 'pid', status: 'status', activity: 'activity', lineage: 'lineage',
  seenAt: 'seen_at', endedAt: 'ended_at', endReason: 'end_reason', meta: 'meta',
};

const toSession = (r) => r && {
  id: r.id, agent: r.agent, nativeId: r.native_id, lineage: r.lineage, kind: r.kind,
  name: r.alias ?? r.name, nativeName: r.name, alias: r.alias, cwd: r.cwd, pid: r.pid, status: r.status, activity: r.activity,
  createdAt: r.created_at, seenAt: r.seen_at, activeAt: r.active_at, endedAt: r.ended_at, endReason: r.end_reason,
  meta: JSON.parse(r.meta),
};

const toMessage = (r) => r && {
  id: r.id, from: r.sender, to: r.recipient, body: r.body, state: r.state, detail: r.detail,
  replyTo: r.reply_to, clientId: r.client_id, batch: r.batch, native: Boolean(r.native), needsUser: Boolean(r.needs_user),
  passedOn: Boolean(r.passed_on), // last words of a turn, which the bridge sent on; the session itself sent nothing
  createdAt: r.created_at, updatedAt: r.updated_at,
};

const toLaunch = (r) => r && {
  id: r.id, parent: r.parent, agent: r.agent, name: r.name, cwd: r.cwd,
  state: r.state, detail: r.detail, session: r.session, createdAt: r.created_at, updatedAt: r.updated_at,
};

/** The two ends of a pair, in the one order they are stored in. */
const sorted = (a, b) => (a < b ? [a, b] : [b, a]);

const like = (text) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

export class Store {
  /** Each is called with ('session' | 'message', id), ('edge', edge) or ('pair', pair) after a change. */
  listeners = new Set();

  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
    this.db.exec(SCHEMA);
    for (const [table, columns] of Object.entries(ADDED)) {
      const there = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
      for (const [name, type] of Object.entries(columns)) if (!there.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
    this.statements = new Map();
  }

  close() { this.db.close(); }

  changed(kind, what) { for (const listener of this.listeners) listener(kind, what); }

  sql(text) {
    if (!this.statements.has(text)) this.statements.set(text, this.db.prepare(text));
    return this.statements.get(text);
  }

  session(id) { return toSession(this.sql('SELECT * FROM sessions WHERE id = ?').get(id)); }

  insertSession(s) {
    this.sql(`INSERT INTO sessions (id, agent, native_id, lineage, kind, name, alias, cwd, pid, activity, created_at, seen_at, meta)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      s.id, s.agent, s.nativeId, s.lineage, s.kind, s.name ?? null, s.alias ?? null, s.cwd ?? null, s.pid ?? null,
      s.activity, s.createdAt, s.createdAt, JSON.stringify(s.meta ?? {}));
    this.changed('session', s.id);
  }

  updateSession(id, fields) {
    const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
    if (!entries.length) return;
    const set = entries.map(([k]) => `${COLUMNS[k]} = ?`).join(', ');
    this.sql(`UPDATE sessions SET ${set} WHERE id = ?`)
      .run(...entries.map(([k, v]) => (k === 'meta' ? JSON.stringify(v) : v)), id);
    this.changed('session', id);
  }

  lineage(lineage) {
    return this.sql('SELECT * FROM sessions WHERE lineage = ? ORDER BY created_at DESC, rowid DESC').all(lineage).map(toSession);
  }

  live(kind = 'session') {
    return this.sql("SELECT * FROM sessions WHERE status = 'live' AND kind = ? ORDER BY created_at").all(kind).map(toSession);
  }

  /** Sessions a person or agent may mean by `ref`: a native id, an id prefix, or a name. */
  match(ref) {
    return this.sql(`SELECT * FROM sessions WHERE kind = 'session' AND (native_id = ?1 OR alias = ?1 OR name = ?1
      OR (length(?1) >= 6 AND (substr(native_id, 1, length(?1)) = ?1 OR substr(id, 1, length(?1)) = ?1)))
      ORDER BY created_at DESC`).all(ref).map(toSession);
  }

  /** `dispatchedBy` is the lineage of the sessions that did it. */
  search({ query, agent, status, cwd, dispatchedBy, kind = 'session', limit = 30 }) {
    const where = ['1 = 1'];
    const args = [];
    if (kind !== 'any') { where.push('kind = ?'); args.push(kind); }
    if (agent) { where.push('agent = ?'); args.push(agent); }
    if (status) { where.push('status = ?'); args.push(status); }
    if (cwd) {
      where.push("replace(lower(cwd), '\\', '/') LIKE ? ESCAPE '\\'");
      args.push(like(cwd.toLowerCase().replaceAll('\\', '/')));
    }
    if (dispatchedBy) {
      where.push(`EXISTS (SELECT 1 FROM edges e JOIN sessions p ON p.id = e.parent JOIN sessions c ON c.id = e.child
        WHERE e.kind = 'dispatched' AND c.lineage = sessions.lineage AND p.lineage = ?)`);
      args.push(dispatchedBy);
    }
    if (query) {
      const q = like(query);
      where.push(`(alias LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' OR cwd LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\' OR EXISTS (
        SELECT 1 FROM messages m WHERE (m.sender = sessions.id OR m.recipient = sessions.id) AND m.body LIKE ? ESCAPE '\\'))`);
      args.push(q, q, q, q, q);
    }
    // Sessions that only wrote about it come after those that are called so.
    const called = query ? "(alias LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\') DESC," : '';
    if (query) args.push(...Array(3).fill(like(query)));
    return this.sql(`SELECT * FROM sessions WHERE ${where.join(' AND ')}
      ORDER BY status = 'live' DESC, ${called} seen_at DESC LIMIT ?`).all(...args, limit).map(toSession);
  }

  link(parent, child, kind, at) {
    const { changes } = this.sql('INSERT OR IGNORE INTO edges (parent, child, kind, at) VALUES (?, ?, ?, ?)').run(parent, child, kind, at);
    if (changes) this.changed('edge', { parent, child, kind, at });
  }

  edges(id) {
    return this.sql('SELECT parent, child, kind, at FROM edges WHERE parent = ?1 OR child = ?1 ORDER BY at').all(id).map((r) => ({ ...r }));
  }

  parentOf(child, kind) {
    return this.sql('SELECT parent FROM edges WHERE child = ? AND kind = ?').get(child, kind)?.parent ?? null;
  }

  conversations(id) {
    return this.sql(`SELECT sender AS parent, recipient AS child, count(*) AS count, max(created_at) AS at
      FROM messages WHERE sender = ?1 OR recipient = ?1 GROUP BY sender, recipient ORDER BY at`)
      .all(id).map((r) => ({ ...r, kind: 'messaged' }));
  }

  message(id) { return toMessage(this.sql('SELECT * FROM messages WHERE id = ?').get(id)); }

  insertMessage(m) {
    this.sql(`INSERT INTO messages (id, sender, recipient, body, state, reply_to, batch, client_id, native, passed_on, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(m.id, m.from, m.to, m.body, m.state, m.replyTo ?? null, m.batch ?? null, m.clientId ?? null, m.native ? 1 : 0, m.passedOn ? 1 : 0, m.createdAt, m.createdAt);
    for (const id of [m.from, m.to]) this.updateSession(id, { activeAt: m.createdAt });
    this.changed('message', m.id);
  }

  setMessage(id, { state, detail = null, to, needsUser = false }, at) {
    this.sql('UPDATE messages SET state = ?, detail = ?, needs_user = ?, recipient = coalesce(?, recipient), updated_at = ? WHERE id = ?')
      .run(state, detail, needsUser ? 1 : 0, to ?? null, at, id);
    this.changed('message', id);
  }

  messagesIn(state) {
    return this.sql('SELECT * FROM messages WHERE state = ? ORDER BY seq').all(state).map(toMessage);
  }

  /** What a sender has already sent under an id of its own: one message, or one for each recipient of a broadcast. */
  sentAs(from, clientId) { return this.sql('SELECT * FROM messages WHERE sender = ? AND client_id = ? ORDER BY seq').all(from, clientId).map(toMessage); }

  /** The first message that came back from the window `id` went to, to the window it came from. */
  answerTo(id) {
    return toMessage(this.sql(`SELECT m.* FROM messages q JOIN sessions asker ON asker.id = q.sender JOIN sessions asked ON asked.id = q.recipient,
      messages m JOIN sessions s ON s.id = m.sender JOIN sessions r ON r.id = m.recipient LEFT JOIN messages a ON a.id = m.reply_to
      WHERE q.id = ? AND m.seq > q.seq AND (a.seq IS NULL OR a.seq >= q.seq) AND s.lineage = asked.lineage AND r.lineage = asker.lineage ORDER BY m.seq LIMIT 1`).get(id));
  }

  /** The messages of one window (a lineage), or of all, after the one with the id `after`; without it the latest. Oldest first. */
  messages({ lineage, after, limit }) {
    const rows = this.sql(`SELECT * FROM messages WHERE (?1 IS NULL OR sender IN (SELECT id FROM sessions WHERE lineage = ?1)
      OR recipient IN (SELECT id FROM sessions WHERE lineage = ?1)) AND seq > coalesce((SELECT seq FROM messages WHERE id = ?2), 0)
      ORDER BY seq ${after ? 'ASC' : 'DESC'} LIMIT ?3`).all(lineage ?? null, after ?? null, limit).map(toMessage);
    return after ? rows : rows.reverse();
  }

  /** The messages `from` one session `to` another without an answer, latest first. An answer to one covers those before it, not those after it. */
  unanswered(from, to) {
    return this.sql(`SELECT * FROM messages q WHERE q.sender = ?1 AND q.recipient = ?2 AND q.passed_on = 0 AND q.state <> 'failed' AND NOT EXISTS (
      SELECT 1 FROM messages m LEFT JOIN messages a ON a.id = m.reply_to
      WHERE m.sender = ?2 AND m.recipient = ?1 AND m.seq > q.seq AND (a.seq IS NULL OR a.seq >= q.seq)) ORDER BY q.seq DESC LIMIT 50`).all(from, to).map(toMessage);
  }

  /** The messages a session has read after `since`. */
  readBy(id, since) {
    return this.sql("SELECT * FROM messages WHERE recipient = ? AND state = 'confirmed' AND NOT native AND updated_at >= ? ORDER BY seq").all(id, since).map(toMessage);
  }

  /** The last message to a session, if there ever was one. */
  lastTo(id) { return toMessage(this.sql('SELECT * FROM messages WHERE recipient = ? ORDER BY seq DESC LIMIT 1').get(id)); }

  /** Whether `child` has written to `parent` since `parent` last wrote to `child`. */
  hasReplied(child, parent) {
    return !this.unanswered(parent, child).length && Boolean(this.sql('SELECT 1 FROM messages WHERE sender = ? AND recipient = ? LIMIT 1').get(child, parent));
  }

  // --- launches: what became of each dispatch -------------------------------------

  insertLaunch(l) {
    this.sql('INSERT INTO launches (id, parent, agent, name, cwd, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(l.id, l.parent, l.agent, l.name ?? null, l.cwd ?? null, l.state, l.createdAt, l.createdAt);
  }

  setLaunch(id, { state, detail = null, session = null }, at) {
    this.sql('UPDATE launches SET state = ?, detail = ?, session = ?, updated_at = ? WHERE id = ?').run(state, detail, session, at, id);
  }

  /** Launches that led to no session, or not yet, latest first. `dispatchedBy` is a lineage. */
  launches({ states, dispatchedBy, agent, limit = 30 }) {
    return this.sql(`SELECT l.* FROM launches l JOIN sessions p ON p.id = l.parent WHERE l.state IN (SELECT value FROM json_each(?1))
      AND (?2 IS NULL OR p.lineage = ?2) AND (?3 IS NULL OR l.agent = ?3) ORDER BY l.created_at DESC, l.rowid DESC LIMIT ?4`)
      .all(JSON.stringify(states), dispatchedBy ?? null, agent ?? null, limit).map(toLaunch);
  }

  launchOf(session) { return toLaunch(this.sql('SELECT * FROM launches WHERE session = ?').get(session)); }

  // --- pairs of windows (lineages) that write to each other ---------------------

  pair(one, other) {
    const [a, b] = sorted(one, other);
    const row = this.sql('SELECT * FROM pairs WHERE a = ? AND b = ?').get(a, b);
    return { a, b, pausedAt: row?.paused_at ?? null, resetSeq: row?.reset_seq ?? 0 };
  }

  paused() { return this.sql('SELECT * FROM pairs WHERE paused_at IS NOT NULL ORDER BY paused_at').all().map((r) => ({ a: r.a, b: r.b, pausedAt: r.paused_at })); }

  /** How many messages the two sent each other after `since`, not counting any from before the pair was last resumed. */
  exchanged({ a, b, resetSeq }, since) {
    return this.sql(`SELECT count(*) AS n FROM messages m JOIN sessions s ON s.id = m.sender JOIN sessions r ON r.id = m.recipient
      WHERE m.seq > ?1 AND m.created_at > ?2 AND m.state <> 'failed' AND NOT m.native AND NOT m.passed_on AND ((s.lineage = ?3 AND r.lineage = ?4) OR (s.lineage = ?4 AND r.lineage = ?3))`)
      .get(resetSeq, since, a, b).n;
  }

  /** How many messages sessions, not the user, wrote to a group. */
  saidBySessions(group, resetSeq, since) {
    return this.sql("SELECT count(*) AS n FROM messages WHERE recipient = ? AND seq > ? AND created_at > ? AND state <> 'failed' AND sender NOT LIKE 'human:%'")
      .get(group, resetSeq, since).n;
  }

  /** The latest messages to one session, oldest first. */
  saidTo(id, limit) {
    return this.sql("SELECT * FROM messages WHERE recipient = ? AND state <> 'failed' ORDER BY seq DESC LIMIT ?").all(id, limit).map(toMessage).reverse();
  }

  pause({ a, b }, at) {
    this.sql('INSERT INTO pairs (a, b, paused_at) VALUES (?, ?, ?) ON CONFLICT (a, b) DO UPDATE SET paused_at = excluded.paused_at').run(a, b, at);
    this.changed('pair', { a, b, pausedAt: at });
  }

  resume({ a, b }) {
    this.sql('UPDATE pairs SET paused_at = NULL, reset_seq = (SELECT coalesce(max(seq), 0) FROM messages) WHERE a = ? AND b = ?').run(a, b);
    this.changed('pair', { a, b, pausedAt: null });
  }

  // --- what the dashboard opens with --------------------------------------------

  /** The latest messages, and older ones since `since` that still wait for the user. A copy from a group comes with what it is a copy of. */
  recentMessages(limit, since) {
    return this.sql(`WITH recent AS (SELECT * FROM messages WHERE seq > (SELECT coalesce(max(seq), 0) FROM messages) - ?1
        OR (created_at > ?2 AND (state = 'held' OR (state = 'failed' AND needs_user))))
      SELECT * FROM recent UNION SELECT * FROM messages WHERE id IN (SELECT batch FROM recent) ORDER BY seq`).all(limit, since).map(toMessage);
  }

  /** Live sessions and subagents, and sessions that did something after `since`, latest first. */
  recentSessions(limit, since) {
    return this.sql(`SELECT * FROM sessions WHERE status = 'live' OR (kind = 'session' AND coalesce(active_at, created_at) > ?)
      ORDER BY status = 'live' DESC, coalesce(active_at, created_at) DESC LIMIT ?`).all(since, limit).map(toSession);
  }

  kv(agent) {
    return {
      get: (key) => {
        const row = this.sql('SELECT value FROM kv WHERE agent = ? AND key = ?').get(agent, key);
        return row ? JSON.parse(row.value) : undefined;
      },
      set: (key, value) => this.sql('INSERT INTO kv (agent, key, value) VALUES (?, ?, ?) ON CONFLICT (agent, key) DO UPDATE SET value = excluded.value')
        .run(agent, key, JSON.stringify(value)),
      delete: (key) => this.sql('DELETE FROM kv WHERE agent = ? AND key = ?').run(agent, key),
      entries: (prefix = '') => this.sql('SELECT key, value FROM kv WHERE agent = ? AND substr(key, 1, length(?2)) = ?2')
        .all(agent, prefix).map((r) => [r.key, JSON.parse(r.value)]),
    };
  }
}
