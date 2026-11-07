import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';

export interface ImportedDependency { path: string; bytes: number; hash: string }
export interface DependencyImport { files: ImportedDependency[]; digest: string }
export interface PinnedPnpmPackage {
  name: string;
  version: string;
  integrity: string;
  indexDigest: string;
  destination: string;
}
export interface PinnedPnpmLink { path: string; target: string }
export class DependencyImportError extends Error {
  constructor(readonly code: 'invalid_selection' | 'environment_unavailable') { super(code); this.name = 'DependencyImportError'; }
}
const MAX_FILES = 20_000;
const MAX_BYTES = 128 * 1024 * 1024;
const MAX_DEPTH = 40;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const sha512 = (bytes: Buffer) => createHash('sha512').update(bytes).digest('base64');
function within(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function integrityBytes(value: string): Buffer {
  if (typeof value !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(value)) throw new DependencyImportError('invalid_selection');
  const bytes = Buffer.from(value.slice(7), 'base64');
  if (bytes.length !== 64 || 'sha512-' + bytes.toString('base64') !== value) throw new DependencyImportError('invalid_selection');
  return bytes;
}

/** Read content-addressed pnpm objects by pinned index, never host hardlink paths. */
export async function importPinnedPnpmPackages(input: {
  storeRoot: string; destinationRoot: string; packages: PinnedPnpmPackage[];
}): Promise<DependencyImport> {
  if (!Array.isArray(input.packages) || input.packages.length < 1 || input.packages.length > 200) throw new DependencyImportError('invalid_selection');
  const storeRoot = await realpath(input.storeRoot);
  const destinationRoot = path.resolve(input.destinationRoot);
  if (within(storeRoot, destinationRoot) || within(destinationRoot, storeRoot)) throw new DependencyImportError('invalid_selection');
  try { await lstat(destinationRoot); throw new DependencyImportError('invalid_selection'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const files: ImportedDependency[] = [];
  const destinations = new Set<string>();
  let total = 0;
  await mkdir(destinationRoot, { recursive: true });
  try {
    for (const pkg of input.packages) {
      if (!/^(@[a-z0-9._-]+\/[a-z0-9._-]+|[a-z0-9._-]+)$/.test(pkg.name) ||
        !/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-zA-Z0-9.-]+)?$/.test(pkg.version) ||
        !/^[a-f0-9]{64}$/.test(pkg.indexDigest)) throw new DependencyImportError('invalid_selection');
      safe(pkg.destination);
      const destinationKey = pkg.destination.toLowerCase();
      if (destinations.has(destinationKey)) throw new DependencyImportError('invalid_selection');
      destinations.add(destinationKey);
      const key = integrityBytes(pkg.integrity).toString('hex');
      const storeName = pkg.name.replace('/', '+') + '@' + pkg.version;
      const indexPath = path.join(storeRoot, 'index', key.slice(0, 2), key.slice(2, 64) + '-' + storeName + '.json');
      const indexStat = await lstat(indexPath);
      if (!indexStat.isFile() || indexStat.isSymbolicLink()) throw new DependencyImportError('environment_unavailable');
      const indexBytes = await readFile(indexPath);
      if (hash(indexBytes) !== pkg.indexDigest) throw new DependencyImportError('environment_unavailable');
      const index = JSON.parse(indexBytes.toString('utf8')) as { name?: unknown; version?: unknown; files?: Record<string, unknown> };
      if (index.name !== pkg.name || index.version !== pkg.version || !index.files ||
        typeof index.files !== 'object' || Array.isArray(index.files)) throw new DependencyImportError('environment_unavailable');
      for (const [relative, metadata] of Object.entries(index.files).sort(([a], [b]) => a.localeCompare(b, 'en'))) {
        safe(relative);
        const item = metadata as { integrity?: unknown; sha256?: unknown; size?: unknown; mode?: unknown };
        const legacyHash = integrityBytes(item.integrity as string).toString('hex');
        if (item.sha256 !== undefined &&
            (typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)))
          throw new DependencyImportError('environment_unavailable');
        const objectHash = (item.sha256 as string | undefined) ?? legacyHash;
        if (!Number.isSafeInteger(item.size) || (item.size as number) < 0 ||
          (item.size as number) > MAX_BYTES || !Number.isSafeInteger(item.mode)) throw new DependencyImportError('environment_unavailable');
        const suffix = ((item.mode as number) & 0o111) ? '-exec' : '';
        const objectPath = path.join(storeRoot, 'files', objectHash.slice(0, 2), objectHash.slice(2) + suffix);
        const stat = await lstat(objectPath);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== item.size) throw new DependencyImportError('environment_unavailable');
        const handle = await open(objectPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
        let bytes: Buffer;
        try {
          bytes = await handle.readFile();
          const after = await handle.stat();
          if (after.ino !== stat.ino || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs ||
            bytes.length !== stat.size || sha512(bytes) !== (item.integrity as string).slice(7) ||
            item.sha256 !== undefined && hash(bytes) !== item.sha256) throw new DependencyImportError('environment_unavailable');
        } finally { await handle.close(); }
        total += bytes.length;
        if (total > MAX_BYTES || files.length >= MAX_FILES) throw new DependencyImportError('environment_unavailable');
        const targetRelative = pkg.destination + '/' + relative;
        const target = path.join(destinationRoot, ...targetRelative.split('/'));
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, bytes, { flag: 'wx', mode: ((item.mode as number) & 0o111) ? 0o500 : 0o400 });
        files.push({ path: targetRelative, bytes: bytes.length, hash: hash(bytes) });
      }
    }
    files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
    return { files, digest: hash(Buffer.from(JSON.stringify(files))) };
  } catch (error) {
    await rm(destinationRoot, { recursive: true, force: true });
    if (error instanceof DependencyImportError) throw error;
    throw new DependencyImportError('environment_unavailable');
  }
}

/** Recreate only explicitly pinned, internal package links after copying verified store bytes. */
export async function importPinnedPnpmGraph(input: {
  storeRoot: string; destinationRoot: string; packages: PinnedPnpmPackage[]; links: PinnedPnpmLink[];
}): Promise<DependencyImport> {
  if (!Array.isArray(input.links) || input.links.length < 1 || input.links.length > 1000)
    throw new DependencyImportError('invalid_selection');
  const packagePaths = new Set(input.packages.map(pkg => pkg.destination.toLowerCase()));
  const linkPaths = new Set<string>();
  const links = [...input.links].sort((a, b) => a.path.localeCompare(b.path, 'en'));
  for (const link of links) {
    safe(link.path); safe(link.target);
    const key = link.path.toLowerCase();
    if (!link.path.startsWith('node_modules/') || !packagePaths.has(link.target.toLowerCase()) ||
      linkPaths.has(key) || packagePaths.has(key) ||
      [...packagePaths].some(pkg =>
        (key.startsWith(pkg + '/') && !key.startsWith(pkg + '/node_modules/')) || pkg.startsWith(key + '/')) ||
      [...linkPaths].some(existing => key.startsWith(existing + '/') || existing.startsWith(key + '/')))
      throw new DependencyImportError('invalid_selection');
    linkPaths.add(key);
  }
  const imported = await importPinnedPnpmPackages(input);
  const root = path.resolve(input.destinationRoot);
  try {
    for (const link of links) {
      const alias = path.join(root, ...link.path.split('/'));
      const target = path.join(root, ...link.target.split('/'));
      const stat = await lstat(target);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new DependencyImportError('environment_unavailable');
      await mkdir(path.dirname(alias), { recursive: true });
      await symlink(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
      if ((await realpath(alias)).toLowerCase() !== (await realpath(target)).toLowerCase())
        throw new DependencyImportError('environment_unavailable');
    }
    return { ...imported, digest: hash(Buffer.from(JSON.stringify({ files: imported.files, links }))) };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    if (error instanceof DependencyImportError) throw error;
    throw new DependencyImportError('environment_unavailable');
  }
}
function safe(relative: string): void {
  if (typeof relative !== 'string' || !relative || relative.length > 1024 || relative.includes('\\') ||
    path.isAbsolute(relative) || path.win32.isAbsolute(relative) || /[<>:"|?*\x00-\x1f]/.test(relative) ||
    /\p{Default_Ignorable_Code_Point}/u.test(relative) ||
    relative.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part) ||
      /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) ||
      ['.git', '.ssh', '.aws', '.kagent-recovery'].includes(part.toLowerCase()) ||
      /^\.env(?:\.|$)/i.test(part) || /^(id_rsa|id_ed25519|credentials|secret)(?:\.|$)/i.test(part))) throw new DependencyImportError('invalid_selection');
}

/** Materialize an explicitly selected offline package set; links may resolve only inside sourceRoot. */
export async function importOfflineDependencies(input: {
  sourceRoot: string; destinationRoot: string; selected: string[];
}): Promise<DependencyImport> {
  if (!Array.isArray(input.selected) || input.selected.length < 1 || input.selected.length > 200) throw new DependencyImportError('invalid_selection');
  for (const entry of input.selected) safe(entry);
  const sourceRoot = await realpath(input.sourceRoot);
  const destinationRoot = path.resolve(input.destinationRoot);
  if (within(sourceRoot, destinationRoot) || within(destinationRoot, sourceRoot)) throw new DependencyImportError('invalid_selection');
  try { await lstat(destinationRoot); throw new DependencyImportError('invalid_selection'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const files: ImportedDependency[] = [];
  let total = 0;
  async function copy(source: string, relative: string, depth: number, ancestors: Set<string>): Promise<void> {
    if (depth > MAX_DEPTH) throw new DependencyImportError('environment_unavailable');
    safe(relative);
    const actual = await realpath(source);
    if (!within(sourceRoot, actual)) throw new DependencyImportError('environment_unavailable');
    const stat = await lstat(actual);
    if (stat.isDirectory()) {
      if (ancestors.has(actual)) throw new DependencyImportError('environment_unavailable');
      const next = new Set(ancestors); next.add(actual);
      await mkdir(path.join(destinationRoot, ...relative.split('/')), { recursive: true });
      const names = (await readdir(actual)).sort();
      for (const name of names) await copy(path.join(actual, name), relative + '/' + name, depth + 1, next);
    } else if (stat.isFile() && stat.nlink === 1 && stat.size <= MAX_BYTES) {
      const bytes = await readFile(actual);
      const after = await lstat(actual);
      if (bytes.length !== stat.size || after.ino !== stat.ino || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new DependencyImportError('environment_unavailable');
      total += bytes.length;
      if (total > MAX_BYTES || files.length >= MAX_FILES) throw new DependencyImportError('environment_unavailable');
      const destination = path.join(destinationRoot, ...relative.split('/'));
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, bytes, { flag: 'wx' });
      files.push({ path: relative, bytes: bytes.length, hash: hash(bytes) });
    } else throw new DependencyImportError('environment_unavailable');
  }
  await mkdir(destinationRoot, { recursive: true });
  try {
    for (const entry of [...input.selected].sort()) await copy(path.join(sourceRoot, ...entry.split('/')), entry, 0, new Set());
    files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
    return { files, digest: hash(Buffer.from(JSON.stringify(files))) };
  } catch (error) {
    await rm(destinationRoot, { recursive: true, force: true });
    if (error instanceof DependencyImportError) throw error;
    throw new DependencyImportError('environment_unavailable');
  }
}
