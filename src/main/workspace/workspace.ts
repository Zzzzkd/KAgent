import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export type WorkspaceErrorCode = 'INVALID_PATH' | 'OUTSIDE_WORKSPACE' | 'LINK_NOT_ALLOWED' | 'NOT_FOUND' | 'ACCESS_DENIED' | 'NOT_DIRECTORY' | 'NOT_FILE' | 'TOO_LARGE' | 'BINARY_FILE' | 'TIMEOUT' | 'IO_ERROR';

export class WorkspaceError extends Error {
  constructor(public readonly code: WorkspaceErrorCode, message: string) { super(message); this.name = 'WorkspaceError'; }
}

export function asWorkspaceError(error: unknown): WorkspaceError {
  if (error instanceof WorkspaceError) return error;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT') return new WorkspaceError('NOT_FOUND', 'Path does not exist');
  if (code === 'EACCES' || code === 'EPERM') return new WorkspaceError('ACCESS_DENIED', 'Access denied');
  if (code === 'ENOTDIR') return new WorkspaceError('NOT_DIRECTORY', 'Not a directory');
  if (code === 'ELOOP') return new WorkspaceError('LINK_NOT_ALLOWED', 'Links are not allowed');
  return new WorkspaceError('IO_ERROR', 'File system operation failed');
}

export const DEFAULT_IGNORED_DIRECTORIES = Object.freeze(['.git', 'node_modules', '.kagent-recovery']);

/** A binding is created only from an existing, absolute directory selected by the caller. */
export class Workspace {
  private constructor(public readonly root: string) {}

  static async bind(root: string): Promise<Workspace> {
    try {
      if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')) throw new WorkspaceError('INVALID_PATH', 'Workspace must be an absolute path');
      const absolute = path.resolve(root);
      if (absolute.split(/[\\/]/).some(p => p.toLowerCase() === '.kagent-recovery')) throw new WorkspaceError('ACCESS_DENIED', 'Recovery data cannot be a workspace');
      await checkComponents(absolute);
      const stat = await fs.lstat(absolute);
      if (!stat.isDirectory()) throw new WorkspaceError('NOT_DIRECTORY', 'Workspace is not a directory');
      const real = await fs.realpath(absolute);
      if (!samePath(real, absolute)) throw new WorkspaceError('LINK_NOT_ALLOWED', 'Workspace resolves to another path');
      return new Workspace(absolute);
    } catch (error) { throw asWorkspaceError(error); }
  }

  /** Only relative, ordinary names are accepted; Windows device/ADS syntax is forbidden on all platforms. */
  async resolve(relative = ''): Promise<string> {
    try {
      if (typeof relative !== 'string' || relative.includes('\0') || path.isAbsolute(relative) || path.win32.isAbsolute(relative) || relative.includes(':')) throw new WorkspaceError('INVALID_PATH', 'Expected a workspace-relative path');
      const parts = relative.split(/[\\/]/).filter(Boolean);
      if (parts.some(p => p.toLowerCase() === '.kagent-recovery')) throw new WorkspaceError('ACCESS_DENIED', 'Recovery data is not available to file tools');
      if (parts.some(p => p === '..')) throw new WorkspaceError('OUTSIDE_WORKSPACE', 'Parent traversal is not allowed');
      if (parts.some(p => p !== '.' && (/[. ]$/.test(p) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(p)))) throw new WorkspaceError('INVALID_PATH', 'Unsafe path component');
      const target = path.resolve(this.root, ...parts);
      const rel = path.relative(this.root, target);
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new WorkspaceError('OUTSIDE_WORKSPACE', 'Path is outside workspace');
      await checkComponents(target);
      const real = await fs.realpath(target);
      if (!samePath(target, real)) throw new WorkspaceError('LINK_NOT_ALLOWED', 'Path resolves to another target');
      return target;
    } catch (error) { throw asWorkspaceError(error); }
  }
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
}

async function checkComponents(target: string): Promise<void> {
  const parsed = path.parse(target);
  let current = parsed.root;
  // lstat catches Node-visible symlinks/junctions, including ancestors of the selected root.
  for (const part of target.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink()) throw new WorkspaceError('LINK_NOT_ALLOWED', 'Links and junctions are not allowed');
  }
}
