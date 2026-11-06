import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';

/** Structural subset of Electron's safeStorage, injected after app readiness. */
export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export type SecretStorageMode = 'encrypted' | 'memory-only';

/** Decryption failed after the encrypted file was successfully read. */
export class SecretDecryptionError extends Error {
  constructor() { super('无法解密已保存的模型密钥。'); this.name = 'SecretDecryptionError'; }
}

/** An encrypted secret exists, but encryption is currently unavailable. */
export class SecretStorageUnavailableError extends Error {
  constructor() { super('已保存的模型密钥暂时不可用。'); this.name = 'SecretStorageUnavailableError'; }
}

/** Main-process only. Never pass the returned secret to the renderer or logs. */
export class SecretStore {
  private memorySecret: string | undefined;

  constructor(private readonly safeStorage: SafeStorageAdapter, private readonly encryptedFile: string) {}

  /** The caller must visibly warn the user when this returns memory-only. */
  mode(): SecretStorageMode {
    return this.memorySecret === undefined && this.safeStorage.isEncryptionAvailable()
      ? 'encrypted'
      : 'memory-only';
  }

  set(secret: string): SecretStorageMode {
    if (!this.safeStorage.isEncryptionAvailable()) {
      // Do not leave a stale persisted key that may reappear after restart.
      this.removeFile();
      this.memorySecret = secret;
      return 'memory-only';
    }

    // Encryption must succeed before any write; no plaintext fallback on error.
    const encrypted = this.safeStorage.encryptString(secret);
    const temporary = `${this.encryptedFile}.${randomBytes(16).toString('hex')}.tmp`;
    try {
      writeFileSync(temporary, encrypted, { flag: 'wx', mode: 0o600 });
      renameSync(temporary, this.encryptedFile);
    } finally {
      try { unlinkSync(temporary); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    this.memorySecret = undefined;
    return 'encrypted';
  }

  get(): string | undefined {
    if (this.memorySecret !== undefined) return this.memorySecret;
    let encrypted: Buffer;
    try {
      encrypted = readFileSync(this.encryptedFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    if (!this.safeStorage.isEncryptionAvailable()) throw new SecretStorageUnavailableError();
    try { return this.safeStorage.decryptString(encrypted); }
    catch { throw new SecretDecryptionError(); }
  }

  delete(): void {
    this.removeFile();
    this.memorySecret = undefined;
  }

  private removeFile(): void {
    try { unlinkSync(this.encryptedFile); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}
