import { z } from 'zod';
import { defineTool } from '../tools/registry';
import type { VerificationRecord } from '../storage/verification-store';
import type { VerificationServiceOutcome } from '../execution/verification-service';
import { runAgent, type AgentEvent, type AgentOptions, type AgentResult, type ToolResult } from './loop';

export interface VerificationBridge {
  profileIds: string[];
  execute(profileId: string, signal: AbortSignal): Promise<VerificationServiceOutcome>;
  readLog?(record: VerificationRecord): Promise<string> | string;
}
export interface CoordinatedRunSummary {
  agentStatus: AgentResult['status'];
  taskStatus: 'verified' | 'unverified' | 'failed' | 'stale' | 'unknown' | 'cancelled';
  changedPaths: string[];
  verificationAttempts: number;
  latestVerification?: { id: string; status: VerificationRecord['status']; exitCode: number | null;
    fingerprint: string; logId: string | null; truncated: boolean };
  errorCode?: string;
}
export interface CoordinatedRunOptions extends AgentOptions {
  verification?: VerificationBridge;
  maxDurationMs?: number;
}

const LIMIT_MS = 20 * 60_000;
const MAX_LOG_EXCERPT = 16 * 1024;
function safeExcerpt(raw: string): string {
  const text = raw.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ');
  return Buffer.from(text).subarray(0, MAX_LOG_EXCERPT).toString('utf8');
}
const failure = (code: string, message: string): ToolResult => ({ ok: false, error: { code, message } });

/** Runs a bounded single-agent loop. Verification is injected only after a release safety gate. */
export async function runCoordinatedAgent(options: CoordinatedRunOptions): Promise<{ result: AgentResult; summary: CoordinatedRunSummary }> {
  if (options.maxDurationMs !== undefined && (!Number.isSafeInteger(options.maxDurationMs) ||
      options.maxDurationMs < 1000 || options.maxDurationMs > LIMIT_MS)) throw new RangeError('Invalid run duration');
  if (options.verification && options.capabilities?.toolCalls !== 'verified')
    throw new Error('Verification requires a verified tool-capable model');
  const profiles = new Set(options.verification?.profileIds ?? []);
  if (profiles.size !== (options.verification?.profileIds.length ?? 0) || profiles.size > 20)
    throw new TypeError('Invalid verification profiles');
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (options.signal?.aborted) abort();
  else options.signal?.addEventListener('abort', abort, { once: true });
  let deadlineHit = false;
  const timer = setTimeout(() => { deadlineHit = true; controller.abort(); }, options.maxDurationMs ?? LIMIT_MS);
  const changes: string[] = [];
  const attempts: VerificationRecord[] = [];
  let stopError: AgentResult['error'] | undefined;
  let lastFailure: { fingerprint: string; exitCode: number | null } | undefined;
  let failures = 0, mutationVersion = 0, lastVerifiedMutationVersion = -1;
  const verificationTool = options.verification ? defineTool('run_verification',
    'Run a preconfigured isolated test profile after user approval. Supply only a profileId; no command, path or environment variables.',
    z.object({ profileId: z.string().uuid() }).strict(), { type: 'object', properties: {
      profileId: { type: 'string', format: 'uuid' } }, required: ['profileId'], additionalProperties: false },
    async () => { throw new Error('Verification approval path required'); }, 'verification') : undefined;
  const onEvent = (event: AgentEvent) => {
    if (event.type === 'tool_result' && ['propose_file_change', 'propose_file_patch'].includes(event.name) && event.result.ok) {
      const value = event.result.value as { status?: unknown; path?: unknown };
      if (value?.status === 'approved' && typeof value.path === 'string') {
        changes.push(value.path);
        mutationVersion++;
      }
    }
    options.onEvent?.(event);
  };
  const approveTool: AgentOptions['approveTool'] = async (tool, args, signal, callId) => {
    if (tool.definition.function.name !== 'run_verification') {
      return options.approveTool ? options.approveTool(tool, args, signal, callId)
        : failure('approval_required', 'Approval is unavailable.');
    }
    const profileId = args.profileId as string;
    if (!options.verification || !profiles.has(profileId)) return failure('invalid_profile', 'Verification profile is unavailable.');
    const outcome = await options.verification.execute(profileId, signal);
    if (outcome.status === 'not_run') return failure('verification_not_run', 'Verification was not approved or was cancelled.');
    const { record } = outcome;
    attempts.push(record);
    let excerpt = '';
    if (record.logId && options.verification.readLog) {
      try { excerpt = safeExcerpt(await options.verification.readLog(record)); }
      catch { excerpt = '[Verification log unavailable.]'; }
    }
    const fact = { status: outcome.status, exitCode: record.exitCode, fingerprint: record.fingerprint,
      verificationId: record.id, logId: record.logId, truncated: !!record.truncated, logExcerpt: excerpt };
    if (outcome.status === 'passed') {
      lastFailure = undefined;
      lastVerifiedMutationVersion = mutationVersion;
      return { ok: true, value: fact };
    }
    if (outcome.status === 'failed') {
      failures++;
      if (lastFailure?.fingerprint === record.fingerprint && lastFailure.exitCode === record.exitCode)
        stopError = { code: 'repeated_failure', message: 'The same verification failed again without a new source version.' };
      else if (failures >= 3)
        stopError = { code: 'verification_budget', message: 'Verification failed three times; the run stopped.' };
      lastFailure = { fingerprint: record.fingerprint, exitCode: record.exitCode };
    } else if (outcome.status === 'unknown' || outcome.status === 'stale' || outcome.status === 'environment_unavailable') {
      stopError = { code: 'verification_' + outcome.status, message: 'Verification result is not a current pass.' };
    }
    return failure('verification_' + outcome.status,
      JSON.stringify(fact));
  };
  // run_verification takes a preconfigured profileId that is never derivable from
  // workspace text, so the duty and the allowed values must come from this harness
  // via the trusted system message. Appended text is static; tool calls stay
  // approval-gated. The backend already reserves extra context bytes for it.
  let messages = options.messages;
  if (verificationTool && options.verification) {
    const guidance = '工作区已预配置隔离验证。已批准的修改执行成功后必须调用 run_verification 运行验证；profileId 只能使用：' +
      options.verification.profileIds.join(', ') +
      '。验证失败时读取失败证据，修正代码后重新验证；未运行验证不得声称已验证。';
    const index = messages.findIndex(message => message.role === 'system' && typeof message.content === 'string');
    messages = [...messages];
    if (index >= 0) messages[index] = { ...messages[index], content: (messages[index].content as string) + '\n' + guidance };
    else messages.unshift({ role: 'system', content: guidance });
  }
  try {
    let result = await runAgent({ ...options, messages, tools: verificationTool ? [...options.tools, verificationTool] : options.tools,
      signal: controller.signal, maxToolSteps: Math.min(options.maxToolSteps ?? 40, 40),
      onEvent, approveTool, stopAfterToolResult: event =>
        (event.name === 'run_verification' ? stopError : undefined) ?? options.stopAfterToolResult?.(event) });
    if (deadlineHit) result = { ...result, status: 'failed', error: { code: 'run_timeout', message: 'Run exceeded its active time budget.' } };
    const latest = attempts.at(-1);
    const taskStatus: CoordinatedRunSummary['taskStatus'] = result.status === 'cancelled' ? 'cancelled'
      : latest?.status === 'unknown' || latest?.status === 'environment_unavailable' ? 'unknown'
      : latest?.status === 'stale' || latest?.status === 'passed' && mutationVersion > lastVerifiedMutationVersion ? 'stale'
      : latest?.status === 'failed' ? 'failed'
      : latest?.status === 'passed' ? 'verified' : 'unverified';
    const summary: CoordinatedRunSummary = { agentStatus: result.status, taskStatus,
      changedPaths: [...new Set(changes)], verificationAttempts: attempts.length,
      ...(latest && { latestVerification: { id: latest.id, status: latest.status, exitCode: latest.exitCode,
        fingerprint: latest.fingerprint, logId: latest.logId, truncated: !!latest.truncated } }),
      ...(result.error && { errorCode: result.error.code }) };
    return { result, summary };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
    controller.abort();
  }
}
