import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SqliteStore } from '../../src/main/storage/sqlite';
import type { SecretStore } from '../../src/main/security/secret-store';

const fsFault = vi.hoisted(() => ({ failWrite: false, failRename: false, failBackup: false }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs,
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      if (fsFault.failWrite || (fsFault.failBackup && String(args[0]).endsWith('.corrupt'))) throw new Error('injected write');
      return fs.writeFileSync(...args);
    },
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      if (fsFault.failRename) throw new Error('injected rename');
      return fs.renameSync(...args);
    },
  };
});
import { DesktopBackend } from '../../src/main/app/backend';

const dirs: string[] = [];
afterEach(() => { fsFault.failWrite = false; fsFault.failRename = false; fsFault.failBackup = false; for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'kagent-settings-')); dirs.push(dir);
  const path = join(dir, 'settings.json');
  const backend = new DesktopBackend({} as SqliteStore, {} as SecretStore, path);
  backend.setSettings({ baseURL: 'https://old.example', model: 'old' });
  return { dir, path, backend };
}
describe('settings file commit', () => {
  it.each(['failWrite', 'failRename'] as const)('leaves the previous pair intact on %s', fault => {
    const { dir, path, backend } = setup();
    fsFault[fault] = true;
    expect(() => backend.setSettings({ baseURL: 'https://new.example', model: 'new' })).toThrow();
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ baseURL: 'https://old.example', model: 'old' });
    expect(backend.getSetting('baseURL')).toBe('https://old.example');
    expect(backend.getSetting('model')).toBe('old');
    expect(readdirSync(dir)).toEqual(['settings.json']);
  });
  it('commits both fields together and reloads them', () => {
    const { path, backend } = setup();
    backend.setSettings({ baseURL: 'https://new.example', model: 'new' });
    const reopened = new DesktopBackend({} as SqliteStore, {} as SecretStore, path);
    expect([reopened.getSetting('baseURL'), reopened.getSetting('model')]).toEqual(['https://new.example', 'new']);
  });
});

describe('corrupt or missing settings', () => {
  function corrupted(contents: Buffer) {
    const dir = mkdtempSync(join(tmpdir(), 'kagent-recovery-')); dirs.push(dir);
    const path = join(dir, 'settings.json'); writeFileSync(path, contents);
    return { dir, path, backend: new DesktopBackend({} as SqliteStore, {} as SecretStore, path) };
  }
  it.each(['{broken', 'null', '[]', '{}', '{"baseURL":"http://example.com","model":"x"}', '{"baseURL":"https://example.com","model":""}'])('quarantines invalid settings: %s', value => {
    const { backend } = corrupted(Buffer.from(value));
    expect(backend.getSettingsState()).toBe('corrupt');
    expect(backend.getSetting('baseURL')).toBeUndefined();
    expect(() => backend.requireConfiguredTarget()).toThrow();
  });
  it('backs up exact corrupted bytes in an independent file before recovery', () => {
    const original = Buffer.from([0xff, 0x00, 0x7b]);
    const { dir, path, backend } = corrupted(original);
    backend.setSettings({ baseURL: 'https://new.example', model: 'new' });
    const backups = readdirSync(dir).filter(name => name.endsWith('.corrupt'));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dir, backups[0]))).toEqual(original);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ baseURL: 'https://new.example', model: 'new' });
    expect(backend.getSettingsState()).toBe('valid');
  });
  it.each(['failWrite', 'failBackup', 'failRename'] as const)('preserves original and remains blocked on %s', fault => {
    const original = Buffer.from('{invalid');
    const { dir, path, backend } = corrupted(original);
    fsFault[fault] = true;
    expect(() => backend.setSettings({ baseURL: 'https://new.example', model: 'new' })).toThrow();
    expect(readFileSync(path)).toEqual(original);
    expect(backend.getSettingsState()).toBe('corrupt');
    expect(() => backend.requireConfiguredTarget()).toThrow();
    for (const backup of readdirSync(dir).filter(name => name.endsWith('.corrupt'))) expect(readFileSync(join(dir, backup))).toEqual(original);
  });
  it('refuses recovery if the original changed since startup', () => {
    const { path, backend } = corrupted(Buffer.from('{first'));
    writeFileSync(path, '{changed');
    expect(() => backend.setSettings({ baseURL: 'https://new.example', model: 'new' })).toThrow();
    expect(readFileSync(path, 'utf8')).toBe('{changed');
    expect(backend.getSettingsState()).toBe('corrupt');
  });
  it('does not overwrite a settings file that appeared after startup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kagent-missing-')); dirs.push(dir);
    const path = join(dir, 'settings.json');
    const backend = new DesktopBackend({} as SqliteStore, {} as SecretStore, path);
    writeFileSync(path, '{unexpected');
    expect(() => backend.setSettings({ baseURL: 'https://new.example', model: 'new' })).toThrow();
    expect(readFileSync(path, 'utf8')).toBe('{unexpected');
    expect(backend.getSettingsState()).toBe('missing');
  });
  it.each(['missing', 'corrupt'] as const)('blocks task before reading old key for %s target', async state => {
    const dir = mkdtempSync(join(tmpdir(), 'kagent-block-')); dirs.push(dir);
    const path = join(dir, 'settings.json');
    if (state === 'corrupt') writeFileSync(path, '{bad');
    const get = vi.fn(() => 'old-key');
    const backend = new DesktopBackend({ getSession: () => ({ id: 's' }), runs: { getByRequest: () => undefined },
      projects: { getSessionMeta: () => ({ archivedAt: null }) } } as unknown as SqliteStore, { get } as unknown as SecretStore, path);
    await expect(backend.sendMessage('s', 'hello', '00000000-0000-4000-8000-000000000001', vi.fn())).rejects.toThrow('模型配置缺失或损坏');
    expect(get).not.toHaveBeenCalled();
  });
});
