import type Database from 'better-sqlite3';

export type ManagedWorktreeState = 'active' | 'archived' | 'removed';

export interface ManagedWorktreeRecord {
  id: string;
  sessionId: string;
  projectId: string | null;
  /** The original checkout the worktree was created from. */
  sourceRoot: string;
  /** The managed worktree directory; always inside the application workspace root. */
  worktreeRoot: string;
  branch: string;
  /** Commit the worktree started from; the baseline for apply-back. */
  baseCommit: string;
  state: ManagedWorktreeState;
  createdAt: string;
  archivedAt: string | null;
  removedAt: string | null;
}

/**
 * Durable records for managed worktrees. The table is the only place that
 * remembers which directories the application created; cleanup refuses to
 * touch a path that is not recorded here.
 */
export class ManagedWorktreeStore {
  constructor(private readonly db: Database.Database) {}

  /** Schema v13. Replay-safe: an existing table is kept as is. */
  static migrate(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS managed_worktrees (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id),
        source_root TEXT NOT NULL,
        worktree_root TEXT NOT NULL UNIQUE,
        branch TEXT NOT NULL,
        base_commit TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('active','archived','removed')),
        created_at TEXT NOT NULL,
        archived_at TEXT,
        removed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS managed_worktrees_session ON managed_worktrees(session_id, created_at);
      PRAGMA user_version = 13;
    `);
  }

  insert(record: ManagedWorktreeRecord): void {
    this.db.prepare(`INSERT INTO managed_worktrees
      (id, session_id, project_id, source_root, worktree_root, branch, base_commit, state, created_at, archived_at, removed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(record.id, record.sessionId, record.projectId, record.sourceRoot, record.worktreeRoot,
        record.branch, record.baseCommit, record.state, record.createdAt, record.archivedAt, record.removedAt);
  }

  get(id: string): ManagedWorktreeRecord | undefined {
    return this.row(this.db.prepare('SELECT * FROM managed_worktrees WHERE id = ?').get(id));
  }

  /** The live worktree of a session, if any. Removed rows are never returned. */
  activeForSession(sessionId: string): ManagedWorktreeRecord | undefined {
    return this.row(this.db.prepare(`SELECT * FROM managed_worktrees
      WHERE session_id = ? AND state IN ('active','archived') ORDER BY created_at DESC LIMIT 1`).get(sessionId));
  }

  listForSession(sessionId: string): ManagedWorktreeRecord[] {
    return (this.db.prepare('SELECT * FROM managed_worktrees WHERE session_id = ? ORDER BY created_at DESC').all(sessionId) as unknown[])
      .map(item => this.row(item)!).filter(Boolean);
  }

  setState(id: string, state: ManagedWorktreeState, now: string): void {
    if (state === 'archived') {
      this.db.prepare("UPDATE managed_worktrees SET state = 'archived', archived_at = ? WHERE id = ?").run(now, id);
      return;
    }
    this.db.prepare("UPDATE managed_worktrees SET state = 'removed', removed_at = ? WHERE id = ?").run(now, id);
  }

  private row(value: unknown): ManagedWorktreeRecord | undefined {
    const item = value as Record<string, unknown> | undefined;
    if (!item) return undefined;
    return {
      id: String(item.id),
      sessionId: String(item.session_id),
      projectId: item.project_id === null || item.project_id === undefined ? null : String(item.project_id),
      sourceRoot: String(item.source_root),
      worktreeRoot: String(item.worktree_root),
      branch: String(item.branch),
      baseCommit: String(item.base_commit),
      state: item.state as ManagedWorktreeState,
      createdAt: String(item.created_at),
      archivedAt: item.archived_at === null || item.archived_at === undefined ? null : String(item.archived_at),
      removedAt: item.removed_at === null || item.removed_at === undefined ? null : String(item.removed_at)
    };
  }
}
