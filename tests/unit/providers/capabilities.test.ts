import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { runAgent, type AgentTool } from '../../../src/main/agent/loop';
import { boundedCapabilities, CONSERVATIVE_PROVIDER_CAPABILITIES, probeToolCalls } from '../../../src/main/providers/capabilities';
import type { DeepSeekRequest } from '../../../src/main/providers/deepseek';

describe('provider capability boundary', () => {
  it('probes a tool call without executing it and rejects a plain-text substitute', async () => {
    const verified = await probeToolCalls({ async *stream(request: DeepSeekRequest) {
      const nonce = request.messages[1].content;
      yield { type: 'tool_call' as const, id: 'probe', index: 0, name: 'capability_check',
        arguments: JSON.stringify({ nonce }) };
      yield { type: 'finish' as const, reason: 'tool_calls' };
    } });
    expect(verified).toBe('verified');
    const unavailable = await probeToolCalls({ async *stream() {
      yield { type: 'text' as const, text: 'I can call tools.' };
      yield { type: 'finish' as const, reason: 'stop' };
    } });
    expect(unavailable).toBe('unavailable');
  });

  it('degrades a model without tool calls to chat and never executes a file tool', async () => {
    const execute = vi.fn().mockResolvedValue('changed');
    const tool: AgentTool = { definition: { type: 'function', function: { name: 'write_file',
      description: 'test', parameters: { type: 'object', properties: {} } } },
      schema: z.object({}), execute, permission: 'file_write' };
    const requests: DeepSeekRequest[] = [];
    const provider = { async *stream(request: DeepSeekRequest) {
      requests.push(request);
      yield { type: 'text' as const, text: 'Chat only.' };
      yield { type: 'finish' as const, reason: 'stop' };
    } };
    const result = await runAgent({ provider, messages: [{ role: 'user', content: 'hello' }], tools: [tool],
      capabilities: { ...CONSERVATIVE_PROVIDER_CAPABILITIES, toolCalls: 'unavailable' } });
    expect(result.status).toBe('completed');
    expect(requests[0].tools).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });

  it('enforces capability budgets and rejects claimed unsupported larger limits', async () => {
    expect(() => boundedCapabilities({ ...CONSERVATIVE_PROVIDER_CAPABILITIES, contextBytes: 100_000 }))
      .toThrow('Invalid provider capabilities');
    const requests: DeepSeekRequest[] = [];
    const provider = { async *stream(request: DeepSeekRequest) {
      requests.push(request);
      yield { type: 'text' as const, text: 'overflow' };
      yield { type: 'finish' as const, reason: 'stop' };
    } };
    const result = await runAgent({ provider, messages: [{ role: 'user', content: 'hello' }], tools: [],
      capabilities: { ...CONSERVATIVE_PROVIDER_CAPABILITIES, maxOutputChars: 3 } });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'output_limit' } });
    expect(requests).toHaveLength(1);
  });
});
