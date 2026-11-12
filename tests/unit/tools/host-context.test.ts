import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createToolHostContext } from '../../../src/main/tools/host-context';
import { ToolRegistry } from '../../../src/main/tools/registry';
import type { ToolPermission } from '../../../src/shared/agent-protocol';
import { createBuiltinToolCatalog } from '../../../src/main/tools/builtins';

function setup() {
  const registry = new ToolRegistry();
  for (const permission of ['read', 'file_write', 'verification'] as const) registry.register({
    id: permission, apiVersion: 1, source: 'builtin', semantic: 'generic', permission, contextRetention: 'full', schema: z.object({}),
    definition: { type: 'function', function: { name: permission, description: 'Test', parameters: { type: 'object' } } },
    async invoke() { return { ok: true, value: null }; },
  });
  const catalog = registry.snapshot({ workspaceAvailable: true, verificationAvailable: true, toolCalls: 'verified' });
  const controller = new AbortController();
  const audit = { start: vi.fn(), finish: vi.fn() };
  const events = { publish: vi.fn() };
  return { catalog, controller, options: { catalog, signal: controller.signal, sessionId: 'session', runId: 'run', audit, events },
    tool: (permission: ToolPermission) => catalog.get(permission)! };
}

it('denies privileged capabilities when there is no workspace or bound service', async () => {
  const f = setup(); const host = createToolHostContext(f.options);
  for (const permission of ['file_write', 'verification'] as const) {
    const invocation = host.forInvocation(f.tool(permission), 'call');
    expect(await host.authorize!(f.tool(permission), {}, invocation)).toBe('denied');
    expect(invocation.verification).toBeUndefined();
    expect('audit' in invocation || 'events' in invocation).toBe(false);
    expect(await invocation.approval.proposeFileChange({ path: 'x', operation: 'create', content: 'x', description: '' }, f.controller.signal)).toMatchObject({ ok: false });
  }
  f.catalog.dispose();
});

it('limits writes to write-class calls and always forwards the run signal', async () => {
  const f = setup();
  const proposeFileChange = vi.fn(async () => ({ ok: true as const, value: null }));
  const factory = vi.fn(() => ({ proposeFileChange, proposeFilePatch: vi.fn() }));
  const host = createToolHostContext({ ...f.options, workspace: { root: '/work', resolve: async path => path ?? '' }, fileApproval: factory });
  const input = { path: 'x', operation: 'create' as const, content: 'x', description: '' };
  const read = host.forInvocation(f.tool('read'), 'read-call');
  expect(await read.approval.proposeFileChange(input, new AbortController().signal)).toMatchObject({ ok: false });
  expect(factory).not.toHaveBeenCalled();
  const write = host.forInvocation(f.tool('file_write'), 'write-call');
  expect(factory).toHaveBeenCalledWith('write-call');
  await write.approval.proposeFileChange(input, new AbortController().signal);
  expect(proposeFileChange).toHaveBeenCalledWith(input, f.controller.signal);
  f.controller.abort();
  expect(await write.approval.proposeFileChange(input, new AbortController().signal)).toMatchObject({ ok: false, error: { code: 'cancelled' } });
  expect(proposeFileChange).toHaveBeenCalledOnce();
  expect(() => host.forInvocation({ ...f.tool('read') }, 'forged')).toThrow(/belong/);
  f.catalog.dispose();
});

it('freezes allowed verification profiles and hides the bridge from read tools', async () => {
  const f = setup();
  const profiles = ['known'];
  const execute = vi.fn(async () => ({ status: 'not_run' as const, approvalId: 'approval' }));
  const host = createToolHostContext({ ...f.options, workspace: { root: '/work', resolve: async path => path ?? '' }, verification: { profileIds: profiles, execute } });
  expect(host.forInvocation(f.tool('read'), 'read').verification).toBeUndefined();
  const verification = host.forInvocation(f.tool('verification'), 'verify').verification!;
  profiles.push('new');
  await expect(verification.execute('new', f.controller.signal)).rejects.toThrow();
  await verification.execute('known', new AbortController().signal);
  expect(execute).toHaveBeenCalledWith('known', f.controller.signal);
  expect(verification.profileIds).toEqual(['known']);
  f.catalog.dispose();
});

it('derives resource purpose from trusted tool metadata even when a handler supplies a forged purpose', async () => {
  const runtime = createBuiltinToolCatalog({ workspaceAvailable: true, verificationAvailable: true,
    readableResourcesAvailable: true, writableResourcesAvailable: true, fileOutputAvailable: true, toolCalls: 'verified' });
  const resource = vi.fn(async (scopeId: string | undefined, _purpose: 'read' | 'write') =>
    ({ scopeId: scopeId ?? 'primary', workspace: { root: '/selected', resolve: vi.fn(async () => '/selected') } }));
  const gate = { proposeFileChange: vi.fn(async () => ({ ok: true as const, value: null })), proposeFilePatch: vi.fn() };
  const controller = new AbortController();
  const host = createToolHostContext({ catalog: runtime.catalog, sessionId: 'session', runId: 'run', signal: controller.signal,
    audit: { start() {}, finish() {} }, events: { publish() {} }, resource, fileApproval: () => gate });
  try {
    const read = runtime.catalog.get('read_file')!, write = runtime.catalog.get('propose_file_change')!;
    const readContext = host.forInvocation(read, 'read'), writeContext = host.forInvocation(write, 'write');
    await readContext.resource!('directory', 'write');
    await writeContext.resource!('directory', 'read');
    expect(resource.mock.calls).toEqual([['directory', 'read'], ['directory', 'write']]);
    expect(await readContext.approval.proposeFileChange({ scopeId: 'directory', path: 'x', operation: 'create', content: 'x', description: '' }, controller.signal))
      .toMatchObject({ ok: false, error: { code: 'approval_required' } });
    expect(gate.proposeFileChange).not.toHaveBeenCalled();
    for (const name of ['run_verification', 'propose_file_output']) expect(host.forInvocation(runtime.catalog.get(name)!, name).resource).toBeUndefined();
  } finally { await runtime.dispose(); }
});

it('does not fall back to a primary workspace after an explicit resource scope is denied', async () => {
  const runtime = createBuiltinToolCatalog({ workspaceAvailable: true, verificationAvailable: false, toolCalls: 'verified' });
  const primary = { root: '/primary', resolve: vi.fn(async () => '/primary') };
  const resource = vi.fn(async () => { throw new Error('scope revoked'); });
  const host = createToolHostContext({ catalog: runtime.catalog, sessionId: 'session', runId: 'run', signal: new AbortController().signal,
    audit: { start() {}, finish() {} }, events: { publish() {} }, workspace: primary, resource,
    fileApproval: () => ({ proposeFileChange: vi.fn(), proposeFilePatch: vi.fn() }) });
  try {
    for (const name of ['read_file', 'propose_file_change']) {
      const tool = runtime.catalog.get(name)!;
      expect(await host.authorize!(tool, { scopeId: 'revoked' }, host.forInvocation(tool, name))).toBe('denied');
    }
    expect(resource.mock.calls).toEqual([['revoked', 'read'], ['revoked', 'write']]);
    expect(primary.resolve).not.toHaveBeenCalled();
  } finally { await runtime.dispose(); }
});

it('admits directory-only reads while requiring a write gate and primary workspace for privileged operations', async () => {
  const runtime = createBuiltinToolCatalog({ workspaceAvailable: true, verificationAvailable: true, toolCalls: 'verified' });
  const resource = vi.fn(async (scopeId: string | undefined) => ({ scopeId: scopeId ?? 'primary', workspace: { root: '/directory', resolve: vi.fn() } }));
  const host = createToolHostContext({ catalog: runtime.catalog, sessionId: 'session', runId: 'run', signal: new AbortController().signal,
    audit: { start() {}, finish() {} }, events: { publish() {} }, resource,
    verification: { profileIds: ['known'], execute: vi.fn() } });
  try {
    const outcomes = [];
    for (const name of ['read_file', 'propose_file_change', 'run_verification']) {
      const tool = runtime.catalog.get(name)!, invocation = host.forInvocation(tool, name);
      outcomes.push(await host.authorize!(tool, { scopeId: 'directory' }, invocation));
      expect(invocation.verification).toBeUndefined();
    }
    expect(outcomes).toEqual(['allowed', 'denied', 'denied']);
  } finally { await runtime.dispose(); }
});
