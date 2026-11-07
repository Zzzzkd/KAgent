import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { readGitBranch } from '../../../src/main/workspace/git-branch';

let temp: string;
beforeEach(async () => { temp = await fs.mkdtemp(path.join(os.tmpdir(), 'kagent-gitbranch-')); });
afterEach(async () => { await fs.rm(temp, { recursive: true, force: true }); });

async function checkout(name: string, head: string): Promise<string> {
  const root = path.join(temp, name);
  await fs.mkdir(path.join(root, '.git'), { recursive: true });
  await fs.writeFile(path.join(root, '.git', 'HEAD'), head);
  return root;
}

describe('readGitBranch', () => {
  it('reads a symbolic HEAD and strips refs/heads', async () => {
    await expect(readGitBranch(await checkout('a', 'ref: refs/heads/main\n'))).resolves.toEqual({ name: 'main', detached: false });
    await expect(readGitBranch(await checkout('b', 'ref: refs/heads/feature/fix-1_x\n'))).resolves.toEqual({ name: 'feature/fix-1_x', detached: false });
  });
  it('tolerates CRLF and a missing trailing newline', async () => {
    await expect(readGitBranch(await checkout('c', 'ref: refs/heads/dev\r\n'))).resolves.toEqual({ name: 'dev', detached: false });
    await expect(readGitBranch(await checkout('d', 'ref: refs/heads/topic'))).resolves.toEqual({ name: 'topic', detached: false });
  });
  it('reports a detached HEAD as a short sha', async () => {
    const sha = 'a'.repeat(40);
    await expect(readGitBranch(await checkout('e', `${sha}\n`))).resolves.toEqual({ name: sha.slice(0, 8), detached: true });
    await expect(readGitBranch(await checkout('f', `${'b'.repeat(64)}\n`))).resolves.toEqual({ name: 'b'.repeat(8), detached: true });
  });
  it('returns null when there is no checkout', async () => {
    await expect(readGitBranch(path.join(temp, 'missing'))).resolves.toBeNull();
    await expect(readGitBranch(temp)).resolves.toBeNull();
  });
  it('fails closed for a worktree or submodule pointer file', async () => {
    const root = path.join(temp, 'wt');
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, '.git'), 'gitdir: ../elsewhere/.git/worktrees/wt\n');
    await expect(readGitBranch(root)).resolves.toBeNull();
  });
  it('fails closed for a linked .git directory', async () => {
    const real = await checkout('real', 'ref: refs/heads/main\n');
    const root = path.join(temp, 'linked');
    await fs.mkdir(root);
    await fs.symlink(real, path.join(root, '.git'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(readGitBranch(root)).resolves.toBeNull();
  });
  it('returns null when HEAD is not a plain small file', async () => {
    const root = path.join(temp, 'weird');
    await fs.mkdir(path.join(root, '.git', 'HEAD'), { recursive: true });
    await expect(readGitBranch(root)).resolves.toBeNull();
    const big = await checkout('big', '');
    await fs.appendFile(path.join(big, '.git', 'HEAD'), 'x'.repeat(5000));
    await expect(readGitBranch(big)).resolves.toBeNull();
  });
  it('returns null for shapes it cannot interpret', async () => {
    await expect(readGitBranch(await checkout('g', 'ref: refs/tags/v1\n'))).resolves.toBeNull();
    await expect(readGitBranch(await checkout('h', 'garbage\n'))).resolves.toBeNull();
    await expect(readGitBranch(await checkout('i', `ref: refs/heads/${'x'.repeat(120)}\n`))).resolves.toBeNull();
    await expect(readGitBranch(await checkout('j', 'ref: refs/heads/with space\n'))).resolves.toBeNull();
    await expect(readGitBranch(await checkout('k', ''))).resolves.toBeNull();
  });
});
