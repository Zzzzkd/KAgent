import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { SqliteStore } from '../../../src/main/storage/sqlite';

const directories: string[] = [];
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

it('keeps approved edit evidence across restart and marks only unfinished changes unknown', () => {
  const directory = mkdtempSync(join(tmpdir(), 'kagent-file-changes-'));
  directories.push(directory);
  const file = join(directory, 'data.db');
  const store = new SqliteStore(file);
  const session = store.createSession({ title: 'task', workspacePath: join(directory, 'workspace') });
  const run = store.runs.begin({ sessionId: session.id, requestId: randomUUID(),
    content: 'change file', modelProfileSnapshot: '{}' }).run;
  const makeApproval = () => {
    const call = store.startToolCall({ sessionId: session.id, name: 'propose_file_patch' });
    const id = randomUUID();
    store.addApproval({ id, sessionId: session.id, toolCallId: call.id, operation: 'modify' });
    return id;
  };
  const first = makeApproval();
  store.fileChanges.begin({ id: first, runId: run.id, proposalVersion: hash('proposal'),
    relativePath: 'src/solution.cjs', operation: 'modify', beforeHash: hash('before'),
    afterHash: hash('after'), evidence: { kind: 'exact_replacements',
      edits: [{ oldText: 'before', newText: 'after' }] } });
  store.fileChanges.finish(first, 'approved', 'applied');
  expect(() => store.fileChanges.finish(first, 'approved', 'applied')).toThrow();
  const second = makeApproval();
  store.fileChanges.begin({ id: second, runId: run.id, proposalVersion: hash('second'),
    relativePath: 'src/other.cjs', operation: 'modify', beforeHash: hash('old'),
    afterHash: hash('new'), evidence: { kind: 'exact_replacements',
      edits: [{ oldText: 'old', newText: 'new' }] } });
  store.close();

  const reopened = new SqliteStore(file);
  let usageBeforeExpiry = 0;
  try {
    reopened.recoverInterruptedAudit();
    expect(reopened.fileChanges.forRun(run.id)).toMatchObject([
      { id: first, relativePath: 'src/solution.cjs', decision: 'approved', status: 'applied',
        evidence: { kind: 'exact_replacements', edits: [{ oldText: 'before', newText: 'after' }] } },
      { id: second, relativePath: 'src/other.cjs', decision: 'unknown', status: 'unknown' }
    ]);
    reopened.recoverInterruptedAudit();
    expect(reopened.fileChanges.get(second)?.status).toBe('unknown');
    usageBeforeExpiry = reopened.verifications.artifactUsage();
  } finally { reopened.close(); }
  const legacy = new Database(file);
  legacy.prepare('UPDATE file_changes SET created_at=? WHERE id=?')
    .run('2020-01-01T00:00:00.000Z', first);
  legacy.close();
  const expired = new SqliteStore(file);
  try {
    expect(expired.fileChanges.get(first)).toMatchObject({
      id: first, relativePath: 'src/solution.cjs', decision: 'approved', status: 'applied',
      evidence: null
    });
    expect(expired.fileChanges.get(second)?.evidence).not.toBeNull();
    expect(expired.verifications.artifactUsage()).toBeLessThan(usageBeforeExpiry);
  } finally { expired.close(); }
}, 15_000);
