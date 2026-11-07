import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSourceSnapshot, sourceStillMatches } from '../../../src/main/execution/snapshot';

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'kagent-snapshot-'));
  roots.push(root);
  const workspaceRoot = join(root, 'workspace');
  const stagingParent = join(root, 'staging');
  mkdirSync(workspaceRoot); mkdirSync(stagingParent);
  return { root, workspaceRoot, stagingParent };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('source snapshot', () => {
  it('captures live dirty and explicit untracked bytes, then detects staleness', async () => {
    const { workspaceRoot, stagingParent } = fixture();
    mkdirSync(join(workspaceRoot, 'src'));
    writeFileSync(join(workspaceRoot, 'src', 'tracked.ts'), 'dirty content\n');
    writeFileSync(join(workspaceRoot, 'new.test.ts'), 'untracked test\n');
    const snapshot = await createSourceSnapshot({ workspaceRoot, stagingParent, entries: [
      { relativePath: 'src/tracked.ts', source: 'project' },
      { relativePath: 'new.test.ts', source: 'explicit_untracked' }
    ] });
    expect(snapshot.files.map(file => file.relativePath)).toEqual(['new.test.ts', 'src/tracked.ts']);
    expect(readFileSync(join(snapshot.sourceRoot, 'src', 'tracked.ts'), 'utf8')).toBe('dirty content\n');
    expect(readFileSync(join(snapshot.sourceRoot, 'new.test.ts'), 'utf8')).toBe('untracked test\n');
    expect(snapshot.manifestHash).toMatch(/^[a-f0-9]{64}$/);
    expect(await sourceStillMatches(workspaceRoot, snapshot)).toBe(true);
    writeFileSync(join(workspaceRoot, 'src', 'tracked.ts'), 'edited again\n');
    expect(await sourceStillMatches(workspaceRoot, snapshot)).toBe(false);
  });

  it('retries once when a source changes during copying', async () => {
    const { workspaceRoot, stagingParent } = fixture();
    writeFileSync(join(workspaceRoot, 'x.ts'), 'before');
    const attempts: number[] = [];
    const snapshot = await createSourceSnapshot({ workspaceRoot, stagingParent,
      entries: [{ relativePath: 'x.ts', source: 'project' }],
      onCopied: (_path, attempt) => { attempts.push(attempt); if (attempt === 1) writeFileSync(join(workspaceRoot, 'x.ts'), 'after'); }
    });
    expect(attempts).toEqual([1, 2]);
    expect(readFileSync(join(snapshot.sourceRoot, 'x.ts'), 'utf8')).toBe('after');
    expect(readdirSync(stagingParent)).toHaveLength(1);
  });

  it('fails closed after a second change and removes failed snapshot directories', async () => {
    const { workspaceRoot, stagingParent } = fixture();
    writeFileSync(join(workspaceRoot, 'x.ts'), 'before');
    await expect(createSourceSnapshot({ workspaceRoot, stagingParent,
      entries: [{ relativePath: 'x.ts', source: 'project' }],
      onCopied: (_path, attempt) => writeFileSync(join(workspaceRoot, 'x.ts'), 'changed-' + attempt)
    })).rejects.toMatchObject({ code: 'workspace_changed' });
    expect(readdirSync(stagingParent)).toEqual([]);
  });

  it('refuses secret paths, duplicate names and hard-linked inputs', async () => {
    const { workspaceRoot, stagingParent } = fixture();
    writeFileSync(join(workspaceRoot, 'safe.ts'), 'safe');
    const run = (relativePath: string) => createSourceSnapshot({ workspaceRoot, stagingParent,
      entries: [{ relativePath, source: 'project' }] });
    await expect(run('.env.local')).rejects.toMatchObject({ code: 'invalid_selection' });
    await expect(run('../secret')).rejects.toMatchObject({ code: 'invalid_selection' });
    await expect(createSourceSnapshot({ workspaceRoot, stagingParent, entries: [
      { relativePath: 'safe.ts', source: 'project' }, { relativePath: 'safe.ts', source: 'explicit_untracked' }
    ] })).rejects.toMatchObject({ code: 'invalid_selection' });
    linkSync(join(workspaceRoot, 'safe.ts'), join(workspaceRoot, 'linked.ts'));
    await expect(run('linked.ts')).rejects.toMatchObject({ code: 'source_unavailable' });
  });
});
