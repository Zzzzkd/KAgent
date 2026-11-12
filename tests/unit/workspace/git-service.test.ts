import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync, renameSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitService, gitEnv, hardenedArgs, parseStatusZ, type GitRunner } from '../../../src/main/workspace/git-service';
import { PermissionService } from '../../../src/main/permissions/permission-service';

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
    expect(statusArgs.slice(hardenedArgs().length)).toEqual([`--git-dir=${join(root, '.git')}`, `--work-tree=${root}`,
      'status', '--porcelain=v2', '-z', '--ignore-submodules=all', '--untracked-files=all']);
    expect(diffArgs.slice(hardenedArgs().length)).toEqual([`--git-dir=${join(root, '.git')}`, `--work-tree=${root}`,
      'diff', '--no-ext-diff', '--no-textconv', '--binary', '--ignore-submodules=all']);
    const env = gitEnv();
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    // No inherited GIT_* switches (e.g. GIT_EXTERNAL_DIFF, GIT_CONFIG_*).
    expect(Object.keys(env).filter(key => key.startsWith('GIT_'))).toEqual(['GIT_TERMINAL_PROMPT', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL']);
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
    await expect(service.resolveRepository(bogus)).rejects.toThrow();
    expect(await service.status(bogus)).toEqual({ kind: 'error', reason: 'git-failed' });
  });

  it.skipIf(!hasGit)('reports non-git directories as unavailable', async () => {
    const root = tempRoot();
    const service = new GitService();
    expect(await service.resolveRepository(root)).toBeNull();
    expect(await service.status(root)).toEqual({ kind: 'unavailable', reason: 'no-repository' });
    expect(await service.diff(root)).toEqual({ kind: 'unavailable', reason: 'no-repository' });
  });
});

describe('resource-bound Git reads', () => {
  const fakeCheckout = (root: string) => {
    mkdirSync(join(root, '.git'), { recursive: true });
    writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(root, '.git', 'config'), '[core]\n\tbare = false\n');
  };
  const fixture = () => {
    const root = tempRoot(), repo = join(root, 'repo'), userData = join(root, 'private');
    mkdirSync(userData); fakeCheckout(repo);
    const permissions = new PermissionService({ userData, systemPaths: [] });
    const { runner, calls } = capture();
    return { root, repo, userData, permissions, calls, service: new GitService(runner, permissions) };
  };

  it('refuses a replaced root before invoking any Git process', async () => {
    const { root, repo, service, calls } = fixture();
    await service.resolveRepository(repo);
    renameSync(repo, join(root, 'original'));
    fakeCheckout(repo);
    expect(await service.status(repo)).toEqual({ kind: 'error', reason: 'git-failed' });
    expect(calls).toEqual([]);
  });

  it('refuses a replaced .git directory and a linked .git directory before invoking Git', async () => {
    const { root, repo, service, calls } = fixture();
    await service.resolveRepository(repo);
    renameSync(join(repo, '.git'), join(root, 'original-git'));
    mkdirSync(join(repo, '.git'));
    writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    expect(await service.status(repo)).toEqual({ kind: 'error', reason: 'git-failed' });
    const linked = join(root, 'linked'); mkdirSync(linked);
    symlinkSync(join(root, 'original-git'), join(linked, '.git'), 'junction');
    expect(await service.status(linked)).toEqual({ kind: 'error', reason: 'git-failed' });
    expect(calls).toEqual([]);
  });

  it('rejects pointers into private and system roots before reading or executing them', async () => {
    const { root, repo, userData, service, calls } = fixture();
    renameSync(join(repo, '.git'), join(root, 'ordinary-git'));
    const privateTarget = join(userData, 'metadata'); mkdirSync(privateTarget);
    writeFileSync(join(privateTarget, 'HEAD'), 'ref: refs/heads/private\n');
    writeFileSync(join(repo, '.git'), `gitdir: ${privateTarget}\n`);
    expect(await service.status(repo)).toEqual({ kind: 'error', reason: 'git-failed' });
    expect(calls).toEqual([]);
    const system = join(root, 'system'); mkdirSync(system);
    const permissions = new PermissionService({ userData, systemPaths: [system] });
    writeFileSync(join(repo, '.git'), `gitdir: ${system}\n`);
    const systemCalls = capture();
    expect(await new GitService(systemCalls.runner, permissions).status(repo)).toEqual({ kind: 'error', reason: 'git-failed' });
    expect(systemCalls.calls).toEqual([]);
  });

  it('rejects repository roots containing protected descendants with zero runner calls', async () => {
    const root = tempRoot(); fakeCheckout(root);
    const userData = join(root, 'private'); mkdirSync(userData);
    writeFileSync(join(userData, 'secret.txt'), 'must never appear in Git output');
    const { runner, calls } = capture();
    const service = new GitService(runner, new PermissionService({ userData, systemPaths: [] }));
    expect(await service.status(root)).toEqual({ kind: 'error', reason: 'git-failed' });
    expect(await service.diff(root)).toEqual({ kind: 'error', reason: 'git-failed' });
    expect(calls).toEqual([]);
    const other = fixture();
    const install = join(other.repo, 'runner'); mkdirSync(install);
    const restricted = new GitService(runner, new PermissionService({ userData: other.userData, systemPaths: [], installPaths: [install] }));
    expect(await restricted.status(other.repo)).toEqual({ kind: 'error', reason: 'git-failed' });
    expect(calls).toEqual([]);
  });

  it.skipIf(!hasGit)('never returns a real tracked private-file diff from an ancestor repository', async () => {
    const root = tempRoot(); initRepo(root);
    const userData = join(root, 'private'); mkdirSync(userData);
    writeFileSync(join(userData, 'secret.txt'), 'original-secret\n');
    git(['add', '.'], root); git(['commit', '-m', 'private fixture'], root);
    writeFileSync(join(userData, 'secret.txt'), 'new-secret-value\n');
    const service = new GitService(undefined, new PermissionService({ userData, systemPaths: [] }));
    expect(await service.diff(root)).toEqual({ kind: 'error', reason: 'git-failed' });
    expect(await service.status(root)).toEqual({ kind: 'error', reason: 'git-failed' });
  });

  it('rejects mismatched reciprocal linked-worktree pointers without invoking Git', async () => {
    const { root, repo, service, calls } = fixture();
    const linked = join(root, 'linked'); mkdirSync(linked);
    const metadata = join(repo, '.git', 'worktrees', 'linked'); mkdirSync(metadata, { recursive: true });
    writeFileSync(join(metadata, 'HEAD'), 'ref: refs/heads/linked\n');
    writeFileSync(join(metadata, 'commondir'), '../..\n');
    writeFileSync(join(metadata, 'gitdir'), join(root, 'another', '.git') + '\n');
    writeFileSync(join(linked, '.git'), `gitdir: ${metadata}\n`);
    expect(await service.status(linked)).toEqual({ kind: 'error', reason: 'git-failed' });
    expect(calls).toEqual([]);
  });

  it('rejects config includes, real filter keys and hard-linked metadata before invoking Git', async () => {
    const { repo, service, calls, root } = fixture();
    writeFileSync(join(repo, '.git', 'config'), '[includeIf "gitdir:*"]\n path = ../private/config\n');
    expect(await service.status(repo)).toEqual({ kind: 'error', reason: 'git-failed' });
    writeFileSync(join(repo, '.git', 'config'), '[filter "unsafe"]\n smudge = an-external-program\n');
    expect(await service.status(repo)).toEqual({ kind: 'unsupported', reason: 'external-filters' });
    writeFileSync(join(repo, '.git', 'config'), '[core]\n bare = false\n');
    linkSync(join(repo, '.git', 'HEAD'), join(root, 'head-alias'));
    expect(await service.status(repo)).toEqual({ kind: 'error', reason: 'git-failed' });
    expect(calls).toEqual([]);
  });
});
