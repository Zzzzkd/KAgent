import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeepSeekEvent, DeepSeekRequest } from '../../src/main/providers/deepseek';
import type { AppEvent } from '../../src/shared/api';
import type { ChangeProposal } from '../../src/main/permissions/change-approval';

const provider = vi.hoisted(() => ({ stream: vi.fn() }));
vi.mock('../../src/main/providers/deepseek', () => ({
  DeepSeekProvider: class { stream(request: DeepSeekRequest) { return provider.stream(request); } },
}));
import { DesktopBackend } from '../../src/main/app/backend';
import { SqliteStore } from '../../src/main/storage/sqlite';
import { SecretStore } from '../../src/main/security/secret-store';

// Exercise the same synthetic response builder that serves the real desktop.
// There is no HTTPS listener, Electron window or native input in this suite.
const require = createRequire(import.meta.url);
const { buildFixtureResponse, sensitiveFixture } = require('../e2e/desktop-fixture.cjs') as {
  buildFixtureResponse(input: { scenario: string; messages: DeepSeekRequest['messages']; tools: DeepSeekRequest['tools']; callNumber: number }): {
    delta: { content?: string; tool_calls?: Array<{ id: string; index: number; function: { name: string; arguments: string } }> };
    reason: string; nextCallNumber: number;
  };
  sensitiveFixture: { basename: string; rejectedBasename: string; baseline: string; content: string };
};
const labels = require('../e2e/desktop-labels.json') as { request: string; sensitiveCreateRequest: string; sensitiveModifyRequest: string };

describe('desktop acceptance model fixture with the real backend', () => {
  let root: string;
  let workspace: string;
  let backend: DesktopBackend;
  let sessionId: string;
  let events: AppEvent[];
  let task: Promise<void> | undefined;
  let callNumber: number;
  let requests: DeepSeekRequest[];

  beforeEach(async () => {
    provider.stream.mockReset();
    root = mkdtempSync(join(tmpdir(), 'kagent-desktop-fixture-'));
    const userData = join(root, 'userData');
    workspace = join(root, 'workspace');
    mkdirSync(userData); mkdirSync(workspace); mkdirSync(join(workspace, 'rejected'));
    writeFileSync(join(workspace, 'config.txt'), 'port=3000\n');
    writeFileSync(join(workspace, sensitiveFixture.basename), sensitiveFixture.baseline);
    const secrets = new SecretStore({ isEncryptionAvailable: () => false,
      encryptString: () => { throw Error('unavailable'); }, decryptString: () => { throw Error('unavailable'); } }, join(userData, 'key'));
    secrets.set('synthetic-test-only');
    backend = new DesktopBackend(new SqliteStore(join(userData, 'conversations.db')), secrets, join(userData, 'settings.json'));
    backend.setSettings({ baseURL: 'https://example.invalid', model: 'fixture-model' });
    sessionId = (await backend.createSession(workspace)).id;
    events = []; requests = []; task = undefined; callNumber = 0;
    provider.stream.mockImplementation((request: DeepSeekRequest) => {
      requests.push(request);
      const response = buildFixtureResponse({ scenario: 'default', messages: request.messages, tools: request.tools, callNumber });
      callNumber = response.nextCallNumber;
      return (async function* (): AsyncGenerator<DeepSeekEvent> {
        for (const call of response.delta.tool_calls ?? []) {
          yield { type: 'tool_call', index: call.index, id: call.id, name: call.function.name, arguments: call.function.arguments };
        }
        if (response.delta.content) yield { type: 'text', text: response.delta.content };
        yield { type: 'finish', reason: response.reason };
      })();
    });
  });

  afterEach(async () => {
    if (task) { await backend.stopTask(sessionId); await task; }
    await backend.close();
    rmSync(root, { recursive: true, force: true });
  });

  function send(prompt = labels.request) {
    events = [];
    task = backend.sendMessage(sessionId, prompt, randomUUID(), event => events.push(event));
    return task;
  }

  async function pending(): Promise<ChangeProposal> {
    await vi.waitFor(() => expect(events.some(event => event.type === 'approval')).toBe(true), { timeout: 5_000 });
    const event = events.find(event => event.type === 'approval');
    if (!event || !('proposal' in event)) throw Error('Approval proposal is unavailable');
    return event.proposal as ChangeProposal;
  }

  it('reaches new approvals for reject, approve, conflict and stop in one session', async () => {
    const file = join(workspace, 'config.txt');
    for (const outcome of ['reject', 'approve', 'conflict', 'stop'] as const) {
      writeFileSync(file, 'port=3000\n');
      const before = requests.length;
      const done = send();
      const proposal = await pending();
      expect(proposal.relativePath).toBe('config.txt');
      expect(readFileSync(file)).toEqual(Buffer.from('port=3000\n'));
      if (outcome === 'conflict') writeFileSync(file, 'port=4000\n');
      if (outcome === 'stop') await backend.stopTask(sessionId);
      else await backend.respondToApproval(proposal.id, outcome !== 'reject');
      await done;
      expect(readFileSync(file)).toEqual(Buffer.from(outcome === 'approve' ? 'port=8080\n' : outcome === 'conflict' ? 'port=4000\n' : 'port=3000\n'));
      expect(requests.length - before).toBe(outcome === 'stop' ? 2 : 3);
      const result = events.find(event => event.type === 'approval_result');
      expect(result && 'proposal' in result ? result.proposal : null).toMatchObject({
        status: { reject: 'rejected', approve: 'approved', conflict: 'conflict', stop: 'cancelled' }[outcome],
      });
    }
    expect((await backend.listAudit(sessionId)).approvals.map(item => item.status))
      .toEqual(['rejected', 'approved', 'conflict', 'cancelled']);
  }, 20_000);

  it('writes ordinary files in full but asks for every sensitive create/modify and honors rejection', async () => {
    await backend.setSessionApprovalMode(sessionId, 'full');
    await send();
    expect(readFileSync(join(workspace, 'config.txt'))).toEqual(Buffer.from('port=8080\n'));
    expect(events.some(event => event.type === 'approval')).toBe(false);
    expect(events.find(event => event.type === 'approval_auto')).toMatchObject({ mode: 'full', policy: 'full_access' });

    for (const [prompt, relativePath, before] of [
      [labels.sensitiveCreateRequest, sensitiveFixture.rejectedBasename, null],
      [labels.sensitiveModifyRequest, sensitiveFixture.basename, sensitiveFixture.baseline],
    ] as const) {
      const done = send(prompt);
      const proposal = await pending();
      const path = join(workspace, relativePath);
      expect(proposal.relativePath).toBe(relativePath);
      expect(events.some(event => event.type === 'approval_auto')).toBe(false);
      if (before === null) expect(existsSync(path)).toBe(false);
      else expect(readFileSync(path)).toEqual(Buffer.from(before));
      await backend.respondToApproval(proposal.id, false);
      await done;
      if (before === null) expect(existsSync(path)).toBe(false);
      else expect(readFileSync(path)).toEqual(Buffer.from(before));
      expect(readFileSync(join(workspace, 'config.txt'))).toEqual(Buffer.from('port=8080\n'));
    }

    const approved = send(labels.sensitiveModifyRequest);
    const proposal = await pending();
    expect(readFileSync(join(workspace, sensitiveFixture.basename))).toEqual(Buffer.from(sensitiveFixture.baseline));
    await backend.respondToApproval(proposal.id, true);
    await approved;
    expect(readFileSync(join(workspace, sensitiveFixture.basename))).toEqual(Buffer.from(sensitiveFixture.content));
    expect((await backend.listAudit(sessionId)).approvals.map(item => ({ status: item.status, decidedBy: item.decidedBy })))
      .toEqual([{ status: 'approved', decidedBy: 'policy' }, { status: 'rejected', decidedBy: 'user' },
        { status: 'rejected', decidedBy: 'user' }, { status: 'approved', decidedBy: 'user' }]);
  }, 20_000);
});
