import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Workspace } from '../../../src/main/workspace/workspace';

let temp: string;
beforeEach(async () => { temp = await fs.mkdtemp(path.join(os.tmpdir(), 'kagent-workspace-')); await fs.mkdir(path.join(temp, 'root')); });
afterEach(async () => { await fs.rm(temp, { recursive: true, force: true }); });

describe('Workspace', () => {
  it('denies recovery data even when explicitly requested or selected as the root', async () => {
    const directory = path.join(temp, 'root', '.kagent-recovery');
    await fs.mkdir(directory); await fs.writeFile(path.join(directory, 'original.json'), 'private');
    const ws = await Workspace.bind(path.join(temp, 'root'));
    await expect(ws.resolve('.kagent-recovery/original.json')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect(ws.resolve('.KAGENT-RECOVERY/original.json')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect(Workspace.bind(directory)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });
  it('binds only an existing absolute directory', async () => {
    await expect(Workspace.bind('relative')).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(Workspace.bind(path.join(temp, 'missing'))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await Workspace.bind(path.join(temp, 'root'))).root).toBe(path.join(temp, 'root'));
  });
  it('rejects traversal, absolute paths, Windows device and stream paths', async () => {
    const ws = await Workspace.bind(path.join(temp, 'root'));
    for (const input of ['../outside', 'folder/../../outside', '..\\outside']) await expect(ws.resolve(input)).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
    for (const input of [path.join(temp, 'root'), 'C:\\outside', 'file:stream', 'NUL.txt', 'name.']) await expect(ws.resolve(input)).rejects.toMatchObject({ code: 'INVALID_PATH' });
  });
  it('rejects superscript Windows device names in every path component', async () => {
    const ws = await Workspace.bind(path.join(temp, 'root'));
    for (const prefix of ['COM', 'lpt']) {
      for (const digit of ['¹', '²', '³']) {
        for (const input of [`${prefix}${digit}`, `${prefix}${digit}.txt`, `folder/${prefix}${digit}/file`]) {
          await expect(ws.resolve(input)).rejects.toMatchObject({ code: 'INVALID_PATH' });
        }
      }
    }
    await fs.writeFile(path.join(temp, 'root', 'COM⁴.txt'), 'ordinary');
    expect(await ws.resolve('COM⁴.txt')).toBe(path.join(temp, 'root', 'COM⁴.txt'));
  });
  it('rejects a junction in the workspace and a linked root', async () => {
    const outside = path.join(temp, 'outside'); await fs.mkdir(outside);
    await fs.symlink(outside, path.join(temp, 'root', 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const ws = await Workspace.bind(path.join(temp, 'root'));
    await expect(ws.resolve('link')).rejects.toMatchObject({ code: 'LINK_NOT_ALLOWED' });
    await expect(Workspace.bind(path.join(temp, 'root', 'link'))).rejects.toMatchObject({ code: 'LINK_NOT_ALLOWED' });
  });
});
