'use strict';
/**
 * Inspect or seed a KAgent user-data database from outside the application.
 *
 * The upgrade regression has to observe what a real application run left in a
 * dedicated user profile, and to place one legacy record in it before an
 * upgrade, without driving the user interface. Every mode here is explicit:
 * "inspect" only reads, "seed" writes exactly one session and one message,
 * "downgrade" rewrites the schema back to the shape a phase-two build wrote.
 *
 * Usage:
 *   node scripts/inspect-userdata.cjs inspect <userDataDir>
 *   node scripts/inspect-userdata.cjs seed <userDataDir>
 *   node scripts/inspect-userdata.cjs downgrade <userDataDir>
 */
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const Database = require('better-sqlite3');

const LEGACY_TITLE = '升级基线会话';
const LEGACY_CONTENT = '升级前的原始消息';

const mode = process.argv[2];
const userDataDir = process.argv[3];
if (!mode || !userDataDir || !['inspect', 'seed', 'downgrade'].includes(mode)) {
  process.stderr.write('Usage: node scripts/inspect-userdata.cjs <inspect|seed|downgrade> <userDataDir>\n');
  process.exit(2);
}

const dbPath = path.join(userDataDir, 'kagent.sqlite');
if (!fs.existsSync(dbPath)) {
  process.stderr.write(`No database at ${dbPath}\n`);
  process.exit(1);
}

const db = new Database(dbPath);
try {
  /** Write one session and one message: the record an upgrade has to preserve. */
  const seed = () => {
    const columns = db.pragma('table_info(sessions)').map(row => row.name);
    const now = new Date().toISOString();
    const sessionId = randomUUID();
    const values = {
      id: sessionId,
      title: LEGACY_TITLE,
      workspace_path: '',
      created_at: now,
      updated_at: now,
      model_profile_id: null
    };
    // Only write columns this schema version actually has; older builds do
    // not know the phase-three metadata columns.
    const used = columns.filter(column => column in values);
    db.prepare(`INSERT INTO sessions (${used.join(', ')}) VALUES (${used.map(() => '?').join(', ')})`)
      .run(...used.map(column => values[column]));

    const messageColumns = db.pragma('table_info(messages)').map(row => row.name);
    const messageValues = {
      id: randomUUID(),
      session_id: sessionId,
      role: 'user',
      content: LEGACY_CONTENT,
      created_at: now
    };
    const usedMessage = messageColumns.filter(column => column in messageValues);
    db.prepare(`INSERT INTO messages (${usedMessage.join(', ')}) VALUES (${usedMessage.map(() => '?').join(', ')})`)
      .run(...usedMessage.map(column => messageValues[column]));
    return { sessionId, title: LEGACY_TITLE, content: LEGACY_CONTENT };
  };

  /**
   * Reproduce the schema a phase-two build wrote. Schema v11 only added the
   * projects/workspaces tables and four session columns, and v12 only added
   * drafts and ui_preferences, so removing exactly those objects reproduces
   * v10 without rewriting any recorded fact.
   */
  const downgrade = () => {
    const existing = new Set(db.pragma('table_info(sessions)').map(row => row.name));
    const copied = ['id', 'title', 'workspace_path', 'created_at', 'updated_at', 'model_profile_id'].filter(column => existing.has(column));
    db.pragma('foreign_keys = OFF');
    try {
      db.exec(`
        CREATE TABLE sessions_phase_two (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_path TEXT NOT NULL,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, model_profile_id TEXT
        );
        INSERT INTO sessions_phase_two (${copied.join(', ')}) SELECT ${copied.join(', ')} FROM sessions ORDER BY rowid;
        DROP TABLE sessions;
        ALTER TABLE sessions_phase_two RENAME TO sessions;
        DROP TABLE IF EXISTS workspaces;
        DROP TABLE IF EXISTS projects;
        DROP TABLE IF EXISTS drafts;
        DROP TABLE IF EXISTS ui_preferences;
        PRAGMA user_version = 10;
      `);
    } finally {
      db.pragma('foreign_keys = ON');
    }
  };

  const seeded = mode === 'seed' ? seed() : null;
  if (mode === 'downgrade') downgrade();

  const schemaVersion = db.pragma('user_version', { simple: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(row => row.name);
  const count = (table) => {
    if (!tables.includes(table)) return null;
    return db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get().total;
  };

  const facts = {
    userDataDir,
    dbPath,
    schemaVersion,
    tables,
    counts: {
      sessions: count('sessions'),
      messages: count('messages'),
      runs: count('runs'),
      file_changes: count('file_changes'),
      verifications: count('verification_runs'),
      projects: count('projects'),
      workspaces: count('workspaces'),
      drafts: count('drafts')
    },
    // The seeded baseline record: its survival is the data-loss oracle.
    legacySessions: db.prepare('SELECT COUNT(*) AS total FROM sessions WHERE title = ?').get(LEGACY_TITLE).total,
    legacyMessages: db.prepare('SELECT COUNT(*) AS total FROM messages WHERE content = ?').get(LEGACY_CONTENT).total
  };
  if (seeded) facts.seeded = seeded;
  if (mode === 'downgrade') facts.downgradedTo = 10;
  facts.backups = fs.readdirSync(userDataDir).filter(name => name.startsWith('kagent.sqlite.pre-v')).sort();
  process.stdout.write(JSON.stringify(facts, null, 2) + '\n');
} finally {
  db.close();
}
