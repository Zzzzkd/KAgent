import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Workspace } from './workspace';
import { readFile } from '../tools/read-only';

/** Display-only git state read from <root>/.git/HEAD. name is a branch name, or a short sha when detached. */
export interface GitHeadInfo { name: string; detached: boolean }

const MAX_HEAD_BYTES = 4096;
/** Real-world branch names (feature/x, release-1.2, hotfix_x). Anything rarer fails closed: the chip just hides. */
const BRANCH_NAME = /^[A-Za-z0-9._\-/]{1,100}$/;
const DETACHED_SHA = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/i;

/** Read-only and total: every unexpected shape or I/O error resolves to null. Never spawns a process. */
export async function readGitBranch(root: string, authorizedWorkspace?: Workspace): Promise<GitHeadInfo | null> {
  try {
    const workspace = authorizedWorkspace ?? await Workspace.bind(root);
    // Fail closed on worktrees/submodules (".git" as a pointer file) and on symlinked ".git".
    const gitDir = await fs.lstat(await workspace.resolve('.git'));
    if (!gitDir.isDirectory()) return null;
    const head = await fs.lstat(await workspace.resolve('.git/HEAD'));
    if (!head.isFile() || head.nlink !== 1 || head.size > MAX_HEAD_BYTES) return null;
    const raw = await readFile(workspace, '.git/HEAD');
    if (Buffer.byteLength(raw, 'utf8') > MAX_HEAD_BYTES) return null;
    const line = (raw.split(/\r?\n/)[0] ?? '').trim();
    const symbolic = /^ref:\s+refs\/heads\/(\S{1,100})$/.exec(line);
    if (symbolic && BRANCH_NAME.test(symbolic[1])) return { name: symbolic[1], detached: false };
    if (DETACHED_SHA.test(line)) return { name: line.slice(0, 8), detached: true };
    return null;
  } catch { return null; }
}
