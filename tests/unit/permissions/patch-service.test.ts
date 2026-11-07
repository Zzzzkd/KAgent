import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PatchError, previewPatch, type PatchInput } from '../../../src/main/permissions/patch-service';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function input(before: Buffer, edits: PatchInput['edits']): PatchInput {
  return { path: 'src/large.ts', expectedVersion: hash(before), edits, description: 'Fix one section' };
}
function code(error: unknown): string | undefined { return error instanceof PatchError ? error.code : undefined; }

describe('exact patch preflight', () => {
  it('edits a small fragment of a large BOM/CRLF file without touching other bytes', () => {
    const before = Buffer.from('\ufeff' + 'const untouched = 1;\r\n'.repeat(500) + 'const target = "旧😀";\r\n', 'utf8');
    expect(before.length).toBeGreaterThan(8192);
    const patch = previewPatch(before, input(before, [{ oldText: 'target = "旧😀"', newText: 'target = "新😀"' }]));
    const expected = Buffer.from(before.toString('utf8').replace('target = "旧😀"', 'target = "新😀"'), 'utf8');
    expect(patch.afterBytes.equals(expected)).toBe(true);
    expect(patch.afterBytes.subarray(0, 3).equals(before.subarray(0, 3))).toBe(true);
    expect(patch.beforeHash).toBe(hash(before));
    expect(patch.afterHash).toBe(hash(expected));
    expect(patch.proposalDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('locates all edits on the same original snapshot even when an earlier edit changes later text', () => {
    const before = Buffer.from('alpha\r\nbeta\r\ngamma\r\n');
    const patch = previewPatch(before, input(before, [
      { oldText: 'beta', newText: 'gamma' }, { oldText: 'gamma\r\n', newText: 'delta\r\n' }
    ]));
    expect(patch.afterBytes.toString()).toBe('alpha\r\ngamma\r\ndelta\r\n');
  });

  it('rejects stale, missing, repeated and overlapping matches', () => {
    const before = Buffer.from('abc abc def');
    expect(() => previewPatch(before, { ...input(before, [{ oldText: 'def', newText: 'ok' }]), expectedVersion: hash(Buffer.from('other')) })).toThrow('version_mismatch');
    expect(() => previewPatch(before, input(before, [{ oldText: 'xyz', newText: 'ok' }]))).toThrow('missing_match');
    expect(() => previewPatch(before, input(before, [{ oldText: 'abc', newText: 'ok' }]))).toThrow('ambiguous_match');
    expect(() => previewPatch(before, input(before, [
      { oldText: 'def', newText: 'one' }, { oldText: 'ef', newText: 'two' }
    ]))).toThrow('overlap');
  });

  it('rejects invalid text and enforces the edit and file budgets', () => {
    const before = Buffer.from('text\r\n');
    expect(() => previewPatch(Buffer.from([0xff]), input(Buffer.from([0xff]), [{ oldText: 'a', newText: 'b' }]))).toThrow('binary_file');
    expect(() => previewPatch(Buffer.from([0x00]), input(Buffer.from([0x00]), [{ oldText: 'a', newText: 'b' }]))).toThrow('binary_file');
    expect(() => previewPatch(before, input(before, [{ oldText: '', newText: 'x' }]))).toThrow('invalid_input');
    expect(() => previewPatch(before, input(before, [{ oldText: 'text', newText: 'x'.repeat(32769) }]))).toThrow('too_large');
    expect(() => previewPatch(before, input(before, Array.from({ length: 21 }, () => ({ oldText: 'text', newText: 'x' }))))).toThrow('invalid_input');
    expect(() => previewPatch(before, input(before, [{ oldText: 'text', newText: '\ud800' }]))).toThrow('invalid_input');
    const withBom = Buffer.from('\ufefftext');
    expect(() => previewPatch(withBom, input(withBom, [{ oldText: '\ufeff', newText: '' }]))).toThrow('bom_changed');
    expect(code(undefined)).toBeUndefined();
  });
});
