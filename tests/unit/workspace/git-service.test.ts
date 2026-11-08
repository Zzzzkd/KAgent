import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitService, gitEnv, hardenedArgs, parseStatusZ, type GitRunner } from '../../../src/main/workspace/git-service';

const directories: string[] = [];
const tempRoot = (): string => { const dir = mkdtempSync(join(tmpdir(), 'kagent-git-')); directories.push(dir); return dir; };
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const hasGit = (() => {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
})();
const git = (args: string[], cwd: string): void => { execFileSync('git', args, { cwd, stdio: 'ignore' }); };
const initRepo = (root: string): void => {
  mkdirSync(root, { recursive: true });
  git(['init'], root);
  git(['config', 'user.email', 'test@example.com'], root);
  git(['config', 'user.name', 'test'], root);
};
const capture = (): { runner: GitRunner; calls: Array<{ args: string[]; cwd: string }> } => {
  const calls: Array<{ args: string[]; cwd: string }> = [];
  const runner: GitRunner = async args => {
    calls.push({ args, cwd: '' });
    // The capability probe must succeed or every repository read fails closed.
    if (args.includes('--version')) return { stdout: 'git version 2.51.0\n' };
    return { stdout: '' };
  };
  return { runner, calls };
};

describe('porcelain v2 -z parsing', () => {
  it('splits records on NUL and keeps spaces, quotes and CJK names intact', () => {
    const raw = [
      '# branch.oid abc123', '# branch.head main',
      '1 .M N... 000000 111111 111111 0000000 1111111 path with spaces.txt',
      '1 M. N... 000000 111111 111111 0000000 1111111 中文文件.md',
      '2 RM N... 000000 222222 333333 0000000 2222222 "quoted 新 名.txt"\0旧 路径.txt',
      '? untracked 笔记.txt',
      'u AM N... 000000 111111 222222 444444 111111 222222 333333 conflict.txt',
    ].map(record => record + '\0').join('');
    const entries = parseStatusZ(raw);
    expect(entries).toEqual([
      { area: 'unstaged', path: 'path with spaces.txt' },
      { area: 'staged', path: '中文文件.md' },
      { area: 'staged', path: '"quoted 新 名.txt"', origPath: '旧 路径.txt' },
      { area: 'unstaged', path: '"quoted 新 名.txt"', origPath: '旧 路径.txt' },
      { area: 'untracked', path: 'untracked 笔记.txt' },
      { area: 'unmerged', path: 'conflict.txt' },
    ]);
  });

  it('rejects a truncated payload instead of guessing entries', () => {
    expect(() => parseStatusZ('1 .M N... 000000 111111 111111')).toThrow();
  });
});

describe('hardened invocation contract', () => {
  it('runs status and diff with the fixed hardened prefix and restricted env', async () => {
    const root = tempRoot();
    initRepo(root);
    const { runner, calls } = capture();
    const service = new GitService(runner);
    await service.status(root);
    await service.diff(root);
    const statusArgs = calls.find(call => call.args.includes('status'))!.args;
    const diffArgs = calls.find(call => call.args.includes('diff'))!.args;
    expect(statusArgs.slice(0, hardenedArgs().length)).toEqual(hardenedArgs());
    expect(statusArgs.slice(hardenedArgs().length)).toEqual(['status', '--porcelain=v2', '-z']);
    expect(diffArgs.slice(hardenedArgs().length)).toEqual(['diff', '--no-ext-diff', '--no-textconv', '--binary']);
    const env = gitEnv();
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    // No inherited GIT_* switches (e.g. GIT_EXTERNAL_DIFF, GIT_CONFIG_*).
    expect(Object.keys(env).filter(key => key.startsWith('GIT_'))).toEqual(['GIT_TERMINAL_PROMPT']);
  });

  it('returns unsupported for repositories that configure external filters', async () => {
    const root = tempRoot();
    initRepo(root);
    // First runRead is the filter probe: make it report one configured filter.
    const calls: Array<{ args: string[]; cwd: string }> = [];
    const probeRunner: GitRunner = async args => {
      calls.push({ args, cwd: '' });
      if (args.includes('--version')) return { stdout: 'git version 2.51.0\n' };
      if (args.includes('--get-regexp')) return { stdout: 'filter.lfs.driver clean git-lfs\n' };
      return { stdout: '' };
    };
    const result = await new GitService(probeRunner).diff(root);
    expect(result).toEqual({ kind: 'unsupported', reason: 'external-filters' });
    // The textual diff command must not have run at all.
    expect(calls.some(call => call.args.includes('diff'))).toBe(false);
  });

  it('treats a config probe exit of 1 as "no filters", not failure', async () => {
    const root = tempRoot();
    initRepo(root);
    const probeRunner: GitRunner = async args => {
      if (args.includes('--version')) return { stdout: 'git version 2.51.0\n' };
      // Only the config probe exits 1; the textual diff itself succeeds.
      if (args.includes('--get-regexp')) {
        const error = new Error('git exited with 1') as Error & { code: number };
        error.code = 1;
        throw error;
      }
      return { stdout: '' };
    };
    const result = await new GitService(probeRunner).diff(root);
    expect(result.kind).toBe('ok');
  });
});

describe('real git repositories', () => {
  it.skipIf(!hasGit)('reports status and diff facts for a normal checkout', async () => {
    const root = tempRoot();
    initRepo(root);
    writeFileSync(join(root, 'base.txt'), 'one\n', 'utf8');
    writeFileSync(join(root, '中文 名字.txt'), '内容\n', 'utf8');
    git(['add', '.'], root);
    git(['commit', '-m', 'base'], root);
    writeFileSync(join(root, 'base.txt'), 'one\ntwo\n', 'utf8');
    writeFileSync(join(root, 'untracked 新.txt'), 'x\n', 'utf8');

    const service = new GitService();
    const status = await service.status(root);
    expect(status.kind).toBe('ok');
    if (status.kind !== 'ok') return;
    const paths = status.value.map(entry => entry.area + ':' + entry.path).sort();
    expect(paths).toContain('unstaged:base.txt');
    expect(paths).toContain('untracked:untracked 新.txt');
    const diff = await service.diff(root);
    expect(diff.kind).toBe('ok');
    if (diff.kind !== 'ok') return;
    expect(diff.value).toContain('+two');
  });

  it.skipIf(!hasGit)('recognizes linked worktrees and fails closed on bogus pointers', async () => {
    const root = tempRoot();
    initRepo(root);
    writeFileSync(join(root, 'a.txt'), 'a\n', 'utf8');
    git(['add', '.'], root);
    git(['commit', '-m', 'base'], root);
    const linked = tempRoot();
    git(['worktree', 'add', linked, '-b', 'feature/x'], root);

    const service = new GitService();
    expect(await service.resolveRepository(root)).toMatchObject({ kind: 'checkout' });
    const worktree = await service.resolveRepository(linked);
    expect(worktree).toMatchObject({ kind: 'worktree' });
    expect(worktree?.head).toMatchObject({ name: 'feature/x', detached: false });
    const status = await service.status(linked);
    expect(status.kind).toBe('ok');

    const bogus = tempRoot();
    writeFileSync(join(bogus, '.git'), 'gitdir: Z:/nowhere/missing\n', 'utf8');
    expect(await service.resolveRepository(bogus)).toBeNull();
    expect(await service.status(bogus)).toEqual({ kind: 'unavailable', reason: 'no-repository' });
  });

  it.skipIf(!hasGit)('reports non-git directories as unavailable', async () => {
    const root = tempRoot();
    const service = new GitService();
    expect(await service.resolveRepository(root)).toBeNull();
    expect(await service.status(root)).toEqual({ kind: 'unavailable', reason: 'no-repository' });
    expect(await service.diff(root)).toEqual({ kind: 'unavailable', reason: 'no-repository' });
  });
});
