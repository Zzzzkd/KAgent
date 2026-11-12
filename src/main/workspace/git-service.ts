import { spawn } from 'node:child_process';
import * as path from 'node:path';
import type { GitHeadInfo } from './git-branch';
import type { PermissionService } from '../permissions/permission-service';
import { assertResourceIdentity, canonicalPathKey, captureResourceIdentity,
  type ResourceIdentity } from '../permissions/resource-resolver';
import { readFile } from '../tools/read-only';
import { Workspace, WorkspaceError } from './workspace';

export type RepositoryInfo = { kind: 'checkout' | 'worktree'; head: GitHeadInfo | null; gitDir: string };

export interface StatusEntry {
  area: 'staged' | 'unstaged' | 'untracked' | 'unmerged';
  path: string;
  /** Present for renames/copies: the pre-image path. */
  origPath?: string;
}

export type GitReadResult<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'unavailable'; reason: 'no-repository' }
  | { kind: 'unsupported'; reason: 'external-filters' }
  | { kind: 'error'; reason: 'git-failed' };

/** Only this service may interpret .git pointers; no other surface reads them. */
const MAX_POINTER_BYTES = 4096;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
const HEAD_NAME = /^[A-Za-z0-9._\-/]{1,100}$/;
const HEAD_SHA = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/i;

/** Same fail-closed HEAD rules as git-branch, applied to an explicit git dir. */
async function readHeadFromDir(workspace: Workspace): Promise<GitHeadInfo | null> {
  const raw = await readFile(workspace, 'HEAD');
  if (Buffer.byteLength(raw, 'utf8') > MAX_POINTER_BYTES) throw new WorkspaceError('TOO_LARGE', 'Git HEAD is too large');
  const line = (raw.split(/\r?\n/)[0] ?? '').trim();
  const symbolic = /^ref:\s+refs\/heads\/(\S{1,100})$/.exec(line);
  if (symbolic && HEAD_NAME.test(symbolic[1])) return { name: symbolic[1], detached: false };
  if (HEAD_SHA.test(line)) return { name: line.slice(0, 8), detached: true };
  return null;
}

class ExternalFilterError extends Error {}
type RepositorySnapshot = { gitDir: string; commonDir: string; identities: ResourceIdentity[] };
const missing = (error: unknown): boolean => error instanceof WorkspaceError && error.code === 'NOT_FOUND';
async function smallText(workspace: Workspace, file: string): Promise<string> {
  const value = await readFile(workspace, file);
  if (Buffer.byteLength(value, 'utf8') > MAX_POINTER_BYTES) throw new WorkspaceError('TOO_LARGE', 'Git pointer is too large');
  return value;
}
function pointerPath(value: string, root: string): string {
  const line = value.trim();
  if (!line || /[\r\n\0]/.test(line)) throw new WorkspaceError('INVALID_PATH', 'Invalid Git pointer');
  return path.resolve(root, line);
}

export interface GitSpawnResult { stdout: string }

export type GitRunner = (args: string[], cwd: string) => Promise<GitSpawnResult>;

/**
 * Read-only Git access as a fixed-argv service. Status and diff run with pager,
 * optional index locks, fsmonitor, external diff/textconv and interactive
 * credential prompts disabled; repository filter configuration that could launch
 * external programs makes the textual diff unsupported instead of trusted.
 */
export class GitService {
  private gitPath: string | undefined;
  private readonly workspaces = new Map<string, Promise<Workspace>>();
  private readonly repositories = new Map<string, RepositorySnapshot>();

  constructor(private readonly runner: GitRunner = defaultRunner, private readonly permissions?: PermissionService) {}

  private async workspace(root: string): Promise<Workspace> {
    if (this.permissions) {
      return this.permissions.assertGitWorkspace(root);
    }
    const key = canonicalPathKey(root);
    let pending = this.workspaces.get(key);
    if (!pending) { pending = Workspace.bind(root); this.workspaces.set(key, pending); }
    const workspace = await pending;
    await workspace.resolve();
    return workspace;
  }

  private async assertConfig(workspace: Workspace, file: string): Promise<void> {
    let content: string;
    try { content = await readFile(workspace, file); }
    catch (error) { if (missing(error)) return; throw error; }
    // Git itself interprets config includes and filters. Reject these before the first
    // repository command, rather than launching Git to decide whether Git is safe.
    if (/^\s*\[\s*include(?:if\b|\s*\])/im.test(content)) throw new WorkspaceError('ACCESS_DENIED', 'Git config includes are unsupported');
    if (/^\s*\[\s*filter\b/im.test(content)) throw new ExternalFilterError('External filters are unsupported');
  }

  /** Locate the git executable once; missing git fails closed per repository call. */
  async ensureGit(): Promise<string | null> {
    if (this.gitPath) return this.gitPath;
    try {
      const probe = await this.runner(['--version'], process.cwd());
      if (!/^git version \d/.test(probe.stdout.trim())) return null;
      this.gitPath = 'git';
      return this.gitPath;
    } catch { return null; }
  }

  /**
   * Identify the repository form of a workspace. A plain checkout has a .git
   * directory; a linked-worktree pointer must have a checked reciprocal mapping.
   * Only an absent .git is no-repository; malformed or unsafe metadata throws.
   */
  async resolveRepository(root: string): Promise<RepositoryInfo | null> {
    const workspace = await this.workspace(root);
    const previous = this.repositories.get(canonicalPathKey(root));
    if (previous) await Promise.all(previous.identities.map(item => assertResourceIdentity(item)));
    const dotGit = path.join(root, '.git');
    let gitIdentity: ResourceIdentity;
    try { gitIdentity = await captureResourceIdentity(await workspace.resolve('.git')); }
    catch (error) { if (!previous && missing(error)) return null; throw error; }
    const identities = [await captureResourceIdentity(await workspace.resolve()), gitIdentity];
    let gitDir = dotGit, commonDir = dotGit;
    const kind = gitIdentity.kind === 'directory' ? 'checkout' : 'worktree';
    if (kind === 'worktree') {
      const raw = await smallText(workspace, '.git');
      const pointer = /^gitdir:[ \t]*([^\r\n]+)\r?\n?$/.exec(raw);
      if (!pointer) throw new WorkspaceError('INVALID_PATH', 'Invalid Git directory pointer');
      gitDir = pointerPath(pointer[1], root);
      const gitWorkspace = await this.workspace(gitDir);
      identities.push(await captureResourceIdentity(await gitWorkspace.resolve()));
      const common = await smallText(gitWorkspace, 'commondir');
      const reciprocal = await smallText(gitWorkspace, 'gitdir');
      commonDir = pointerPath(common, gitDir);
      if (canonicalPathKey(pointerPath(reciprocal, gitDir)) !== canonicalPathKey(dotGit) ||
        canonicalPathKey(path.dirname(gitDir)) !== canonicalPathKey(path.join(commonDir, 'worktrees')) ||
        path.basename(commonDir).toLowerCase() !== '.git') throw new WorkspaceError('ACCESS_DENIED', 'Git worktree mapping is inconsistent');
      const commonWorkspace = await this.workspace(commonDir);
      identities.push(await captureResourceIdentity(await commonWorkspace.resolve()),
        await captureResourceIdentity(await gitWorkspace.resolve('commondir')),
        await captureResourceIdentity(await gitWorkspace.resolve('gitdir')));
    }
    const metadata = await this.workspace(gitDir);
    const common = await this.workspace(commonDir);
    await this.assertConfig(common, 'config');
    await this.assertConfig(metadata, 'config.worktree');
    // Alternate object stores are another pointer outside the checked repository.
    try {
      const alternate = await readFile(common, 'objects/info/alternates');
      if (alternate.trim()) throw new WorkspaceError('ACCESS_DENIED', 'Alternate Git object stores are unsupported');
    } catch (error) { if (!missing(error)) throw error; }
    if (previous && (canonicalPathKey(previous.gitDir) !== canonicalPathKey(gitDir) ||
      canonicalPathKey(previous.commonDir) !== canonicalPathKey(commonDir))) throw new WorkspaceError('ACCESS_DENIED', 'Git repository mapping changed');
    const head = await readHeadFromDir(metadata);
    await Promise.all(identities.map(item => assertResourceIdentity(item)));
    await workspace.resolve();
    if (!previous) this.repositories.set(canonicalPathKey(root), { gitDir, commonDir, identities });
    return { kind, head, gitDir };
  }

  /** Host-only fixed commands use these checked addresses, never repository core.worktree. */
  async commandArgs(root: string, args: readonly string[]): Promise<string[]> {
    const repository = await this.resolveRepository(root);
    if (!repository) throw new WorkspaceError('NOT_FOUND', 'Git repository is absent');
    return [...hardenedArgs(), `--git-dir=${repository.gitDir}`, `--work-tree=${path.resolve(root)}`, ...args];
  }

  /** `git --no-pager --no-optional-locks status --porcelain=v2 -z` with hardened arguments. */
  async status(root: string): Promise<GitReadResult<StatusEntry[]>> {
    const args = ['status', '--porcelain=v2', '-z', '--ignore-submodules=all', '--untracked-files=all'];
    return this.runRead(root, args, stdout => ({ kind: 'ok', value: parseStatusZ(stdout) }));
  }

  /** Hardened textual diff; repositories with external filter config return unsupported. */
  async diff(root: string): Promise<GitReadResult<string>> {
    const args = ['diff', '--no-ext-diff', '--no-textconv', '--binary', '--ignore-submodules=all'];
    // `git config --get-regexp` exits 1 when nothing matches — that is the good case.
    const filters = await this.runRead(root, ['config', '--local', '--no-includes', '--get-regexp', '^filter\\..+\\.(clean|smudge|process|driver)$'],
      stdout => ({ kind: 'ok', value: stdout.trim().length > 0 }), [0, 1]);
    if (filters.kind !== 'ok') return filters;
    if (filters.value === true) return { kind: 'unsupported', reason: 'external-filters' };
    return this.runRead(root, args, stdout => ({ kind: 'ok', value: stdout }));
  }

  private async runRead<T>(root: string, args: string[], parse: (stdout: string) => GitReadResult<T>,
    okExitCodes: number[] = [0]): Promise<GitReadResult<T>> {
    try {
      const repository = await this.resolveRepository(root);
      if (!repository) return { kind: 'unavailable', reason: 'no-repository' };
      const git = await this.ensureGit();
      if (!git) return { kind: 'error', reason: 'git-failed' };
      const checked = await this.commandArgs(root, args);
      const result = await this.runner(checked, root);
      return parse(result.stdout);
    } catch (error) {
      if (error instanceof ExternalFilterError) return { kind: 'unsupported', reason: 'external-filters' };
      if (okExitCodes.length > 1 && typeof (error as { code?: unknown }).code === 'number'
        && okExitCodes.includes((error as { code: number }).code)) {
        return parse('');
      }
      return { kind: 'error', reason: 'git-failed' };
    }
  }
}

/** Fixed prefix for every read-only invocation; subcommand comes after these. */
export function hardenedArgs(): string[] {
  return ['--no-pager', '--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', '-c', 'core.attributesFile='];
}

/** Restricted child environment: no inherited git config switches, no credential prompts. */
export function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { SystemRoot: process.env.SystemRoot ?? '' };
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith('GIT_') && key !== 'SystemRoot') env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  return env;
}

const defaultRunner: GitRunner = (args, cwd) => new Promise((resolve, reject) => {
  const child = spawn('git', args, { cwd, env: gitEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let settled = false;
  const finish = (error?: Error): void => {
    if (settled) return;
    settled = true;
    child.removeAllListeners();
    if (error) reject(error);
    else resolve({ stdout });
  };
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
    if (stdout.length > MAX_OUTPUT_BYTES) { child.kill(); finish(new Error('git output limit exceeded')); }
  });
  child.on('error', finish);
  child.on('close', code => {
    finish(code === 0 ? undefined : Object.assign(new Error(`git exited with ${code}`), { code }));
  });
  setTimeout(() => { if (!settled) { child.kill(); finish(new Error('git timed out')); } }, TIMEOUT_MS).unref();
});

/**
 * Parse `status --porcelain=v2 -z`. Records are NUL-separated; renamed entries
 * (prefix "2") carry the original path as an extra NUL-terminated field, so
 * spaces, quotes and non-ASCII names survive intact.
 */
export function parseStatusZ(raw: string): StatusEntry[] {
  const entries: StatusEntry[] = [];
  let cursor = 0;
  const nextField = (): string => {
    if (cursor >= raw.length) throw new Error('Truncated status payload');
    const end = raw.indexOf('\0', cursor);
    if (end < 0) throw new Error('Truncated status payload');
    const field = raw.slice(cursor, end);
    cursor = end + 1;
    return field;
  };
  while (cursor < raw.length) {
    const record = nextField();
    if (record === '') { if (cursor >= raw.length) break; continue; }
    const head = record[0];
    if (head === '#') continue; // branch/oid/upsreamble headers
    const fields = record.split(' ');
    if (head === '1') {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const xy = fields[1] ?? '..';
      const entryPath = record.split(' ').slice(8).join(' ');
      pushState(entries, xy[0], xy[1] ?? '.', entryPath);
    } else if (head === '2') {
      // 2 <XY> ... <path> NUL <origPath>
      const xy = fields[1] ?? '..';
      const entryPath = record.split(' ').slice(8).join(' ');
      const origPath = nextField();
      pushState(entries, xy[0], xy[1] ?? '.', entryPath, origPath);
    } else if (head === 'u') {
      // u <XY> <sub> <m1>.. <h1>.. <path>; NUL-separated extra stages may follow.
      const parts = record.split(' ');
      const entryPath = parts.slice(10).join(' ');
      entries.push({ area: 'unmerged', path: entryPath });
    } else if (head === '?') {
      entries.push({ area: 'untracked', path: record.split(' ').slice(1).join(' ') });
    }
    // '!' ignored entries and unknown prefixes are skipped (display-only service).
  }
  return entries;
}

function pushState(entries: StatusEntry[], x: string, y: string, filePath: string, origPath?: string): void {
  if (x && x !== '.') entries.push({ area: 'staged', path: filePath, ...(origPath ? { origPath } : {}) });
  if (y && y !== '.') entries.push({ area: 'unstaged', path: filePath, ...(origPath ? { origPath } : {}) });
}
