import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import Database from 'better-sqlite3';
import { sessionTitle } from './session-title';
import { RunStore } from './run-store';
import { VerificationStore } from './verification-store';
import { FileChangeStore } from './file-change-store';
import { RunToolStore } from './run-tool-store';
import { ProjectStore } from './project-store';
import { ManagedWorktreeStore } from './managed-worktree-store';
import { ResourceStore } from './resource-store';
import { OutputStore } from './output-store';
import { ExternalCallStore } from './external-call-store';
import { REASONING_EFFORTS, type ApprovalMode, type ReasoningEffort } from '../../shared/api';
import type { RunEvent, ToolPermission } from '../../shared/agent-protocol';
import { isToolId, type ToolId } from '../../shared/tool-id';

export type MessageRole = 'user' | 'assistant' | 'tool' | 'system';
export interface Session {
  id: string;
  title: string;
  workspacePath: string;
  modelProfileId: string | null;
  approvalMode: ApprovalMode;
  /** null = follow the model profile's default; "auto" = explicitly send nothing. */
  reasoningEffort: ReasoningEffort | null;
  createdAt: string;
  updatedAt: string;
}
export interface Message {
  id: string;
  sessionId: string;
  role: MessageRole;
  content: string;
  reasoning?: string;
  elapsedMs?: number;
  attachments?: StoredAttachment[];
  createdAt: string;
}
/** modelProfileId is captured at creation so later default changes cannot retarget a session. */
export interface CreateSessionInput { title: string; workspacePath: string; modelProfileId?: string | null }
export interface StoredAttachment { id: string; name: string; mime: string }
export interface AddMessageInput { sessionId: string; role: MessageRole; content: string; reasoning?: string; attachments?: StoredAttachment[]; elapsedMs?: number }

export type AuditToolName = ToolId;
// unknown means no reliable final result is available; side effects may have occurred.
export type AuditToolStatus = 'started' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
export type AuditApprovalStatus = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'conflict' | 'failed' | 'unknown';
export interface ToolCallRecord { id: string; sessionId: string; name: AuditToolName; status: AuditToolStatus; createdAt: string }
export type ApprovalDecisionSource = 'user' | 'policy';
export type ApprovalPolicyCode = 'low_risk' | 'full_access';
export interface ApprovalRecord { id: string; sessionId: string; toolCallId: string; operation: 'create' | 'modify'; status: AuditApprovalStatus;
  decidedBy: ApprovalDecisionSource; policyCode: ApprovalPolicyCode | null; createdAt: string }

const SCHEMA_VERSION = 23;
const approvalModes = new Set<ApprovalMode>(['ask', 'smart', 'full']);
const reasoningEfforts = new Set<ReasoningEffort>(REASONING_EFFORTS);
const decisionSources = new Set<ApprovalDecisionSource>(['user', 'policy']);
const policyCodes = new Set<ApprovalPolicyCode>(['low_risk', 'full_access']);
const MAX_DRAFT_BYTES = 64 * 1024;
const MAX_PREFERENCE_BYTES = 4096;
const PREFERENCE_KEY = /^[a-z0-9._-]{1,64}$/;
export interface SessionCursor { updatedAt: string; id: string }
export type SessionScope = 'active' | 'archived' | 'all';
/** A draft was changed elsewhere: the caller must reload and merge manually. */
export class DraftConflictError extends Error {
  constructor(readonly currentRevision: number) { super('draft revision conflict'); this.name = 'DraftConflictError'; }
}
// A placeholder title means the session never produced a real name yet; addMessage and
// bindWorkspace rename it, and migration v5 repairs bound sessions that kept one.
const PLACEHOLDER_TITLES = new Set(['新会话', '纯聊天会话']);
const toolStatuses = new Set(['started', 'succeeded', 'failed', 'cancelled']);
const approvalStatuses = new Set(['pending', 'approved', 'rejected', 'cancelled', 'conflict', 'failed']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const roles = new Set<string>(['user', 'assistant', 'tool', 'system']);

function validateInput(input: unknown, keys: string[], allowEmpty: string[] = [], optional: string[] = []): asserts input is Record<string, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Invalid input');
  const record = input as Record<string, unknown>;
  if (Object.keys(record).some((key) => !keys.includes(key))) throw new TypeError('Unexpected input field');
  for (const key of keys) {
    // An optional field may be absent or null; if present it is validated as usual.
    if (optional.includes(key) && (record[key] === undefined || record[key] === null)) continue;
    if (typeof record[key] !== 'string' || (!allowEmpty.includes(key) && !(record[key] as string).trim())) {
      throw new TypeError(`Invalid ${key}`);
    }
  }
}

/** Stores conversation data only, never credentials. Callers must keep secrets out of free-text fields. */
export class SqliteStore {
  private readonly db: Database.Database;
  readonly runs: RunStore;
  readonly verifications: VerificationStore;
  readonly fileChanges: FileChangeStore;
  readonly runTools: RunToolStore;
  readonly projects: ProjectStore;
  readonly managedWorktrees: ManagedWorktreeStore;
  readonly resources: ResourceStore;
  readonly outputs: OutputStore;
  readonly externalCalls: ExternalCallStore;

  constructor(path: string) {
    this.db = new Database(path);
    try {
      this.db.pragma('foreign_keys = ON');
      this.backupBeforeMigration(path);
      this.migrate();
      this.runs = new RunStore(this.db);
      this.verifications = new VerificationStore(this.db);
      this.fileChanges = new FileChangeStore(this.db);
      this.runTools = new RunToolStore(this.db);
      this.projects = new ProjectStore(this.db);
      this.managedWorktrees = new ManagedWorktreeStore(this.db);
      this.resources = new ResourceStore(this.db);
      this.outputs = new OutputStore(this.db);
      this.externalCalls = new ExternalCallStore(this.db);
      this.fileChanges.clearExpired();
      this.outputs.clearExpired();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** Keep a checked copy of an existing on-disk database before schema upgrades. */
  private backupBeforeMigration(path: string): void {
    if (path === ':memory:' || !existsSync(path)) return;
    const version = this.db.pragma('user_version', { simple: true }) as number;
    if (version >= SCHEMA_VERSION) return;
    const hasTables = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get();
    if (!hasTables) return;
    const backup = path + '.pre-v' + SCHEMA_VERSION + '-' + randomUUID() + '.bak';
    this.db.prepare('VACUUM INTO ?').run(backup);
    const check = new Database(backup, { readonly: true });
    try {
      if (check.pragma('quick_check', { simple: true }) !== 'ok') throw new Error('Migration backup failed integrity check');
    } finally { check.close(); }
  }

  private migrate(): void {
    this.db.transaction(() => {
      const version = this.db.pragma('user_version', { simple: true }) as number;
      if (version > SCHEMA_VERSION) throw new Error(`Unsupported database version: ${version}`);
      if (version < 1) {
        this.db.exec(`
          CREATE TABLE sessions (
            id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_path TEXT NOT NULL,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL
          );
          CREATE TABLE messages (
            id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool', 'system')),
            content TEXT NOT NULL, created_at TEXT NOT NULL
          );
          CREATE INDEX messages_session_id ON messages(session_id);
          PRAGMA user_version = 1;
        `);
      }
      if (version < 2) {
        this.db.exec(`
          CREATE TABLE tool_calls (
            id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            name TEXT NOT NULL CHECK (name IN ('list_files', 'read_file', 'search_files', 'propose_file_change', 'unknown')),
            status TEXT NOT NULL CHECK (status IN ('started', 'succeeded', 'failed', 'cancelled')), created_at TEXT NOT NULL
          );
          CREATE INDEX tool_calls_session_id ON tool_calls(session_id);
          CREATE TABLE approvals (
            id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            tool_call_id TEXT NOT NULL REFERENCES tool_calls(id) ON DELETE CASCADE,
            operation TEXT NOT NULL CHECK (operation IN ('create', 'modify')),
            status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled', 'conflict', 'failed')),
            created_at TEXT NOT NULL
          );
          CREATE INDEX approvals_session_id ON approvals(session_id);
          PRAGMA user_version = 2;
        `);
      }
      if (version < 3) {
        // Rebuild the child before dropping its old parent so foreign keys stay enabled.
        this.db.exec(`
          CREATE TABLE tool_calls_v3 (
            id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            name TEXT NOT NULL CHECK (name IN ('list_files', 'read_file', 'search_files', 'propose_file_change', 'unknown')),
            status TEXT NOT NULL CHECK (status IN ('started', 'succeeded', 'failed', 'cancelled', 'unknown')), created_at TEXT NOT NULL
          );
          INSERT INTO tool_calls_v3 SELECT * FROM tool_calls ORDER BY rowid;
          CREATE TABLE approvals_v3 (
            id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            tool_call_id TEXT NOT NULL REFERENCES tool_calls_v3(id) ON DELETE CASCADE,
            operation TEXT NOT NULL CHECK (operation IN ('create', 'modify')),
            status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled', 'conflict', 'failed', 'unknown')),
            created_at TEXT NOT NULL
          );
          INSERT INTO approvals_v3 (id, session_id, tool_call_id, operation, status, created_at)
            SELECT id, session_id, tool_call_id, operation, status, created_at FROM approvals ORDER BY rowid;
          DROP TABLE approvals;
          DROP TABLE tool_calls;
          ALTER TABLE tool_calls_v3 RENAME TO tool_calls;
          ALTER TABLE approvals_v3 RENAME TO approvals;
          CREATE INDEX tool_calls_session_id ON tool_calls(session_id);
          CREATE INDEX approvals_session_id ON approvals(session_id);
          PRAGMA user_version = 3;
        `);
      }
      if (version < 4) {
        // Idempotent: a database whose user_version was rolled back still has this
        // column, and replaying migrations must not fail with a duplicate column.
        const columns = this.db.pragma('table_info(sessions)') as { name: string }[];
        if (!columns.some(column => column.name === 'model_profile_id')) {
          this.db.exec('ALTER TABLE sessions ADD COLUMN model_profile_id TEXT;');
        }
        this.db.exec('PRAGMA user_version = 4;');
      }
      if (version < 5) {
        // Idempotent data normalization: older builds let a bound session keep the
        // chat-only placeholder title forever. Replay-safe via the placeholder guard.
        this.normalizePlaceholderTitles();
        this.db.exec('PRAGMA user_version = 5;');
      }
      if (version < 6) RunStore.migrate(this.db);
      if (version < 7) VerificationStore.migrate(this.db);
      if (version < 8) {
        // Preserve legacy audit rows and approval foreign keys while widening the
        // tool-name constraint for phase-two tools. Do not rewrite old unknown rows.
        this.db.exec(`
          CREATE TABLE tool_calls_v8 (
            id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            name TEXT NOT NULL CHECK (name IN ('list_files', 'read_file', 'search_files', 'propose_file_change', 'propose_file_patch', 'run_verification', 'unknown')),
            status TEXT NOT NULL CHECK (status IN ('started', 'succeeded', 'failed', 'cancelled', 'unknown')), created_at TEXT NOT NULL
          );
          INSERT INTO tool_calls_v8 SELECT * FROM tool_calls ORDER BY rowid;
          CREATE TABLE approvals_v8 (
            id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            tool_call_id TEXT NOT NULL REFERENCES tool_calls_v8(id) ON DELETE CASCADE,
            operation TEXT NOT NULL CHECK (operation IN ('create', 'modify')),
            status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled', 'conflict', 'failed', 'unknown')),
            created_at TEXT NOT NULL
          );
          -- Explicit columns: a later schema adds source columns, and a replayed
          -- migration from a rolled-back user_version must not copy them here.
          INSERT INTO approvals_v8 (id, session_id, tool_call_id, operation, status, created_at)
            SELECT id, session_id, tool_call_id, operation, status, created_at FROM approvals ORDER BY rowid;
          DROP TABLE approvals;
          DROP TABLE tool_calls;
          ALTER TABLE tool_calls_v8 RENAME TO tool_calls;
          ALTER TABLE approvals_v8 RENAME TO approvals;
          CREATE INDEX tool_calls_session_id ON tool_calls(session_id);
          CREATE INDEX approvals_session_id ON approvals(session_id);
          PRAGMA user_version = 8;
        `);
      }
      if (version < 9) FileChangeStore.migrate(this.db);
      if (version < 10) RunToolStore.migrate(this.db);
      if (version < 11) ProjectStore.migrate(this.db, new Date().toISOString());
      if (version < 12) {
        // Persisted composer drafts (revision-guarded) and UI preferences. Neither
        // table ever stores credentials; sizes are bounded at write time.
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS drafts (
            session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
            text TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision >= 1), updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS ui_preferences (
            key TEXT PRIMARY KEY, value_json TEXT NOT NULL
          );
          PRAGMA user_version = 12;
        `);
      }
      if (version < 13) ManagedWorktreeStore.migrate(this.db);
      if (version < 14) {
        const sessionColumns = this.db.pragma('table_info(sessions)') as { name: string }[];
        if (!sessionColumns.some(column => column.name === 'approval_mode')) {
          this.db.exec("ALTER TABLE sessions ADD COLUMN approval_mode TEXT NOT NULL DEFAULT 'ask' CHECK (approval_mode IN ('ask', 'smart', 'full'));");
        }
        const approvalColumns = this.db.pragma('table_info(approvals)') as { name: string }[];
        if (!approvalColumns.some(column => column.name === 'decided_by')) {
          this.db.exec("ALTER TABLE approvals ADD COLUMN decided_by TEXT NOT NULL DEFAULT 'user' CHECK (decided_by IN ('user', 'policy'));");
        }
        if (!approvalColumns.some(column => column.name === 'policy_code')) {
          this.db.exec("ALTER TABLE approvals ADD COLUMN policy_code TEXT CHECK (policy_code IS NULL OR policy_code IN ('low_risk', 'full_access'));");
        }
        VerificationStore.migrateApprovalAudit(this.db);
        this.db.exec('PRAGMA user_version = 14;');
      }
      if (version < 15) {
        // Session-scoped reasoning effort. NULL means "follow the model profile";
        // an explicit 'auto' means "never send the parameter". Idempotent so a
        // replayed migration cannot fail on a duplicate column.
        const columns = this.db.pragma('table_info(sessions)') as { name: string }[];
        if (!columns.some(column => column.name === 'reasoning_effort')) {
          this.db.exec(`ALTER TABLE sessions ADD COLUMN reasoning_effort TEXT
            CHECK (reasoning_effort IS NULL OR reasoning_effort IN ('auto', 'minimal', 'low', 'medium', 'high', 'xhigh'));`);
        }
        this.db.exec('PRAGMA user_version = 15;');
      }
      if (version < 16) {
        const columns = this.db.pragma('table_info(messages)') as { name: string }[];
        if (!columns.some(column => column.name === 'reasoning')) this.db.exec('ALTER TABLE messages ADD COLUMN reasoning TEXT;');
        this.db.exec('PRAGMA user_version = 16;');
      }
      if (version < 17) {
        this.db.exec('CREATE TABLE IF NOT EXISTS message_attachments (id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE, name TEXT NOT NULL, mime TEXT NOT NULL); CREATE INDEX IF NOT EXISTS message_attachments_message ON message_attachments(message_id); PRAGMA user_version = 17;');
      }
      if (version < 18) {
        const columns = this.db.pragma('table_info(messages)') as { name: string }[];
        if (!columns.some(column => column.name === 'elapsed_ms')) this.db.exec('ALTER TABLE messages ADD COLUMN elapsed_ms INTEGER CHECK (elapsed_ms IS NULL OR elapsed_ms >= 0);');
        this.db.exec('PRAGMA user_version = 18;');
      }
      if (version < 19) {
        // Rebuild the child before its parent with FK enforcement still enabled.
        // Preserve row ordering, identities, unknown states and policy decisions on replay.
        this.db.exec(`
          CREATE TABLE tool_calls_v19 (
            id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64 AND name GLOB '[a-z]*'
              AND name NOT GLOB '*[^a-z0-9_]*' AND instr(name, char(0)) = 0),
            status TEXT NOT NULL CHECK (status IN ('started', 'succeeded', 'failed', 'cancelled', 'unknown')), created_at TEXT NOT NULL
          );
          INSERT INTO tool_calls_v19 SELECT * FROM tool_calls ORDER BY rowid;
          CREATE TABLE approvals_v19 (
            id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            tool_call_id TEXT NOT NULL REFERENCES tool_calls_v19(id) ON DELETE CASCADE,
            operation TEXT NOT NULL CHECK (operation IN ('create', 'modify')),
            status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled', 'conflict', 'failed', 'unknown')),
            created_at TEXT NOT NULL,
            decided_by TEXT NOT NULL DEFAULT 'user' CHECK (decided_by IN ('user', 'policy')),
            policy_code TEXT CHECK (policy_code IS NULL OR policy_code IN ('low_risk', 'full_access'))
          );
          INSERT INTO approvals_v19 (id, session_id, tool_call_id, operation, status, created_at, decided_by, policy_code)
            SELECT id, session_id, tool_call_id, operation, status, created_at, decided_by, policy_code FROM approvals ORDER BY rowid;
          DROP TABLE approvals;
          DROP TABLE tool_calls;
          ALTER TABLE tool_calls_v19 RENAME TO tool_calls;
          ALTER TABLE approvals_v19 RENAME TO approvals;
          CREATE INDEX tool_calls_session_id ON tool_calls(session_id);
          CREATE INDEX approvals_session_id ON approvals(session_id);
          PRAGMA user_version = 19;
        `);
      }
      if (version < 20) FileChangeStore.migrateChangeMetadata(this.db);
      if (version < 21) ResourceStore.migrate(this.db);
      if (version < 22) OutputStore.migrate(this.db);
      if (version < 23) {
        RunToolStore.migrateExternalCallPermission(this.db);
        ExternalCallStore.migrate(this.db);
      }
    })();
  }

  /** Call only once at exclusive application startup, before accepting any new work.
   * Incomplete records have unknown outcomes; their external side effects may have occurred.
   * A SQLite connection alone does not establish exclusive ownership of the application. */
  recoverInterruptedAudit(): void {
    this.db.transaction(() => {
      this.db.prepare("UPDATE tool_calls SET status = 'unknown' WHERE status = 'started'").run();
      this.db.prepare("UPDATE approvals SET status = 'unknown' WHERE status = 'pending'").run();
      this.runs.recoverInterrupted();
      this.verifications.recoverInterrupted();
      this.fileChanges.recoverInterrupted();
      this.runTools.recoverInterrupted();
      this.resources.recoverInterrupted();
      this.outputs.recoverInterrupted();
      this.externalCalls.recoverInterrupted();
    })();
  }

  /** A bound session with a placeholder title takes its first user message as the name,
   * or "新会话" when it has no messages yet. Non-placeholder titles are never touched. */
  private normalizeBoundTitle(id: string): void {
    const session = this.db.prepare('SELECT title FROM sessions WHERE id = ?').get(id) as { title: string } | undefined;
    if (!session || !PLACEHOLDER_TITLES.has(session.title)) return;
    const first = this.db.prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'user' ORDER BY created_at, rowid LIMIT 1").get(id) as { content: string } | undefined;
    const title = (first ? sessionTitle(first.content) : undefined) ?? '新会话';
    if (title !== session.title) this.db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(title, id);
  }

  private normalizePlaceholderTitles(): void {
    const rows = this.db.prepare("SELECT id FROM sessions WHERE workspace_path != '' AND title IN ('新会话', '纯聊天会话')").all() as { id: string }[];
    for (const row of rows) this.normalizeBoundTitle(row.id);
  }

  createSession(input: CreateSessionInput): Session {
    // An empty workspacePath marks a chat-only session: no root, no file tools.
    validateInput(input, ['title', 'workspacePath', 'modelProfileId'], ['workspacePath'], ['modelProfileId']);
    const modelProfileId = input.modelProfileId ?? null;
    if (modelProfileId !== null && !uuid.test(modelProfileId)) throw new TypeError('Invalid modelProfileId');
    const now = new Date().toISOString();
    const session: Session = { id: randomUUID(), title: input.title, workspacePath: input.workspacePath, modelProfileId,
      approvalMode: 'ask', reasoningEffort: null, createdAt: now, updatedAt: now };
    this.db.prepare('INSERT INTO sessions (id, title, workspace_path, model_profile_id, approval_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(session.id, session.title, session.workspacePath, session.modelProfileId, session.approvalMode, session.createdAt, session.updatedAt);
    // Created-directly bound sessions join their canonical project the same way
    // bindWorkspace does; unresolvable paths stay ungrouped.
    if (session.workspacePath) this.projects.attachWorkspace(session.id, session.workspacePath, now);
    return session;
  }

  getSession(id: string): Session | undefined {
    return this.db.prepare(`SELECT id, title, workspace_path AS workspacePath, model_profile_id AS modelProfileId,
      approval_mode AS approvalMode, reasoning_effort AS reasoningEffort, created_at AS createdAt, updated_at AS updatedAt FROM sessions WHERE id = ?`).get(id) as Session | undefined;
  }

  listSessions(): Session[] {
    return this.db.prepare(`SELECT id, title, workspace_path AS workspacePath, model_profile_id AS modelProfileId,
      approval_mode AS approvalMode, reasoning_effort AS reasoningEffort,
      project_id AS projectId, pinned_at AS pinnedAt, archived_at AS archivedAt,
      created_at AS createdAt, updated_at AS updatedAt FROM sessions ORDER BY updated_at DESC, rowid DESC`).all() as Session[];
  }

  /** Explicit rename; placeholder normalization never overwrites a chosen title. */
  renameSession(id: string, title: string): void {
    if (!uuid.test(id)) throw new TypeError('Invalid sessionId');
    const name = title.trim();
    if (!name || name.length > 200) throw new TypeError('Invalid title');
    if (this.db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(name, id).changes !== 1) throw new Error('Session not found');
  }

  /** Keyset page over sessions. The cursor is (updatedAt,id), never an offset,
   * so inserts between pages cannot skip or duplicate unchanged rows. */
  listSessionsPage(input: { cursor?: SessionCursor | null; limit: number; scope?: SessionScope }):
    { items: Session[]; nextCursor: SessionCursor | null } {
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100) throw new TypeError('Invalid limit');
    const scope = input.scope ?? 'active';
    if (!['active', 'archived', 'all'].includes(scope)) throw new TypeError('Invalid scope');
    const archivedClause = scope === 'active' ? 'archived_at IS NULL' : scope === 'archived' ? 'archived_at IS NOT NULL' : '1=1';
    let where = archivedClause;
    const params: string[] = [];
    if (input.cursor) {
      if (typeof input.cursor.updatedAt !== 'string' || !uuid.test(input.cursor.id)) throw new TypeError('Invalid cursor');
      where += ' AND (updated_at < ? OR (updated_at = ? AND id < ?))';
      params.push(input.cursor.updatedAt, input.cursor.updatedAt, input.cursor.id);
    }
    const rows = this.db.prepare(`SELECT id, title, workspace_path AS workspacePath, model_profile_id AS modelProfileId,
      approval_mode AS approvalMode, reasoning_effort AS reasoningEffort,
      project_id AS projectId, pinned_at AS pinnedAt, archived_at AS archivedAt,
      created_at AS createdAt, updated_at AS updatedAt FROM sessions WHERE ${where}
      ORDER BY updated_at DESC, id DESC LIMIT ?`).all(...params, input.limit + 1) as Session[];
    const more = rows.length > input.limit;
    const items = more ? rows.slice(0, input.limit) : rows;
    const last = items.at(-1);
    return { items, nextCursor: more && last ? { updatedAt: last.updatedAt, id: last.id } : null };
  }

  /** Bounded LIKE search over titles and user/assistant message text. */
  searchSessions(input: { query: string; limit?: number; scope?: SessionScope }): Session[] {
    const query = input.query.trim();
    if (!query || query.length > 200) throw new TypeError('Invalid query');
    const limit = input.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new TypeError('Invalid limit');
    const scope = input.scope ?? 'active';
    if (!['active', 'archived', 'all'].includes(scope)) throw new TypeError('Invalid scope');
    const archivedClause = scope === 'active' ? 'archived_at IS NULL' : scope === 'archived' ? 'archived_at IS NOT NULL' : '1=1';
    const like = '%' + query.replace(/[\\%_]/g, ch => '\\' + ch) + '%';
    return this.db.prepare(`SELECT s.id, s.title, s.workspace_path AS workspacePath, s.model_profile_id AS modelProfileId,
      s.approval_mode AS approvalMode, s.reasoning_effort AS reasoningEffort,
      s.project_id AS projectId, s.pinned_at AS pinnedAt, s.archived_at AS archivedAt,
      s.created_at AS createdAt, s.updated_at AS updatedAt FROM sessions s
      WHERE ${archivedClause.replace(/archived_at/g, 's.archived_at')}
      AND (s.title LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM messages m
        WHERE m.session_id = s.id AND m.role IN ('user','assistant') AND m.content LIKE ? ESCAPE '\\'))
      ORDER BY s.updated_at DESC, s.id DESC LIMIT ?`).all(like, like, limit) as Session[];
  }

  /** Persist the composer draft. A stale expectedRevision is rejected, never merged. */
  saveDraft(sessionId: string, text: string, expectedRevision: number | null): { revision: number } {
    if (!uuid.test(sessionId)) throw new TypeError('Invalid sessionId');
    if (Buffer.byteLength(text, 'utf8') > MAX_DRAFT_BYTES) throw new TypeError('Draft exceeds the size limit');
    const now = new Date().toISOString();
    return this.db.transaction(() => {
      const current = this.db.prepare('SELECT revision FROM drafts WHERE session_id = ?').get(sessionId) as { revision: number } | undefined;
      if (current) {
        if (expectedRevision === null || expectedRevision !== current.revision) throw new DraftConflictError(current.revision);
        const revision = current.revision + 1;
        this.db.prepare('UPDATE drafts SET text = ?, revision = ?, updated_at = ? WHERE session_id = ?')
          .run(text, revision, now, sessionId);
        return { revision };
      }
      if (expectedRevision !== null) throw new DraftConflictError(0);
      this.db.prepare('INSERT INTO drafts (session_id, text, revision, updated_at) VALUES (?, ?, 1, ?)')
        .run(sessionId, text, now);
      return { revision: 1 };
    })();
  }

  loadDraft(sessionId: string): { text: string; revision: number } | undefined {
    if (!uuid.test(sessionId)) throw new TypeError('Invalid sessionId');
    return this.db.prepare('SELECT text, revision FROM drafts WHERE session_id = ?').get(sessionId) as
      { text: string; revision: number } | undefined;
  }

  /** Key-value UI state (selected task, panel widths, per-task scroll). Values are bounded JSON. */
  setPreference(key: string, value: unknown): void {
    if (!PREFERENCE_KEY.test(key)) throw new TypeError('Invalid preference key');
    const valueJson = JSON.stringify(value);
    if (valueJson === undefined || Buffer.byteLength(valueJson, 'utf8') > MAX_PREFERENCE_BYTES) throw new TypeError('Preference exceeds the size limit');
    this.db.prepare(`INSERT INTO ui_preferences (key, value_json) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`).run(key, valueJson);
  }

  getPreference(key: string): unknown {
    if (!PREFERENCE_KEY.test(key)) throw new TypeError('Invalid preference key');
    const row = this.db.prepare('SELECT value_json FROM ui_preferences WHERE key = ?').get(key) as { value_json: string } | undefined;
    if (!row) return undefined;
    try { return JSON.parse(row.value_json); } catch { return undefined; }
  }

  /** Bind the model used by one session. Null means follow the current default. */
  setSessionModelProfile(id: string, profileId: string | null): boolean {
    if (profileId !== null && (typeof profileId !== 'string' || !uuid.test(profileId))) throw new TypeError('Invalid profileId');
    return this.db.prepare('UPDATE sessions SET model_profile_id = ? WHERE id = ?').run(profileId, id).changes > 0;
  }

  /** Session-scoped approval policy; the renderer supplies an enum, never a path or command. */
  setSessionApprovalMode(id: string, mode: ApprovalMode): boolean {
    if (!uuid.test(id) || !approvalModes.has(mode)) throw new TypeError('Invalid approval mode');
    return this.db.prepare('UPDATE sessions SET approval_mode = ? WHERE id = ?').run(mode, id).changes > 0;
  }

  /** Null clears the override so the profile default applies again. */
  setSessionEffort(id: string, effort: ReasoningEffort | null): boolean {
    if (!uuid.test(id)) throw new TypeError('Invalid sessionId');
    if (effort !== null && !reasoningEfforts.has(effort)) throw new TypeError('Invalid reasoning effort');
    return this.db.prepare('UPDATE sessions SET reasoning_effort = ? WHERE id = ?').run(effort, id).changes > 0;
  }

  /** Removing a profile detaches its sessions instead of silently retargeting them. */
  clearModelProfile(profileId: string): void {
    if (!uuid.test(profileId)) throw new TypeError('Invalid profileId');
    this.db.prepare('UPDATE sessions SET model_profile_id = NULL WHERE model_profile_id = ?').run(profileId);
  }

  /** One-way bind: an unbound session with no audit history may acquire a root exactly once.
   * Atomic so a concurrent task or tool call cannot win between the check and the write. */
  bindWorkspace(id: string, root: string): boolean {
    if (!uuid.test(id) || typeof root !== 'string' || !root.trim()) throw new TypeError('Invalid workspace bind');
    return this.db.transaction(() => {
      const bound = this.db.prepare(`UPDATE sessions SET workspace_path = ?, updated_at = ?
        WHERE id = ? AND workspace_path = ''
          AND NOT EXISTS (SELECT 1 FROM tool_calls WHERE session_id = ?)
          AND NOT EXISTS (SELECT 1 FROM approvals WHERE session_id = ?)`)
        .run(root, new Date().toISOString(), id, id, id).changes > 0;
      // A bound session is no longer chat-only: its placeholder title must go,
      // even when the first user message predates the bind.
      if (bound) {
        this.normalizeBoundTitle(id);
        // Group into the canonical project at bind time; a failed canonicalization
        // leaves the session ungrouped and the binding itself still succeeds.
        this.projects.attachWorkspace(id, root, new Date().toISOString());
      }
      return bound;
    })();
  }

  deleteSession(id: string): boolean {
    return this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id).changes > 0;
  }

  addMessage(input: AddMessageInput): Message {
    const { attachments, elapsedMs, ...fields } = input;
    validateInput(fields, ['sessionId', 'role', 'content', 'reasoning'], ['content', 'reasoning'], ['reasoning']);
    if (attachments && (input.role !== 'user' || attachments.length > 4 || attachments.some(item => !uuid.test(item.id) || !item.name || item.name.length > 255 || !['image/png', 'image/jpeg', 'image/webp', 'text/plain'].includes(item.mime)))) throw new TypeError('Invalid attachments');
    if (!roles.has(input.role)) throw new TypeError('Invalid role');
    if (input.reasoning && input.role !== 'assistant') throw new TypeError('Reasoning belongs to assistant messages');
    if (elapsedMs !== undefined && (input.role !== 'assistant' || !Number.isSafeInteger(elapsedMs) || elapsedMs < 0)) throw new TypeError('Invalid elapsed time');
    const message: Message = { id: randomUUID(), sessionId: input.sessionId, role: input.role, content: input.content,
      ...(input.reasoning && { reasoning: input.reasoning }), ...(elapsedMs !== undefined && { elapsedMs }), createdAt: new Date().toISOString() };
    this.db.transaction(() => {
      if (input.role === 'user' && !this.db.prepare("SELECT 1 FROM messages WHERE session_id = ? AND role = 'user' LIMIT 1").get(input.sessionId)) {
        const title = sessionTitle(input.content);
        if (title) this.db.prepare("UPDATE sessions SET title = ? WHERE id = ? AND title IN ('新会话', '纯聊天会话')").run(title, input.sessionId);
      }
      this.db.prepare('INSERT INTO messages (id, session_id, role, content, created_at, reasoning, elapsed_ms) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(message.id, message.sessionId, message.role, message.content, message.createdAt, message.reasoning ?? null, elapsedMs ?? null);
      for (const item of attachments ?? []) this.db.prepare('INSERT INTO message_attachments (id, message_id, name, mime) VALUES (?, ?, ?, ?)').run(item.id, message.id, item.name, item.mime);
      this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(message.createdAt, message.sessionId);
    })();
    return message;
  }

  listMessages(sessionId: string): Message[] {
    const rows = this.db.prepare(`SELECT id, session_id AS sessionId, role, content, reasoning, elapsed_ms AS elapsedMs, created_at AS createdAt
      FROM messages WHERE session_id = ? ORDER BY rowid ASC`).all(sessionId) as Array<Omit<Message, 'reasoning' | 'elapsedMs'> & { reasoning: string | null; elapsedMs: number | null }>;
    const getAttachments = this.db.prepare('SELECT id, name, mime FROM message_attachments WHERE message_id = ? ORDER BY rowid');
    return rows.map(({ reasoning, elapsedMs, ...message }) => {
      const attachments = getAttachments.all(message.id) as StoredAttachment[];
      return { ...message, ...(reasoning ? { reasoning } : {}), ...(elapsedMs !== null ? { elapsedMs } : {}), ...(attachments.length ? { attachments } : {}) };
    });
  }

  // Audit fields are a strict, bounded vocabulary: no arguments, paths, content, errors or credentials.
  startToolCall(input: { sessionId: string; name: AuditToolName }): ToolCallRecord {
    validateInput(input, ['sessionId', 'name']);
    if (!uuid.test(input.sessionId) || !isToolId(input.name)) throw new TypeError('Invalid audit input');
    const record: ToolCallRecord = { id: randomUUID(), sessionId: input.sessionId, name: input.name, status: 'started', createdAt: new Date().toISOString() };
    this.db.prepare('INSERT INTO tool_calls VALUES (?, ?, ?, ?, ?)').run(record.id, record.sessionId, record.name, record.status, record.createdAt);
    return record;
  }

  finishToolCall(input: { id: string; status: Exclude<AuditToolStatus, 'started' | 'unknown'> }): void {
    validateInput(input, ['id', 'status']);
    if (!uuid.test(input.id) || !toolStatuses.has(input.status) || input.status === ('started' as string)) throw new TypeError('Invalid audit input');
    if (!this.db.prepare("UPDATE tool_calls SET status = ? WHERE id = ? AND status = 'started'").run(input.status, input.id).changes) throw new Error('Tool call not pending');
  }

  /** Commit all runtime start facts together before any lifecycle notification. */
  beginRuntimeTool(input: { sessionId: string; runId: string; name: AuditToolName; permission: ToolPermission }): RunEvent {
    validateInput(input, ['sessionId', 'runId', 'name', 'permission']);
    return this.db.transaction(() => {
      if (this.runs.ownerSession(input.runId) !== input.sessionId) throw new TypeError('Invalid run tool ownership');
      const call = this.startToolCall({ sessionId: input.sessionId, name: input.name });
      this.runTools.begin({ id: call.id, runId: input.runId, name: input.name, permission: input.permission });
      return this.runs.append(input.runId, { type: 'tool_started', toolCallId: call.id, name: input.name, permission: input.permission });
    })();
  }

  /** Unknown is a terminal fact; never replace it with cancellation or failure. */
  finishRuntimeTool(input: { runId: string; id: string; status: Exclude<AuditToolStatus, 'started'>; resultCode: string }): RunEvent {
    validateInput(input, ['runId', 'id', 'status', 'resultCode']);
    return this.db.transaction(() => {
      if (this.runTools.get(input.id)?.runId !== input.runId) throw new TypeError('Invalid run tool ownership');
      this.runTools.finish(input.id, input.status, input.resultCode);
      if (input.status === 'unknown') {
        // Approval settlement may already have atomically recorded this same unknown fact.
        const updated = this.db.prepare("UPDATE tool_calls SET status=? WHERE id=? AND status IN ('started','unknown')").run(input.status, input.id);
        if (updated.changes !== 1) throw new Error('Tool call not pending');
      } else this.finishToolCall({ id: input.id, status: input.status });
      return this.runs.append(input.runId, { type: 'tool_finished', toolCallId: input.id, status: input.status });
    })();
  }

  addApproval(input: { id: string; sessionId: string; toolCallId: string; operation: 'create' | 'modify';
    decidedBy?: ApprovalDecisionSource; policyCode?: ApprovalPolicyCode | null }): ApprovalRecord {
    validateInput(input, ['id', 'sessionId', 'toolCallId', 'operation', 'decidedBy', 'policyCode'], [], ['decidedBy', 'policyCode']);
    if (![input.id, input.sessionId, input.toolCallId].every(id => uuid.test(id)) || !['create', 'modify'].includes(input.operation)) throw new TypeError('Invalid audit input');
    const decidedBy = input.decidedBy ?? 'user';
    const policyCode = input.policyCode ?? null;
    if (!decisionSources.has(decidedBy) || (policyCode !== null && !policyCodes.has(policyCode)) ||
        (decidedBy === 'policy') !== (policyCode !== null)) throw new TypeError('Invalid approval source');
    const record: ApprovalRecord = { id: input.id, sessionId: input.sessionId, toolCallId: input.toolCallId,
      operation: input.operation, status: 'pending', decidedBy, policyCode, createdAt: new Date().toISOString() };
    if (!this.db.prepare('SELECT 1 FROM tool_calls WHERE id = ? AND session_id = ?').get(input.toolCallId, input.sessionId)) throw new Error('Tool call not found');
    this.db.prepare('INSERT INTO approvals (id,session_id,tool_call_id,operation,status,decided_by,policy_code,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(record.id, record.sessionId, record.toolCallId, record.operation, record.status, record.decidedBy, record.policyCode, record.createdAt);
    return record;
  }

  finishApproval(input: { id: string; status: Exclude<AuditApprovalStatus, 'pending' | 'unknown'> }): void {
    validateInput(input, ['id', 'status']);
    if (!uuid.test(input.id) || !approvalStatuses.has(input.status) || input.status === ('pending' as string)) throw new TypeError('Invalid audit input');
    if (!this.db.prepare("UPDATE approvals SET status = ? WHERE id = ? AND status = 'pending'").run(input.status, input.id).changes) throw new Error('Approval not pending');
  }

  /** Atomically preserve uncertainty after an approval execution throws unexpectedly. */
  markApprovalOutcomeUnknown(input: { id: string; toolCallId: string }): void {
    validateInput(input, ['id', 'toolCallId']);
    if (!uuid.test(input.id) || !uuid.test(input.toolCallId)) throw new TypeError('Invalid audit input');
    this.db.transaction(() => {
      const approval = this.db.prepare("UPDATE approvals SET status = 'unknown' WHERE id = ? AND tool_call_id = ? AND status = 'pending'").run(input.id, input.toolCallId);
      if (!approval.changes) throw new Error('Approval not pending');
      const call = this.db.prepare("UPDATE tool_calls SET status = 'unknown' WHERE id = ? AND status = 'started'").run(input.toolCallId);
      if (!call.changes) throw new Error('Tool call not pending');
    })();
  }

  listToolCalls(sessionId: string): ToolCallRecord[] {
    return this.db.prepare('SELECT id, session_id AS sessionId, name, status, created_at AS createdAt FROM tool_calls WHERE session_id = ? ORDER BY rowid').all(sessionId) as ToolCallRecord[];
  }

  listApprovals(sessionId: string): ApprovalRecord[] {
    return this.db.prepare('SELECT id, session_id AS sessionId, tool_call_id AS toolCallId, operation, status, decided_by AS decidedBy, policy_code AS policyCode, created_at AS createdAt FROM approvals WHERE session_id = ? ORDER BY rowid').all(sessionId) as ApprovalRecord[];
  }

  close(): void { this.db.close(); }
}
