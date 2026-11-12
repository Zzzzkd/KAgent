import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { assertDirectoryIdentity, canonicalPathKey, captureDirectoryIdentity, containsPath,
  normalizeAbsolutePath, safeRelativeParts } from '../../../src/main/permissions/resource-resolver';
import { Workspace } from '../../../src/main/workspace/workspace';

vi.mock('node:fs/promises', async importOriginal => ({ ...(await importOriginal<typeof import('node:fs/promises')>()) }));

let temp: string;
beforeEach(async () => { temp = await fs.mkdtemp(path.join(os.tmpdir(), 'kagent-identities-')); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(temp, { recursive: true, force: true }); });

describe('resource directory identities', () => {
  it('keeps lossless inode identities and ignores normal directory timestamp changes', async () => {
    const root = path.join(temp, 'root'); await fs.mkdir(root);
    const captured = await captureDirectoryIdentity(root);
    const actual = await fs.lstat(root, { bigint: true });
    expect(captured).toMatchObject({ kind: 'directory', ino: actual.ino.toString(), dev: actual.dev.toString() });
    expect(captured.rootKey).toBe(canonicalPathKey(path.parse(root).root));
    expect(Object.isFrozen(captured)).toBe(true);
    expect(Object.isFrozen(captured.ancestors)).toBe(true);
    await fs.writeFile(path.join(root, 'new.txt'), 'changes the directory metadata');
    await expect(assertDirectoryIdentity(captured)).resolves.toBeUndefined();
  });

  it('rejects replacement of a bound root even when the replacement has identical bytes', async () => {
    const root = path.join(temp, 'root'); await fs.mkdir(root);
    await fs.writeFile(path.join(root, 'file.txt'), 'same');
    const workspace = await Workspace.bind(root);
    await fs.rename(root, path.join(temp, 'original-root'));
    await fs.mkdir(root); await fs.writeFile(path.join(root, 'file.txt'), 'same');
    await expect(workspace.resolve('file.txt')).rejects.toMatchObject({ code: 'IO_ERROR' });
  });

  it('rejects a replaced ancestor even when the original root directory is moved back', async () => {
    const parent = path.join(temp, 'parent'); const root = path.join(parent, 'root');
    await fs.mkdir(root, { recursive: true }); await fs.writeFile(path.join(root, 'file.txt'), 'same');
    const workspace = await Workspace.bind(root);
    const originalRoot = await fs.lstat(root, { bigint: true });
    const savedParent = path.join(temp, 'saved-parent');
    await fs.rename(parent, savedParent); await fs.mkdir(parent);
    await fs.rename(path.join(savedParent, 'root'), root);
    expect((await fs.lstat(root, { bigint: true })).ino).toBe(originalRoot.ino);
    await expect(workspace.resolve('file.txt')).rejects.toMatchObject({ code: 'IO_ERROR' });
  });

  it('fails closed when a directory reports inode zero', async () => {
    const root = path.join(temp, 'root'); await fs.mkdir(root);
    const original = fs.lstat;
    vi.spyOn(fs, 'lstat').mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
      const stat = await original(...args);
      return path.resolve(String(args[0])) === root ? Object.assign(stat, { ino: 0n }) : stat;
    }) as typeof fs.lstat);
    await expect(captureDirectoryIdentity(root)).rejects.toMatchObject({ code: 'IO_ERROR' });
    await expect(Workspace.bind(root)).rejects.toMatchObject({ code: 'IO_ERROR' });
  });

  it('allows unavailable dev only while canonical location and nonzero inode remain the same', async () => {
    const root = path.join(temp, 'root'); await fs.mkdir(root);
    const original = fs.lstat;
    const deviceSpy = vi.spyOn(fs, 'lstat').mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
      const stat = await original(...args);
      return Object.assign(stat, { dev: 0n });
    }) as typeof fs.lstat);
    const captured = await captureDirectoryIdentity(root);
    expect(captured.dev).toBe('0');
    deviceSpy.mockRestore();
    await expect(assertDirectoryIdentity(captured)).resolves.toBeUndefined();
    await fs.rename(root, path.join(temp, 'previous')); await fs.mkdir(root);
    await expect(assertDirectoryIdentity(captured)).rejects.toMatchObject({ code: 'IO_ERROR' });
  });

  it('rejects changed nonzero devices and malformed persisted identities', async () => {
    const captured = await captureDirectoryIdentity(temp);
    await expect(assertDirectoryIdentity({ ...captured, dev: (BigInt(captured.dev) + 1n).toString() })).rejects.toMatchObject({ code: 'IO_ERROR' });
    for (const ino of ['0', '-1', '01', '1.5', '1e9']) {
      await expect(assertDirectoryIdentity({ ...captured, ino })).rejects.toMatchObject({ code: 'IO_ERROR' });
    }
    await expect(assertDirectoryIdentity({ ...captured, ancestors: [] })).rejects.toMatchObject({ code: 'IO_ERROR' });
  });

  it('invokes the injected root and path guard again on every resolution', async () => {
    await fs.writeFile(path.join(temp, 'file.txt'), 'value');
    let allowed = true;
    const guard = { assertRoot: vi.fn(async () => {}), assertPath: vi.fn(async () => {
      if (!allowed) throw new Error('revoked');
    }) };
    const workspace = await Workspace.bind(temp, guard);
    await expect(workspace.resolve('file.txt')).resolves.toBe(path.join(temp, 'file.txt'));
    allowed = false;
    await expect(workspace.resolve('file.txt')).rejects.toBeInstanceOf(Error);
    expect(guard.assertRoot.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(guard.assertPath.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('does not allow a public workspace handle to be retargeted after binding', async () => {
    const workspace = await Workspace.bind(temp);
    expect(Reflect.set(workspace, 'root', path.dirname(temp))).toBe(false);
    expect(workspace.root).toBe(temp);
    await expect(Workspace.prototype.resolve.call({ root: temp } as Workspace, '')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });
});

describe('resource path syntax', () => {
  it('uses path boundaries and rejects unsafe Windows aliases on all platforms', () => {
    expect(containsPath(temp, path.join(temp, 'child'))).toBe(true);
    expect(containsPath(temp, temp, false)).toBe(false);
    expect(containsPath(temp, `${temp}-other`)).toBe(false);
    expect(safeRelativeParts('folder/file.txt')).toEqual(['folder', 'file.txt']);
    expect(safeRelativeParts('', { allowEmpty: true })).toEqual([]);
    for (const relative of ['../secret', 'a/../secret', 'NUL', 'COM¹.txt', 'file:stream', 'file.', 'file ', 'a\u200b.txt', 'a//b', 'a/./b']) {
      expect(() => safeRelativeParts(relative)).toThrow();
    }
    for (const invalid of [path.join(temp, 'name.'), `${temp}${path.sep}..${path.sep}next`, '\\\\?\\C:\\Windows']) {
      expect(() => normalizeAbsolutePath(invalid)).toThrow();
    }
  });
});
