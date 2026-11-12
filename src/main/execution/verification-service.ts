import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SqliteStore } from '../storage/sqlite';
import type { PermissionService } from '../permissions/permission-service';
import { ArtifactStore, type LogWriter } from './artifact-store';
import { createVerificationProfile, verificationArgv, verificationFingerprint,
  type ProfileInput, type VerificationProfile } from './profiles';
import { createSourceSnapshot, isSafeSnapshotRelative, sourceStillMatches, type SnapshotEntry, type SourceSnapshot } from './snapshot';
import { runWindowsVerification, type WindowsRunnerOptions, type WindowsRunResult } from './windows-adapter';
import type { VerificationRecord, VerificationScope } from '../storage/verification-store';

export interface VerificationApprovalRequest {
  approvalId: string; proposalVersion: string; projectId: string;
  profileId: string; profileDigest: string; commandSummary: string;
  runtimeVersion: string; timeoutMs: number; network: 'disabled';
  outputPolicy: 'private-log-10mib-7d';
}
export interface VerificationApprovalResponse {
  approvalId: string; proposalVersion: string;
  decision: 'approved' | 'rejected'; scope?: VerificationScope;
}
export interface RegisteredVerification {
  profile: VerificationProfile; workspaceRoot: string; entries: SnapshotEntry[];
  /** Trusted, pinned offline import. The returned digest must match the profile. */
  prepareDependencies?: (snapshotRoot: string) => Promise<string>;
}
export interface VerificationServiceOptions {
  permissions: PermissionService;
  store: SqliteStore; artifacts: ArtifactStore; stagingParent: string;
  helperPath: string; expectedHelperDigest: string; sandboxPolicyVersion: string;
  runner?: (options: WindowsRunnerOptions) => Promise<WindowsRunResult>;
}
export type VerificationServiceOutcome =
  | { status: 'not_run'; approvalId: string }
  | { status: Exclude<VerificationRecord['status'], 'not_run' | 'running'>; record: VerificationRecord };

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
let executionBusy = false;

/** Application-owned profiles only: the model supplies a profile id, never a command. */
export class VerificationService {
  private readonly profiles = new Map<string, RegisteredVerification>();
  private cleanupUncertain = false;
  private readonly runner: (options: WindowsRunnerOptions) => Promise<WindowsRunResult>;

  constructor(private readonly options: VerificationServiceOptions) {
    this.runner = options.runner ?? runWindowsVerification;
  }

  async register(input: ProfileInput, workspaceRoot: string, entries: SnapshotEntry[],
    prepareDependencies?: RegisteredVerification['prepareDependencies']): Promise<VerificationProfile> {
    const workspace = await this.options.permissions.bindWorkspace(workspaceRoot);
    const root = workspace.root;
    if (input.kind === 'vitest' && !prepareDependencies || input.kind === 'node_test' && prepareDependencies)
      throw new TypeError('Invalid dependency preparation');
    const selected = entries.map(entry => ({ ...entry }));
    for (const entry of selected) {
      if (!isSafeSnapshotRelative(entry.relativePath)) throw new TypeError('Invalid verification source');
      await workspace.resolve(entry.relativePath);
    }
    const profile = await createVerificationProfile(input);
    const names = new Set(selected.map(entry => entry.relativePath.toLowerCase()));
    if (!profile.testPaths.every(name => names.has(name.toLowerCase())) ||
        (profile.runnerConfigPath && !names.has(profile.runnerConfigPath.toLowerCase())))
      throw new TypeError('Verification inputs missing from selected snapshot');
    await this.options.permissions.assertWorkspace(root);
    this.profiles.set(profile.id, { profile, workspaceRoot: root, entries: selected, prepareDependencies });
    return profile;
  }

  listProfiles(workspaceRoot: string): Array<{ id: string; kind: string; command: string; digest: string }> {
    const root = path.resolve(workspaceRoot).toLowerCase();
    return [...this.profiles.values()].filter(item => item.workspaceRoot.toLowerCase() === root)
      .map(({ profile }) => ({ id: profile.id, kind: profile.kind,
        command: this.commandSummary(profile), digest: profile.digest }));
  }

  private commandSummary(profile: VerificationProfile): string {
    const command = verificationArgv(profile);
    return [path.basename(command.executable), ...command.args].join(' ');
  }

  async execute(input: { runId: string; profileId: string; signal?: AbortSignal;
    assertCurrent: () => Promise<void> | void;
    requestApproval: (request: VerificationApprovalRequest) => Promise<VerificationApprovalResponse>;
    /** Trusted policy hook: non-null auto-approves without a user-facing card. */
    autoApprove?: () => { policy: 'full_access' } | null }): Promise<VerificationServiceOutcome> {
    if (executionBusy || this.cleanupUncertain) throw new Error('Verification execution unavailable');
    const selected = this.profiles.get(input.profileId);
    const run = this.options.store.runs.get(input.runId);
    const session = run && this.options.store.getSession(run.sessionId);
    if (typeof input.assertCurrent !== 'function' || !selected || !run || !session?.workspacePath ||
        selected.workspaceRoot.toLowerCase() !== path.resolve(session.workspacePath).toLowerCase() ||
        ['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status))
      throw new TypeError('Invalid verification request');
    const assertCurrent = async () => {
      if (input.signal?.aborted) throw new Error('Verification cancelled');
      await input.assertCurrent();
      await this.options.permissions.assertWorkspace(selected.workspaceRoot);
      await input.assertCurrent();
      const currentRun = this.options.store.runs.get(input.runId);
      const currentSession = currentRun && this.options.store.getSession(currentRun.sessionId);
      if (input.signal?.aborted || !currentRun || currentRun.sessionId !== run.sessionId ||
          !currentSession?.workspacePath || path.resolve(currentSession.workspacePath).toLowerCase() !== selected.workspaceRoot.toLowerCase() ||
          ['completed', 'failed', 'cancelled', 'cancelling', 'interrupted'].includes(currentRun.status)) {
        throw new Error('Verification authorization expired');
      }
    };
    executionBusy = true;
    let snapshot: SourceSnapshot | undefined;
    let writer: LogWriter | undefined;
    let record: VerificationRecord | undefined;
    try {
      await assertCurrent();
      const { profile } = selected;
      const current = await createVerificationProfile({ projectId: profile.projectId, kind: profile.kind,
        runtimePath: profile.runtimePath, runtimeVersion: profile.runtimeVersion,
        expectedRuntimeDigest: profile.runtimeDigest, testPaths: profile.testPaths,
        runnerEntry: profile.runnerEntry ?? undefined, runnerConfigPath: profile.runnerConfigPath ?? undefined,
        compatibilityPolicy: profile.compatibilityPolicy ?? undefined,
        dependencyDigest: profile.dependencyDigest ?? undefined, lockDigest: profile.lockDigest ?? undefined,
        timeoutMs: profile.timeoutMs });
      if (current.digest !== profile.digest) throw new Error('Verification runtime changed');
      // Freeze source bytes before asking for approval. A reused approval may cover
      // another code revision, but never a changed executable test configuration.
      await assertCurrent();
      snapshot = await createSourceSnapshot({ permissions: this.options.permissions, workspaceRoot: selected.workspaceRoot,
        stagingParent: this.options.stagingParent, entries: selected.entries, signal: input.signal, assertCurrent });
      await assertCurrent();
      const configHash = sha(JSON.stringify(snapshot.files
        .filter(file => profile.kind === 'vitest' &&
          ['vitest.config.mjs', 'package.json', 'pnpm-lock.yaml'].includes(file.relativePath))
        .map(file => [file.relativePath, file.hash])));
      const proposalVersion = sha(JSON.stringify({ projectId: profile.projectId, profileDigest: profile.digest,
        network: profile.network, sandboxPolicyVersion: this.options.sandboxPolicyVersion,
        outputPolicy: 'private-log-10mib-7d', configHash }));
      let approval = this.options.store.verifications.reusableApproval(input.runId, profile.projectId, profile.digest, proposalVersion);
      if (!approval) {
        approval = this.options.store.verifications.createApproval({ runId: input.runId,
          projectId: profile.projectId, profileDigest: profile.digest, proposalVersion });
        const auto = input.autoApprove?.() ?? null;
        if (auto) {
          // Never reuse a run-scoped approval in this branch: "full" writes a
          // one-shot decision so switching back to ask cannot inherit consent.
          approval = this.options.store.verifications.decide(approval.id, proposalVersion,
            'approved', 'once', 'policy', auto.policy);
          this.options.store.runs.append(input.runId, { type: 'approval_auto', approvalId: approval.id,
            proposalVersion, permission: 'verification', mode: 'full', policy: auto.policy });
          this.options.store.runs.append(input.runId, { type: 'approval_resolved', approvalId: approval.id,
            decision: 'approved' });
        } else {
          this.options.store.runs.append(input.runId, { type: 'approval_pending', approvalId: approval.id,
            proposalVersion, permission: 'verification' });
          let response: VerificationApprovalResponse;
          try {
            response = await input.requestApproval({ approvalId: approval.id, proposalVersion,
              projectId: profile.projectId, profileId: profile.id, profileDigest: profile.digest,
              commandSummary: this.commandSummary(profile), runtimeVersion: profile.runtimeVersion,
              timeoutMs: profile.timeoutMs, network: 'disabled', outputPolicy: 'private-log-10mib-7d' });
            await assertCurrent();
          } catch (error) {
            this.options.store.verifications.decide(approval.id, proposalVersion, 'cancelled');
            this.options.store.runs.append(input.runId, { type: 'approval_resolved', approvalId: approval.id, decision: 'cancelled' });
            throw error;
          }
          if (response.approvalId !== approval.id || response.proposalVersion !== proposalVersion ||
              !['approved', 'rejected'].includes(response.decision) ||
              response.decision === 'approved' && !['once', 'run'].includes(response.scope!)) {
            this.options.store.verifications.decide(approval.id, proposalVersion, 'cancelled');
            this.options.store.runs.append(input.runId, { type: 'approval_resolved', approvalId: approval.id, decision: 'cancelled' });
            throw new TypeError('Invalid verification approval response');
          }
          const decision = input.signal?.aborted ? 'cancelled' : response.decision;
          approval = this.options.store.verifications.decide(approval.id, proposalVersion,
            decision, decision === 'approved' ? response.scope : undefined);
          this.options.store.runs.append(input.runId, { type: 'approval_resolved', approvalId: approval.id,
            decision });
          if (decision !== 'approved') return { status: 'not_run', approvalId: approval.id };
        }
      }
      if (input.signal?.aborted) return { status: 'not_run', approvalId: approval.id };
      await assertCurrent();
      const fingerprint = verificationFingerprint(snapshot.manifestHash, profile, this.options.sandboxPolicyVersion);
      const profileSnapshot = JSON.stringify({ id: profile.id, projectId: profile.projectId,
        kind: profile.kind, digest: profile.digest, commandSummary: this.commandSummary(profile), runtimeVersion: profile.runtimeVersion,
        runtimeDigest: profile.runtimeDigest, dependencyDigest: profile.dependencyDigest,
        lockDigest: profile.lockDigest, timeoutMs: profile.timeoutMs, network: profile.network,
        sandboxPolicyVersion: this.options.sandboxPolicyVersion });
      record = this.options.store.verifications.begin({ runId: input.runId, approvalId: approval.id,
        fingerprint, sourceManifestHash: snapshot.manifestHash, sourceFiles: snapshot.files, profileSnapshot });
      writer = this.options.artifacts.beginLog(input.runId, record.id);
      if (this.options.store.runs.get(input.runId)?.status !== 'cancelling')
        this.options.store.runs.append(input.runId, { type: 'run_status', status: 'verifying' });
      await assertCurrent();
      const result = await this.runner({ helperPath: this.options.helperPath,
        expectedHelperDigest: this.options.expectedHelperDigest, profile, assertCurrent,
        signal: input.signal, onLog: bytes => writer!.append(bytes),
        prepareSnapshot: folder => this.copySnapshot(snapshot!, folder, selected, assertCurrent) });
      const currentSource = await assertCurrent().then(() => sourceStillMatches(selected.workspaceRoot, snapshot!, this.options.permissions)).catch(() => false);
      const currentRuntime = await this.runtimeStillMatches(profile);
      const status: Exclude<VerificationRecord['status'], 'not_run' | 'running'> = !currentSource || !currentRuntime ? 'stale'
        : result.status === 'cancelled' ? 'cancelled'
        : result.status === 'timed_out' ? 'failed'
        : result.status === 'launch_failed' ? 'environment_unavailable'
        : result.status === 'exited' ? (result.exitCode === 0 ? 'passed' : 'failed') : 'unknown';
      const imported = writer.commit(); writer = undefined;
      record = this.options.store.verifications.finish(record.id, { status,
        exitCode: result.status === 'exited' ? result.exitCode : undefined,
        durationMs: result.elapsedMs, logId: imported.artifact.id,
        truncated: result.truncated || imported.truncated,
        errorCode: result.status === 'timed_out' ? 'timed_out' : result.helperError ? 'helper_error' : undefined });
      this.options.store.runs.append(input.runId, { type: 'verification_finished', verificationId: record.id,
        status, fingerprint });
      if (this.options.store.runs.get(input.runId)?.status === 'verifying')
        this.options.store.runs.append(input.runId, { type: 'run_status', status: 'running' });
      return { status, record };
    } catch (error) {
      writer?.discard();
      if (record && record.status === 'running') {
        if ((error as { code?: string }).code === 'cleanup_failed') this.cleanupUncertain = true;
        const status = input.signal?.aborted ? 'cancelled'
          : (error as { code?: string }).code === 'cleanup_failed' ? 'unknown' : 'environment_unavailable';
        record = this.options.store.verifications.finish(record.id, { status,
          errorCode: (error as { code?: string }).code === 'cleanup_failed' ? 'cleanup_failed' : 'environment_unavailable' });
        this.options.store.runs.append(input.runId, { type: 'verification_finished', verificationId: record.id,
          status, fingerprint: record.fingerprint });
        return { status, record };
      }
      throw error;
    } finally {
      try { if (snapshot) await rm(snapshot.root, { recursive: true, force: true }); }
      finally { executionBusy = false; }
    }
  }

  private async copySnapshot(snapshot: SourceSnapshot, folder: string, selected: RegisteredVerification,
    assertCurrent: () => Promise<void>): Promise<void> {
    await assertCurrent();
    const destination = path.join(folder, 'snapshot');
    if (selected.prepareDependencies) {
      // The pinned importer creates the destination and its internal links.
      // Project files are copied only after the dependency graph is verified.
      const digest = await selected.prepareDependencies(destination);
      await assertCurrent();
      if (digest !== selected.profile.dependencyDigest) throw new Error('Dependency digest changed');
    } else await mkdir(destination, { recursive: true });
    for (const file of snapshot.files) {
      await assertCurrent();
      const target = path.join(destination, ...file.relativePath.split('/'));
      await mkdir(path.dirname(target), { recursive: true });
      const bytes = await readFile(path.join(snapshot.sourceRoot, ...file.relativePath.split('/')));
      if (createHash('sha256').update(bytes).digest('hex') !== file.hash) throw new Error('Snapshot changed');
      await assertCurrent();
      await writeFile(target, bytes, { flag: 'wx' });
    }
    await assertCurrent();
  }

  private async runtimeStillMatches(profile: VerificationProfile): Promise<boolean> {
    try {
      const current = await createVerificationProfile({ projectId: profile.projectId, kind: profile.kind,
        runtimePath: profile.runtimePath, runtimeVersion: profile.runtimeVersion,
        expectedRuntimeDigest: profile.runtimeDigest, testPaths: profile.testPaths,
        runnerEntry: profile.runnerEntry ?? undefined, runnerConfigPath: profile.runnerConfigPath ?? undefined,
        compatibilityPolicy: profile.compatibilityPolicy ?? undefined,
        dependencyDigest: profile.dependencyDigest ?? undefined, lockDigest: profile.lockDigest ?? undefined,
        timeoutMs: profile.timeoutMs });
      return current.digest === profile.digest;
    } catch { return false; }
  }

  /** Recompute current-code validity when a past result is viewed, without rewriting history. */
  async currentStatus(runId: string, verificationId: string): Promise<VerificationRecord['status']> {
    const record = this.options.store.verifications.get(verificationId);
    const run = this.options.store.runs.get(runId);
    const session = run && this.options.store.getSession(run.sessionId);
    if (!record || record.runId !== runId || !session?.workspacePath) throw new TypeError('Invalid verification identity');
    if (record.status === 'running' || record.status === 'not_run') return record.status;
    const files = this.options.store.verifications.sourceFiles(verificationId);
    if (!files.length) return 'unknown';
    let saved: { digest: string; projectId: string; sandboxPolicyVersion: string };
    try { saved = JSON.parse(record.profileSnapshot) as typeof saved; }
    catch { return 'unknown'; }
    if (saved.sandboxPolicyVersion !== this.options.sandboxPolicyVersion) return 'stale';
    const matching = [...this.profiles.values()].filter(item =>
      item.workspaceRoot.toLowerCase() === path.resolve(session.workspacePath).toLowerCase() &&
      item.profile.projectId === saved.projectId);
    if (!matching.length) return 'unknown';
    const profile = matching.find(item => item.profile.digest === saved.digest)?.profile;
    if (!profile || !await this.runtimeStillMatches(profile)) return 'stale';
    const snapshot: SourceSnapshot = { root: '', sourceRoot: '', scratchRoot: '',
      files, manifestHash: record.sourceManifestHash };
    return await sourceStillMatches(session.workspacePath, snapshot, this.options.permissions) ? record.status : 'stale';
  }

  readLogExcerpt(runId: string, verificationId: string): string {
    const record = this.options.store.verifications.get(verificationId);
    if (!record || record.runId !== runId || !record.logId) throw new TypeError('Invalid verification log');
    return this.options.artifacts.readChunk(record.logId, runId, 0, 16 * 1024).bytes.toString('utf8');
  }
}
