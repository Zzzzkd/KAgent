import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { discoverTrustedNodeInputs, registerTrustedNodeProfile } from '../../../src/main/execution/trusted-node-profile';
import type { VerificationService } from '../../../src/main/execution/verification-service';

it('selects live source and Node tests without secrets or node_modules', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kagent-trusted-node-'));
  try {
    mkdirSync(join(root, 'src'));
    mkdirSync(join(root, 'test'));
    mkdirSync(join(root, 'node_modules'));
    writeFileSync(join(root, 'src', 'solution.cjs'), 'module.exports = 1');
    writeFileSync(join(root, 'src', '.env'), 'not-copied');
    writeFileSync(join(root, 'test', 'solution.test.cjs'), 'require("node:test").test("ok", () => {});');
    writeFileSync(join(root, 'node_modules', 'package.js'), 'not-copied');
    writeFileSync(join(root, 'package.json'), '{}');
    const found = await discoverTrustedNodeInputs(root);
    expect(found?.testPaths).toEqual(['test/solution.test.cjs']);
    expect(found?.entries.map(entry => entry.relativePath)).toEqual([
      'package.json', 'src/solution.cjs', 'test/solution.test.cjs'
    ]);
    const register = vi.fn().mockResolvedValue({ id: 'profile' });
    const profile = await registerTrustedNodeProfile({ register } as unknown as VerificationService,
      { sessionId: 'project', workspaceRoot: root, runtimePath: process.execPath });
    expect(profile?.id).toBe('profile');
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'project', kind: 'node_test',
      testPaths: ['test/solution.test.cjs'], runtimeVersion: process.version }), root, found?.entries);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('refuses a linked source directory instead of following its target', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kagent-trusted-link-'));
  const outside = mkdtempSync(join(tmpdir(), 'kagent-trusted-outside-'));
  try {
    mkdirSync(join(root, 'test'));
    writeFileSync(join(root, 'test', 'value.test.cjs'), 'module.exports = 1');
    symlinkSync(outside, join(root, 'src'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(await discoverTrustedNodeInputs(root)).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
