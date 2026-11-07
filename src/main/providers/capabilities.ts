import { randomUUID } from 'node:crypto';
import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import { ProviderError, type DeepSeekEvent, type DeepSeekRequest } from './deepseek';

export interface ProviderCapabilities {
  toolCalls: 'verified' | 'unverified' | 'unavailable';
  contextBytes: number;
  contextMessages: number;
  maxOutputChars: number;
  usage: 'reported' | 'not_reported';
}

/** OpenAI-compatible transport alone does not prove that a selected model calls tools. */
export const CONSERVATIVE_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  toolCalls: 'unverified', contextBytes: 48_000, contextMessages: 100,
  maxOutputChars: 1024 * 1024, usage: 'not_reported'
});

export function boundedCapabilities(value: ProviderCapabilities): ProviderCapabilities {
  if (!['verified', 'unverified', 'unavailable'].includes(value.toolCalls) ||
      !Number.isSafeInteger(value.contextBytes) || value.contextBytes < 1024 || value.contextBytes > 48_000 ||
      !Number.isSafeInteger(value.contextMessages) || value.contextMessages < 2 || value.contextMessages > 100 ||
      !Number.isSafeInteger(value.maxOutputChars) || value.maxOutputChars < 1 || value.maxOutputChars > 1024 * 1024 ||
      !['reported', 'not_reported'].includes(value.usage)) throw new TypeError('Invalid provider capabilities');
  return { ...value };
}

/** A read-only probe: it never executes the emitted call or sends project content. */
export async function probeToolCalls(provider: { stream(request: DeepSeekRequest): AsyncIterable<DeepSeekEvent> },
  signal?: AbortSignal): Promise<'verified' | 'unavailable'> {
  const nonce = randomUUID();
  const tool: ChatCompletionTool = { type: 'function', function: { name: 'capability_check',
    description: 'Return the supplied nonce without changing any state.', parameters: {
      type: 'object', properties: { nonce: { type: 'string', enum: [nonce] } },
      required: ['nonce'], additionalProperties: false } } };
  let matched = false, count = 0, finish: string | null = null;
  try {
    for await (const event of provider.stream({ messages: [
      { role: 'system', content: 'Call capability_check with the exact nonce. Do not answer in text.' },
      { role: 'user', content: nonce }
    ], tools: [tool], signal })) {
      if (event.type === 'tool_call') {
        count++;
        let args: unknown;
        try { args = JSON.parse(event.arguments); } catch { return 'unavailable'; }
        if (event.name !== 'capability_check' || !args || typeof args !== 'object' ||
            Object.keys(args).length !== 1 || (args as { nonce?: unknown }).nonce !== nonce) return 'unavailable';
        matched = true;
      }
      if (event.type === 'finish') finish = event.reason;
    }
  } catch (error) {
    if (error instanceof ProviderError && error.code === 'invalid_response') return 'unavailable';
    throw error;
  }
  return matched && count === 1 && finish === 'tool_calls' ? 'verified' : 'unavailable';
}
