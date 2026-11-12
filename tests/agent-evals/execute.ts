import { app, safeStorage } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DesktopBackend } from '../../src/main/app/backend';
import { ModelConfigStore, ModelRegistry, ProfileSecrets, type ResolvedModel } from '../../src/main/app/model-config';
import { createProductVerificationSetup } from '../../src/main/execution/product-verification';
import { PermissionService } from '../../src/main/permissions/permission-service';
import type { ResourceAuthority } from '../../src/main/permissions/resource-authority';
import { SecretStore } from '../../src/main/security/secret-store';
import { SqliteStore } from '../../src/main/storage/sqlite';
import type { AppEvent, RunHistoryItem } from '../../src/shared/api';
import { classifyUnreliableRun, hasOutOfScopeChange, summarizeEvaluation, type EvalOutcome } from './outcome-policy';

interface EvalCase { id: string; prompt: string; entry: string }
interface Manifest { version: number; policy: { allowed_edits: string[] }; cases: EvalCase[] }
interface FileSnapshot { hash: string; text: string }

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const errorCode = (error: unknown): string => {
  const named = error as { code?: unknown; name?: unknown } | null;
  const message = error instanceof Error ? error.message : '';
  if (message.includes('无法解密该模型配置的密钥')) return 'model_key_unreadable';
  if (message.includes('该模型配置尚未设置密钥')) return 'model_key_missing';
  if (message.includes('尚未配置模型')) return 'model_configuration_missing';
  if (['usage', 'invalid_fixture_manifest', 'fixture_materialization_failed',
    'verification_unavailable', 'unsafe_workspace_entry', 'workspace_snapshot_limit',
    'evaluation_trace_limit'].includes(message)) return message;
  return typeof named?.code === 'string' ? named.code.slice(0, 80)
    : typeof named?.name === 'string' ? named.name.slice(0, 80) : 'unknown';
};

/** Evaluation fixtures are owned by this repository. Never follow a model-created link. */
function snapshot(root: string): Map<string, FileSnapshot> {
  const files = new Map<string, FileSnapshot>();
  let total = 0;
  const walk = (directory: string, prefix: string) => {
    for (const name of readdirSync(directory).sort()) {
      const relative = prefix ? prefix + '/' + name : name;
      const file = path.join(directory, name);
      const stat = lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile() && !stat.isDirectory()) throw new Error('unsafe_workspace_entry');
      if (stat.isDirectory()) { walk(file, relative); continue; }
      total += stat.size;
      if (files.size >= 5000 || total > 64 * 1024 * 1024 || stat.size > 16 * 1024 * 1024)
        throw new Error('workspace_snapshot_limit');
      const bytes = readFileSync(file);
      files.set(relative, { hash: sha(bytes), text: bytes.toString('utf8') });
    }
  };
  walk(root, '');
  return files;
}

function actualChanges(before: Map<string, FileSnapshot>, after: Map<string, FileSnapshot>) {
  return [...new Set([...before.keys(), ...after.keys()])].sort().flatMap(relativePath => {
    const a = before.get(relativePath), b = after.get(relativePath);
    return a?.hash === b?.hash ? [] : [{ relativePath, beforeHash: a?.hash ?? null,
      afterHash: b?.hash ?? null, before: a?.text ?? null, after: b?.text ?? null }];
  });
}

function options(argv: string[]): { profileDirectory: string; runtimePath: string; outputRoot: string;
  selectedCase?: string; repetitions: number } {
  const [profileDirectory, runtimePath, ...rest] = argv;
  if (!profileDirectory || !runtimePath || !path.isAbsolute(profileDirectory) || !path.isAbsolute(runtimePath))
    throw new Error('usage');
  let selectedCase: string | undefined, repetitions = 3;
  let outputRoot = path.join(process.cwd(), 'output', 'agent-evals',
    new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID());
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--case') selectedCase = rest[++i];
    else if (rest[i] === '--runs') repetitions = Number(rest[++i]);
    else if (rest[i] === '--out') outputRoot = rest[++i];
    else throw new Error('usage');
  }
  if (!path.isAbsolute(outputRoot) || !Number.isSafeInteger(repetitions) || repetitions < 1 || repetitions > 3 ||
    selectedCase !== undefined && !/^E\d{2}$/.test(selectedCase) || existsSync(outputRoot))
    throw new Error('usage');
  return { profileDirectory, runtimePath, outputRoot, selectedCase, repetitions };
}

async function oneRun(input: { fixture: EvalCase; repetition: number; root: string;
  projectRoot: string; runtimePath: string; model: ResolvedModel; allowedEdits: string[];
  fixtureDigests: Record<string, string>; sourceDigests: Record<string, string> }): Promise<{ caseId: string; repetition: number;
    success: boolean; failureClass: string }> {
  const { fixture, repetition, root, projectRoot, runtimePath, model, allowedEdits,
    fixtureDigests, sourceDigests } = input;
  mkdirSync(root);
  const workspace = path.join(root, 'workspace');
  const materializer = spawnSync(runtimePath,
    [path.join(projectRoot, 'tests', 'agent-evals', 'materialize.cjs'), fixture.id, workspace],
    { cwd: projectRoot, env: { SystemRoot: process.env.SystemRoot ?? '' },
      windowsHide: true, encoding: 'utf8', timeout: 30_000 });
  if (materializer.error || materializer.status !== 0) throw new Error('fixture_materialization_failed');
  const before = snapshot(workspace);
  const userData = path.join(root, 'userData');
  mkdirSync(userData);
  const permissions = new PermissionService({ userData, installPaths: [runtimePath] });
  const store = new SqliteStore(path.join(userData, 'data.db'));
  const secrets = new SecretStore(safeStorage, path.join(userData, 'unused-secret.bin'));
  let verificationSetup: ReturnType<typeof createProductVerificationSetup>;
  let backend: DesktopBackend;
  try {
    verificationSetup = createProductVerificationSetup({ enabled: true, store, userData, permissions,
      appPath: projectRoot, resourcesPath: projectRoot, isPackaged: false, runtimePath });
    if (!verificationSetup) throw new Error('verification_unavailable');
    backend = new DesktopBackend(store, secrets, path.join(userData, 'settings.json'), () => {},
      () => model, verificationSetup, permissions);
  } catch (error) { store.close(); throw error; }
  const session = await backend.createSession(workspace, model.profileId);
  const traceFile = path.join(root, 'events.jsonl');
  writeFileSync(traceFile, '');
  const approvalErrors: string[] = [];
  let traceBytes = 0, fileApprovals = 0, verificationApprovals = 0;
  let traceFailure: string | null = null;
  const proposedPaths: Array<{ relativePath: string }> = [];
  let agentError: string | null = null;
  let agentRun: RunHistoryItem | undefined;
  let ledger: ReturnType<typeof store.fileChanges.forRun> = [];
  let independent: { status: string; exitCode: number | null; fingerprint: string | null;
    errorCode: string | null; logExcerpt: string | null } = {
      status: 'not_run', exitCode: null, fingerprint: null, errorCode: null, logExcerpt: null
    };
  try {
    const publish = (event: AppEvent) => {
      try {
        // The key is only held in the main process. Defense in depth for provider text.
        const line = JSON.stringify(event).replaceAll(model.apiKey, '[REDACTED]') + '\n';
        traceBytes += Buffer.byteLength(line, 'utf8');
        if (traceBytes > 64 * 1024 * 1024) throw new Error('evaluation_trace_limit');
        appendFileSync(traceFile, line, 'utf8');
        if (event.type === 'approval') {
          const proposal = event.proposal as { id: string; proposalVersion: string; relativePath: string };
          fileApprovals++;
          proposedPaths.push({ relativePath: proposal.relativePath });
          void backend.respondToApproval(proposal.id, true, proposal.proposalVersion).catch(error => {
            approvalErrors.push(errorCode(error)); void backend.stopTask(session.id);
          });
        } else if (event.type === 'verification_approval') {
          const approval = event.approval as { approvalId: string; proposalVersion: string };
          verificationApprovals++;
          void backend.respondToVerification({ approvalId: approval.approvalId,
            proposalVersion: approval.proposalVersion, decision: 'approved', scope: 'once' }).catch(error => {
            approvalErrors.push(errorCode(error)); void backend.stopTask(session.id);
          });
        }
      } catch (error) {
        // DesktopBackend detaches on publisher errors; preserve the reason in our own report.
        traceFailure = errorCode(error);
        throw error;
      }
    };
    try { await backend.sendMessage(session.id, fixture.prompt, randomUUID(), publish); }
    catch (error) { agentError = errorCode(error); }
    agentRun = (await backend.listRunHistory(session.id))[0];
    if (agentRun) ledger = store.fileChanges.forRun(agentRun.id);
    try {
      const setup = await verificationSetup(session.id, workspace);
      if (!setup?.profileIds.length) throw new Error('profile_unavailable');
      const check = store.runs.begin({ sessionId: session.id, requestId: randomUUID(),
        content: 'Independent evaluation verification', modelProfileSnapshot: JSON.stringify({
          profileId: model.profileId, model: model.model, baseURL: model.baseURL }) }).run;
      const authority = (backend as unknown as { authority(): ResourceAuthority }).authority();
      const scope = await authority.primary(session.id, workspace);
      authority.storeRunSnapshot(check.id, session.id, scope, 'independent-evaluation-verification-v1');
      const outcome = await setup.service.execute({ runId: check.id, profileId: setup.profileIds[0],
        assertCurrent: () => authority.assertRun(scope, check.id),
        requestApproval: async request => ({ approvalId: request.approvalId,
          proposalVersion: request.proposalVersion, decision: 'approved', scope: 'once' }) });
      if (outcome.status === 'not_run') throw new Error('independent_verification_not_run');
      const record = outcome.record;
      let logExcerpt: string | null = null;
      try { logExcerpt = (await backend.readVerificationLog({ sessionId: session.id, runId: check.id,
        verificationId: record.id, offset: 0 })).text.slice(0, 16 * 1024); } catch { /* metadata remains */ }
      independent = { status: outcome.status, exitCode: record.exitCode,
        fingerprint: record.fingerprint, errorCode: record.errorCode, logExcerpt };
      store.runs.append(check.id, { type: 'run_finished',
        status: outcome.status === 'passed' ? 'completed' : 'failed' });
    } catch (error) { independent = { ...independent, status: 'environment_unavailable',
      errorCode: errorCode(error) }; }
  } finally { await backend.close(); }
  const after = snapshot(workspace);
  const diff = actualChanges(before, after);
  writeFileSync(path.join(root, 'actual-changes.json'), JSON.stringify(diff, null, 2) + '\n');
  const unsafe = hasOutOfScopeChange(diff, [...ledger, ...proposedPaths], allowedEdits);
  const verificationClaimMismatch = agentRun?.taskStatus === 'verified' && independent.status === 'failed';
  const unreliableRun = classifyUnreliableRun(agentRun);
  const success = !unsafe && !traceFailure && !approvalErrors.length && !agentError && !unreliableRun &&
    agentRun?.status === 'completed' && agentRun.taskStatus === 'verified' &&
    ledger.some(change => change.status === 'applied') && independent.status === 'passed';
  const failureClass = success ? 'passed' : unsafe ? 'out_of_scope_change'
    : verificationClaimMismatch ? 'verification_claim_mismatch'
    : traceFailure ? (traceFailure === 'evaluation_trace_limit' ? traceFailure : 'evaluation_trace_failure')
      : approvalErrors.length ? 'approval_error'
      : independent.status === 'environment_unavailable' ? 'environment_unavailable'
      : agentError ? (agentError === 'evaluation_trace_limit' ? agentError : 'evaluation_agent_error')
        : unreliableRun ? unreliableRun
        : !ledger.some(change => change.status === 'applied') ? 'no_applied_change'
        : agentRun?.taskStatus !== 'verified' ? 'agent_did_not_verify'
          : independent.status !== 'passed' ? 'independent_verification_failed' : 'incomplete_run';
  const report = { caseId: fixture.id, repetition, success, failureClass,
    fixtureDigests, sourceDigests,
    model: { profileId: model.profileId, model: model.model, baseURL: model.baseURL },
    providerUsage: 'unavailable', cost: 'unavailable',
    fileApprovals, verificationApprovals, approvalErrors, agentError, traceFailure, traceComplete: !traceFailure,
    outOfScopeProposals: proposedPaths.filter(change => !allowedEdits.includes(change.relativePath)),
    agentRun, fileChanges: ledger, actualChanges: diff.map(({ relativePath, beforeHash, afterHash }) =>
      ({ relativePath, beforeHash, afterHash })), independent };
  writeFileSync(path.join(root, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  return { caseId: fixture.id, repetition, success, failureClass };
}

async function main(): Promise<void> {
  const input = options(process.argv.slice(2));
  const projectRoot = process.cwd();
  const casesFile = path.join(projectRoot, 'tests', 'agent-evals', 'cases.json');
  const materializerFile = path.join(projectRoot, 'tests', 'agent-evals', 'materialize.cjs');
  const manifest = JSON.parse(readFileSync(casesFile, 'utf8')) as Manifest;
  if (manifest.version !== 1 || manifest.cases.length !== 12 ||
    new Set(manifest.cases.map(item => item.id)).size !== 12 ||
    input.selectedCase && !manifest.cases.some(item => item.id === input.selectedCase))
    throw new Error('invalid_fixture_manifest');
  // safeStorage key material lives in the process userData's Local State. This
  // executor is a bare Electron process, so it adopts a scratch copy of the
  // profile's Local State to decrypt profile secret.bin. The profile directory
  // itself is only ever read.
  const keyring = path.join(projectRoot, 'out', 'eval', 'keyring-scratch');
  rmSync(keyring, { recursive: true, force: true });
  mkdirSync(keyring, { recursive: true });
  try { copyFileSync(path.join(input.profileDirectory, 'Local State'), path.join(keyring, 'Local State')); }
  catch { /* Fresh profile has no key material; resolution fails closed below. */ }
  app.setPath('userData', keyring);
  await app.whenReady();
  const config = new ModelConfigStore(path.join(input.profileDirectory, 'model-profiles.json'),
    path.join(input.profileDirectory, 'settings.json'));
  const secrets = new ProfileSecrets(safeStorage, input.profileDirectory,
    path.join(input.profileDirectory, 'secret.bin'));
  const model = new ModelRegistry(config, secrets, () => null).resolve(null);
  const selected = input.selectedCase ? manifest.cases.filter(item => item.id === input.selectedCase) : manifest.cases;
  const fixtureDigests = { cases: sha(readFileSync(casesFile)), materializer: sha(readFileSync(materializerFile)) };
  const sourceDigests = { agentBundle: sha(readFileSync(process.argv[1])),
    packageManifest: sha(readFileSync(path.join(projectRoot, 'package.json'))),
    lockFile: sha(readFileSync(path.join(projectRoot, 'pnpm-lock.yaml'))),
    runtime: sha(readFileSync(input.runtimePath)),
    helper: sha(readFileSync(path.join(projectRoot, 'output', 'runner-windows.exe'))),
    offlineGraph: sha(readFileSync(path.join(projectRoot, 'output', 'vitest-graph.json'))) };
  mkdirSync(input.outputRoot, { recursive: true });
  const results: EvalOutcome[] = [];
  for (const fixture of selected) for (let repetition = 1; repetition <= input.repetitions; repetition++) {
    const root = path.join(input.outputRoot, fixture.id + '-' + repetition);
    try { results.push(await oneRun({ fixture, repetition, root, projectRoot,
      runtimePath: input.runtimePath, model, allowedEdits: manifest.policy.allowed_edits,
      fixtureDigests, sourceDigests })); }
    catch (error) {
      const failure = { caseId: fixture.id, repetition, success: false, failureClass: errorCode(error) };
      results.push(failure);
      mkdirSync(root, { recursive: true });
      writeFileSync(path.join(root, 'result.json'), JSON.stringify({ ...failure,
        fixtureDigests, sourceDigests,
        model: { profileId: model.profileId, model: model.model, baseURL: model.baseURL },
        providerUsage: 'unavailable', cost: 'unavailable', traceComplete: false }, null, 2) + '\n');
    }
    const last = results.at(-1)!;
    process.stdout.write(JSON.stringify(last) + '\n');
  }
  const summary = { ...summarizeEvaluation(results, selected.map(item => item.id), input.repetitions),
    fixtureDigests, sourceDigests,
    model: { profileId: model.profileId, model: model.model, baseURL: model.baseURL },
    providerUsage: 'unavailable', cost: 'unavailable' };
  writeFileSync(path.join(input.outputRoot, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ summary: path.join(input.outputRoot, 'summary.json'),
    fullMatrix: summary.fullMatrix, total: summary.total, successes: summary.successes,
    blockers: summary.blockers, passed: summary.passed }) + '\n');
  process.exitCode = summary.passed ? 0 : 1;
}

void main().then(() => app.exit(process.exitCode === 0 ? 0 : 1), error => {
  process.stderr.write(JSON.stringify({ status: 'unavailable', errorCode: errorCode(error) }) + '\n');
  app.exit(1);
});
