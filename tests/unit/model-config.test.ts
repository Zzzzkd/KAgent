import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// SafeAppError lives beside the IPC layer; keep Electron out of these unit tests.
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));

import { ModelConfigStore, ModelRegistry, ProfileSecrets, normalizeBaseURL } from '../../src/main/app/model-config';
import type { SafeStorageAdapter } from '../../src/main/security/secret-store';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** Reversible stand-in for Electron safeStorage; no real keychain is involved. */
function fakeStorage(): SafeStorageAdapter & { available: boolean } {
  return {
    available: true,
    isEncryptionAvailable() { return this.available; },
    encryptString(value: string) { return Buffer.from(value, 'utf8'); },
    decryptString(value: Buffer) { return value.toString('utf8'); },
  };
}

function setup(legacy?: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'kagent-models-'));
  dirs.push(dir);
  const configPath = join(dir, 'model-profiles.json');
  const legacyPath = join(dir, 'settings.json');
  const legacySecret = join(dir, 'secret.bin');
  if (legacy) writeFileSync(legacyPath, JSON.stringify(legacy));
  const storage = fakeStorage();
  const store = new ModelConfigStore(configPath, legacyPath);
  const secrets = new ProfileSecrets(storage, dir, legacySecret);
  const sessions = new Map<string, string | null>();
  const removed: string[] = [];
  const registry = new ModelRegistry(store, secrets,
    id => sessions.get(id) ?? null,
    id => {
      removed.push(id);
      for (const [key, value] of sessions) if (value === id) sessions.set(key, null);
    });
  return { dir, configPath, legacyPath, legacySecret, store, secrets, registry, sessions, storage, removed };
}

const base = (id?: string, overrides: Record<string, string> = {}) => ({
  ...(id ? { id } : {}),
  name: 'DeepSeek 官方',
  baseURL: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  ...overrides,
});

describe('model configuration store', () => {
  it('imports the legacy single-model settings as the first profile without rewriting the key', () => {
    const ctx = setup({ baseURL: 'https://api.deepseek.com/', model: 'deepseek-flash' });
    writeFileSync(ctx.legacySecret, Buffer.from('legacy-key', 'utf8'));
    const config = ctx.registry.list();
    expect(config.profiles).toHaveLength(1);
    expect(config.profiles[0]).toMatchObject({ name: '默认模型', baseURL: 'https://api.deepseek.com', model: 'deepseek-flash', hasApiKey: true });
    expect(config.defaultProfileId).toBe(config.profiles[0].id);
    expect(ctx.registry.resolve(null).apiKey).toBe('legacy-key');
    expect(existsSync(ctx.configPath)).toBe(false); // imported in memory, no startup write
    // A session may snapshot the imported id before any commit; a restart must
    // produce the same id so the binding still resolves.
    const id = config.profiles[0].id;
    ctx.sessions.set('s1', id);
    const reopened = new ModelRegistry(
      new ModelConfigStore(ctx.configPath, ctx.legacyPath),
      new ProfileSecrets(ctx.storage, ctx.dir, ctx.legacySecret),
      key => ctx.sessions.get(key) ?? null,
    );
    expect(reopened.list().profiles[0].id).toBe(id);
    expect(reopened.resolveForSession('s1').apiKey).toBe('legacy-key');
  });

  it('stores one encrypted key per profile and never projects a credential', () => {
    const ctx = setup();
    const a = ctx.registry.save({ ...base(), apiKey: 'key-A' });
    const b = ctx.registry.save({ ...base(undefined, { name: '私有网关', baseURL: 'https://gateway.example/v1' }), apiKey: 'key-B' });
    const [first, second] = b.profiles;
    expect(first.id).not.toBe(second.id);
    expect(ctx.registry.resolve(first.id).apiKey).toBe('key-A');
    expect(ctx.registry.resolve(second.id).apiKey).toBe('key-B');
    expect(existsSync(join(ctx.dir, `secret-${first.id}.bin`))).toBe(true);
    expect(existsSync(join(ctx.dir, `secret-${second.id}.bin`))).toBe(true);
    expect(JSON.stringify(ctx.registry.list())).not.toMatch(/key-A|key-B/);
    expect(a.profiles).toHaveLength(1);
  });

  it('fails closed when the target changes without an explicit key action', () => {
    const ctx = setup();
    const id = ctx.registry.save({ ...base(), apiKey: 'key-A' }).profiles[0].id;
    expect(() => ctx.registry.save(base(id, { baseURL: 'https://other.example' }))).toThrow('更改模型地址');
    expect(ctx.registry.resolve(id).baseURL).toBe('https://api.deepseek.com');
    expect(ctx.registry.resolve(id).apiKey).toBe('key-A');
  });

  it('allows renaming the model without re-entering the key, and clearing requires an explicit action', () => {
    const ctx = setup();
    const id = ctx.registry.save({ ...base(), apiKey: 'key-A' }).profiles[0].id;
    ctx.registry.save(base(id, { model: 'deepseek-chat' }));
    expect(ctx.registry.resolve(id)).toMatchObject({ model: 'deepseek-chat', apiKey: 'key-A' });
    ctx.registry.save({ ...base(id, { model: 'deepseek-chat' }), apiKey: '' });
    expect(ctx.registry.list().profiles[0].hasApiKey).toBe(false);
    expect(() => ctx.registry.resolve(id)).toThrow('尚未设置密钥');
  });

  it.each([
    ['http', 'http://example.com'],
    ['username', 'https://user@example.com'],
    ['query', 'https://example.com?token=1'],
    ['fragment', 'https://example.com#frag'],
    ['garbage', 'not a url'],
  ])('rejects %s endpoints', (_label, url) => {
    expect(() => normalizeBaseURL(url)).toThrow();
    const ctx = setup();
    expect(() => ctx.registry.save({ ...base(undefined, { baseURL: url }), apiKey: 'key' })).toThrow();
    expect(existsSync(ctx.configPath)).toBe(false);
  });

  it('rejects a key literal hidden by URL normalization', () => {
    const ctx = setup();
    expect(() => ctx.registry.save({ ...base(undefined, { baseURL: 'HTTPS://%61%62%63.example' }), apiKey: 'abc' })).toThrow('不能包含密钥');
  });

  it('resolves per-session selection independently of the default', () => {
    const ctx = setup();
    const a = ctx.registry.save({ ...base(), apiKey: 'key-A' }).profiles[0].id;
    const b = ctx.registry.save({ ...base(undefined, { name: 'B', baseURL: 'https://b.example' }), apiKey: 'key-B' }).profiles.find(p => p.name === 'B')!.id;
    expect(ctx.registry.defaultId()).toBe(a);
    ctx.sessions.set('s1', b);
    expect(ctx.registry.resolveForSession('s1').apiKey).toBe('key-B');
    ctx.registry.setDefault(b);
    expect(ctx.registry.resolveForSession('s1').apiKey).toBe('key-B');
    expect(ctx.registry.resolveForSession('s2').apiKey).toBe('key-B'); // unbound sessions follow the default
  });

  it('deletes the key, detaches sessions and fails closed on stale bindings', () => {
    const ctx = setup();
    const a = ctx.registry.save({ ...base(), apiKey: 'key-A' }).profiles[0].id;
    const b = ctx.registry.save({ ...base(undefined, { name: 'B', baseURL: 'https://b.example' }), apiKey: 'key-B' }).profiles.find(p => p.name === 'B')!.id;
    ctx.sessions.set('s1', b);
    const next = ctx.registry.remove(b);
    expect(ctx.removed).toEqual([b]);
    expect(ctx.sessions.get('s1')).toBeNull();
    expect(existsSync(join(ctx.dir, `secret-${b}.bin`))).toBe(false);
    expect(next.defaultProfileId).toBe(a);
    expect(() => ctx.registry.resolve(b)).toThrow('已不存在');
  });

  it('quarantines a corrupt document and backs up exact bytes on recovery', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kagent-models-corrupt-'));
    dirs.push(dir);
    const configPath = join(dir, 'model-profiles.json');
    const bytes = Buffer.from([0xff, 0x00, 0x7b]);
    writeFileSync(configPath, bytes);
    const storage = fakeStorage();
    const registry = new ModelRegistry(new ModelConfigStore(configPath, join(dir, 'settings.json')), new ProfileSecrets(storage, dir, join(dir, 'secret.bin')), () => null);
    expect(registry.list().configStatus).toBe('corrupt');
    expect(() => registry.resolve(null)).toThrow('配置损坏');
    registry.save({ ...base(), apiKey: 'replacement' });
    const backups = readdirSync(dir).filter(name => name.endsWith('.corrupt'));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dir, backups[0]))).toEqual(bytes);
    expect(registry.list().configStatus).toBe('valid');
  });

  it('caps the number of profiles', () => {
    const ctx = setup();
    for (let i = 0; i < 20; i++) ctx.registry.save({ ...base(undefined, { name: `P${i}`, baseURL: `https://p${i}.example` }), apiKey: `key-${i}` });
    expect(() => ctx.registry.save({ ...base(undefined, { name: 'P20', baseURL: 'https://p20.example' }), apiKey: 'key-20' })).toThrow('最多只能保存');
    expect(ctx.registry.list().profiles).toHaveLength(20);
  });
});
