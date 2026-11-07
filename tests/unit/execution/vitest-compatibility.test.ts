import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { applyPinnedVitestWindowsCompatibility } from '../../../src/main/execution/vitest-compatibility';

it.skipIf(process.platform !== 'win32')('refuses changed import bytes without deleting the caller-owned root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kagent-compat-'));
  try {
    const rollup = 'node_modules/.pnpm/rollup@4.67.5/node_modules/rollup';
    const vite = 'node_modules/.pnpm/vite@6.3.5/node_modules/vite';
    const relative = rollup + '/dist/native.js';
    const file = join(root, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'tampered');
    const expected = Buffer.from('verified original');
    const imported = { files: [{ path: relative, bytes: expected.length,
      hash: createHash('sha256').update(expected).digest('hex') }], digest: 'a'.repeat(64) };
    const packages = [
      { name: 'rollup', version: '4.67.5', destination: rollup, integrity: '', indexDigest: '' },
      { name: 'vite', version: '6.3.5', destination: vite, integrity: '', indexDigest: '' }
    ];
    await expect(applyPinnedVitestWindowsCompatibility({ root, imported, packages, links: [] }))
      .rejects.toMatchObject({ code: 'environment_unavailable' });
    expect(existsSync(root)).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('tampered');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
