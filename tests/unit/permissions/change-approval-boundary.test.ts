import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => ({ opens: 0, writes: 0, target: '',
  afterCreate: undefined as undefined | (() => Promise<void>),
  afterCreateSync: undefined as undefined | (() => Promise<void>) }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: async (...args: Parameters<typeof actual.open>) => {
    io.opens++;
    const handle = await actual.open(...args);
    if (String(args[0]) === io.target) {
      const write = handle.write.bind(handle);
      handle.write = (async (...writeArgs: Parameters<typeof handle.write>) => {
        io.writes++;
        return write(...writeArgs);
      }) as typeof handle.write;
      const writeFile = handle.writeFile.bind(handle);
      handle.writeFile = (async (...writeArgs: Parameters<typeof handle.writeFile>) => {
        io.writes++;
        return writeFile(...writeArgs);
      }) as typeof handle.writeFile;
      if (args[1] === 'wx+' && io.afterCreate) await io.afterCreate();
      if (args[1] === 'wx+' && io.afterCreateSync) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => { await sync(); await io.afterCreateSync!(); };
      }
    }
    return handle;
  } };
});

import { ChangeApprovalManager, type ChangeAuthorization, type ChangeRequest } from '../../../src/main/permissions/change-approval';
import { FileRecoveryStore } from '../../../src/main/permissions/file-recovery';
import { PermissionService } from '../../../src/main/permissions/permission-service';
import { applicationWriteLease } from '../../../src/main/permissions/write-lease';

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); io.opens = 0; io.writes = 0; io.target = ''; io.afterCreate = undefined; io.afterCreateSync = undefined;
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function fixture(operation: 'create' | 'modify' = 'modify') {
  const base = await mkdtemp(path.join(tmpdir(), 'kagent-write-boundary-')); directories.push(base);
  const root = path.join(base, 'workspace');
  const parent = path.join(root, 'dir');
  const privatePath = path.join(base, 'private');
  await mkdir(parent, { recursive: true }); await mkdir(privatePath);
  const file = path.join(parent, 'file.txt');
  if (operation === 'modify') await writeFile(file, 'before');
  io.target = file;
  const recovery = new FileRecoveryStore(path.join(privatePath, 'recovery'));
  const permissions = new PermissionService({ userData: privatePath, systemPaths: [] });
  const state = { active: true };
  const authorization: ChangeAuthorization = { assertCurrent: vi.fn(async () => {
    if (!state.active) throw new Error('Authorization expired');
  }) };
  const request: ChangeRequest = { workspaceRoot: root, relativePath: 'dir/file.txt', operation, newContent: 'after', description: 'boundary' };
  const manager = new ChangeApprovalManager(recovery, permissions);
  return { base, root, parent, privatePath, file, recovery, permissions, state, authorization, request, manager };
}

describe('live file change authority', () => {
  it('requires an authorization before reading and keeps authority out of public copies', async () => {
    const { manager, request, authorization } = await fixture();
    await expect(manager.propose(request, undefined as unknown as ChangeAuthorization)).rejects.toThrow('authorization');
    expect(io.opens).toBe(0);
    const proposal = await manager.propose({ ...request, authorization: 'untrusted' } as ChangeRequest, authorization);
    expect(proposal).not.toHaveProperty('authorization');
    expect(manager.get(proposal.id)).not.toHaveProperty('authorization');
    expect(JSON.stringify(proposal)).not.toContain('assertCurrent');
    expect(JSON.stringify(proposal)).not.toContain('ino');
    manager.discard(proposal.id);
    expect((manager as unknown as { boundaries: Map<string, unknown> }).boundaries.size).toBe(0);
  });

  it.each(['modify', 'patch'] as const)('rejects revoked authority before the first %s content read', async kind => {
    const { manager, request, authorization, state } = await fixture();
    state.active = false;
    const prepare = kind === 'modify' ? manager.propose(request, authorization) : manager.proposePatch({
      workspaceRoot: request.workspaceRoot, relativePath: request.relativePath, expectedVersion: createHash('sha256').update('before').digest('hex'),
      edits: [{ oldText: 'before', newText: 'after' }], description: 'patch'
    }, authorization);
    await expect(prepare).rejects.toThrow('Authorization expired');
    expect(io.opens).toBe(0);
    expect(io.writes).toBe(0);
  });

  it.each(['create', 'modify'] as const)('rechecks %s authority after waiting for the global write lease', async operation => {
    const { manager, request, authorization, state, file, recovery } = await fixture(operation);
    const proposal = await manager.propose(request, authorization);
    const prepare = vi.spyOn(recovery, 'prepare');
    const release = await applicationWriteLease.acquire();
    const pending = manager.approve(proposal.id);
    state.active = false;
    release();
    const result = await pending;
    expect(result.status).toBe('failed');
    expect(prepare).not.toHaveBeenCalled();
    if (operation === 'modify') expect(await readFile(file, 'utf8')).toBe('before');
    else await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(io.writes).toBe(0);
    await expect(manager.approve(proposal.id)).rejects.toThrow();
  });

  it('stops before mutation when authorization expires while recovery is waiting', async () => {
    const { manager, request, authorization, state, file, recovery } = await fixture();
    const proposal = await manager.propose(request, authorization);
    const entered = deferred(); const resume = deferred();
    const prepare = recovery.prepare.bind(recovery);
    vi.spyOn(recovery, 'prepare').mockImplementation(async input => {
      const capsule = await prepare(input); entered.resolve(); await resume.promise; return capsule;
    });
    io.target = file;
    const pending = manager.approve(proposal.id);
    await entered.promise; state.active = false; resume.resolve();
    expect((await pending).status).toBe('failed');
    expect(await readFile(file, 'utf8')).toBe('before');
    expect(io.writes).toBe(0);
    expect(await readdir(recovery.directory)).toEqual([]);
  });

  it.each(['modify', 'create', 'patch'] as const)('denies private %s through an ancestor root before file I/O', async kind => {
    const { base, privatePath, manager, authorization, request, recovery } = await fixture();
    const secret = path.join(privatePath, 'credentials.txt'); await writeFile(secret, 'private sentinel');
    const prepare = vi.spyOn(recovery, 'prepare');
    const input = { ...request, workspaceRoot: base, relativePath: kind === 'create' ? 'private/new.txt' : 'private/credentials.txt' };
    const pending = kind === 'patch' ? manager.proposePatch({ ...input,
      expectedVersion: createHash('sha256').update('private sentinel').digest('hex'), edits: [{ oldText: 'sentinel', newText: 'changed' }]
    }, authorization) : manager.propose({ ...input, operation: kind }, authorization);
    await expect(pending).rejects.toThrow('private');
    expect(io.opens).toBe(0); expect(io.writes).toBe(0); expect(prepare).not.toHaveBeenCalled();
    expect(await readFile(secret, 'utf8')).toBe('private sentinel');
    await expect(readFile(path.join(privatePath, 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('applies an exact patch with the same live boundary and one-shot approval', async () => {
    const { manager, request, authorization, file } = await fixture();
    const proposal = await manager.proposePatch({ ...request,
      expectedVersion: createHash('sha256').update('before').digest('hex'), edits: [{ oldText: 'before', newText: 'patched' }]
    }, authorization);
    expect(proposal.diff.after).toBe('patched');
    expect((await manager.approve(proposal.id)).status).toBe('approved');
    expect(await readFile(file, 'utf8')).toBe('patched');
    await expect(manager.approve(proposal.id)).rejects.toThrow();
  });
});

describe('file change target identity', () => {
  it.each([
    ['root', 'create'], ['root', 'modify'], ['parent', 'create'], ['parent', 'modify']
  ] as const)('refuses a replaced %s for %s even with matching contents', async (location, operation) => {
    const { manager, request, authorization, base, root, parent, file } = await fixture(operation);
    const proposal = await manager.propose(request, authorization);
    const originalDirectory = location === 'root' ? root : parent;
    const moved = path.join(base, 'saved');
    await rename(originalDirectory, moved);
    await mkdir(parent, { recursive: true });
    if (operation === 'modify') await writeFile(file, 'before');
    const result = await manager.approve(proposal.id);
    expect(result.status).toBe('conflict');
    if (operation === 'modify') {
      expect(await readFile(file, 'utf8')).toBe('before');
      expect(await readFile(path.join(moved, location === 'root' ? 'dir/file.txt' : 'file.txt'), 'utf8')).toBe('before');
    } else {
      await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(path.join(moved, location === 'root' ? 'dir/file.txt' : 'file.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect(io.writes).toBe(0);
  });

  it('binds the original file identity rather than accepting a same-content replacement', async () => {
    const { manager, request, authorization, file, parent } = await fixture();
    const proposal = await manager.propose(request, authorization);
    await rename(file, path.join(parent, 'original.txt')); await writeFile(file, 'before');
    expect((await manager.approve(proposal.id)).status).toBe('conflict');
    expect(await readFile(file, 'utf8')).toBe('before');
    expect(await readFile(path.join(parent, 'original.txt'), 'utf8')).toBe('before');
    expect(io.writes).toBe(0);
  });

  it('rechecks parent identity after recovery even if the named replacement has equal bytes', async () => {
    const { manager, request, authorization, file, parent, base, recovery } = await fixture();
    const proposal = await manager.propose(request, authorization);
    const prepare = recovery.prepare.bind(recovery);
    let replaced = false;
    vi.spyOn(recovery, 'prepare').mockImplementation(async input => {
      const capsule = await prepare(input);
      // Windows cannot rename a directory while it contains an opened file.
      // Move that named file first; its original handle remains open for the boundary check.
      await rename(file, path.join(base, 'opened-original.txt'));
      await rename(parent, path.join(base, 'saved')); await mkdir(parent); await writeFile(file, 'before');
      replaced = true;
      return capsule;
    });
    io.target = file;
    const result = await manager.approve(proposal.id);
    expect(replaced).toBe(true);
    expect(result.status).toBe('conflict');
    expect(await readFile(file, 'utf8')).toBe('before');
    expect(await readFile(path.join(base, 'opened-original.txt'), 'utf8')).toBe('before');
    expect(io.writes).toBe(0);
  });

  it('does not write through a created handle after its named target is replaced', async () => {
    const { manager, request, authorization, file, parent } = await fixture('create');
    const proposal = await manager.propose(request, authorization);
    io.target = file;
    io.afterCreate = async () => {
      await rename(file, path.join(parent, 'opened.txt')); await writeFile(file, 'external sentinel');
    };
    const result = await manager.approve(proposal.id);
    expect(result.status).toBe('failed'); expect(result.error).toContain('可能已留下部分修改');
    expect(io.writes).toBe(0);
    expect(await readFile(file, 'utf8')).toBe('external sentinel');
    expect(await readFile(path.join(parent, 'opened.txt'), 'utf8')).toBe('');
  });

  it('does not report success when a created target is replaced after its write', async () => {
    const { manager, request, authorization, file, parent } = await fixture('create');
    const proposal = await manager.propose(request, authorization);
    io.target = file;
    io.afterCreateSync = async () => {
      await rename(file, path.join(parent, 'written.txt')); await writeFile(file, 'external sentinel');
    };
    const result = await manager.approve(proposal.id);
    expect(result.status).toBe('failed'); expect(result.error).toContain('可能已留下部分修改');
    expect(await readFile(file, 'utf8')).toBe('external sentinel');
    expect(await readFile(path.join(parent, 'written.txt'), 'utf8')).toBe('after');
  });
});
