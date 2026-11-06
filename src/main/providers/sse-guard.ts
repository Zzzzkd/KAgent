import type { ClientOptions } from 'openai';
import { fetch as sdkFetch } from 'openai/_shims/index';

// Limits apply to decoded HTTP body bytes, including SSE framing and comments.
export const MAX_STREAM_BYTES = 16 * 1024 * 1024;
export const MAX_SSE_EVENT_BYTES = 2 * 1024 * 1024;

export class SSEOutputLimitError extends Error {
  constructor() {
    super('Model stream exceeded the output limit.');
    this.name = 'SSEOutputLimitError';
  }
}

type ByteStream = AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>;

async function* readBody(body: ByteStream): AsyncGenerator<Uint8Array> {
  if (!('getReader' in body)) {
    const iterator = body[Symbol.asyncIterator]();
    let done = false;
    try {
      while (true) {
        const result = await iterator.next();
        if (result.done) { done = true; return; }
        yield result.value;
      }
    } finally {
      if (!done) {
        // Cleanup failures must not obscure a transport limit or cancellation.
        try { await iterator.return?.(); } catch { /* best effort */ }
      }
    }
  }
  const reader = (body as ReadableStream<Uint8Array>).getReader();
  let done = false;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) { done = true; return; }
      yield result.value;
    }
  } finally {
    try { if (!done) await reader.cancel(); } catch { /* best effort */ }
    finally { reader.releaseLock(); }
  }
}

/** Split on exactly the delimiters accepted by this SDK's iterSSEChunks. */
async function* limitBody(body: ByteStream, totalLimit: number, eventLimit: number): AsyncGenerator<Uint8Array> {
  let total = 0;
  let event = 0;
  let previous = 0;
  let suffix = 0;
  for await (const raw of readBody(body)) {
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    let start = 0;
    for (let i = 0; i < bytes.length; i++) {
      if (++total > totalLimit || ++event > eventLimit) throw new SSEOutputLimitError();
      const byte = bytes[i];
      suffix = ((suffix << 8) | byte) >>> 0;
      const boundary = (previous === 10 && byte === 10) || (previous === 13 && byte === 13) || suffix === 0x0d0a0d0a;
      previous = byte;
      if (boundary) {
        yield bytes.subarray(start, i + 1);
        start = i + 1;
        event = 0;
        previous = 0;
        suffix = 0;
      }
    }
    if (start < bytes.length) yield bytes.subarray(start);
  }
}

/** Do not mutate the supplied fetch, response, request options, or TLS agent. */
export function guardedFetch(
  fetchImpl: NonNullable<ClientOptions['fetch']> = sdkFetch,
  limits = { total: MAX_STREAM_BYTES, event: MAX_SSE_EVENT_BYTES },
): NonNullable<ClientOptions['fetch']> {
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    if (!response.ok || !response.body) return response;
    const body = limitBody(response.body as unknown as ByteStream, limits.total, limits.event);
    // SDK reads the body as an async iterable. Proxy preserves status, headers,
    // and branded response methods for both node-fetch and Web Response.
    return new Proxy(response, {
      get(target, property) {
        if (property === 'body') return body;
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
}
