import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Workspace } from '../workspace/workspace';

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
  workspaceRoot: string;
  stagingParent: string;
  entries: SnapshotEntry[];
  signal?: AbortSignal;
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

async function readStable(workspace: Workspace, relativePath: string, signal?: AbortSignal): Promise<Buffer> {
  check(signal);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const target = await workspace.resolve(relativePath);
    const before = await lstat(target);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > MAX_FILE_BYTES) throw new SnapshotError('source_unavailable');
    handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.size !== before.size || opened.ino !== before.ino ||
      opened.mtimeMs !== before.mtimeMs || (opened.dev && before.dev && opened.dev !== before.dev)) throw new SnapshotError('workspace_changed');
    const bytes = await handle.readFile();
    check(signal);
    const after = await handle.stat();
    const current = await lstat(await workspace.resolve(relativePath));
    if (bytes.length !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs ||
      after.ctimeMs !== opened.ctimeMs || current.size !== after.size || current.ino !== after.ino ||
      current.mtimeMs !== after.mtimeMs || (current.dev && after.dev && current.dev !== after.dev)) throw new SnapshotError('workspace_changed');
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
  const workspace = await Workspace.bind(options.workspaceRoot);
  const stagingParent = await realpath(options.stagingParent);
  const relativeParent = path.relative(workspace.root, stagingParent);
  if (!relativeParent || (!relativeParent.startsWith('..' + path.sep) && relativeParent !== '..' && !path.isAbsolute(relativeParent))) throw new SnapshotError('invalid_selection');
  for (let attempt = 1; attempt <= 2; attempt++) {
    const root = await mkdtemp(path.join(stagingParent, 'snapshot-'));
    const sourceRoot = path.join(root, 'source');
    const scratchRoot = path.join(root, 'scratch');
    try {
      await mkdir(sourceRoot); await mkdir(scratchRoot);
      let total = 0;
      const files: SnapshotFile[] = [];
      for (const entry of entries) {
        const bytes = await readStable(workspace, entry.relativePath, options.signal);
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
        const now = await readStable(workspace, file.relativePath, options.signal);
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

export async function sourceStillMatches(workspaceRoot: string, snapshot: SourceSnapshot): Promise<boolean> {
  try {
    const workspace = await Workspace.bind(workspaceRoot);
    for (const file of snapshot.files) if (hash(await readStable(workspace, file.relativePath)) !== file.hash) return false;
    return true;
  } catch { return false; }
}
