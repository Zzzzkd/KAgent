import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { discoverTrustedNodeInputs, registerTrustedNodeProfile } from '../../../src/main/execution/trusted-node-profile';
import type { VerificationService } from '../../../src/main/execution/verification-service';
import { PermissionService } from '../../../src/main/permissions/permission-service';
import * as fileIO from 'node:fs/promises';

vi.mock('node:fs/promises', async importOriginal => ({ ...(await importOriginal<typeof import('node:fs/promises')>()) }));

it('filters a protected descendant before traversing it or advertising its filenames', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kagent-trusted-filter-'));
  const userData = mkdtempSync(join(tmpdir(), 'kagent-trusted-private-'));
  const protectedDirectory = join(root, 'src', 'private');
  mkdirSync(protectedDirectory, { recursive: true }); mkdirSync(join(root, 'test'));
  writeFileSync(join(protectedDirectory, 'audit-secret.cjs'), 'private');
  writeFileSync(join(root, 'src', 'ordinary.cjs'), 'module.exports = 1');
  writeFileSync(join(root, 'test', 'ordinary.test.cjs'), 'module.exports = 1');
  const permissions = new PermissionService({ userData, systemPaths: [], installPaths: [protectedDirectory] });
  const reads = vi.spyOn(fileIO, 'readdir');
  try {
    const found = await discoverTrustedNodeInputs(root, permissions);
    expect(found?.entries.map(entry => entry.relativePath)).toEqual(['src/ordinary.cjs', 'test/ordinary.test.cjs']);
    expect(reads.mock.calls.some(call => String(call[0]) === protectedDirectory)).toBe(false);
    expect(JSON.stringify(found)).not.toContain('audit-secret');
  } finally {
    reads.mockRestore(); rmSync(root, { recursive: true, force: true }); rmSync(userData, { recursive: true, force: true });
  }
});

it('selects live source and Node tests without secrets or node_modules', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kagent-trusted-node-'));
  const userData = mkdtempSync(join(tmpdir(), 'kagent-trusted-private-'));
  const permissions = new PermissionService({ userData, systemPaths: [] });
  try {
    mkdirSync(join(root, 'src'));
    mkdirSync(join(root, 'test'));
    mkdirSync(join(root, 'node_modules'));
    writeFileSync(join(root, 'src', 'solution.cjs'), 'module.exports = 1');
    writeFileSync(join(root, 'src', '.env'), 'not-copied');
    writeFileSync(join(root, 'test', 'solution.test.cjs'), 'require("node:test").test("ok", () => {});');
    writeFileSync(join(root, 'node_modules', 'package.js'), 'not-copied');
    writeFileSync(join(root, 'package.json'), '{}');
    const found = await discoverTrustedNodeInputs(root, permissions);
    expect(found?.testPaths).toEqual(['test/solution.test.cjs']);
    expect(found?.entries.map(entry => entry.relativePath)).toEqual([
      'package.json', 'src/solution.cjs', 'test/solution.test.cjs'
    ]);
    const register = vi.fn().mockResolvedValue({ id: 'profile' });
    const profile = await registerTrustedNodeProfile({ register } as unknown as VerificationService,
      { permissions, sessionId: 'project', workspaceRoot: root, runtimePath: process.execPath });
    expect(profile?.id).toBe('profile');
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'project', kind: 'node_test',
      testPaths: ['test/solution.test.cjs'], runtimeVersion: process.version }), root, found?.entries);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(userData, { recursive: true, force: true }); }
});

it('refuses a linked source directory instead of following its target', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kagent-trusted-link-'));
  const outside = mkdtempSync(join(tmpdir(), 'kagent-trusted-outside-'));
  const permissions = new PermissionService({ userData: outside, systemPaths: [] });
  try {
    mkdirSync(join(root, 'test'));
    writeFileSync(join(root, 'test', 'value.test.cjs'), 'module.exports = 1');
    symlinkSync(outside, join(root, 'src'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(await discoverTrustedNodeInputs(root, permissions)).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
