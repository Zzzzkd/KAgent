import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SkillManager, SKILL_LIMITS } from '../../src/main/skills/manager';

let root: string; let manager: SkillManager;
const session = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const skill = (name = '测试技能', body = '使用已授权工具检查内容。\n'): string =>
  `---\nname: ${name}\ndescription: 仅用于文本上下文\nversion: 1.2.3\n---\n${body}`;
async function source(name = '测试技能', files: Record<string, string | Buffer> = {}): Promise<string> {
  const directory = await fs.mkdtemp(path.join(root, 'source-'));
  await fs.writeFile(path.join(directory, 'SKILL.md'), skill(name));
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(directory, relative); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, content);
  }
  return directory;
}
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'kagent-skills-')); manager = new SkillManager(path.join(root, 'managed')); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

describe('managed text skills', () => {
  it('provides two explicit, initially unselected samples with content hashes', async () => {
    const items = await manager.list();
    expect(items.map(item => item.name)).toEqual(['代码审查', '变更说明']);
    expect(items.every(item => item.source === 'builtin' && /^[a-f0-9]{64}$/.test(item.contentHash))).toBe(true);
    expect(await manager.getSelection(session)).toEqual({ sessionId: session, skillIds: [] });
    expect(await manager.capture(session)).toEqual([]);
  });
  it('imports a source read-only, then survives source deletion and a manager restart', async () => {
    const directory = await source('自定义审查', { 'references/a.txt': '参考：你好。', 'references/z.md': '# 说明' });
    const before = await fs.readFile(path.join(directory, 'SKILL.md'));
    const imported = await manager.importDirectory(directory);
    expect(imported).toMatchObject({ name: '自定义审查', version: '1.2.3', source: 'imported', fileCount: 3 });
    expect(await fs.readFile(path.join(directory, 'SKILL.md'))).toEqual(before);
    await manager.setEnabled({ sessionId: session, skillId: imported.id, enabled: true });
    await fs.rm(directory, { recursive: true });
    const restarted = new SkillManager(path.join(root, 'managed')); await restarted.initialize();
    const [captured] = await restarted.capture(session);
    expect(captured).toMatchObject({ id: imported.id, contentHash: imported.contentHash, body: '使用已授权工具检查内容。\n',
      references: [{ path: 'references/a.txt', content: '参考：你好。' }, { path: 'references/z.md', content: '# 说明' }] });
    expect(JSON.stringify(await fs.readFile(path.join(root, 'managed/library.json'), 'utf8'))).not.toContain(directory);
  });
  it('captures deep-frozen content before later toggles and keeps sessions separate', async () => {
    const item = (await manager.list())[0];
    await manager.setEnabled({ sessionId: session, skillId: item.id, enabled: true });
    const pending = manager.capture(session);
    await manager.setEnabled({ sessionId: session, skillId: item.id, enabled: false });
    const snapshot = await pending;
    expect(snapshot.map(value => value.id)).toEqual([item.id]);
    expect([snapshot, snapshot[0], snapshot[0].references, snapshot[0].references[0]].every(Object.isFrozen)).toBe(true);
    expect(() => { snapshot[0].references[0].content = 'changed'; }).toThrow(TypeError);
    expect(await manager.capture(session)).toEqual([]);
    expect(await manager.getSelection(other)).toEqual({ sessionId: other, skillIds: [] });
    const preview = await manager.read(item.id); preview.body = 'changed'; preview.references[0].content = 'changed';
    expect((await manager.read(item.id)).body).not.toBe('changed');
  });
  it('rejects capture before initialization rather than asynchronously changing its selection', async () => {
    await expect(manager.capture(session)).rejects.toThrow('尚未准备好');
  });
  it.each([
    ['unknown capability', '---\nname: a\ndescription: b\nversion: 1\nnetwork: true\n---\nbody'],
    ['duplicate metadata', '---\nname: a\nname: b\ndescription: b\nversion: 1\n---\nbody'],
    ['missing version', '---\nname: a\ndescription: b\n---\nbody'],
    ['empty body', skill('empty', '   ')],
    ['empty quoted name', '---\nname: " "\ndescription: b\nversion: 1\n---\nbody'],
  ])('rejects malformed or unknown metadata: %s', async (_name, content) => {
    const directory = await source(); await fs.writeFile(path.join(directory, 'SKILL.md'), content);
    await expect(manager.importDirectory(directory)).rejects.toThrow();
    expect(await manager.list()).toHaveLength(2);
  });
  it.each([['bad UTF-8', Buffer.from([0xff, 0xfe, 0x41])], ['NUL text', Buffer.from('hello\0world')]])('rejects %s reference bytes', async (_label, content) => {
    await expect(manager.importDirectory(await source('编码', { 'bad.txt': content }))).rejects.toThrow(/UTF-8/);
  });
  it('rejects scripts anywhere in a package and does not execute or copy them', async () => {
    const directory = await source('脚本', { 'scripts/run.js': 'throw new Error("must not run")' });
    await expect(manager.importDirectory(directory)).rejects.toThrow(/只接受/);
    expect(await manager.list()).toHaveLength(2);
  });
  it('rejects links escaping the package, linked roots and multiply-linked files', async () => {
    const external = await source('external'); const directory = await source('链接');
    await fs.symlink(external, path.join(directory, 'linked'), 'junction');
    await expect(manager.importDirectory(directory)).rejects.toThrow(/链接/);
    const alias = path.join(root, 'alias'); await fs.symlink(external, alias, 'junction');
    await expect(manager.importDirectory(alias)).rejects.toThrow(/链接/);
    const hard = await source('硬链接'); await fs.link(path.join(external, 'SKILL.md'), path.join(hard, 'copy.txt'));
    await expect(manager.importDirectory(hard)).rejects.toThrow(/链接/);
  });
  it('enforces file, package, file-count and nesting limits without storing partial content', async () => {
    await expect(manager.importDirectory(await source('大文件', { 'large.txt': 'a'.repeat(SKILL_LIMITS.fileBytes + 1) }))).rejects.toThrow(/24 KiB/);
    await expect(manager.importDirectory(await source('大包', { 'a.txt': 'a'.repeat(23000), 'b.txt': 'b'.repeat(23000), 'c.txt': 'c'.repeat(23000) }))).rejects.toThrow(/64 KiB/);
    const many = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`${i}.txt`, 'x']));
    await expect(manager.importDirectory(await source('文件多', many))).rejects.toThrow(/16/);
    await expect(manager.importDirectory(await source('太深', { 'a/b/c/d/e/ref.txt': 'x' }))).rejects.toThrow(/层/);
    expect(await manager.list()).toHaveLength(2);
  });
  it('rejects normalized name conflicts, including builtin names and concurrent imports', async () => {
    await expect(manager.importDirectory(await source('代码审查'))).rejects.toThrow(/重复/);
    const a = await source('Skill'); const b = await source('ＳＫＩＬＬ');
    const results = await Promise.allSettled([manager.importDirectory(a), manager.importDirectory(b)]);
    expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    expect(await manager.list()).toHaveLength(3);
  });
  it('detects a source replacement between scanning and opening', async () => {
    const directory = await source('race'); const target = path.join(directory, 'SKILL.md');
    const realOpen = fs.open.bind(fs); let replaced = false;
    vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      if (String(file) === target && !replaced) { replaced = true; await fs.writeFile(target, skill('replaced', 'different content')); }
      return realOpen(file, flags, mode);
    });
    await expect(manager.importDirectory(directory)).rejects.toThrow(/变化/);
    expect(await manager.list()).toHaveLength(2);
  });
  it('refuses unknown IDs, more than four skills and more than 128 KiB selected text', async () => {
    await expect(manager.setEnabled({ sessionId: session, skillId: other, enabled: true })).rejects.toThrow(/不存在/);
    const small = [...await manager.list()];
    for (let i = 0; i < 3; i++) small.push(await manager.importDirectory(await source(`small${i}`)));
    for (const item of small.slice(0, 4)) await manager.setEnabled({ sessionId: session, skillId: item.id, enabled: true });
    await expect(manager.setEnabled({ sessionId: session, skillId: small[4].id, enabled: true })).rejects.toThrow(/4 项/);
    const big = [];
    for (let i = 0; i < 3; i++) big.push(await manager.importDirectory(await source(`big${i}`, { 'a.txt': 'a'.repeat(22000), 'b.txt': 'b'.repeat(22000), 'c.txt': 'c'.repeat(16000) })));
    for (const item of big.slice(0, 2)) await manager.setEnabled({ sessionId: other, skillId: item.id, enabled: true });
    await expect(manager.setEnabled({ sessionId: other, skillId: big[2].id, enabled: true })).rejects.toThrow(/128 KiB/);
    expect((await manager.getSelection(other)).skillIds).toHaveLength(2);
  });
  it('keeps previous disk and memory state when an atomic publication fails', async () => {
    const first = await manager.importDirectory(await source('first'));
    const saved = await fs.readFile(path.join(root, 'managed/library.json'), 'utf8');
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(manager.setEnabled({ sessionId: session, skillId: first.id, enabled: true })).rejects.toThrow('storage unavailable');
    expect(await manager.capture(session)).toEqual([]);
    expect(await fs.readFile(path.join(root, 'managed/library.json'), 'utf8')).toBe(saved);
    expect((await fs.readdir(path.join(root, 'managed'))).filter(item => item.endsWith('.tmp'))).toEqual([]);
  });
  it('refuses corrupt managed paths on restart and removes only deleted session selection', async () => {
    const item = await manager.importDirectory(await source('clean', { 'a.txt': 'reference' }));
    await manager.setEnabled({ sessionId: session, skillId: item.id, enabled: true });
    await manager.setEnabled({ sessionId: other, skillId: item.id, enabled: true });
    await manager.removeSession(session);
    expect(await manager.capture(session)).toEqual([]); expect(await manager.capture(other)).toHaveLength(1);
    const storage = path.join(root, 'managed/library.json'); const data = JSON.parse(await fs.readFile(storage, 'utf8'));
    data.packages[0].references[0].path = '../secret.txt'; await fs.writeFile(storage, JSON.stringify(data));
    await expect(new SkillManager(path.join(root, 'managed')).initialize()).rejects.toThrow(/路径/);
  });
});
