import type { VerificationProfile } from './profiles';

export const RUNNER_PROTOCOL_MAGIC = 'KAR2';
export type RunnerEndStatus = 'exited' | 'timed_out' | 'cancelled' | 'cleanup_failed' | 'launch_failed';
export type RunnerFrame = { type: 'ready'; profileFolder: string } | { type: 'log'; bytes: Buffer } |
  { type: 'done'; status: RunnerEndStatus; exitCode: number; elapsedMs: number; truncated: boolean } |
  { type: 'error'; code: string };
const statuses: RunnerEndStatus[] = ['exited', 'timed_out', 'cancelled', 'cleanup_failed', 'launch_failed'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function field(value: string, maxBytes: number): Buffer {
  if (typeof value !== 'string' || value.includes('\0')) throw new Error('invalid runner field');
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length < 1 || bytes.length > maxBytes || bytes.toString('utf8') !== value) throw new Error('invalid runner field');
  const prefix = Buffer.alloc(2); prefix.writeUInt16LE(bytes.length);
  return Buffer.concat([prefix, bytes]);
}

/** Length-prefixed native protocol; fields originate from an application-owned verified profile. */
export function encodeRunnerRequest(profile: VerificationProfile, runId: string): Buffer {
  if (!uuid.test(runId) || !Number.isSafeInteger(profile.timeoutMs) || profile.timeoutMs < 1000 ||
      profile.timeoutMs > 600_000 || profile.testPaths.length < 1 || profile.testPaths.length > 20 ||
      !/^v(?:22|24)\.\d+\.\d+$/.test(profile.runtimeVersion))
    throw new Error('invalid runner request');
  const kind = profile.kind === 'node_test'
    ? profile.runtimeVersion.startsWith('v22.') ? 3 : 1
    : profile.kind === 'vitest' ? 2 : 0;
  if (!kind) throw new Error('invalid runner kind');
  const header = Buffer.alloc(6); header.writeUInt8(kind, 0); header.writeUInt32LE(profile.timeoutMs, 1);
  header.writeUInt8(profile.testPaths.length, 5);
  const body = Buffer.concat([header, field(runId, 36), field(profile.runtimePath, 4096),
    ...(kind === 2 ? [field(profile.runnerEntry!, 1024), field(profile.runnerConfigPath!, 1024)] : []),
    ...profile.testPaths.map(path => field(path, 1024))]);
  if (body.length > 32_768) throw new Error('runner request too large');
  const outer = Buffer.alloc(8); outer.write(RUNNER_PROTOCOL_MAGIC, 0, 'ascii'); outer.writeUInt32LE(body.length, 4);
  return Buffer.concat([outer, body]);
}

export class RunnerFrameDecoder {
  private pending = Buffer.alloc(0);
  private ended = false;

  push(chunk: Buffer): RunnerFrame[] {
    if (this.ended || !Buffer.isBuffer(chunk)) throw new Error('invalid runner stream');
    const frames: RunnerFrame[] = [];
    // A single pipe read can contain many valid frames. Bound only the
    // unparsed fragment, not the combined size of already complete frames.
    for (let offset = 0; offset < chunk.length;) {
      const end = Math.min(offset + 16_384, chunk.length);
      this.pending = Buffer.concat([this.pending, chunk.subarray(offset, end)]);
      offset = end;
      if (this.pending.length > 64 * 1024) throw new Error('runner frame overflow');
      while (this.pending.length >= 5) {
      const type = String.fromCharCode(this.pending[0]);
      const length = this.pending.readUInt32LE(1);
      const limit = type === 'L' ? 16_384 : type === 'R' ? 4096 : type === 'E' ? 512 : type === 'D' ? 10 : 0;
      if (!limit || length > limit || (type === 'D' && length !== 10)) throw new Error('invalid runner frame');
      if (this.pending.length < 5 + length) break;
      const payload = this.pending.subarray(5, 5 + length);
      this.pending = this.pending.subarray(5 + length);
      if (type === 'L') frames.push({ type: 'log', bytes: Buffer.from(payload) });
      else if (type === 'D') {
        const status = statuses[payload[0]];
        if (!status || payload[9] > 1) throw new Error('invalid runner status');
        frames.push({ type: 'done', status, exitCode: payload.readInt32LE(1),
          elapsedMs: payload.readUInt32LE(5), truncated: payload[9] === 1 });
        this.ended = true;
        if (this.pending.length || offset < chunk.length) throw new Error('trailing runner frame');
      } else {
        const value = payload.toString('utf8');
        if (!value || Buffer.from(value, 'utf8').compare(payload) !== 0 || value.includes('\0'))
          throw new Error('invalid runner text');
        if (type === 'R') frames.push({ type: 'ready', profileFolder: value });
        else frames.push({ type: 'error', code: value });
      }
      }
    }
    return frames;
  }

  finish(): void { if (this.pending.length) throw new Error('truncated runner frame'); }
}
