import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { importOfflineDependencies, importPinnedPnpmGraph, importPinnedPnpmPackages } from '../../../src/main/execution/dependency-import';

const dirs: string[] = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'kagent-deps-')); dirs.push(dir);
  const sourceRoot = join(dir, 'node_modules'); mkdirSync(sourceRoot);
  return { dir, sourceRoot, destinationRoot: join(dir, 'snapshot-deps') };
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('offline dependency import', () => {
  it('materializes selected internal links as new files without package installation', async () => {
    const { sourceRoot, destinationRoot } = fixture();
    mkdirSync(join(sourceRoot, '.pnpm')); mkdirSync(join(sourceRoot, '.pnpm', 'pkg'));
    writeFileSync(join(sourceRoot, '.pnpm', 'pkg', 'index.js'), 'module.exports = 1');
    symlinkSync(join(sourceRoot, '.pnpm', 'pkg'), join(sourceRoot, 'pkg'), 'junction');
    const imported = await importOfflineDependencies({ sourceRoot, destinationRoot, selected: ['pkg'] });
    expect(readFileSync(join(destinationRoot, 'pkg', 'index.js'), 'utf8')).toBe('module.exports = 1');
    expect(imported.files).toMatchObject([{ path: 'pkg/index.js' }]);
    expect(imported.digest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects escaping links, secret names and hard links', async () => {
    const { dir, sourceRoot, destinationRoot } = fixture();
    mkdirSync(join(dir, 'outside')); writeFileSync(join(dir, 'outside', 'private.txt'), 'secret');
    symlinkSync(join(dir, 'outside'), join(sourceRoot, 'escape'), 'junction');
    await expect(importOfflineDependencies({ sourceRoot, destinationRoot, selected: ['escape'] }))
      .rejects.toMatchObject({ code: 'environment_unavailable' });
    await expect(importOfflineDependencies({ sourceRoot, destinationRoot: join(dir, 'other'), selected: ['.env'] }))
      .rejects.toMatchObject({ code: 'invalid_selection' });
    await expect(importOfflineDependencies({ sourceRoot, destinationRoot: join(dir, 'device'), selected: ['CON.txt'] }))
      .rejects.toMatchObject({ code: 'invalid_selection' });
    writeFileSync(join(sourceRoot, 'package.js'), 'plain');
    linkSync(join(sourceRoot, 'package.js'), join(sourceRoot, 'linked.js'));
    await expect(importOfflineDependencies({ sourceRoot, destinationRoot: join(dir, 'third'), selected: ['linked.js'] }))
      .rejects.toMatchObject({ code: 'environment_unavailable' });
  });

  it('copies a pinned content-addressed package without sharing store hardlinks', async () => {
    const { dir } = fixture();
    const storeRoot = join(dir, 'store');
    const destinationRoot = join(dir, 'materialized');
    const bytes = Buffer.from('module.exports = 1\n');
    const fileIntegrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
    const fileHash = createHash('sha512').update(bytes).digest('hex');
    const objectDir = join(storeRoot, 'files', fileHash.slice(0, 2));
    mkdirSync(objectDir, { recursive: true });
    const objectPath = join(objectDir, fileHash.slice(2));
    writeFileSync(objectPath, bytes);
    linkSync(objectPath, join(dir, 'same-bytes'));
    expect(statSync(objectPath).nlink).toBe(2);
    const packageIntegrity = 'sha512-' + createHash('sha512').update('pinned tarball').digest('base64');
    const packageHash = createHash('sha512').update('pinned tarball').digest('hex');
    const indexDir = join(storeRoot, 'index', packageHash.slice(0, 2));
    mkdirSync(indexDir, { recursive: true });
    const indexPath = join(indexDir, packageHash.slice(2, 64) + '-pkg@1.0.0.json');
    const indexBytes = Buffer.from(JSON.stringify({ name: 'pkg', version: '1.0.0', files: {
      'index.js': { integrity: fileIntegrity, size: bytes.length, mode: 0o644 }
    } }));
    writeFileSync(indexPath, indexBytes);
    const indexDigest = createHash('sha256').update(indexBytes).digest('hex');
    const request = { storeRoot, destinationRoot, packages: [{ name: 'pkg', version: '1.0.0',
      integrity: packageIntegrity, indexDigest, destination: 'node_modules/pkg' }] };
    const imported = await importPinnedPnpmPackages(request);
    const copied = join(destinationRoot, 'node_modules', 'pkg', 'index.js');
    expect(readFileSync(copied).equals(bytes)).toBe(true);
    expect(statSync(copied).nlink).toBe(1);
    expect(imported.files).toMatchObject([{ path: 'node_modules/pkg/index.js' }]);
    const graphRoot = join(dir, 'graph');
    const graph = await importPinnedPnpmGraph({ storeRoot, destinationRoot: graphRoot, packages: [{
      ...request.packages[0], destination: 'node_modules/.pnpm/pkg@1.0.0/node_modules/pkg'
    }], links: [{ path: 'node_modules/pkg', target: 'node_modules/.pnpm/pkg@1.0.0/node_modules/pkg' }] });
    expect(readFileSync(join(graphRoot, 'node_modules/pkg/index.js'), 'utf8')).toBe(bytes.toString());
    expect(realpathSync(join(graphRoot, 'node_modules/pkg'))).toBe(realpathSync(join(graphRoot, 'node_modules/.pnpm/pkg@1.0.0/node_modules/pkg')));
    expect(graph.digest).not.toBe(imported.digest);
    await expect(importPinnedPnpmGraph({ storeRoot, destinationRoot: join(dir, 'unsafe'), packages: request.packages,
      links: [{ path: 'node_modules/escape', target: '../outside' }] }))
      .rejects.toMatchObject({ code: 'invalid_selection' });
    writeFileSync(indexPath, Buffer.concat([indexBytes, Buffer.from(' ')]));
    await expect(importPinnedPnpmPackages({ ...request, destinationRoot: join(dir, 'tampered') }))
      .rejects.toMatchObject({ code: 'environment_unavailable' });
  });
});
