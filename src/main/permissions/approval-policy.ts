import type { ApprovalMode } from '../../shared/api';

/**
 * Deterministic, path-only write policy for the "smart" approval mode.
 * It never reads file contents, model descriptions or tool arguments other
 * than the already-validated relative path. Any malformed input fails closed
 * (ask the user) instead of assuming the write is low risk.
 */

export type WritePolicyCode = 'low_risk' | 'full_access';
export type WritePolicyDecision =
  | { auto: false; code: 'ask_mode' | 'sensitive_path' | 'unknown' }
  | { auto: true; code: WritePolicyCode };

const SENSITIVE_SEGMENTS = new Set([
  '.git', 'node_modules', '.venv', 'venv', 'vendor',
  '.aws', '.ssh', '.gnupg', '.azure', '.kube',
]);

const SENSITIVE_BASENAMES = new Set([
  '.env', '.envrc', '.npmrc', '.pypirc', '.netrc', '.gitmodules',
  '.gitlab-ci.yml', 'azure-pipelines.yml', 'jenkinsfile',
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
  'yarn.lock', 'bun.lockb', 'pyproject.toml', 'poetry.lock',
  'pipfile', 'pipfile.lock', 'go.mod', 'go.sum', 'cargo.toml', 'cargo.lock',
]);

const SENSITIVE_EXTENSIONS = new Set([
  '.pem', '.key', '.pfx', '.p12', '.jks', '.keystore', '.kdbx',
  '.token', '.secret',
]);

const SENSITIVE_EXACT_PATHS = new Set([
  '.docker/config.json',
  '.vscode/tasks.json',
]);

const REQUIREMENTS_FILE = /^requirements.*\.txt$/;
const DOCKERFILE = /^dockerfile(?:\..+)?$/;
const DOCKER_COMPOSE = /^docker-compose(?:\..+)?$/;
const ID_KEY_FILE = /^(?:id_rsa|id_ed25519)(?:$|[._-])/;
const CREDENTIAL_FILE = /^(?:credentials|secrets)(?:$|[._-])/;

function normalizePath(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 1024 || value.includes('\0') ||
      value.includes('\\') || value.startsWith('/') || /^[a-z]:/i.test(value)) return null;
  const segments = value.normalize('NFC').split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) return null;
  return segments.join('/');
}

/** True when a normalized relative path matches any conservative sensitive class. */
export function isSensitiveWritePath(relativePath: string): boolean {
  const normalized = normalizePath(relativePath);
  if (normalized === null) return true;
  const segments = normalized.toLowerCase().split('/');
  const basename = segments.at(-1) ?? '';
  if (segments.some(segment => SENSITIVE_SEGMENTS.has(segment))) return true;
  if (SENSITIVE_EXACT_PATHS.has(segments.join('/'))) return true;
  if (segments[0] === '.github' && segments[1] === 'workflows') return true;
  if (SENSITIVE_BASENAMES.has(basename)) return true;
  if (basename === '.env' || basename.startsWith('.env.')) return true;
  if (REQUIREMENTS_FILE.test(basename) || DOCKERFILE.test(basename) || DOCKER_COMPOSE.test(basename)) return true;
  if (ID_KEY_FILE.test(basename) || CREDENTIAL_FILE.test(basename)) return true;
  const dot = basename.lastIndexOf('.');
  return dot > 0 && SENSITIVE_EXTENSIONS.has(basename.slice(dot));
}

/** The file-write branch of the three-mode policy. Ask and full are mode-wide;
 *  smart is path-wide and intentionally has no content-level exceptions. */
export function decideFileWrite(input: {
  mode: ApprovalMode;
  relativePath: string;
  operation: 'create' | 'modify';
  bytes: number;
}): WritePolicyDecision {
  if (!input || !['ask', 'smart', 'full'].includes(input.mode) ||
      !['create', 'modify'].includes(input.operation) ||
      !Number.isSafeInteger(input.bytes) || input.bytes < 0) return { auto: false, code: 'unknown' };
  if (input.mode === 'ask') return { auto: false, code: 'ask_mode' };
  if (input.mode === 'full') return { auto: true, code: 'full_access' };
  const normalized = normalizePath(input.relativePath);
  if (normalized === null) return { auto: false, code: 'unknown' };
  return isSensitiveWritePath(normalized)
    ? { auto: false, code: 'sensitive_path' }
    : { auto: true, code: 'low_risk' };
}

/** Verification runs auto-approve only in "full"; smart still asks the first time. */
export function decideVerification(mode: ApprovalMode): { auto: boolean; policy: WritePolicyCode } {
  return mode === 'full' ? { auto: true, policy: 'full_access' } : { auto: false, policy: 'low_risk' };
}
