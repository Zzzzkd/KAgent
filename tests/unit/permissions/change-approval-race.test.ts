import { mkdtemp, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({ beforeOpen: undefined as undefined | (() => Promise<void>), afterOpen: undefined as undefined | (() => Promise<void>), noIdentity: false, zeroDevice: false, reads: 0, closes: 0 }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: async (...args: Parameters<typeof actual.open>) => {
    if (fault.beforeOpen) await fault.beforeOpen();
    const handle = await actual.open(...args);
    const read = handle.readFile.bind(handle);
    handle.readFile = (async (...readArgs: Parameters<typeof handle.readFile>) => {
      fault.reads++;
      return read(...readArgs);
    }) as typeof handle.readFile;
    if (fault.noIdentity || fault.zeroDevice) {
      const stat = handle.stat.bind(handle);
      handle.stat = (async (...statArgs: Parameters<typeof handle.stat>) => {
        const result = await stat(...statArgs);
        return Object.assign(result, fault.noIdentity ? { ino: 0n } : { dev: 0n });
      }) as typeof handle.stat;
    }
    const close = handle.close.bind(handle);
    handle.close = async () => { fault.closes++; await close(); };
    if (fault.afterOpen) await fault.afterOpen();
    return handle;
  } };
});
import { ChangeApprovalManager } from '../../../src/main/permissions/change-approval';
import { PermissionService } from '../../../src/main/permissions/permission-service';

let base = '';
const authorization = { assertCurrent: async () => {} };
afterEach(async () => {
  fault.beforeOpen = undefined; fault.afterOpen = undefined; fault.noIdentity = false; fault.zeroDevice = false; fault.reads = 0; fault.closes = 0;
  if (base) await rm(base, { recursive: true, force: true });
});
async function fixture() {
  base = await mkdtemp(path.join(tmpdir(), 'kagent-approval-race-'));
  const root = path.join(base, 'root');
  const dir = path.join(root, 'dir');
  const outside = path.join(base, 'outside');
  const privatePath = path.join(base, 'private');
  await mkdir(dir, { recursive: true }); await mkdir(outside); await mkdir(privatePath);
  await writeFile(path.join(dir, 'file.txt'), 'inside');
  await writeFile(path.join(outside, 'file.txt'), 'secret');
  const permissions = new PermissionService({ userData: privatePath, systemPaths: [] });
  return { root, dir, outside, permissions, request: { workspaceRoot: root, relativePath: 'dir/file.txt', operation: 'modify' as const, newContent: 'new', description: 'race' } };
}
it('rejects a parent junction swapped before open without reading the external file', async () => {
  const { root, dir, outside, request, permissions } = await fixture();
  fault.beforeOpen = async () => {
    await rename(dir, path.join(root, 'saved'));
    await symlink(outside, dir, 'junction');
  };
  const manager = new ChangeApprovalManager(undefined, permissions);
  await expect(manager.propose(request, authorization)).rejects.toThrow();
  expect(fault.reads).toBe(0);
  expect(fault.closes).toBe(1);
  expect((manager as any).proposals.size).toBe(0);
});
it('fails closed when the opened file identity is unavailable', async () => {
  const { request, permissions } = await fixture();
  fault.noIdentity = true;
  const manager = new ChangeApprovalManager(undefined, permissions);
  await expect(manager.propose(request, authorization)).rejects.toThrow(/identity/i);
  expect(fault.reads).toBe(0);
  expect(fault.closes).toBe(1);
  expect((manager as any).proposals.size).toBe(0);
});
it('rejects a replacement after open before reading the stale handle', async () => {
  const { dir, request, permissions } = await fixture();
  fault.afterOpen = async () => {
    await rename(path.join(dir, 'file.txt'), path.join(dir, 'old.txt'));
    await writeFile(path.join(dir, 'file.txt'), 'replacement');
  };
  const manager = new ChangeApprovalManager(undefined, permissions);
  await expect(manager.propose(request, authorization)).rejects.toThrow(/identity/i);
  expect(fault.reads).toBe(0);
  expect(fault.closes).toBe(1);
  expect((manager as any).proposals.size).toBe(0);
});
it('keeps nonzero bigint inode checks when the opened handle reports dev zero', async () => {
  const { request, permissions } = await fixture();
  fault.zeroDevice = true;
  const manager = new ChangeApprovalManager(undefined, permissions);
  const proposal = await manager.propose(request, authorization);
  expect(proposal.oldContent).toBe('inside');
  expect(fault.reads).toBe(1);
  expect(fault.closes).toBe(1);
  manager.discard(proposal.id);
});
