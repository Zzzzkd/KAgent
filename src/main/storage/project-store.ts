import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import type Database from 'better-sqlite3';
import { basename } from 'node:path';

export interface ProjectRecord { id: string; displayName: string; canonicalRoot: string; lastOpenedAt: string | null }
export interface SessionMeta { projectId: string | null; workspaceId: string | null; pinnedAt: string | null; archivedAt: string | null }

interface RootIds { projectId: string; workspaceId: string }

/**
 * Project and workspace metadata over existing sessions. Canonical roots are the
 * grouping identity: one root maps to exactly one project (UNIQUE), and a session
 * whose path cannot be canonicalized stays ungrouped with its original path intact.
 * This store never changes a workspace root or grants path access.
 */
export class ProjectStore {
  constructor(private readonly db: Database.Database) {}

  /** Schema v11. Replay-safe: a database whose user_version was rolled back reruns
   * this step without duplicating tables, columns, projects or assignments. */
  static migrate(db: Database.Database, now: string): void {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'projects'").get()) {
      db.exec(`
        CREATE TABLE projects (
          id TEXT PRIMARY KEY, display_name TEXT NOT NULL,
          canonical_root TEXT NOT NULL UNIQUE, last_opened_at TEXT
        );
        CREATE TABLE workspaces (
          id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          kind TEXT NOT NULL CHECK(kind IN ('primary','managed')), canonical_root TEXT NOT NULL UNIQUE,
          is_git INTEGER NOT NULL DEFAULT 0, managed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
        );
      `);
    }
    const columns = new Set((db.pragma('table_info(sessions)') as Array<{ name: string }>).map(row => row.name));
    for (const column of ['project_id', 'workspace_id', 'pinned_at', 'archived_at']) {
      if (!columns.has(column)) {
        const reference = column === 'project_id' ? ' REFERENCES projects(id)' : column === 'workspace_id' ? ' REFERENCES workspaces(id)' : '';
        db.exec(`ALTER TABLE sessions ADD COLUMN ${column} TEXT${reference};`);
      }
    }
    const indexes = new Set((db.pragma('index_list(sessions)') as Array<{ name: string }>).map(row => row.name));
    if (!indexes.has('sessions_project')) db.exec('CREATE INDEX sessions_project ON sessions(project_id, updated_at);');
    if (!indexes.has('sessions_archived')) db.exec('CREATE INDEX sessions_archived ON sessions(archived_at);');
    db.exec('PRAGMA user_version = 11;');
    // Group every currently bound session. Root lookups keep replays from creating
    // duplicates; a failed canonicalization leaves the session ungrouped.
    const bound = db.prepare("SELECT id, workspace_path FROM sessions WHERE workspace_path != '' ORDER BY created_at, rowid").all() as
      Array<{ id: string; workspace_path: string }>;
    for (const session of bound) ProjectStore.assign(db, session.id, session.workspace_path, now);
  }

  /** Resolve one canonical root to its unique project and primary workspace. */
  private static ensureRoot(db: Database.Database, root: string, now: string): RootIds {
    const project = db.prepare('SELECT id FROM projects WHERE canonical_root = ?').get(root) as { id: string } | undefined;
    const projectId = project?.id ?? randomUUID();
    if (!project) db.prepare('INSERT INTO projects (id, display_name, canonical_root, last_opened_at) VALUES (?, ?, ?, ?)')
      .run(projectId, basename(root), root, now);
    const workspace = db.prepare('SELECT id FROM workspaces WHERE canonical_root = ?').get(root) as { id: string } | undefined;
    const workspaceId = workspace?.id ?? randomUUID();
    if (!workspace) db.prepare(`INSERT INTO workspaces (id, project_id, kind, canonical_root, is_git, managed, created_at)
      VALUES (?, ?, 'primary', ?, ?, 0, ?)`).run(workspaceId, projectId, root, existsSync(root + '\\.git') ? 1 : 0, now);
    return { projectId, workspaceId };
  }

  private static assign(db: Database.Database, sessionId: string, givenPath: string, now: string): boolean {
    let root: string;
    try { root = realpathSync.native(givenPath); }
    catch { return false; }
    const ids = ProjectStore.ensureRoot(db, root, now);
    db.prepare('UPDATE sessions SET project_id = ?, workspace_id = ? WHERE id = ?').run(ids.projectId, ids.workspaceId, sessionId);
    return true;
  }

  /** Runtime counterpart of migration grouping; no-op when canonicalization fails. */
  attachWorkspace(sessionId: string, givenPath: string, now: string): boolean {
    return ProjectStore.assign(this.db, sessionId, givenPath, now);
  }

  listProjects(): ProjectRecord[] {
    return (this.db.prepare(`SELECT id, display_name, canonical_root, last_opened_at FROM projects
      ORDER BY last_opened_at IS NULL, last_opened_at DESC, display_name COLLATE NOCASE`).all() as Array<Record<string, unknown>>)
      .map(row => ({ id: row.id as string, displayName: row.display_name as string,
        canonicalRoot: row.canonical_root as string, lastOpenedAt: (row.last_opened_at as string | null) ?? null }));
  }

  getProject(id: string): ProjectRecord | undefined {
    const row = this.db.prepare('SELECT id, display_name, canonical_root, last_opened_at FROM projects WHERE id = ?').get(id) as
      Record<string, unknown> | undefined;
    return row ? { id: row.id as string, displayName: row.display_name as string,
      canonicalRoot: row.canonical_root as string, lastOpenedAt: (row.last_opened_at as string | null) ?? null } : undefined;
  }

  /** Create or return the existing project for a canonical root; roots are unique. */
  ensureProject(canonicalRoot: string, displayName: string, now: string): ProjectRecord {
    const ids = ProjectStore.ensureRoot(this.db, canonicalRoot, now);
    const record = this.getProject(ids.projectId)!;
    if (displayName.trim() && record.displayName !== displayName) this.renameProject(record.id, displayName);
    return this.getProject(record.id)!;
  }

  touchProject(id: string, now: string): void {
    this.db.prepare('UPDATE projects SET last_opened_at = ? WHERE id = ?').run(now, id);
  }

  renameProject(id: string, displayName: string): void {
    if (!displayName.trim()) throw new TypeError('Invalid display name');
    const info = this.db.prepare('UPDATE projects SET display_name = ? WHERE id = ?').run(displayName, id);
    if (info.changes !== 1) throw new Error('Project not found');
  }

  getSessionMeta(sessionId: string): SessionMeta | undefined {
    const row = this.db.prepare('SELECT project_id, workspace_id, pinned_at, archived_at FROM sessions WHERE id = ?').get(sessionId) as
      Record<string, unknown> | undefined;
    return row ? { projectId: (row.project_id as string | null) ?? null, workspaceId: (row.workspace_id as string | null) ?? null,
      pinnedAt: (row.pinned_at as string | null) ?? null, archivedAt: (row.archived_at as string | null) ?? null } : undefined;
  }

  setSessionPinned(sessionId: string, pinnedAt: string | null): void {
    if (this.db.prepare('UPDATE sessions SET pinned_at = ? WHERE id = ?').run(pinnedAt, sessionId).changes !== 1)
      throw new Error('Session not found');
  }

  /** Archiving hides a task from the default list; it never deletes messages or facts. */
  setSessionArchived(sessionId: string, archivedAt: string | null): void {
    if (this.db.prepare('UPDATE sessions SET archived_at = ? WHERE id = ?').run(archivedAt, sessionId).changes !== 1)
      throw new Error('Session not found');
  }

  /** Register a managed worktree directory as a workspace of the same project. */
  ensureManagedWorkspace(projectId: string, canonicalRoot: string, now: string): string {
    const existing = this.db.prepare('SELECT id FROM workspaces WHERE canonical_root = ?').get(canonicalRoot) as
      { id: string } | undefined;
    if (existing) {
      this.db.prepare("UPDATE workspaces SET kind = 'managed', managed = 1, project_id = ? WHERE id = ?")
        .run(projectId, existing.id);
      return existing.id;
    }
    const id = randomUUID();
    this.db.prepare(`INSERT INTO workspaces (id, project_id, kind, canonical_root, is_git, managed, created_at)
      VALUES (?, ?, 'managed', ?, 1, 1, ?)`).run(id, projectId, canonicalRoot, now);
    return id;
  }

  /**
   * Point a session at a managed worktree. The previous root is not forgotten:
   * the worktree ledger keeps it as the apply-back target.
   */
  setSessionWorkspace(sessionId: string, root: string, projectId: string | null, workspaceId: string | null): void {
    const info = this.db.prepare(`UPDATE sessions SET workspace_path = ?, project_id = ?, workspace_id = ?, updated_at = ?
      WHERE id = ?`).run(root, projectId, workspaceId, new Date().toISOString(), sessionId);
    if (info.changes !== 1) throw new Error('Session not found');
  }
}
