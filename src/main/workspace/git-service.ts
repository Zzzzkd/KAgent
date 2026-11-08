import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { GitHeadInfo, readGitBranch } from './git-branch';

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
function readHeadFromDir(gitDir: string): GitHeadInfo | null {
  try {
    const stat = fs.statSync(path.join(gitDir, 'HEAD'));
    if (!stat.isFile() || stat.size > MAX_POINTER_BYTES) return null;
    const line = (fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').split(/\r?\n/)[0] ?? '').trim();
    const symbolic = /^ref:\s+refs\/heads\/(\S{1,100})$/.exec(line);
    if (symbolic && HEAD_NAME.test(symbolic[1])) return { name: symbolic[1], detached: false };
    if (HEAD_SHA.test(line)) return { name: line.slice(0, 8), detached: true };
    return null;
  } catch { return null; }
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

  constructor(private readonly runner: GitRunner = defaultRunner) {}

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
   * directory; a pointer file must name an existing git directory (worktree or
   * submodule mapping) — anything else fails closed to no-repository.
   */
  async resolveRepository(root: string): Promise<RepositoryInfo | null> {
    const dotGit = path.join(root, '.git');
    let stat: fs.Stats;
    try { stat = fs.lstatSync(dotGit); } catch { return null; }
    const head = await readGitBranch(root);
    if (stat.isDirectory()) return { kind: 'checkout', head, gitDir: dotGit };
    if (!stat.isFile()) return null;
    let raw: string;
    try { raw = fs.readFileSync(dotGit, 'utf8'); } catch { return null; }
    if (raw.length > MAX_POINTER_BYTES) return null;
    const pointer = /^gitdir:[ \t]*(.+)[\r\n]*$/.exec(raw);
    if (!pointer) return null;
    const target = path.isAbsolute(pointer[1]) ? pointer[1] : path.resolve(root, pointer[1]);
    try {
      if (!fs.statSync(target).isDirectory()) return null;
      if (!fs.statSync(path.join(target, 'HEAD')).isFile()) return null;
    } catch { return null; }
    // A linked worktree's HEAD lives in its git dir, not in <root>/.git/HEAD
    // (which is the pointer file readGitBranch correctly refuses to trust).
    const worktreeHead = await readGitBranch(root) ?? readHeadFromDir(target);
    return { kind: 'worktree', head: worktreeHead, gitDir: target };
  }

  /** `git --no-pager --no-optional-locks status --porcelain=v2 -z` with hardened arguments. */
  async status(root: string): Promise<GitReadResult<StatusEntry[]>> {
    const args = [...hardenedArgs(), 'status', '--porcelain=v2', '-z'];
    return this.runRead(root, args, stdout => ({ kind: 'ok', value: parseStatusZ(stdout) }));
  }

  /** Hardened textual diff; repositories with external filter config return unsupported. */
  async diff(root: string): Promise<GitReadResult<string>> {
    const args = [...hardenedArgs(), 'diff', '--no-ext-diff', '--no-textconv', '--binary'];
    // `git config --get-regexp` exits 1 when nothing matches — that is the good case.
    const filters = await this.runRead(root, [...hardenedArgs(), 'config', '--local', '--get-regexp', '^filter\\..+\\.driver$'],
      stdout => ({ kind: 'ok', value: stdout.trim().length > 0 }), [0, 1]);
    if (filters.kind !== 'ok') return filters.kind === 'unavailable' ? filters : { kind: 'error', reason: 'git-failed' };
    if (filters.value === true) return { kind: 'unsupported', reason: 'external-filters' };
    return this.runRead(root, args, stdout => ({ kind: 'ok', value: stdout }));
  }

  private async runRead<T>(root: string, args: string[], parse: (stdout: string) => GitReadResult<T>,
    okExitCodes: number[] = [0]): Promise<GitReadResult<T>> {
    const repository = await this.resolveRepository(root);
    if (!repository) return { kind: 'unavailable', reason: 'no-repository' };
    const git = await this.ensureGit();
    if (!git) return { kind: 'error', reason: 'git-failed' };
    try {
      const result = await this.runner(args, root);
      return parse(result.stdout);
    } catch (error) {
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
  return ['--no-pager', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath='];
}

/** Restricted child environment: no inherited git config switches, no credential prompts. */
export function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { SystemRoot: process.env.SystemRoot ?? '' };
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_') && key !== 'SystemRoot') env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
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
