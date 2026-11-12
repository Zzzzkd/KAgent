import * as fs from 'node:fs/promises';
import { realpath as nativeRealpath, type BigIntStats } from 'node:fs';
import * as path from 'node:path';

export type ResourceErrorCode = 'INVALID_PATH' | 'OUTSIDE_WORKSPACE' | 'LINK_NOT_ALLOWED' | 'ACCESS_DENIED' | 'NOT_DIRECTORY' | 'NOT_FILE' | 'IO_ERROR';

export class ResourceResolutionError extends Error {
  constructor(public readonly code: ResourceErrorCode, message: string) {
    super(message); this.name = 'ResourceResolutionError';
  }
}

/** Decimal strings retain the full inode/volume identity when persisted as JSON. */
export interface PathIdentity {
  readonly canonicalPath: string;
  readonly rootKey: string;
  readonly ino: string;
  readonly dev: string;
}
export interface ResourceIdentity extends PathIdentity {
  readonly kind: 'directory' | 'file';
  readonly ancestors: readonly PathIdentity[];
}
export interface DirectoryIdentity extends ResourceIdentity { readonly kind: 'directory' }

const unsafeName = /[<>:"|?*\x00-\x1f\x7f]/;
const deviceName = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

function assertOrdinaryName(value: string): void {
  if (!value || value === '.' || value === '..' || unsafeName.test(value) || /[. ]$/.test(value) ||
      /\p{Default_Ignorable_Code_Point}/u.test(value) || deviceName.test(value)) {
    throw new ResourceResolutionError('INVALID_PATH', 'Unsafe path component');
  }
}

/** Validate before normalizing: normalizing first can erase traversal or alias syntax. */
export function normalizeAbsolutePath(value: string): string {
  if (typeof value !== 'string' || !value || !path.isAbsolute(value) || value.includes('\0') ||
      /^(?:[\\/]{2}[?.][\\/]|\\\?\?\\)/.test(value)) {
    throw new ResourceResolutionError('INVALID_PATH', 'Expected an ordinary absolute path');
  }
  const parsed = path.parse(value);
  for (const part of value.slice(parsed.root.length).split(/[\\/]/).filter(Boolean)) assertOrdinaryName(part);
  // UNC host/share names are part of path.parse(...).root, but still need validation.
  if (process.platform === 'win32' && parsed.root.startsWith('\\\\')) {
    for (const part of parsed.root.split(/[\\/]/).filter(Boolean)) assertOrdinaryName(part);
  }
  return path.resolve(value);
}

export function canonicalPathKey(value: string): string {
  const absolute = normalizeAbsolutePath(value);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

/** Component-aware containment; a sibling such as private-copy is not private. */
export function containsPath(root: string, target: string, allowEqual = true): boolean {
  const from = canonicalPathKey(root);
  const to = canonicalPathKey(target);
  const relative = path.relative(from, to);
  return relative === '' ? allowEqual : relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Both ordinary separators are accepted; device, stream and traversal syntax is not. */
export function safeRelativeParts(relative: string, options: { allowEmpty?: boolean } = {}): string[] {
  if (typeof relative !== 'string' || path.isAbsolute(relative) || path.win32.isAbsolute(relative) ||
      relative.includes(':') || relative.includes('\0')) {
    throw new ResourceResolutionError('INVALID_PATH', 'Expected a workspace-relative path');
  }
  if ((relative === '' || relative === '.') && options.allowEmpty) return [];
  const parts = relative.split(/[\\/]/);
  if (parts.some(part => part === '..')) throw new ResourceResolutionError('OUTSIDE_WORKSPACE', 'Parent traversal is not allowed');
  for (const part of parts) assertOrdinaryName(part);
  if (parts.some(part => part.toLowerCase() === '.kagent-recovery')) {
    throw new ResourceResolutionError('ACCESS_DENIED', 'Recovery data is not available to file tools');
  }
  return parts;
}

function ancestorsOf(absolute: string): string[] {
  const parsed = path.parse(absolute);
  const result = [parsed.root];
  let current = parsed.root;
  for (const part of absolute.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part); result.push(current);
  }
  return result;
}

function canonicalLocation(target: string): Promise<string> {
  // The native Windows implementation expands 8.3 aliases instead of preserving them.
  return process.platform === 'win32'
    ? new Promise((resolve, reject) => nativeRealpath.native(target, (error, actual) => error ? reject(error) : resolve(actual)))
    : fs.realpath(target);
}

function requireIdentity(stat: BigIntStats): void {
  if (typeof stat.ino !== 'bigint' || stat.ino <= 0n || typeof stat.dev !== 'bigint' || stat.dev < 0n) {
    throw new ResourceResolutionError('IO_ERROR', 'Resource identity is unavailable');
  }
}

function compareStats(before: BigIntStats, after: BigIntStats): void {
  requireIdentity(before); requireIdentity(after);
  if (after.isSymbolicLink()) throw new ResourceResolutionError('LINK_NOT_ALLOWED', 'Links and junctions are not allowed');
  if (before.ino !== after.ino || (before.dev !== 0n && after.dev !== 0n && before.dev !== after.dev) ||
      before.isDirectory() !== after.isDirectory() || before.isFile() !== after.isFile()) {
    throw new ResourceResolutionError('IO_ERROR', 'Resource identity changed');
  }
}

function recordIdentity(target: string, stat: BigIntStats): PathIdentity {
  return Object.freeze({ canonicalPath: target, rootKey: canonicalPathKey(path.parse(target).root),
    ino: stat.ino.toString(), dev: stat.dev.toString() });
}

/** Metadata-only inspection of every ancestor; never follows a visible link. */
export async function captureResourceIdentity(target: string): Promise<ResourceIdentity> {
  const absolute = normalizeAbsolutePath(target);
  const components = ancestorsOf(absolute);
  const before = await Promise.all(components.map(component => fs.lstat(component, { bigint: true })));
  for (const [index, stat] of before.entries()) {
    if (stat.isSymbolicLink()) throw new ResourceResolutionError('LINK_NOT_ALLOWED', 'Links and junctions are not allowed');
    if (index < before.length - 1 && !stat.isDirectory()) throw new ResourceResolutionError('NOT_DIRECTORY', 'An ancestor is not a directory');
    requireIdentity(stat);
  }
  const final = before[before.length - 1];
  if (!final.isDirectory() && !final.isFile()) throw new ResourceResolutionError('NOT_FILE', 'Not an ordinary resource');
  const canonical = await canonicalLocation(absolute);
  if (canonicalPathKey(canonical) !== canonicalPathKey(absolute)) {
    throw new ResourceResolutionError('LINK_NOT_ALLOWED', 'Path resolves to another location');
  }
  const after = await Promise.all(components.map(component => fs.lstat(component, { bigint: true })));
  before.forEach((stat, index) => compareStats(stat, after[index]));
  const canonicalComponents = ancestorsOf(canonical);
  return Object.freeze({ ...recordIdentity(canonical, final), kind: final.isDirectory() ? 'directory' : 'file',
    ancestors: Object.freeze(canonicalComponents.slice(0, -1).map((component, index) => recordIdentity(component, before[index]))) });
}

export async function captureDirectoryIdentity(root: string): Promise<DirectoryIdentity> {
  const identity = await captureResourceIdentity(root);
  if (identity.kind !== 'directory') throw new ResourceResolutionError('NOT_DIRECTORY', 'Not a directory');
  return identity as DirectoryIdentity;
}

function assertSnapshot(identity: PathIdentity): void {
  if (!identity || typeof identity.ino !== 'string' || !/^[1-9]\d*$/.test(identity.ino) ||
      typeof identity.dev !== 'string' || !/^(?:0|[1-9]\d*)$/.test(identity.dev) ||
      identity.rootKey !== canonicalPathKey(path.parse(normalizeAbsolutePath(identity.canonicalPath)).root)) {
    throw new ResourceResolutionError('IO_ERROR', 'Invalid resource identity snapshot');
  }
}

function compareIdentity(before: PathIdentity, after: PathIdentity): void {
  assertSnapshot(before); assertSnapshot(after);
  if (canonicalPathKey(before.canonicalPath) !== canonicalPathKey(after.canonicalPath) || before.rootKey !== after.rootKey ||
      before.ino !== after.ino || (before.dev !== '0' && after.dev !== '0' && before.dev !== after.dev)) {
    throw new ResourceResolutionError('IO_ERROR', 'Resource identity changed');
  }
}

export async function assertResourceIdentity(identity: ResourceIdentity): Promise<void> {
  assertSnapshot(identity);
  if (!Array.isArray(identity.ancestors) || !['directory', 'file'].includes(identity.kind)) {
    throw new ResourceResolutionError('IO_ERROR', 'Invalid resource identity snapshot');
  }
  const current = await captureResourceIdentity(identity.canonicalPath);
  compareIdentity(identity, current);
  if (identity.kind !== current.kind || identity.ancestors.length !== current.ancestors.length) {
    throw new ResourceResolutionError('IO_ERROR', 'Resource identity changed');
  }
  identity.ancestors.forEach((ancestor, index) => compareIdentity(ancestor, current.ancestors[index]));
}

export async function assertDirectoryIdentity(identity: DirectoryIdentity): Promise<void> {
  if (identity?.kind !== 'directory') throw new ResourceResolutionError('NOT_DIRECTORY', 'Not a directory identity');
  await assertResourceIdentity(identity);
}
