import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import { FileRecoveryStore, RecoveryError, RECOVERY_DIRECTORY } from './file-recovery';
import { previewPatch, type PatchInput } from './patch-service';
import { applicationWriteLease } from './write-lease';
import type { ExactFileReservation, ExactFileToken, PermissionService } from './permission-service';
import { assertDirectoryIdentity, canonicalPathKey, captureDirectoryIdentity, type DirectoryIdentity } from './resource-resolver';
import type { ResourceFileIdentity } from '../storage/resource-store';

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
/** A host-owned, live policy/scope check; never included in a proposal or persisted DTO. */
export interface ChangeAuthorization {
  assertCurrent(): Promise<void>;
  /** Opaque and process-local; never included in a proposal or renderer DTO. */
  readonly exactFile?: ExactFileToken;
}
interface BoundChangeAuthorization extends ChangeAuthorization { readonly exactReservation?: ExactFileReservation }
interface ProposalBoundary {
  authorization: BoundChangeAuthorization;
  root: DirectoryIdentity;
  parent: DirectoryIdentity;
  original?: FileIdentity;
}
interface FileIdentity { ino: bigint; dev: bigint }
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
  /** Host-only write receipt from the verified open handle; never a path-based recapture. */
  writtenIdentity?: ResourceFileIdentity;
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
function sameFileIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return typeof left.ino === 'bigint' && typeof right.ino === 'bigint' && left.ino > 0n && right.ino > 0n &&
    typeof left.dev === 'bigint' && typeof right.dev === 'bigint' && left.dev >= 0n && right.dev >= 0n && left.ino === right.ino &&
    (left.dev === 0n || right.dev === 0n || left.dev === right.dev);
}
async function verifyOpenFile(handle: import('node:fs/promises').FileHandle, root: string, relativePath: string): Promise<BigIntStats> {
  const opened = await handle.stat({ bigint: true });
  if (!opened.isFile() || opened.nlink !== 1n || opened.size > BigInt(MAX_BYTES) || !sameFileIdentity(opened, opened)) {
    throw new Conflict('File is not a safe regular file or its identity is unavailable');
  }
  const target = await inspectPath(root, relativePath);
  const current = await lstat(target, { bigint: true });
  // Path stats report dev=0 on Windows 11 24H2+ with older libuv; compare it only when both sides report it (see read-only.ts).
  if (!current.isFile() || current.nlink !== 1n || current.size > BigInt(MAX_BYTES) ||
      !sameFileIdentity(current, opened) || current.size !== opened.size || current.mtimeMs !== opened.mtimeMs) {
    throw new Conflict('Target identity changed or is unavailable');
  }
  return opened;
}
async function boundedFileRead(handle: import('node:fs/promises').FileHandle, beforeRead: () => Promise<void>, signal?: AbortSignal): Promise<Buffer> {
  const bytes = Buffer.alloc(MAX_BYTES + 1);
  let length = 0;
  while (length < bytes.length) {
    await beforeRead();
    checkCancellation(signal);
    const result = await handle.read(bytes, length, bytes.length - length, length);
    if (!result.bytesRead) break;
    length += result.bytesRead;
  }
  if (length > MAX_BYTES) throw new Error('File exceeds the size limit');
  return bytes.subarray(0, length);
}
async function readRegular(file: string, root: string, relativePath: string, beforeRead: () => Promise<void>, signal?: AbortSignal, bounded = false): Promise<{ bytes: Buffer; identity: FileIdentity }> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const identity = await verifyOpenFile(handle, root, relativePath);
    await beforeRead();
    checkCancellation(signal);
    const result = bounded ? await boundedFileRead(handle, beforeRead, signal) : await handle.readFile();
    text(result);
    const after = await verifyOpenFile(handle, root, relativePath);
    if (!sameFileIdentity(identity, after) || bounded && (identity.size !== after.size || identity.mtimeNs !== after.mtimeNs || identity.ctimeNs !== after.ctimeNs))
      throw new Error('Target identity changed while reading');
    return { bytes: result, identity: { ino: identity.ino, dev: identity.dev } };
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
function writeIdentity(target: string, stat: BigIntStats): ResourceFileIdentity {
  return { canonicalPath: path.resolve(target), rootKey: canonicalPathKey(path.parse(target).root),
    ino: stat.ino.toString(), dev: stat.dev.toString(), size: stat.size.toString(), mtimeNs: stat.mtimeNs.toString() };
}
function copy(proposal: ChangeProposal): ChangeProposal {
  return { ...proposal, diff: { ...proposal.diff }, ...(proposal.writtenIdentity && { writtenIdentity: { ...proposal.writtenIdentity } }) };
}

/** Process-local proposals only. The caller must authenticate approval requests and persist audit records. */
export class ChangeApprovalManager {
  private readonly proposals = new Map<string, ChangeProposal>();
  private readonly boundaries = new Map<string, ProposalBoundary>();
  constructor(private readonly recovery: FileRecoveryStore | undefined, private readonly permissions: PermissionService) {}

  private finish(proposal: ChangeProposal): ChangeProposal {
    const result = copy(proposal);
    this.releaseAuthorization(this.boundaries.get(proposal.id)?.authorization);
    this.proposals.delete(proposal.id);
    this.boundaries.delete(proposal.id);
    return result;
  }

  /** Only unclaimed proposals may be discarded by their task owner. */
  discard(id: string): void {
    if (this.proposals.get(id)?.status === 'pending') {
      this.releaseAuthorization(this.boundaries.get(id)?.authorization);
      this.proposals.delete(id);
      this.boundaries.delete(id);
    }
  }

  private bindAuthorization(authorization: ChangeAuthorization, request?: ChangeRequest): BoundChangeAuthorization {
    if (!authorization || typeof authorization.assertCurrent !== 'function') throw new Error('A host authorization is required');
    if (authorization.exactFile !== undefined) {
      if (!request) throw new Error('Exact-file authority supports full-file proposals only');
      const exactReservation = this.permissions.reserveExactFile(authorization.exactFile, request.workspaceRoot, request.relativePath, request.operation);
      return Object.freeze({ assertCurrent: authorization.assertCurrent.bind(authorization), exactReservation });
    }
    return Object.freeze({ assertCurrent: authorization.assertCurrent.bind(authorization) });
  }

  private releaseAuthorization(authorization?: BoundChangeAuthorization): void {
    if (authorization?.exactReservation) this.permissions.releaseExactFile(authorization.exactReservation);
  }

  private async assertDirectories(boundary: ProposalBoundary): Promise<void> {
    try {
      await assertDirectoryIdentity(boundary.root);
      await assertDirectoryIdentity(boundary.parent);
    } catch { throw new Conflict('Directory identity changed or is unavailable'); }
  }

  private async assertAccess(request: ChangeRequest, authorization: BoundChangeAuthorization, operation: 'read' | ChangeOperation): Promise<void> {
    try {
      if (authorization.exactReservation) await this.permissions.assertExactFile(authorization.exactReservation, request.workspaceRoot, request.relativePath, operation);
      else await this.permissions.assertFileAccess(request.workspaceRoot, request.relativePath, operation);
    }
    catch (error) {
      if ((error as { code?: string }).code === 'NOT_FOUND' && request.operation === 'modify') throw new Conflict('Original file no longer exists');
      if (operation === 'create' && error instanceof Error && error.message === 'Create requires an absent target') throw new Conflict('Creation target already exists');
      throw error;
    }
    await authorization.assertCurrent();
  }

  private async assertBoundary(proposal: ChangeRequest, boundary: ProposalBoundary, operation: 'read' | ChangeOperation = proposal.operation): Promise<void> {
    await this.assertDirectories(boundary);
    await this.assertAccess(proposal, boundary.authorization, operation);
  }

  async propose(request: ChangeRequest, authorization: ChangeAuthorization, signal?: AbortSignal): Promise<ChangeProposal> {
    checkCancellation(signal);
    validateRequest(request);
    const normalized: ChangeRequest = { workspaceRoot: path.resolve(request.workspaceRoot), relativePath: request.relativePath,
      operation: request.operation, newContent: request.newContent, description: request.description };
    const boundAuthorization = this.bindAuthorization(authorization, normalized);
    try { return await this.prepare(normalized, boundAuthorization, signal); }
    catch (error) { this.releaseAuthorization(boundAuthorization); throw error; }
  }

  private async prepare(normalized: ChangeRequest, boundAuthorization: BoundChangeAuthorization, signal?: AbortSignal): Promise<ChangeProposal> {
    await this.assertAccess(normalized, boundAuthorization, normalized.operation);
    const target = await inspectPath(normalized.workspaceRoot, normalized.relativePath);
    const boundary: ProposalBoundary = { authorization: boundAuthorization,
      root: await captureDirectoryIdentity(normalized.workspaceRoot), parent: await captureDirectoryIdentity(path.dirname(target)) };
    let original: Buffer | null = null;
    if (normalized.operation === 'modify') {
      const read = await readRegular(target, normalized.workspaceRoot, normalized.relativePath,
        () => this.assertBoundary(normalized, boundary, 'read'), signal, !!boundAuthorization.exactReservation);
      original = read.bytes;
      boundary.original = read.identity;
    }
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
    await this.assertBoundary(normalized, boundary);
    checkCancellation(signal);
    this.proposals.set(proposal.id, proposal);
    this.boundaries.set(proposal.id, boundary);
    return copy(proposal);
  }

  /** Preflight exact fragments against the bytes the caller read; keep the full after image private. */
  async proposePatch(request: Omit<PatchInput, 'path'> & { workspaceRoot: string; relativePath: string }, authorization: ChangeAuthorization, signal?: AbortSignal): Promise<ChangeProposal> {
    const base: ChangeRequest = { workspaceRoot: request.workspaceRoot, relativePath: request.relativePath,
      operation: 'modify', newContent: '', description: request.description };
    checkCancellation(signal);
    validateRequest(base);
    const boundAuthorization = this.bindAuthorization(authorization);
    await this.assertAccess(base, boundAuthorization, 'modify');
    const target = await inspectPath(path.resolve(request.workspaceRoot), request.relativePath);
    const boundary: ProposalBoundary = { authorization: boundAuthorization,
      root: await captureDirectoryIdentity(request.workspaceRoot), parent: await captureDirectoryIdentity(path.dirname(target)) };
    const original = await readRegular(target, request.workspaceRoot, request.relativePath,
      () => this.assertBoundary(base, boundary, 'read'), signal);
    const preview = previewPatch(original.bytes, { path: request.relativePath,
      expectedVersion: request.expectedVersion, edits: request.edits, description: request.description });
    await this.assertBoundary(base, boundary);
    const proposal = await this.propose({ ...base, newContent: preview.afterBytes.toString('utf8') }, boundAuthorization, signal);
    const proposedBoundary = this.boundaries.get(proposal.id)!;
    try { await this.assertBoundary(base, boundary); }
    catch (error) { this.discard(proposal.id); throw error; }
    if (proposal.originalHash !== preview.beforeHash || !proposedBoundary.original || !sameFileIdentity(original.identity, proposedBoundary.original)) {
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
    const boundary = this.boundaries.get(id);
    if (!boundary) throw new Error('Proposal authorization not found');
    proposal.status = 'applying'; // claim before the first await, including concurrent reject/approve calls
    let mutationStarted = false;
    let writtenIdentity: ResourceFileIdentity | undefined;
    let releaseLease: (() => void) | undefined;
    try {
      checkCancellation(signal);
      releaseLease = await applicationWriteLease.acquire(signal);
      checkCancellation(signal);
      await this.assertBoundary(proposal, boundary);
      const target = await inspectPath(proposal.workspaceRoot, proposal.relativePath);
      if (proposal.operation === 'create') {
        // Exclusive open itself creates the file. Once started, finish the operation even if cancelled.
        // Cancellation and filesystem mutation cannot be made atomic with Node's path-based APIs.
        await this.assertBoundary(proposal, boundary);
        checkCancellation(signal);
        let handle;
        try { handle = await open(target, 'wx+'); mutationStarted = true; }
        catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') throw new Conflict('Creation target already exists');
          throw error;
        }
        try {
          await this.assertDirectories(boundary);
          await verifyOpenFile(handle, proposal.workspaceRoot, proposal.relativePath);
          const bytes = Buffer.from(proposal.newContent, 'utf8');
          await handle.writeFile(bytes);
          await handle.sync();
          await verifyWritten(handle, bytes);
          await this.assertDirectories(boundary);
          writtenIdentity = writeIdentity(target, await verifyOpenFile(handle, proposal.workspaceRoot, proposal.relativePath));
        } finally { await handle.close(); }
      } else {
        let handle;
        try { handle = await open(target, constants.O_RDWR | (constants.O_NOFOLLOW || 0)); }
        catch (error) { if (isMissing(error)) throw new Conflict('Original file no longer exists'); throw error; }
        try {
          const stat = await verifyOpenFile(handle, proposal.workspaceRoot, proposal.relativePath);
          if (!boundary.original || !sameFileIdentity(stat, boundary.original)) throw new Conflict('Original file identity changed since proposal');
          await this.assertBoundary(proposal, boundary, 'read');
          checkCancellation(signal);
          const current = boundary.authorization.exactReservation
            ? await boundedFileRead(handle, () => this.assertBoundary(proposal, boundary, 'read'), signal)
            : await handle.readFile();
          if (digest(current) !== proposal.originalHash) throw new Conflict('Original file changed since proposal');
          if (!this.recovery) throw new RecoveryError();
          proposal.recoveryPath = await this.recovery.prepare({ id: proposal.id, workspaceRoot: proposal.workspaceRoot, relativePath: proposal.relativePath, original: current });
          // Recheck the path immediately before writing; concurrent external mutation can still race this check.
          await this.assertBoundary(proposal, boundary);
          const now = await verifyOpenFile(handle, proposal.workspaceRoot, proposal.relativePath);
          if (!sameFileIdentity(now, stat) || now.size !== stat.size || now.mtimeMs !== stat.mtimeMs) throw new Conflict('Target identity changed');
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
          await this.assertBoundary(proposal, boundary);
          const final = await verifyOpenFile(handle, proposal.workspaceRoot, proposal.relativePath);
          if (!sameFileIdentity(final, stat) || final.size !== stat.size || final.mtimeMs !== stat.mtimeMs) throw new Conflict('Target identity changed');
          await boundary.authorization.assertCurrent();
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
          await this.assertDirectories(boundary);
          const written = await verifyOpenFile(handle, proposal.workspaceRoot, proposal.relativePath);
          if (!sameFileIdentity(written, boundary.original)) throw new Conflict('Written file identity changed');
          writtenIdentity = writeIdentity(target, written);
        } finally { await handle.close(); }
      }
      proposal.writtenIdentity = writtenIdentity;
      proposal.status = 'approved';
    } catch (error) {
      const cancelledBeforeWrite = error instanceof Cancelled || (signal?.aborted && !mutationStarted);
      proposal.status = cancelledBeforeWrite ? 'cancelled' : error instanceof Conflict && !mutationStarted ? 'conflict' : 'failed';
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
