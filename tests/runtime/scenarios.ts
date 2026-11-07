// Real Electron main-process integration, without a BrowserWindow, GUI inputs,
// injected fetch, test IPC, or production test switch. Never call this a UI E2E.
import { app, safeStorage } from 'electron';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { DeepSeekProvider } from '../../src/main/providers/deepseek';
import { SecretStore } from '../../src/main/security/secret-store';
import { SqliteStore } from '../../src/main/storage/sqlite';
import { DesktopBackend } from '../../src/main/app/backend';
import type { AppEvent } from '../../src/shared/api';

const KEY = 'kagent-synthetic-runtime-test-only';
const ORIGINAL = 'before\n中文😀\n';
const UPDATED = 'after\n中文😀\n';
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
function emit(value: object): void { process.stdout.write(JSON.stringify(value) + '\n'); }
function proposal(value: unknown): { id: string; status: string } {
  assert.ok(value && typeof value === 'object');
  assert.ok('id' in value && typeof value.id === 'string');
  assert.ok('status' in value && typeof value.status === 'string');
  return { id: value.id, status: value.status };
}

async function scenario(): Promise<object> {
  const mode = process.env.KAGENT_RUNTIME_CASE!;
  const userData = app.getPath('userData');
  const workspace = path.join(path.dirname(userData), 'workspace');
  const file = path.join(workspace, 'config.txt');
  const secret = new SecretStore(safeStorage, path.join(userData, 'secret-runtime.bin'));
  if (mode === 'secret-write') {
    assert.equal(secret.set(KEY), 'encrypted');
    assert.equal(secret.get(), KEY);
    assert.equal(readFileSync(path.join(userData, 'secret-runtime.bin')).includes(Buffer.from(KEY)), false);
    return { encrypted: true, sameProcessRoundTrip: true, plaintextAbsent: true };
  }
  if (mode === 'secret-read') {
    assert.equal(secret.get(), KEY);
    return { newProcessDecrypts: true, mode: secret.mode() };
  }
  const url = new URL(process.env.KAGENT_RUNTIME_URL!);
  assert.equal(url.protocol, 'https:'); assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.username + url.password + url.search + url.hash, '');
  const provider = new DeepSeekProvider({ apiKey: KEY, model: 'local-fixture', baseURL: url.href, timeoutMs: 5000 });
  if (mode.startsWith('tls-')) {
    if (mode === 'tls-good') {
      const events = [];
      for await (const event of provider.stream({ messages: [{ role: 'user', content: 'synthetic' }] })) events.push(event);
      assert.ok(events.some(event => event.type === 'text' && event.text === 'Local runtime OK.'));
      assert.equal(events.at(-1)?.type, 'finish');
      return { defaultFetch: true, trustedCA: true, streamed: true };
    }
    const code = mode === 'tls-host' ? 'ERR_TLS_CERT_ALTNAME_INVALID' : 'UNABLE_TO_VERIFY_LEAF_SIGNATURE';
    await assert.rejects(fetch(url), (error: any) => error.cause?.code === code);
    await assert.rejects(async () => { for await (const _ of provider.stream({ messages: [] })) { /* must fail */ } }, (error: any) => error.code === 'network' && !String(error).includes(KEY));
    return { defaultFetch: true, certificateRejected: code, providerSanitized: true };
  }
  const store = new SqliteStore(path.join(userData, 'runtime.sqlite'));
  if (mode.startsWith('recover-')) {
    try {
      store.recoverInterruptedAudit();
      const sessions = store.listSessions(); assert.equal(sessions.length, 1);
      const approvals = store.listApprovals(sessions[0].id);
      assert.equal(approvals.length, 1); assert.equal(approvals[0].status, 'unknown');
      const tools = store.listToolCalls(sessions[0].id);
      assert.equal(tools.find(tool => tool.name === 'propose_file_change')?.status, 'unknown');
      const before = readFileSync(file);
      await pause(100);
      assert.deepEqual(readFileSync(file), before);
      return { approvals: approvals.map(item => item.status), toolStatuses: tools.map(item => item.status), targetUnchangedOnRecovery: true };
    } finally { store.close(); }
  }
  secret.set(KEY);
  const backend = new DesktopBackend(store, secret, path.join(userData, 'settings-runtime.json'));
  backend.setSettings({ baseURL: url.href, model: 'local-fixture' });
  const metrics = monitorEventLoopDelay({ resolution: 10 }); metrics.enable();
  await pause(120);
  let releaseWrite: (() => void) | undefined;
  let partialWrite: (() => void) | undefined;
  const partialWritten = new Promise<void>(resolve => { partialWrite = resolve; });
  const io = require('node:fs/promises') as typeof import('node:fs/promises');
  const originalOpen = io.open;
  if (mode === 'crash-writing' || mode === 'stalled-write') {
    // Test-only deterministic pause after a real partial write. No production
    // branch is added, and the parent terminates only this owned test process.
    io.open = (async (...args: Parameters<typeof io.open>) => {
      const handle = await originalOpen(...args);
      if (String(args[0]) === file && typeof args[1] === 'number' && (args[1] & 2) === 2) {
        const write = handle.write.bind(handle);
        handle.write = (async (buffer: Buffer, offset: number, length: number, position: number) => {
          const result = await write(buffer, offset, Math.min(2, length), position);
          await handle.sync();
          handle.write = write;
          partialWrite!();
          if (mode === 'crash-writing') emit({ barrier: 'partial-write' });
          await new Promise<void>(resolve => { releaseWrite = resolve; });
          return result;
        }) as typeof handle.write;
      }
      return handle;
    }) as typeof io.open;
  }
  try {
    const outcomes: object[] = [];
    const decisions = mode === 'backend' ? ['rejected', 'approved', 'conflict', 'cancelled', ...Array(12).fill('approved')] : ['approved'];
    for (const decision of decisions) {
      writeFileSync(file, ORIGINAL);
      const session = await backend.createSession(workspace);
      const events: AppEvent[] = [];
      let action: Promise<void> | undefined;
      const started = performance.now();
      let stoppedAt = 0;
      const task = backend.sendMessage(session.id, 'Update the synthetic fixture.', randomUUID(), event => {
        events.push(event);
        if (event.type !== 'approval') return;
        if (mode === 'crash-pending') { emit({ barrier: 'pending-approval' }); return; }
        if (decision === 'conflict') writeFileSync(file, 'external\n');
        if (decision === 'cancelled') { stoppedAt = performance.now(); action = backend.stopTask(session.id); }
        else action = backend.respondToApproval(proposal(event.proposal).id, decision !== 'rejected');
      });
      if (mode === 'stalled-write') {
        await partialWritten;
        await backend.stopTask(session.id);
        let closed = false;
        const closing = backend.close().then(() => { closed = true; });
        await pause(120);
        assert.equal(closed, false, 'Close must wait for the in-flight write');
        assert.notEqual(readFileSync(file, 'utf8'), ORIGINAL);
        releaseWrite!();
        await task; await closing;
        assert.equal(readFileSync(file, 'utf8'), UPDATED);
        assert.ok(events.some(event => event.type === 'approval_result' && proposal(event.proposal).status === 'approved'));
        return { closeWaitedDuringStall: true, cancellationPreservesAppliedOutcome: true, writeSettled: true };
      }
      await task; await action;
      const approval = events.find(event => event.type === 'approval_result');
      assert.ok(approval?.type === 'approval_result'); assert.equal(proposal(approval.proposal).status, decision);
      const expected = decision === 'approved' ? UPDATED : decision === 'conflict' ? 'external\n' : ORIGINAL;
      assert.equal(readFileSync(file, 'utf8'), expected);
      outcomes.push({ decision, durationMs: performance.now() - started, ...(stoppedAt ? { stopToSettledMs: performance.now() - stoppedAt } : {}) });
      await pause(25);
    }
    await pause(100);
    return { defaultFetch: true, outcomes, observations: { eventLoopP95Ms: metrics.percentile(95) / 1e6, eventLoopMaxMs: metrics.max / 1e6, samples: metrics.count, rssBytes: process.memoryUsage().rss, scope: 'Electron main process, local HTTPS backend tasks; no renderer or IPC' } };
  } finally { io.open = originalOpen; metrics.disable(); await backend.close(); }
}

export function startApplication(): void {
  if (!app.requestSingleInstanceLock()) throw Error('Test process lock unavailable');
  const timeout = setTimeout(() => { emit({ error: 'runtime test timed out' }); app.exit(1); }, 25_000);
  app.whenReady().then(async () => {
    try {
      const result = await scenario();
      emit({ case: process.env.KAGENT_RUNTIME_CASE, result, versions: process.versions });
      // Exercise the same graceful shutdown as production. app.exit() bypasses
      // Chromium's pending state writes and failed the persisted-secret probe.
      clearTimeout(timeout); app.quit();
    } catch (error) {
      // All inputs are synthetic, but avoid recording arbitrary runtime details.
      emit({ case: process.env.KAGENT_RUNTIME_CASE, error: error instanceof Error ? error.name : 'unknown', detail: error instanceof Error ? error.message.replaceAll(KEY, '[synthetic key]') : '' });
      clearTimeout(timeout); app.exit(1);
    }
  });
}
