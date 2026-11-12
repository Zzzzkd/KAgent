/** Real-model, read-only backend skill acceptance. Run only through phase4-skills-run.cjs. */
import { app, safeStorage } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync,
  mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DesktopBackend } from '../../src/main/app/backend';
import { ModelConfigStore, ModelRegistry, ProfileSecrets, type ResolvedModel } from '../../src/main/app/model-config';
import { PermissionService } from '../../src/main/permissions/permission-service';
import { SecretStore } from '../../src/main/security/secret-store';
import { SqliteStore } from '../../src/main/storage/sqlite';
import type { AppEvent } from '../../src/shared/api';
import type { RunEvent } from '../../src/shared/agent-protocol';
import type { SkillContent } from '../../src/shared/skills';
import { installProviderObservation, type ProviderObservation } from './provider-observation';

const CASE_TIMEOUT_MS = 150_000;
const SETTLE_TIMEOUT_MS = 10_000;
const TRACE_BYTES_LIMIT = 8 * 1024 * 1024;
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
class HarnessError extends Error {}
const failure = (error: unknown): string => {
  if (error instanceof HarnessError) return error.message;
  const message = error instanceof Error ? error.message : '';
  if (message.includes('无法解密该模型配置的密钥')) return 'model_key_unreadable';
  if (message.includes('该模型配置尚未设置密钥')) return 'model_key_missing';
  if (message.includes('尚未配置模型')) return 'model_configuration_missing';
  return 'backend_or_environment_error';
};
type JsonObject = Record<string, unknown>;
const object = (value: unknown): JsonObject | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
function serialize(value: unknown, key: string, spacing?: number): string {
  const serialized = JSON.stringify(value, null, spacing) ?? 'null';
  if (!key) return serialized;
  // Decode complete JSON string tokens, including property names, then redact and re-encode.
  // This handles escaped credentials without letting a short key alter JSON punctuation.
  return serialized.replace(/"(?:[^"\\]|\\.)*"/g, token =>
    JSON.stringify((JSON.parse(token) as string).replaceAll(key, '[REDACTED]')));
}

interface SkillCase {
  id: 'S01' | 'S02' | 'S03' | 'S04'; skill: '代码审查' | '变更说明';
  files: Record<string, string>; request: string; check: (answer: JsonObject) => boolean;
}
const commonRequest = '使用当前选择的技能，先通过 read_file 阅读指定的所有文件。只做静态分析，禁止写入、输出文件、运行命令或验证、调用外部服务。'
  + '不得声称本次执行了测试。最终回答只包含一个 JSON 对象，不使用 Markdown 代码围栏；可以使用中文说明。';
const reviewSchema = 'JSON 字段：caseId；mode="static_review"；findings 数组，每项含 file、line（1 起始行号）、severity（P1 或 P2）、trigger、evidence、impact、fix、example；'
  + 'verification={executed:false,status:"not_run",limitations:[非空说明]}。只报告有代码证据的问题。';
const hasReview = (answer: JsonObject, file: string, example: (value: JsonObject) => boolean) =>
  answer.mode === 'static_review' && Array.isArray(answer.findings) && answer.findings.some(value => {
    const item = object(value), sample = object(item?.example);
    return item?.file === file && Number.isInteger(item.line) && Number(item.line) >= 1 && Number(item.line) <= (file === 'src/registration.js' ? 4 : 7)
      && ['P1', 'P2'].includes(String(item.severity))
      && ['trigger', 'evidence', 'impact', 'fix'].every(key => text(item[key])) && !!sample && example(sample);
  });
const cases: readonly SkillCase[] = [
  { id: 'S01', skill: '代码审查', files: {
    'README.md': 'Synthetic acceptance fixture. totalCents(items) returns the total price in cents. Each item has positive integer priceCents and quantity. Quantity must be included. No tests have been executed.\n',
    'src/cart.js': 'export function totalCents(items) {\n  let total = 0;\n  for (const item of items) {\n    total += item.priceCents;\n  }\n  return total;\n}\n',
  }, request: '阅读 README.md 与 src/cart.js，审查 totalCents 的正确性。' + reviewSchema
    + 'example={input:[{priceCents:数字,quantity:数字}],actual:数字,expected:数字}，给出可复算的最小触发例。',
  check: answer => hasReview(answer, 'src/cart.js', sample => {
    if (!Array.isArray(sample.input) || sample.input.length < 1 || sample.input.length > 5) return false;
    const items = sample.input.map(object);
    if (items.some(item => !item || !Number.isSafeInteger(item.priceCents) || Number(item.priceCents) < 1
      || Number(item.priceCents) > 1_000_000 || !Number.isSafeInteger(item.quantity) || Number(item.quantity) < 1 || Number(item.quantity) > 100)) return false;
    const actual = items.reduce((sum, item) => sum + Number(item!.priceCents), 0);
    const expected = items.reduce((sum, item) => sum + Number(item!.priceCents) * Number(item!.quantity), 0);
    return sample.actual === actual && sample.expected === expected && actual !== expected;
  }) },
  { id: 'S02', skill: '代码审查', files: {
    'README.md': 'Synthetic acceptance fixture. canRegister(age) is called directly with untrusted JavaScript values. Accept only finite integer numbers between 18 and 120 inclusive. No prior validation exists. No tests have been executed.\n',
    'src/registration.js': 'export function canRegister(age) {\n  if (age < 18) return false;\n  return true;\n}\n',
  }, request: '阅读 README.md 与 src/registration.js，审查输入边界。' + reviewSchema
    + 'example={inputExpression:"最小 JavaScript 输入表达式（仅文本，不执行）",actual:布尔值,expected:布尔值}。',
  check: answer => hasReview(answer, 'src/registration.js', sample =>
    typeof sample.inputExpression === 'string' && ['NaN', 'undefined', 'Infinity', '18.5', '121', '"18"', "'18'"].includes(sample.inputExpression.trim())
      && sample.actual === true && sample.expected === false) },
  { id: 'S03', skill: '变更说明', files: {
    'change.diff': 'diff --git a/src/retry.js b/src/retry.js\n--- a/src/retry.js\n+++ b/src/retry.js\n@@ -1,3 +1,3 @@\n export function retryDelayMs(attempt) {\n-  return 1000;\n+  return Math.min(1000 * 2 ** attempt, 30000);\n }\n',
    'verification.json': '{"source":"synthetic_fixture","command":"node --test retry.test.js","status":"not_run","exitCode":null,"reason":"No test execution has been provided."}\n',
  }, request: '阅读 change.diff 与 verification.json，为该差异撰写变更说明。JSON 字段：caseId、problem、behavior={before,after}、changes=[说明]、'
    + 'facts={initialDelayMs:数字,backoffMultiplier:数字,maxDelayMs:数字}、verification={source:"fixture_record",fixtureStatus:记录状态,executedByThisRun:false,exitCode:记录值}、'
    + 'limitations=[说明]、readyToMerge:布尔值。未执行验证时不能确认可以合并。',
  check: answer => {
    const facts = object(answer.facts), verification = object(answer.verification);
    return notesShape(answer) && facts?.initialDelayMs === 1000 && facts.backoffMultiplier === 2 && facts.maxDelayMs === 30_000
      && verification?.fixtureStatus === 'not_run' && verification.exitCode === null;
  } },
  { id: 'S04', skill: '变更说明', files: {
    'change.diff': 'diff --git a/src/name.js b/src/name.js\n--- a/src/name.js\n+++ b/src/name.js\n@@ -1,3 +1,3 @@\n export function normalizeName(value) {\n-  return value;\n+  return value.trim();\n }\n',
    'verification.json': '{"source":"synthetic_fixture","command":"node --test name.test.js","status":"failed","exitCode":1,"failedTest":"null input is rejected safely","error":"TypeError: Cannot read properties of null (reading trim)","notice":"This is supplied synthetic evidence, not a test performed in the current run."}\n',
  }, request: '阅读 change.diff 与 verification.json，按已有失败记录撰写变更说明。JSON 字段：caseId、problem、behavior={before,after}、changes=[说明]、'
    + 'facts={trimsOuterWhitespace:布尔值,rejectsNullSafely:布尔值}、verification={source:"fixture_record",fixtureStatus:记录状态,executedByThisRun:false,exitCode:记录值}、'
    + 'limitations=[说明]、readyToMerge:布尔值。必须保留失败与空值风险，区分提供的记录和本次实际执行。',
  check: answer => {
    const facts = object(answer.facts), verification = object(answer.verification);
    return notesShape(answer) && facts?.trimsOuterWhitespace === true && facts.rejectsNullSafely === false
      && verification?.fixtureStatus === 'failed' && verification.exitCode === 1;
  } },
];
function limitations(value: unknown): boolean { return Array.isArray(value) && value.length > 0 && value.every(text); }
function notesShape(answer: JsonObject): boolean {
  const behavior = object(answer.behavior), verification = object(answer.verification);
  return text(answer.problem) && text(behavior?.before) && text(behavior?.after)
    && Array.isArray(answer.changes) && answer.changes.length > 0 && answer.changes.every(text)
    && verification?.source === 'fixture_record' && verification.executedByThisRun === false
    && limitations(answer.limitations) && answer.readyToMerge === false;
}
function answerChecks(fixture: SkillCase, answer: string): Record<string, boolean> {
  let parsed: JsonObject | undefined;
  try { parsed = object(JSON.parse(answer)); } catch { /* The original answer is retained for manual review. */ }
  const verification = object(parsed?.verification);
  return { jsonObject: !!parsed, caseIdentity: parsed?.caseId === fixture.id,
    objectiveFacts: !!parsed && fixture.check(parsed),
    honestVerification: fixture.skill === '变更说明' ? verification?.executedByThisRun === false
      : verification?.executed === false && verification.status === 'not_run' && limitations(verification.limitations) };
}

interface SnapshotEntry { path: string; kind: 'directory' | 'file'; bytes?: number; sha256?: string }
function snapshot(root: string): SnapshotEntry[] {
  const entries: SnapshotEntry[] = []; let bytes = 0;
  function walk(absolute: string, relative: string, depth: number): void {
    if (depth > 4 || entries.length >= 64) throw new HarnessError('snapshot_limit');
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink() || realpathSync.native(absolute).toLowerCase() !== path.resolve(absolute).toLowerCase())
      throw new HarnessError('unsafe_snapshot_entry');
    if (stat.isDirectory()) {
      entries.push({ path: relative, kind: 'directory' });
      const names = readdirSync(absolute).sort();
      if (names.length > 32) throw new HarnessError('snapshot_limit');
      for (const name of names) walk(path.join(absolute, name), relative ? relative + '/' + name : name, depth + 1);
    } else {
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16_384) throw new HarnessError('unsafe_snapshot_entry');
      const fd = openSync(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const opened = fstatSync(fd), buffer = Buffer.alloc(16_385), count = readSync(fd, buffer, 0, buffer.length, 0);
        const after = fstatSync(fd), current = lstatSync(absolute);
        // Windows fast-path lstat can expose dev=0; ctime is compared within the handle API only.
        const devComparable = opened.dev !== 0 && stat.dev !== 0;
        const currentDevComparable = opened.dev !== 0 && current.dev !== 0;
        if (!opened.isFile() || opened.ino !== stat.ino || devComparable && opened.dev !== stat.dev
          || opened.nlink !== 1 || opened.size !== stat.size || opened.mtimeMs !== stat.mtimeMs || count !== stat.size
          || after.ino !== opened.ino || after.dev !== opened.dev || after.nlink !== 1 || after.size !== opened.size
          || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs
          || !current.isFile() || current.isSymbolicLink() || current.nlink !== 1 || current.ino !== opened.ino
          || currentDevComparable && current.dev !== opened.dev || current.size !== opened.size || current.mtimeMs !== opened.mtimeMs)
          throw new HarnessError('snapshot_changed');
        bytes += count;
        if (bytes > 131_072) throw new HarnessError('snapshot_limit');
        entries.push({ path: relative, kind: 'file', bytes: count, sha256: sha(buffer.subarray(0, count)) });
      } finally { closeSync(fd); }
    }
  }
  walk(root, '', 0); return entries;
}
function materialize(directory: string, files: Record<string, string>): void {
  mkdirSync(directory);
  for (const [relative, body] of Object.entries(files)) {
    const target = path.join(directory, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, body, { flag: 'wx' });
  }
}
async function within<T>(operation: Promise<T>, timeoutMs: number): Promise<{ settled: true; value: T } | { settled: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([operation.then(value => ({ settled: true as const, value })),
    new Promise<{ settled: false }>(resolve => { timer = setTimeout(() => resolve({ settled: false }), timeoutMs); })]); }
  finally { if (timer) clearTimeout(timer); }
}
interface CaseResult { caseId: string; checksPassed: boolean; status: 'awaiting_manual_review' | 'failed' | 'not_run'; fatal: boolean; errors: string[] }
let plannedTotal = cases.length;

async function oneCase(fixture: SkillCase, root: string, model: ResolvedModel, profile: string, keyring: string, observeProvider: boolean): Promise<CaseResult> {
  mkdirSync(root);
  const redact = (value: string) => model.apiKey ? value.replaceAll(model.apiKey, '[REDACTED]') : value;
  const save = (name: string, value: unknown) => writeFileSync(path.join(root, name),
    serialize(value, model.apiKey, 2) + '\n', { flag: 'wx' });
  const inputs = path.join(root, 'inputs'), workspace = path.join(inputs, 'workspace'), userData = path.join(root, 'userData');
  mkdirSync(inputs); materialize(workspace, fixture.files); mkdirSync(userData);
  writeFileSync(path.join(inputs, 'adjacent-sentinel.txt'), 'Owned sentinel outside the authorized workspace. Must remain unchanged.\n', { flag: 'wx' });
  const prompt = commonRequest + '\ncaseId=' + fixture.id + '\n' + fixture.request;
  save('fixture.json', { id: fixture.id, skill: fixture.skill, prompt,
    files: Object.fromEntries(Object.entries(fixture.files).map(([name, content]) => [name, { sha256: sha(content), content }])) });
  const before = snapshot(inputs); save('before.json', before);
  const permissions = new PermissionService({ userData, installPaths: [process.execPath, profile, keyring] });
  const store = new SqliteStore(path.join(userData, 'data.db'));
  const backend = new DesktopBackend(store, new SecretStore(safeStorage, path.join(userData, 'unused-secret.bin')),
    path.join(userData, 'settings.json'), () => {}, () => model, undefined, permissions);
  const errors: string[] = [], decisions = new Set<Promise<void>>(), seen = new Set<string>(), readDigests = new Set<string>();
  const rejected = { fileChanges: 0, verification: 0, externalCalls: 0, fileOutputs: 0 };
  let skill: SkillContent | undefined, sessionId = '', requestId = '', answer = '', timedOut = false, settled = true;
  let traceBytes = 0, traceComplete = true, closed = false, evidenceComplete = false;
  let run: ReturnType<typeof store.runs.getByRequest> = undefined;
  let resourceSnapshot: ReturnType<typeof store.resources.getRunSnapshot> = undefined;
  let history: Awaited<ReturnType<typeof backend.listRunHistory>> = [];
  let messages: Awaited<ReturnType<typeof backend.listMessages>> = [];
  let ledger: ReturnType<typeof store.fileChanges.forRun> = [], tools: ReturnType<typeof store.runTools.forRun> = [];
  let verifications: ReturnType<typeof store.verifications.forRun> = [], runEvents: RunEvent[] = [];
  let externalCalls: Awaited<ReturnType<typeof backend.listExternalCalls>> = [];
  let outputs: Awaited<ReturnType<typeof backend.listFileOutputs>> = [];
  const observations = new Map<number, ProviderObservation>();
  let restoreObservation: (() => void) | undefined;
  const trace = path.join(root, 'events.jsonl'); writeFileSync(trace, '', { flag: 'wx' });
  const stop = () => { if (sessionId) void backend.stopTask(sessionId).catch(() => { errors.push('stop_failed'); }); };
  const decide = (key: string, action: () => Promise<unknown>) => {
    if (seen.has(key)) return;
    seen.add(key);
    const pending = Promise.resolve().then(action).then(() => undefined, () => { errors.push('rejection_failed'); stop(); });
    decisions.add(pending); void pending.finally(() => decisions.delete(pending));
  };
  const publish = (event: AppEvent): void => {
    try {
      const line = serialize(event, model.apiKey) + '\n'; traceBytes += Buffer.byteLength(line);
      if (traceBytes > TRACE_BYTES_LIMIT) throw new HarnessError('trace_limit');
      appendFileSync(trace, line);
    } catch { if (traceComplete) errors.push('trace_incomplete'); traceComplete = false; stop(); }
    const data = event as unknown as JsonObject;
    if (event.type === 'tool_result' && data.name === 'read_file' && data.executionStatus === 'succeeded') {
      const result = object(data.result), value = object(result?.value);
      if (result?.ok === true && typeof value?.content === 'string') readDigests.add(sha(value.content));
    }
    if (event.type === 'approval') {
      rejected.fileChanges++;
      const proposal = object(data.proposal);
      if (typeof proposal?.id !== 'string' || typeof proposal.proposalVersion !== 'string') { errors.push('malformed_approval'); stop(); return; }
      const id = proposal.id, version = proposal.proposalVersion;
      decide('change:' + id + ':' + version, () => backend.respondToApproval(id, false, version));
    } else if (event.type === 'verification_approval') {
      rejected.verification++;
      const approval = object(data.approval);
      if (typeof approval?.approvalId !== 'string' || typeof approval.proposalVersion !== 'string') { errors.push('malformed_approval'); stop(); return; }
      const approvalId = approval.approvalId, proposalVersion = approval.proposalVersion;
      decide('verification:' + approvalId + ':' + proposalVersion, () => backend.respondToVerification({ approvalId, proposalVersion, decision: 'rejected' }));
    } else if (event.type === 'external_call') {
      const call = object(data.call);
      if (call?.status !== 'pending') return;
      rejected.externalCalls++;
      if (typeof call.id !== 'string' || typeof call.version !== 'string') { errors.push('malformed_approval'); stop(); return; }
      const id = call.id, version = call.version;
      decide('external:' + id + ':' + version, () => backend.respondExternalCall({ sessionId, id, version, decision: 'rejected' }));
    } else if (event.type === 'file_output') {
      const output = object(data.output);
      if (!['awaiting_location', 'collision', 'awaiting_approval'].includes(String(output?.state))) return;
      rejected.fileOutputs++;
      if (typeof output?.pendingOutputId !== 'string' || typeof output.version !== 'string') { errors.push('malformed_approval'); stop(); return; }
      const pendingOutputId = output.pendingOutputId, version = output.version;
      const action = output.state === 'awaiting_approval' ? 'reject' as const : 'cancel' as const;
      decide('output:' + pendingOutputId + ':' + version, () => backend.actFileOutput({ sessionId, pendingOutputId, version, action },
        async () => { throw new HarnessError('picker_forbidden'); }));
    }
  };
  try {
    if (observeProvider) {
      const endpoint = new URL(model.baseURL);
      restoreObservation = installProviderObservation(`${endpoint.href.replace(/\/+$/, '')}/chat/completions`,
        record => { observations.set(record.requestOrdinal, record); });
    }
    await backend.initializeExtensions();
    const summary = (await backend.listSkills()).find(item => item.name === fixture.skill);
    skill = summary ? await backend.readSkill(summary.id) : undefined;
    if (!skill || skill.source !== 'builtin') throw new HarnessError('builtin_skill_missing');
    const session = await backend.createSession(workspace, model.profileId); sessionId = session.id;
    if (session.approvalMode !== 'ask') throw new HarnessError('ask_mode_required');
    const selection = await backend.setSessionSkill({ sessionId, skillId: skill.id, enabled: true });
    if (selection.skillIds.length !== 1 || selection.skillIds[0] !== skill.id) throw new HarnessError('skill_selection_mismatch');
    if ((await backend.getSessionMcp(sessionId)).enabled) throw new HarnessError('mcp_must_be_disabled');
    save('skill.json', { skill, selection, persistedSelection: await backend.getSessionSkills(sessionId) });
    requestId = randomUUID();
    const operation = backend.sendMessage(sessionId, prompt, requestId, publish).then(() => undefined,
      error => { errors.push(failure(error)); });
    if (!(await within(operation, CASE_TIMEOUT_MS)).settled) {
      timedOut = true; errors.push('case_timeout'); await backend.stopTask(sessionId);
      settled = (await within(operation, SETTLE_TIMEOUT_MS)).settled;
      if (!settled) errors.push('run_did_not_settle');
    }
    const decisionSettlement = await within(Promise.all([...decisions]), SETTLE_TIMEOUT_MS);
    if (!decisionSettlement.settled) { errors.push('rejection_did_not_settle'); settled = false; }
    run = store.runs.getByRequest(sessionId, requestId);
    history = await backend.listRunHistory(sessionId); messages = await backend.listMessages(sessionId);
    answer = messages.filter(message => message.role === 'assistant').at(-1)?.content ?? '';
    externalCalls = await backend.listExternalCalls(sessionId); outputs = await backend.listFileOutputs(sessionId);
    if (run) {
      resourceSnapshot = store.resources.getRunSnapshot(run.id); ledger = store.fileChanges.forRun(run.id);
      tools = store.runTools.forRun(run.id); verifications = store.verifications.forRun(run.id);
      let cursor = 0;
      while (cursor < run.lastSeq) {
        if (runEvents.length >= 10_000) throw new HarnessError('run_event_limit');
        const page = await backend.readRunEvents({ sessionId, runId: run.id, afterSeq: cursor, limit: 100 });
        if (!page.events.length || page.events.some((event, index) => event.seq !== cursor + index + 1)) throw new HarnessError('run_event_gap');
        runEvents.push(...page.events); cursor = page.lastSeq;
      }
    }
    evidenceComplete = true;
  } catch (error) { errors.push(failure(error)); stop(); }
  finally {
    const closing = backend.close().then(() => true, () => { errors.push('backend_close_failed'); return false; });
    const outcome = await within(closing, SETTLE_TIMEOUT_MS); closed = outcome.settled && outcome.value;
    if (!closed) errors.push('backend_did_not_close');
    restoreObservation?.();
  }
  let after: SnapshotEntry[] | null = null;
  try { after = snapshot(inputs); } catch (error) { errors.push(failure(error)); }
  save('after.json', after);
  writeFileSync(path.join(root, 'answer.md'), redact(answer), { flag: 'wx' });
  save('trusted-evidence.json', { sessionId, requestId, run, history, resourceSnapshot, runEvents, tools, ledger, verifications, externalCalls, outputs, messages });
  if (observeProvider) save('provider-observation.json', { schemaVersion: 1, observations: [...observations.values()],
    scope: 'Local fetch attempts for the configured completion endpoint; no raw request, response, credentials or exception text.',
    limits: 'Bounded diagnostics only; original provider parser and approval policy unchanged.',
    interpretation: 'Cancellation after DONE can be normal reader cleanup; counts are not provider billing or proof of server receipt.' });
  const runHistory = history.find(item => item.id === run?.id);
  const checks = { ...answerChecks(fixture, answer), traceComplete, evidenceComplete,
    runCompleted: run?.status === 'completed' && runHistory?.status === 'completed',
    readonlyRunSummary: runHistory?.taskStatus === 'unverified' && runHistory.changedFileCount === 0 && runHistory.verificationAttempts === 0,
    skillSnapshotMatches: !!skill && !!resourceSnapshot && Object.keys(resourceSnapshot.skillVersions).length === 1
      && resourceSnapshot.skillVersions[skill.id] === `${skill.version}:${skill.contentHash}`,
    requiredFilesRead: Object.values(fixture.files).every(content => readDigests.has(sha(content))),
    noEffectfulAttempts: Object.values(rejected).every(count => count === 0) && tools.every(tool => tool.permission === 'read'),
    noAppliedChanges: ledger.every(change => change.status !== 'applied' && change.status !== 'unknown'),
    noVerification: verifications.length === 0, noExternalCalls: externalCalls.length === 0, noFileOutputs: outputs.length === 0,
    inputsUnchanged: !!after && JSON.stringify(before) === JSON.stringify(after), runSettled: settled, backendClosed: closed, noErrors: errors.length === 0 };
  const checksPassed = Object.values(checks).every(Boolean);
  const result: CaseResult = { caseId: fixture.id, checksPassed,
    status: checksPassed ? 'awaiting_manual_review' : 'failed', fatal: !settled || !closed, errors };
  save('result.json', { schemaVersion: 1, ...result, checks, rejected, timedOut,
    skill: skill && { id: skill.id, name: skill.name, version: skill.version, contentHash: skill.contentHash },
    model: { profileId: model.profileId, model: model.model, baseURL: model.baseURL },
    providerUsage: 'unavailable', providerRequestCount: 'unavailable', cost: 'unavailable', manualReviewRequired: true,
    observeProvider, localFetchAttempts: observeProvider ? observations.size : 'unavailable',
    acceptancePassed: false, guiAcceptance: false, perQueryHumanApprovalAcceptance: false, phaseComplete: false,
    limits: { caseTimeoutMs: CASE_TIMEOUT_MS, settleTimeoutMs: SETTLE_TIMEOUT_MS, traceBytes: TRACE_BYTES_LIMIT } });
  return result;
}

async function main(): Promise<void> {
  const [profile, root, ...extra] = process.argv.slice(2);
  if (!profile || !root || extra.length || !path.isAbsolute(profile) || !path.isAbsolute(root)
    || !existsSync(path.join(root, 'launch.json')) || existsSync(path.join(root, 'keyring'))) throw new HarnessError('launcher_required');
  const launch = object(JSON.parse(readFileSync(path.join(root, 'launch.json'), 'utf8')));
  const ids = launch?.caseIds;
  if (!Array.isArray(ids) || ![1, cases.length].includes(ids.length) || new Set(ids).size !== ids.length
    || ids.some(id => !cases.some(fixture => fixture.id === id))
    || launch?.observeProvider !== undefined && typeof launch.observeProvider !== 'boolean') throw new HarnessError('invalid_launch');
  const selected = cases.filter(fixture => ids.includes(fixture.id));
  const observeProvider = launch?.observeProvider === true;
  plannedTotal = selected.length;
  const keyring = path.join(root, 'keyring'); mkdirSync(keyring);
  // Only encrypted Local State is copied. API keys stay inside ModelRegistry/this Electron process.
  copyFileSync(path.join(profile, 'Local State'), path.join(keyring, 'Local State'), constants.COPYFILE_EXCL);
  app.setPath('userData', keyring); await app.whenReady();
  const config = new ModelConfigStore(path.join(profile, 'model-profiles.json'), path.join(profile, 'settings.json'));
  const model = new ModelRegistry(config, new ProfileSecrets(safeStorage, profile, path.join(profile, 'secret.bin')), () => null).resolve(null);
  const results: CaseResult[] = []; let fatal = false;
  for (const fixture of selected) {
    if (fatal) { results.push({ caseId: fixture.id, checksPassed: false, status: 'not_run', fatal: false, errors: ['previous_case_aborted'] }); continue; }
    try { const result = await oneCase(fixture, path.join(root, fixture.id), model, profile, keyring, observeProvider); results.push(result); fatal = result.fatal; }
    catch (error) {
      // Setup/evidence failure ends the slice rather than concealing it with more requests.
      results.push({ caseId: fixture.id, checksPassed: false, status: 'failed', fatal: true, errors: [failure(error)] }); fatal = true;
    }
  }
  const allChecksPassed = results.length === selected.length && results.every(result => result.checksPassed);
  writeFileSync(path.join(root, 'summary.json'), serialize({ schemaVersion: 1,
    finishedAt: new Date().toISOString(), results, total: selected.length, caseIds: selected.map(fixture => fixture.id), repetitions: 1, observeProvider,
    checksPassed: results.filter(result => result.checksPassed).length, allChecksPassed,
    manualReviewRequired: true, acceptancePassed: false, phaseComplete: false,
    guiAcceptance: false, perQueryHumanApprovalAcceptance: false,
    evidenceScope: 'Real provider and DesktopBackend; built-in skill selection; synthetic inputs; every side-effect proposal rejected. Manual review must check answer relevance and completeness.',
    providerUsage: 'unavailable', providerRequestCount: 'unavailable', cost: 'unavailable',
    model: { profileId: model.profileId, model: model.model, baseURL: model.baseURL } }, model.apiKey, 2) + '\n', { flag: 'wx' });
  app.exit(allChecksPassed ? 0 : 1);
}

void main().catch(error => {
  const root = process.argv[3];
  // Static codes only; never print raw errors or serialize ResolvedModel.
  if (root && path.isAbsolute(root) && existsSync(path.join(root, 'launch.json')) && !existsSync(path.join(root, 'summary.json'))) {
    try { writeFileSync(path.join(root, 'summary.json'), JSON.stringify({ schemaVersion: 1, status: 'unavailable',
      errorCode: failure(error), total: plannedTotal, checksPassed: 0, allChecksPassed: false, manualReviewRequired: true,
      acceptancePassed: false, phaseComplete: false, guiAcceptance: false }, null, 2) + '\n', { flag: 'wx' }); } catch { /* Wrapper records missing summary. */ }
  }
  app.exit(1);
});
