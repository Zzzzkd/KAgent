import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

// SafeAppError sits beside the IPC layer; keep Electron out of these tests.
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));

import { ModelConfigStore, ModelRegistry, ProfileSecrets } from '../../src/main/app/model-config';
import { SqliteStore } from '../../src/main/storage/sqlite';
import type { SafeStorageAdapter } from '../../src/main/security/secret-store';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kagent-effort-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fakeStorage(): SafeStorageAdapter & { available: boolean } {
  return {
    available: true,
    isEncryptionAvailable() { return this.available; },
    encryptString(value: string) { return Buffer.from(value, 'utf8'); },
    decryptString(value: Buffer) { return value.toString('utf8'); },
  };
}
function registryIn(dir: string) {
  const configPath = join(dir, 'model-profiles.json');
  const store = new ModelConfigStore(configPath, join(dir, 'settings.json'));
  const secrets = new ProfileSecrets(fakeStorage(), dir, join(dir, 'secret.bin'));
  return { configPath, registry: new ModelRegistry(store, secrets, () => null) };
}

describe('session reasoning effort storage', () => {
  it('starts unset, persists an override and can be cleared again', () => {
    const path = join(tempDir(), 'test.db');
    const store = new SqliteStore(path);
    const session = store.createSession({ title: '纯聊天会话', workspacePath: '' });
    expect(store.getSession(session.id)?.reasoningEffort).toBeNull();
    expect(store.setSessionEffort(session.id, 'xhigh')).toBe(true);
    expect(store.getSession(session.id)?.reasoningEffort).toBe('xhigh');
    expect(store.listSessions().find(item => item.id === session.id)?.reasoningEffort).toBe('xhigh');
    store.close();

    const reopened = new SqliteStore(path);
    try {
      expect(reopened.getSession(session.id)?.reasoningEffort).toBe('xhigh');
      // "auto" is an explicit override that suppresses the parameter.
      expect(reopened.setSessionEffort(session.id, 'auto')).toBe(true);
      expect(reopened.getSession(session.id)?.reasoningEffort).toBe('auto');
      expect(reopened.setSessionEffort(session.id, null)).toBe(true);
      expect(reopened.getSession(session.id)?.reasoningEffort).toBeNull();
    } finally { reopened.close(); }
  });

  it('rejects unknown levels and unknown session ids', () => {
    const store = new SqliteStore(':memory:');
    try {
      const session = store.createSession({ title: '纯聊天会话', workspacePath: '' });
      expect(() => store.setSessionEffort(session.id, 'ultra' as never)).toThrow(TypeError);
      expect(() => store.setSessionEffort('not-a-uuid', 'high')).toThrow(TypeError);
    } finally { store.close(); }
  });

  it('replays the v15 migration safely when user_version was rolled back', () => {
    const path = join(tempDir(), 'test.db');
    const first = new SqliteStore(path);
    const session = first.createSession({ title: '纯聊天会话', workspacePath: '' });
    first.setSessionEffort(session.id, 'medium');
    first.close();
    const raw = new Database(path);
    raw.exec('PRAGMA user_version = 14;');
    raw.close();
    const replayed = new SqliteStore(path);
    try {
      expect(replayed.getSession(session.id)?.reasoningEffort).toBe('medium');
      const check = new Database(path, { readonly: true });
      try { expect(check.pragma('user_version', { simple: true })).toBe(19); } finally { check.close(); }
    } finally { replayed.close(); }
  });
});

describe('model profile reasoning defaults', () => {
  const base = { name: 'Astra', baseURL: 'https://api.example.test/v1', model: '6 Astra', apiKey: 'test-key' };
  it('projects and resolves a saved effort and its wire format', () => {
    const { registry } = registryIn(tempDir());
    const config = registry.save({ ...base, reasoningEffort: 'xhigh', effortFormat: 'nested' });
    expect(config.profiles[0]).toMatchObject({ reasoningEffort: 'xhigh', effortFormat: 'nested' });
    expect(registry.resolve(config.profiles[0].id)).toMatchObject({ reasoningEffort: 'xhigh', effortFormat: 'nested' });
  });

  it('keeps the default out of the document and preserves an effort on unrelated edits', () => {
    const { configPath, registry } = registryIn(tempDir());
    const created = registry.save(base);
    const id = created.profiles[0].id;
    let doc = JSON.parse(readFileSync(configPath, 'utf8')) as { profiles: Record<string, unknown>[] };
    expect(doc.profiles[0]).not.toHaveProperty('reasoningEffort');
    expect(doc.profiles[0]).not.toHaveProperty('effortFormat');
    expect(created.profiles[0]).toMatchObject({ reasoningEffort: 'auto', effortFormat: 'flat' });

    registry.save({ ...base, id, reasoningEffort: 'high' });
    doc = JSON.parse(readFileSync(configPath, 'utf8')) as { profiles: Record<string, unknown>[] };
    expect(doc.profiles[0].reasoningEffort).toBe('high');
    // Editing only the name must not silently drop the stored effort.
    const renamed = registry.save({ ...base, id, name: 'Astra 2' });
    expect(renamed.profiles[0]).toMatchObject({ name: 'Astra 2', reasoningEffort: 'high' });
    // Explicitly returning to auto removes the field from the document again.
    registry.save({ ...base, id, reasoningEffort: 'auto' });
    doc = JSON.parse(readFileSync(configPath, 'utf8')) as { profiles: Record<string, unknown>[] };
    expect(doc.profiles[0]).not.toHaveProperty('reasoningEffort');
  });
});
