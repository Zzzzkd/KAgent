import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { runAgent, type AgentTool } from '../../../src/main/agent/loop';
import { boundedCapabilities, CONSERVATIVE_PROVIDER_CAPABILITIES, MAX_PROVIDER_CONTEXT_BYTES, probeToolCalls, resolveProviderCapabilities } from '../../../src/main/providers/capabilities';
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

  it('enforces capability budgets and rejects limits above the local ceiling', async () => {
    expect(() => boundedCapabilities({ ...CONSERVATIVE_PROVIDER_CAPABILITIES, contextBytes: MAX_PROVIDER_CONTEXT_BYTES + 1 }))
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

  it.each(['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'])(
    'resolves the documented budget for official %s endpoints', model => {
      for (const baseURL of [undefined, 'https://api.deepseek.com', 'https://api.deepseek.com/', 'https://api.deepseek.com/v1', 'https://api.deepseek.com/v1/']) {
        const capabilities = resolveProviderCapabilities({ baseURL, model });
        expect(capabilities).toEqual({ ...CONSERVATIVE_PROVIDER_CAPABILITIES, contextBytes: MAX_PROVIDER_CONTEXT_BYTES });
        expect(boundedCapabilities(capabilities)).toEqual(capabilities);
      }
    });

  it.each([
    'https://gateway.example/v1', 'https://api.deepseek.com.example/v1', 'https://deepseek.com/v1',
    'http://api.deepseek.com', 'https://api.deepseek.com:443', 'https://api.deepseek.com:8443',
    'https://user@api.deepseek.com', 'https://api.deepseek.com@other.example',
    'https://api.deepseek.com/v1?key=value', 'https://api.deepseek.com/v1#fragment',
    'https://api.deepseek.com/anthropic', 'https://api.deepseek.com/beta',
    'https://api.deepseek.com/v1/chat/completions', 'https://api.deepseek.com/v10',
    'https://api.deepseek.com/v1/../v1', 'https://api.deepseek.com/v1\n', '', 'not a URL',
  ])('keeps the conservative budget for an unrecognized endpoint %j', baseURL => {
    expect(resolveProviderCapabilities({ baseURL, model: 'deepseek-flash' })).toEqual(CONSERVATIVE_PROVIDER_CAPABILITIES);
  });

  it.each(['deepseek-chat', 'deepseek-reasoner', 'deepseek-flash-custom', 'DeepSeek-Flash', '', 'other-model'])(
    'keeps the conservative budget for an unrecognized model %j', model => {
      expect(resolveProviderCapabilities({ baseURL: 'https://api.deepseek.com', model })).toEqual(CONSERVATIVE_PROVIDER_CAPABILITIES);
    });

  it.each([1023, 48_000.5, MAX_PROVIDER_CONTEXT_BYTES + 1, Number.MAX_SAFE_INTEGER, NaN, Infinity])(
    'rejects an invalid context byte budget %s', contextBytes => {
      expect(() => boundedCapabilities({ ...CONSERVATIVE_PROVIDER_CAPABILITIES, contextBytes }))
        .toThrow('Invalid provider capabilities');
    });

  it('keeps default capabilities unchanged across resolved profiles', () => {
    const known = resolveProviderCapabilities({ model: 'deepseek-flash' });
    known.contextBytes = 1024;
    expect(CONSERVATIVE_PROVIDER_CAPABILITIES.contextBytes).toBe(48_000);
    expect(resolveProviderCapabilities({ model: 'deepseek-flash' }).contextBytes).toBe(MAX_PROVIDER_CONTEXT_BYTES);
    expect(resolveProviderCapabilities({ model: 'other-model' }).contextBytes).toBe(48_000);
  });
});
