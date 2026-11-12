import { createHash, randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import type { ApprovalMode } from '../../shared/api';
import type { SqliteStore } from '../storage/sqlite';
import type { ResourceFileIdentity, ResourceIdentity, ResourceScopeRecord, ResourceTargetRecord } from '../storage/resource-store';
import { PermissionService } from './permission-service';
import { assertDirectoryIdentity, canonicalPathKey, captureDirectoryIdentity, captureResourceIdentity, type PathIdentity } from './resource-resolver';
import { PERMISSION_POLICY_VERSION } from './permission-policy';
import type { Workspace } from '../workspace/workspace';

export type ScopePurpose = 'read' | 'write';
interface FrozenRunScopes {
  readonly sessionId: string;
  readonly primaryExecutionScopeId: string | null;
  readonly contextRevision: number;
  readonly catalogVersion: string;
  readonly scopes: ReadonlyMap<string, ResourceScopeRecord>;
}
const freezeScope = (scope: ResourceScopeRecord): ResourceScopeRecord => Object.freeze({
  ...scope, rootIdentity: Object.freeze({ ...scope.rootIdentity }),
});

export const identityFields = (value: PathIdentity): ResourceIdentity => ({
  canonicalPath: value.canonicalPath, rootKey: value.rootKey, ino: value.ino, dev: value.dev,
});
export function sameResourceIdentity(a: ResourceIdentity, b: ResourceIdentity): boolean {
  return canonicalPathKey(a.canonicalPath) === canonicalPathKey(b.canonicalPath) && a.rootKey === b.rootKey &&
    a.ino !== '0' && a.ino === b.ino && (!a.dev || !b.dev || a.dev === '0' || b.dev === '0' || a.dev === b.dev);
}
export async function fileIdentity(file: string): Promise<ResourceFileIdentity> {
  const identity = await captureResourceIdentity(file);
  const stat = await lstat(file, { bigint: true });
  if (identity.kind !== 'file' || !stat.isFile() || stat.nlink !== 1n || stat.ino.toString() !== identity.ino ||
      stat.dev !== 0n && identity.dev !== '0' && stat.dev.toString() !== identity.dev) throw new Error('File identity changed');
  return { ...identityFields(identity), size: stat.size.toString(), mtimeNs: stat.mtimeNs.toString() };
}
export const resourceDigest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Live authority is owned by this application instance, separate from target history. */
export class ResourceAuthority {
  readonly instanceId = randomUUID();
  private readonly revisions = new Map<string, number>();
  private readonly binding = new Map<string, Promise<ResourceScopeRecord>>();
  private readonly runScopes = new Map<string, FrozenRunScopes>();

  constructor(private readonly store: SqliteStore, readonly permissions: PermissionService) {
    store.resources.expireApplicationScopes(this.instanceId);
  }
  contextRevision(sessionId: string): number { return this.revisions.get(sessionId) ?? 1; }
  invalidate(sessionId: string): void { this.revisions.set(sessionId, this.contextRevision(sessionId) + 1); }
  mode(sessionId: string): ApprovalMode { return this.store.getSession(sessionId)?.approvalMode ?? 'ask'; }
  storeRunSnapshot(runId: string, sessionId: string, scope: ResourceScopeRecord | undefined, catalogVersion: string,
    directories: readonly ResourceScopeRecord[] = [], skillVersions: Record<string, string> = {}): void {
    if (this.runScopes.has(runId)) throw new Error('Run resource snapshot already exists');
    this.activeSession(sessionId);
    if (scope && (scope.sessionId !== sessionId || scope.kind !== 'workspace')) throw new Error('Invalid primary execution scope');
    const scopes = new Map<string, ResourceScopeRecord>();
    if (scope) { this.currentScope(scope); scopes.set(scope.scopeId, freezeScope(scope)); }
    for (const directory of directories) {
      if (directory.sessionId !== sessionId || directory.kind !== 'directory' || scopes.has(directory.scopeId))
        throw new Error('Invalid directory snapshot');
      this.currentScope(directory, undefined, 'read');
      scopes.set(directory.scopeId, freezeScope(directory));
    }
    this.store.resources.saveRunSnapshot({ runId, sessionId, primaryExecutionScopeId: scope?.scopeId ?? null,
      scopeRevisionSnapshot: Object.fromEntries([...scopes].map(([id, item]) => [id, item.revision])), toolCatalogVersion: catalogVersion,
      policyVersion: PERMISSION_POLICY_VERSION, skillVersions: { ...skillVersions } });
    this.runScopes.set(runId, Object.freeze({ sessionId, primaryExecutionScopeId: scope?.scopeId ?? null,
      contextRevision: this.contextRevision(sessionId), catalogVersion, scopes }));
  }

  private activeSession(sessionId: string): string {
    const session = this.store.getSession(sessionId);
    const meta = this.store.projects.getSessionMeta(sessionId);
    if (!session || meta?.archivedAt) throw new Error('Resource authority expired');
    return JSON.stringify([session.workspacePath, meta?.projectId ?? null, meta?.workspaceId ?? null, this.contextRevision(sessionId)]);
  }

  /** Synchronous metadata capture freezes the scopes available to the next run. */
  captureDirectories(sessionId: string): readonly ResourceScopeRecord[] {
    this.activeSession(sessionId);
    return Object.freeze(this.store.resources.scopesForSession(sessionId).filter(scope => scope.kind === 'directory' &&
      scope.origin === 'user_directory' && scope.state === 'active' && scope.applicationInstanceId === this.instanceId)
      .map(freezeScope));
  }

  /** Only a trusted native selection enters here; each explicit grant receives a new ID. */
  async grantDirectory(sessionId: string, absolute: string, access: 'read' | 'read_write'): Promise<ResourceScopeRecord> {
    if (access !== 'read' && access !== 'read_write') throw new Error('Invalid directory access');
    const owner = this.activeSession(sessionId);
    const identity = await this.permissions.assertDirectory(absolute);
    if (owner !== this.activeSession(sessionId)) throw new Error('Directory selection context changed');
    await assertDirectoryIdentity(identity);
    if (owner !== this.activeSession(sessionId)) throw new Error('Directory selection context changed');
    return freezeScope(this.store.resources.createScope({ sessionId, kind: 'directory', origin: 'user_directory', access,
      applicationInstanceId: this.instanceId, canonicalRoot: identity.canonicalPath, rootIdentity: identityFields(identity) }));
  }

  async forRun(runId: string, sessionId: string, scopeId: string | undefined, purpose: ScopePurpose): Promise<{ scope: ResourceScopeRecord; workspace: Workspace }> {
    if (purpose !== 'read' && purpose !== 'write') throw new Error('Invalid scope purpose');
    const snapshot = this.runScopes.get(runId);
    const id = scopeId === undefined ? snapshot?.primaryExecutionScopeId : scopeId;
    const scope = id ? snapshot?.scopes.get(id) : undefined;
    if (!snapshot || snapshot.sessionId !== sessionId || !scope) throw new Error('Run scope is unavailable');
    const assertCurrent = async () => { this.currentRunScope(scope, runId, snapshot.contextRevision, purpose); };
    await this.assertRunScope(scope, runId, snapshot.contextRevision, purpose);
    const workspace = await this.permissions.scopedWorkspace(scope.canonicalRoot, { assertCurrent }, scope.kind === 'workspace' ? 'workspace' : 'directory');
    await this.assertRunScope(scope, runId, snapshot.contextRevision, purpose);
    return { scope, workspace };
  }

  private currentRunScope(scope: ResourceScopeRecord, runId: string, contextRevision: number | undefined, purpose: ScopePurpose): void {
    if (purpose !== 'read' && purpose !== 'write') throw new Error('Invalid scope purpose');
      const frozen = this.runScopes.get(runId), persisted = this.store.resources.getRunSnapshot(runId);
      const selected = frozen?.scopes.get(scope.scopeId);
      const run = this.store.runs.get(runId);
      if (!frozen || !selected || resourceDigest(selected) !== resourceDigest(scope) || scope.kind === 'one_file' ||
          !persisted || persisted.sessionId !== scope.sessionId || frozen.sessionId !== scope.sessionId ||
          persisted.primaryExecutionScopeId !== frozen.primaryExecutionScopeId || persisted.policyVersion !== PERMISSION_POLICY_VERSION ||
          persisted.toolCatalogVersion !== frozen.catalogVersion || persisted.scopeRevisionSnapshot[scope.scopeId] !== scope.revision ||
          !run || run.sessionId !== scope.sessionId || ['completed', 'failed', 'cancelled', 'interrupted', 'cancelling'].includes(run.status))
        throw new Error('Run resource snapshot is no longer active');
      if (contextRevision !== undefined && contextRevision !== frozen.contextRevision) throw new Error('Resource authority expired');
      if (scope.kind === 'workspace' && (frozen.primaryExecutionScopeId !== scope.scopeId ||
          canonicalPathKey(this.store.getSession(scope.sessionId)?.workspacePath ?? '') !== canonicalPathKey(scope.canonicalRoot)))
        throw new Error('Run resource snapshot is no longer active');
      this.currentScope(scope, frozen.contextRevision, scope.kind === 'workspace' ? 'write' : purpose);
  }
  async assertRunScope(scope: ResourceScopeRecord, runId: string, contextRevision: number | undefined, purpose: ScopePurpose): Promise<void> {
    this.currentRunScope(scope, runId, contextRevision, purpose);
    if (scope.kind === 'workspace') await this.assertRun(scope, runId, contextRevision);
    else await this.assertScopePurpose(scope, purpose, contextRevision);
    this.currentRunScope(scope, runId, contextRevision, purpose);
  }

  async primary(sessionId: string, root: string, managed = false): Promise<ResourceScopeRecord> {
    const key = JSON.stringify([sessionId, canonicalPathKey(root)]);
    let pending = this.binding.get(key);
    if (!pending) {
      pending = this.bindPrimary(sessionId, root, managed);
      this.binding.set(key, pending);
      void pending.catch(() => { if (this.binding.get(key) === pending) this.binding.delete(key); });
    }
    const scope = await pending;
    await this.assertScope(scope);
    return scope;
  }
  private async bindPrimary(sessionId: string, root: string, managed: boolean): Promise<ResourceScopeRecord> {
    const workspace = await this.permissions.bindWorkspace(root);
    const identity = identityFields(await captureDirectoryIdentity(workspace.root));
    const previous = this.store.resources.scopesForSession(sessionId).filter(scope => scope.kind === 'workspace' &&
      canonicalPathKey(scope.canonicalRoot) === canonicalPathKey(workspace.root)).at(-1);
    if (previous) {
      if (previous.state !== 'active' || previous.access !== 'read_write') throw new Error('Previously authorized scope was revoked');
      if (!sameResourceIdentity(previous.rootIdentity, identity)) throw new Error('Previously authorized root changed');
      return previous;
    }
    return this.store.resources.createScope({ sessionId, kind: 'workspace', origin: managed ? 'managed_worktree' : 'primary_binding',
      access: 'read_write', applicationInstanceId: this.instanceId, canonicalRoot: workspace.root, rootIdentity: identity });
  }
  private currentScope(scope: ResourceScopeRecord, revision?: number, purpose: ScopePurpose = 'write'): ResourceScopeRecord {
    const session = this.store.getSession(scope.sessionId);
    const current = this.store.resources.getScope(scope.scopeId);
    const meta = this.store.projects.getSessionMeta(scope.sessionId);
    if (!session || meta?.archivedAt || !current || current.sessionId !== scope.sessionId || current.state !== 'active' ||
        scope.kind === 'one_file' || scope.state !== 'active' || current.kind !== scope.kind || current.origin !== scope.origin ||
        current.applicationInstanceId !== scope.applicationInstanceId ||
        canonicalPathKey(current.canonicalRoot) !== canonicalPathKey(scope.canonicalRoot) || !sameResourceIdentity(current.rootIdentity, scope.rootIdentity) ||
        (purpose === 'write' ? current.revision !== scope.revision || current.access !== 'read_write' || scope.access !== 'read_write'
          : current.revision < scope.revision || !['read', 'read_write'].includes(current.access)) ||
        current.kind !== 'workspace' && current.applicationInstanceId !== this.instanceId ||
        revision !== undefined && revision !== this.contextRevision(scope.sessionId)) throw new Error('Resource authority expired');
    return current;
  }
  async assertScope(scope: ResourceScopeRecord, revision?: number): Promise<void> {
    await this.assertScopePurpose(scope, 'write', revision);
  }
  private async assertScopePurpose(scope: ResourceScopeRecord, purpose: ScopePurpose, revision?: number): Promise<void> {
    this.currentScope(scope, revision, purpose);
    if (scope.kind === 'directory') await this.permissions.assertDirectory(scope.canonicalRoot);
    else await this.permissions.assertWorkspace(scope.canonicalRoot);
    const identity = identityFields(await captureDirectoryIdentity(scope.canonicalRoot));
    // Revocation may happen while filesystem checks are awaiting completion.
    const current = this.currentScope(scope, revision, purpose);
    if (!sameResourceIdentity(current.rootIdentity, identity)) throw new Error('Resource root changed');
  }
  /** Only a persisted, identity-matched managed scope may be revived after restart. */
  async registerManaged(sessionId: string, root: string): Promise<void> {
    const scope = this.store.resources.scopesForSession(sessionId).find(item => item.kind === 'workspace' &&
      item.origin === 'managed_worktree' && item.state === 'active' && canonicalPathKey(item.canonicalRoot) === canonicalPathKey(root));
    if (!scope) throw new Error('Managed workspace has no verified historical identity');
    const identity = identityFields(await captureDirectoryIdentity(root));
    this.currentScope(scope);
    if (!sameResourceIdentity(scope.rootIdentity, identity)) throw new Error('Managed workspace root changed');
    await this.permissions.registerManagedWorkspace(root);
    try { await this.assertScope(scope); }
    catch (error) { this.permissions.unregisterManagedWorkspace(root); throw error; }
  }
  async assertRun(scope: ResourceScopeRecord, runId: string, contextRevision?: number): Promise<void> {
    if (scope.kind !== 'workspace') throw new Error('Primary execution scope is required');
    await this.assertScope(scope, contextRevision);
    const run = this.store.runs.get(runId);
    const session = this.store.getSession(scope.sessionId);
    if (!run || run.sessionId !== scope.sessionId || ['completed', 'failed', 'cancelled', 'interrupted', 'cancelling'].includes(run.status) ||
        !session?.workspacePath || canonicalPathKey(session.workspacePath) !== canonicalPathKey(scope.canonicalRoot))
      throw new Error('Run resource snapshot is no longer active');
    const snapshot = this.store.resources.getRunSnapshot(runId);
    if (!snapshot || snapshot.primaryExecutionScopeId !== scope.scopeId || snapshot.scopeRevisionSnapshot[scope.scopeId] !== scope.revision ||
        snapshot.policyVersion !== PERMISSION_POLICY_VERSION)
      throw new Error('Run resource snapshot changed');
    this.currentScope(scope, contextRevision);
  }
  async target(scope: ResourceScopeRecord, relativePath: string, operation: 'create' | 'modify'): Promise<ResourceTargetRecord> {
    await this.assertScope(scope);
    await this.permissions.assertFileAccess(scope.canonicalRoot, relativePath, operation);
    const target = path.join(scope.canonicalRoot, ...relativePath.split('/'));
    const parent = identityFields(await captureDirectoryIdentity(path.dirname(target)));
    const file = operation === 'create' ? null : await fileIdentity(target);
    await this.assertScope(scope);
    const previous = this.store.resources.targetsForSession(scope.sessionId).find(item =>
      item.state === 'resolved' && item.scopeId === scope.scopeId && item.relativePath === relativePath &&
      item.rootIdentity && sameResourceIdentity(item.rootIdentity, scope.rootIdentity) &&
      item.parentIdentity && sameResourceIdentity(item.parentIdentity, parent) &&
      file !== null && (item.afterIdentity ?? item.fileIdentity) !== null && sameResourceIdentity((item.afterIdentity ?? item.fileIdentity)!, file));
    if (previous) return previous;
    return this.store.resources.createTarget({ sessionId: scope.sessionId, scopeId: scope.scopeId, grantRevision: scope.revision,
      absoluteRoot: scope.canonicalRoot, relativePath, rootIdentity: scope.rootIdentity, parentIdentity: parent,
      fileIdentity: file, origin: scope.origin });
  }
  async assertTarget(target: ResourceTargetRecord, expectFile = true, purpose: ScopePurpose = 'write'): Promise<ResourceScopeRecord> {
    if (purpose !== 'read' && purpose !== 'write') throw new Error('Invalid scope purpose');
    if (target.state !== 'resolved' || !target.scopeId || !target.absoluteRoot || !target.rootIdentity || !target.parentIdentity)
      throw new Error('Historical target is unresolved');
    const scope = this.store.resources.getScope(target.scopeId);
    if (!scope || scope.sessionId !== target.sessionId || canonicalPathKey(scope.canonicalRoot) !== canonicalPathKey(target.absoluteRoot) ||
        !sameResourceIdentity(scope.rootIdentity, target.rootIdentity))
      throw new Error('Historical target authority is unavailable');
    await this.assertScopePurpose(scope, purpose);
    const absolute = path.join(target.absoluteRoot, ...target.relativePath.split('/'));
    const parent = identityFields(await captureDirectoryIdentity(path.dirname(absolute)));
    if (!sameResourceIdentity(parent, target.parentIdentity)) throw new Error('Historical parent changed');
    if (expectFile) {
      if (scope.kind === 'directory') {
        const workspace = await this.permissions.scopedWorkspace(scope.canonicalRoot, {
          assertCurrent: async () => { this.currentScope(scope, undefined, purpose); },
        });
        await workspace.resolve(target.relativePath);
      } else await this.permissions.assertFileAccess(scope.canonicalRoot, target.relativePath, 'read');
      const expected = target.afterIdentity ?? target.fileIdentity;
      if (!expected || !sameResourceIdentity(expected, await fileIdentity(absolute))) throw new Error('Historical file identity changed');
    }
    await this.assertScopePurpose(scope, purpose);
    return scope;
  }
  async recordWritten(target: ResourceTargetRecord, written: ResourceFileIdentity | undefined): Promise<void> {
    if (!written || !target.absoluteRoot || !target.rootIdentity || !target.parentIdentity || target.state !== 'resolved')
      throw new Error('Verified writer identity is required');
    const absolute = path.join(target.absoluteRoot, ...target.relativePath.split('/'));
    if (canonicalPathKey(written.canonicalPath) !== canonicalPathKey(absolute) ||
        target.fileIdentity && !sameResourceIdentity(target.fileIdentity, written) ||
        target.afterIdentity && !sameResourceIdentity(target.afterIdentity, written))
      throw new Error('Written identity does not match its original target');
    const rootSnapshot = await captureDirectoryIdentity(target.absoluteRoot);
    const parentSnapshot = await captureDirectoryIdentity(path.dirname(absolute));
    const root = identityFields(rootSnapshot), parent = identityFields(parentSnapshot);
    if (!sameResourceIdentity(root, target.rootIdentity) || !sameResourceIdentity(parent, target.parentIdentity))
      throw new Error('Written target directory changed');
    const current = await fileIdentity(absolute);
    if (!sameResourceIdentity(written, current)) throw new Error('Written file was replaced before recording');
    await assertDirectoryIdentity(rootSnapshot);
    await assertDirectoryIdentity(parentSnapshot);
    // A later write to the same original file does not retarget its existing receipt.
    const persisted = this.store.resources.getTarget(target.targetId);
    if (!persisted || persisted.sessionId !== target.sessionId) throw new Error('Written target is unavailable');
    if (persisted.afterIdentity) {
      if (!sameResourceIdentity(persisted.afterIdentity, written)) throw new Error('Written outcome identity changed');
      return;
    }
    this.store.resources.recordTargetAfterIdentity(target.targetId, target.sessionId, written);
  }
}
