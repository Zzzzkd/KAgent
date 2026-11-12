import fs from 'node:fs/promises';
import { constants, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { SessionSkillSelection, SetSessionSkillInput, SkillContent, SkillReference, SkillSummary } from '../../shared/skills';

export const SKILL_LIMITS = Object.freeze({ fileBytes: 24 * 1024, packageBytes: 64 * 1024, files: 16,
  depth: 4, packages: 32, selected: 4, selectedBytes: 128 * 1024 });
export class SkillError extends Error {}
const uuid = z.string().uuid();
const reference = z.object({ path: z.string().min(1).max(1024), content: z.string().max(SKILL_LIMITS.fileBytes) }).strict();
const storedPackage = z.object({ id: uuid, skillText: z.string().max(SKILL_LIMITS.fileBytes), references: z.array(reference).max(SKILL_LIMITS.files - 1) }).strict();
const storedLibrary = z.object({ schema: z.literal(1), packages: z.array(storedPackage).max(SKILL_LIMITS.packages),
  selections: z.record(uuid, z.array(uuid).max(SKILL_LIMITS.selected)) }).strict();
type StoredPackage = z.infer<typeof storedPackage>;
type Library = z.infer<typeof storedLibrary>;
type Metadata = { name: string; description: string; version: string };
const emptyLibrary = (): Library => ({ schema: 1, packages: [], selections: {} });
const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');
const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const canonical = (value: string): string => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const fail = (message: string): never => { throw new SkillError(message); };

function safeSegment(segment: string): boolean {
  return !!segment && segment !== '.' && segment !== '..' && !/[\x00-\x1f<>:"|?*\\/]/.test(segment)
    && !/[. ]$/.test(segment) && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(segment);
}
function safeReference(relative: string): boolean {
  const segments = relative.split('/');
  return segments.length <= SKILL_LIMITS.depth + 1 && segments.every(safeSegment)
    && /\.(?:md|txt)$/i.test(relative) && relative.toLowerCase() !== 'skill.md';
}
function textCheck(text: string): void {
  if (text.includes('\u0000') || Buffer.from(text, 'utf8').toString('utf8') !== text
    || bytes(text) > SKILL_LIMITS.fileBytes) fail('技能文件不是受支持的 UTF-8 文本，或超过单文件 24 KiB 限额。');
}
/** A deliberately small frontmatter format: three one-line string fields only. */
function parseSkill(text: string): { metadata: Metadata; body: string } {
  textCheck(text);
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/.exec(normalized);
  if (!match) return fail('SKILL.md 必须包含 name、description、version 三项文本元数据。');
  const metadata: Record<string, string> = {};
  for (const line of match[1].split('\n')) {
    const field = /^(name|description|version):[ \t]*(.+)$/.exec(line);
    if (!field) return fail('技能元数据只接受 name、description、version，每项一行且不得重复。');
    if (Object.hasOwn(metadata, field[1])) fail('技能元数据只接受 name、description、version，每项一行且不得重复。');
    let value = field[2].trim();
    if (value.startsWith('"')) {
      try { const parsed: unknown = JSON.parse(value); if (typeof parsed !== 'string') fail('技能元数据必须为文本。'); value = parsed as string; }
      catch { fail('技能元数据引号格式无效。'); }
    } else if (value.startsWith("'")) {
      if (!value.endsWith("'") || value.length < 2) fail('技能元数据引号格式无效。');
      value = value.slice(1, -1).replace(/''/g, "'");
    }
    value = value.trim();
    if (!value || /[\x00-\x1f\x7f]/.test(value)) fail('技能元数据必须为单行非空文本。');
    metadata[field[1]] = value;
  }
  if (Object.keys(metadata).length !== 3 || metadata.name.length > 80 || metadata.description.length > 400
    || !/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/.test(metadata.version)) fail('技能名称、说明或版本缺失或超过限额。');
  if (!match[2].trim()) fail('SKILL.md 正文不能为空。');
  return { metadata: metadata as Metadata, body: match[2] };
}
function materialize(item: StoredPackage, source: SkillSummary['source']): SkillContent {
  const { metadata, body } = parseSkill(item.skillText);
  const references = item.references.map(ref => ({ ...ref })).sort((a, b) => a.path.localeCompare(b.path, 'en'));
  const names = new Set<string>();
  let totalBytes = bytes(item.skillText);
  for (const ref of references) {
    if (!safeReference(ref.path) || names.has(ref.path.toLowerCase())) fail('技能参考文件路径无效或重复。');
    names.add(ref.path.toLowerCase()); textCheck(ref.content); totalBytes += bytes(ref.content);
  }
  if (totalBytes > SKILL_LIMITS.packageBytes || references.length + 1 > SKILL_LIMITS.files) fail('技能包超过 64 KiB 或 16 个文件限额。');
  return { id: item.id, ...metadata, source, body, references, totalBytes, fileCount: references.length + 1,
    contentHash: digest({ ...metadata, body, references }) };
}
const BUILTINS: readonly SkillContent[] = [
  materialize({ id: '00000000-0000-4000-8000-000000000101', skillText: '---\nname: 代码审查\ndescription: 审查已获授权范围内的代码，报告可定位的问题与验证证据。\nversion: 1.0.0\n---\n先理解用户要求和已有实现，再查找正确性、安全边界和回归风险。仅报告有证据、可采取行动的问题，注明文件位置、触发条件和影响。区分确认的问题与尚未验证的推测。验证只能使用当前已授权的工具和资源；本技能不授予额外能力。\n',
    references: [{ path: 'references/review.txt', content: '报告按严重程度排序。每项包含问题、证据、后果与最小修复建议。没有发现时说明实际检查范围和未验证部分。\n' }] }, 'builtin'),
  materialize({ id: '00000000-0000-4000-8000-000000000102', skillText: '---\nname: 变更说明\ndescription: 根据实际差异与验证结果，撰写可审阅的变更说明。\nversion: 1.0.0\n---\n先说明具体问题和改后行为，再概括关键变更、验证结果与限制。只依据实际读取的内容和已经执行的验证，不把计划或旧记录写成当前通过的结果。发布、提交、网络访问和文件写入仍须经过应用现有权限流程。\n',
    references: [{ path: 'references/format.md', content: '建议顺序：问题与行为变化；关键实现；已执行的验证；仍需关注的风险。说明应使未读过对话的人也能理解。\n' }] }, 'builtin'),
];
function summary(item: SkillContent): SkillSummary {
  const { body: _body, references: _references, ...view } = item; return view;
}
function freezeContent(value: SkillContent): SkillContent {
  for (const ref of value.references) Object.freeze(ref);
  Object.freeze(value.references); return Object.freeze(value);
}
function sameStat(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.nlink === b.nlink;
}
async function noLinkedAncestors(target: string): Promise<void> {
  let cursor = path.resolve(target);
  for (;;) {
    const stat = await fs.lstat(cursor);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('技能目录及其父目录不能使用链接。');
    const parent = path.dirname(cursor); if (parent === cursor) break; cursor = parent;
  }
  if (canonical(await fs.realpath(target)) !== canonical(target)) fail('技能目录真实路径发生变化。');
}
interface Entry { relative: string; absolute: string; stat: BigIntStats; directory: boolean }
async function scanDirectory(root: string): Promise<Entry[]> {
  await noLinkedAncestors(root);
  const entries: Entry[] = [];
  let totalBytes = 0; let files = 0;
  async function walk(absolute: string, relative: string, depth: number): Promise<void> {
    if (depth > SKILL_LIMITS.depth) fail('技能目录层级超过 4 层限额。');
    const stat = await fs.lstat(absolute, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('技能包不能包含链接或特殊文件。');
    entries.push({ relative, absolute, stat, directory: true });
    const children = await fs.readdir(absolute);
    // Bound directory-only trees too; never traverse an unbounded source package.
    if (children.length > SKILL_LIMITS.files * 2 || entries.length > SKILL_LIMITS.files * 4) fail('技能目录项超过限额。');
    for (const name of children.sort()) {
      if (!safeSegment(name)) fail('技能文件名称包含不安全路径。');
      const child = path.join(absolute, name); const relativeChild = relative ? `${relative}/${name}` : name;
      const childStat = await fs.lstat(child, { bigint: true });
      if (childStat.isSymbolicLink()) fail('技能包不能包含链接。');
      if (childStat.isDirectory()) { await walk(child, relativeChild, depth + 1); continue; }
      if (!childStat.isFile() || childStat.nlink !== 1n) fail('技能包仅接受非链接的普通文本文件。');
      if (relativeChild !== 'SKILL.md' && !safeReference(relativeChild)) fail('技能包只接受 SKILL.md 和包内 .md / .txt 文本文件。');
      if (childStat.size > BigInt(SKILL_LIMITS.fileBytes)) fail('技能文件超过单文件 24 KiB 限额。');
      totalBytes += Number(childStat.size); files++;
      if (files > SKILL_LIMITS.files || totalBytes > SKILL_LIMITS.packageBytes) fail('技能包超过 64 KiB 或 16 个文件限额。');
      entries.push({ relative: relativeChild, absolute: child, stat: childStat, directory: false });
    }
  }
  await walk(root, '', 0); return entries;
}
async function readImport(directory: string): Promise<Omit<StoredPackage, 'id'>> {
  const root = path.resolve(directory); const before = await scanDirectory(root);
  if (!before.some(entry => !entry.directory && entry.relative === 'SKILL.md')) fail('所选目录缺少根目录 SKILL.md。');
  const contents = new Map<string, string>();
  for (const entry of before.filter(item => !item.directory)) {
    const file = await fs.open(entry.absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (!sameStat(entry.stat, await file.stat({ bigint: true }))) fail('技能源文件在导入期间发生变化，请重新导入。');
      const buffer = Buffer.alloc(SKILL_LIMITS.fileBytes + 1);
      const read = await file.read(buffer, 0, buffer.length, 0);
      if (read.bytesRead > SKILL_LIMITS.fileBytes || BigInt(read.bytesRead) !== entry.stat.size) fail('技能源文件在导入期间发生变化，或超出限额。');
      let content: string;
      try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, read.bytesRead)); }
      catch { return fail('技能文件必须使用有效的 UTF-8 编码。'); }
      textCheck(content); contents.set(entry.relative, content);
      if (!sameStat(entry.stat, await file.stat({ bigint: true }))) fail('技能源文件在导入期间发生变化，请重新导入。');
    } finally { await file.close(); }
  }
  const after = await scanDirectory(root);
  if (before.length !== after.length || before.some((entry, index) => entry.relative !== after[index].relative
    || entry.directory !== after[index].directory || !sameStat(entry.stat, after[index].stat))) fail('技能包在导入期间发生变化，请重新导入。');
  return { skillText: contents.get('SKILL.md')!, references: [...contents].filter(([name]) => name !== 'SKILL.md')
    .map(([name, content]): SkillReference => ({ path: name, content })) };
}

/** Owns a managed text copy. Original directories are never retained or accessed after import. */
export class SkillManager {
  private state: Library | null = null;
  private initialization: Promise<void> | null = null;
  private mutations: Promise<unknown> = Promise.resolve();
  constructor(private readonly storageDirectory: string) {}
  initialize(): Promise<void> {
    return this.initialization ??= this.load();
  }
  private all(state = this.state!): SkillContent[] {
    return [...BUILTINS.map(item => structuredClone(item)), ...state.packages.map(item => materialize(item, 'imported'))];
  }
  private validate(state: Library): void {
    const all = this.all(state); const ids = new Set<string>(); const names = new Set<string>();
    for (const item of all) {
      const name = item.name.normalize('NFKC').toLowerCase();
      if (ids.has(item.id) || names.has(name)) fail('技能库存在重复名称或身份。');
      ids.add(item.id); names.add(name);
    }
    if (Object.keys(state.selections).length > 10000) fail('技能会话选择数量超过限额。');
    for (const selected of Object.values(state.selections)) {
      if (new Set(selected).size !== selected.length || selected.some(id => !ids.has(id))) fail('技能会话选择包含未知或重复身份。');
      if (all.filter(item => selected.includes(item.id)).reduce((sum, item) => sum + item.totalBytes, 0) > SKILL_LIMITS.selectedBytes)
        fail('已选技能总量超过 128 KiB，请减少选择。');
    }
  }
  private async load(): Promise<void> {
    await fs.mkdir(this.storageDirectory, { recursive: true }); await noLinkedAncestors(this.storageDirectory);
    const filePath = path.join(this.storageDirectory, 'library.json');
    let content: string;
    try {
      const stat = await fs.lstat(filePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024) fail('受管技能库文件无效或超限。');
      content = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { this.state = emptyLibrary(); return; }
      throw error;
    }
    let parsed: Library;
    try { parsed = storedLibrary.parse(JSON.parse(content)); }
    catch { return fail('受管技能库损坏，请保留原文件并联系支持。'); }
    this.validate(parsed); this.state = parsed;
  }
  private async save(next: Library): Promise<void> {
    this.validate(next); await noLinkedAncestors(this.storageDirectory);
    const temporary = path.join(this.storageDirectory, `.library-${randomUUID()}.tmp`);
    const final = path.join(this.storageDirectory, 'library.json');
    try {
      const handle = await fs.open(temporary, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify(next), 'utf8'); await handle.sync(); } finally { await handle.close(); }
      await fs.rename(temporary, final); this.state = next;
    } finally { await fs.unlink(temporary).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); }
  }
  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.mutations.then(async () => { await this.initialize(); return operation(); });
    this.mutations = pending.catch(() => undefined); return pending;
  }
  async list(): Promise<SkillSummary[]> { await this.initialize(); return this.all().map(summary); }
  async read(skillId: string): Promise<SkillContent> {
    await this.initialize(); return this.all().find(item => item.id === skillId) ?? fail('技能不存在，请刷新。');
  }
  async importDirectory(directory: string): Promise<SkillSummary> {
    const imported = { id: randomUUID(), ...await readImport(directory) };
    materialize(imported, 'imported');
    return this.mutate(async () => {
      if (this.state!.packages.length >= SKILL_LIMITS.packages) fail('技能库已达 32 个导入包限额。');
      const next = structuredClone(this.state!); next.packages.push(imported); await this.save(next);
      return summary(materialize(imported, 'imported'));
    });
  }
  async getSelection(sessionId: string): Promise<SessionSkillSelection> {
    uuid.parse(sessionId); await this.initialize(); return { sessionId, skillIds: [...this.state!.selections[sessionId] ?? []] };
  }
  async setEnabled(input: SetSessionSkillInput): Promise<SessionSkillSelection> {
    uuid.parse(input.sessionId); uuid.parse(input.skillId);
    return this.mutate(async () => {
      if (!this.all().some(item => item.id === input.skillId)) fail('技能不存在，请刷新。');
      const selected = new Set(this.state!.selections[input.sessionId] ?? []);
      if (input.enabled) selected.add(input.skillId); else selected.delete(input.skillId);
      if (selected.size > SKILL_LIMITS.selected) fail('每个会话最多选择 4 项技能。');
      const next = structuredClone(this.state!); next.selections[input.sessionId] = [...selected]; await this.save(next);
      return { sessionId: input.sessionId, skillIds: [...selected] };
    });
  }
  async removeSession(sessionId: string): Promise<void> {
    uuid.parse(sessionId); return this.mutate(async () => {
      if (!Object.hasOwn(this.state!.selections, sessionId)) return;
      const next = structuredClone(this.state!); delete next.selections[sessionId]; await this.save(next);
    });
  }
  /** No await before copying IDs and content: later toggles apply only to subsequent runs. */
  capture(sessionId: string): Promise<readonly SkillContent[]> {
    uuid.parse(sessionId);
    if (!this.state) return Promise.reject(new SkillError('技能库尚未准备好，请稍后重试。'));
    const selected = [...this.state.selections[sessionId] ?? []];
    const all = this.all();
    const snapshot = selected.map(id => freezeContent(all.find(item => item.id === id) ?? fail('已选技能不存在，请重新选择。')));
    return Promise.resolve(Object.freeze(snapshot));
  }
}
