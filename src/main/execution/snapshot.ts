import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Workspace } from '../workspace/workspace';
import type { PermissionService } from '../permissions/permission-service';

export interface SnapshotEntry {
  relativePath: string;
  source: 'project' | 'explicit_untracked';
}
export interface SnapshotFile extends SnapshotEntry { bytes: number; hash: string }
export interface SourceSnapshot {
  root: string; sourceRoot: string; scratchRoot: string;
  files: SnapshotFile[]; manifestHash: string;
}
export class SnapshotError extends Error {
  constructor(readonly code: 'invalid_selection' | 'workspace_changed' | 'source_unavailable') {
    super(code); this.name = 'SnapshotError';
  }
}
export interface SnapshotOptions {
  permissions: PermissionService;
  workspaceRoot: string;
  stagingParent: string;
  entries: SnapshotEntry[];
  signal?: AbortSignal;
  /** Live host authorization for snapshots prepared for an executing run. */
  assertCurrent?: () => Promise<void> | void;
  /** Diagnostic hook; never exposed to the model or renderer. */
  onCopied?: (relativePath: string, attempt: number) => Promise<void> | void;
}

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 5000;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function check(signal?: AbortSignal): void { if (signal?.aborted) throw new SnapshotError('source_unavailable'); }
function safeRelative(relative: string): void {
  if (typeof relative !== 'string' || !relative || relative.length > 1024 ||
    path.isAbsolute(relative) || path.win32.isAbsolute(relative) || relative.includes('\\') ||
    /[<>:"|?*\x00-\x1f]/.test(relative) || /\p{Default_Ignorable_Code_Point}/u.test(relative)) throw new SnapshotError('invalid_selection');
  const parts = relative.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part) ||
    /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) ||
    ['.git', 'node_modules', '.kagent-recovery', '.ssh', '.aws', '.config'].includes(part.toLowerCase()) ||
    /^\.env(?:\.|$)/i.test(part) || /^(id_rsa|id_ed25519|credentials|secret)(?:\.|$)/i.test(part))) throw new SnapshotError('invalid_selection');
}

export function isSafeSnapshotRelative(relative: string): boolean {
  try { safeRelative(relative); return true; }
  catch { return false; }
}

async function readStable(workspace: Workspace, relativePath: string, signal?: AbortSignal,
  assertCurrent?: () => Promise<void> | void): Promise<Buffer> {
  check(signal);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    await assertCurrent?.();
    const target = await workspace.resolve(relativePath);
    const before = await lstat(target, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.ino === 0n || before.size > BigInt(MAX_FILE_BYTES)) throw new SnapshotError('source_unavailable');
    await assertCurrent?.(); check(signal);
    handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.ino === 0n || opened.size !== before.size || opened.ino !== before.ino ||
      opened.mtimeMs !== before.mtimeMs || (opened.dev !== 0n && before.dev !== 0n && opened.dev !== before.dev)) throw new SnapshotError('workspace_changed');
    await assertCurrent?.(); check(signal);
    const bytes = await handle.readFile();
    check(signal);
    const after = await handle.stat({ bigint: true });
    const current = await lstat(await workspace.resolve(relativePath), { bigint: true });
    await assertCurrent?.();
    if (!after.isFile() || !current.isFile() || current.isSymbolicLink() || after.nlink !== 1n || current.nlink !== 1n ||
      after.ino === 0n || current.ino === 0n || after.ino !== opened.ino ||
      BigInt(bytes.length) !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs ||
      after.ctimeMs !== opened.ctimeMs || current.size !== after.size || current.ino !== after.ino ||
      current.mtimeMs !== after.mtimeMs || (after.dev !== 0n && opened.dev !== 0n && after.dev !== opened.dev) ||
      (current.dev !== 0n && after.dev !== 0n && current.dev !== after.dev)) throw new SnapshotError('workspace_changed');
    return bytes;
  } catch (error) {
    if (error instanceof SnapshotError) throw error;
    throw new SnapshotError('source_unavailable');
  } finally { await handle?.close(); }
}

/** Copy selected live workspace bytes, then recheck every source before publishing a manifest. */
export async function createSourceSnapshot(options: SnapshotOptions): Promise<SourceSnapshot> {
  if (!Array.isArray(options.entries) || options.entries.length < 1 || options.entries.length > MAX_FILES) throw new SnapshotError('invalid_selection');
  const entries = options.entries.map(entry => {
    safeRelative(entry.relativePath);
    if (entry.source !== 'project' && entry.source !== 'explicit_untracked') throw new SnapshotError('invalid_selection');
    return { ...entry };
  }).sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'en'));
  const names = new Set<string>();
  for (const entry of entries) {
    const key = entry.relativePath.toLowerCase();
    if (names.has(key)) throw new SnapshotError('invalid_selection');
    names.add(key);
  }
  let workspace: Workspace;
  try {
    check(options.signal); await options.assertCurrent?.();
    workspace = await options.permissions.bindWorkspace(options.workspaceRoot);
    // Reject the complete selection before creating staging or reading any source bytes.
    for (const entry of entries) await workspace.resolve(entry.relativePath);
    await options.assertCurrent?.();
  } catch { throw new SnapshotError('source_unavailable'); }
  const stagingParent = await realpath(options.stagingParent);
  const relativeParent = path.relative(workspace.root, stagingParent);
  if (!relativeParent || (!relativeParent.startsWith('..' + path.sep) && relativeParent !== '..' && !path.isAbsolute(relativeParent))) throw new SnapshotError('invalid_selection');
  for (let attempt = 1; attempt <= 2; attempt++) {
    check(options.signal); await options.assertCurrent?.();
    const root = await mkdtemp(path.join(stagingParent, 'snapshot-'));
    const sourceRoot = path.join(root, 'source');
    const scratchRoot = path.join(root, 'scratch');
    try {
      await mkdir(sourceRoot); await mkdir(scratchRoot);
      let total = 0;
      const files: SnapshotFile[] = [];
      for (const entry of entries) {
        const bytes = await readStable(workspace, entry.relativePath, options.signal, options.assertCurrent);
        total += bytes.length;
        if (total > MAX_TOTAL_BYTES) throw new SnapshotError('source_unavailable');
        const destination = path.join(sourceRoot, ...entry.relativePath.split('/'));
        await mkdir(path.dirname(destination), { recursive: true });
        await writeFile(destination, bytes, { flag: 'wx', mode: 0o400 });
        await chmod(destination, 0o400);
        if (hash(await readFile(destination)) !== hash(bytes)) throw new SnapshotError('workspace_changed');
        files.push({ ...entry, bytes: bytes.length, hash: hash(bytes) });
        await options.onCopied?.(entry.relativePath, attempt);
      }
      for (const file of files) {
        const now = await readStable(workspace, file.relativePath, options.signal, options.assertCurrent);
        if (hash(now) !== file.hash) throw new SnapshotError('workspace_changed');
      }
      const manifestHash = hash(Buffer.from(JSON.stringify(files)));
      return { root, sourceRoot, scratchRoot, files, manifestHash };
    } catch (error) {
      await rm(root, { recursive: true, force: true });
      if (error instanceof SnapshotError && error.code === 'workspace_changed' && attempt === 1) continue;
      throw error;
    }
  }
  throw new SnapshotError('workspace_changed');
}

export async function sourceStillMatches(workspaceRoot: string, snapshot: SourceSnapshot, permissions: PermissionService): Promise<boolean> {
  try {
    const workspace = await permissions.bindWorkspace(workspaceRoot);
    for (const file of snapshot.files) {
      safeRelative(file.relativePath);
      if (hash(await readStable(workspace, file.relativePath)) !== file.hash) return false;
    }
    return true;
  } catch { return false; }
}
