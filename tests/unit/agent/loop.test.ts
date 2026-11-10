import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { exceedsContextBudget, MAX_CONTEXT_BYTES, MAX_CONTEXT_MESSAGES, NEXT_USER_TURN_RESERVE_CHARS, runAgent, type AgentOptions, type AgentTool } from '../../../src/main/agent/loop';
import { ProviderError, type DeepSeekEvent, type DeepSeekRequest } from '../../../src/main/providers/deepseek';
import { WorkspaceError } from '../../../src/main/workspace/workspace';
import { FileVersionMismatchError } from '../../../src/main/tools/read-only';

const call = (id = 'c', name = 'read', args = '{"path":"x"}'): DeepSeekEvent => ({ type: 'tool_call', id, index: 0, name, arguments: args });
const finish = (reason: string): DeepSeekEvent => ({ type: 'finish', reason });
function provider(...turns: DeepSeekEvent[][]) {
  const requests: DeepSeekRequest[] = [];
  return { requests, async *stream(request: DeepSeekRequest) { requests.push(request); yield* turns.shift() ?? []; } };
}
function tool(execute = vi.fn().mockResolvedValue('actual')): AgentTool {
  return { definition: { type: 'function', function: { name: 'read', parameters: { type: 'object' } } }, schema: z.object({ path: z.string() }).strict(), execute };
}
const base = { messages: [{ role: 'user' as const, content: 'task' }] };

describe('agent loop', () => {
  it('keeps reasoning across tool rounds separate from the final answer', async () => {
    const p = provider(
      [{ type: 'reasoning', text: '先读取文件。', continuation: true }, call(), finish('tool_calls')],
      [{ type: 'reasoning', text: '再整理结果。' }, { type: 'text', text: '完成。' }, finish('stop')],
    );
    const events: unknown[] = [];
    const result = await runAgent({ ...base, provider: p, tools: [tool()], onEvent: event => events.push(event) });
    expect(result).toMatchObject({ status: 'completed', text: '完成。', reasoning: '先读取文件。\n\n再整理结果。' });
    expect(events).toContainEqual({ type: 'reasoning', text: '\n\n再整理结果。' });
    expect(p.requests[1].messages.find(message => message.role === 'assistant')).toMatchObject({ reasoning_content: '先读取文件。' });
  });

  it('bounds reasoning before forwarding an excessive fragment', async () => {
    const p = provider([{ type: 'reasoning', text: 'x'.repeat(1024 * 1024 + 1) }, finish('stop')]);
    const events: unknown[] = [];
    const result = await runAgent({ ...base, provider: p, tools: [], onEvent: event => events.push(event) });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'output_limit' } });
    expect(events).toEqual([]);
  });

  it('retains approved write results and caller instructions while compacting later reads', async () => {
    const read = tool(vi.fn().mockResolvedValue('读取正文'.repeat(2200))); read.definition.function.name = 'read_file';
    const write = { ...tool(), definition: { type: 'function' as const, function: { name: 'propose_file_change' } }, requiresApproval: true };
    const approved = { ok: true as const, value: { status: 'approved', path: 'note.txt' } };
    const turns = Array.from({ length: 7 }, (_, index) => [call(`read-${index}`, 'read_file'), finish('tool_calls')]);
    const p = provider([call('write', 'propose_file_change'), finish('tool_calls')], ...turns, [{ type: 'text', text: 'done' }, finish('stop')]);
    const events: unknown[] = [];
    const result = await runAgent({ ...base, provider: p, tools: [read, write], approveTool: vi.fn().mockResolvedValue(approved), onEvent: event => events.push(event) });
    expect(result.status).toBe('completed');
    expect(events).toContainEqual({ type: 'context_compacted', count: expect.any(Number) });
    for (const request of p.requests.slice(1)) {
      expect(request.messages[0]).toEqual(base.messages[0]);
      expect(request.messages.find(message => message.role === 'tool' && message.tool_call_id === 'write')).toMatchObject({ content: JSON.stringify(approved) });
      expect(exceedsContextBudget(request.messages, request.tools ?? [])).toBe(false);
    }
  });
  it('does not execute another operation if cancelled while compacting earlier results', async () => {
    const controller = new AbortController();
    const execute = vi.fn().mockResolvedValue('中'.repeat(10_000));
    const read = tool(execute); read.definition.function.name = 'read_file';
    const p = provider(...Array.from({ length: 3 }, (_, index) => [call(`c${index}`, 'read_file'), finish('tool_calls')]));
    const result = await runAgent({ ...base, provider: p, tools: [read], signal: controller.signal,
      onEvent: event => { if (event.type === 'context_compacted') controller.abort(); } });
    expect(result.status).toBe('cancelled');
    expect(execute).toHaveBeenCalledTimes(2);
    expect(p.requests).toHaveLength(2);
  });
  it('enforces exact serialized byte and message boundaries, including tool definitions', () => {
    const messages = [{ role: 'user' as const, content: '' }];
    const size = Buffer.byteLength(JSON.stringify({ messages, tools: [] }));
    messages[0].content = 'x'.repeat(MAX_CONTEXT_BYTES - size);
    expect(exceedsContextBudget(messages, [])).toBe(false);
    messages[0].content += 'x';
    expect(exceedsContextBudget(messages, [])).toBe(true);
    expect(exceedsContextBudget([{ role: 'user', content: '中'.repeat(MAX_CONTEXT_BYTES / 3) }], [])).toBe(true);
    expect(exceedsContextBudget(Array.from({ length: MAX_CONTEXT_MESSAGES }, () => ({ role: 'user' as const, content: '' })), [])).toBe(false);
    expect(exceedsContextBudget(Array.from({ length: MAX_CONTEXT_MESSAGES + 1 }, () => ({ role: 'user' as const, content: '' })), [])).toBe(true);
    expect(exceedsContextBudget([{ role: 'user', content: '' }], [{ type: 'function', function: { name: 't', description: 'x'.repeat(MAX_CONTEXT_BYTES) } }])).toBe(true);
  });
  it('never calls the provider for oversized initial context', async () => {
    const p = provider();
    const result = await runAgent({ messages: [{ role: 'user', content: 'x'.repeat(MAX_CONTEXT_BYTES) }], provider: p, tools: [] });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'context_limit' } });
    expect(p.requests).toHaveLength(0);
  });
  it('stops before sending oversized tool results without altering the tool turn', async () => {
    const p = provider([call(), finish('tool_calls')]);
    const t = tool(vi.fn().mockResolvedValue('x'.repeat(MAX_CONTEXT_BYTES)));
    const result = await runAgent({ ...base, provider: p, tools: [t] });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'context_limit' } });
    expect(p.requests).toHaveLength(1);
    expect(result.messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'c', content: JSON.stringify({ ok: true, value: 'x'.repeat(MAX_CONTEXT_BYTES) }) });
  });
  it('replaces oversized read results without fabricating pagination and continues', async () => {
    const t = tool(vi.fn().mockResolvedValue({ content: '中'.repeat(MAX_CONTEXT_BYTES), nextOffset: 100, version: 'original' }));
    t.definition.function.name = 'read_file';
    const p = provider([call('c', 'read_file'), finish('tool_calls')], [finish('stop')]);
    const events: unknown[] = [];
    const result = await runAgent({ ...base, provider: p, tools: [t], onEvent: e => events.push(e) });
    expect(result.status).toBe('completed');
    const output = JSON.parse((p.requests[1].messages.at(-1) as { content: string }).content);
    expect(output).toMatchObject({ ok: false, error: { code: 'output_too_large', message: expect.stringContaining('smaller limit') } });
    expect(JSON.stringify(output)).not.toContain('nextOffset');
    expect(events).toContainEqual({ type: 'tool_result', id: 'c', name: 'read_file', result: output, outputOmittedAfterSuccess: true });
    expect(JSON.stringify(p.requests[1].messages)).not.toContain('outputOmittedAfterSuccess');
    expect(JSON.stringify(p.requests[1].messages)).not.toContain('original');
  });
  it.each([0, 1])('applies exact serialized byte budget at overflow %i', async overflow => {
    const t = tool(); t.definition.function.name = 'read_file';
    const c = call('c', 'read_file');
    const assistant = { role: 'assistant' as const, content: null, tool_calls: [{ id: 'c', type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"x"}' } }] };
    const toolMessage = { role: 'tool' as const, tool_call_id: 'c', content: JSON.stringify({ ok: true, value: '' }) };
    const bytes = Buffer.byteLength(JSON.stringify({ messages: [...base.messages, assistant, toolMessage, { role: 'assistant', content: '' }, { role: 'user', content: 'x'.repeat(NEXT_USER_TURN_RESERVE_CHARS) }], tools: [t.definition] }));
    const value = 'x'.repeat(MAX_CONTEXT_BYTES - bytes + overflow);
    t.execute = vi.fn().mockResolvedValue(value);
    const p = provider([c, finish('tool_calls')], [finish('stop')]);
    const result = await runAgent({ ...base, provider: p, tools: [t] });
    expect(result.status).toBe('completed');
    const output = JSON.parse((p.requests[1].messages.at(-1) as { content: string }).content);
    if (overflow) expect(output).toMatchObject({ ok: false, error: { code: 'output_too_large' } });
    else expect(output).toEqual({ ok: true, value });
  });
  it('never starts a batch when even short results do not fit', async () => {
    const t = tool();
    const messages = [{ role: 'user' as const, content: 'x'.repeat(MAX_CONTEXT_BYTES - 250) }];
    const p = provider([call(), call('d'), finish('tool_calls')]);
    const result = await runAgent({ messages, provider: p, tools: [t] });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'context_limit' }, steps: 0 });
    expect(t.execute).not.toHaveBeenCalled();
  });
  it('preserves oversized approved write results and stops before later calls', async () => {
    const write = { ...tool(), requiresApproval: true };
    const approveTool = vi.fn().mockResolvedValue({ ok: true, value: '中'.repeat(MAX_CONTEXT_BYTES) });
    const p = provider([call('a'), call('b'), finish('tool_calls')]);
    const result = await runAgent({ ...base, provider: p, tools: [write], approveTool });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'context_limit' }, steps: 1 });
    expect(approveTool).toHaveBeenCalledTimes(1);
    expect(result.messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'a', content: JSON.stringify({ ok: true, value: '中'.repeat(MAX_CONTEXT_BYTES) }) });
  });
  it('checks accumulated tool call arguments before the next request', async () => {
    const p = provider([call('c', 'unknown', 'x'.repeat(MAX_CONTEXT_BYTES)), finish('tool_calls')]);
    const result = await runAgent({ ...base, provider: p, tools: [] });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'context_limit' } });
    expect(p.requests).toHaveLength(1);
    expect(result.messages.at(-1)).toMatchObject({ role: 'assistant', tool_calls: [{ function: { arguments: 'x'.repeat(MAX_CONTEXT_BYTES) } }] });
  });
  it('returns real tool results to the next model request', async () => {
    const p = provider([call(), finish('tool_calls')], [{ type: 'text', text: 'done' }, finish('stop')]);
    const t = tool(); const events: unknown[] = [];
    const result = await runAgent({ ...base, provider: p, tools: [t], onEvent: e => events.push(e) });
    expect(result).toMatchObject({ status: 'completed', text: 'done', steps: 1 });
    expect(t.execute).toHaveBeenCalledOnce();
    expect(p.requests[1].messages.at(-1)).toEqual({ role: 'tool', tool_call_id: 'c', content: '{"ok":true,"value":"actual"}' });
    expect(events).toContainEqual({ type: 'tool_result', id: 'c', name: 'read', result: { ok: true, value: 'actual' } });
  });
  it.each([['invalid JSON', '{'], ['invalid schema', '{"path":4}'], ['unknown tool', '{}']])('does not execute %s', async (kind, args) => {
    const t = tool();
    const p = provider([call('c', kind === 'unknown tool' ? 'unknown' : 'read', args), finish('tool_calls')], [finish('stop')]);
    await runAgent({ ...base, provider: p, tools: [t] });
    expect(t.execute).not.toHaveBeenCalled();
    expect(JSON.parse((p.requests[1].messages.at(-1) as {content:string}).content).ok).toBe(false);
  });
  it.each([
    ['invalid JSON', 'read', '{', 'invalid_arguments'],
    ['invalid schema', 'read', '{"path":4}', 'invalid_arguments'],
    ['unknown tool', 'unknown', '{}', 'unknown_tool'],
  ])('rejects the entire batch before execution or approval for %s', async (_kind, name, args, errorCode) => {
    const t = { ...tool(), requiresApproval: true };
    const approveTool = vi.fn();
    const p = provider([call('first'), call('second', name, args), finish('tool_calls')], [finish('stop')]);
    const result = await runAgent({ ...base, provider: p, tools: [t], approveTool });
    expect(result.status).toBe('completed');
    expect(t.execute).not.toHaveBeenCalled();
    expect(approveTool).not.toHaveBeenCalled();
    const results = p.requests[1].messages.slice(-2) as { role: string; tool_call_id: string; content: string }[];
    expect(results.map(r => r.tool_call_id)).toEqual(['first', 'second']);
    expect(results.map(r => JSON.parse(r.content))).toMatchObject([
      { ok: false, error: { code: 'batch_invalid' } },
      { ok: false, error: { code: errorCode } },
    ]);
  });
  it('requires an injected approval and returns a rejection to the model', async () => {
    const t = { ...tool(), requiresApproval: true };
    const p = provider([call(), finish('tool_calls')], [finish('stop')]);
    const approveTool = vi.fn().mockResolvedValue({ ok: false, error: { code: 'rejected', message: 'User rejected' } });
    await runAgent({ ...base, provider: p, tools: [t], approveTool });
    expect(t.execute).not.toHaveBeenCalled(); expect(approveTool).toHaveBeenCalledOnce();
    expect(JSON.parse((p.requests[1].messages.at(-1) as {content:string}).content).error.code).toBe('rejected');
    const p2 = provider([call(), finish('tool_calls')], [finish('stop')]);
    await runAgent({ ...base, provider: p2, tools: [t] });
    expect(JSON.parse((p2.requests[1].messages.at(-1) as {content:string}).content).error.code).toBe('approval_required');
  });
  it('rejects a batch exceeding remaining steps before executing any call', async () => {
    const t = tool(); const p = provider([call('a'), finish('tool_calls')], [call('b'), call('c'), finish('tool_calls')]);
    const events: unknown[] = [];
    const result = await runAgent({ ...base, provider: p, tools: [t], maxToolSteps: 2, onEvent: e => events.push(e) });
    expect(result).toMatchObject({ status: 'step_limit', steps: 1 });
    expect(t.execute).toHaveBeenCalledTimes(1);
    expect(events.filter(e => (e as { type: string }).type === 'tool_start')).toHaveLength(1);
    expect(p.requests).toHaveLength(2);
    expect(result.messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'a' });
  });
  it('executes a batch that exactly fits the remaining step budget', async () => {
    const t = tool(); const p = provider([call('a'), call('b'), finish('tool_calls')], [finish('stop')]);
    expect(await runAgent({ ...base, provider: p, tools: [t], maxToolSteps: 2 })).toMatchObject({ status: 'completed', steps: 2 });
    expect(t.execute).toHaveBeenCalledTimes(2);
  });
  it('cancels pending approval without invoking later tools', async () => {
    const c = new AbortController(); const t = { ...tool(), requiresApproval: true };
    const p = provider([call('a'), call('b'), finish('tool_calls')]);
    const approveTool = vi.fn((_tool: AgentTool, _args: unknown, signal: AbortSignal) => new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))));
    const task = runAgent({ ...base, provider: p, tools: [t], signal: c.signal, approveTool });
    await vi.waitFor(() => expect(approveTool).toHaveBeenCalledOnce()); c.abort();
    expect((await task).status).toBe('cancelled'); expect(t.execute).not.toHaveBeenCalled(); expect(p.requests).toHaveLength(1);
  });
  it.each(['resolve', 'reject'] as const)('waits for approval to %s after cancellation', async (settlement) => {
    const controller = new AbortController();
    const t = { ...tool(), requiresApproval: true };
    const p = provider([call('a'), call('b'), finish('tool_calls')]);
    let resolveApproval!: (result: { ok: true; value: string }) => void;
    let rejectApproval!: (error: Error) => void;
    let approvalSignal: AbortSignal | undefined;
    const approveTool = vi.fn((_tool: AgentTool, _args: unknown, signal: AbortSignal) => {
      approvalSignal = signal;
      return new Promise<{ ok: true; value: string }>((resolve, reject) => {
        resolveApproval = resolve; rejectApproval = reject;
      });
    });
    let settled = false;
    const task = runAgent({ ...base, provider: p, tools: [t], signal: controller.signal, approveTool });
    void task.then(() => { settled = true; });
    await vi.waitFor(() => expect(approveTool).toHaveBeenCalledOnce());
    controller.abort();
    expect(approvalSignal?.aborted).toBe(true);
    await Promise.resolve(); await Promise.resolve();
    expect(settled).toBe(false);
    if (settlement === 'resolve') resolveApproval({ ok: true, value: 'finished' });
    else rejectApproval(new Error('stopped'));
    expect((await task).status).toBe('cancelled');
    expect(approveTool).toHaveBeenCalledOnce();
    expect(t.execute).not.toHaveBeenCalled();
    expect(p.requests).toHaveLength(1);
  });
  it('bounds cumulative text before emitting excess and never executes pending tools', async () => {
    const t = tool(); const events: unknown[] = [];
    const p = provider([call(), { type: 'text', text: 'hello' }, { type: 'text', text: 'x'.repeat(MAX_CONTEXT_BYTES) }, finish('tool_calls')]);
    const result = await runAgent({ ...base, provider: p, tools: [t], onEvent: e => events.push(e) });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'context_limit' }, steps: 0 });
    expect(events).toEqual([{ type: 'text', text: 'hello' }]);
    expect(t.execute).not.toHaveBeenCalled();
    expect(result.messages).toEqual(base.messages);
  });
  it.each([['ascii', 'x', 1], ['unicode', '中', 3]] as const)('checks exact UTF-8 streamed output budget for %s', async (_kind, character, width) => {
    const baseline = Buffer.byteLength(JSON.stringify({ messages: [...base.messages, { role: 'assistant', content: '' }, { role: 'user', content: 'x'.repeat(NEXT_USER_TURN_RESERVE_CHARS) }], tools: [] }));
    const count = Math.floor((MAX_CONTEXT_BYTES - baseline) / width);
    const prefix = character.repeat(count);
    const fitting = provider([{ type: 'text', text: prefix }, finish('stop')]);
    expect(await runAgent({ ...base, provider: fitting, tools: [] })).toMatchObject({ status: 'completed', text: prefix });
    let closed = false;
    const overflowing: AgentOptions['provider'] = { async *stream() {
      try { yield { type: 'text', text: prefix }; yield { type: 'text', text: character }; yield finish('stop'); }
      finally { closed = true; }
    } };
    const events: unknown[] = [];
    const failed = await runAgent({ ...base, provider: overflowing, tools: [], onEvent: e => events.push(e) });
    expect(failed).toMatchObject({ status: 'failed', error: { code: 'context_limit' }, messages: base.messages });
    expect(events).toEqual([{ type: 'text', text: prefix }]);
    expect(closed).toBe(true);
  });
  it('reports provider output limits as failure without running partial calls', async () => {
    const t = tool();
    const p: AgentOptions['provider'] = { async *stream() { yield call(); throw new ProviderError('output_limit'); } };
    const result = await runAgent({ ...base, provider: p, tools: [t] });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'output_limit' } });
    expect(t.execute).not.toHaveBeenCalled();
  });
  it('does not execute calls from incomplete responses', async () => {
    const t = tool();
    expect((await runAgent({ ...base, provider: provider([call(), finish('length')]), tools: [t] })).status).toBe('failed');
    expect(t.execute).not.toHaveBeenCalled();
  });
  it.each([
    ['OUTSIDE_WORKSPACE', 'outside_workspace'], ['ACCESS_DENIED', 'access_denied'],
    ['BINARY_FILE', 'binary_file'], ['TIMEOUT', 'timeout'], ['LINK_NOT_ALLOWED', 'link_not_allowed'],
    ['NOT_FOUND', 'not_found'], ['INVALID_PATH', 'invalid_path'], ['NOT_DIRECTORY', 'not_directory'],
    ['NOT_FILE', 'not_file'], ['TOO_LARGE', 'too_large'], ['IO_ERROR', 'io_error'],
  ] as const)('returns sanitized workspace failure %s', async (sourceCode, resultCode) => {
    const secret = 'C:\\private\\secret.txt';
    const t = tool(vi.fn().mockRejectedValue(new WorkspaceError(sourceCode, secret)));
    const p = provider([call(), finish('tool_calls')], [finish('stop')]);
    const events: unknown[] = [];
    const result = await runAgent({ ...base, provider: p, tools: [t], onEvent: e => events.push(e) });
    const toolResult = JSON.parse((p.requests[1].messages.at(-1) as { content: string }).content);
    expect(toolResult).toMatchObject({ ok: false, error: { code: resultCode } });
    expect(JSON.stringify({ result, events, toolResult })).not.toContain(secret.replaceAll('\\', '\\\\'));
    expect(JSON.stringify({ result, events, toolResult })).not.toContain('secret.txt');
  });
  it('maps a trusted file version mismatch to a static safe tool result', async () => {
    const error = new FileVersionMismatchError();
    error.message = 'private-secret-path';
    const t = tool(vi.fn().mockRejectedValue(error));
    const p = provider([call(), finish('tool_calls')], [finish('stop')]);
    const events: unknown[] = [];
    const result = await runAgent({ ...base, provider: p, tools: [t], onEvent: e => events.push(e) });
    expect(JSON.parse((p.requests[1].messages.at(-1) as { content: string }).content)).toEqual({
      ok: false, error: { code: 'version_mismatch', message: 'File changed since the previous chunk; restart reading.' },
    });
    expect(JSON.stringify({ result, events })).not.toContain('private-secret-path');
  });
  it('does not trust a forged file version mismatch code', async () => {
    const t = tool(vi.fn().mockRejectedValue(Object.assign(new Error('secret'), { code: 'VERSION_MISMATCH' })));
    const p = provider([call(), finish('tool_calls')], [finish('stop')]);
    await runAgent({ ...base, provider: p, tools: [t] });
    expect(JSON.parse((p.requests[1].messages.at(-1) as { content: string }).content)).toMatchObject({ ok: false, error: { code: 'tool_failed' } });
  });
  it('does not trust arbitrary errors with workspace-like codes', async () => {
    const t = tool(vi.fn().mockRejectedValue(Object.assign(new Error('private-path'), { code: 'ACCESS_DENIED' })));
    const p = provider([call(), finish('tool_calls')], [finish('stop')]);
    await runAgent({ ...base, provider: p, tools: [t] });
    expect(JSON.parse((p.requests[1].messages.at(-1) as { content: string }).content)).toMatchObject({ ok: false, error: { code: 'tool_failed' } });
    expect(JSON.stringify(p.requests[1])).not.toContain('private-path');
  });
  it('reports failed tools without fabricating success', async () => {
    const t = tool(vi.fn().mockRejectedValue(new Error('failure')));
    const p = provider([call(), finish('tool_calls')], [finish('stop')]);
    await runAgent({ ...base, provider: p, tools: [t] });
    expect(JSON.parse((p.requests[1].messages.at(-1) as {content:string}).content)).toMatchObject({ ok: false, error: { code: 'tool_failed' } });
  });
  it.each([
    ['authentication', '认证'], ['timeout', '超时'], ['network', '连接'], ['invalid_response', '无效'],
  ] as const)('reports safe %s feedback for provider failures', async (code, hint) => {
    const secret = 'sk-secret-upstream';
    const error = new ProviderError(code);
    error.message = `SDK error ${secret}`;
    const events: unknown[] = [];
    const p: AgentOptions['provider'] = { async *stream() { throw error; } };
    const result = await runAgent({ ...base, provider: p, tools: [], onEvent: e => events.push(e) });
    expect(result).toMatchObject({ status: 'failed', error: { code } });
    expect(result.error?.message).toContain(hint);
    expect(JSON.stringify({ result, events })).not.toContain(secret);
    expect(JSON.stringify({ result, events })).not.toContain('SDK error');
  });
  it('handles synchronous provider failures and cancellation safely', async () => {
    const p: AgentOptions['provider'] = { stream() { throw new ProviderError('authentication'); } };
    expect(await runAgent({ ...base, provider: p, tools: [] })).toMatchObject({ status: 'failed', error: { code: 'authentication' } });
    const cancelled: AgentOptions['provider'] = { async *stream() { throw new ProviderError('cancelled'); } };
    expect(await runAgent({ ...base, provider: cancelled, tools: [] })).toMatchObject({ status: 'cancelled' });
    const raw: AgentOptions['provider'] = { async *stream() { throw new Error('sk-secret SDK error'); } };
    const result = await runAgent({ ...base, provider: raw, tools: [] });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'agent_failed' } });
    expect(JSON.stringify(result)).not.toContain('sk-secret');
  });
  it('does not mistake callback errors for provider failures', async () => {
    const p = provider([{ type: 'text', text: 'hello' }, finish('stop')]);
    const result = await runAgent({ ...base, provider: p, tools: [], onEvent: () => { throw new ProviderError('authentication'); } });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'agent_failed' } });
  });
  it('cancels a non-cooperative pending provider', async () => {
    const c = new AbortController();
    const p: AgentOptions['provider'] = { async *stream() { await new Promise(() => {}); } };
    const task = runAgent({ ...base, provider: p, tools: [], signal: c.signal }); c.abort();
    expect((await task).status).toBe('cancelled');
  });
});
