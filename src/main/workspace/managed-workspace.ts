import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { GitService, gitEnv, hardenedArgs, type StatusEntry } from './git-service';

export interface GitExecResult { code: number; stdout: string; stderr: string }
export type GitExecutor = (args: string[], cwd: string, timeoutMs?: number) => Promise<GitExecResult>;

export type ManagedCreateFailure =
  | 'external-filters'
  | 'submodules'
  | 'not-a-checkout'
  | 'outside-managed-root';

export type ManagedCreateResult =
  | { kind: 'created'; branch: string; root: string; baseCommit: string }
  | { kind: 'source-dirty'; entries: StatusEntry[]; guidance: string }
  | { kind: 'unsupported'; reason: ManagedCreateFailure; guidance: string }
  | { kind: 'unavailable'; reason: 'no-repository' | 'git-failed'; guidance: string }
  | { kind: 'error'; guidance: string };

export type ApplyBackConflict = 'source-changed' | 'source-missing' | 'binary';

export interface ApplyBackFile {
  relativePath: string;
  operation: 'modify' | 'create' | 'delete';
  /** Content at the base commit; empty for a file the task created. */
  before: string;
  /** Content in the worktree now; empty for a file the task deleted. */
  after: string;
  beforeHash: string;
  afterHash: string;
  conflict: ApplyBackConflict | null;
  /** Set when the change cannot be applied automatically and needs manual handling. */
  blocked: 'delete-unsupported' | null;
}

export interface ApplyBackPlan {
  worktreeRoot: string;
  sourceRoot: string;
  files: ApplyBackFile[];
  /** Relative paths whose target no longer matches the base; nothing is applied. */
  conflicts: string[];
  /** Set when the worktree could not be read at all. */
  error?: string;
}

export type CleanupResult =
  | { kind: 'removed'; branchRemoved: boolean; guidance: string }
  | { kind: 'refused'; reason: 'outside-managed-root' | 'unapplied-changes' | 'git-failed'; guidance: string };

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const WORKTREE_TIMEOUT_MS = 120_000;

/** A path is inside the managed root only when it is a real descendant of it. */
export function isInsideManagedRoot(managedRoot: string, target: string): boolean {
  const relative = path.relative(path.resolve(managedRoot), path.resolve(target));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** Branch names are derived from a task id and stay inside the git ref grammar:
 *  dots are replaced too, because a ref component may not contain "..". */
export function managedBranchName(sessionId: string): string {
  return `kagent/${sessionId.replace(/[^A-Za-z0-9_-]/g, '-')}`.slice(0, 100);
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? '未知错误';
}

/**
 * Managed worktrees: creation, apply-back planning and guarded cleanup.
 *
 * Every git invocation uses the same hardened prefix as the read-only service
 * (no pager, no optional locks, no fsmonitor, hooks disabled) and a restricted
 * environment. Checkout-time hooks are additionally avoided by creating the
 * worktree with --no-checkout and populating it with a reset, because a
 * post-checkout hook would run repository code with the user's rights.
 */
export class ManagedWorkspaceService {
  constructor(private readonly git: GitService, private readonly exec: GitExecutor = defaultExecutor) {}

  /**
   * Create a managed worktree for a task. The source must be a plain checkout
   * without uncommitted content: a dirty source is reported, never copied or
   * silently ignored, and the task can still run in the original directory.
   */
  async create(input: { sourceRoot: string; worktreeRoot: string; managedRoot: string; sessionId: string; startPoint?: string }): Promise<ManagedCreateResult> {
    const { sourceRoot, worktreeRoot, managedRoot, sessionId } = input;
    if (!isInsideManagedRoot(managedRoot, worktreeRoot)) {
      return { kind: 'error', guidance: '受管工作区路径越界，已停止创建。' };
    }
    // A worktree inside the source checkout would show up as untracked content
    // and make the source dirty; the checkout must stay outside its own tree.
    if (isInsideManagedRoot(sourceRoot, worktreeRoot)) {
      return { kind: 'error', guidance: '受管工作区不能放在源仓库内部，已停止创建。' };
    }
    const repository = await this.git.resolveRepository(sourceRoot);
    if (!repository) return { kind: 'unavailable', reason: 'no-repository', guidance: '源目录不是 Git 仓库，无法创建受管工作区。' };
    if (repository.kind !== 'checkout') {
      return { kind: 'unsupported', reason: 'not-a-checkout', guidance: '源目录本身已是链接工作树，首批不支持在链接工作树上再创建受管工作区。' };
    }

    // Uncommitted content is the user's own work: report it and stop.
    const status = await this.git.status(sourceRoot);
    if (status.kind !== 'ok') return { kind: 'unavailable', reason: 'git-failed', guidance: '无法读取源目录状态，未创建受管工作区。' };
    if (status.value.length > 0) {
      return { kind: 'source-dirty', entries: status.value,
        guidance: '源目录有未提交内容，受管工作区不会复制这些改动。请先提交或暂存，或直接在该目录继续任务。' };
    }

    // A checkout filter would run an external program with repository content.
    const filters = await this.exec([...hardenedArgs(), 'config', '--get-regexp', '^filter\\..+\\.driver$'], sourceRoot);
    if (filters.code === 0 && filters.stdout.trim()) {
      return { kind: 'unsupported', reason: 'external-filters', guidance: '仓库配置了外部 filter，检出可能执行外部程序，首批不支持创建受管工作区。' };
    }
    // Gitlinks mean submodules or nested repositories in the tree.
    const tracked = await this.exec([...hardenedArgs(), 'ls-files', '--stage', '-z'], sourceRoot);
    if (tracked.code !== 0) return { kind: 'unavailable', reason: 'git-failed', guidance: '无法读取仓库索引，未创建受管工作区。' };
    if (tracked.stdout.split('\0').some(entry => /^160000 /.test(entry))) {
      return { kind: 'unsupported', reason: 'submodules', guidance: '仓库包含子模块或嵌套仓库，首批不支持创建受管工作区。' };
    }

    if (fs.existsSync(worktreeRoot)) {
      return { kind: 'error', guidance: '受管工作区路径已存在，未覆盖任何内容。' };
    }

    const head = await this.exec([...hardenedArgs(), 'rev-parse', 'HEAD'], sourceRoot);
    if (head.code !== 0 || !/^[0-9a-f]{40,64}$/i.test(head.stdout.trim())) {
      return { kind: 'unavailable', reason: 'git-failed', guidance: '无法读取源目录提交，未创建受管工作区。' };
    }
    const baseCommit = head.stdout.trim();
    const branch = await this.uniqueBranch(sourceRoot, managedBranchName(sessionId));

    // --no-checkout keeps the post-checkout hook from running; the reset that
    // follows materialises the files without any hook.
    const add = await this.exec([...hardenedArgs(), 'worktree', 'add', '--no-checkout', '-b', branch, worktreeRoot, input.startPoint ?? baseCommit], sourceRoot, WORKTREE_TIMEOUT_MS);
    if (add.code !== 0) {
      return { kind: 'error', guidance: `创建受管工作区失败：${firstLine(add.stderr)}` };
    }
    const reset = await this.exec([...hardenedArgs(), 'reset', '--hard'], worktreeRoot, WORKTREE_TIMEOUT_MS);
    if (reset.code !== 0) {
      await this.exec([...hardenedArgs(), 'worktree', 'remove', worktreeRoot], sourceRoot, WORKTREE_TIMEOUT_MS);
      return { kind: 'error', guidance: `受管工作区内容检出失败：${firstLine(reset.stderr)}` };
    }
    return { kind: 'created', branch, root: worktreeRoot, baseCommit };
  }

  /**
   * Compare the worktree with the commit it started from and check the target
   * directory against that same baseline. A target that changed meanwhile is a
   * conflict: nothing is applied and the worktree stays for inspection.
   *
   * The baseline check is done by git itself, so line-ending and filter
   * conversions are compared the way the repository sees them and a checkout
   * that only differs in line endings is not mistaken for a change.
   */
  async planApplyBack(input: { worktreeRoot: string; sourceRoot: string; baseCommit: string }): Promise<ApplyBackPlan> {
    const { worktreeRoot, sourceRoot, baseCommit } = input;
    const status = await this.git.status(worktreeRoot);
    if (status.kind !== 'ok') {
      return { worktreeRoot, sourceRoot, files: [], conflicts: [],
        error: status.kind === 'unavailable' ? '受管工作区不是 Git 仓库。' : '无法读取受管工作区状态。' };
    }
    const sourceChanged = await this.changedSince(sourceRoot, baseCommit);
    const paths = [...new Set(status.value.map(entry => entry.path))].sort();
    const files: ApplyBackFile[] = [];
    const conflicts: string[] = [];

    for (const relativePath of paths) {
      if (!isInsideManagedRoot(worktreeRoot, path.resolve(worktreeRoot, relativePath))) continue;
      const base = await this.showFile(sourceRoot, baseCommit, relativePath);
      const after = this.readWorktreeFile(worktreeRoot, relativePath);
      const before = this.readSourceFile(sourceRoot, relativePath);
      const operation: ApplyBackFile['operation'] = base === null ? 'create' : after === null ? 'delete' : 'modify';

      let conflict: ApplyBackConflict | null = null;
      if (beforeTextHasBinary(before ?? '') || beforeTextHasBinary(after ?? '')) {
        conflict = 'binary';
      } else if (sourceChanged.has(relativePath)) {
        // The target moved since the worktree was created.
        conflict = 'source-changed';
      } else if (operation === 'create' && before !== null) {
        // An untracked file with the same name already blocks the new file.
        conflict = 'source-changed';
      } else if (operation === 'delete' && before === null) {
        conflict = 'source-missing';
      }
      if (conflict) conflicts.push(relativePath);
      // A deletion is never applied automatically: removing a file from the
      // target is the user's decision, exactly like an unapproved revert.
      const blocked: ApplyBackFile['blocked'] = operation === 'delete' ? 'delete-unsupported' : null;
      files.push({ relativePath, operation, before: before ?? '', after: after ?? '',
        beforeHash: sha256(before ?? ''), afterHash: sha256(after ?? ''), conflict, blocked });
    }
    return { worktreeRoot, sourceRoot, files, conflicts };
  }

  /** Paths in the target that differ from the base commit, as git sees them. */
  private async changedSince(sourceRoot: string, baseCommit: string): Promise<Set<string>> {
    const result = await this.exec([...hardenedArgs(), 'diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', baseCommit, '--'], sourceRoot);
    if (result.code !== 0) return new Set();
    return new Set(result.stdout.split('\0').filter(Boolean));
  }

  /**
   * Remove a managed worktree. Only a path inside the managed root is touched,
   * and only when every change in the worktree already exists in the target —
   * otherwise removing it would drop work that was never applied. The branch is
   * deleted with the safe form so an unmerged branch is kept, not force-dropped.
   */
  async cleanup(input: { sourceRoot: string; worktreeRoot: string; branch: string; managedRoot: string }): Promise<CleanupResult> {
    const { sourceRoot, worktreeRoot, branch, managedRoot } = input;
    if (!isInsideManagedRoot(managedRoot, worktreeRoot)) {
      return { kind: 'refused', reason: 'outside-managed-root', guidance: '受管路径校验失败，已停止清理。' };
    }
    if (!fs.existsSync(worktreeRoot)) {
      const prune = await this.exec([...hardenedArgs(), 'worktree', 'prune'], sourceRoot);
      return { kind: 'removed', branchRemoved: false, guidance: prune.code === 0 ? '受管工作区目录已不存在，已清理仓库记录。' : '受管工作区目录已不存在。' };
    }
    const status = await this.git.status(worktreeRoot);
    if (status.kind !== 'ok') {
      return { kind: 'refused', reason: 'git-failed', guidance: '无法读取受管工作区状态，未执行清理。' };
    }
    const pending: string[] = [];
    for (const entry of status.value) {
      const relativePath = entry.path;
      if (!isInsideManagedRoot(worktreeRoot, path.resolve(worktreeRoot, relativePath))) continue;
      const inWorktree = this.readWorktreeFile(worktreeRoot, relativePath);
      const inSource = this.readSourceFile(sourceRoot, relativePath);
      // A change that is already present in the target is not lost by removing
      // the worktree; anything else would disappear with it.
      if (inWorktree !== inSource) pending.push(relativePath);
    }
    if (pending.length > 0) {
      return { kind: 'refused', reason: 'unapplied-changes',
        guidance: `受管工作区还有没有应用回主目录的改动（${pending.join('、')}），直接清理会丢失成果。请先应用回主目录，或手动处理后再清理。` };
    }
    // Everything is already in the target. Resetting the tree back to the base
    // commit makes the removal a plain, non-forced git operation; nothing that
    // was verified as applied can be lost here.
    await this.exec([...hardenedArgs(), 'reset', '--hard'], worktreeRoot, WORKTREE_TIMEOUT_MS);
    await this.exec([...hardenedArgs(), 'clean', '-fdx'], worktreeRoot, WORKTREE_TIMEOUT_MS);
    const remove = await this.exec([...hardenedArgs(), 'worktree', 'remove', worktreeRoot], sourceRoot, WORKTREE_TIMEOUT_MS);
    if (remove.code !== 0) {
      return { kind: 'refused', reason: 'git-failed', guidance: `移除受管工作区失败：${firstLine(remove.stderr)}` };
    }
    const branchDelete = await this.exec([...hardenedArgs(), 'branch', '-d', branch], sourceRoot);
    await this.exec([...hardenedArgs(), 'worktree', 'prune'], sourceRoot);
    return {
      kind: 'removed',
      branchRemoved: branchDelete.code === 0,
      guidance: branchDelete.code === 0 ? '受管工作区与分支已清理。' : `受管工作区已清理，分支保留（可能尚未合并）：${firstLine(branchDelete.stderr)}`
    };
  }

  /** Pick a free branch name; a collision gets a numeric suffix instead of overwriting. */
  private async uniqueBranch(root: string, base: string): Promise<string> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
      const check = await this.exec([...hardenedArgs(), 'show-ref', '--verify', '--quiet', `refs/heads/${candidate}`], root);
      if (check.code !== 0) return candidate;
    }
    throw new Error('too many branch name collisions');
  }

  /** Content of a path at the base commit; null when the path did not exist. */
  private async showFile(root: string, baseCommit: string, relativePath: string): Promise<string | null> {
    const result = await this.exec([...hardenedArgs(), 'show', `${baseCommit}:${relativePath}`], root);
    if (result.code !== 0) return null;
    return result.stdout;
  }

  private readWorktreeFile(worktreeRoot: string, relativePath: string): string | null {
    return readBounded(path.resolve(worktreeRoot, relativePath));
  }

  private readSourceFile(sourceRoot: string, relativePath: string): string | null {
    return readBounded(path.resolve(sourceRoot, relativePath));
  }
}

function beforeTextHasBinary(content: string): boolean {
  return content.includes('\0');
}

function readBounded(target: string): string | null {
  try {
    const stat = fs.statSync(target);
    if (!stat.isFile()) return null;
    if (stat.size > 8 * 1024 * 1024) return null;
    return fs.readFileSync(target, 'utf8');
  } catch { return null; }
}

/** Fixed-argv git execution with the restricted environment; never a shell. */
const defaultExecutor: GitExecutor = (args, cwd, timeoutMs = DEFAULT_TIMEOUT_MS) => new Promise((resolve) => {
  const child = spawn('git', args, { cwd, env: gitEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let settled = false;
  const finish = (code: number): void => {
    if (settled) return;
    settled = true;
    child.removeAllListeners();
    resolve({ code, stdout, stderr });
  };
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
    if (stdout.length > MAX_OUTPUT_BYTES) { child.kill(); finish(-1); }
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
    if (stderr.length > MAX_OUTPUT_BYTES) { child.kill(); finish(-1); }
  });
  child.on('error', () => finish(-1));
  child.on('close', code => finish(code ?? -1));
  setTimeout(() => { child.kill(); finish(-1); }, timeoutMs).unref();
});
