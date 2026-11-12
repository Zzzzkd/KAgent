import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DesktopBackend } from '../../src/main/app/backend';
import { SqliteStore } from '../../src/main/storage/sqlite';
import { SecretStore } from '../../src/main/security/secret-store';

const hasGit = (() => {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
})();
const git = (args: string[], cwd: string): string => execFileSync('git', args, { cwd, encoding: 'utf8' });
const branchExists = (repo: string, branch: string): boolean => {
  try { execFileSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repo, stdio: 'ignore' }); return true; }
  catch { return false; }
};
// These workflows run real Git and repeat filesystem identity checks on Windows.
// Allow concurrent integration execution without changing any command timeout.
const realGitWorkflowTimeout = 20_000;

describe('managed worktree (P3-12)', () => {
  let root: string;
  let repo: string;
  let appDir: string;
  let backend: DesktopBackend;
  let sessionId: string;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'kagent-mwi-'));
    // The checkout and the application data directory stay in separate trees:
    // a worktree inside the checkout would make the source dirty.
    repo = join(root, 'repo');
    appDir = join(root, 'app');
    mkdirSync(repo);
    mkdirSync(appDir);
    git(['init'], repo);
    git(['config', 'user.email', 'test@example.com'], repo);
    git(['config', 'user.name', 'test'], repo);
    // Deterministic bytes: the checkout and the blob stay identical.
    git(['config', 'core.autocrlf', 'false'], repo);
    writeFileSync(join(repo, 'base.txt'), 'one\n', 'utf8');
    git(['add', '.'], repo);
    git(['commit', '-m', 'base'], repo);
    const secrets = new SecretStore({
      isEncryptionAvailable: () => false,
      encryptString: () => { throw new Error('unavailable'); },
      decryptString: () => { throw new Error('unavailable'); }
    }, join(appDir, 'key'));
    backend = new DesktopBackend(new SqliteStore(join(appDir, 'conversations.db')), secrets, join(appDir, 'settings.json'));
    sessionId = (await backend.createSession(repo)).id;
  });
  afterEach(async () => {
    await backend.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it.skipIf(!hasGit)('creates a managed worktree and moves the task into it without touching the checkout', async () => {
    const view = await backend.createManagedWorkspace(sessionId);
    expect(view.branch).toBe(`kagent/${sessionId}`);
    expect(view.state).toBe('active');
    expect(view.sourceRoot).toBe(repo);
    expect(view.changedFiles).toBe(0);
    // The task now works in the worktree; the checkout is untouched.
    const sessions = await backend.listSessions();
    expect(sessions[0].workspace).toBe(view.root);
    expect(readFileSync(join(repo, 'base.txt'), 'utf8')).toBe('one\n');
    expect(readFileSync(join(view.root, 'base.txt'), 'utf8')).toBe('one\n');
    expect(branchExists(repo, view.branch)).toBe(true);
  }, realGitWorkflowTimeout);

  it.skipIf(!hasGit)('applies the task back to the main directory through the approval card', async () => {
    const view = await backend.createManagedWorkspace(sessionId);
    writeFileSync(join(view.root, 'base.txt'), 'one\ntask\n', 'utf8');

    const preview = await backend.previewApplyBack(sessionId);
    expect(preview.available).toBe(true);
    expect(preview.conflicts).toEqual([]);
    expect(preview.files.map(file => file.relativePath)).toEqual(['base.txt']);
    expect(preview.files[0].diff).toContain('+task');

    const published: string[] = [];
    const publish = (event: { type: string; [key: string]: unknown }): void => {
      if (event.type === 'approval') {
        published.push('approval');
        const proposal = event.proposal as { id: string; proposalVersion: string };
        void backend.respondToApproval(proposal.id, true, proposal.proposalVersion).catch(() => {});
      }
    };
    const outcome = await backend.applyBack(sessionId, publish);
    expect(published).toEqual(['approval']);
    expect(outcome.status).toBe('applied');
    expect(outcome.applied).toEqual(['base.txt']);
    expect(readFileSync(join(repo, 'base.txt'), 'utf8')).toBe('one\ntask\n');
  }, realGitWorkflowTimeout);

  it.skipIf(!hasGit)('stops without applying anything when the main directory changed meanwhile', async () => {
    const view = await backend.createManagedWorkspace(sessionId);
    writeFileSync(join(view.root, 'base.txt'), 'one\ntask\n', 'utf8');
    // The user changed the same file in the checkout after the worktree was made.
    writeFileSync(join(repo, 'base.txt'), 'one\nuser\n', 'utf8');

    const preview = await backend.previewApplyBack(sessionId);
    expect(preview.conflicts).toEqual(['base.txt']);
    expect(preview.files[0].conflict).toBe('source-changed');

    const outcome = await backend.applyBack(sessionId, () => { throw new Error('no approval may be requested'); });
    expect(outcome.status).toBe('conflict');
    expect(outcome.applied).toEqual([]);
    // The user's content is intact and the worktree is kept for inspection.
    expect(readFileSync(join(repo, 'base.txt'), 'utf8')).toBe('one\nuser\n');
    expect(readFileSync(join(view.root, 'base.txt'), 'utf8')).toBe('one\ntask\n');
    expect(existsSync(view.root)).toBe(true);
  }, realGitWorkflowTimeout);

  it.skipIf(!hasGit)('keeps the worktree, branch and files when the task is archived', async () => {
    const view = await backend.createManagedWorkspace(sessionId);
    writeFileSync(join(view.root, 'base.txt'), 'one\ntask\n', 'utf8');

    const archived = await backend.archiveManagedWorkspace(sessionId);
    expect(archived.state).toBe('archived');
    // Archiving changes list state only: nothing on disk or in git is removed.
    expect(existsSync(view.root)).toBe(true);
    expect(readFileSync(join(view.root, 'base.txt'), 'utf8')).toBe('one\ntask\n');
    expect(branchExists(repo, view.branch)).toBe(true);
  }, realGitWorkflowTimeout);

  it.skipIf(!hasGit)('refuses to clean up work that was never applied back', async () => {
    const view = await backend.createManagedWorkspace(sessionId);
    writeFileSync(join(view.root, 'base.txt'), 'one\ntask\n', 'utf8');

    const refused = await backend.cleanupManagedWorkspace(sessionId);
    expect(refused.status).toBe('refused');
    expect(refused.guidance).toContain('成果');
    expect(existsSync(view.root)).toBe(true);
    expect(branchExists(repo, view.branch)).toBe(true);
  }, realGitWorkflowTimeout);

  it.skipIf(!hasGit)('cleans up the worktree and branch once everything is applied back', async () => {
    const view = await backend.createManagedWorkspace(sessionId);
    writeFileSync(join(view.root, 'base.txt'), 'one\ntask\n', 'utf8');
    const publish = (event: { type: string; [key: string]: unknown }): void => {
      if (event.type === 'approval') {
        const proposal = event.proposal as { id: string; proposalVersion: string };
        void backend.respondToApproval(proposal.id, true, proposal.proposalVersion).catch(() => {});
      }
    };
    await backend.applyBack(sessionId, publish);

    const cleaned = await backend.cleanupManagedWorkspace(sessionId);
    expect(cleaned.status).toBe('cleaned');
    expect(existsSync(view.root)).toBe(false);
    expect(branchExists(repo, view.branch)).toBe(false);
    // The applied result stays in the checkout.
    expect(readFileSync(join(repo, 'base.txt'), 'utf8')).toBe('one\ntask\n');
    // The task returns to the checkout it started from.
    const sessions = await backend.listSessions();
    expect(sessions[0].workspace).toBe(repo);
  }, realGitWorkflowTimeout);
});
