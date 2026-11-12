import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({ enabled: false, sensitiveFailure: false, stage: '' }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: async (...args: Parameters<typeof actual.open>) => {
    if (fault.sensitiveFailure && typeof args[1] === 'number' && (args[1] & 2) === 2) {
      throw new Error(`secret-token ${String(args[0])}`);
    }
    const handle = await actual.open(...args);
    if (fault.stage === 'backup' && args[1] === 'wx+') handle.sync = async () => { throw new Error('backup sync failed'); };
    if (typeof args[1] === 'number' && (args[1] & 2) === 2) {
      if (fault.stage === 'truncate') handle.truncate = async () => { throw new Error('truncate failed'); };
      if (fault.stage === 'sync') handle.sync = async () => { throw new Error('sync failed'); };
    }
    if (fault.enabled && typeof args[1] === 'number' && (args[1] & 2) === 2) {
      const write = handle.write.bind(handle);
      handle.write = (async (buffer: Buffer, offset: number, _length: number, position: number) => {
        await write(buffer, offset, 2, position);
        throw new Error('injected I/O failure');
      }) as unknown as typeof handle.write;
    }
    return handle;
  } };
});
import { ChangeApprovalManager } from '../../../src/main/permissions/change-approval';
import { FileRecoveryStore } from '../../../src/main/permissions/file-recovery';
import { PermissionService } from '../../../src/main/permissions/permission-service';

let base = '';
let root = '';
const authorization = { assertCurrent: async () => {} };
async function fixture() {
  base = await mkdtemp(path.join(tmpdir(), 'kagent-stage-fault-'));
  root = path.join(base, 'workspace');
  const privatePath = path.join(base, 'private');
  await mkdir(root); await mkdir(privatePath);
  const permissions = new PermissionService({ userData: privatePath, systemPaths: [] });
  return new ChangeApprovalManager(new FileRecoveryStore(path.join(privatePath, 'recovery')), permissions);
}
afterEach(async () => { fault.enabled = false; fault.sensitiveFailure = false; fault.stage = ''; if (base) await rm(base, { recursive: true, force: true }); });
it.each(['backup', 'truncate', 'sync'])('retains a valid original across %s failure', async stage => {
  const manager = await fixture();
  const file = path.join(root, 'file.txt'); await writeFile(file, 'before');
  const proposal = await manager.propose({ workspaceRoot: root, relativePath: 'file.txt', operation: 'modify', newContent: 'new', description: 'test' }, authorization);
  fault.stage = stage;
  const result = await manager.approve(proposal.id);
  expect(result.status).toBe('failed');
  if (stage === 'backup') {
    expect(await readFile(file, 'utf8')).toBe('before');
    expect(result.error).toContain('无法安全保存');
  } else {
    const capsule = JSON.parse(await readFile(result.recoveryPath!, 'utf8'));
    expect(Buffer.from(capsule.originalBase64, 'base64').toString()).toBe('before');
    expect(result.error).toContain('可能已留下部分修改');
  }
});
it('does not expose sensitive pre-mutation error details', async () => {
  const manager = await fixture();
  const file = path.join(root, 'file.txt');
  await writeFile(file, 'before');
  const proposal = await manager.propose({ workspaceRoot: root, relativePath: 'file.txt', operation: 'modify', newContent: 'after', description: 'test' }, authorization);
  fault.sensitiveFailure = true;
  const result = await manager.approve(proposal.id);
  expect(result.status).toBe('failed');
  expect(result.error).toBe('审批失败，未开始写入。');
  expect(result.error).not.toContain(root);
  expect(result.error).not.toContain('secret-token');
  expect(manager.get(proposal.id)).toBeUndefined();
  expect(await readFile(file, 'utf8')).toBe('before');
});
it('reports possible partial changes after a write fails', async () => {
  const manager = await fixture();
  const file = path.join(root, 'file.txt');
  await writeFile(file, 'before');
  const proposal = await manager.propose({ workspaceRoot: root, relativePath: 'file.txt', operation: 'modify', newContent: 'after!', description: 'test' }, authorization);
  fault.enabled = true;
  const result = await manager.approve(proposal.id);
  expect(result.status).toBe('failed');
  expect(result.error).toContain('可能已留下部分修改');
  expect(await readFile(file, 'utf8')).toBe('af' + 'fore');
  const capsule = JSON.parse(await readFile(result.recoveryPath!, 'utf8'));
  expect(Buffer.from(capsule.originalBase64, 'base64').toString('utf8')).toBe('before');
  expect(capsule.relativePath).toBe('file.txt');
  expect(manager.get(proposal.id)).toBeUndefined();
});
