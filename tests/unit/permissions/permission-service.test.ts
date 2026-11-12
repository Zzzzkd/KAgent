import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PermissionService } from '../../../src/main/permissions/permission-service';
import { Workspace, inspectDirectoryEntry } from '../../../src/main/workspace/workspace';

const io = vi.hoisted(() => ({ afterLstat: undefined as undefined | ((filename: string) => void) }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, lstat: async (...args: Parameters<typeof actual.lstat>) => {
    const result = await actual.lstat(...args);
    io.afterLstat?.(String(args[0]));
    return result;
  } };
});

let temp: string;
let userData: string;
let system: string;
let install: string;
let project: string;
let permissions: PermissionService;
beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'kagent-permissions-'));
  userData = path.join(temp, 'private'); system = path.join(temp, 'system');
  install = path.join(temp, 'installed'); project = path.join(temp, 'project');
  await Promise.all([userData, system, install, project].map(directory => fs.mkdir(directory)));
  await fs.writeFile(path.join(project, 'file.txt'), 'project content');
  await fs.writeFile(path.join(userData, 'secret.bin'), 'private');
  permissions = new PermissionService({ userData, systemPaths: [system], installPaths: [install] });
});
afterEach(async () => { io.afterLstat = undefined; vi.restoreAllMocks(); vi.unstubAllEnvs(); await fs.rm(temp, { recursive: true, force: true }); });

describe('PermissionService resource boundaries', () => {
  it('allows ordinary reads, existing-file modifications and absent-leaf creates', async () => {
    await expect(permissions.assertFileAccess(project, 'file.txt', 'read')).resolves.toBeUndefined();
    await expect(permissions.assertFileAccess(project, 'file.txt', 'modify')).resolves.toBeUndefined();
    await expect(permissions.assertFileAccess(project, 'new.txt', 'create')).resolves.toBeUndefined();
    await expect(permissions.assertFileAccess(project, '', 'read')).resolves.toBeUndefined();
    await expect(permissions.assertFileAccess(project, 'missing.txt', 'modify')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(permissions.assertFileAccess(project, 'file.txt', 'create')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect(permissions.assertFileAccess(project, 'missing/new.txt', 'create')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(permissions.assertFileAccess(project, '', 'create')).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(fs.lstat(path.join(project, 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('denies protected roots and exact volume roots without reading content', async () => {
    for (const root of [userData, system, install, path.parse(project).root]) {
      await expect(permissions.bindWorkspace(root)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    }
    await fs.mkdir(path.join(system, 'nested'));
    await expect(permissions.bindWorkspace(path.join(system, 'nested'))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect(permissions.assertFileAccess(userData, 'secret.bin', 'read')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(await fs.readFile(path.join(userData, 'secret.bin'), 'utf8')).toBe('private');
  });

  it('allows an ancestor workspace while excluding protected child targets', async () => {
    const workspace = await permissions.bindWorkspace(temp);
    await expect(workspace.resolve('project/file.txt')).resolves.toBe(path.join(project, 'file.txt'));
    for (const child of ['private', 'system', 'installed']) {
      await expect(workspace.resolve(child)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      await expect(permissions.assertFileAccess(temp, `${child}/new.txt`, 'create')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    }
    const lookalike = path.join(temp, 'private-copy'); await fs.mkdir(lookalike);
    await expect(permissions.assertWorkspace(lookalike)).resolves.toBeUndefined();
  });

  it('retains the first successful root identity instead of silently reauthorizing replacement', async () => {
    await permissions.bindWorkspace(project);
    await fs.rename(project, path.join(temp, 'saved-project'));
    await fs.mkdir(project); await fs.writeFile(path.join(project, 'file.txt'), 'project content');
    await expect(permissions.bindWorkspace(project)).rejects.toMatchObject({ code: 'IO_ERROR' });
    await expect(permissions.assertFileAccess(project, 'file.txt', 'modify')).rejects.toMatchObject({ code: 'IO_ERROR' });
  });

  it('fails closed when any protected root is replaced after binding', async () => {
    await permissions.bindWorkspace(project);
    await fs.rename(userData, path.join(temp, 'saved-private')); await fs.mkdir(userData);
    await expect(permissions.assertFileAccess(project, 'file.txt', 'read')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('fails closed for missing protection paths and never creates them', async () => {
    const missing = path.join(temp, 'missing');
    const unavailable = new PermissionService({ userData, systemPaths: [missing] });
    await expect(unavailable.assertWorkspace(project)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect(fs.lstat(missing)).rejects.toMatchObject({ code: 'ENOENT' });
    const missingPrivate = new PermissionService({ userData: missing, systemPaths: [] });
    await expect(missingPrivate.assertWorkspace(project)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('protects packaged app files as well as installation directories', async () => {
    const asar = path.join(project, 'app.asar'); await fs.writeFile(asar, 'packaged code');
    const service = new PermissionService({ userData, systemPaths: [], installPaths: [asar] });
    const workspace = await service.bindWorkspace(project);
    await expect(workspace.resolve('app.asar')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect(workspace.resolve('file.txt')).resolves.toBe(path.join(project, 'file.txt'));
    await fs.rename(asar, path.join(project, 'saved.asar')); await fs.writeFile(asar, 'packaged code');
    await expect(workspace.resolve('file.txt')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('rejects links and hard-linked write targets', async () => {
    await fs.symlink(userData, path.join(project, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(permissions.assertFileAccess(project, 'linked/secret.bin', 'read')).rejects.toMatchObject({ code: 'LINK_NOT_ALLOWED' });
    await expect(permissions.assertFileAccess(project, 'linked/new.txt', 'create')).rejects.toMatchObject({ code: 'LINK_NOT_ALLOWED' });
    await fs.link(path.join(userData, 'secret.bin'), path.join(project, 'linked-secret.bin'));
    await expect(permissions.assertFileAccess(project, 'linked-secret.bin', 'modify')).rejects.toMatchObject({ code: 'LINK_NOT_ALLOWED' });
  });
});

describe('managed workspace exceptions', () => {
  async function createManaged(name: string): Promise<string> {
    const root = path.join(userData, 'workspaces', name);
    await fs.mkdir(root, { recursive: true }); await fs.writeFile(path.join(root, 'file.txt'), name);
    return root;
  }

  it('allows only the exact registered root and does not expose it through ancestor grants', async () => {
    const first = await createManaged('first'); const second = await createManaged('second');
    await expect(permissions.bindWorkspace(first)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await permissions.registerManagedWorkspace(first);
    await expect(permissions.assertFileAccess(first, 'file.txt', 'modify')).resolves.toBeUndefined();
    await expect(permissions.assertWorkspace(second)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect(permissions.assertWorkspace(path.dirname(first))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect(permissions.assertFileAccess(temp, 'private/workspaces/first/file.txt', 'read')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await fs.mkdir(path.join(first, 'nested'));
    await expect(permissions.bindWorkspace(path.join(first, 'nested'))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('revokes already-issued handles when unregistered', async () => {
    const root = await createManaged('task'); await permissions.registerManagedWorkspace(root);
    const workspace = await permissions.bindWorkspace(root);
    permissions.unregisterManagedWorkspace(root);
    await expect(workspace.resolve('file.txt')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('does not let a pending registration restore an explicitly revoked exception', async () => {
    const root = await createManaged('task');
    const pending = permissions.registerManagedWorkspace(root);
    permissions.unregisterManagedWorkspace(root);
    await expect(pending).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect(permissions.assertWorkspace(root)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('refuses ancestor, nonexistent, outside and system-protected registrations', async () => {
    const root = await createManaged('task');
    for (const bad of [userData, path.dirname(root), project, path.join(path.dirname(root), 'missing')]) {
      await expect(permissions.registerManagedWorkspace(bad)).rejects.toBeInstanceOf(Error);
    }
    const denied = new PermissionService({ userData, systemPaths: [root] });
    await expect(denied.registerManagedWorkspace(root)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('does not replace a registered worktree identity or permit overlapping registrations', async () => {
    const root = await createManaged('task'); await fs.mkdir(path.join(root, 'nested'));
    await permissions.registerManagedWorkspace(root);
    await expect(permissions.registerManagedWorkspace(path.join(root, 'nested'))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await fs.rename(root, path.join(path.dirname(root), 'saved')); await fs.mkdir(root);
    await expect(permissions.registerManagedWorkspace(root)).rejects.toMatchObject({ code: 'IO_ERROR' });
    await expect(permissions.assertWorkspace(root)).rejects.toMatchObject({ code: 'IO_ERROR' });
  });
});

describe.runIf(process.platform === 'win32')('trusted Windows startup protection sources', () => {
  it('fails closed when a required variable is missing or an optional source is malformed', async () => {
    vi.stubEnv('SystemRoot', '');
    const missing = new PermissionService({ userData });
    await expect(missing.assertWorkspace(project)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    vi.stubEnv('SystemRoot', system); vi.stubEnv('ProgramFiles', system); vi.stubEnv('ProgramData', system);
    vi.stubEnv('ProgramFiles(x86)', 'relative');
    const malformed = new PermissionService({ userData });
    await expect(malformed.assertWorkspace(project)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('freezes source values when constructed and deduplicates equivalent directories', async () => {
    for (const name of ['SystemRoot', 'ProgramFiles', 'ProgramData', 'ProgramFiles(x86)', 'ProgramW6432']) vi.stubEnv(name, system);
    const service = new PermissionService({ userData });
    vi.stubEnv('SystemRoot', project);
    await expect(service.assertWorkspace(project)).resolves.toBeUndefined();
    await expect(service.assertWorkspace(system)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });
});

describe('PermissionService guarded directory handles', () => {
  it('creates independent branded handles that retain their own live owner checks', async () => {
    let active = true;
    const bound = await permissions.scopedWorkspace(project, { async assertCurrent() { if (!active) throw new Error('revoked'); } });
    const other = await permissions.scopedWorkspace(project, { async assertCurrent() {} });
    expect(bound).toBeInstanceOf(Workspace);
    expect(other).not.toBe(bound);
    await expect(inspectDirectoryEntry(bound, project, 'file.txt')).resolves.toBe(path.join(project, 'file.txt'));
    active = false;
    await expect(bound.resolve('file.txt')).rejects.toThrow();
    await expect(inspectDirectoryEntry(bound, project, 'file.txt')).rejects.toThrow();
    await expect(other.resolve('file.txt')).resolves.toBe(path.join(project, 'file.txt'));
  });

  it('rejects protected, volume and recovery roots without creating a general workspace cache entry', async () => {
    const bind = vi.spyOn(permissions, 'bindWorkspace');
    const recovery = path.join(project, '.kagent-recovery'); await fs.mkdir(recovery);
    for (const root of [userData, system, install, path.parse(project).root, recovery]) {
      await expect(permissions.assertDirectory(root)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      await expect(permissions.scopedWorkspace(root, { async assertCurrent() {} })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    }
    await permissions.assertDirectory(project);
    await permissions.scopedWorkspace(project, { async assertCurrent() {} });
    expect(bind).not.toHaveBeenCalled();
  });

  it('excludes protected descendants from ordinary resolve and optimized listing checks', async () => {
    const bound = await permissions.scopedWorkspace(temp, { async assertCurrent() {} });
    for (const name of ['private', 'system', 'installed']) {
      await expect(bound.resolve(name)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      await expect(inspectDirectoryEntry(bound, temp, name)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    }
    await expect(bound.resolve('project/file.txt')).resolves.toBe(path.join(project, 'file.txt'));
  });

  it('does not transfer managed-workspace privileges into a directory handle', async () => {
    const managed = path.join(userData, 'workspaces', 'test'); await fs.mkdir(managed, { recursive: true });
    await fs.writeFile(path.join(managed, 'file.txt'), 'managed');
    await permissions.registerManagedWorkspace(managed);
    await expect(permissions.scopedWorkspace(managed, { async assertCurrent() {} })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    const primary = await permissions.scopedWorkspace(managed, { async assertCurrent() {} }, 'workspace');
    await expect(primary.resolve('file.txt')).resolves.toBe(path.join(managed, 'file.txt'));
    permissions.unregisterManagedWorkspace(managed);
    await expect(primary.resolve('file.txt')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('rechecks the owner after awaited descendant metadata and does not return a revoked path', async () => {
    let active = true;
    const bound = await permissions.scopedWorkspace(project, { async assertCurrent() { if (!active) throw new Error('revoked'); } });
    io.afterLstat = filename => { if (filename === path.join(project, 'file.txt')) active = false; };
    await expect(bound.resolve('file.txt')).rejects.toThrow();
  });

  it('rejects directory root and protection replacement after a handle was issued', async () => {
    const bound = await permissions.scopedWorkspace(project, { async assertCurrent() {} });
    await fs.rename(project, project + '-moved'); await fs.mkdir(project);
    await expect(bound.resolve()).rejects.toThrow();
    const safe = await permissions.scopedWorkspace(temp, { async assertCurrent() {} });
    await fs.rename(userData, userData + '-moved'); await fs.mkdir(userData);
    await expect(safe.resolve('project')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });
});
