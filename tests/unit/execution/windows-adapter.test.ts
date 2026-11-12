import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as nativeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWindowsVerification, type WindowsRunnerOptions } from '../../../src/main/execution/windows-adapter';
import type { VerificationProfile } from '../../../src/main/execution/profiles';

const processes = vi.hoisted(() => ({ spawn: vi.fn(() => { throw new Error('Unexpected process launch'); }), spawnSync: vi.fn() }));
vi.mock('node:child_process', () => processes);
vi.mock('node:fs', async importOriginal => ({ ...(await importOriginal<typeof import('node:fs')>()) }));

let root: string;
let helper: string;
beforeEach(async () => {
  processes.spawn.mockClear(); processes.spawnSync.mockClear();
  root = await mkdtemp(join(tmpdir(), 'kagent-adapter-guard-'));
  helper = join(root, 'runner.exe'); await writeFile(helper, 'fixed helper fixture');
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

function afterHelperRead(callback: () => void): void {
  const original = nativeFs.createReadStream;
  vi.spyOn(nativeFs, 'createReadStream').mockImplementation((file, streamOptions) => {
    const stream = original(file, streamOptions);
    if (String(file) === helper) stream.once('end', callback);
    return stream;
  });
}

function options(assertCurrent: WindowsRunnerOptions['assertCurrent']): WindowsRunnerOptions {
  const profile: VerificationProfile = { id: 'fixed-profile', projectId: 'project', kind: 'node_test',
    runtimePath: process.execPath, runtimeDigest: 'a'.repeat(64), runtimeVersion: 'v24.18.0',
    testPaths: ['test/fixed.test.cjs'], runnerEntry: null, runnerConfigPath: null, compatibilityPolicy: null,
    dependencyDigest: null, lockDigest: null, timeoutMs: 1000, network: 'disabled', digest: 'b'.repeat(64) };
  return { helperPath: helper, expectedHelperDigest: createHash('sha256').update('fixed helper fixture').digest('hex'),
    profile, assertCurrent, prepareSnapshot: async () => { throw new Error('Unexpected preparation'); } };
}

describe.runIf(process.platform === 'win32')('Windows helper authorization boundary', () => {
  it('requires a live host check before reading or launching the helper', async () => {
    const input = options(async () => {});
    delete (input as Partial<WindowsRunnerOptions>).assertCurrent;
    await expect(runWindowsVerification(input)).rejects.toMatchObject({ code: 'invalid_helper' });
    expect(processes.spawn).not.toHaveBeenCalled();
    expect(processes.spawnSync).not.toHaveBeenCalled();
  });

  it('rechecks after helper hashing and refuses revoked authorization with zero processes', async () => {
    let current = true;
    afterHelperRead(() => { current = false; });
    await expect(runWindowsVerification(options(async () => {
      if (!current) throw new Error('authorization revoked');
    }))).rejects.toThrow('authorization revoked');
    expect(current).toBe(false);
    expect(processes.spawn).not.toHaveBeenCalled();
    expect(processes.spawnSync).not.toHaveBeenCalled();
  });

  it('checks cancellation synchronously after the final authorization await', async () => {
    let helperRead = false;
    afterHelperRead(() => { helperRead = true; });
    const controller = new AbortController();
    const input = options(async () => { if (helperRead) controller.abort(); });
    input.signal = controller.signal;
    await expect(runWindowsVerification(input)).rejects.toMatchObject({ code: 'invalid_helper' });
    expect(helperRead).toBe(true);
    expect(processes.spawn).not.toHaveBeenCalled();
  });

  it('never substitutes host execution for an altered helper', async () => {
    await writeFile(helper, 'tampered helper fixture');
    await expect(runWindowsVerification(options(async () => {}))).rejects.toMatchObject({ code: 'invalid_helper' });
    expect(processes.spawn).not.toHaveBeenCalled();
    expect(processes.spawnSync).not.toHaveBeenCalled();
  });
});
