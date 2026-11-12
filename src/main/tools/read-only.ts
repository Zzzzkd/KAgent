import * as fs from 'node:fs/promises';
import { constants, type Dir } from 'node:fs';
import * as path from 'node:path';
import { TextDecoder } from 'node:util';
import { createHash } from 'node:crypto';
import { DEFAULT_IGNORED_DIRECTORIES, Workspace, WorkspaceError, asWorkspaceError, inspectDirectoryEntry } from '../workspace/workspace';

export const LIMITS = Object.freeze({ maxFileBytes: 1024 * 1024, maxResults: 200, maxEntries: 10000, maxSearchMs: 2000, maxQueryLength: 256, maxLineLength: 500 });
export interface FileEntry { path: string; type: 'file' | 'directory' }
// textOffset is the zero-based UTF-16 code-unit offset in the original line.
export interface SearchMatch { path: string; line?: number; text?: string; textTruncated?: boolean; textOffset?: number; matchTruncated?: boolean }
export interface BoundedResult<T> { results: T[]; truncated: boolean; reason?: 'result_limit' | 'entry_limit' | 'time_limit' }
export interface OperationOptions { signal?: AbortSignal; deadline?: number }

/** Cancellation and deadlines are cooperative: an in-flight OS call is not interrupted. */
function checkpoint(options: OperationOptions): void {
  if (options.signal?.aborted) { const error = new Error('Operation cancelled'); error.name = 'AbortError'; throw error; }
  if (options.deadline !== undefined && Date.now() >= options.deadline) throw new WorkspaceError('TIMEOUT', 'Operation timed out');
}
function operationError(error: unknown, options: OperationOptions): Error {
  // Live scope guards may reject concurrently with stop; preserve cancellation
  // when the caller's signal has already ended the operation.
  if (options.signal?.aborted) checkpoint(options);
  return error instanceof Error && error.name === 'AbortError' ? error : asWorkspaceError(error);
}

function validateLimit(n: number | undefined, max: number): number {
  if (n === undefined) return max;
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new WorkspaceError('INVALID_PATH', 'Invalid limit');
  return n;
}
function ignored(name: string): boolean { return DEFAULT_IGNORED_DIRECTORIES.some(x => x.toLowerCase() === name.toLowerCase()); }
function relativePath(root: string, target: string): string { return path.relative(root, target).split(path.sep).join('/'); }

type DirectorySnapshot = { relative: string; target: string; dev: bigint; ino: bigint };

// fs.Dir does not expose a portable handle for fstat. Path snapshots are a best-effort
// check, not an atomic directory-handle-relative traversal or an OS sandbox.
async function verifyDirectory(workspace: Workspace, snapshot: DirectorySnapshot, options: OperationOptions = {}): Promise<void> {
  checkpoint(options);
  const target = await workspace.resolve(snapshot.relative);
  checkpoint(options);
  const stat = await fs.lstat(target, { bigint: true });
  checkpoint(options);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino <= 0n || stat.dev < 0n ||
      stat.dev !== 0n && snapshot.dev !== 0n && stat.dev !== snapshot.dev || stat.ino !== snapshot.ino) {
    throw new WorkspaceError('IO_ERROR', 'Directory changed during traversal');
  }
}

async function openDirectory(workspace: Workspace, relative: string, options: OperationOptions): Promise<{ dir: Dir; snapshot: DirectorySnapshot }> {
  checkpoint(options);
  const target = await workspace.resolve(relative);
  checkpoint(options);
  const stat = await fs.lstat(target, { bigint: true });
  checkpoint(options);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new WorkspaceError('NOT_DIRECTORY', 'Not a directory');
  if (stat.ino <= 0n || stat.dev < 0n) throw new WorkspaceError('IO_ERROR', 'Directory identity is unavailable');
  const snapshot = { relative, target, dev: stat.dev, ino: stat.ino };
  const dir = await fs.opendir(target);
  try { checkpoint(options); await verifyDirectory(workspace, snapshot, options); checkpoint(options); }
  catch (error) { await dir.close(); throw error; }
  return { dir, snapshot };
}

/** Lists immediate children. Links, special files and ignored directories are omitted. */
export async function listFiles(workspace: Workspace, directory = '', limit?: number, options: OperationOptions = {}): Promise<BoundedResult<FileEntry>> {
  const max = validateLimit(limit, LIMITS.maxResults);
  try {
    const { dir, snapshot } = await openDirectory(workspace, directory, options);
    const results: FileEntry[] = [];
    let scanned = 0;
    let reason: BoundedResult<FileEntry>['reason'];
    for await (const entry of dir) {
      checkpoint(options);
      if (++scanned > LIMITS.maxEntries) { reason = 'entry_limit'; break; }
      if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory()) || (entry.isDirectory() && ignored(entry.name))) continue;
      const relative = relativePath(workspace.root, path.join(snapshot.target, entry.name));
      try { await inspectDirectoryEntry(workspace, snapshot.target, entry.name); }
      catch (error) { if (error instanceof WorkspaceError && error.code === 'ACCESS_DENIED') continue; throw error; }
      if (results.length === max) { reason = 'result_limit'; break; }
      results.push({ path: relative, type: entry.isDirectory() ? 'directory' : 'file' });
    }
    await verifyDirectory(workspace, snapshot, options);
    checkpoint(options);
    return reason ? { results, truncated: true, reason } : { results, truncated: false };
  } catch (error) { throw operationError(error, options); }
}

/** Reads bounded, valid UTF-8 text only. Never follows a final symlink where O_NOFOLLOW is supported. */
export async function readFile(workspace: Workspace, file: string, options: OperationOptions = {}): Promise<string> {
  let handle: fs.FileHandle | undefined;
  try {
    checkpoint(options);
    const target = await workspace.resolve(file);
    checkpoint(options);
    const before = await fs.lstat(target);
    checkpoint(options);
    if (!before.isFile()) throw new WorkspaceError('NOT_FILE', 'Not a regular file');
    if (before.nlink !== 1) throw new WorkspaceError('LINK_NOT_ALLOWED', 'Hard-linked files are not allowed');
    if (before.size > LIMITS.maxFileBytes) throw new WorkspaceError('TOO_LARGE', 'File exceeds size limit');
    handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    checkpoint(options);
    const opened = await handle.stat();
    checkpoint(options);
    // Windows 11 24H2+ fast path stats report dev=0 on older libuv (Node 22.12-22.16) while
    // handle stats report the volume serial, so dev is compared only when both sides report
    // it; ino, size and mtime stay the cross-API identity, ctime is not compared cross-API.
    const devComparable = before.dev !== 0 && opened.dev !== 0;
    if (!opened.isFile() || opened.size !== before.size || opened.mtimeMs !== before.mtimeMs ||
        before.ino !== opened.ino || (devComparable && opened.dev !== before.dev)) throw new WorkspaceError('IO_ERROR', 'File changed during open');
    if (opened.nlink !== 1) throw new WorkspaceError('LINK_NOT_ALLOWED', 'Hard-linked files are not allowed');
    if (opened.size > LIMITS.maxFileBytes) throw new WorkspaceError('TOO_LARGE', 'File exceeds size limit');
    const buffer = Buffer.alloc(LIMITS.maxFileBytes + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      checkpoint(options);
      await workspace.resolve(file);
      checkpoint(options);
      const result = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
      checkpoint(options);
      await workspace.resolve(file);
      if (!result.bytesRead) break;
      bytes += result.bytesRead;
    }
    if (bytes > LIMITS.maxFileBytes) throw new WorkspaceError('TOO_LARGE', 'File exceeds size limit');
    const data = buffer.subarray(0, bytes);
    if (data.includes(0)) throw new WorkspaceError('BINARY_FILE', 'Binary file is not supported');
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data); }
    catch { throw new WorkspaceError('BINARY_FILE', 'File is not valid UTF-8 text'); }
    if (/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw new WorkspaceError('BINARY_FILE', 'Binary control characters are not supported');
    checkpoint(options);
    const after = await handle.stat();
    checkpoint(options);
    if (after.nlink !== 1) throw new WorkspaceError('LINK_NOT_ALLOWED', 'Hard-linked files are not allowed');
    // Metadata checks detect common changes but do not create an atomic snapshot.
    if (!after.isFile() || after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size || after.size !== bytes || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) {
      throw new WorkspaceError('IO_ERROR', 'File changed during read');
    }
    const checkedTarget = await workspace.resolve(file);
    checkpoint(options);
    const current = await fs.lstat(checkedTarget);
    checkpoint(options);
    if (current.nlink !== 1) throw new WorkspaceError('LINK_NOT_ALLOWED', 'Hard-linked files are not allowed');
    const currentDevComparable = current.dev !== 0 && opened.dev !== 0;
    if (!current.isFile() || current.isSymbolicLink() || current.size !== after.size || current.mtimeMs !== after.mtimeMs ||
        current.ino !== opened.ino || (currentDevComparable && current.dev !== opened.dev)) {
      throw new WorkspaceError('IO_ERROR', 'File path or content changed during read');
    }
    await handle.close();
    handle = undefined;
    await workspace.resolve(file);
    checkpoint(options);
    return text;
  } catch (error) { throw operationError(error, options); }
  finally { await handle?.close(); }
}

export interface ReadFileChunkOptions extends OperationOptions {
  /** Zero-based Unicode code point offset, including any BOM. */
  offset?: number;
  /** Number of code points, between 1 and 8192; defaults to 4096. */
  limit?: number;
  /** Lowercase hex SHA-256 digest from a preceding chunk. */
  expectedVersion?: string;
}
export interface FileChunk { content: string; offset: number; nextOffset: number | null; truncated: boolean; version: string }
export class FileVersionMismatchError extends Error {
  readonly code = 'VERSION_MISMATCH';
  constructor() { super('File version does not match expected version'); this.name = 'FileVersionMismatchError'; }
}

/** Reads the existing bounded UTF-8 file fully before slicing; not a streaming API. */
export async function readFileChunk(workspace: Workspace, file: string, options: ReadFileChunkOptions = {}): Promise<FileChunk> {
  checkpoint(options);
  const offset = options.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) throw new WorkspaceError('INVALID_PATH', 'Invalid chunk offset');
  const limit = options.limit ?? 4096;
  validateLimit(limit, 8192);
  if (options.expectedVersion !== undefined && (typeof options.expectedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(options.expectedVersion))) throw new WorkspaceError('INVALID_PATH', 'Invalid expected version');
  const text = await readFile(workspace, file, options);
  checkpoint(options);
  const version = createHash('sha256').update(text, 'utf8').digest('hex');
  checkpoint(options);
  if (options.expectedVersion !== undefined && options.expectedVersion !== version) throw new FileVersionMismatchError();
  // Iterate by code point without splitting surrogate pairs; keep cancellation cooperative.
  let index = 0, start = text.length, end = text.length;
  for (let pos = 0; pos < text.length;) {
    if ((index & 1023) === 0) checkpoint(options);
    if (index === offset) start = pos;
    if (index === offset + limit) { end = pos; break; }
    const code = text.codePointAt(pos)!;
    pos += code > 0xffff ? 2 : 1;
    index++;
  }
  checkpoint(options);
  if (offset > index && end === text.length) throw new WorkspaceError('INVALID_PATH', 'Chunk offset exceeds file length');
  const truncated = end < text.length;
  return { content: text.slice(start, end), offset, nextOffset: truncated ? offset + limit : null, truncated, version };
}

/** Literal case-insensitive file-name or line search; partial traversal is explicitly marked. */
export async function searchFiles(workspace: Workspace, options: { query: string; mode: 'name' | 'text'; directory?: string; limit?: number; timeoutMs?: number } & OperationOptions): Promise<BoundedResult<SearchMatch>> {
  if (!options || typeof options.query !== 'string' || !options.query.length || options.query.length > LIMITS.maxQueryLength || (options.mode !== 'name' && options.mode !== 'text')) throw new WorkspaceError('INVALID_PATH', 'Invalid search options');
  const max = validateLimit(options.limit, LIMITS.maxResults);
  const timeout = validateLimit(options.timeoutMs, LIMITS.maxSearchMs);
  const control: OperationOptions = { signal: options.signal, deadline: Math.min(options.deadline ?? Infinity, Date.now() + timeout) };
  const results: SearchMatch[] = [];
  const queue = [options.directory ?? ''];
  const needle = options.query.toLowerCase();
  let scanned = 0;
  const snapshots: DirectorySnapshot[] = [];
  const finish = async (reason?: BoundedResult<SearchMatch>['reason']): Promise<BoundedResult<SearchMatch>> => {
    checkpoint(control);
    for (const snapshot of snapshots) await verifyDirectory(workspace, snapshot, control);
    checkpoint(control);
    return reason ? { results, truncated: true, reason } : { results, truncated: false };
  };
  try {
    let reason: BoundedResult<SearchMatch>['reason'];
    while (queue.length && !reason) {
      checkpoint(control);
      const { dir, snapshot } = await openDirectory(workspace, queue.pop()!, control);
      snapshots.push(snapshot);
      const target = snapshot.target;
      for await (const entry of dir) {
        checkpoint(control);
        if (++scanned > LIMITS.maxEntries) { reason = 'entry_limit'; break; }
        if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile()) || entry.isDirectory() && ignored(entry.name)) continue;
        const relative = relativePath(workspace.root, path.join(target, entry.name));
        try { await inspectDirectoryEntry(workspace, target, entry.name); }
        catch (error) { if (error instanceof WorkspaceError && error.code === 'ACCESS_DENIED') continue; throw error; }
        if (entry.isDirectory()) { if (!ignored(entry.name)) queue.push(relative); continue; }
        if (!entry.isFile()) continue;
        if (options.mode === 'name') {
          if (!entry.name.toLowerCase().includes(needle)) continue;
          if (results.length === max) { reason = 'result_limit'; break; }
          results.push({ path: relative });
        } else {
          let text: string;
          try { text = await readFile(workspace, relative, control); }
          catch (error) {
            checkpoint(control);
            // Binary/large files are intentionally excluded; access and race errors are not hidden.
            if (error instanceof WorkspaceError && (error.code === 'BINARY_FILE' || error.code === 'TOO_LARGE' || error.code === 'LINK_NOT_ALLOWED' || error.code === 'NOT_FILE')) continue;
            throw error;
          }
          checkpoint(control);
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            checkpoint(control);
            const line = lines[i];
            const folded = line.toLowerCase();
            const match = folded.indexOf(needle);
            if (match < 0) continue;
            if (results.length === max) { reason = 'result_limit'; break; }
            if (line.length <= LIMITS.maxLineLength) {
              results.push({ path: relative, line: i + 1, text: line });
            } else {
              // Lowercasing can expand characters (e.g. İ); map folded offsets back
              // to original UTF-16 offsets so the excerpt contains the actual match.
              let foldedOffset = 0, start = 0, end = 0;
              for (const character of line) {
                checkpoint(control);
                const next = foldedOffset + character.toLowerCase().length;
                if (next <= match) start += character.length;
                if (foldedOffset < match + needle.length) end += character.length;
                else break;
                foldedOffset = next;
              }
              let offset = Math.max(0, start - Math.max(0, Math.floor((LIMITS.maxLineLength - (end - start)) / 2)));
              offset = Math.min(offset, Math.max(0, line.length - LIMITS.maxLineLength));
              // Do not split a UTF-16 surrogate pair at either excerpt edge.
              if (offset > 0 && /[\uDC00-\uDFFF]/.test(line[offset]) && /[\uD800-\uDBFF]/.test(line[offset - 1])) offset--;
              let excerptEnd = Math.min(line.length, offset + LIMITS.maxLineLength);
              if (excerptEnd < line.length && /[\uD800-\uDBFF]/.test(line[excerptEnd - 1]) && /[\uDC00-\uDFFF]/.test(line[excerptEnd])) excerptEnd--;
              results.push({ path: relative, line: i + 1, text: line.slice(offset, excerptEnd), textTruncated: true, textOffset: offset, ...(start < offset || end > excerptEnd ? { matchTruncated: true } : {}) });
            }
          }
          if (reason) break;
        }
      }
    }
    return await finish(reason);
  } catch (error) { throw operationError(error, control); }
}
