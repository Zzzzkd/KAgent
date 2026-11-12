import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import type { VerificationProfile } from './profiles';
import { encodeRunnerRequest, RunnerFrameDecoder, type RunnerEndStatus } from './runner-protocol';
import { assertResourceIdentity, captureResourceIdentity } from '../permissions/resource-resolver';

export interface WindowsRunResult {
  runId: string; status: RunnerEndStatus; exitCode: number; elapsedMs: number;
  truncated: boolean; logBytes: number; helperError?: string;
}
export class WindowsRunnerError extends Error {
  constructor(readonly code: 'invalid_helper' | 'environment_unavailable' | 'cleanup_failed') {
    super(code); this.name = 'WindowsRunnerError';
  }
}
export interface WindowsRunnerOptions {
  helperPath: string; expectedHelperDigest: string; profile: VerificationProfile;
  /** Main-process authority; checked again after asynchronous helper validation. */
  assertCurrent(): Promise<void> | void;
  prepareSnapshot(profileFolder: string): Promise<void>;
  onLog?(bytes: Buffer): void;
  signal?: AbortSignal;
}
const digestPattern = /^[a-f0-9]{64}$/;
async function digest(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
function expectedFolder(runId: string): string {
  const local = process.env.LOCALAPPDATA;
  if (!local || !path.isAbsolute(local)) throw new WindowsRunnerError('environment_unavailable');
  return path.join(local, 'Packages', 'kagentrun-' + runId, 'AC');
}
function cleanup(helper: string, runId: string): boolean {
  const result = spawnSync(helper, ['--cleanup', runId], {
    windowsHide: true, timeout: 5000, stdio: 'ignore',
    env: { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: process.env.LOCALAPPDATA }
  });
  return !result.error && result.status === 0;
}

/** Main-process-only bridge. The child receives no model text or shell command string. */
export async function runWindowsVerification(options: WindowsRunnerOptions): Promise<WindowsRunResult> {
  if (process.platform !== 'win32' || !path.isAbsolute(options.helperPath) ||
      !digestPattern.test(options.expectedHelperDigest) || typeof options.assertCurrent !== 'function' || options.signal?.aborted)
    throw new WindowsRunnerError('invalid_helper');
  await options.assertCurrent();
  if (options.signal?.aborted) throw new WindowsRunnerError('invalid_helper');
  let actual: string;
  try {
    const identity = await captureResourceIdentity(options.helperPath);
    const before = await lstat(options.helperPath, { bigint: true });
    if (identity.kind !== 'file' || !before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.ino === 0n) throw new Error('unsafe helper');
    actual = await realpath(options.helperPath);
    if (actual.toLowerCase() !== path.resolve(options.helperPath).toLowerCase() ||
        await digest(actual) !== options.expectedHelperDigest) throw new Error('helper digest mismatch');
    const after = await lstat(actual, { bigint: true });
    if (after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs)
      throw new Error('helper changed');
    await assertResourceIdentity(identity);
  } catch { throw new WindowsRunnerError('invalid_helper'); }
  const runId = randomUUID();
  const request = encodeRunnerRequest(options.profile, runId);
  // Keep the broker alive long enough to observe stdin EOF and tear down its Job
  // when the Electron main process disappears without a normal shutdown.
  await options.assertCurrent();
  if (options.signal?.aborted) throw new WindowsRunnerError('invalid_helper');
  const child = spawn(actual, [], { windowsHide: true, detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: process.env.LOCALAPPDATA }
  });
  const decoder = new RunnerFrameDecoder();
  let ready = false, done: WindowsRunResult | undefined, helperError: string | undefined;
  let logBytes = 0, failed: Error | undefined, stderr = '';
  const fail = (error: Error) => { if (!failed) failed = error; child.kill(); };
  const abort = () => { if (child.stdin.writable) child.stdin.write('C'); };
  options.signal?.addEventListener('abort', abort, { once: true });
  child.stdin.on('error', () => { /* Process exit is handled by close. */ });
  child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4096); });
  child.stdout.on('data', chunk => {
    try {
      for (const frame of decoder.push(chunk)) {
        if (frame.type === 'ready') {
          if (ready || done || frame.profileFolder.toLowerCase() !== expectedFolder(runId).toLowerCase())
            throw new WindowsRunnerError('environment_unavailable');
          ready = true;
          void Promise.resolve().then(() => options.assertCurrent()).then(() => options.prepareSnapshot(frame.profileFolder)).then(() => options.assertCurrent()).then(() => {
            if (!done && child.stdin.writable) child.stdin.write(options.signal?.aborted ? 'C' : 'S');
          }, error => { failed = error instanceof Error ? error : new Error(String(error)); abort(); });
        } else if (frame.type === 'log') {
          if (!ready || done) throw new WindowsRunnerError('environment_unavailable');
          logBytes += frame.bytes.length;
          if (logBytes > 10 * 1024 * 1024) throw new WindowsRunnerError('environment_unavailable');
          options.onLog?.(frame.bytes);
        } else if (frame.type === 'error') {
          helperError = frame.code;
        } else {
          if (done) throw new WindowsRunnerError('environment_unavailable');
          done = { runId, status: frame.status, exitCode: frame.exitCode,
            elapsedMs: frame.elapsedMs, truncated: frame.truncated, logBytes, helperError };
        }
      }
    } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
  });
  child.stdin.write(request);
  const timer = setTimeout(() => fail(new WindowsRunnerError('cleanup_failed')),
    options.profile.timeoutMs + 40_000);
  const exit = await new Promise<number | null>((resolve, reject) => {
    child.once('close', resolve); child.once('error', reject);
  }).catch(error => { failed = error instanceof Error ? error : new Error(String(error)); return null; });
  clearTimeout(timer);
  options.signal?.removeEventListener('abort', abort);
  try { decoder.finish(); } catch (error) { failed ??= error as Error; }
  if (failed || !done || exit === null || (exit !== 0 && done.status !== 'cleanup_failed')) {
    if (!cleanup(actual, runId)) throw new WindowsRunnerError('cleanup_failed');
    throw failed instanceof WindowsRunnerError ? failed : new WindowsRunnerError('environment_unavailable');
  }
  if (done.status === 'cleanup_failed') throw new WindowsRunnerError('cleanup_failed');
  if (stderr && !done.helperError) done.helperError = stderr;
  return done;
}
