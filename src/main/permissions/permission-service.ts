import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Workspace, WorkspaceError, asWorkspaceError, type WorkspaceGuard } from '../workspace/workspace';
import { assertDirectoryIdentity, assertResourceIdentity, canonicalPathKey, captureDirectoryIdentity,
  captureResourceIdentity, containsPath, normalizeAbsolutePath, safeRelativeParts,
  type DirectoryIdentity, type ResourceIdentity } from './resource-resolver';

export interface PermissionServiceOptions {
  readonly userData: string;
  /** Host-only injection. Omission uses the trusted process startup environment. */
  readonly systemPaths?: readonly string[];
  readonly installPaths?: readonly string[];
}

interface ProtectionState {
  readonly userData: DirectoryIdentity;
  readonly forbidden: readonly ResourceIdentity[];
}

/** These objects are meaningful only when registered by this PermissionService instance. */
declare const exactFileTokenBrand: unique symbol;
declare const exactFileReservationBrand: unique symbol;
export interface ExactFileToken { readonly [exactFileTokenBrand]: true }
export interface ExactFileReservation { readonly [exactFileReservationBrand]: true }
export interface ExactFileBinding { assertCurrent(): Promise<void> }
export interface ScopeBinding { assertCurrent(): Promise<void> }
export interface ExactFileSelection {
  readonly parent: string;
  readonly basename: string;
  readonly absolutePath: string;
  readonly parentIdentity: DirectoryIdentity;
  readonly fileIdentity: ResourceIdentity | null;
}
type ExactFileOperation = 'read' | 'create' | 'modify';
interface ExactSelectionState {
  readonly selection: ExactFileSelection;
  readonly binding: ExactFileBinding;
  readonly issued: Set<ExactFileOperation>;
  active: boolean;
}
interface ExactTokenState {
  readonly selection: ExactSelectionState;
  readonly operation: ExactFileOperation;
  readonly binding: ExactFileBinding;
  state: 'issued' | 'reserved' | 'consumed';
}

function defaultSystemPaths(): string[] {
  if (process.platform === 'win32') {
    const required = ['SystemRoot', 'ProgramFiles', 'ProgramData'].map(name => {
      const value = process.env[name];
      if (!value) throw new WorkspaceError('ACCESS_DENIED', 'System protection configuration is unavailable');
      return value;
    });
    for (const name of ['ProgramFiles(x86)', 'ProgramW6432']) {
      const value = process.env[name];
      if (value !== undefined) required.push(value);
    }
    return required;
  }
  return process.platform === 'darwin'
    ? ['/System', '/Library', '/Applications']
    : ['/etc', '/usr', '/var', '/dev', '/proc', '/sys'];
}

/** Resource authority remains in the main process; paths alone are never a grant. */
export class PermissionService {
  private readonly ready: Promise<ProtectionState | null>;
  private readonly workspaces = new Map<string, Promise<Workspace>>();
  private readonly managed = new Map<string, DirectoryIdentity>();
  private readonly managedRevisions = new Map<string, number>();
  private readonly exactSelections = new WeakMap<ExactFileSelection, ExactSelectionState>();
  private readonly exactTokens = new WeakMap<ExactFileToken, ExactTokenState>();
  private readonly exactReservations = new WeakMap<ExactFileReservation, ExactTokenState>();
  private readonly guard: WorkspaceGuard;

  constructor(options: PermissionServiceOptions) {
    this.guard = Object.freeze({
      assertRoot: (root: string) => this.checkRoot(root),
      assertPath: (root: string, target: string) => this.checkPath(root, target),
      assertListedPath: (root: string, target: string) => this.checkListedPath(root, target),
    });
    // A failed protection setup disables file access without preventing chat/history.
    this.ready = this.captureProtections(options).catch(() => null);
  }

  private async captureProtections(options: PermissionServiceOptions): Promise<ProtectionState> {
    const userDataPath = normalizeAbsolutePath(options.userData);
    if (canonicalPathKey(userDataPath) === canonicalPathKey(path.parse(userDataPath).root)) {
      throw new WorkspaceError('ACCESS_DENIED', 'Private storage cannot be a volume root');
    }
    const systemPaths = options.systemPaths === undefined ? defaultSystemPaths() : [...options.systemPaths];
    const installPaths = options.installPaths === undefined ? [] : [...options.installPaths];
    const system = [...new Map(systemPaths.map(value => [canonicalPathKey(value), value])).values()];
    const installation = [...new Map(installPaths.map(value => [canonicalPathKey(value), value])).values()];
    const [userData, systemRoots, installed] = await Promise.all([
      captureDirectoryIdentity(userDataPath),
      Promise.all(system.map(value => captureDirectoryIdentity(value))),
      Promise.all(installation.map(value => captureResourceIdentity(value))),
    ]);
    return Object.freeze({ userData, forbidden: Object.freeze([...systemRoots, ...installed]) });
  }

  private async protections(): Promise<ProtectionState> {
    const state = await this.ready;
    if (!state) throw new WorkspaceError('ACCESS_DENIED', 'Resource protection is unavailable');
    try {
      await Promise.all([assertDirectoryIdentity(state.userData), ...state.forbidden.map(item => assertResourceIdentity(item))]);
    } catch {
      throw new WorkspaceError('ACCESS_DENIED', 'Resource protection changed or is unavailable');
    }
    return state;
  }

  private denyProtected(state: ProtectionState, target: string): void {
    if (state.forbidden.some(item => containsPath(item.canonicalPath, target))) {
      throw new WorkspaceError('ACCESS_DENIED', 'System and installed resources are protected');
    }
  }

  private async allowedManaged(root: string, target: string): Promise<boolean> {
    const key = canonicalPathKey(root);
    const identity = this.managed.get(key);
    if (!identity || !containsPath(identity.canonicalPath, target)) return false;
    await assertDirectoryIdentity(identity);
    return this.managed.get(key) === identity;
  }

  private async checkRoot(root: string): Promise<void> {
    const absolute = normalizeAbsolutePath(root);
    if (canonicalPathKey(absolute) === canonicalPathKey(path.parse(absolute).root)) {
      throw new WorkspaceError('ACCESS_DENIED', 'A volume root cannot be a workspace');
    }
    const state = await this.protections();
    this.denyProtected(state, absolute);
    if (containsPath(state.userData.canonicalPath, absolute) && !await this.allowedManaged(absolute, absolute)) {
      throw new WorkspaceError('ACCESS_DENIED', 'Application private storage is protected');
    }
  }

  private async checkPath(root: string, target: string): Promise<void> {
    if (!containsPath(root, target)) throw new WorkspaceError('OUTSIDE_WORKSPACE', 'Path is outside workspace');
    const state = await this.protections();
    this.denyProtected(state, target);
    if (containsPath(state.userData.canonicalPath, target) && !await this.allowedManaged(root, target)) {
      throw new WorkspaceError('ACCESS_DENIED', 'Application private storage is protected');
    }
  }

  /**
   * Directory listing only inspects entry metadata. Protection identities are
   * checked by the surrounding directory resolves, while each entry still gets
   * an immediate path exclusion and a live managed-authority check. No grant is
   * cached for a later operation, file read or descendant traversal.
   */
  private async checkListedPath(root: string, target: string): Promise<void> {
    if (!containsPath(root, target)) throw new WorkspaceError('OUTSIDE_WORKSPACE', 'Path is outside workspace');
    const state = await this.ready;
    if (!state) throw new WorkspaceError('ACCESS_DENIED', 'Resource protection is unavailable');
    this.denyProtected(state, target);
    if (containsPath(state.userData.canonicalPath, target)) {
      const managed = this.managed.get(canonicalPathKey(root));
      if (!managed || !containsPath(managed.canonicalPath, target))
        throw new WorkspaceError('ACCESS_DENIED', 'Application private storage is protected');
    }
  }

  async bindWorkspace(root: string): Promise<Workspace> {
    try {
      const absolute = normalizeAbsolutePath(root);
      const key = canonicalPathKey(absolute);
      let binding = this.workspaces.get(key);
      if (!binding) {
        binding = Workspace.bind(absolute, this.guard);
        this.workspaces.set(key, binding);
        // Failed first attempts create no authority; successful bindings never retarget.
        void binding.catch(() => { if (this.workspaces.get(key) === binding) this.workspaces.delete(key); });
      }
      const workspace = await binding;
      await workspace.resolve();
      return workspace;
    } catch (error) { throw asWorkspaceError(error); }
  }

  async assertWorkspace(root: string): Promise<void> { await this.bindWorkspace(root); }

  /** User directory grants never inherit the private managed-workspace exception. */
  private async checkDirectoryPath(root: string, target: string): Promise<void> {
    if (!containsPath(root, target)) throw new WorkspaceError('OUTSIDE_WORKSPACE', 'Path is outside directory');
    if (canonicalPathKey(root) === canonicalPathKey(path.parse(root).root))
      throw new WorkspaceError('ACCESS_DENIED', 'A volume root cannot be a directory grant');
    const state = await this.protections();
    this.denyProtected(state, root); this.denyProtected(state, target);
    if (containsPath(state.userData.canonicalPath, root) || containsPath(state.userData.canonicalPath, target))
      throw new WorkspaceError('ACCESS_DENIED', 'Application private storage is protected');
    if (root.split(/[\\/]/).some(part => part.toLowerCase() === '.kagent-recovery'))
      throw new WorkspaceError('ACCESS_DENIED', 'Recovery data cannot be a directory grant');
  }

  /** Metadata-only selection checks; no path is added to the workspace cache. */
  async assertDirectory(root: string): Promise<DirectoryIdentity> {
    try {
      const absolute = normalizeAbsolutePath(root);
      await this.checkDirectoryPath(absolute, absolute);
      const identity = await captureDirectoryIdentity(absolute);
      await this.checkDirectoryPath(absolute, absolute);
      await assertDirectoryIdentity(identity);
      return identity;
    } catch (error) { throw asWorkspaceError(error); }
  }

  /** A real branded Workspace whose every boundary also checks its current owner. */
  async scopedWorkspace(root: string, binding: ScopeBinding, kind: 'directory' | 'workspace' = 'directory'): Promise<Workspace> {
    try {
      if (!binding || typeof binding.assertCurrent !== 'function' || !['directory', 'workspace'].includes(kind))
        throw new WorkspaceError('ACCESS_DENIED', 'A scope owner is required');
      const assertCurrent = binding.assertCurrent.bind(binding);
      const absolute = normalizeAbsolutePath(root);
      const check = async (target: string, listed = false) => {
        await assertCurrent();
        if (kind === 'directory') await this.checkDirectoryPath(absolute, target);
        else if (listed) await this.checkListedPath(absolute, target);
        else { await this.checkRoot(absolute); await this.checkPath(absolute, target); }
        await assertCurrent();
      };
      return await Workspace.bind(absolute, Object.freeze({
        assertRoot: () => check(absolute),
        assertPath: (_root: string, target: string) => check(target),
        assertListedPath: (_root: string, target: string) => check(target, true),
      }));
    } catch (error) { throw asWorkspaceError(error); }
  }

  /** Git scans whole trees, so a protected descendant cannot be excluded per file. */
  async assertGitWorkspace(root: string): Promise<Workspace> {
    const absolute = normalizeAbsolutePath(root);
    const state = await this.protections();
    if (state.forbidden.some(item => containsPath(item.canonicalPath, absolute) || containsPath(absolute, item.canonicalPath)))
      throw new WorkspaceError('ACCESS_DENIED', 'Git workspace overlaps protected resources');
    const privateOverlap = containsPath(state.userData.canonicalPath, absolute) || containsPath(absolute, state.userData.canonicalPath);
    if (privateOverlap && !await this.allowedManaged(absolute, absolute))
      throw new WorkspaceError('ACCESS_DENIED', 'Git workspace overlaps application private storage');
    return this.bindWorkspace(absolute);
  }

  async registerManagedWorkspace(root: string): Promise<void> {
    try {
      const absolute = normalizeAbsolutePath(root);
      const key = canonicalPathKey(absolute);
      const revision = this.managedRevisions.get(key) ?? 0;
      const state = await this.protections();
      const managedRoot = path.join(state.userData.canonicalPath, 'workspaces');
      if (!containsPath(managedRoot, absolute, false) ||
          state.forbidden.some(item => containsPath(item.canonicalPath, absolute) || containsPath(absolute, item.canonicalPath))) {
        throw new WorkspaceError('ACCESS_DENIED', 'Invalid managed workspace location');
      }
      const previous = this.managed.get(key);
      if (previous) {
        await assertDirectoryIdentity(previous);
        if ((this.managedRevisions.get(key) ?? 0) !== revision) throw new WorkspaceError('ACCESS_DENIED', 'Managed workspace registration was revoked');
        return;
      }
      if ([...this.managed.values()].some(item => containsPath(item.canonicalPath, absolute) || containsPath(absolute, item.canonicalPath))) {
        throw new WorkspaceError('ACCESS_DENIED', 'Managed workspace roots must not overlap');
      }
      const identity = await captureDirectoryIdentity(absolute);
      await this.protections();
      if ((this.managedRevisions.get(key) ?? 0) !== revision) throw new WorkspaceError('ACCESS_DENIED', 'Managed workspace registration was revoked');
      // Another registration may have settled during the metadata checks.
      const concurrent = this.managed.get(key);
      if (concurrent) {
        await assertDirectoryIdentity(concurrent);
        if (this.managed.get(key) !== concurrent || (this.managedRevisions.get(key) ?? 0) !== revision) {
          throw new WorkspaceError('ACCESS_DENIED', 'Managed workspace registration was revoked');
        }
        return;
      }
      if ([...this.managed.values()].some(item => containsPath(item.canonicalPath, absolute) || containsPath(absolute, item.canonicalPath))) {
        throw new WorkspaceError('ACCESS_DENIED', 'Managed workspace roots must not overlap');
      }
      this.managed.set(key, identity);
    } catch (error) { throw asWorkspaceError(error); }
  }

  unregisterManagedWorkspace(root: string): void {
    const key = canonicalPathKey(root);
    this.managedRevisions.set(key, (this.managedRevisions.get(key) ?? 0) + 1);
    this.managed.delete(key);
  }

  /** Fixed host operations require an already registered, exact ledger root. */
  async assertManagedWorkspace(root: string): Promise<void> {
    const absolute = normalizeAbsolutePath(root);
    const state = await this.protections();
    this.denyProtected(state, absolute);
    if (!await this.allowedManaged(absolute, absolute)) throw new WorkspaceError('ACCESS_DENIED', 'Managed workspace is not owned');
    await this.bindWorkspace(absolute);
  }

  /** This creation authority grants no file-tool access to the private parent. */
  async assertManagedDestination(managedRoot: string, target: string): Promise<void> {
    const state = await this.protections();
    const parent = normalizeAbsolutePath(managedRoot), absolute = normalizeAbsolutePath(target);
    if (canonicalPathKey(parent) !== canonicalPathKey(path.join(state.userData.canonicalPath, 'workspaces')) ||
        canonicalPathKey(path.dirname(absolute)) !== canonicalPathKey(parent))
      throw new WorkspaceError('ACCESS_DENIED', 'Invalid managed destination');
    this.denyProtected(state, parent); this.denyProtected(state, absolute);
    await captureDirectoryIdentity(parent);
    try { await fs.lstat(absolute); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    throw new WorkspaceError('ACCESS_DENIED', 'Managed destination already exists');
  }

  async assertFileAccess(root: string, relativePath: string, operation: 'read' | 'create' | 'modify'): Promise<void> {
    try {
      if (!['read', 'create', 'modify'].includes(operation)) throw new WorkspaceError('ACCESS_DENIED', 'Unknown file operation');
      const parts = safeRelativeParts(relativePath, { allowEmpty: operation === 'read' });
      const workspace = await this.bindWorkspace(root);
      if (operation === 'create') {
        const parent = await workspace.resolve(parts.slice(0, -1).join('/'));
        const parentIdentity = await captureDirectoryIdentity(parent);
        const target = path.join(parent, parts[parts.length - 1]);
        await this.checkPath(workspace.root, target);
        let missing = false;
        try { await fs.lstat(target, { bigint: true }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; missing = true; }
        if (!missing) throw new WorkspaceError('ACCESS_DENIED', 'Create requires an absent target');
        await assertDirectoryIdentity(parentIdentity);
        await workspace.resolve(parts.slice(0, -1).join('/'));
        await this.checkPath(workspace.root, target);
        return;
      }
      const target = await workspace.resolve(parts.join('/'));
      const stat = await fs.lstat(target, { bigint: true });
      if (stat.isSymbolicLink() || stat.isFile() && stat.nlink !== 1n) throw new WorkspaceError('LINK_NOT_ALLOWED', 'Linked files are not allowed');
      if (stat.ino <= 0n) throw new WorkspaceError('IO_ERROR', 'File identity is unavailable');
      if (operation === 'modify' ? !stat.isFile() : !stat.isFile() && !stat.isDirectory()) {
        throw new WorkspaceError('NOT_FILE', 'Not an ordinary file');
      }
      await workspace.resolve(parts.join('/'));
    } catch (error) { throw asWorkspaceError(error); }
  }

  private exactBinding(binding: ExactFileBinding): ExactFileBinding {
    if (!binding || typeof binding.assertCurrent !== 'function') throw new WorkspaceError('ACCESS_DENIED', 'An exact-file owner is required');
    return Object.freeze({ assertCurrent: binding.assertCurrent.bind(binding) });
  }

  /** No managed-workspace exception applies to a user-selected external destination. */
  private async checkExactDestination(parent: string, target: string): Promise<void> {
    if (canonicalPathKey(path.dirname(target)) !== canonicalPathKey(parent)) throw new WorkspaceError('ACCESS_DENIED', 'Expected an exact file destination');
    const state = await this.protections();
    this.denyProtected(state, target);
    if (containsPath(state.userData.canonicalPath, target)) throw new WorkspaceError('ACCESS_DENIED', 'Application private storage is protected');
    if (target.split(/[\\/]/).some(part => part.toLowerCase() === '.kagent-recovery'))
      throw new WorkspaceError('ACCESS_DENIED', 'Recovery data is protected');
  }

  private async inspectExactTarget(selection: ExactFileSelection): Promise<void> {
    await assertDirectoryIdentity(selection.parentIdentity);
    if (selection.fileIdentity) {
      await assertResourceIdentity(selection.fileIdentity);
      const stat = await fs.lstat(selection.absolutePath, { bigint: true });
      if (stat.isSymbolicLink() || stat.nlink !== 1n) throw new WorkspaceError('LINK_NOT_ALLOWED', 'Linked files are not allowed');
      if (!stat.isFile()) throw new WorkspaceError('NOT_FILE', 'Not an ordinary file');
      if (stat.ino.toString() !== selection.fileIdentity.ino || stat.dev < 0n ||
          stat.dev !== 0n && selection.fileIdentity.dev !== '0' && stat.dev.toString() !== selection.fileIdentity.dev)
        throw new WorkspaceError('IO_ERROR', 'Exact file identity changed');
    } else {
      let absent = false;
      try { await fs.lstat(selection.absolutePath, { bigint: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; absent = true; }
      if (!absent) throw new WorkspaceError('ACCESS_DENIED', 'Create requires an absent target');
    }
    await assertDirectoryIdentity(selection.parentIdentity);
  }

  /** Metadata only; records no workspace and grants no content read or directory enumeration. */
  async inspectExactFile(absolutePath: string, binding: ExactFileBinding): Promise<ExactFileSelection> {
    const owner = this.exactBinding(binding);
    await owner.assertCurrent();
    try {
      const absolute = normalizeAbsolutePath(absolutePath), basename = path.basename(absolute), parent = path.dirname(absolute);
      if (safeRelativeParts(basename).length !== 1 || canonicalPathKey(absolute) === canonicalPathKey(parent))
        throw new WorkspaceError('INVALID_PATH', 'Expected a file basename');
      await this.checkExactDestination(parent, absolute);
      const parentIdentity = await captureDirectoryIdentity(parent);
      let fileIdentity: ResourceIdentity | null = null;
      try {
        const stat = await fs.lstat(absolute, { bigint: true });
        if (stat.isSymbolicLink() || stat.nlink !== 1n) throw new WorkspaceError('LINK_NOT_ALLOWED', 'Linked files are not allowed');
        if (!stat.isFile()) throw new WorkspaceError('NOT_FILE', 'Not an ordinary file');
        fileIdentity = await captureResourceIdentity(absolute);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const selection: ExactFileSelection = Object.freeze({ parent, basename, absolutePath: absolute, parentIdentity, fileIdentity });
      await this.inspectExactTarget(selection);
      await this.checkExactDestination(parent, absolute);
      await owner.assertCurrent();
      this.exactSelections.set(selection, { selection, binding: owner, issued: new Set(), active: true });
      return selection;
    } catch (error) { throw asWorkspaceError(error); }
  }

  /** Only trusted main-process orchestration may issue a new, operation-specific token. */
  issueExactFile(selection: ExactFileSelection, operation: ExactFileOperation, binding: ExactFileBinding): ExactFileToken {
    const selected = this.exactSelections.get(selection);
    if (!selected?.active || !['read', 'create', 'modify'].includes(operation) || selected.issued.has(operation) ||
        (operation === 'create' ? selection.fileIdentity !== null : selection.fileIdentity === null) ||
        operation !== 'read' && (selected.issued.has('create') || selected.issued.has('modify')))
      throw new WorkspaceError('ACCESS_DENIED', 'Exact-file selection is unavailable for this operation');
    const owner = this.exactBinding(binding);
    const token = Object.freeze({}) as ExactFileToken;
    selected.issued.add(operation);
    this.exactTokens.set(token, { selection: selected, operation, binding: owner, state: 'issued' });
    return token;
  }

  private matchExactRequest(state: ExactTokenState, parent: string, basename: string, operation: ExactFileOperation): void {
    const selected = state.selection.selection;
    if (!state.selection.active || !['read', 'create', 'modify'].includes(operation) ||
        canonicalPathKey(parent) !== canonicalPathKey(selected.parent) || basename !== selected.basename ||
        safeRelativeParts(basename).length !== 1 ||
        (operation !== state.operation && !(state.operation === 'modify' && operation === 'read')))
      throw new WorkspaceError('ACCESS_DENIED', 'Exact-file request exceeds its grant');
  }

  /** Synchronous, before any await: the same token cannot prepare two proposals. */
  reserveExactFile(token: ExactFileToken, parent: string, basename: string, operation: ExactFileOperation): ExactFileReservation {
    const state = this.exactTokens.get(token);
    if (!state || state.state !== 'issued' || state.operation !== operation) throw new WorkspaceError('ACCESS_DENIED', 'Exact-file token has already been used or is invalid');
    this.matchExactRequest(state, parent, basename, operation);
    state.state = 'reserved';
    const reservation = Object.freeze({}) as ExactFileReservation;
    this.exactReservations.set(reservation, state);
    return reservation;
  }

  async assertExactFile(reservation: ExactFileReservation, parent: string, basename: string, operation: ExactFileOperation): Promise<void> {
    const state = this.exactReservations.get(reservation);
    const current = async () => {
      if (!state || state.state !== 'reserved') throw new WorkspaceError('ACCESS_DENIED', 'Exact-file reservation is unavailable');
      this.matchExactRequest(state, parent, basename, operation);
      await state.selection.binding.assertCurrent();
      await state.binding.assertCurrent();
      if (state.state !== 'reserved') throw new WorkspaceError('ACCESS_DENIED', 'Exact-file reservation expired');
      this.matchExactRequest(state, parent, basename, operation);
    };
    await current();
    try {
      const selected = state!.selection.selection;
      await this.checkExactDestination(selected.parent, selected.absolutePath);
      await this.inspectExactTarget(selected);
      await this.checkExactDestination(selected.parent, selected.absolutePath);
      await current();
    } catch (error) { throw asWorkspaceError(error); }
  }

  /** Write settlement ends the entire selection; a bounded read can precede one restore proposal. */
  releaseExactFile(reservation: ExactFileReservation): void {
    const state = this.exactReservations.get(reservation);
    if (!state) return;
    state.state = 'consumed';
    if (state.operation !== 'read') state.selection.active = false;
    this.exactReservations.delete(reservation);
  }

  revokeExactFile(selection: ExactFileSelection): void {
    const state = this.exactSelections.get(selection);
    if (state) state.active = false;
  }
}
