import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Workspace } from '../../../src/main/workspace/workspace';
import { LIMITS, listFiles, readFile, readFileChunk, searchFiles } from '../../../src/main/tools/read-only';
import { createHash } from 'node:crypto';
import { PermissionService } from '../../../src/main/permissions/permission-service';

vi.mock('node:fs/promises', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:fs/promises')>()) }));

let temp: string; let ws: Workspace;
beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'kagent-tools-'));
  await fs.writeFile(path.join(temp, 'a.txt'), 'Hello world\nhello again\n');
  await fs.mkdir(path.join(temp, '.git')); await fs.writeFile(path.join(temp, '.git', 'secret'), 'hello');
  await fs.mkdir(path.join(temp, 'node_modules')); await fs.writeFile(path.join(temp, 'node_modules', 'secret'), 'hello');
  ws = await Workspace.bind(temp);
});
afterEach(async () => { await fs.rm(temp, { recursive: true, force: true }); });

describe('read-only tools', () => {
  it('lists files and skips ignored directories', async () => {
    expect(await listFiles(ws)).toEqual({ results: [{ path: 'a.txt', type: 'file' }], truncated: false });
  });
  it.each(['list', 'search'] as const)('excludes protected descendants before traversal or content reads in %s', async mode => {
    const privateRoot = path.join(temp, 'private');
    const installed = path.join(temp, 'installed');
    await fs.mkdir(privateRoot); await fs.mkdir(installed);
    await fs.writeFile(path.join(privateRoot, 'private-secret.txt'), 'secret');
    await fs.writeFile(path.join(installed, 'installed-secret.txt'), 'secret');
    const permissions = new PermissionService({ userData: privateRoot, systemPaths: [], installPaths: [installed] });
    const bound = await permissions.bindWorkspace(temp);
    const opened = vi.spyOn(fs, 'opendir');
    const read = vi.spyOn(fs, 'open');
    try {
      const result = mode === 'list' ? await listFiles(bound) : await searchFiles(bound, { query: '.txt', mode: 'name' });
      expect(result.results.map(entry => entry.path)).toEqual(['a.txt']);
      expect(opened.mock.calls.map(call => String(call[0]))).toEqual([temp]);
      expect(read).not.toHaveBeenCalled();
    } finally { opened.mockRestore(); read.mockRestore(); }
  });
  it.each(['list', 'search'] as const)('discards %s results if the managed grant is revoked during entry inspection', async mode => {
    const privateRoot = path.join(temp, 'private');
    const managed = path.join(privateRoot, 'workspaces', 'task');
    const file = path.join(managed, 'a.txt');
    await fs.mkdir(managed, { recursive: true }); await fs.writeFile(file, 'value');
    const permissions = new PermissionService({ userData: privateRoot, systemPaths: [] });
    await permissions.registerManagedWorkspace(managed);
    const bound = await permissions.bindWorkspace(managed);
    const original = fs.lstat;
    let revoked = false;
    const stat = vi.spyOn(fs, 'lstat').mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
      const value = await original(...args);
      if (!revoked && String(args[0]) === file) { revoked = true; permissions.unregisterManagedWorkspace(managed); }
      return value;
    }) as typeof fs.lstat);
    try {
      const operation = mode === 'list' ? listFiles(bound) : searchFiles(bound, { query: 'a', mode: 'name' });
      await expect(operation).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      expect(revoked).toBe(true);
    } finally { stat.mockRestore(); }
  });
  it.each(['list', 'search'] as const)('discards %s results when a protection identity changes during traversal', async mode => {
    const privateRoot = path.join(temp, 'private'); await fs.mkdir(privateRoot);
    const permissions = new PermissionService({ userData: privateRoot, systemPaths: [] });
    const bound = await permissions.bindWorkspace(temp);
    const original = fs.lstat;
    let replaced = false;
    const stat = vi.spyOn(fs, 'lstat').mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
      const value = await original(...args);
      if (!replaced && String(args[0]) === path.join(temp, 'a.txt')) {
        replaced = true; await fs.rename(privateRoot, path.join(temp, 'saved-private')); await fs.mkdir(privateRoot);
      }
      return value;
    }) as typeof fs.lstat);
    try {
      const operation = mode === 'list' ? listFiles(bound) : searchFiles(bound, { query: 'a', mode: 'name' });
      await expect(operation).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      expect(replaced).toBe(true);
    } finally { stat.mockRestore(); }
  });
  it('reads UTF-8 and rejects binary, invalid UTF-8 and oversized files', async () => {
    expect(await readFile(ws, 'a.txt')).toBe('Hello world\nhello again\n');
    await fs.writeFile(path.join(temp, 'binary'), Buffer.from([65, 0]));
    await fs.writeFile(path.join(temp, 'invalid'), Buffer.from([255]));
    await fs.writeFile(path.join(temp, 'large'), Buffer.alloc(LIMITS.maxFileBytes + 1, 65));
    for (const name of ['binary', 'invalid']) await expect(readFile(ws, name)).rejects.toMatchObject({ code: 'BINARY_FILE' });
    await expect(readFile(ws, 'large')).rejects.toMatchObject({ code: 'TOO_LARGE' });
    await expect(readFile(ws, '.git')).rejects.toMatchObject({ code: 'NOT_FILE' });
  });
  it('rejects a file replaced after it was opened instead of returning stale content', async () => {
    const original = ws.resolve.bind(ws);
    let calls = 0;
    const spy = vi.spyOn(ws, 'resolve').mockImplementation(async relative => {
      const target = await original(relative);
      if (relative === 'a.txt' && ++calls === 2) {
        await fs.rename(target, path.join(temp, 'old.txt'));
        await fs.writeFile(target, 'replacement');
      }
      return target;
    });
    try {
      await expect(readFile(ws, 'a.txt')).rejects.toMatchObject({ code: 'IO_ERROR' });
      expect(calls).toBeGreaterThanOrEqual(2);
    } finally { spy.mockRestore(); }
  });
  it('rejects content changes during an open read', async () => {
    const originalOpen = fs.open;
    const spy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      const originalRead = handle.read.bind(handle);
      let changed = false;
      vi.spyOn(handle, 'read').mockImplementation(async (...readArgs: Parameters<typeof handle.read>) => {
        const result = await originalRead(...readArgs);
        if (!changed) { changed = true; await fs.writeFile(path.join(temp, 'a.txt'), 'changed'); }
        return result;
      });
      return handle;
    });
    try { await expect(readFile(ws, 'a.txt')).rejects.toMatchObject({ code: 'IO_ERROR' }); }
    finally { spy.mockRestore(); }
  });

  it.each(['open', 'read', 'close'] as const)('discards file content when directory authority is revoked during %s', async stage => {
    const privateRoot = path.join(temp, 'private'); await fs.mkdir(privateRoot);
    const permissions = new PermissionService({ userData: privateRoot, systemPaths: [] });
    let active = true, reads = 0, closed = false;
    const bound = await permissions.scopedWorkspace(temp, { async assertCurrent() { if (!active) throw new Error('scope revoked'); } });
    const originalOpen = fs.open;
    const spy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args), originalRead = handle.read.bind(handle), originalClose = handle.close.bind(handle);
      handle.read = (async (...input: Parameters<typeof handle.read>) => {
        reads++; const result = await originalRead(...input);
        if (stage === 'read') active = false;
        return result;
      }) as typeof handle.read;
      handle.close = async () => { await originalClose(); closed = true; if (stage === 'close') active = false; };
      if (stage === 'open') active = false;
      return handle;
    });
    try {
      await expect(readFileChunk(bound, 'a.txt')).rejects.toThrow();
      expect(closed).toBe(true);
      expect(reads).toBe(stage === 'open' ? 0 : stage === 'read' ? 1 : 2);
    } finally { spy.mockRestore(); }
  });

  it('does not return already collected search matches after the directory authority is revoked', async () => {
    const privateRoot = path.join(temp, 'private'); await fs.mkdir(privateRoot);
    const permissions = new PermissionService({ userData: privateRoot, systemPaths: [] });
    let active = true;
    const bound = await permissions.scopedWorkspace(temp, { async assertCurrent() { if (!active) throw new Error('scope revoked'); } });
    const originalOpen = fs.open;
    const spy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args), originalRead = handle.read.bind(handle);
      handle.read = (async (...input: Parameters<typeof handle.read>) => {
        const result = await originalRead(...input); active = false; return result;
      }) as typeof handle.read;
      return handle;
    });
    try { await expect(searchFiles(bound, { query: 'hello', mode: 'text' })).rejects.toThrow(); }
    finally { spy.mockRestore(); }
  });
  it('searches names and text literally with bounded output', async () => {
    expect(await searchFiles(ws, { query: 'A.TXT', mode: 'name' })).toEqual({ results: [{ path: 'a.txt' }], truncated: false });
    const found = await searchFiles(ws, { query: 'hello', mode: 'text', limit: 1 });
    expect(found).toEqual({ results: [{ path: 'a.txt', line: 1, text: 'Hello world' }], truncated: true, reason: 'result_limit' });
    expect((await searchFiles(ws, { query: '.*', mode: 'text' })).results).toEqual([]);
    await expect(searchFiles(ws, { query: '', mode: 'text' })).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(searchFiles(ws, { query: 'a', mode: 'name', timeoutMs: 100000 })).rejects.toMatchObject({ code: 'INVALID_PATH' });
  });
  it('preserves a UTF-8 BOM while rejecting malformed UTF-8', async () => {
    await fs.writeFile(path.join(temp, 'bom.txt'), Buffer.from([0xef, 0xbb, 0xbf, 0x41, 0x0a]));
    expect(await readFile(ws, 'bom.txt')).toBe('\ufeffA\n');
    await fs.writeFile(path.join(temp, 'bad-bom.txt'), Buffer.from([0xef, 0xbb, 0xbf, 0xff]));
    await expect(readFile(ws, 'bad-bom.txt')).rejects.toMatchObject({ code: 'BINARY_FILE' });
  });
  it('chunks by code point preserving BOM, emoji and file version', async () => {
    const text = '\ufeffA😀𐐷B';
    await fs.writeFile(path.join(temp, 'chunk.txt'), text);
    const version = createHash('sha256').update(text, 'utf8').digest('hex');
    const first = await readFileChunk(ws, 'chunk.txt', { limit: 2 });
    expect(first).toEqual({ content: '\ufeffA', offset: 0, nextOffset: 2, truncated: true, version });
    const second = await readFileChunk(ws, 'chunk.txt', { offset: 2, limit: 2, expectedVersion: version });
    expect(second).toEqual({ content: '😀𐐷', offset: 2, nextOffset: 4, truncated: true, version });
    expect(await readFileChunk(ws, 'chunk.txt', { offset: 4, limit: 2, expectedVersion: version })).toEqual({ content: 'B', offset: 4, nextOffset: null, truncated: false, version });
    expect(await readFileChunk(ws, 'chunk.txt', { offset: 5 })).toMatchObject({ content: '', offset: 5, nextOffset: null, truncated: false });
    expect(await readFile(ws, 'chunk.txt')).toBe(text);
    await fs.writeFile(path.join(temp, 'chunk.txt'), 'changed');
    await expect(readFileChunk(ws, 'chunk.txt', { expectedVersion: version })).rejects.toMatchObject({ code: 'VERSION_MISMATCH' });
  });
  it('enforces chunk limits, offset and cancellation', async () => {
    await fs.writeFile(path.join(temp, 'chunk.txt'), '😀'.repeat(9000));
    const first = await readFileChunk(ws, 'chunk.txt');
    expect(Array.from(first.content)).toHaveLength(4096);
    expect(first.nextOffset).toBe(4096);
    expect(Array.from((await readFileChunk(ws, 'chunk.txt', { limit: 8192 })).content)).toHaveLength(8192);
    for (const options of [{ offset: -1 }, { offset: 9001 }, { offset: 0.5 }, { limit: 0 }, { limit: 8193 }, { expectedVersion: 'bad' }]) {
      await expect(readFileChunk(ws, 'chunk.txt', options)).rejects.toMatchObject({ code: 'INVALID_PATH' });
    }
    const controller = new AbortController(); controller.abort();
    await expect(readFileChunk(ws, 'chunk.txt', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    await expect(readFileChunk(ws, 'chunk.txt', { deadline: 0 })).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
  it('centers long-line excerpts around matches with UTF-16 offsets', async () => {
    const lines = ['NEEDLE' + 'a'.repeat(800), 'b'.repeat(700) + 'NeEdLe' + 'c'.repeat(700), 'd'.repeat(900) + 'NEEDLE', 'İ'.repeat(600) + 'NEEDLE' + 'z'.repeat(700)];
    await fs.writeFile(path.join(temp, 'long.txt'), lines.join('\n'));
    const matches = (await searchFiles(ws, { query: 'needle', mode: 'text' })).results;
    expect(matches).toHaveLength(4);
    for (const [i, item] of matches.entries()) {
      expect(item).toMatchObject({ path: 'long.txt', line: i + 1, textTruncated: true });
      expect(item.text!.toLowerCase()).toContain('needle');
      expect(item.text!.length).toBeLessThanOrEqual(LIMITS.maxLineLength);
      expect(item.text).toBe(lines[i].slice(item.textOffset!, item.textOffset! + item.text!.length));
    }
    expect(matches[0].textOffset).toBe(0);
    expect(matches[1].textOffset).toBeGreaterThan(0);
  });
  it('marks a case-fold-expanded match that cannot fit in the excerpt', async () => {
    await fs.writeFile(path.join(temp, 'expanded.txt'), 'q'.repeat(20) + 'i\u0307'.repeat(256) + 'z'.repeat(20));
    const [match] = (await searchFiles(ws, { query: 'İ'.repeat(256), mode: 'text' })).results;
    expect(match).toMatchObject({ path: 'expanded.txt', textTruncated: true, matchTruncated: true });
    expect(match.text!.length).toBeLessThanOrEqual(LIMITS.maxLineLength);
  });
  it('rejects hard-linked files in direct reads and skips their text in search', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'kagent-hardlink-'));
    try {
      const source = path.join(outside, 'secret.txt');
      await fs.writeFile(source, 'private unique content');
      await fs.link(source, path.join(temp, 'linked.txt'));
      await expect(readFile(ws, 'linked.txt')).rejects.toMatchObject({ code: 'LINK_NOT_ALLOWED' });
      expect((await searchFiles(ws, { query: 'private unique content', mode: 'text' })).results).toEqual([]);
      expect(await readFile(ws, 'a.txt')).toContain('Hello');
    } finally { await fs.rm(outside, { recursive: true, force: true }); }
  });
  it.each(['list', 'search'] as const)('rejects a parent replaced with a junction before opendir in %s', async (mode) => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'kagent-race-'));
    const parent = path.join(temp, 'parent');
    await fs.mkdir(path.join(parent, 'child'), { recursive: true });
    await fs.mkdir(path.join(outside, 'child'));
    await fs.writeFile(path.join(outside, 'child', 'secret.txt'), 'secret');
    const originalResolve = ws.resolve.bind(ws);
    let swapped = false;
    const spy = vi.spyOn(ws, 'resolve').mockImplementation(async relative => {
      const target = await originalResolve(relative);
      if (!swapped && relative === 'parent/child') {
        swapped = true;
        await fs.rename(parent, path.join(temp, 'saved-parent'));
        await fs.symlink(outside, parent, process.platform === 'win32' ? 'junction' : 'dir');
      }
      return target;
    });
    try {
      const operation = mode === 'list' ? listFiles(ws, 'parent/child') : searchFiles(ws, { directory: 'parent/child', query: 'secret', mode: 'name' });
      await expect(operation).rejects.toMatchObject({ code: 'LINK_NOT_ALLOWED' });
      expect(swapped).toBe(true);
    } finally { spy.mockRestore(); await fs.rm(outside, { recursive: true, force: true }); }
  });
  it.each(['list', 'search'] as const)('rejects directory replacement before returning truncated %s results', async mode => {
    const parent = path.join(temp, 'parent');
    await fs.mkdir(parent);
    await fs.writeFile(path.join(parent, 'one.txt'), 'one');
    await fs.writeFile(path.join(parent, 'two.txt'), 'two');
    const originalResolve = ws.resolve.bind(ws);
    let calls = 0;
    const spy = vi.spyOn(ws, 'resolve').mockImplementation(async relative => {
      const target = await originalResolve(relative);
      if (relative === 'parent' && ++calls === 3) {
        await fs.rename(parent, path.join(temp, 'old-parent'));
        await fs.mkdir(parent);
      }
      return target;
    });
    try {
      const operation = mode === 'list' ? listFiles(ws, 'parent', 1) : searchFiles(ws, { directory: 'parent', query: '.txt', mode: 'name', limit: 1 });
      await expect(operation).rejects.toMatchObject({ code: 'IO_ERROR' });
      expect(calls).toBe(3);
    } finally { spy.mockRestore(); }
  });
  it.each(['list', 'read', 'search'] as const)('rejects pre-aborted %s without starting traversal', async mode => {
    const controller = new AbortController(); controller.abort();
    const spy = vi.spyOn(ws, 'resolve');
    try {
      const operation = mode === 'list' ? listFiles(ws, '', undefined, { signal: controller.signal }) : mode === 'read' ? readFile(ws, 'a.txt', { signal: controller.signal }) : searchFiles(ws, { query: 'hello', mode: 'text', signal: controller.signal });
      await expect(operation).rejects.toMatchObject({ name: 'AbortError' });
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });
  it.each(['list', 'search'] as const)('aborts %s after opening a directory and closes it', async mode => {
    const controller = new AbortController();
    const original = ws.resolve.bind(ws);
    let calls = 0;
    const spy = vi.spyOn(ws, 'resolve').mockImplementation(async relative => {
      const result = await original(relative);
      if (++calls === 2) controller.abort();
      return result;
    });
    try {
      const operation = mode === 'list' ? listFiles(ws, '', undefined, { signal: controller.signal }) : searchFiles(ws, { query: 'hello', mode: 'name', signal: controller.signal });
      await expect(operation).rejects.toMatchObject({ name: 'AbortError' });
      expect(calls).toBe(2);
      await expect(fs.rename(temp, `${temp}-renamed`)).resolves.toBeUndefined();
      await fs.rename(`${temp}-renamed`, temp);
    } finally { spy.mockRestore(); }
  });
  it('closes a file handle when cancellation occurs after opening', async () => {
    const controller = new AbortController();
    const originalOpen = fs.open;
    let closed = false;
    const spy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      const close = handle.close.bind(handle);
      vi.spyOn(handle, 'close').mockImplementation(async () => { closed = true; await close(); });
      controller.abort();
      return handle;
    });
    try {
      await expect(readFile(ws, 'a.txt', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
      expect(closed).toBe(true);
    } finally { spy.mockRestore(); }
  });
  it('fails closed when the deadline expires during final directory verification', async () => {
    const original = ws.resolve.bind(ws);
    let calls = 0;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const spy = vi.spyOn(ws, 'resolve').mockImplementation(async relative => {
      const result = await original(relative);
      if (++calls === 3) clock.mockReturnValue(3000);
      return result;
    });
    try {
      await expect(searchFiles(ws, { query: 'a', mode: 'name', timeoutMs: 1000 })).rejects.toMatchObject({ code: 'TIMEOUT' });
      expect(calls).toBe(3);
    } finally { spy.mockRestore(); clock.mockRestore(); }
  });
  it('rejects elapsed deadlines for direct reads and listings', async () => {
    await expect(readFile(ws, 'a.txt', { deadline: 0 })).rejects.toMatchObject({ code: 'TIMEOUT' });
    await expect(listFiles(ws, '', undefined, { deadline: 0 })).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
  it('omits links during listing and search', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'kagent-outside-'));
    try {
      await fs.writeFile(path.join(outside, 'escape.txt'), 'hello');
      await fs.symlink(outside, path.join(temp, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
      expect((await listFiles(ws)).results.map(x => x.path)).not.toContain('link');
      expect((await searchFiles(ws, { query: 'escape', mode: 'name' })).results).toEqual([]);
      await expect(readFile(ws, 'link/escape.txt')).rejects.toMatchObject({ code: 'LINK_NOT_ALLOWED' });
    } finally { await fs.rm(outside, { recursive: true, force: true }); }
  });
});
