import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { realpath as nativeRealpath } from 'node:fs';
import { assertDirectoryIdentity, captureDirectoryIdentity, captureResourceIdentity, containsPath,
  canonicalPathKey, normalizeAbsolutePath, ResourceResolutionError, safeRelativeParts, type DirectoryIdentity } from '../permissions/resource-resolver';

export type WorkspaceErrorCode = 'INVALID_PATH' | 'OUTSIDE_WORKSPACE' | 'LINK_NOT_ALLOWED' | 'NOT_FOUND' | 'ACCESS_DENIED' | 'NOT_DIRECTORY' | 'NOT_FILE' | 'TOO_LARGE' | 'BINARY_FILE' | 'TIMEOUT' | 'IO_ERROR';

export class WorkspaceError extends Error {
  constructor(public readonly code: WorkspaceErrorCode, message: string) { super(message); this.name = 'WorkspaceError'; }
}

export function asWorkspaceError(error: unknown): WorkspaceError {
  if (error instanceof WorkspaceError) return error;
  if (error instanceof ResourceResolutionError) return new WorkspaceError(error.code, error.message);
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT') return new WorkspaceError('NOT_FOUND', 'Path does not exist');
  if (code === 'EACCES' || code === 'EPERM') return new WorkspaceError('ACCESS_DENIED', 'Access denied');
  if (code === 'ENOTDIR') return new WorkspaceError('NOT_DIRECTORY', 'Not a directory');
  if (code === 'ELOOP') return new WorkspaceError('LINK_NOT_ALLOWED', 'Links are not allowed');
  return new WorkspaceError('IO_ERROR', 'File system operation failed');
}

export const DEFAULT_IGNORED_DIRECTORIES = Object.freeze(['.git', 'node_modules', '.kagent-recovery']);

export interface WorkspaceGuard {
  assertRoot(root: string): Promise<void>;
  assertPath(root: string, target: string): Promise<void>;
  /** Metadata-only listing admission; the caller must fully verify the directory before and after traversal. */
  assertListedPath?(root: string, target: string): Promise<void>;
}

// Keep authority off the public, structurally compatible tool handle.
const bindings = new WeakMap<Workspace, { identity: DirectoryIdentity; guard?: WorkspaceGuard }>();

/**
 * Inspect one immediate entry of an already checked directory. This grants no
 * file read or recursive traversal: those still use resolve(). The listing
 * owner verifies its directory and all ancestors before opening and before
 * returning any results, avoiding the same ancestor walk for every filename.
 */
export async function inspectDirectoryEntry(workspace: Workspace, directory: string, name: string): Promise<string> {
  try {
    const binding = bindings.get(workspace);
    if (!binding) throw new WorkspaceError('ACCESS_DENIED', 'Workspace binding is unavailable');
    const parts = safeRelativeParts(name);
    if (parts.length !== 1 || !containsPath(workspace.root, directory)) throw new WorkspaceError('INVALID_PATH', 'Expected an immediate directory entry');
    const target = path.join(directory, parts[0]);
    const admit = async () => {
      if (binding.guard?.assertListedPath) await binding.guard.assertListedPath(workspace.root, target);
      else { await binding.guard?.assertRoot(workspace.root); await binding.guard?.assertPath(workspace.root, target); }
    };
    await admit();
    const before = await fs.lstat(target, { bigint: true });
    if (before.isSymbolicLink()) throw new WorkspaceError('LINK_NOT_ALLOWED', 'Links are not allowed');
    if (!before.isFile() && !before.isDirectory()) throw new WorkspaceError('NOT_FILE', 'Not an ordinary resource');
    if (before.ino <= 0n || before.dev < 0n) throw new WorkspaceError('IO_ERROR', 'Resource identity is unavailable');
    const actual = process.platform === 'win32'
      ? await new Promise<string>((resolve, reject) => nativeRealpath.native(target, (error, value) => error ? reject(error) : resolve(value)))
      : await fs.realpath(target);
    if (canonicalPathKey(actual) !== canonicalPathKey(target)) throw new WorkspaceError('LINK_NOT_ALLOWED', 'Entry resolves to another location');
    const after = await fs.lstat(target, { bigint: true });
    if (after.isSymbolicLink()) throw new WorkspaceError('LINK_NOT_ALLOWED', 'Links are not allowed');
    if (after.ino !== before.ino || after.dev < 0n || before.dev !== 0n && after.dev !== 0n && before.dev !== after.dev ||
        before.isFile() !== after.isFile() || before.isDirectory() !== after.isDirectory())
      throw new WorkspaceError('IO_ERROR', 'Directory entry changed');
    await admit();
    return target;
  } catch (error) { throw asWorkspaceError(error); }
}

/** A binding is created only from an existing, absolute directory selected by the caller. */
export class Workspace {
  private constructor(public readonly root: string, identity: DirectoryIdentity, guard?: WorkspaceGuard) {
    Object.defineProperty(this, 'root', { writable: false, configurable: false });
    bindings.set(this, { identity, guard });
  }

  static async bind(root: string, guard?: WorkspaceGuard): Promise<Workspace> {
    try {
      const absolute = normalizeAbsolutePath(root);
      if (absolute.split(/[\\/]/).some(p => p.toLowerCase() === '.kagent-recovery')) throw new WorkspaceError('ACCESS_DENIED', 'Recovery data cannot be a workspace');
      await guard?.assertRoot(absolute);
      const identity = await captureDirectoryIdentity(absolute);
      await guard?.assertRoot(absolute);
      return new Workspace(absolute, identity, guard);
    } catch (error) { throw asWorkspaceError(error); }
  }

  /** Only relative, ordinary names are accepted; Windows device/ADS syntax is forbidden on all platforms. */
  async resolve(relative = ''): Promise<string> {
    try {
      const binding = bindings.get(this);
      if (!binding) throw new WorkspaceError('ACCESS_DENIED', 'Workspace binding is unavailable');
      const parts = safeRelativeParts(relative, { allowEmpty: true });
      const target = path.resolve(this.root, ...parts);
      if (!containsPath(this.root, target)) throw new WorkspaceError('OUTSIDE_WORKSPACE', 'Path is outside workspace');
      await binding.guard?.assertRoot(this.root);
      await binding.guard?.assertPath(this.root, target);
      await assertDirectoryIdentity(binding.identity);
      await captureResourceIdentity(target);
      await assertDirectoryIdentity(binding.identity);
      await binding.guard?.assertPath(this.root, target);
      return target;
    } catch (error) { throw asWorkspaceError(error); }
  }
}
