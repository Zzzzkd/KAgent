import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DraftConflictError, SqliteStore } from '../../../src/main/storage/sqlite';

const directories: string[] = [];
function databasePath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kagent-sessions-'));
  directories.push(dir);
  return join(dir, 'test.db');
}
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const idsSeen = (items: Array<{ id: string }>): string[] => items.map(item => item.id);

describe('session pagination and search (P3-03)', () => {
  it('pages every session exactly once with a stable keyset cursor', () => {
    const store = new SqliteStore(databasePath());
    try {
      const created: string[] = [];
      for (let index = 0; index < 25; index++) {
        const session = store.createSession({ title: '任务 ' + index, workspacePath: '' });
        created.push(session.id);
      }
      const seen: string[] = [];
      let cursor: { updatedAt: string; id: string } | null = null;
      let pages = 0;
      while (pages < 10) {
        const result = store.listSessionsPage({ cursor, limit: 10 });
        seen.push(...idsSeen(result.items));
        pages++;
        if (result.nextCursor === null) break;
        cursor = result.nextCursor;
      }
      expect(pages).toBe(3);
      expect(new Set(seen).size).toBe(25);
      expect(seen.sort()).toEqual(created.slice().sort());
      expect(() => store.listSessionsPage({ limit: 0 })).toThrow();
      expect(() => store.listSessionsPage({ limit: 101 })).toThrow();
    } finally { store.close(); }
  });

  it('keeps pages consistent across reopen and filters archived sessions', () => {
    const path = databasePath();
    const first = new SqliteStore(path);
    const archived = first.createSession({ title: '已归档任务', workspacePath: '' });
    const active = first.createSession({ title: '进行中任务', workspacePath: '' });
    first.projects.setSessionArchived(archived.id, '2026-11-08T10:00:00.000Z');
    first.close();

    const reopened = new SqliteStore(path);
    try {
      const activePage = reopened.listSessionsPage({ limit: 10 });
      expect(idsSeen(activePage.items)).toEqual([active.id]);
      const archivedPage = reopened.listSessionsPage({ limit: 10, scope: 'archived' });
      expect(idsSeen(archivedPage.items)).toEqual([archived.id]);
      const allPage = reopened.listSessionsPage({ limit: 10, scope: 'all' });
      expect(allPage.items).toHaveLength(2);
    } finally { reopened.close(); }
  });

  it('searches titles and message bodies with CJK, escaping wildcards', () => {
    const store = new SqliteStore(databasePath());
    try {
      const target = store.createSession({ title: '修复 clamp 越界', workspacePath: '' });
      store.addMessage({ sessionId: target.id, role: 'user', content: '端口 100% 丢包时重试失败' });
      const other = store.createSession({ title: '别的任务', workspacePath: '' });
      store.addMessage({ sessionId: other.id, role: 'assistant', content: 'clamp 已修复' });
      store.createSession({ title: '无关任务', workspacePath: '' });

      expect(idsSeen(store.searchSessions({ query: 'clamp' })).sort()).toEqual([target.id, other.id].sort());
      expect(idsSeen(store.searchSessions({ query: '100%' }))).toEqual([target.id]);
      expect(store.searchSessions({ query: '越界' })).toHaveLength(1);
      // LIKE wildcards in the query are matched literally, not as patterns.
      expect(idsSeen(store.searchSessions({ query: '%' }))).toEqual([target.id]);
      expect(idsSeen(store.searchSessions({ query: '_越界' }))).toHaveLength(0);
      expect(() => store.searchSessions({ query: '  ' })).toThrow();
    } finally { store.close(); }
  });
});

describe('persisted drafts (P3-03)', () => {
  it('guards concurrent writes with revisions and survives reopen', () => {
    const path = databasePath();
    const store = new SqliteStore(path);
    const session = store.createSession({ title: '草稿会话', workspacePath: '' });
    expect(store.loadDraft(session.id)).toBeUndefined();
    expect(store.saveDraft(session.id, '初稿', null).revision).toBe(1);
    // Stale writers are rejected, never merged.
    expect(() => store.saveDraft(session.id, '旧写入', null)).toThrow(DraftConflictError);
    expect(() => store.saveDraft(session.id, '旧写入', 5)).toThrow(DraftConflictError);
    expect(store.saveDraft(session.id, '第二版', 1).revision).toBe(2);
    expect(store.loadDraft(session.id)).toEqual({ text: '第二版', revision: 2 });
    store.close();

    const reopened = new SqliteStore(path);
    try {
      expect(reopened.loadDraft(session.id)).toEqual({ text: '第二版', revision: 2 });
      expect(reopened.saveDraft(session.id, '', 2).revision).toBe(3);
    } finally { reopened.close(); }
  });

  it('enforces the size quota and cascades deletion with the session', () => {
    const store = new SqliteStore(databasePath());
    try {
      const session = store.createSession({ title: '配额', workspacePath: '' });
      const oversized = 'x'.repeat(64 * 1024 + 1);
      expect(() => store.saveDraft(session.id, oversized, null)).toThrow();
      expect(store.saveDraft(session.id, 'x'.repeat(64 * 1024), null).revision).toBe(1);
      store.deleteSession(session.id);
      expect(store.loadDraft(session.id)).toBeUndefined();
    } finally { store.close(); }
  });
});

describe('UI preferences (P3-03)', () => {
  it('round-trips bounded JSON values and rejects invalid keys or payloads', () => {
    const store = new SqliteStore(databasePath());
    try {
      store.setPreference('ui.selected-session', { sessionId: 'abc' });
      store.setPreference('ui.panel-width', 320);
      expect(store.getPreference('ui.selected-session')).toEqual({ sessionId: 'abc' });
      expect(store.getPreference('ui.panel-width')).toBe(320);
      expect(store.getPreference('missing.key')).toBeUndefined();
      store.setPreference('ui.selected-session', null);
      expect(store.getPreference('ui.selected-session')).toBeNull();
      expect(() => store.setPreference('Bad Key', 1)).toThrow();
      expect(() => store.setPreference('ui.ok', { big: 'y'.repeat(5000) })).toThrow();
    } finally { store.close(); }
  });
});
