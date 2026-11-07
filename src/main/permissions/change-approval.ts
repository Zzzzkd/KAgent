import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import { FileRecoveryStore, RecoveryError, RECOVERY_DIRECTORY } from './file-recovery';
import { previewPatch, type PatchInput } from './patch-service';
import { applicationWriteLease } from './write-lease';

const MAX_BYTES = 1024 * 1024;
/** Model full-file proposals are smaller than the low-level file validation ceiling. */
export const MAX_MODEL_CHANGE_BYTES = 8192;
export type ChangeOperation = 'create' | 'modify';
export type ChangeStatus = 'pending' | 'applying' | 'approved' | 'rejected' | 'cancelled' | 'conflict' | 'failed';
export interface ChangeRequest {
  workspaceRoot: string;
  relativePath: string;
  operation: ChangeOperation;
  newContent: string;
  description: string;
}
export interface ChangeProposal extends ChangeRequest {
  id: string;
  proposalVersion: string;
  oldContent: string | null;
  originalHash: string | null;
  /** Exact full-file before/after representation; consumers must not interpret it as a unified patch. */
  diff: { before: string | null; after: string };
  status: ChangeStatus;
  error?: string;
  /** Local recovery capsule; UI only, never part of a model tool result. */
  recoveryPath?: string;
}

class Conflict extends Error {}
class Cancelled extends Error {}
function checkCancellation(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Cancelled('Approval cancelled before writing');
}
function digest(value: Buffer): string { return createHash('sha256').update(value).digest('hex'); }
function text(value: Buffer): string {
  if (value.length > MAX_BYTES || value.some(byte => byte <= 0x08 || byte === 0x0b || byte === 0x0c || (byte >= 0x0e && byte <= 0x1f) || byte === 0x7f)) {
    throw new Error('File is binary or exceeds the size limit');
  }
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value); }
  catch { throw new Error('File is not valid UTF-8'); }
}
function validateRequest(request: ChangeRequest): void {
  if (!request || typeof request.workspaceRoot !== 'string' || !path.isAbsolute(request.workspaceRoot) ||
      typeof request.relativePath !== 'string' || !request.relativePath ||
      typeof request.newContent !== 'string' || typeof request.description !== 'string' ||
      !['create', 'modify'].includes(request.operation)) throw new Error('Invalid change request');
  const name = request.relativePath;
  if (path.resolve(request.workspaceRoot).split(/[\\/]/).some(part => part.toLowerCase() === RECOVERY_DIRECTORY)) throw new Error('Invalid or unsafe workspace path');
  // Reject Windows aliases and default-ignorable Unicode that can mislead reviewers.
  // Unicode property escapes are supported by the project's Node 22 runtime on all platforms.
  if (path.isAbsolute(name) || path.win32.isAbsolute(name) || name.includes('\\') || name.includes('\0') ||
      /[<>:"|?*\x00-\x1f]/.test(name) || /\p{Default_Ignorable_Code_Point}/u.test(name) || name.split('/').some(part => !part || part === '.' || part === '..' ||
        part.toLowerCase() === RECOVERY_DIRECTORY || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error('Invalid or unsafe relative path');
  }
  const bytes = Buffer.from(request.newContent, 'utf8');
  if (bytes.length > MAX_BYTES || request.newContent.includes('\0') || text(bytes) !== request.newContent) {
    throw new Error('New content is invalid or too large');
  }
}
function isMissing(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === 'ENOENT'; }

/** Conservatively reject symlinks in the root, its ancestors, and every existing target component. */
async function inspectPath(root: string, relativePath: string): Promise<string> {
  const absoluteRoot = path.resolve(root);
  const parsed = path.parse(absoluteRoot);
  let current = parsed.root;
  for (const component of absoluteRoot.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    const stat = await lstat(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Unsafe workspace path');
  }
  const canonicalRoot = await realpath(absoluteRoot);
  const components = relativePath.split('/');
  current = absoluteRoot;
  for (let i = 0; i < components.length; i++) {
    current = path.join(current, components[i]);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink() || (i < components.length - 1 && !stat.isDirectory()) ||
          (i === components.length - 1 && !stat.isFile())) throw new Error('Unsafe target path');
      const actual = await realpath(current);
      const rel = path.relative(canonicalRoot, actual);
      if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error('Target outside workspace');
    } catch (error) {
      if (i === components.length - 1 && isMissing(error)) continue;
      throw error;
    }
  }
  return current;
}
// These path-based checks narrow the race window; they are not an OS sandbox or an
// atomic, directory-handle-relative open. A concurrent attacker can still race them.
async function verifyOpenFile(handle: import('node:fs/promises').FileHandle, root: string, relativePath: string): Promise<void> {
  const opened = await handle.stat({ bigint: true });
  if (!opened.isFile() || opened.nlink !== 1n || opened.size > BigInt(MAX_BYTES) || opened.ino === 0n) {
    throw new Error('File is not a safe regular file or its identity is unavailable');
  }
  const target = await inspectPath(root, relativePath);
  const current = await lstat(target, { bigint: true });
  // Path stats report dev=0 on Windows 11 24H2+ with older libuv; compare it only when both sides report it (see read-only.ts).
  if (!current.isFile() || current.nlink !== 1n || current.size > BigInt(MAX_BYTES) ||
      current.ino === 0n || current.ino !== opened.ino || current.size !== opened.size ||
      current.mtimeMs !== opened.mtimeMs || (current.dev !== 0n && opened.dev !== 0n && current.dev !== opened.dev)) {
    throw new Error('Target identity changed or is unavailable');
  }
}
async function readRegular(file: string, root: string, relativePath: string, signal?: AbortSignal): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    await verifyOpenFile(handle, root, relativePath);
    checkCancellation(signal);
    const result = await handle.readFile();
    text(result);
    return result;
  } finally { await handle.close(); }
}
async function verifyWritten(handle: import('node:fs/promises').FileHandle, expected: Buffer): Promise<void> {
  const actual = Buffer.alloc(expected.length + 1);
  let read = 0;
  while (read < actual.length) {
    const { bytesRead } = await handle.read(actual, read, actual.length - read, read);
    if (!bytesRead) break;
    read += bytesRead;
  }
  if (read !== expected.length || !actual.subarray(0, read).equals(expected)) throw new Error('Written file differs from approved proposal');
}
function copy(proposal: ChangeProposal): ChangeProposal { return { ...proposal, diff: { ...proposal.diff } }; }

/** Process-local proposals only. The caller must authenticate approval requests and persist audit records. */
export class ChangeApprovalManager {
  private readonly proposals = new Map<string, ChangeProposal>();
  constructor(private readonly recovery?: FileRecoveryStore) {}

  private finish(proposal: ChangeProposal): ChangeProposal {
    const result = copy(proposal);
    this.proposals.delete(proposal.id);
    return result;
  }

  /** Only unclaimed proposals may be discarded by their task owner. */
  discard(id: string): void {
    if (this.proposals.get(id)?.status === 'pending') this.proposals.delete(id);
  }

  async propose(request: ChangeRequest, signal?: AbortSignal): Promise<ChangeProposal> {
    checkCancellation(signal);
    validateRequest(request);
    const normalized = { ...request, workspaceRoot: path.resolve(request.workspaceRoot) };
    const target = await inspectPath(normalized.workspaceRoot, normalized.relativePath);
    let original: Buffer | null = null;
    if (normalized.operation === 'modify') original = await readRegular(target, normalized.workspaceRoot, normalized.relativePath, signal);
    else {
      try { await lstat(target); throw new Conflict('Creation target already exists'); }
      catch (error) { if (!isMissing(error)) throw error; }
    }
    const oldContent = original === null ? null : text(original);
    const proposal: ChangeProposal = {
      ...normalized, id: randomUUID(), oldContent, originalHash: original === null ? null : digest(original),
      proposalVersion: digest(Buffer.from(JSON.stringify({ path: normalized.relativePath,
        operation: normalized.operation, beforeHash: original === null ? null : digest(original),
        afterHash: digest(Buffer.from(normalized.newContent, 'utf8')), description: normalized.description }))),
      diff: { before: oldContent, after: normalized.newContent }, status: 'pending'
    };
    checkCancellation(signal);
    this.proposals.set(proposal.id, proposal);
    return copy(proposal);
  }

  /** Preflight exact fragments against the bytes the caller read; keep the full after image private. */
  async proposePatch(request: Omit<PatchInput, 'path'> & { workspaceRoot: string; relativePath: string }, signal?: AbortSignal): Promise<ChangeProposal> {
    const base: ChangeRequest = { workspaceRoot: request.workspaceRoot, relativePath: request.relativePath,
      operation: 'modify', newContent: '', description: request.description };
    checkCancellation(signal);
    validateRequest(base);
    const target = await inspectPath(path.resolve(request.workspaceRoot), request.relativePath);
    const original = await readRegular(target, request.workspaceRoot, request.relativePath, signal);
    const preview = previewPatch(original, { path: request.relativePath,
      expectedVersion: request.expectedVersion, edits: request.edits, description: request.description });
    const proposal = await this.propose({ ...base, newContent: preview.afterBytes.toString('utf8') }, signal);
    if (proposal.originalHash !== preview.beforeHash) {
      this.discard(proposal.id);
      throw new Error('File changed during patch preflight');
    }
    this.proposals.get(proposal.id)!.proposalVersion = preview.proposalDigest;
    return copy(this.proposals.get(proposal.id)!);
  }

  get(id: string): ChangeProposal | undefined {
    const proposal = this.proposals.get(id);
    return proposal && copy(proposal);
  }

  reject(id: string): ChangeProposal {
    const proposal = this.pending(id);
    proposal.status = 'rejected';
    return this.finish(proposal);
  }

  cancel(id: string): ChangeProposal {
    const proposal = this.pending(id);
    proposal.status = 'cancelled';
    return this.finish(proposal);
  }

  /** Cancellation is best effort before the first mutation; it cannot interrupt or roll back an in-flight write. */
  async approve(id: string, signal?: AbortSignal): Promise<ChangeProposal> {
    const proposal = this.pending(id);
    proposal.status = 'applying'; // claim before the first await, including concurrent reject/approve calls
    let mutationStarted = false;
    let releaseLease: (() => void) | undefined;
    try {
      checkCancellation(signal);
      releaseLease = await applicationWriteLease.acquire(signal);
      checkCancellation(signal);
      const target = await inspectPath(proposal.workspaceRoot, proposal.relativePath);
      if (proposal.operation === 'create') {
        // Exclusive open itself creates the file. Once started, finish the operation even if cancelled.
        // Cancellation and filesystem mutation cannot be made atomic with Node's path-based APIs.
        checkCancellation(signal);
        let handle;
        try { handle = await open(target, 'wx+'); mutationStarted = true; }
        catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') throw new Conflict('Creation target already exists');
          throw error;
        }
        try {
          const bytes = Buffer.from(proposal.newContent, 'utf8');
          await handle.writeFile(bytes);
          await handle.sync();
          await verifyWritten(handle, bytes);
        } finally { await handle.close(); }
      } else {
        let handle;
        try { handle = await open(target, constants.O_RDWR | (constants.O_NOFOLLOW || 0)); }
        catch (error) { if (isMissing(error)) throw new Conflict('Original file no longer exists'); throw error; }
        try {
          const stat = await handle.stat();
          if (!stat.isFile() || stat.nlink > 1 || stat.size > MAX_BYTES) throw new Conflict('Original file is no longer a safe text file');
          const current = await handle.readFile();
          if (digest(current) !== proposal.originalHash) throw new Conflict('Original file changed since proposal');
          if (!this.recovery) throw new RecoveryError();
          proposal.recoveryPath = await this.recovery.prepare({ id: proposal.id, workspaceRoot: proposal.workspaceRoot, relativePath: proposal.relativePath, original: current });
          // Recheck the path immediately before writing; concurrent external mutation can still race this check.
          await inspectPath(proposal.workspaceRoot, proposal.relativePath);
          const now = await lstat(target);
          if (!now.isFile() || now.nlink !== 1 || now.size !== stat.size || now.mtimeMs !== stat.mtimeMs ||
              now.ino !== stat.ino || (now.dev !== 0 && stat.dev !== 0 && now.dev !== stat.dev)) throw new Conflict('Target identity changed');
          const verification = Buffer.alloc(current.length + 1);
          let verified = 0;
          while (verified < verification.length) {
            const { bytesRead } = await handle.read(verification, verified, verification.length - verified, verified);
            if (!bytesRead) break;
            verified += bytesRead;
          }
          if (verified !== current.length || !verification.subarray(0, verified).equals(current)) throw new Conflict('Original file changed while saving recovery');
          const bytes = Buffer.from(proposal.newContent, 'utf8');
          // Last cancellation boundary before the first write or truncate. In-flight I/O cannot be rolled back.
          checkCancellation(signal);
          mutationStarted = true; // A failed write or truncate may already have changed the file.
          let offset = 0;
          while (offset < bytes.length) {
            const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset);
            if (bytesWritten === 0) throw new Error('Unable to write file');
            offset += bytesWritten;
          }
          await handle.truncate(bytes.length);
          await handle.sync();
          await verifyWritten(handle, bytes);
        } finally { await handle.close(); }
      }
      proposal.status = 'approved';
    } catch (error) {
      const cancelledBeforeWrite = error instanceof Cancelled || (signal?.aborted && !mutationStarted);
      proposal.status = cancelledBeforeWrite ? 'cancelled' : error instanceof Conflict ? 'conflict' : 'failed';
      proposal.error = mutationStarted
        ? '写入失败，文件可能已留下部分修改；请检查实际文件状态。'
        : cancelledBeforeWrite ? '审批已取消，未开始写入。'
        : error instanceof Conflict ? '审批冲突，目标文件已变化或不再安全。'
        : error instanceof RecoveryError ? error.message
        : '审批失败，未开始写入。';
    }
    // Retain the original after any write/close failure, including uncertain outcomes.
    // A cleanup failure must not turn a successfully applied change into a failure.
    if (proposal.recoveryPath && (proposal.status === 'approved' || !mutationStarted)) {
      try { await this.recovery!.remove(proposal.id); delete proposal.recoveryPath; } catch { /* Keep for explicit recovery/cleanup. */ }
    }
    releaseLease?.();
    return this.finish(proposal);
  }

  private pending(id: string): ChangeProposal {
    const proposal = this.proposals.get(id);
    if (!proposal || proposal.status !== 'pending') throw new Error('Proposal not found or no longer pending');
    return proposal;
  }
}
