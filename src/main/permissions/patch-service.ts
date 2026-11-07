import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';

export interface PatchInput {
  path: string;
  expectedVersion: string;
  edits: { oldText: string; newText: string }[];
  description: string;
}
export interface PatchPreview {
  beforeHash: string;
  afterHash: string;
  proposalDigest: string;
  afterBytes: Buffer;
  spans: { offset: number; length: number }[];
}
export type PatchErrorCode = 'invalid_input' | 'too_large' | 'binary_file' | 'version_mismatch' |
  'missing_match' | 'ambiguous_match' | 'overlap' | 'bom_changed';
export class PatchError extends Error {
  constructor(readonly code: PatchErrorCode) { super(code); this.name = 'PatchError'; }
}

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_EDITS = 20;
const MAX_EDIT_BYTES = 32 * 1024;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const utf8 = (value: string) => {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.toString('utf8') !== value) throw new PatchError('invalid_input');
  return bytes;
};
function validateFile(bytes: Buffer): void {
  if (!Buffer.isBuffer(bytes)) throw new PatchError('invalid_input');
  if (bytes.length > MAX_FILE_BYTES) throw new PatchError('too_large');
  if (bytes.includes(0)) throw new PatchError('binary_file');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new PatchError('binary_file'); }
  if (/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) || !utf8(text).equals(bytes)) throw new PatchError('binary_file');
}

/** Exact byte preflight against one already-validated source snapshot. No filesystem writes. */
export function previewPatch(beforeBytes: Buffer, input: PatchInput): PatchPreview {
  if (!input || typeof input.path !== 'string' || !input.path || input.path.length > 1024 ||
    typeof input.description !== 'string' || input.description.length > 2000 ||
    typeof input.expectedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(input.expectedVersion) ||
    !Array.isArray(input.edits) || input.edits.length < 1 || input.edits.length > MAX_EDITS) throw new PatchError('invalid_input');
  validateFile(beforeBytes);
  const beforeHash = hash(beforeBytes);
  if (beforeHash !== input.expectedVersion) throw new PatchError('version_mismatch');
  const located: { offset: number; oldBytes: Buffer; newBytes: Buffer }[] = [];
  let editBytes = 0;
  for (const edit of input.edits) {
    if (!edit || typeof edit.oldText !== 'string' || !edit.oldText || typeof edit.newText !== 'string') throw new PatchError('invalid_input');
    const oldBytes = utf8(edit.oldText);
    const newBytes = utf8(edit.newText);
    editBytes += oldBytes.length + newBytes.length;
    if (editBytes > MAX_EDIT_BYTES) throw new PatchError('too_large');
    const offset = beforeBytes.indexOf(oldBytes);
    if (offset < 0) throw new PatchError('missing_match');
    if (beforeBytes.indexOf(oldBytes, offset + 1) >= 0) throw new PatchError('ambiguous_match');
    located.push({ offset, oldBytes, newBytes });
  }
  located.sort((a, b) => a.offset - b.offset);
  for (let i = 1; i < located.length; i++) {
    if (located[i].offset < located[i - 1].offset + located[i - 1].oldBytes.length) throw new PatchError('overlap');
  }
  const parts: Buffer[] = [];
  let cursor = 0;
  for (const edit of located) {
    parts.push(beforeBytes.subarray(cursor, edit.offset), edit.newBytes);
    cursor = edit.offset + edit.oldBytes.length;
  }
  parts.push(beforeBytes.subarray(cursor));
  const afterBytes = Buffer.concat(parts);
  validateFile(afterBytes);
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  if (beforeBytes.subarray(0, 3).equals(bom) !== afterBytes.subarray(0, 3).equals(bom)) throw new PatchError('bom_changed');
  const afterHash = hash(afterBytes);
  const proposalDigest = createHash('sha256').update(JSON.stringify({
    path: input.path, expectedVersion: input.expectedVersion, edits: input.edits,
    description: input.description, afterHash
  })).digest('hex');
  return { beforeHash, afterHash, proposalDigest, afterBytes,
    spans: located.map(edit => ({ offset: edit.offset, length: edit.oldBytes.length })) };
}
