import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DesktopBackend } from '../../src/main/app/backend';
import { SqliteStore } from '../../src/main/storage/sqlite';
import { SecretStore } from '../../src/main/security/secret-store';

const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

describe('review and revert (P3-07)', () => {
  let root: string;
  let workspace: string;
  let backend: DesktopBackend;
  let sessionId: string;
  let store: SqliteStore;
  const cleanup: string[] = [];

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'kagent-review-'));
    cleanup.push(root);
    workspace = join(root, 'workspace');
    mkdirSync(workspace);
    writeFileSync(join(workspace, 'src.txt'), 'after\n', 'utf8');
    const secrets = new SecretStore({ isEncryptionAvailable: () => false, encryptString: () => { throw new Error('unavailable'); }, decryptString: () => { throw new Error('unavailable'); } }, join(root, 'key'));
    secrets.set('test-key');
    backend = new DesktopBackend(new SqliteStore(join(root, 'conversations.db')), secrets, join(root, 'settings.json'));
    sessionId = (await backend.createSession(workspace)).id;
    store = (backend as unknown as { store: SqliteStore }).store;
  });
  afterEach(() => { backend.close(); for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  /** Record a modify change whose after state matches the current file bytes. */
  function recordChange(options: { evidenceNull?: boolean; operation?: 'create' | 'modify' } = {}): string {
    const run = store.runs.begin({ sessionId, requestId: randomUUID(), content: '任务', modelProfileSnapshot: '{}' }).run;
    const operation = options.operation ?? 'modify';
    const changeId = randomUUID();
    // The ledger requires the paired audit rows (tool call + approval) that the
    // in-run approval flow always creates.
    const toolCall = store.startToolCall({ sessionId, name: 'propose_file_patch' });
    store.addApproval({ id: changeId, sessionId, toolCallId: toolCall.id, operation });
    store.fileChanges.begin({
      id: changeId, runId: run.id, proposalVersion: sha('p' + changeId), relativePath: 'src.txt',
      operation, beforeHash: operation === 'create' ? null : sha('before\n'), afterHash: sha('after\n'),
      evidence: options.evidenceNull ? null
        : operation === 'create' ? { kind: 'full_file', before: null, after: 'after\n' }
          : { kind: 'exact_replacements', edits: [{ oldText: 'before', newText: 'after' }] },
    });
    return changeId;
  }

  it('lists task changes with evidence availability and renders the recorded diff', async () => {
    const changeId = recordChange();
    const changes = await backend.listSessionChanges(sessionId);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ changeId, relativePath: 'src.txt', status: 'pending', evidenceAvailable: true });
    const diff = await backend.readChangeDiff(sessionId, changeId);
    expect(diff.available).toBe(true);
    expect(diff.kind).toBe('exact');
    expect(diff.diff).toContain('src.txt');
    expect(diff.diff).toContain('-before');
    expect(diff.diff).toContain('+after');
  });

  it('reverts an applied change through the approval card and restores the before bytes', async () => {
    const changeId = recordChange();
    const publish = (event: { type: string; [key: string]: unknown }): void => {
      if (event.type === 'approval') {
        const proposal = event.proposal as { id: string; proposalVersion: string };
        void backend.respondToApproval(proposal.id, true, proposal.proposalVersion).catch(() => {});
      }
    };
    const outcome = await backend.proposeRevert(sessionId, changeId, publish);
    expect(outcome.status).toBe('applied');
    expect(readFileSync(join(workspace, 'src.txt'), 'utf8')).toBe('before\n');
  });

  it('stops with a conflict when the file changed externally', async () => {
    const changeId = recordChange();
    writeFileSync(join(workspace, 'src.txt'), 'external edit\n', 'utf8');
    const outcome = await backend.proposeRevert(sessionId, changeId, () => {});
    expect(outcome.status).toBe('conflict');
    expect(outcome.guidance).toContain('外部变化');
    expect(readFileSync(join(workspace, 'src.txt'), 'utf8')).toBe('external edit\n');
  });

  it('refuses to auto-delete created files and refuses expired evidence', async () => {
    const createdId = recordChange({ operation: 'create' });
    const created = await backend.proposeRevert(sessionId, createdId, () => {});
    expect(created.status).toBe('create-unsupported');
    expect(created.guidance).toContain('不会隐式删除');
    expect(readFileSync(join(workspace, 'src.txt'), 'utf8')).toBe('after\n');

    // Expired bodies are produced by the retention sweep over settled records.
    const expiredId = recordChange();
    store.fileChanges.finish(expiredId, 'approved', 'applied');
    store.fileChanges.clearExpired(Date.now() + 8 * 24 * 60 * 60 * 1000);
    expect(store.fileChanges.get(expiredId)?.evidence).toBeNull();
    const expired = await backend.proposeRevert(sessionId, expiredId, () => {});
    expect(expired.status).toBe('evidence-expired');
  });

  it('reports workspace-wide changes via the hardened git service', async () => {
    const outcome = await backend.getWorkspaceChanges(sessionId);
    // The harness workspace is not a git repository: the view fails closed.
    expect(outcome.available).toBe(false);
    expect(outcome.reason).toBe('not-a-repository');
  });
});
