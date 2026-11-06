import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({ enabled: false, sensitiveFailure: false }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: async (...args: Parameters<typeof actual.open>) => {
    if (fault.sensitiveFailure && typeof args[1] === 'number' && (args[1] & 2) === 2) {
      throw new Error(`secret-token ${String(args[0])}`);
    }
    const handle = await actual.open(...args);
    if (fault.enabled && typeof args[1] === 'number' && (args[1] & 2) === 2) {
      const write = handle.write.bind(handle);
      handle.write = (async (buffer: Buffer, offset: number, _length: number, position: number) => {
        await write(buffer, offset, 2, position);
        throw new Error('injected I/O failure');
      }) as typeof handle.write;
    }
    return handle;
  } };
});
import { ChangeApprovalManager } from '../../../src/main/permissions/change-approval';

let root = '';
afterEach(async () => { fault.enabled = false; fault.sensitiveFailure = false; if (root) await rm(root, { recursive: true, force: true }); });
it('does not expose sensitive pre-mutation error details', async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kagent-sensitive-'));
  const file = path.join(root, 'file.txt');
  await writeFile(file, 'before');
  const manager = new ChangeApprovalManager();
  const proposal = await manager.propose({ workspaceRoot: root, relativePath: 'file.txt', operation: 'modify', newContent: 'after', description: 'test' });
  fault.sensitiveFailure = true;
  const result = await manager.approve(proposal.id);
  expect(result.status).toBe('failed');
  expect(result.error).toBe('审批失败，未开始写入。');
  expect(result.error).not.toContain(root);
  expect(result.error).not.toContain('secret-token');
  expect(manager.get(proposal.id)?.error).toBe(result.error);
  expect(await readFile(file, 'utf8')).toBe('before');
});
it('reports possible partial changes after a write fails', async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kagent-write-fault-'));
  const file = path.join(root, 'file.txt');
  await writeFile(file, 'before');
  const manager = new ChangeApprovalManager();
  const proposal = await manager.propose({ workspaceRoot: root, relativePath: 'file.txt', operation: 'modify', newContent: 'after!', description: 'test' });
  fault.enabled = true;
  const result = await manager.approve(proposal.id);
  expect(result.status).toBe('failed');
  expect(result.error).toContain('可能已留下部分修改');
  expect(await readFile(file, 'utf8')).toBe('af' + 'fore');
});
