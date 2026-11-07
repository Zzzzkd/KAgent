import { createHash, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { priorFactCard } from '../../../src/main/agent/history-window';
import { SqliteStore } from '../../../src/main/storage/sqlite';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

it('retains only durable approval, change and command exit facts across runs', () => {
  const store = new SqliteStore(':memory:');
  try {
    const session = store.createSession({ title: 'task', workspacePath: '' });
    const old = store.runs.begin({ sessionId: session.id, requestId: randomUUID(),
      content: 'old text is not a fact', modelProfileSnapshot: '{}' }).run;
    store.runs.append(old.id, { type: 'approval_resolved', approvalId: 'approval-1', decision: 'approved' });
    store.runs.append(old.id, { type: 'change_finished', changeId: 'change-1', status: 'conflict' });
    const file = { relativePath: 'test/a.cjs', source: 'project' as const, bytes: 1, hash: hash('a') };
    const approval = store.verifications.createApproval({ runId: old.id, projectId: 'project',
      profileDigest: hash('profile'), proposalVersion: hash('version') });
    store.verifications.decide(approval.id, approval.proposalVersion, 'approved', 'once');
    const verification = store.verifications.begin({ runId: old.id, approvalId: approval.id,
      fingerprint: hash('fingerprint'), sourceManifestHash: hash(JSON.stringify([file])),
      sourceFiles: [file], profileSnapshot: '{}' });
    store.verifications.finish(verification.id, { status: 'failed', exitCode: 1, durationMs: 12 });
    store.runs.append(old.id, { type: 'run_finished', status: 'completed' });
    const current = store.runs.begin({ sessionId: session.id, requestId: randomUUID(),
      content: 'new work', modelProfileSnapshot: '{}' }).run;
    const card = priorFactCard(store.runs.recentChangeFacts(session.id, current.id),
      store.verifications.recentForSession(session.id, current.id));
    expect(card?.role).toBe('system');
    expect(card?.content).toContain('Change change-1: conflict');
    expect(card?.content).toContain('exit=1');
    expect(card?.content).not.toContain('old text is not a fact');
    expect(card?.content).toContain('historical pass applies only to its fingerprint');
  } finally { store.close(); }
});
