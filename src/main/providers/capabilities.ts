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

/** Local serialized-byte ceiling, independent of a provider's token window. */
export const MAX_PROVIDER_CONTEXT_BYTES = 512_000;

// Verified against https://api-docs.deepseek.com/quick_start/pricing on 2026-11-10:
// Flash and V4 Pro have a 1M-token window and up to 384K output tokens. Both old
// Flash names route to the current Flash model. 512,000 serialized UTF-8 bytes
// conservatively leave room for output; bytes are only a proxy, not a token guarantee.
const LARGE_CONTEXT_DEEPSEEK_MODELS = new Set([
  'deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp',
]);

/** An unrecognized model or compatible gateway keeps the conservative budget. */
export function resolveProviderCapabilities(config: { baseURL?: string; model: string }): ProviderCapabilities {
  const endpoint = (config.baseURL ?? 'https://api.deepseek.com').replace(/\/+$/, '');
  // Match the entire configured endpoint, including its path. Do not trust model
  // names on proxies, lookalike domains, credentials, ports, queries or fragments.
  const official = endpoint === 'https://api.deepseek.com' || endpoint === 'https://api.deepseek.com/v1';
  return { ...CONSERVATIVE_PROVIDER_CAPABILITIES,
    ...(official && LARGE_CONTEXT_DEEPSEEK_MODELS.has(config.model) && { contextBytes: MAX_PROVIDER_CONTEXT_BYTES }) };
}

export function boundedCapabilities(value: ProviderCapabilities): ProviderCapabilities {
  if (!['verified', 'unverified', 'unavailable'].includes(value.toolCalls) ||
      !Number.isSafeInteger(value.contextBytes) || value.contextBytes < 1024 || value.contextBytes > MAX_PROVIDER_CONTEXT_BYTES ||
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
