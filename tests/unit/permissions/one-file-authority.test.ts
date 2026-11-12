import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => ({ opens: [] as string[], reads: [] as string[], enumerations: [] as string[],
  afterOpen: undefined as undefined | (() => void | Promise<void>),
  afterRead: undefined as undefined | (() => void | Promise<void>),
  afterClose: undefined as undefined | ((filename: string) => void | Promise<void>) }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual,
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      io.enumerations.push(String(args[0]));
      return actual.readdir(...args);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const filename = String(args[0]); io.opens.push(filename);
      const handle = await actual.open(...args);
      const read = handle.read.bind(handle), readFile = handle.readFile.bind(handle);
      handle.read = (async (...input: Parameters<typeof handle.read>) => {
        io.reads.push(filename);
        const result = await read(...input);
        await io.afterRead?.();
        return result;
      }) as typeof handle.read;
      handle.readFile = (async (...input: Parameters<typeof handle.readFile>) => {
        io.reads.push(filename);
        const result = await readFile(...input);
        await io.afterRead?.();
        return result;
      }) as typeof handle.readFile;
      const close = handle.close.bind(handle);
      handle.close = async () => { await close(); await io.afterClose?.(filename); };
      await io.afterOpen?.();
      return handle;
    },
  };
});

import { ChangeApprovalManager } from '../../../src/main/permissions/change-approval';
import { FileRecoveryStore } from '../../../src/main/permissions/file-recovery';
import { OneFileAuthority, type OneFileSelection } from '../../../src/main/permissions/one-file-authority';
import { PermissionService, type ExactFileToken } from '../../../src/main/permissions/permission-service';
import { applicationWriteLease } from '../../../src/main/permissions/write-lease';

const directories: string[] = [];
afterEach(async () => {
  io.afterOpen = undefined; io.afterRead = undefined; io.afterClose = undefined;
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })));
  io.opens = []; io.reads = []; io.enumerations = [];
});

async function fixture(existing = true) {
  const base = await fs.mkdtemp(path.join(tmpdir(), 'kagent-one-file-')); directories.push(base);
  const desktop = path.join(base, 'desktop'), privateRoot = path.join(base, 'private'), system = path.join(base, 'system'), install = path.join(base, 'install');
  await Promise.all([desktop, privateRoot, system, install].map(directory => fs.mkdir(directory)));
  const file = path.join(desktop, 'answer.txt'), sibling = path.join(desktop, 'secret.txt');
  if (existing) await fs.writeFile(file, 'before');
  await fs.writeFile(sibling, 'unrelated');
  const permissions = new PermissionService({ userData: privateRoot, systemPaths: [system], installPaths: [install] });
  const authority = new OneFileAuthority(permissions);
  const recovery = new FileRecoveryStore(path.join(privateRoot, 'recovery'));
  const manager = new ChangeApprovalManager(recovery, permissions);
  const state = { active: true };
  const binding = { assertCurrent: vi.fn(async () => { if (!state.active) throw new Error('Owner expired'); }) };
  const selection = await authority.select(file, binding);
  const request = { workspaceRoot: desktop, relativePath: 'answer.txt', operation: existing ? 'modify' as const : 'create' as const,
    newContent: 'after', description: 'save answer' };
  return { base, desktop, privateRoot, system, install, file, sibling, permissions, authority, recovery, manager, state, binding, selection, request };
}

describe('exact one-file authority', () => {
  it('selects only metadata and never registers or enumerates the parent workspace', async () => {
    const { selection, file, permissions, authority, binding } = await fixture();
    expect(selection.absolutePath).toBe(file);
    expect(selection.fileIdentity?.kind).toBe('file');
    expect(Object.isFrozen(selection)).toBe(true);
    expect(io.opens).toEqual([]); expect(io.reads).toEqual([]); expect(io.enumerations).toEqual([]);
    expect((permissions as unknown as { workspaces: Map<string, unknown> }).workspaces.size).toBe(0);
    expect(() => authority.authorizeChange(selection, 'create', binding)).toThrow();
    expect(io.opens).toEqual([]);
  });

  it.each([false, true])('writes only the selected file (existing=%s) without granting its parent', async existing => {
    const { authority, selection, binding, manager, request, file, sibling, permissions } = await fixture(existing);
    const authorization = authority.authorizeChange(selection, request.operation, binding);
    const proposal = await manager.propose(request, authorization);
    expect(proposal).not.toHaveProperty('exactFile');
    expect(proposal).not.toHaveProperty('exactReservation');
    expect(proposal.oldContent).toBe(existing ? 'before' : null);
    expect((await manager.approve(proposal.id)).status).toBe('approved');
    expect(await fs.readFile(file, 'utf8')).toBe('after');
    expect(await fs.readFile(sibling, 'utf8')).toBe('unrelated');
    expect(io.enumerations.filter(directory => directory.startsWith(selection.parent))).toEqual([]);
    expect(io.opens.filter(opened => opened === sibling || opened === selection.parent)).toEqual([]);
    expect((permissions as unknown as { workspaces: Map<string, unknown> }).workspaces.size).toBe(0);
    expect(() => authority.authorizeChange(selection, request.operation, binding)).toThrow();
  });

  it('rejects copied selections, forged tokens and tokens from another authority instance', async () => {
    const { authority, selection, binding, manager, request, privateRoot } = await fixture();
    expect(() => authority.authorizeChange({ ...selection }, 'modify', binding)).toThrow();
    await expect(manager.propose(request, { ...binding, exactFile: {} as ExactFileToken })).rejects.toThrow();
    const other = new PermissionService({ userData: privateRoot, systemPaths: [] });
    const otherManager = new ChangeApprovalManager(undefined, other);
    await expect(otherManager.propose(request, authority.authorizeChange(selection, 'modify', binding))).rejects.toThrow();
    expect(io.opens).toEqual([]);
  });

  it('claims a token before awaiting and refuses replay across managers and after rejection', async () => {
    const { authority, selection, binding, manager, request, permissions } = await fixture(false);
    const authorization = authority.authorizeChange(selection, 'create', binding);
    const pending = manager.propose(request, authorization);
    const other = new ChangeApprovalManager(undefined, permissions);
    await expect(other.propose(request, authorization)).rejects.toThrow();
    const proposal = await pending;
    manager.reject(proposal.id);
    await expect(manager.propose(request, authorization)).rejects.toThrow();
    expect(io.opens).toEqual([]);
  });

  it('does not accept a sibling, parent, changed operation, patch, or read token as a write grant', async () => {
    const { authority, selection, binding, manager, request, base, permissions } = await fixture();
    const authorization = authority.authorizeChange(selection, 'modify', binding);
    for (const wrong of [{ ...request, relativePath: 'secret.txt' }, { ...request, workspaceRoot: base }, { ...request, operation: 'create' as const }])
      await expect(manager.propose(wrong, authorization)).rejects.toThrow();
    await expect(manager.proposePatch({ workspaceRoot: request.workspaceRoot, relativePath: request.relativePath,
      expectedVersion: createHash('sha256').update('before').digest('hex'), edits: [{ oldText: 'before', newText: 'after' }], description: 'patch' }, authorization)).rejects.toThrow('full-file');
    const readSelection = await authority.select(selection.absolutePath, binding);
    const read = permissions.issueExactFile(readSelection, 'read', binding);
    await expect(manager.propose(request, { ...binding, exactFile: read })).rejects.toThrow();
    expect(io.opens).toEqual([]);
  });

  it.each(['owner', 'selection'] as const)('rejects %s revocation before preparation opens content', async kind => {
    const { authority, selection, binding, manager, request, state } = await fixture();
    const authorization = authority.authorizeChange(selection, 'modify', binding);
    if (kind === 'owner') state.active = false; else authority.revoke(selection);
    await expect(manager.propose(request, authorization)).rejects.toThrow();
    expect(io.opens).toEqual([]);
  });

  it('rechecks revoked exact authority after waiting for the global write lease', async () => {
    const { authority, selection, binding, manager, request, file, recovery } = await fixture();
    const proposal = await manager.propose(request, authority.authorizeChange(selection, 'modify', binding));
    const prepare = vi.spyOn(recovery, 'prepare');
    const release = await applicationWriteLease.acquire();
    const pending = manager.approve(proposal.id);
    authority.revoke(selection); release();
    expect((await pending).status).toBe('failed');
    expect(prepare).not.toHaveBeenCalled();
    expect(await fs.readFile(file, 'utf8')).toBe('before');
  });

  it('rejects protected destinations, including registered managed directories', async () => {
    const { authority, binding, privateRoot, system, install, permissions } = await fixture();
    const managed = path.join(privateRoot, 'workspaces', 'task');
    await fs.mkdir(managed, { recursive: true }); await permissions.registerManagedWorkspace(managed);
    for (const directory of [privateRoot, system, install, managed])
      await expect(authority.select(path.join(directory, 'new.txt'), binding)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(io.opens).toEqual([]);
  });

  it('rejects unsafe names, missing parents, directory targets, junctions and hard links', async () => {
    const { authority, binding, desktop, file, sibling } = await fixture();
    for (const basename of ['..', 'con.txt', 'bad:name', 'trailing.', '.kagent-recovery'])
      await expect(authority.select(`${desktop}${path.sep}${basename}`, binding)).rejects.toThrow();
    await expect(authority.select(path.join(desktop, 'missing', 'new.txt'), binding)).rejects.toThrow();
    await expect(authority.select(desktop, binding)).rejects.toThrow();
    const linked = path.join(desktop, 'linked');
    await fs.symlink(desktop, linked, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(authority.select(path.join(linked, 'answer.txt'), binding)).rejects.toThrow();
    await fs.link(sibling, path.join(desktop, 'hard.txt'));
    await expect(authority.select(path.join(desktop, 'hard.txt'), binding)).rejects.toThrow();
    expect(io.opens).toEqual([]);
    expect(await fs.readFile(file, 'utf8')).toBe('before');
  });

  it.each(['parent', 'file', 'protection'] as const)('rejects replaced %s identity before content opens', async kind => {
    const { authority, selection, binding, manager, request, desktop, file, base, privateRoot } = await fixture();
    const authorization = authority.authorizeChange(selection, 'modify', binding);
    if (kind === 'parent') { await fs.rename(desktop, path.join(base, 'old-desktop')); await fs.mkdir(desktop); await fs.writeFile(file, 'before'); }
    if (kind === 'file') { await fs.rename(file, path.join(desktop, 'old-answer.txt')); await fs.writeFile(file, 'before'); }
    if (kind === 'protection') { await fs.rename(privateRoot, path.join(base, 'old-private')); await fs.mkdir(privateRoot); }
    await expect(manager.propose(request, authorization)).rejects.toThrow();
    expect(io.opens).toEqual([]);
  });

  it('keeps an absent-target race a conflict and never overwrites the new file', async () => {
    const { authority, selection, binding, manager, request, file } = await fixture(false);
    const proposal = await manager.propose(request, authority.authorizeChange(selection, 'create', binding));
    await fs.writeFile(file, 'racing writer');
    expect((await manager.approve(proposal.id)).status).toBe('conflict');
    expect(await fs.readFile(file, 'utf8')).toBe('racing writer');
    expect(io.opens).toEqual([]);
  });

  it('discards the reserved grant and does not leave usable authority after failed preparation', async () => {
    const { authority, selection, binding, manager, request } = await fixture();
    const authorization = authority.authorizeChange(selection, 'modify', binding);
    const proposal = await manager.propose(request, authorization);
    manager.discard(proposal.id);
    await expect(manager.approve(proposal.id)).rejects.toThrow();
    await expect(manager.propose(request, authorization)).rejects.toThrow();
    await expect(authority.readText(selection, { ...binding, maxBytes: 64 })).rejects.toThrow();
  });

  it('consumes the exact grant when invalid content makes preparation fail', async () => {
    const { authority, selection, binding, manager, request, file } = await fixture();
    const authorization = authority.authorizeChange(selection, 'modify', binding);
    await fs.writeFile(file, Buffer.from([0]));
    await expect(manager.propose(request, authorization)).rejects.toThrow();
    await fs.writeFile(file, 'before');
    await expect(manager.propose(request, authorization)).rejects.toThrow();
    expect(() => authority.authorizeChange(selection, 'modify', binding)).toThrow();
  });

  it('stops exact preview reads when its owner expires between read chunks', async () => {
    const { authority, selection, binding, manager, request, state } = await fixture();
    io.afterRead = () => { state.active = false; };
    await expect(manager.propose(request, authority.authorizeChange(selection, 'modify', binding))).rejects.toThrow();
    expect(io.reads).toHaveLength(1);
  });

  it('cannot read an originally absent target using its create reservation', async () => {
    const { permissions, selection, binding } = await fixture(false);
    const token = permissions.issueExactFile(selection, 'create', binding);
    const reservation = permissions.reserveExactFile(token, selection.parent, selection.basename, 'create');
    await expect(permissions.assertExactFile(reservation, selection.parent, selection.basename, 'read')).rejects.toThrow();
    permissions.releaseExactFile(reservation);
    expect(io.opens).toEqual([]);
  });

  it.each([false, true])('returns the opened writer identity even if the path changes during close (existing=%s)', async existing => {
    const { authority, selection, binding, manager, request, file } = await fixture(existing);
    const proposal = await manager.propose(request, authority.authorizeChange(selection, request.operation, binding));
    const original = `${file}.written`;
    io.afterClose = async filename => {
      if (filename !== file) return;
      io.afterClose = undefined;
      await fs.rename(file, original); await fs.writeFile(file, 'after');
    };
    const result = await manager.approve(proposal.id);
    expect(result.status).toBe('approved');
    const written = await fs.lstat(original, { bigint: true }), replacement = await fs.lstat(file, { bigint: true });
    expect(result.writtenIdentity?.ino).toBe(written.ino.toString());
    expect(result.writtenIdentity?.ino).not.toBe(replacement.ino.toString());
  });
});

describe('fresh one-file history actions', () => {
  it('bounds reads, permits one read then a restore proposal, and requires a fresh selection afterwards', async () => {
    const { authority, selection, binding, manager, request, file } = await fixture();
    expect(await authority.readText(selection, { ...binding, maxBytes: 64 })).toBe('before');
    await expect(authority.readText(selection, { ...binding, maxBytes: 64 })).rejects.toThrow();
    const proposal = await manager.propose(request, authority.authorizeChange(selection, 'modify', binding));
    expect((await manager.approve(proposal.id)).status).toBe('approved');
    await expect(authority.revealPath(selection, binding)).rejects.toThrow();
    const fresh = await authority.select(file, binding);
    expect(await authority.readText(fresh, { ...binding, maxBytes: 64 })).toBe('after');
    expect(io.enumerations.filter(directory => directory.startsWith(selection.parent))).toEqual([]);
  });

  it('reveals only a freshly validated exact path without opening content', async () => {
    const { authority, selection, binding, file } = await fixture();
    expect(await authority.revealPath(selection, binding)).toBe(file);
    await expect(authority.revealPath(selection, binding)).rejects.toThrow();
    expect(io.opens).toEqual([]); expect(io.reads).toEqual([]); expect(io.enumerations).toEqual([]);
  });

  it('rejects oversized, binary and invalid UTF-8 reads without returning content', async () => {
    const { authority, binding, file } = await fixture();
    for (const [bytes, maximum] of [[Buffer.alloc(65, 65), 64], [Buffer.from([0]), 64], [Buffer.from([0xc0, 0xaf]), 64]] as const) {
      await fs.writeFile(file, bytes);
      const selected = await authority.select(file, binding);
      await expect(authority.readText(selected, { ...binding, maxBytes: maximum })).rejects.toThrow();
    }
    const selected = await authority.select(file, binding);
    await expect(authority.readText(selected, { ...binding, maxBytes: 1024 * 1024 + 1 })).rejects.toThrow();
  });

  it('rechecks revocation after opening and before the first content read', async () => {
    const { authority, selection, binding } = await fixture();
    io.afterOpen = () => authority.revoke(selection);
    await expect(authority.readText(selection, { ...binding, maxBytes: 64 })).rejects.toThrow();
    expect(io.reads).toEqual([]);
  });

  it('withholds content if the owner expires during the read', async () => {
    const { authority, selection, binding, state } = await fixture();
    io.afterRead = () => { state.active = false; };
    await expect(authority.readText(selection, { ...binding, maxBytes: 64 })).rejects.toThrow();
  });

  it('does not accept a reconstructed historical selection as authority', async () => {
    const { authority, selection, binding } = await fixture();
    const copy = JSON.parse(JSON.stringify(selection)) as OneFileSelection;
    await expect(authority.readText(copy, { ...binding, maxBytes: 64 })).rejects.toThrow();
    await expect(authority.revealPath(copy, binding)).rejects.toThrow();
    expect(io.opens).toEqual([]);
  });
});
