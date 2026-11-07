import { expect, it } from 'vitest';
import { encodeRunnerRequest, RunnerFrameDecoder } from '../../../src/main/execution/runner-protocol';
import type { VerificationProfile } from '../../../src/main/execution/profiles';

const frame = (type: string, bytes: Buffer) => {
  const header = Buffer.alloc(5); header.write(type, 0, 'ascii'); header.writeUInt32LE(bytes.length, 1);
  return Buffer.concat([header, bytes]);
};

it('encodes a bounded native request from a fixed profile', () => {
  const profile = { kind: 'node_test', runtimePath: 'C:/node.exe', runtimeVersion: 'v24.18.0', timeoutMs: 120_000,
    testPaths: ['test/solution.test.cjs'] } as VerificationProfile;
  const bytes = encodeRunnerRequest(profile, '01234567-89ab-cdef-0123-456789abcdef');
  expect(bytes.toString('ascii', 0, 4)).toBe('KAR2');
  expect(bytes.readUInt32LE(4)).toBe(bytes.length - 8);
  expect(bytes[8]).toBe(1);
  expect(encodeRunnerRequest({ ...profile, runtimeVersion: 'v22.15.0' },
    '01234567-89ab-cdef-0123-456789abcdef')[8]).toBe(3);
  expect(bytes.readUInt32LE(9)).toBe(120_000);
  expect(() => encodeRunnerRequest({ ...profile, testPaths: ['../secret'] }, 'invalid')).toThrow();
});

it('keeps child output separate from length-framed control messages', () => {
  const done = Buffer.alloc(10); done[0] = 0; done.writeInt32LE(0, 1); done.writeUInt32LE(123, 5);
  const data = Buffer.concat([frame('R', Buffer.from('C:/private/snapshot')),
    frame('L', Buffer.from('KAR2 DONE 0\n')), frame('D', done)]);
  const decoder = new RunnerFrameDecoder();
  expect(decoder.push(data.subarray(0, 7))).toEqual([]);
  expect(decoder.push(data.subarray(7))).toEqual([
    { type: 'ready', profileFolder: 'C:/private/snapshot' },
    { type: 'log', bytes: Buffer.from('KAR2 DONE 0\n') },
    { type: 'done', status: 'exited', exitCode: 0, elapsedMs: 123, truncated: false }
  ]);
  decoder.finish();
  expect(() => decoder.push(Buffer.alloc(0))).toThrow();
  expect(() => new RunnerFrameDecoder().push(frame('L', Buffer.alloc(16_385)))).toThrow();
  const batched = Buffer.concat(Array.from({ length: 8 }, () => frame('L', Buffer.alloc(16_384))));
  expect(new RunnerFrameDecoder().push(batched)).toHaveLength(8);
});
