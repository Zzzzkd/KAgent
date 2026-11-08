import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitService } from '../../../src/main/workspace/git-service';
import { ManagedWorkspaceService, isInsideManagedRoot, managedBranchName, type GitExecutor } from '../../../src/main/workspace/managed-workspace';

const directories: string[] = [];
const tempRoot = (): string => { const dir = mkdtempSync(join(tmpdir(), 'kagent-mw-')); directories.push(dir); return dir; };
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
  writeFileSync(join(root, 'base.txt'), 'one\n', 'utf8');
  git(['add', '.'], root);
  git(['commit', '-m', 'base'], root);
};

/** A runner that answers the fixed probes without touching the filesystem. */
const fakeExec = (answers: { filters?: string; lsFiles?: string } = {}): GitExecutor => async args => {
  const tail = args[args.length - 1] ?? '';
  if (args.includes('config') && tail.includes('driver')) {
    return { code: answers.filters ? 0 : 1, stdout: answers.filters ?? '', stderr: '' };
  }
  if (args.includes('ls-files')) return { code: 0, stdout: answers.lsFiles ?? '', stderr: '' };
  return { code: 0, stdout: '', stderr: '' };
};

describe('managed path and branch rules', () => {
  it('accepts only real descendants of the managed root', () => {
    const root = join('C:', 'app', 'workspaces');
    expect(isInsideManagedRoot(root, join(root, 'session'))).toBe(true);
    expect(isInsideManagedRoot(root, join(root, 'session', 'nested'))).toBe(true);
    expect(isInsideManagedRoot(root, root)).toBe(false);
    expect(isInsideManagedRoot(root, join('C:', 'app', 'other'))).toBe(false);
    expect(isInsideManagedRoot(root, join('C:', 'app', 'workspaces-other'))).toBe(false);
  });

  it('derives a branch name that stays inside the git ref grammar', () => {
    expect(managedBranchName('11111111-2222-3333-4444-555555555555')).toBe('kagent/11111111-2222-3333-4444-555555555555');
    // A ref component may not contain "..", so dots are replaced as well.
    expect(managedBranchName('../../evil')).toBe('kagent/------evil');
    expect(managedBranchName('../../evil')).not.toContain('..');
  });
});

describe('managed worktree creation refuses unsafe sources', () => {
  it.skipIf(!hasGit)('reports uncommitted content instead of copying or dropping it', async () => {
    const repo = tempRoot();
    const managed = tempRoot();
    initRepo(repo);
    writeFileSync(join(repo, 'base.txt'), 'one\nmine\n', 'utf8');
    writeFileSync(join(repo, 'untracked.txt'), 'keep me\n', 'utf8');

    const service = new ManagedWorkspaceService(new GitService());
    const result = await service.create({ sourceRoot: repo, worktreeRoot: join(managed, 's1'), managedRoot: managed, sessionId: 's1' });
    expect(result.kind).toBe('source-dirty');
    if (result.kind !== 'source-dirty') return;
    const paths = result.entries.map(entry => entry.path).sort();
    expect(paths).toContain('base.txt');
    expect(paths).toContain('untracked.txt');
    // Nothing was created and the user's own content is still in place.
    expect(existsSync(join(managed, 's1'))).toBe(false);
    expect(readFileSync(join(repo, 'untracked.txt'), 'utf8')).toBe('keep me\n');
  });

  it.skipIf(!hasGit)('refuses a worktree path outside the managed root', async () => {
    const repo = tempRoot();
    const managed = tempRoot();
    initRepo(repo);
    const service = new ManagedWorkspaceService(new GitService());
    const result = await service.create({ sourceRoot: repo, worktreeRoot: join(repo, 'inside'), managedRoot: managed, sessionId: 's1' });
    expect(result.kind).toBe('error');
  });

  it.skipIf(!hasGit)('refuses repositories that configure an external checkout filter', async () => {
    const repo = tempRoot();
    const managed = tempRoot();
    initRepo(repo);
    const service = new ManagedWorkspaceService(new GitService(), fakeExec({ filters: 'filter.lfs.driver clean git-lfs\n' }));
    const result = await service.create({ sourceRoot: repo, worktreeRoot: join(managed, 's1'), managedRoot: managed, sessionId: 's1' });
    expect(result).toMatchObject({ kind: 'unsupported', reason: 'external-filters' });
  });

  it.skipIf(!hasGit)('refuses repositories that contain submodules or nested repositories', async () => {
    const repo = tempRoot();
    const managed = tempRoot();
    initRepo(repo);
    const service = new ManagedWorkspaceService(new GitService(), fakeExec({ lsFiles: '160000 1111111111111111111111111111111111111111 0\tvendor/lib\n' }));
    const result = await service.create({ sourceRoot: repo, worktreeRoot: join(managed, 's1'), managedRoot: managed, sessionId: 's1' });
    expect(result).toMatchObject({ kind: 'unsupported', reason: 'submodules' });
  });

  it.skipIf(!hasGit)('reports a non-repository source without creating anything', async () => {
    const plain = tempRoot();
    const managed = tempRoot();
    const service = new ManagedWorkspaceService(new GitService());
    const result = await service.create({ sourceRoot: plain, worktreeRoot: join(managed, 's1'), managedRoot: managed, sessionId: 's1' });
    expect(result).toMatchObject({ kind: 'unavailable', reason: 'no-repository' });
    expect(existsSync(join(managed, 's1'))).toBe(false);
  });
});
