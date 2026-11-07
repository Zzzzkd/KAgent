import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ChangeApprovalManager, type ChangeRequest } from '../../../src/main/permissions/change-approval';
import { FileRecoveryStore } from '../../../src/main/permissions/file-recovery';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'kagent-approval-'));
  dirs.push(root);
  const file = path.join(root, 'file.txt');
  await writeFile(file, 'before\n');
  const manager = new ChangeApprovalManager(new FileRecoveryStore(path.join(root, '.kagent-recovery')));
  const request: ChangeRequest = { workspaceRoot: root, relativePath: 'file.txt', operation: 'modify', newContent: 'after\n', description: 'test' };
  return { root, file, manager, request };
}

describe('change approval', () => {
  it('does not write on propose or reject and cannot approve a rejected proposal', async () => {
    const { manager, request, file } = await fixture();
    const proposal = await manager.propose(request);
    expect(proposal.diff).toEqual({ before: 'before\n', after: 'after\n' });
    expect(await readFile(file, 'utf8')).toBe('before\n');
    expect(manager.reject(proposal.id).status).toBe('rejected');
    await expect(manager.approve(proposal.id)).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe('before\n');
  });
  it('cancels a pending proposal without writing and cannot reuse it', async () => {
    const { manager, request, file } = await fixture();
    const proposal = await manager.propose(request);
    expect(manager.cancel(proposal.id).status).toBe('cancelled');
    expect(manager.get(proposal.id)).toBeUndefined();
    expect(() => manager.reject(proposal.id)).toThrow();
    expect(() => manager.cancel(proposal.id)).toThrow();
    await expect(manager.approve(proposal.id)).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe('before\n');
  });
  it('approves only the original immutable proposal, even if caller mutates copies', async () => {
    const { manager, request, file } = await fixture();
    const proposal = await manager.propose(request);
    proposal.newContent = 'evil'; proposal.diff.after = 'evil'; request.newContent = 'evil';
    expect((await manager.approve(proposal.id)).status).toBe('approved');
    expect(await readFile(file, 'utf8')).toBe('after\n');
    await expect(manager.approve(proposal.id)).rejects.toThrow();
  });
  it('stops when original content changes or disappears', async () => {
    const { manager, request, file } = await fixture();
    const proposal = await manager.propose(request);
    await writeFile(file, 'external');
    expect((await manager.approve(proposal.id)).status).toBe('conflict');
    expect(await readFile(file, 'utf8')).toBe('external');
    const second = await manager.propose(request);
    await rm(file);
    expect((await manager.approve(second.id)).status).toBe('conflict');
  });
  it('creates exclusively and refuses a target created while awaiting approval', async () => {
    const { manager, request, root } = await fixture();
    const create = { ...request, operation: 'create' as const, relativePath: 'new.txt' };
    const proposal = await manager.propose(create);
    await writeFile(path.join(root, 'new.txt'), 'external');
    expect((await manager.approve(proposal.id)).status).toBe('conflict');
    expect(await readFile(path.join(root, 'new.txt'), 'utf8')).toBe('external');
    await expect(manager.propose(create)).rejects.toThrow();
    const other = await manager.propose({ ...create, relativePath: 'other.txt' });
    expect((await manager.approve(other.id)).status).toBe('approved');
    expect(await readFile(path.join(root, 'other.txt'), 'utf8')).toBe('after\n');
  });
  it('rejects traversal, absolute paths, Windows aliases, binary and oversized text', async () => {
    const { manager, request, file } = await fixture();
    for (const relativePath of ['../escape', '/absolute', 'C:\\x', 'folder\\x', 'file.txt:stream', 'NUL.txt', 'folder./file', 'a//b']) {
      await expect(manager.propose({ ...request, relativePath })).rejects.toThrow();
    }
    await writeFile(file, Buffer.from([0xff, 0]));
    await expect(manager.propose(request)).rejects.toThrow();
    await expect(manager.propose({ ...request, newContent: 'a'.repeat(1024 * 1024 + 1) })).rejects.toThrow();
  });
  it('rejects binary control bytes in both original and proposed content while allowing text whitespace', async () => {
    const { manager, request, file } = await fixture();
    const controls = [...Array.from({ length: 9 }, (_, i) => i), 0x0b, 0x0c,
      ...Array.from({ length: 18 }, (_, i) => 0x0e + i), 0x7f];
    for (const code of controls) {
      await writeFile(file, Buffer.from([0x61, code, 0x62]));
      await expect(manager.propose(request)).rejects.toThrow(/binary/i);
      await expect(manager.propose({ ...request, newContent: `a${String.fromCharCode(code)}b` })).rejects.toThrow();
      await expect(manager.propose({ ...request, operation: 'create', relativePath: 'new.txt', newContent: `a${String.fromCharCode(code)}b` })).rejects.toThrow();
    }
    expect((manager as any).proposals.size).toBe(0);
    await writeFile(file, '中文\tline\r\n');
    const proposal = await manager.propose({ ...request, newContent: '中文\tnew\r\n' });
    expect(proposal.oldContent).toBe('中文\tline\r\n');
    expect(proposal.newContent).toBe('中文\tnew\r\n');
  });
  it('rejects invisible direction and format controls in every path component', async () => {
    const { manager, request } = await fixture();
    const controls = [0x00ad, 0x034f, 0x061c, 0x115f, 0x1160, 0x180e,
      ...Array.from({ length: 5 }, (_, i) => 0x200b + i),
      ...Array.from({ length: 5 }, (_, i) => 0x202a + i),
      ...Array.from({ length: 16 }, (_, i) => 0x2060 + i),
      0x3164, 0xfe00, 0xfe0f, 0xfeff, 0xffa0, 0x1bca0, 0xe0001, 0xe0100];
    for (const code of controls) {
      const control = String.fromCodePoint(code);
      for (const relativePath of [`file${control}.txt`, `dir${control}/file.txt`]) {
        for (const operation of ['create', 'modify'] as const) {
          await expect(manager.propose({ ...request, relativePath, operation })).rejects.toThrow('Invalid or unsafe relative path');
        }
      }
    }
    expect((manager as any).proposals.size).toBe(0);
  });
  it('allows ordinary Unicode characters in approval paths', async () => {
    const { manager, request, root } = await fixture();
    for (const relativePath of ['中文.txt', 'café.txt', '😀.txt', 'e\u0301.txt']) {
      const proposal = await manager.propose({ ...request, operation: 'create', relativePath });
      expect(proposal.relativePath).toBe(relativePath);
      expect(proposal.status).toBe('pending');
      expect(manager.reject(proposal.id).status).toBe('rejected');
    }
    await mkdir(path.join(root, '目录'));
    const proposal = await manager.propose({ ...request, operation: 'create', relativePath: '目录/文件.txt' });
    expect(proposal.status).toBe('pending');
  });
  it('rejects symlinked components and target swaps', async () => {
    const { manager, request, root, file } = await fixture();
    const outside = await mkdtemp(path.join(tmpdir(), 'kagent-outside-')); dirs.push(outside);
    await writeFile(path.join(outside, 'file.txt'), 'outside');
    const link = path.join(root, 'link');
    try { await symlink(outside, link, 'junction'); } catch (e) {
      if (process.platform === 'win32' && (e as NodeJS.ErrnoException).code === 'EPERM') return;
      throw e;
    }
    await expect(manager.propose({ ...request, relativePath: 'link/file.txt' })).rejects.toThrow();
    const proposal = await manager.propose(request);
    await rm(file);
    await mkdir(file);
    expect((await manager.approve(proposal.id)).status).toBe('failed');
    expect(await readFile(path.join(outside, 'file.txt'), 'utf8')).toBe('outside');
  });
  it('does not retain a proposal cancelled during read-only inspection', async () => {
    const { manager, request, file } = await fixture();
    const controller = new AbortController();
    const pending = manager.propose(request, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow('cancelled');
    expect((manager as any).proposals.size).toBe(0);
    expect(await readFile(file, 'utf8')).toBe('before\n');
  });
  it('does not mutate when already cancelled or cancelled during asynchronous path checking', async () => {
    const { manager, request, root, file } = await fixture();
    const aborted = new AbortController();
    aborted.abort();
    const first = await manager.propose(request);
    expect((await manager.approve(first.id, aborted.signal)).status).toBe('cancelled');
    expect(await readFile(file, 'utf8')).toBe('before\n');
    await expect(manager.approve(first.id)).rejects.toThrow();

    const pending = await manager.propose(request);
    const modifyController = new AbortController();
    const modifying = manager.approve(pending.id, modifyController.signal);
    modifyController.abort();
    expect((await modifying).status).toBe('cancelled');
    expect(await readFile(file, 'utf8')).toBe('before\n');

    const create = await manager.propose({ ...request, operation: 'create', relativePath: 'new.txt' });
    const createController = new AbortController();
    const creating = manager.approve(create.id, createController.signal);
    createController.abort();
    expect((await creating).status).toBe('cancelled');
    await expect(readFile(path.join(root, 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('claims a proposal once for concurrent approvals and has no restart recovery', async () => {
    const { manager, request } = await fixture();
    const proposal = await manager.propose(request);
    const approval = manager.approve(proposal.id);
    expect(() => manager.reject(proposal.id)).toThrow();
    await expect(manager.approve(proposal.id)).rejects.toThrow();
    expect((await approval).status).toBe('approved');
    expect(new ChangeApprovalManager().get(proposal.id)).toBeUndefined();
  });
});
