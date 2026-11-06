import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SecretStorageUnavailableError, SecretStore, type SafeStorageAdapter } from '../../../src/main/security/secret-store';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function setup(available = true) {
  const dir = mkdtempSync(join(tmpdir(), 'kagent-secret-'));
  dirs.push(dir);
  const file = join(dir, 'secret.bin');
  // A reversible stand-in, not a real cryptographic implementation.
  const safe: SafeStorageAdapter = {
    isEncryptionAvailable: () => available,
    encryptString: value => Buffer.from(value, 'utf8').map(byte => byte ^ 0xa5),
    decryptString: value => Buffer.from(value).map(byte => byte ^ 0xa5).toString('utf8'),
  };
  return { dir, file, safe, store: new SecretStore(safe, file) };
}

describe('secret storage', () => {
  it('persists encrypted bytes and decrypts after reopening', () => {
    const { store, file, safe } = setup();
    expect(store.set('sensitive-token')).toBe('encrypted');
    expect(readFileSync(file).includes(Buffer.from('sensitive-token'))).toBe(false);
    expect(new SecretStore(safe, file).get()).toBe('sensitive-token');
    store.delete();
    expect(existsSync(file)).toBe(false);
  });
  it('reports unavailable and uses memory only without leaving an old key', () => {
    const { store, file, safe, dir } = setup();
    store.set('old');
    safe.isEncryptionAvailable = () => false;
    expect(store.mode()).toBe('memory-only');
    expect(store.set('temporary')).toBe('memory-only');
    expect(store.get()).toBe('temporary');
    expect(new SecretStore(safe, file).get()).toBeUndefined();
    expect(readdirSync(dir)).toEqual([]);
  });
  it('distinguishes a dormant encrypted secret from a missing one and recovers it', () => {
    const { store, safe, file } = setup();
    store.set('persisted');
    const original = readFileSync(file);
    safe.isEncryptionAvailable = () => false;
    expect(() => store.get()).toThrow(SecretStorageUnavailableError);
    expect(readFileSync(file)).toEqual(original);
    safe.isEncryptionAvailable = () => true;
    expect(store.get()).toBe('persisted');
    store.delete();
    safe.isEncryptionAvailable = () => false;
    expect(store.get()).toBeUndefined();
  });
  it('propagates filesystem errors even when encryption is unavailable', () => {
    const { store, file } = setup(false);
    mkdirSync(file);
    expect(() => store.get()).toThrow();
  });
  it('reports a cached secret as memory-only until a later encrypted set succeeds', () => {
    const { store, safe, file } = setup(false);
    expect(store.set('temporary')).toBe('memory-only');
    safe.isEncryptionAvailable = () => true;
    expect(store.mode()).toBe('memory-only');
    expect(store.get()).toBe('temporary');
    expect(existsSync(file)).toBe(false);

    safe.encryptString = vi.fn(() => { throw new Error('encryption failed'); });
    expect(() => store.set('replacement')).toThrow('encryption failed');
    expect(store.mode()).toBe('memory-only');
    expect(store.get()).toBe('temporary');
    expect(existsSync(file)).toBe(false);

    safe.encryptString = value => Buffer.from(value, 'utf8').map(byte => byte ^ 0xa5);
    expect(store.set('replacement')).toBe('encrypted');
    expect(store.mode()).toBe('encrypted');
    expect(store.get()).toBe('replacement');
    expect(new SecretStore(safe, file).get()).toBe('replacement');
  });
  it('reports encryption availability after deleting a cached secret', () => {
    const { store, safe } = setup(false);
    store.set('temporary');
    safe.isEncryptionAvailable = () => true;
    store.delete();
    expect(store.mode()).toBe('encrypted');
    expect(store.get()).toBeUndefined();
  });
  it('propagates encryption failure without writing plaintext', () => {
    const { store, safe, dir } = setup();
    safe.encryptString = vi.fn(() => { throw new Error('encryption failed'); });
    expect(() => store.set('secret')).toThrow('encryption failed');
    expect(readdirSync(dir)).toEqual([]);
  });
  it('propagates decryption failure rather than treating it as a missing key', () => {
    const { store, safe } = setup();
    store.set('secret');
    safe.decryptString = () => { throw new Error('decryption failed'); };
    expect(() => store.get()).toThrow('无法解密已保存的模型密钥');
  });
});
