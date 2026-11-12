import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, renameSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitService } from '../../../src/main/workspace/git-service';
import { PermissionService } from '../../../src/main/permissions/permission-service';
import { applicationWriteLease } from '../../../src/main/permissions/write-lease';
import { ManagedWorkspaceService, isInsideManagedRoot, managedBranchName, type GitExecutor } from '../../../src/main/workspace/managed-workspace';

const directories: string[] = [];
const tempRoot = (): string => { const dir = mkdtempSync(join(tmpdir(), 'kagent-mw-')); directories.push(dir); return dir; };
const managedFixture = () => {
  const userData = tempRoot();
  const managed = join(userData, 'workspaces');
  mkdirSync(managed);
  const permissions = new PermissionService({ userData, systemPaths: [] });
  return { userData, managed, permissions };
};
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
    const { managed, permissions } = managedFixture();
    initRepo(repo);
    writeFileSync(join(repo, 'base.txt'), 'one\nmine\n', 'utf8');
    writeFileSync(join(repo, 'untracked.txt'), 'keep me\n', 'utf8');

    const service = new ManagedWorkspaceService(new GitService(undefined, permissions), permissions);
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
    const { managed, permissions } = managedFixture();
    initRepo(repo);
    const service = new ManagedWorkspaceService(new GitService(undefined, permissions), permissions);
    const result = await service.create({ sourceRoot: repo, worktreeRoot: join(repo, 'inside'), managedRoot: managed, sessionId: 's1' });
    expect(result.kind).toBe('error');
  });

  it.skipIf(!hasGit)('refuses repositories that configure an external checkout filter', async () => {
    const repo = tempRoot();
    const { managed, permissions } = managedFixture();
    initRepo(repo);
    const service = new ManagedWorkspaceService(new GitService(undefined, permissions), permissions, fakeExec({ filters: 'filter.lfs.driver clean git-lfs\n' }));
    const result = await service.create({ sourceRoot: repo, worktreeRoot: join(managed, 's1'), managedRoot: managed, sessionId: 's1' });
    expect(result).toMatchObject({ kind: 'unsupported', reason: 'external-filters' });
  });

  it.skipIf(!hasGit)('refuses repositories that contain submodules or nested repositories', async () => {
    const repo = tempRoot();
    const { managed, permissions } = managedFixture();
    initRepo(repo);
    const service = new ManagedWorkspaceService(new GitService(undefined, permissions), permissions, fakeExec({ lsFiles: '160000 1111111111111111111111111111111111111111 0\tvendor/lib\n' }));
    const result = await service.create({ sourceRoot: repo, worktreeRoot: join(managed, 's1'), managedRoot: managed, sessionId: 's1' });
    expect(result).toMatchObject({ kind: 'unsupported', reason: 'submodules' });
  });

  it.skipIf(!hasGit)('reports a non-repository source without creating anything', async () => {
    const plain = tempRoot();
    const { managed, permissions } = managedFixture();
    const service = new ManagedWorkspaceService(new GitService(undefined, permissions), permissions);
    const result = await service.create({ sourceRoot: plain, worktreeRoot: join(managed, 's1'), managedRoot: managed, sessionId: 's1' });
    expect(result).toMatchObject({ kind: 'unavailable', reason: 'no-repository' });
    expect(existsSync(join(managed, 's1'))).toBe(false);
  });
});

describe('managed resource identity and cleanup guards', () => {
  function fakeCheckout(repo: string): void {
    mkdirSync(join(repo, '.git'), { recursive: true });
    writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(repo, '.git', 'config'), '[core]\n bare = false\n');
  }
  async function fixture(options: { status?: string; ignored?: string; action?: (args: string[], cwd: string) => void;
    response?: (args: string[]) => { code: number; stdout: string; stderr: string } | undefined } = {}) {
    const { userData, managed, permissions } = managedFixture();
    const repo = tempRoot(); fakeCheckout(repo);
    const worktree = join(managed, 's1'); mkdirSync(worktree);
    const metadata = join(repo, '.git', 'worktrees', 's1'); mkdirSync(metadata, { recursive: true });
    writeFileSync(join(metadata, 'HEAD'), 'ref: refs/heads/kagent/s1\n');
    writeFileSync(join(metadata, 'commondir'), '../..\n');
    writeFileSync(join(metadata, 'gitdir'), join(worktree, '.git') + '\n');
    writeFileSync(join(worktree, '.git'), `gitdir: ${metadata}\n`);
    await permissions.registerManagedWorkspace(worktree);
    await permissions.bindWorkspace(repo);
    const reads: string[][] = [], commands: string[][] = [];
    const gitService = new GitService(async args => {
      reads.push(args);
      return { stdout: args.includes('--version') ? 'git version 2.51.0\n' : args.includes('status') ? options.status ?? '' : '' };
    }, permissions);
    const executor: GitExecutor = async (args, cwd) => {
      commands.push(args); options.action?.(args, cwd);
      const response = options.response?.(args); if (response) return response;
      return { code: args.includes('config') || args.includes('show-ref') ? 1 : 0,
        stdout: args.includes('rev-parse') ? 'a'.repeat(40) : args.includes('--ignored') ? options.ignored ?? '' : '', stderr: '' };
    };
    const service = new ManagedWorkspaceService(gitService, permissions, executor);
    const cleanup = { sourceRoot: repo, worktreeRoot: worktree, managedRoot: managed, branch: 'kagent/s1' };
    return { userData, managed, permissions, repo, worktree, metadata, service, reads, commands, cleanup };
  }
  const effects = (commands: string[][]) => commands.filter(args => ['reset', 'clean', 'remove', 'add', 'branch', 'prune'].some(name => args.includes(name)));

  it('rejects an owned root replaced since registration with zero executor calls', async () => {
    const f = await fixture();
    renameSync(f.worktree, join(f.managed, 'original'));
    mkdirSync(f.worktree); writeFileSync(join(f.worktree, 'keep.txt'), 'replacement');
    expect(await f.service.cleanup(f.cleanup)).toMatchObject({ kind: 'refused' });
    expect(f.reads).toEqual([]); expect(f.commands).toEqual([]);
    expect(readFileSync(join(f.worktree, 'keep.txt'), 'utf8')).toBe('replacement');
  });

  it('does not prune or remove missing and unregistered managed roots', async () => {
    const f = await fixture();
    f.permissions.unregisterManagedWorkspace(f.worktree);
    expect(await f.service.cleanup(f.cleanup)).toMatchObject({ kind: 'refused' });
    renameSync(f.worktree, join(f.managed, 'kept'));
    expect(await f.service.cleanup(f.cleanup)).toMatchObject({ kind: 'refused' });
    expect(f.reads).toEqual([]); expect(f.commands).toEqual([]);
  });

  it('rejects a replaced source, a junction destination and a private Git pointer with zero executor calls', async () => {
    const f = await fixture();
    renameSync(f.repo, f.repo + '-original'); directories.push(f.repo + '-original'); fakeCheckout(f.repo);
    expect(await f.service.cleanup(f.cleanup)).toMatchObject({ kind: 'refused' });
    expect(f.reads).toEqual([]); expect(f.commands).toEqual([]);
    const other = await fixture();
    const alias = join(other.managed, 'alias'); symlinkSync(other.repo, alias, 'junction');
    expect(await other.service.create({ sourceRoot: other.repo, worktreeRoot: alias, managedRoot: other.managed, sessionId: 'alias' })).toMatchObject({ kind: 'error' });
    expect(other.reads).toEqual([]); expect(other.commands).toEqual([]);
    renameSync(join(other.repo, '.git'), join(other.repo, 'saved-git'));
    writeFileSync(join(other.repo, '.git'), `gitdir: ${other.userData}\n`);
    expect(await other.service.create({ sourceRoot: other.repo, worktreeRoot: join(other.managed, 'next'), managedRoot: other.managed, sessionId: 'next' })).toMatchObject({ kind: 'error' });
    expect(other.reads).toEqual([]); expect(other.commands).toEqual([]);
  });

  it('rechecks destination-parent identity immediately before worktree add', async () => {
    let parent = '';
    const f = await fixture({ action: args => {
      if (args.includes('show-ref')) { renameSync(parent, parent + '-original'); mkdirSync(parent); }
    } });
    parent = f.managed;
    const result = await f.service.create({ sourceRoot: f.repo, worktreeRoot: join(f.managed, 'new'), managedRoot: f.managed, sessionId: 'new' });
    expect(result).toMatchObject({ kind: 'error' });
    expect(f.commands.some(args => args.includes('add'))).toBe(false);
  });

  it('never treats unreadable binary files as missing files eligible for cleanup', async () => {
    const f = await fixture({ status: '? unsafe.bin\0' });
    writeFileSync(join(f.repo, 'unsafe.bin'), Buffer.from([0, 1, 2]));
    writeFileSync(join(f.worktree, 'unsafe.bin'), Buffer.from([0, 1, 2]));
    expect(await f.service.cleanup(f.cleanup)).toMatchObject({ kind: 'refused', reason: 'git-failed' });
    expect(effects(f.commands)).toEqual([]);
    expect(existsSync(join(f.worktree, 'unsafe.bin'))).toBe(true);
  });

  it('refuses ignored content that is not present in the source', async () => {
    const f = await fixture({ ignored: 'ignored.txt\0' });
    writeFileSync(join(f.worktree, 'ignored.txt'), 'keep this ignored work');
    expect(await f.service.cleanup(f.cleanup)).toMatchObject({ kind: 'refused', reason: 'unapplied-changes' });
    expect(effects(f.commands)).toEqual([]);
  });

  it('stops after a root replacement during reset without clean or worktree removal', async () => {
    const f = await fixture({ action: (args, cwd) => {
      if (args.includes('reset')) { renameSync(cwd, cwd + '-original'); mkdirSync(cwd); writeFileSync(join(cwd, 'keep.txt'), 'replacement'); }
    } });
    expect(await f.service.cleanup(f.cleanup)).toMatchObject({ kind: 'refused', reason: 'git-failed' });
    expect(f.commands.filter(args => args.includes('reset'))).toHaveLength(1);
    expect(f.commands.some(args => args.includes('clean') || args.includes('remove'))).toBe(false);
    expect(readFileSync(join(f.worktree, 'keep.txt'), 'utf8')).toBe('replacement');
  });

  it('cleans only individually verified loose files and stops if reset fails', async () => {
    const f = await fixture({ status: '? copied.txt\0' });
    writeFileSync(join(f.repo, 'copied.txt'), 'already applied');
    writeFileSync(join(f.worktree, 'copied.txt'), 'already applied');
    expect(await f.service.cleanup(f.cleanup)).toMatchObject({ kind: 'removed' });
    const clean = f.commands.filter(args => args.includes('clean'));
    expect(clean).toHaveLength(1);
    expect(clean[0].slice(-4)).toEqual(['clean', '-fx', '--', 'copied.txt']);
    expect(f.commands.some(args => args.includes('prune'))).toBe(false);
    const failed = await fixture({ response: args => args.includes('reset') ? { code: 1, stdout: '', stderr: 'failed' } : undefined });
    expect(await failed.service.cleanup(failed.cleanup)).toMatchObject({ kind: 'refused' });
    expect(failed.commands.some(args => args.includes('clean') || args.includes('remove'))).toBe(false);
  }, 15_000); // Both cleanup flows perform real filesystem identity checks on Windows.

  it('waits for the shared application writer lease and checks identity after acquiring it', async () => {
    const f = await fixture();
    const release = await applicationWriteLease.acquire();
    const pending = f.service.cleanup(f.cleanup);
    renameSync(f.worktree, join(f.managed, 'original')); mkdirSync(f.worktree);
    expect(f.commands).toEqual([]);
    release();
    expect(await pending).toMatchObject({ kind: 'refused' });
    expect(f.commands).toEqual([]); expect(f.reads).toEqual([]);
  });

  it('reports a failed Git baseline as an error without inventing a create operation', async () => {
    const f = await fixture({ status: '? file.txt\0', response: args => args.includes('ls-tree')
      ? { code: 128, stdout: '', stderr: 'unreadable tree' } : undefined });
    writeFileSync(join(f.worktree, 'file.txt'), 'current');
    const result = await f.service.planApplyBack({ worktreeRoot: f.worktree, sourceRoot: f.repo, baseCommit: 'a'.repeat(40) });
    expect(result.error).toBeTruthy(); expect(result.files).toEqual([]);
    expect(effects(f.commands)).toEqual([]);
  });
});
