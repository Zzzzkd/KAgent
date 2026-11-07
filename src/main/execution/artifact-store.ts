import { createHash, randomUUID } from 'node:crypto';
import { constants, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeSync } from 'node:fs';
import path from 'node:path';
import type { VerificationStore, ArtifactRecord } from '../storage/verification-store';

const LOG_BYTES = 10 * 1024 * 1024;
const GLOBAL_BYTES = 256 * 1024 * 1024;
const RETENTION_MS = 7 * 24 * 60 * 60_000;

export class ArtifactError extends Error {
  constructor(readonly code: 'invalid_artifact' | 'artifact_unavailable' | 'artifact_quota') {
    super(code); this.name = 'ArtifactError';
  }
}

export class ArtifactStore {
  private readonly root: string;
  constructor(root: string, private readonly records: VerificationStore) {
    if (!path.isAbsolute(root)) throw new ArtifactError('invalid_artifact');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(root).toLowerCase() !== path.resolve(root).toLowerCase())
      throw new ArtifactError('artifact_unavailable');
    this.root = root;
  }

  /** Logs are append-only and bounded. A full quota blocks execution before launch. */
  beginLog(runId: string, verificationId: string): LogWriter {
    this.clearExpired();
    if (this.records.artifactUsage() + LOG_BYTES > GLOBAL_BYTES) throw new ArtifactError('artifact_quota');
    return new LogWriter(this.root, this.records, runId, verificationId);
  }

  readChunk(id: string, runId: string, offset: number, limit: number): { bytes: Buffer; nextOffset: number; totalBytes: number } {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 64 * 1024)
      throw new ArtifactError('invalid_artifact');
    const record = this.records.getArtifact(id, runId);
    if (!record || record.expiresAt <= new Date().toISOString()) throw new ArtifactError('artifact_unavailable');
    const file = path.join(this.root, record.storageKey);
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size !== record.bytes) throw new Error('changed log');
      const data = readFileSync(file);
      if (createHash('sha256').update(data).digest('hex') !== record.hash) throw new Error('changed log');
      const nextOffset = Math.min(record.bytes, offset + limit);
      return { bytes: data.subarray(Math.min(offset, record.bytes), nextOffset), nextOffset, totalBytes: record.bytes };
    } catch { throw new ArtifactError('artifact_unavailable'); }
  }

  clearExpired(now = new Date().toISOString()): void {
    while (true) {
      const expired = this.records.expiredArtifacts(now);
      if (!expired.length) return;
      for (const item of expired) {
        rmSync(path.join(this.root, item.storageKey), { force: true });
        this.records.deleteArtifact(item.id);
      }
    }
  }
}

export class LogWriter {
  private readonly id = randomUUID();
  private readonly key = this.id + '.log';
  private readonly hash = createHash('sha256');
  private readonly fd: number;
  private bytes = 0;
  private closed = false;
  private overflow = false;

  constructor(private readonly root: string, private readonly records: VerificationStore,
    private readonly runId: string, private readonly verificationId: string) {
    this.fd = openSync(path.join(root, this.key), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600);
  }

  append(chunk: Buffer): void {
    if (this.closed || !Buffer.isBuffer(chunk)) throw new ArtifactError('invalid_artifact');
    const available = LOG_BYTES - this.bytes;
    const kept = chunk.subarray(0, Math.max(0, available));
    if (kept.length) {
      let offset = 0;
      while (offset < kept.length) {
        const written = writeSync(this.fd, kept, offset, kept.length - offset);
        if (written < 1) throw new ArtifactError('artifact_unavailable');
        offset += written;
      }
      this.hash.update(kept);
      this.bytes += kept.length;
    }
    if (kept.length !== chunk.length) this.overflow = true;
  }

  commit(): { artifact: ArtifactRecord; truncated: boolean } {
    if (this.closed) throw new ArtifactError('invalid_artifact');
    this.closed = true;
    try {
      fsyncSync(this.fd); closeSync(this.fd);
      const artifact = this.records.addArtifact({ id: this.id, runId: this.runId, verificationId: this.verificationId,
        kind: 'verification_log', storageKey: this.key, bytes: this.bytes, hash: this.hash.digest('hex'),
        expiresAt: new Date(Date.now() + RETENTION_MS).toISOString() });
      return { artifact, truncated: this.overflow };
    } catch (error) {
      try { closeSync(this.fd); } catch { /* already closed */ }
      rmSync(path.join(this.root, this.key), { force: true });
      throw error;
    }
  }

  discard(): void {
    if (this.closed) return;
    this.closed = true;
    closeSync(this.fd);
    rmSync(path.join(this.root, this.key), { force: true });
  }
}
