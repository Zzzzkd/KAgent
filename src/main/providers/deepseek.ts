import type { ClientOptions } from 'openai';
import type { ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions';
const MAX_STREAM_BYTES = 16 * 1024 * 1024;
const MAX_SSE_EVENT_BYTES = 2 * 1024 * 1024;
class SSEOutputLimitError extends Error {}

/** Reasoning "auto" omits the parameter, so endpoints without support keep working. */
export type EffortValue = 'auto' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
export interface DeepSeekConfig {
  apiKey: string; model: string; baseURL?: string; timeoutMs?: number;
  reasoningEffort?: EffortValue;
  /** "flat" -> reasoning_effort; "nested" -> reasoning:{effort}. */
  effortFormat?: 'flat' | 'nested';
}
export interface DeepSeekRequest { messages: ChatCompletionMessageParam[]; tools?: ChatCompletionTool[]; signal?: AbortSignal }
export type DeepSeekEvent =
  | { type: 'reasoning'; text: string; continuation?: boolean }
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; arguments: string; index: number }
  | { type: 'finish'; reason: string | null };
export type ProviderErrorCode = 'cancelled' | 'authentication' | 'timeout' | 'network' | 'invalid_response' | 'output_limit';
export class ProviderError extends Error {
  constructor(public readonly code: ProviderErrorCode, public readonly status?: number) {
    const messages: Record<ProviderErrorCode, string> = {
      cancelled: 'Model request was cancelled.', authentication: 'Model authentication failed.',
      timeout: 'Model request timed out.', network: 'Model request failed. Check the network and service configuration.',
      invalid_response: 'Model returned an invalid response.', output_limit: 'Model output exceeded the output limit.',
    };
    super(messages[code]); this.name = 'ProviderError';
  }
}
export const MAX_TOOL_CALL_CHARS = 1024 * 1024;
export const MAX_TOOL_CALLS = 128;
type PendingTool = { id: string; name: string; arguments: string };

// Race even injected fetch implementations and readers that do not honor AbortSignal.
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) { void promise.catch(() => {}); return Promise.reject(new Error('aborted')); }
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('aborted'));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => { signal.removeEventListener('abort', abort); resolve(value); },
      error => { signal.removeEventListener('abort', abort); reject(error); });
  });
}

function discardBody(body: unknown): void {
  const stream = body as { cancel?: () => Promise<unknown>; destroy?: () => void } | null;
  try { if (stream?.cancel) void Promise.resolve(stream.cancel()).catch(() => {}); else stream?.destroy?.(); } catch { /* best effort */ }
}

type Body = ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;
async function* bodyBytes(body: Body, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  if ('getReader' in body) {
    const reader = body.getReader();
    let done = false;
    try {
      while (true) {
        const result = await abortable(reader.read(), signal);
        if (result.done) { done = true; return; }
        yield result.value;
      }
    } finally {
      if (!done) { try { void reader.cancel().catch(() => {}).finally(() => { try { reader.releaseLock(); } catch { /* best effort */ } }); } catch { /* best effort */ } }
      try { reader.releaseLock(); } catch { /* pending read */ }
    }
  } else {
    const iterator = body[Symbol.asyncIterator]();
    let done = false;
    try {
      while (true) {
        const result = await abortable(Promise.resolve(iterator.next()), signal);
        if (result.done) { done = true; return; }
        yield result.value;
      }
    } finally { if (!done) { try { (body as { destroy?: () => void }).destroy?.(); } catch { /* best effort */ } try { void Promise.resolve(iterator.return?.()).catch(() => {}); } catch { /* best effort */ } } }
  }
}

// WHATWG SSE line semantics: CR, LF, CRLF (including split/mixed delimiters),
// multiline data and comments. Limits count raw decoded HTTP bytes, not characters.
async function* events(body: Body, signal: AbortSignal): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
  function decode(bytes?: Uint8Array, stream = false): string {
    try { return decoder.decode(bytes, { stream }); }
    catch { throw new ProviderError('invalid_response'); }
  }
  let total = 0, eventBytes = 0, line = '', data: string[] = [], eventType = '';
  let skipLF = false, resetAfterCR = false, first = true;
  function processLine(): string | undefined {
    let current = line; line = '';
    if (first) { first = false; if (current.startsWith('\ufeff')) current = current.slice(1); }
    if (current === '') {
      if (eventType && eventType !== 'message') throw new ProviderError('invalid_response');
      const result = data.length ? data.join('\n') : undefined;
      data = []; eventType = ''; return result;
    }
    if (current.startsWith(':')) return undefined;
    const colon = current.indexOf(':');
    const field = colon < 0 ? current : current.slice(0, colon);
    let value = colon < 0 ? '' : current.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') {
      if (data.length >= 65536) throw new SSEOutputLimitError();
      data.push(value);
    }
    if (field === 'event') eventType = value;
    return undefined;
  }
  for await (const bytes of bodyBytes(body, signal)) {
    let start = 0;
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      if (skipLF && b !== 10 && resetAfterCR) eventBytes = 0;
      if (++total > MAX_STREAM_BYTES || ++eventBytes > MAX_SSE_EVENT_BYTES) throw new SSEOutputLimitError();
      if (skipLF) {
        skipLF = false;
        if (b === 10) { if (resetAfterCR) eventBytes = 0; resetAfterCR = false; start = i + 1; continue; }
        resetAfterCR = false;
      }
      if (b === 10 || b === 13) {
        // A line ending cannot occur inside a UTF-8 code point. Flush here,
        // rather than allowing an incomplete sequence to cross an SSE line.
        line += decode(bytes.subarray(start, i));
        const blank = line === '' || (first && line === '\ufeff');
        const result = processLine();
        start = i + 1;
        if (b === 13) { skipLF = true; resetAfterCR = blank; }
        else if (blank) eventBytes = 0;
        if (result !== undefined) yield result;
      }
    }
    line += decode(bytes.subarray(start), true);
  }
  // EOF does not dispatch a partial SSE event.
  decode();
}

/** No upstream response, request, credentials, or thrown error is logged or retained. */
const EFFORT_VALUES = new Set<EffortValue>(['minimal', 'low', 'medium', 'high', 'xhigh']);
/** Pure helper: only an explicitly selected, known effort reaches the wire. */
export function reasoningParams(effort: EffortValue = 'auto', format: 'flat' | 'nested' = 'flat'): Record<string, unknown> {
  if (effort === 'auto' || !EFFORT_VALUES.has(effort)) return {};
  return format === 'nested' ? { reasoning: { effort } } : { reasoning_effort: effort };
}

export class DeepSeekProvider {
  readonly #apiKey: string;
  readonly #model: string;
  readonly #baseURL: string;
  readonly #timeout: number;
  readonly #effort: EffortValue;
  readonly #effortFormat: 'flat' | 'nested';
  readonly #fetch: NonNullable<ClientOptions['fetch']>;
  constructor(config: DeepSeekConfig, options: { fetch?: ClientOptions['fetch'] } = {}) {
    this.#apiKey = config.apiKey; this.#model = config.model;
    this.#baseURL = config.baseURL ?? 'https://api.deepseek.com';
    this.#timeout = config.timeoutMs ?? 60_000;
    this.#effort = config.reasoningEffort ?? 'auto';
    this.#effortFormat = config.effortFormat ?? 'flat';
    this.#fetch = options.fetch ?? (globalThis.fetch as NonNullable<ClientOptions['fetch']>);
  }
  async *stream(request: DeepSeekRequest): AsyncGenerator<DeepSeekEvent> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    request.signal?.addEventListener('abort', onAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.#timeout);
    const pending = new Map<number, PendingTool>();
    let finishReason: string | null = null, toolChars = 0, done = false;
    try {
      if (request.signal?.aborted) throw new ProviderError('cancelled');
      const endpoint = new URL(this.#baseURL);
      if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new ProviderError('network');
      const url = `${endpoint.href.replace(/\/+$/, '')}/chat/completions`;
      const fetching = Promise.resolve(this.#fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.#apiKey}` },
        // Omit tools for chat-only sessions; APIs reject an empty tools array.
        // Reasoning effort is opt-in: "auto" adds nothing to the wire format.
        body: JSON.stringify({ model: this.#model, messages: request.messages,
          ...(request.tools?.length ? { tools: request.tools } : {}), stream: true,
          ...reasoningParams(this.#effort, this.#effortFormat) }),
        signal: controller.signal, redirect: 'error',
      }));
      // A nonconforming injected fetch may resolve after cancellation.
      void fetching.then(response => { if (controller.signal.aborted) discardBody(response.body); }, () => {});
      const response = await abortable(fetching, controller.signal);
      if (!response.ok) {
        // Never read error bodies, which can be arbitrarily large or secret-bearing.
        discardBody(response.body);
        throw new ProviderError(response.status === 401 ? 'authentication' : 'network', response.status);
      }
      if (!response.body) throw new ProviderError('invalid_response');
      for await (const data of events(response.body as unknown as Body, controller.signal)) {
        if (controller.signal.aborted) throw new Error('aborted');
        if (data === '[DONE]') { done = true; break; }
        let chunk: any;
        try { chunk = JSON.parse(data); } catch { throw new ProviderError('invalid_response'); }
        if (!chunk || chunk.error != null || !Array.isArray(chunk.choices)) throw new ProviderError('invalid_response');
        if (chunk.choices.length > 1) throw new ProviderError('invalid_response');
        if (chunk.choices.length === 0) continue;
        const choice = chunk.choices[0];
        if (!choice || typeof choice !== 'object' || (choice.index != null && choice.index !== 0) ||
          !choice.delta || typeof choice.delta !== 'object' || Array.isArray(choice.delta)) throw new ProviderError('invalid_response');
        if (finishReason !== null && (choice.finish_reason != null || Object.values(choice.delta).some(value =>
          value != null && value !== '' && (!Array.isArray(value) || value.length > 0)))) throw new ProviderError('invalid_response');
        if (choice.delta.reasoning_content != null && typeof choice.delta.reasoning_content !== 'string') throw new ProviderError('invalid_response');
        if (choice.delta.content != null && typeof choice.delta.content !== 'string') throw new ProviderError('invalid_response');
        if (choice.delta.tool_calls != null && !Array.isArray(choice.delta.tool_calls)) throw new ProviderError('invalid_response');
        for (const part of choice.delta.tool_calls ?? []) {
          if (!part || !Number.isSafeInteger(part.index) || part.index < 0 ||
            (part.type != null && part.type !== 'function') ||
            (part.id != null && typeof part.id !== 'string') ||
            (part.function != null && (typeof part.function !== 'object' || Array.isArray(part.function))) ||
            (part.function?.name != null && typeof part.function.name !== 'string') ||
            (part.function?.arguments != null && typeof part.function.arguments !== 'string')) throw new ProviderError('invalid_response');
          let tool = pending.get(part.index);
          if (!tool) { if (pending.size >= MAX_TOOL_CALLS) throw new ProviderError('output_limit'); tool = { id: '', name: '', arguments: '' }; pending.set(part.index, tool); }
          const id = part.id ?? '', name = part.function?.name ?? '', args = part.function?.arguments ?? '';
          const size = id.length + name.length + args.length;
          if (size > MAX_TOOL_CALL_CHARS - toolChars) throw new ProviderError('output_limit');
          toolChars += size; tool.id += id; tool.name += name; tool.arguments += args;
        }
        if (choice.finish_reason != null) {
          if (typeof choice.finish_reason !== 'string' || !choice.finish_reason) throw new ProviderError('invalid_response');
          finishReason = choice.finish_reason;
        }
        // Publish model output only after all fields in this choice have been checked
        // and its tool/finish state has been accumulated successfully.
        const reasoning = choice.delta.reasoning_content ?? (typeof choice.delta.reasoning === 'string' ? choice.delta.reasoning : undefined);
        if (reasoning) yield { type: 'reasoning', text: reasoning,
          ...(choice.delta.reasoning_content != null && { continuation: true }) };
        if (choice.delta.content) yield { type: 'text', text: choice.delta.content };
      }
      if (controller.signal.aborted) throw new Error('aborted');
      if (!done || !finishReason || (pending.size > 0 && finishReason !== 'tool_calls')) throw new ProviderError('invalid_response');
      const calls = [...pending.entries()].sort(([a], [b]) => a - b);
      if ((finishReason === 'tool_calls' && calls.length === 0) || calls.some(([, tool]) => !tool.id || !tool.name)) throw new ProviderError('invalid_response');
      // Validate the whole batch before emitting any call: one malformed sibling
      // must never permit partial execution of otherwise valid calls.
      for (const [, tool] of calls) {
        let args: unknown;
        try { args = JSON.parse(tool.arguments); } catch { throw new ProviderError('invalid_response'); }
        if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new ProviderError('invalid_response');
      }
      for (const [index, tool] of calls) {
        if (controller.signal.aborted) throw new Error('aborted');
        yield { type: 'tool_call', index, ...tool };
      }
      if (controller.signal.aborted) throw new Error('aborted');
      yield { type: 'finish', reason: finishReason };
    } catch (error: unknown) {
      if (request.signal?.aborted) throw new ProviderError('cancelled');
      if (timedOut) throw new ProviderError('timeout');
      if (error instanceof ProviderError) throw error;
      if (error instanceof SSEOutputLimitError) throw new ProviderError('output_limit');
      if (error instanceof TypeError && !controller.signal.aborted) throw new ProviderError('network');
      throw new ProviderError('network');
    } finally {
      clearTimeout(timer); request.signal?.removeEventListener('abort', onAbort); controller.abort();
    }
  }
}
