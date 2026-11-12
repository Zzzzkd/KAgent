import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesktopBackend } from '../../src/main/app/backend';
import { SqliteStore } from '../../src/main/storage/sqlite';
import { SecretStore } from '../../src/main/security/secret-store';
import type { ResourceAuthority } from '../../src/main/permissions/resource-authority';
import * as readOnly from '../../src/main/tools/read-only';
import { ChangeApprovalManager } from '../../src/main/permissions/change-approval';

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
    const userData = join(root, 'userData');
    mkdirSync(userData);
    writeFileSync(join(workspace, 'src.txt'), 'after\n', 'utf8');
    const secrets = new SecretStore({ isEncryptionAvailable: () => false, encryptString: () => { throw new Error('unavailable'); }, decryptString: () => { throw new Error('unavailable'); } }, join(userData, 'key'));
    secrets.set('test-key');
    backend = new DesktopBackend(new SqliteStore(join(userData, 'conversations.db')), secrets, join(userData, 'settings.json'));
    sessionId = (await backend.createSession(workspace)).id;
    store = (backend as unknown as { store: SqliteStore }).store;
  });
  afterEach(async () => { await backend.close(); for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  /** Record a modify change whose after state matches the current file bytes. */
  async function recordChange(options: { operation?: 'create' | 'modify'; pending?: boolean; owner?: string;
    runId?: string; path?: string; before?: string; after?: string; full?: boolean; legacy?: boolean } = {}): Promise<string> {
    const owner = options.owner ?? sessionId;
    const runId = options.runId ?? store.runs.begin({ sessionId: owner, requestId: randomUUID(), content: '任务', modelProfileSnapshot: '{}' }).run.id;
    const operation = options.operation ?? 'modify';
    const changeId = randomUUID();
    // The ledger requires the paired audit rows (tool call + approval) that the
    // in-run approval flow always creates.
    const toolCall = store.startToolCall({ sessionId: owner, name: 'propose_file_patch' });
    store.addApproval({ id: changeId, sessionId: owner, toolCallId: toolCall.id, operation });
    const before = options.before ?? 'before\n', after = options.after ?? 'after\n';
    const relativePath = options.path ?? 'src.txt';
    let resource: { targetId: string; scopeId: string } | undefined;
    if (!options.legacy) {
      // This fixture models the persisted, post-write target using real identities.
      // No scope or inode is invented, and the real application protections apply.
      const authority = (backend as unknown as { authority(): ResourceAuthority }).authority();
      const scope = await authority.primary(owner, workspace);
      mkdirSync(join(workspace, relativePath, '..'), { recursive: true });
      writeFileSync(join(workspace, relativePath), after, 'utf8');
      const target = await authority.target(scope, relativePath, 'modify');
      await authority.recordWritten(target, target.fileIdentity ?? undefined);
      resource = { targetId: target.targetId, scopeId: scope.scopeId };
    }
    store.fileChanges.begin({
      id: changeId, runId, proposalVersion: sha('p' + changeId), relativePath,
      operation, beforeHash: operation === 'create' ? null : sha(before), afterHash: sha(after),
      evidence: operation === 'create' || options.full ? { kind: 'full_file', before: operation === 'create' ? null : before, after }
        : { kind: 'exact_replacements', edits: [{ oldText: before.trimEnd(), newText: after.trimEnd() }] },
      ...resource,
    });
    if (!options.pending) store.fileChanges.finish(changeId, 'approved', 'applied');
    return changeId;
  }

  it('lists task changes with evidence availability and renders the recorded diff', async () => {
    const changeId = await recordChange({ pending: true });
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
    const changeId = await recordChange();
    const publish = (event: { type: string; [key: string]: unknown }): void => {
      if (event.type === 'approval') {
        const proposal = event.proposal as { id: string; proposalVersion: string };
        void backend.respondToApproval(proposal.id, true, proposal.proposalVersion).catch(() => {});
      }
    };
    const outcome = await backend.proposeRevert(sessionId, changeId, publish);
    expect(outcome.status).toBe('applied');
    expect(readFileSync(join(workspace, 'src.txt'), 'utf8')).toBe('before\n');
    expect(store.fileChanges.get(changeId)?.revertedAt).toEqual(expect.any(String));
    expect(await backend.listSessionChanges(sessionId)).toMatchObject([{ changeId, revertedAt: expect.any(String) }]);
    expect((await backend.listSessionChanges(sessionId))[0]).not.toHaveProperty('sessionFileStats');
    expect((await backend.readChangeDiff(sessionId, changeId)).available).toBe(true);
    expect((await backend.proposeRevert(sessionId, changeId, publish)).status).toBe('conflict');
  });

  it('stops with a conflict when the file changed externally', async () => {
    const changeId = await recordChange();
    writeFileSync(join(workspace, 'src.txt'), 'external edit\n', 'utf8');
    const outcome = await backend.proposeRevert(sessionId, changeId, () => {});
    expect(outcome.status).toBe('conflict');
    expect(outcome.guidance).toContain('已变化');
    expect(readFileSync(join(workspace, 'src.txt'), 'utf8')).toBe('external edit\n');
  });

  it('refuses to auto-delete created files and refuses expired evidence', async () => {
    const createdId = await recordChange({ operation: 'create' });
    const created = await backend.proposeRevert(sessionId, createdId, () => {});
    expect(created.status).toBe('create-unsupported');
    expect(created.guidance).toContain('不会隐式删除');
    expect(readFileSync(join(workspace, 'src.txt'), 'utf8')).toBe('after\n');

    // Expired bodies are produced by the retention sweep over settled records.
    const expiredId = await recordChange();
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

  // Build 26 real filesystem identities and durable ledger entries; allow shared CI I/O contention.
  it('lists more than 20 runs without leaking another session or evidence bodies', async () => {
    const ids: string[] = [];
    for (let index = 0; index < 25; index++) ids.push(await recordChange({ path: `file-${index}.txt`, full: true }));
    const other = (await backend.createSession(workspace)).id;
    const otherId = await recordChange({ owner: other, path: 'other.txt', full: true });
    const changes = await backend.listSessionChanges(sessionId);
    expect(changes.map(change => change.changeId)).toEqual(ids);
    expect(changes.every(change => !('evidence' in change) && !('evidenceJson' in change))).toBe(true);
    expect((await backend.listSessionChanges(other)).map(change => change.changeId)).toEqual([otherId]);
    await expect(backend.readChangeDiff(other, ids[0])).rejects.toThrow('变更记录不存在');
  }, 15_000);

  it('uses the net first-to-last diff for repeated edits and keeps turn statistics separate', async () => {
    const runId = store.runs.begin({ sessionId, requestId: randomUUID(), content: 'edit twice', modelProfileSnapshot: '{}' }).run.id;
    const first = await recordChange({ runId, before: 'one\n', after: 'two\n', full: true });
    const second = await recordChange({ runId, before: 'two\n', after: 'three\n', full: true });
    const third = await recordChange({ before: 'three\n', after: 'one\n', full: true });
    const changes = await backend.listSessionChanges(sessionId);
    expect(changes.find(change => change.changeId === first)).not.toHaveProperty('runFileStats');
    expect(changes.find(change => change.changeId === second)?.runFileStats).toEqual({ added: 1, removed: 1 });
    expect(changes.find(change => change.changeId === second)).not.toHaveProperty('sessionFileStats');
    expect(changes.find(change => change.changeId === third)).toMatchObject({
      runFileStats: { added: 1, removed: 1 }, sessionFileStats: { added: 0, removed: 0 },
    });
  });

  it('does not guess a net diff after external edits or expired endpoint evidence', async () => {
    await recordChange({ before: 'one\n', after: 'two\n', full: true });
    const broken = await recordChange({ before: 'external\n', after: 'three\n', full: true });
    expect((await backend.listSessionChanges(sessionId)).find(change => change.changeId === broken)?.sessionFileStats).toBeNull();
    const single = await recordChange({ path: 'single.txt', full: true });
    await recordChange({ path: 'chain.txt', before: 'a\n', after: 'b\n', full: true });
    const chain = await recordChange({ path: 'chain.txt', before: 'b\n', after: 'c\n', full: true });
    store.fileChanges.clearExpired(Date.now() + 8 * 24 * 60 * 60 * 1000);
    const changes = await backend.listSessionChanges(sessionId);
    expect(changes.find(change => change.changeId === broken)?.sessionFileStats).toBeNull();
    expect(changes.find(change => change.changeId === chain)?.sessionFileStats).toBeNull();
    expect(changes.find(change => change.changeId === single)).toMatchObject({ evidenceAvailable: false,
      lineStats: { added: 1, removed: 1 }, sessionFileStats: { added: 1, removed: 1 } });
  });

  it('keeps applied status and no reversal marker when the file changes while approval is open', async () => {
    const changeId = await recordChange();
    const events: Array<{ type: string; [key: string]: unknown }> = [];
    const outcome = await backend.proposeRevert(sessionId, changeId, event => {
      events.push(event);
      if (event.type === 'approval') {
        writeFileSync(join(workspace, 'src.txt'), 'changed during approval\n', 'utf8');
        const proposal = event.proposal as { id: string; proposalVersion: string };
        void backend.respondToApproval(proposal.id, true, proposal.proposalVersion);
      }
    });
    expect(outcome.status).toBe('conflict');
    expect(store.fileChanges.get(changeId)).toMatchObject({ status: 'applied', revertedAt: null });
    expect(events.find(event => event.type === 'approval_result')?.proposal).toMatchObject({ status: 'conflict' });
  });

  it('keeps legacy history readable after switching roots without touching the filesystem', async () => {
    const changeId = await recordChange({ legacy: true });
    const record = store.fileChanges.get(changeId)!;
    store.runs.append(record.runId, { type: 'run_finished', status: 'failed' });
    const next = join(root, 'next-workspace');
    mkdirSync(next);
    writeFileSync(join(next, 'src.txt'), 'after\n');
    store.projects.setSessionWorkspace(sessionId, next, null, null);
    const reads = [vi.spyOn(fs, 'open'), vi.spyOn(fs, 'readFile'), vi.spyOn(fs, 'lstat'),
      vi.spyOn(fs, 'realpath'), vi.spyOn(readOnly, 'readFileChunk')];
    try {
      expect(await backend.listSessionChanges(sessionId)).toMatchObject([{ changeId, targetState: 'legacy_unresolved' }]);
      expect((await backend.readChangeDiff(sessionId, changeId)).available).toBe(true);
      expect(await backend.getRecoverySummary(sessionId)).toMatchObject({ runs: [{ changes: [{ changeId, check: 'unreadable' }] }] });
      expect(await backend.proposeRevert(sessionId, changeId, () => {})).toMatchObject({ status: 'conflict' });
      for (const read of reads) expect(read).not.toHaveBeenCalled();
    } finally { for (const read of reads) read.mockRestore(); }
    expect(readFileSync(join(workspace, 'src.txt'), 'utf8')).toBe('after\n');
    expect(readFileSync(join(next, 'src.txt'), 'utf8')).toBe('after\n');
  });

  it('restores a resolved historical target in its original root after the session switches roots', async () => {
    const changeId = await recordChange();
    const next = join(root, 'next-workspace');
    mkdirSync(next);
    writeFileSync(join(next, 'src.txt'), 'after\n');
    store.projects.setSessionWorkspace(sessionId, next, null, null);
    const outcome = await backend.proposeRevert(sessionId, changeId, event => {
      if (event.type === 'approval') {
        const proposal = event.proposal as { id: string; proposalVersion: string };
        void backend.respondToApproval(proposal.id, true, proposal.proposalVersion);
      }
    });
    expect(outcome.status).toBe('applied');
    expect(readFileSync(join(workspace, 'src.txt'), 'utf8')).toBe('before\n');
    expect(readFileSync(join(next, 'src.txt'), 'utf8')).toBe('after\n');
    expect((await backend.listSessions()).find(session => session.id === sessionId)?.workspace).toBe(next);
  });

  it('keeps the applied restore outcome when publishing its result fails', async () => {
    const changeId = await recordChange();
    const outcome = await backend.proposeRevert(sessionId, changeId, event => {
      if (event.type === 'approval') {
        const proposal = event.proposal as { id: string; proposalVersion: string };
        void backend.respondToApproval(proposal.id, true, proposal.proposalVersion);
      }
      if (event.type === 'approval_result') throw new Error('renderer disconnected');
    });
    expect(outcome.status).toBe('applied');
    expect(readFileSync(join(workspace, 'src.txt'), 'utf8')).toBe('before\n');
    expect(store.fileChanges.get(changeId)?.revertedAt).toEqual(expect.any(String));
    const operation = store.resources.operationsForSession(sessionId)[0];
    expect(operation).toMatchObject({ source: 'user_restore', status: 'applied', sourceChangeId: changeId });
    expect(backend.hasShutdownAuditFailure).toBe(true);
  });

  it('records no write when the restore approval notification cannot be delivered', async () => {
    const changeId = await recordChange();
    const writer = vi.spyOn(ChangeApprovalManager.prototype, 'approve');
    try {
      expect(await backend.proposeRevert(sessionId, changeId, () => { throw new Error('renderer disconnected'); }))
        .toMatchObject({ status: 'conflict' });
      expect(writer).not.toHaveBeenCalled();
      expect(readFileSync(join(workspace, 'src.txt'), 'utf8')).toBe('after\n');
      expect(store.fileChanges.get(changeId)?.revertedAt).toBeNull();
      expect(store.resources.operationsForSession(sessionId)[0]).toMatchObject({ source: 'user_restore', status: 'cancelled' });
    } finally { writer.mockRestore(); }
  });

  it.each(['before insertion', 'after insertion'] as const)('cancels the restore operation when approval binding fails %s', async failure => {
    const changeId = await recordChange();
    const originalBind = store.resources.bindApproval.bind(store.resources);
    const bind = vi.spyOn(store.resources, 'bindApproval').mockImplementationOnce(binding => {
      if (failure === 'after insertion') originalBind(binding);
      throw new Error('injected approval binding failure');
    });
    const writer = vi.spyOn(ChangeApprovalManager.prototype, 'approve');
    const publish = vi.fn();
    try {
      expect(await backend.proposeRevert(sessionId, changeId, publish)).toMatchObject({ status: 'conflict' });
      expect(bind).toHaveBeenCalledOnce();
      expect(publish).not.toHaveBeenCalled();
      expect(writer).not.toHaveBeenCalled();
      expect(readFileSync(join(workspace, 'src.txt'), 'utf8')).toBe('after\n');
      expect(store.fileChanges.get(changeId)?.revertedAt).toBeNull();
      const operation = store.resources.operationsForSession(sessionId)[0];
      expect(operation).toMatchObject({ source: 'user_restore', status: 'cancelled', sourceChangeId: changeId,
        endedAt: expect.any(String) });
      const binding = store.resources.getApprovalBinding(bind.mock.calls[0][0].approvalId);
      if (failure === 'after insertion') expect(binding).toMatchObject({ claimState: 'consumed', outcome: 'cancelled' });
      else expect(binding).toBeUndefined();
    } finally { bind.mockRestore(); writer.mockRestore(); }
  });

  it('finishes a no-write restore operation even when settling its approval fails', async () => {
    const changeId = await recordChange();
    const settle = vi.spyOn(store.resources, 'settleApproval').mockImplementationOnce(() => {
      throw new Error('injected approval settlement failure');
    });
    const writer = vi.spyOn(ChangeApprovalManager.prototype, 'approve');
    try {
      expect(await backend.proposeRevert(sessionId, changeId, () => { throw new Error('renderer disconnected'); }))
        .toMatchObject({ status: 'conflict' });
      expect(settle).toHaveBeenCalledOnce();
      expect(writer).not.toHaveBeenCalled();
      expect(readFileSync(join(workspace, 'src.txt'), 'utf8')).toBe('after\n');
      expect(store.fileChanges.get(changeId)?.revertedAt).toBeNull();
      expect(store.resources.operationsForSession(sessionId)[0]).toMatchObject({ source: 'user_restore', status: 'cancelled',
        endedAt: expect.any(String) });
      expect(backend.hasShutdownAuditFailure).toBe(true);
      expect(backend.hasShutdownWriteFailure).toBe(false);
    } finally { settle.mockRestore(); writer.mockRestore(); }
  });

  it('finishes a known applied restore operation even when settling its approval fails', async () => {
    const changeId = await recordChange();
    const authority = (backend as unknown as { authority(): ResourceAuthority }).authority();
    const recordWritten = vi.spyOn(authority, 'recordWritten');
    const settle = vi.spyOn(store.resources, 'settleApproval').mockImplementationOnce(() => {
      throw new Error('injected approval settlement failure');
    });
    try {
      const outcome = await backend.proposeRevert(sessionId, changeId, event => {
        if (event.type === 'approval') {
          const proposal = event.proposal as { id: string; proposalVersion: string };
          void backend.respondToApproval(proposal.id, true, proposal.proposalVersion);
        }
      });
      expect(outcome.status).toBe('applied');
      expect(settle).toHaveBeenCalledOnce();
      expect(readFileSync(join(workspace, 'src.txt'), 'utf8')).toBe('before\n');
      expect(store.fileChanges.get(changeId)?.revertedAt).toEqual(expect.any(String));
      expect(store.resources.operationsForSession(sessionId)[0]).toMatchObject({ status: 'applied', endedAt: expect.any(String) });
      expect(recordWritten).toHaveBeenCalledOnce();
      expect(backend.hasShutdownAuditFailure).toBe(true);
      expect(backend.hasShutdownWriteFailure).toBe(false);
    } finally { settle.mockRestore(); recordWritten.mockRestore(); }
  });

  it('preserves the other consumer outcome and starts no restore writer after a failed CAS', async () => {
    const changeId = await recordChange();
    const originalClaim = store.resources.claimApproval.bind(store.resources);
    const claim = vi.spyOn(store.resources, 'claimApproval').mockImplementationOnce(binding => {
      expect(originalClaim(binding)).toBe(true);
      store.resources.settleApproval(binding.approvalId, 'cancelled');
      store.resources.finishOperation(binding.operationId, 'cancelled');
      return false;
    });
    const writer = vi.spyOn(ChangeApprovalManager.prototype, 'approve');
    try {
      const outcome = await backend.proposeRevert(sessionId, changeId, event => {
        if (event.type === 'approval') {
          const proposal = event.proposal as { id: string; proposalVersion: string };
          void backend.respondToApproval(proposal.id, true, proposal.proposalVersion);
        }
      });
      expect(outcome.status).toBe('conflict');
      expect(claim).toHaveBeenCalledOnce();
      expect(writer).not.toHaveBeenCalled();
      expect(readFileSync(join(workspace, 'src.txt'), 'utf8')).toBe('after\n');
      expect(store.fileChanges.get(changeId)?.revertedAt).toBeNull();
      expect(store.resources.operationsForSession(sessionId)[0]).toMatchObject({ status: 'cancelled' });
      expect(backend.hasShutdownAuditFailure).toBe(false);
      expect(backend.hasShutdownWriteFailure).toBe(false);
    } finally { claim.mockRestore(); writer.mockRestore(); }
  });

  it('reports an unknown restore outcome when a started writer mutates the file and then throws', async () => {
    const changeId = await recordChange();
    const writer = vi.spyOn(ChangeApprovalManager.prototype, 'approve').mockImplementationOnce(async () => {
      writeFileSync(join(workspace, 'src.txt'), 'partial restored bytes\n');
      throw new Error('injected failure after mutation');
    });
    try {
      const outcome = await backend.proposeRevert(sessionId, changeId, event => {
        if (event.type === 'approval') {
          const proposal = event.proposal as { id: string; proposalVersion: string };
          void backend.respondToApproval(proposal.id, true, proposal.proposalVersion);
        }
      });
      expect(outcome.status).toBe('unknown');
      expect(outcome.guidance).toContain('检查原始目标文件');
      expect(writer).toHaveBeenCalledOnce();
      expect(readFileSync(join(workspace, 'src.txt'), 'utf8')).toBe('partial restored bytes\n');
      expect(store.fileChanges.get(changeId)?.revertedAt).toBeNull();
      expect(store.resources.operationsForSession(sessionId)[0]).toMatchObject({ source: 'user_restore', status: 'unknown' });
    } finally { writer.mockRestore(); }
  });
});
