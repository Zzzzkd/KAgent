import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';

export const RECOVERY_DIRECTORY = '.kagent-recovery';
const MAX_RECORDS = 32;
const MAX_TOTAL_BYTES = 48 * 1024 * 1024;
const MAX_RECORD_BYTES = 2 * 1024 * 1024;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class RecoveryError extends Error {
  constructor() { super('无法安全保存原件恢复副本：请检查恢复目录权限、空间或待处理副本数量。'); }
}

/** A write-ahead original, outside the workspace. Never sent to the model or audit.
 * Failed/interrupted writes retain it; successful, synced writes remove it.
 * The quota fails closed rather than deleting a possibly needed original.
 */
export class FileRecoveryStore {
  private queue: Promise<unknown> = Promise.resolve();
  readonly directory: string;
  constructor(directory: string) { this.directory = path.resolve(directory); }

  private async checkDirectory(): Promise<void> {
    const parsed = path.parse(this.directory);
    let current = parsed.root;
    for (const component of this.directory.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, component);
      const stat = await lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new RecoveryError();
    }
    if (path.resolve(await realpath(this.directory)).toLowerCase() !== this.directory.toLowerCase()) throw new RecoveryError();
  }

  prepare(input: { id: string; workspaceRoot: string; relativePath: string; original: Buffer }): Promise<string> {
    const operation = this.queue.then(async () => {
      try {
        if (!uuid.test(input.id) || input.original.length > 1024 * 1024) throw new RecoveryError();
        try { await mkdir(this.directory, { mode: 0o700 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        await this.checkDirectory();
        const names = await readdir(this.directory);
        if (names.length >= MAX_RECORDS) throw new RecoveryError();
        let total = 0;
        for (const name of names) {
          const stat = await lstat(path.join(this.directory, name));
          if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_RECORD_BYTES) throw new RecoveryError();
          total += stat.size;
        }
        const bytes = Buffer.from(JSON.stringify({ version: 1, id: input.id, createdAt: new Date().toISOString(),
          workspaceRoot: input.workspaceRoot, relativePath: input.relativePath,
          sha256: createHash('sha256').update(input.original).digest('hex'), originalBase64: input.original.toString('base64') }), 'utf8');
        if (bytes.length > MAX_RECORD_BYTES || total + bytes.length > MAX_TOTAL_BYTES) throw new RecoveryError();
        await this.checkDirectory();
        const file = path.join(this.directory, `${input.id}.json`);
        const handle = await open(file, 'wx+', 0o600);
        try {
          await handle.writeFile(bytes);
          await handle.sync();
          const verification = Buffer.alloc(bytes.length);
          let offset = 0;
          while (offset < bytes.length) {
            const { bytesRead } = await handle.read(verification, offset, bytes.length - offset, offset);
            if (!bytesRead) throw new RecoveryError();
            offset += bytesRead;
          }
          const stat = await handle.stat();
          if (stat.size !== bytes.length || stat.nlink !== 1 || !bytes.equals(verification)) throw new RecoveryError();
          await this.checkDirectory();
          const named = await lstat(file);
          // Path stats report dev=0 on Windows 11 24H2+ with older libuv; compare it only when both sides report it (see read-only.ts).
          if (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1 || named.size !== stat.size ||
              named.ino !== stat.ino || stat.ino === 0 || (named.dev !== 0 && stat.dev !== 0 && named.dev !== stat.dev)) throw new RecoveryError();
        } finally { await handle.close(); }
        return file;
      } catch { throw new RecoveryError(); }
    });
    this.queue = operation.catch(() => {});
    return operation;
  }

  async remove(id: string): Promise<void> {
    if (!uuid.test(id)) throw new RecoveryError();
    await this.checkDirectory();
    const file = path.join(this.directory, `${id}.json`);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new RecoveryError();
    await unlink(file);
  }
}
