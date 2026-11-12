import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile, symlink, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { FileRecoveryStore } from '../../../src/main/permissions/file-recovery';
import { ChangeApprovalManager } from '../../../src/main/permissions/change-approval';
import { PermissionService } from '../../../src/main/permissions/permission-service';

const { exportRecovery } = createRequire(import.meta.url)('../../../scripts/export-recovery.cjs');
const dirs: string[] = [];
const authorization = { assertCurrent: async () => {} };
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
async function fixture() {
  const base = await mkdtemp(path.join(tmpdir(), 'kagent-recovery-')); dirs.push(base);
  const root = path.join(base, 'workspace');
  const privatePath = path.join(base, 'private');
  await mkdir(root); await mkdir(privatePath);
  const directory = path.join(privatePath, 'recovery');
  const recovery = new FileRecoveryStore(directory);
  const file = path.join(root, 'original.txt');
  const original = Buffer.from('\ufeff中文\r\nbefore\n');
  await writeFile(file, original);
  const request = { workspaceRoot: root, relativePath: 'original.txt', operation: 'modify' as const, newContent: 'after', description: 'test' };
  const permissions = new PermissionService({ userData: privatePath, systemPaths: [] });
  return { root, directory, privatePath, recovery, file, original, request, permissions };
}

it('exports a checksum-verified byte exact original to a new file only', async () => {
  const { root, file, original, recovery, request } = await fixture();
  const capsule = await recovery.prepare({ ...request, id: randomUUID(), original });
  const destination = path.join(root, 'exported.txt');
  expect(exportRecovery(capsule, destination).bytes).toBe(original.length);
  expect(await readFile(destination)).toEqual(original);
  expect(() => exportRecovery(capsule, destination)).toThrow();
  await rm(file);
  expect(() => exportRecovery(capsule, file)).toThrow('separate file');
  const record = JSON.parse(await readFile(capsule, 'utf8'));
  await writeFile(capsule, JSON.stringify({ ...record, originalBase64: Buffer.from('tampered').toString('base64') }));
  expect(() => exportRecovery(capsule, path.join(root, 'bad.txt'))).toThrow('checksum');
});

it('fails closed before target mutation if recovery cannot be created', async () => {
  const { privatePath, original, file, request, permissions } = await fixture();
  const manager = new ChangeApprovalManager(new FileRecoveryStore(path.join(privatePath, 'missing-parent', 'recovery')), permissions);
  const proposal = await manager.propose(request, authorization);
  const result = await manager.approve(proposal.id);
  expect(result).toMatchObject({ status: 'failed', error: expect.stringContaining('无法安全保存') });
  expect(await readFile(file)).toEqual(original);
  expect(manager.get(proposal.id)).toBeUndefined();
});

it('enforces quota without deleting retained originals, including concurrent prepares', async () => {
  const { recovery, directory, request, permissions } = await fixture();
  const results = await Promise.allSettled(Array.from({ length: 33 }, () => recovery.prepare({ ...request, id: randomUUID(), original: Buffer.from('original') })));
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(32);
  expect(results.filter(r => r.status === 'rejected')).toHaveLength(1);
  expect(await readdir(directory)).toHaveLength(32);
  const manager = new ChangeApprovalManager(recovery, permissions);
  const proposal = await manager.propose(request, authorization);
  expect((await manager.approve(proposal.id)).status).toBe('failed');
});

it('removes successful originals and terminal proposals but tolerates cleanup failures', async () => {
  const { recovery, directory, request, file, permissions } = await fixture();
  const manager = new ChangeApprovalManager(recovery, permissions);
  const first = await manager.propose(request, authorization);
  expect((await manager.approve(first.id)).recoveryPath).toBeUndefined();
  expect(await readdir(directory)).toEqual([]);
  const second = await manager.propose({ ...request, newContent: 'after again' }, authorization);
  vi.spyOn(recovery, 'remove').mockRejectedValue(new Error('cleanup failure'));
  const result = await manager.approve(second.id);
  expect(result.status).toBe('approved');
  expect(await readFile(file, 'utf8')).toBe('after again');
  expect(result.recoveryPath).toBeTruthy();
  expect(manager.get(first.id)).toBeUndefined();
  expect(manager.get(second.id)).toBeUndefined();
});

it('detects an external edit or cancellation while the original is being backed up', async () => {
  const { recovery, directory, request, file, original, permissions } = await fixture();
  const prepare = recovery.prepare.bind(recovery);
  vi.spyOn(recovery, 'prepare').mockImplementation(async input => {
    const capsule = await prepare(input);
    await writeFile(file, 'external');
    return capsule;
  });
  const manager = new ChangeApprovalManager(recovery, permissions);
  const first = await manager.propose(request, authorization);
  expect((await manager.approve(first.id)).status).toBe('conflict');
  expect(await readFile(file, 'utf8')).toBe('external');
  expect(await readdir(directory)).toEqual([]);
  const controller = new AbortController();
  await writeFile(file, original);
  vi.mocked(recovery.prepare).mockImplementation(async input => { const capsule = await prepare(input); controller.abort(); return capsule; });
  const second = await manager.propose(request, authorization);
  expect((await manager.approve(second.id, controller.signal)).status).toBe('cancelled');
  expect(await readFile(file)).toEqual(original);
  expect(await readdir(directory)).toEqual([]);
});

it('refuses linked recovery directories and reserved proposal paths', async () => {
  const { root, directory, recovery, request, permissions } = await fixture();
  const outside = path.join(root, 'outside'); await mkdir(outside);
  await symlink(outside, directory, process.platform === 'win32' ? 'junction' : 'dir');
  await expect(recovery.prepare({ ...request, id: randomUUID(), original: Buffer.from('private') })).rejects.toThrow('无法安全保存');
  expect(await readdir(outside)).toEqual([]);
  const manager = new ChangeApprovalManager(recovery, permissions);
  for (const relativePath of ['.kagent-recovery/x.json', 'nested/.KAGENT-RECOVERY/x.json']) {
    await expect(manager.propose({ ...request, operation: 'create', relativePath }, authorization)).rejects.toThrow('unsafe');
  }
});
