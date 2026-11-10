import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { contextBytes, exceedsContextBudget, runAgent, type AgentEvent, type AgentTool } from '../../../src/main/agent/loop';
import { CONSERVATIVE_PROVIDER_CAPABILITIES, resolveProviderCapabilities } from '../../../src/main/providers/capabilities';
import type { DeepSeekEvent, DeepSeekRequest } from '../../../src/main/providers/deepseek';
import { fileChangeTools } from '../../../src/main/tools/builtins/changes';
import { fileContext, validateFiles } from '../../../src/shared/attachments';

function provider(...turns: DeepSeekEvent[][]) {
  const requests: DeepSeekRequest[] = [];
  return { requests, async *stream(request: DeepSeekRequest) {
    requests.push(request);
    const turn = turns.shift();
    if (!turn) throw new Error('Unexpected provider request');
    yield* turn;
  } };
}

const officialCapabilities = () => resolveProviderCapabilities({ baseURL: 'https://api.deepseek.com', model: 'deepseek-flash' });
const finish = (reason: string): DeepSeekEvent => ({ type: 'finish', reason });
const version = 'a'.repeat(64);

function attachmentWriteScenario() {
  const files = [{ name: 'apple.md', content: '原始附件\n'.repeat(1300) }];
  validateFiles(files);
  const messages: ChatCompletionMessageParam[] = [
    { role: 'system', content: 'Only report file changes that actually succeeded.' },
    { role: 'user', content: fileContext('将其放到当前项目下', files) },
  ];
  const tools: AgentTool[] = fileChangeTools.map(tool => ({
    definition: JSON.parse(JSON.stringify(tool.definition)), schema: tool.schema,
    permission: tool.permission, contextRetention: tool.contextRetention,
    requiresApproval: true, execute: vi.fn(),
  }));
  const inputs = [
    { path: 'apple.md', operation: 'create', content: '正文段落\n'.repeat(400) + '末尾标记', description: 'Create the first section' },
    ...[1, 2].map(index => ({ path: 'apple.md', expectedVersion: version,
      edits: [{ oldText: '末尾标记', newText: '追加内容\n'.repeat(800) + '末尾标记' }], description: `Append section ${index}` })),
  ];
  // Exercise the real builtin write schemas, including their individual byte limits.
  for (const [index, args] of inputs.entries()) expect(tools[index ? 1 : 0].schema.safeParse(args).success).toBe(true);
  const calls = inputs.map((args, index): Extract<DeepSeekEvent, { type: 'tool_call' }> => ({
    type: 'tool_call', id: `write-${index}`, index: 0,
    name: index ? 'propose_file_patch' : 'propose_file_change', arguments: JSON.stringify(args),
  }));
  const reasoning = calls.map((_, index) => `${index}:` + '继续处理附件内容。'.repeat(250));
  const p = provider(...calls.map((call, index): DeepSeekEvent[] => [
    { type: 'reasoning', text: reasoning[index], continuation: true }, call, finish('tool_calls'),
  ]), [{ type: 'text', text: '已保存到 apple.md。' }, finish('stop')]);
  const receipts = calls.map(call => ({ ok: true as const, value: { status: 'approved', path: 'apple.md', changeId: call.id } }));
  const approveTool = vi.fn(async (_tool: AgentTool, _args: unknown, _signal: AbortSignal, callId?: string) =>
    receipts[calls.findIndex(call => call.id === callId)]);
  return { messages, tools, p, inputs, calls, reasoning, receipts, approveTool };
}

describe('model-specific context in tool runs', () => {
  it('finishes attachment writes above 48 KB without dropping reasoning, user input or write receipts', async () => {
    const f = attachmentWriteScenario();
    const originalMessages = structuredClone(f.messages);
    const capabilities = officialCapabilities();
    const result = await runAgent({ messages: f.messages, tools: f.tools, provider: f.p, approveTool: f.approveTool, capabilities });
    expect(result).toMatchObject({ status: 'completed', steps: 3, text: '已保存到 apple.md。', reasoning: f.reasoning.join('\n\n') });
    expect(f.approveTool).toHaveBeenCalledTimes(3);
    expect(f.p.requests).toHaveLength(4);
    expect(f.messages).toEqual(originalMessages);
    for (const [index, args] of f.inputs.entries()) expect(f.approveTool.mock.calls[index][1]).toEqual(args);
    for (const request of f.p.requests) {
      expect(request.messages.slice(0, originalMessages.length)).toEqual(originalMessages);
      expect(exceedsContextBudget(request.messages, request.tools ?? [], capabilities.contextBytes, capabilities.contextMessages)).toBe(false);
      // Every emitted tool call is paired with exactly one actual result before another request.
      const pending = new Set<string>();
      for (const message of request.messages) {
        if (message.role === 'assistant') for (const call of message.tool_calls ?? []) pending.add(call.id);
        if (message.role === 'tool') { expect(pending.delete(message.tool_call_id)).toBe(true); }
      }
      expect(pending.size).toBe(0);
    }
    const finalRequest = f.p.requests.at(-1)!;
    expect(contextBytes({ messages: finalRequest.messages, tools: finalRequest.tools })).toBeGreaterThan(CONSERVATIVE_PROVIDER_CAPABILITIES.contextBytes);
    for (const [index, call] of f.calls.entries()) {
      expect(finalRequest.messages.find(message => message.role === 'assistant' && message.tool_calls?.some(item => item.id === call.id)))
        .toMatchObject({ reasoning_content: f.reasoning[index], tool_calls: [{ id: call.id, function: { arguments: call.arguments } }] });
      expect(finalRequest.messages.find(message => message.role === 'tool' && message.tool_call_id === call.id))
        .toMatchObject({ content: JSON.stringify(f.receipts[index]) });
    }
  });

  it('still stops the same run at the conservative budget and preserves the already executed write', async () => {
    const f = attachmentWriteScenario();
    const result = await runAgent({ messages: f.messages, tools: f.tools, provider: f.p, approveTool: f.approveTool,
      capabilities: CONSERVATIVE_PROVIDER_CAPABILITIES });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'context_limit' }, steps: 1 });
    expect(f.approveTool).toHaveBeenCalledTimes(1);
    expect(result.messages.find(message => message.role === 'tool' && message.tool_call_id === f.calls[0].id))
      .toMatchObject({ content: JSON.stringify(f.receipts[0]) });
    for (const request of f.p.requests) expect(exceedsContextBudget(request.messages, request.tools ?? [])).toBe(false);
  });

  it('fits a Unicode read chunk against the selected larger budget with accurate continuation', async () => {
    const capabilities = officialCapabilities();
    const messages: ChatCompletionMessageParam[] = [{ role: 'user', content: 'x'.repeat(capabilities.contextBytes - 18_000) }];
    const value = { content: '中文😀'.repeat(2500), offset: 13, nextOffset: null, truncated: false, version };
    const read: AgentTool = {
      definition: { type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } },
      schema: z.object({ path: z.string() }).strict(), execute: vi.fn(async () => value),
      permission: 'read', contextRetention: 'evictable_read', contextFormat: 'file_chunk',
    };
    const p = provider([{ type: 'tool_call', id: 'read', name: 'read_file', arguments: '{"path":"apple.md"}', index: 0 }, finish('tool_calls')], [finish('stop')]);
    const events: AgentEvent[] = [];
    const result = await runAgent({ messages, tools: [read], provider: p, capabilities, onEvent: event => events.push(event) });
    expect(result.status).toBe('completed');
    expect(p.requests).toHaveLength(2);
    const output = JSON.parse((p.requests[1].messages.at(-1) as { content: string }).content);
    expect(output).toMatchObject({ ok: true, value: { offset: 13, version, truncated: true, contextLimited: true } });
    expect(output.value.content.length).toBeGreaterThan(0);
    expect(output.value.content.length).toBeLessThan(value.content.length);
    expect(value.content.startsWith(output.value.content)).toBe(true);
    expect(output.value.nextOffset).toBe(value.offset + Array.from(output.value.content).length);
    expect(output.value.content.endsWith('\ud83d')).toBe(false);
    expect(events).toContainEqual({ type: 'tool_result', id: 'read', name: 'read_file', result: output });
    expect(exceedsContextBudget(p.requests[1].messages, p.requests[1].tools ?? [], capabilities.contextBytes, capabilities.contextMessages)).toBe(false);
    expect(exceedsContextBudget(p.requests[1].messages, p.requests[1].tools ?? [])).toBe(true);
  });
});
