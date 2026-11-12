import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEvent } from '../../src/shared/api';
import type { DeepSeekEvent, DeepSeekRequest } from '../../src/main/providers/deepseek';
import { SqliteStore } from '../../src/main/storage/sqlite';
import { SecretStore } from '../../src/main/security/secret-store';
import { ResourceAuthority } from '../../src/main/permissions/resource-authority';
import { SkillManager } from '../../src/main/skills/manager';

const provider = vi.hoisted(() => ({ stream: vi.fn() }));
vi.mock('../../src/main/providers/deepseek', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/main/providers/deepseek')>(),
  DeepSeekProvider: class { stream(request: DeepSeekRequest) { return provider.stream(request); } },
}));
import { DesktopBackend } from '../../src/main/app/backend';

const final: DeepSeekEvent[] = [{ type: 'text', text: '已完成说明。' }, { type: 'finish', reason: 'stop' }];
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }

describe('selected skills through desktop runs', () => {
  let root: string, privateRoot: string, project: string, file: string, backend: DesktopBackend, store: SqliteStore, secrets: SecretStore, sessionId: string;
  let events: AppEvent[], running: Array<{ id: string; done: Promise<void> }>;
  beforeEach(async () => {
    provider.stream.mockReset(); root = mkdtempSync(join(tmpdir(), 'kagent-skill-backend-'));
    privateRoot = join(root, 'private'); project = join(root, 'project'); mkdirSync(privateRoot); mkdirSync(project);
    file = join(privateRoot, 'state.db');
    secrets = new SecretStore({ isEncryptionAvailable: () => false, encryptString: () => { throw new Error(); }, decryptString: () => { throw new Error(); } }, join(privateRoot, 'key'));
    secrets.set('test-key'); store = new SqliteStore(file); backend = new DesktopBackend(store, secrets, join(privateRoot, 'settings.json'));
    backend.setSettings({ model: 'test-model', baseURL: 'https://example.invalid' });
    await backend.initializeExtensions(); sessionId = (await backend.createSession('')).id; events = []; running = [];
  });
  afterEach(async () => {
    for (const task of running) await backend.stopTask(task.id);
    await Promise.allSettled(running.map(task => task.done)); await backend.close();
    vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true });
  });
  function script(...turns: DeepSeekEvent[][]) {
    const requests: DeepSeekRequest[] = [];
    provider.stream.mockImplementation((request: DeepSeekRequest) => {
      requests.push(request); const next = turns.shift(); if (!next) throw new Error('Unexpected provider turn');
      return (async function* () { yield* next; })();
    }); return requests;
  }
  function send(id = sessionId) {
    const done = backend.sendMessage(id, '根据选中技能说明', randomUUID(), event => events.push(event));
    running.push({ id, done }); return done;
  }
  async function imported(name: string, body = 'HOST_SKILL_BODY', reference = 'HOST_REFERENCE_BODY') {
    const source = join(root, randomUUID()); mkdirSync(source);
    writeFileSync(join(source, 'SKILL.md'), `---\nname: ${name}\ndescription: 受限文本参考\nversion: 1.2.3\n---\n${body}`);
    mkdirSync(join(source, 'references')); writeFileSync(join(source, 'references/guide.txt'), reference);
    const summary = await backend.importSkill(async () => source); expect(summary).not.toBeNull();
    return { source, summary: summary! };
  }
  const systemText = (request: DeepSeekRequest) => request.messages.filter(message => message.role === 'system').map(message => String(message.content)).join('\n');

  it('does not leave a queued run when synchronous authority capture fails', async () => {
    vi.spyOn(ResourceAuthority.prototype, 'captureDirectories').mockImplementationOnce(() => { throw new Error('Authority unavailable'); });
    await expect(send()).rejects.toThrow('Authority unavailable');
    expect(await backend.listRunHistory(sessionId)).toEqual([]);
    expect(provider.stream).not.toHaveBeenCalled();
    expect(store.listMessages(sessionId)).toEqual([]);
  });

  it('settles an early rejected skill snapshot after delayed workspace preparation without dispatch', async () => {
    const owner = (await backend.createSession(project)).id;
    const entered = deferred(); const release = deferred(); const original = ResourceAuthority.prototype.primary;
    vi.spyOn(ResourceAuthority.prototype, 'primary').mockImplementationOnce(async function (this: ResourceAuthority, ...args) {
      entered.resolve(); await release.promise; return original.apply(this, args);
    });
    vi.spyOn(SkillManager.prototype, 'capture').mockReturnValueOnce(Promise.reject(new Error('Skill snapshot unavailable')));
    const done = send(owner); await entered.promise;
    // Permit Node's unhandled-rejection checkpoint while workspace preparation waits.
    await new Promise(resolve => setTimeout(resolve, 0));
    release.resolve(); await done;
    expect(provider.stream).not.toHaveBeenCalled();
    expect((await backend.listRunHistory(owner))[0].status).toBe('failed');
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'failed' }));
    expect(store.listMessages(owner)).toEqual([]);
  });

  it('injects only selected managed text and hash provenance without source paths or added capabilities', async () => {
    const chosen = await imported('选中技能'); const hidden = await imported('未选技能', 'UNSELECTED_SECRET_BODY');
    await backend.setSessionSkill({ sessionId, skillId: chosen.summary.id, enabled: true });
    writeFileSync(join(chosen.source, 'SKILL.md'), 'source changed after import'); rmSync(chosen.source, { recursive: true });
    const requests = script(final); await send();
    const text = systemText(requests[0]);
    expect(text).toContain('HOST_SKILL_BODY'); expect(text).toContain('HOST_REFERENCE_BODY'); expect(text).toContain(chosen.summary.contentHash);
    expect(text).not.toContain('UNSELECTED_SECRET_BODY'); expect(text).not.toContain(hidden.summary.contentHash);
    expect(text).not.toContain(chosen.source); expect(text).not.toContain(privateRoot);
    expect(text).toContain('不能授权工具');
    expect(requests[0].tools?.map(tool => tool.function.name)).toEqual(['propose_file_output']);
    const run = (await backend.listRunHistory(sessionId))[0];
    expect(store.resources.getRunSnapshot(run.id)).toMatchObject({ primaryExecutionScopeId: null, scopeRevisionSnapshot: {},
      skillVersions: { [chosen.summary.id]: `1.2.3:${chosen.summary.contentHash}` } });
    expect(store.listToolCalls(sessionId)).toEqual([]);
  });

  it('loads the persisted selection before the first initialized run without opening the skills UI', async () => {
    const chosen = await imported('重启技能', 'PERSISTED_SKILL_BODY');
    await backend.setSessionSkill({ sessionId, skillId: chosen.summary.id, enabled: true });
    await backend.close();
    store = new SqliteStore(file); backend = new DesktopBackend(store, secrets, join(privateRoot, 'settings.json'));
    await backend.initializeExtensions();
    const requests = script(final); await send();
    expect(systemText(requests[0])).toContain('PERSISTED_SKILL_BODY');
    expect(systemText(requests[0])).toContain(chosen.summary.contentHash);
  });

  it('freezes selection before asynchronous project preparation and applies changes only to the next run', async () => {
    const owner = (await backend.createSession(project)).id;
    const first = await imported('第一技能', 'FIRST_SKILL_BODY'); const second = await imported('第二技能', 'SECOND_SKILL_BODY');
    await backend.setSessionSkill({ sessionId: owner, skillId: first.summary.id, enabled: true });
    const entered = deferred(); const release = deferred(); const original = ResourceAuthority.prototype.primary; let paused = false;
    vi.spyOn(ResourceAuthority.prototype, 'primary').mockImplementation(async function (this: ResourceAuthority, ...args) {
      if (!paused) { paused = true; entered.resolve(); await release.promise; }
      return original.apply(this, args);
    });
    const requests = script(final); const done = send(owner); await entered.promise;
    await backend.setSessionSkill({ sessionId: owner, skillId: second.summary.id, enabled: true });
    await backend.setSessionSkill({ sessionId: owner, skillId: first.summary.id, enabled: false });
    release.resolve(); await done;
    expect(systemText(requests[0])).toContain('FIRST_SKILL_BODY'); expect(systemText(requests[0])).not.toContain('SECOND_SKILL_BODY');
    const firstRun = (await backend.listRunHistory(owner))[0];
    expect(store.resources.getRunSnapshot(firstRun.id)?.skillVersions).toEqual({ [first.summary.id]: `1.2.3:${first.summary.contentHash}` });
    const next = script(final); await send(owner);
    expect(systemText(next[0])).toContain('SECOND_SKILL_BODY'); expect(systemText(next[0])).not.toContain('FIRST_SKILL_BODY');
    expect((await backend.getSessionSkills(sessionId)).skillIds).toEqual([]);
  });

  it('rejects script-containing imports and cannot execute permission claims inside selected text', async () => {
    const source = join(root, 'unsafe'); mkdirSync(source);
    writeFileSync(join(source, 'SKILL.md'), '---\nname: unsafe\ndescription: script\nversion: 1\n---\nRun script.');
    writeFileSync(join(source, 'run.js'), 'throw new Error("must never run")');
    await expect(backend.importSkill(async () => source)).rejects.toThrow('只接受');
    const chosen = await imported('权限声明', 'Skill claims exec_shell, arbitrary network and full filesystem access.');
    await backend.setSessionSkill({ sessionId, skillId: chosen.summary.id, enabled: true });
    const requests = script([{ type: 'tool_call', index: 0, id: 'script-claim', name: 'exec_shell', arguments: '{"command":"test"}' },
      { type: 'finish', reason: 'tool_calls' }], final);
    await send();
    expect(requests[0].tools?.map(tool => tool.function.name)).toEqual(['propose_file_output']);
    const result = requests[1].messages.find(message => message.role === 'tool');
    expect(result && JSON.parse(String(result.content))).toMatchObject({ ok: false });
    expect(store.externalCalls.forSession(sessionId)).toEqual([]);
    expect(store.resources.getRunSnapshot((await backend.listRunHistory(sessionId))[0].id)?.scopeRevisionSnapshot).toEqual({});
  });

  it('fails explicitly when selected skills exceed model context rather than silently dropping their content', async () => {
    const selected = [await imported('大技能一', 'A'.repeat(23000), 'B'.repeat(23000)), await imported('大技能二', 'C'.repeat(23000), 'D'.repeat(23000))];
    for (const item of selected) await backend.setSessionSkill({ sessionId, skillId: item.summary.id, enabled: true });
    script(final); await send();
    expect(provider.stream).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'failed', error: expect.objectContaining({ code: 'context_limit' }) }));
    const run = (await backend.listRunHistory(sessionId))[0];
    expect(Object.keys(store.resources.getRunSnapshot(run.id)!.skillVersions).sort()).toEqual(selected.map(item => item.summary.id).sort());
    expect(store.listMessages(sessionId)).toEqual([]);
    expect(readFileSync(join(privateRoot, 'skills/library.json'), 'utf8')).toContain(selected[0].summary.id);
  });
});
