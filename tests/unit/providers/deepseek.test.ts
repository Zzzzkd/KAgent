import { describe, expect, it, vi } from 'vitest';
import { DeepSeekProvider, ProviderError, MAX_TOOL_CALL_CHARS, MAX_TOOL_CALLS, reasoningParams } from '../../../src/main/providers/deepseek';
import { runAgent } from '../../../src/main/agent/loop';
import { z } from 'zod';

const secret = 'secret-test-key';
const makeProvider = (fetch: NonNullable<ConstructorParameters<typeof DeepSeekProvider>[1]>['fetch']) =>
  new DeepSeekProvider({ apiKey: secret, model: 'deepseek-chat' }, { fetch });
const request = { messages: [{ role: 'user' as const, content: 'hello' }] };
async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const item of iterable) result.push(item);
  return result;
}
const sse = (...chunks: unknown[]) => new Response(
  chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
  { status: 200, headers: { 'content-type': 'text/event-stream' } },
);
const chunk = (delta: object, finish_reason: string | null = null) => ({
  id: 'test', object: 'chat.completion.chunk', created: 0, model: 'deepseek-chat',
  choices: [{ index: 0, delta, finish_reason }],
});

describe('DeepSeekProvider', () => {
  it('streams text and accumulates interleaved tool call fragments', async () => {
    const fetch = vi.fn().mockResolvedValue(sse(
      chunk({ content: 'Hi' }),
      chunk({ tool_calls: [
        { index: 1, id: 'call_b', function: { name: 'read', arguments: '{"p":' } },
        { index: 0, id: 'call_a', function: { name: 'list', arguments: '{' } },
      ] }),
      chunk({ content: '!' , tool_calls: [
        { index: 0, function: { arguments: '}' } },
        { index: 1, function: { arguments: '"x"}' } },
      ] }),
      chunk({}, 'tool_calls'),
    ));
    const provider = makeProvider(fetch);
    expect(JSON.stringify(provider)).not.toContain(secret);
    const events = await collect(provider.stream(request));
    expect(events).toEqual([
      { type: 'text', text: 'Hi' }, { type: 'text', text: '!' },
      { type: 'tool_call', index: 0, id: 'call_a', name: 'list', arguments: '{}' },
      { type: 'tool_call', index: 1, id: 'call_b', name: 'read', arguments: '{"p":"x"}' },
      { type: 'finish', reason: 'tool_calls' },
    ]);
    expect(fetch).toHaveBeenCalledOnce();
    const [url, options] = fetch.mock.calls[0];
    expect(String(url)).toContain('https://api.deepseek.com');
    expect(JSON.parse(options.body)).toMatchObject({ model: 'deepseek-chat', stream: true });
    expect(options.redirect).toBe('error');
  });

  it('streams reasoning_content separately from the final answer', async () => {
    const fetch = vi.fn().mockResolvedValue(sse(
      chunk({ reasoning_content: '先分析需求。' }),
      chunk({ reasoning_content: '再组织答案。', content: '完成。' }),
      chunk({}, 'stop'),
    ));
    expect(await collect(makeProvider(fetch).stream(request))).toEqual([
      { type: 'reasoning', text: '先分析需求。', continuation: true },
      { type: 'reasoning', text: '再组织答案。', continuation: true },
      { type: 'text', text: '完成。' },
      { type: 'finish', reason: 'stop' },
    ]);
  });

  it('forwards tools and a custom endpoint', async () => {
    const fetch = vi.fn().mockResolvedValue(sse(chunk({}, 'stop')));
    const tools = [{ type: 'function' as const, function: { name: 'list', parameters: { type: 'object', properties: {} } } }];
    const provider = new DeepSeekProvider({ apiKey: secret, model: 'deepseek-chat', baseURL: 'https://example.test/v1' }, { fetch });
    expect(await collect(provider.stream({ ...request, tools }))).toEqual([{ type: 'finish', reason: 'stop' }]);
    expect(String(fetch.mock.calls[0][0])).toContain('https://example.test/v1/chat/completions');
    expect(JSON.parse(fetch.mock.calls[0][1].body).tools).toEqual(tools);
  });

  it('serializes image parts in the request sent to the configured endpoint', async () => {
    const fetch = vi.fn().mockResolvedValue(sse(chunk({}, 'stop')));
    const content = [{ type: 'text' as const, text: '看图' }, { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,aGVsbG8=' } }];
    await collect(makeProvider(fetch).stream({ messages: [{ role: 'user', content }] }));
    expect(JSON.parse(fetch.mock.calls[0][1].body).messages).toEqual([{ role: 'user', content }]);
  });

  it('omits the tools field entirely for chat-only requests', async () => {
    const fetch = vi.fn().mockResolvedValue(sse(chunk({ content: 'Hi' }), chunk({}, 'stop')));
    expect(await collect(makeProvider(fetch).stream({ ...request, tools: [] }))).toEqual([
      { type: 'text', text: 'Hi' }, { type: 'finish', reason: 'stop' },
    ]);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).not.toHaveProperty('tools');
  });

  it('does not emit incomplete calls on truncation', async () => {
    const fetch = vi.fn().mockResolvedValue(sse(
      chunk({ tool_calls: [{ index: 0, id: 'call', function: { name: 'read', arguments: '{' } }] }),
      chunk({}, 'length'),
    ));
    const events: unknown[] = [];
    await expect((async () => { for await (const event of makeProvider(fetch).stream(request)) events.push(event); })())
      .rejects.toMatchObject({ code: 'invalid_response' });
    expect(events).toEqual([]);
  });

  it.each([
    [chunk({ content: 'must not display', tool_calls: 'invalid' }), 'invalid_response'],
    [chunk({ content: 'must not display', tool_calls: [{ index: -1 }] }), 'invalid_response'],
    [chunk({ content: 'must not display', tool_calls: [{ index: 0, id: 'c', function: { name: 'x', arguments: 'x'.repeat(MAX_TOOL_CALL_CHARS) } }] }), 'output_limit'],
    [chunk({ content: 'must not display' }, 123 as unknown as string), 'invalid_response'],
  ])('does not emit text from a frame with invalid fields', async (badChunk, code) => {
    const fetch = vi.fn().mockResolvedValue(sse(badChunk));
    const seen: unknown[] = [];
    await expect((async () => { for await (const event of makeProvider(fetch).stream(request)) seen.push(event); })()).rejects.toMatchObject({ code });
    expect(seen).toEqual([]);
  });

  it('rejects a malformed reasoning field before emitting it', async () => {
    const fetch = vi.fn().mockResolvedValue(sse(chunk({ reasoning_content: 42 })));
    const seen: unknown[] = [];
    await expect((async () => { for await (const event of makeProvider(fetch).stream(request)) seen.push(event); })()).rejects.toMatchObject({ code: 'invalid_response' });
    expect(seen).toEqual([]);
  });

  it.each(['{', 'null', '[]', '42', '"text"', ''])('rejects a whole batch with invalid arguments %j', async badArguments => {
    const fetch = vi.fn().mockResolvedValue(sse(chunk({ tool_calls: [
      { index: 0, id: 'good', function: { name: 'read', arguments: '{}' } },
      { index: 1, id: 'bad', function: { name: 'read', arguments: badArguments } },
    ] }), chunk({}, 'tool_calls')));
    const events: unknown[] = [];
    await expect((async () => { for await (const event of makeProvider(fetch).stream(request)) events.push(event); })())
      .rejects.toMatchObject({ code: 'invalid_response' });
    expect(events).toEqual([]);
    const execute = vi.fn();
    const result = await runAgent({ ...request, provider: makeProvider(fetch), tools: [{ definition: { type: 'function', function: { name: 'read' } }, schema: z.object({}), execute }] });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'invalid_response' }, steps: 0 });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(['http://example.test', 'https://user:pass@example.test', 'https://example.test/?key=secret', 'https://example.test/#secret', 'not a URL'])('rejects unsafe endpoint %s before fetch', async baseURL => {
    const fetch = vi.fn();
    const provider = new DeepSeekProvider({ apiKey: secret, model: 'x', baseURL }, { fetch });
    await expect(collect(provider.stream(request))).rejects.toMatchObject({ code: 'network' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects an in-band error without exposing it or emitting tools', async () => {
    const fetch = vi.fn().mockResolvedValue(sse(
      chunk({ tool_calls: [{ index: 0, id: 'x', function: { name: 'read', arguments: '{}' } }] }),
      { choices: [], error: { message: secret } }, chunk({}, 'tool_calls'),
    ));
    const events: unknown[] = [];
    let caught: unknown;
    try { for await (const item of makeProvider(fetch).stream(request)) events.push(item); } catch (error) { caught = error; }
    expect(caught).toMatchObject({ code: 'invalid_response' });
    expect(String(caught)).not.toContain(secret);
    expect(events).toEqual([]);
  });

  it.each([
    ['tool fragment', chunk({ tool_calls: [{ index: 0, function: { arguments: '}' } }] })],
    ['text', chunk({ content: 'late' })],
    ['second finish', chunk({}, 'tool_calls')],
  ])('rejects %s after finish without executing a tool', async (_kind, lateChunk) => {
    const fetch = vi.fn().mockResolvedValue(sse(
      chunk({ tool_calls: [{ index: 0, id: 'call', function: { name: 'read', arguments: '{' } }] }),
      chunk({}, 'tool_calls'), lateChunk,
    ));
    const execute = vi.fn();
    const result = await runAgent({
      ...request, provider: makeProvider(fetch),
      tools: [{ definition: { type: 'function', function: { name: 'read' } }, schema: z.object({}), execute }],
    });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'invalid_response' }, steps: 0 });
    expect(execute).not.toHaveBeenCalled();
  });

  it('accepts empty and usage-only chunks after finish', async () => {
    const fetch = vi.fn().mockResolvedValue(sse(
      chunk({}, 'stop'), chunk({ content: null, tool_calls: [] }),
      { id: 'test', object: 'chat.completion.chunk', created: 0, model: 'deepseek-chat', choices: [], usage: { total_tokens: 1 } },
    ));
    expect(await collect(makeProvider(fetch).stream(request))).toEqual([{ type: 'finish', reason: 'stop' }]);
  });

  it('rejects oversized tool arguments across fragments without emitting any calls', async () => {
    const events: unknown[] = [];
    const fetch = vi.fn().mockResolvedValue(sse(
      chunk({ tool_calls: [{ index: 0, id: 'c', function: { name: 'read', arguments: 'x'.repeat(MAX_TOOL_CALL_CHARS / 2) } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: 'x'.repeat(MAX_TOOL_CALL_CHARS / 2) } }] }),
      chunk({}, 'tool_calls'),
    ));
    await expect((async () => { for await (const event of makeProvider(fetch).stream(request)) events.push(event); })())
      .rejects.toMatchObject({ code: 'output_limit', message: expect.stringContaining('limit') });
    expect(events).toEqual([]);
  });

  it('bounds distinct empty tool fragments as well as aggregate tool data', async () => {
    const parts = Array.from({ length: MAX_TOOL_CALLS + 1 }, (_, index) => ({ index }));
    const fetch = vi.fn().mockResolvedValue(sse(chunk({ tool_calls: parts }), chunk({}, 'tool_calls')));
    await expect(collect(makeProvider(fetch).stream(request))).rejects.toMatchObject({ code: 'output_limit' });
  });

  it('does not report a successful finish when cancelled after a tool call event', async () => {
    const controller = new AbortController();
    const fetch = vi.fn().mockResolvedValue(sse(
      chunk({ tool_calls: [{ index: 0, id: 'c', function: { name: 'read', arguments: '{}' } }] }),
      chunk({}, 'tool_calls'),
    ));
    const events: unknown[] = [];
    await expect((async () => {
      for await (const event of makeProvider(fetch).stream({ ...request, signal: controller.signal })) {
        events.push(event);
        controller.abort();
      }
    })()).rejects.toMatchObject({ code: 'cancelled' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'tool_call' });
  });

  it('cancels before sending a request', async () => {
    const fetch = vi.fn();
    const controller = new AbortController();
    controller.abort();
    await expect(collect(makeProvider(fetch).stream({ ...request, signal: controller.signal })))
      .rejects.toMatchObject({ code: 'cancelled' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('stops a stream when aborted between chunks', async () => {
    const controller = new AbortController();
    const encoder = new TextEncoder();
    const fetch = vi.fn().mockResolvedValue(new Response(new ReadableStream({
      start(stream) {
        stream.enqueue(encoder.encode(`data: ${JSON.stringify(chunk({ content: 'first' }))}\n\n`));
        stream.enqueue(encoder.encode(`data: ${JSON.stringify(chunk({ content: 'second' }))}\n\n`));
        stream.close();
      },
    }), { headers: { 'content-type': 'text/event-stream' } }));
    const events: unknown[] = [];
    await expect((async () => {
      for await (const event of makeProvider(fetch).stream({ ...request, signal: controller.signal })) {
        events.push(event);
        controller.abort();
      }
    })()).rejects.toMatchObject({ code: 'cancelled' });
    expect(events).toEqual([{ type: 'text', text: 'first' }]);
  });

  it('parses fragmented UTF-8, BOM, comments, mixed line endings and multiline data', async () => {
    const input = `\ufeff: comment\r\ndata: {"choices":\rdata: [{"delta":{"content":"你好😀"},"finish_reason":null}]}\n\rdata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\r\n\r\ndata: [DONE]\n\n`;
    const bytes = new TextEncoder().encode(input);
    const fetch = vi.fn().mockResolvedValue(new Response(new ReadableStream({
      start(c) { for (const byte of bytes) c.enqueue(Uint8Array.of(byte)); c.close(); },
    })));
    expect(await collect(makeProvider(fetch).stream(request))).toEqual([
      { type: 'text', text: '你好😀' }, { type: 'finish', reason: 'stop' },
    ]);
  });

  it.each(['\r', '\n', '\r\n'])('rejects a UTF-8 sequence crossing an SSE %j line ending for any chunk split', async ending => {
    const encoder = new TextEncoder();
    const valid = encoder.encode(`data: ${JSON.stringify(chunk({ tool_calls: [{ index: 0, id: 'id', function: { name: 'read', arguments: '{}' } }] }, 'tool_calls'))}\n\ndata: [DONE]\n\n`);
    const malformed = new Uint8Array([...encoder.encode(': ignored '), 0xc3, ...encoder.encode(ending), 0xa9, ...encoder.encode(ending + ending), ...valid]);
    const execute = vi.fn();
    // Exercise every two-chunk boundary, including inside CRLF and UTF-8.
    for (let split = 0; split <= malformed.length; split++) {
      const fetch = vi.fn().mockImplementation(async () => new Response(new ReadableStream({
        start(c) { c.enqueue(malformed.slice(0, split)); c.enqueue(malformed.slice(split)); c.close(); },
      })));
      const seen: unknown[] = [];
      await expect((async () => { for await (const event of makeProvider(fetch).stream(request)) seen.push(event); })()).rejects.toMatchObject({ code: 'invalid_response' });
      expect(seen).toEqual([]);
      const result = await runAgent({ ...request, provider: makeProvider(fetch), tools: [{ definition: { type: 'function', function: { name: 'read' } }, schema: z.object({}), execute }] });
      expect(result).toMatchObject({ status: 'failed', error: { code: 'invalid_response' }, steps: 0 });
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects damaged UTF-8 in tool arguments without emitting or executing calls', async () => {
    const payload = `data: ${JSON.stringify(chunk({ tool_calls: [{ index: 0, id: 'id', function: { name: 'read', arguments: '{"value":"X"}' } }] }, 'tool_calls'))}\n\ndata: [DONE]\n\n`;
    const bytes = new TextEncoder().encode(payload);
    const offset = bytes.indexOf('X'.charCodeAt(0));
    const damaged = new Uint8Array([...bytes.slice(0, offset), 0xc3, 0x28, ...bytes.slice(offset + 1)]);
    const fetch = vi.fn().mockImplementation(async () => new Response(new ReadableStream({
      start(c) { for (const byte of damaged) c.enqueue(Uint8Array.of(byte)); c.close(); },
    })));
    const events: unknown[] = [];
    let error: unknown;
    try { for await (const event of makeProvider(fetch).stream(request)) events.push(event); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ code: 'invalid_response' });
    expect(String(error)).not.toContain(payload);
    expect(events).toEqual([]);
    const execute = vi.fn();
    const result = await runAgent({ ...request, provider: makeProvider(fetch), tools: [{ definition: { type: 'function', function: { name: 'read' } }, schema: z.object({ value: z.string() }), execute }] });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'invalid_response' }, steps: 0 });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(['error', 'custom'])('rejects an explicit %s event instead of emitting tool calls', async event => {
    const payload = JSON.stringify(chunk({ tool_calls: [{ index: 0, id: 'c', function: { name: 'run', arguments: '{}' } }] }, 'tool_calls'));
    const fetch = vi.fn().mockResolvedValue(new Response(`event: ${event}\ndata: ${payload}\n\ndata: [DONE]\n\n`));
    const seen: unknown[] = [];
    await expect((async () => { for await (const item of makeProvider(fetch).stream(request)) seen.push(item); })()).rejects.toMatchObject({ code: 'invalid_response' });
    expect(seen).toEqual([]);
  });

  it('accepts explicit message events', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(`event: message\ndata: ${JSON.stringify(chunk({}, 'stop'))}\n\ndata: [DONE]\n\n`));
    expect(await collect(makeProvider(fetch).stream(request))).toEqual([{ type: 'finish', reason: 'stop' }]);
  });

  it('never reads unsuccessful response bodies and cancels them', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const read = vi.fn();
    const body = { cancel, getReader: read };
    const fetch = vi.fn().mockResolvedValue({ ok: false, status: 401, body });
    await expect(collect(makeProvider(fetch).stream(request))).rejects.toMatchObject({ code: 'authentication' });
    expect(cancel).toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('times out an injected fetch that never resolves', async () => {
    const fetch = vi.fn().mockImplementation(() => new Promise(() => {}));
    const provider = new DeepSeekProvider({ apiKey: secret, model: 'x', timeoutMs: 10 }, { fetch });
    await expect(collect(provider.stream(request))).rejects.toMatchObject({ code: 'timeout' });
  });

  it('discards a fetch response arriving after timeout', async () => {
    let resolve!: (value: unknown) => void;
    const fetch = vi.fn().mockImplementation(() => new Promise(r => { resolve = r; }));
    const cancel = vi.fn().mockResolvedValue(undefined);
    const provider = new DeepSeekProvider({ apiKey: secret, model: 'x', timeoutMs: 10 }, { fetch });
    await expect(collect(provider.stream(request))).rejects.toMatchObject({ code: 'timeout' });
    resolve({ body: { cancel } });
    await Promise.resolve();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('times out a stalled body and cancels it', async () => {
    const cancel = vi.fn();
    const fetch = vi.fn().mockResolvedValue(new Response(new ReadableStream({ cancel })));
    const provider = new DeepSeekProvider({ apiKey: secret, model: 'x', timeoutMs: 10 }, { fetch });
    await expect(collect(provider.stream(request))).rejects.toMatchObject({ code: 'timeout' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('cancels a stalled injected response body', async () => {
    const cancel = vi.fn();
    const fetch = vi.fn().mockResolvedValue(new Response(new ReadableStream({ cancel })));
    const controller = new AbortController();
    const promise = collect(makeProvider(fetch).stream({ ...request, signal: controller.signal }));
    setTimeout(() => controller.abort(), 10);
    await expect(promise).rejects.toMatchObject({ code: 'cancelled' });
    expect(cancel).toHaveBeenCalled();
  });

  it('never logs malformed SSE or secrets with SDK DEBUG enabled', async () => {
    const previous = process.env.DEBUG;
    process.env.DEBUG = 'true';
    const logs = [vi.spyOn(console, 'log').mockImplementation(() => {}), vi.spyOn(console, 'error').mockImplementation(() => {}), vi.spyOn(console, 'warn').mockImplementation(() => {})];
    try {
      const fetch = vi.fn().mockResolvedValue(new Response(`data: ${secret} broken\n\n`));
      let caught: unknown;
      try { await collect(makeProvider(fetch).stream(request)); } catch (error) { caught = error; }
      expect(caught).toMatchObject({ code: 'invalid_response' });
      expect(String(caught)).not.toContain(secret);
      expect(await collect(makeProvider(vi.fn().mockResolvedValue(sse(chunk({}, 'stop')))).stream(request))).toEqual([{ type: 'finish', reason: 'stop' }]);
      await expect(collect(makeProvider(vi.fn().mockResolvedValue(new Response(secret, { status: 500 }))).stream(request))).rejects.toMatchObject({ code: 'network' });
      expect(logs.every(spy => spy.mock.calls.length === 0)).toBe(true);
    } finally { logs.forEach(spy => spy.mockRestore()); if (previous === undefined) delete process.env.DEBUG; else process.env.DEBUG = previous; }
  });

  it.each([
    { choices: [null] },
    { choices: [{ index: 1, delta: {}, finish_reason: 'stop' }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }, { index: 1, delta: {}, finish_reason: 'stop' }] },
    chunk({ tool_calls: [{ index: 0, type: 'other', id: 'x', function: { name: 'x' } }] }, 'tool_calls'),
  ])('rejects ambiguous choices and unsupported tool types', async payload => {
    await expect(collect(makeProvider(vi.fn().mockResolvedValue(sse(payload))).stream(request))).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('bounds the number of tiny data lines in a single event', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('data:\n'.repeat(65537) + '\n'));
    await expect(collect(makeProvider(fetch).stream(request))).rejects.toMatchObject({ code: 'output_limit' });
  });

  it('handles a reader rejecting after synchronous cancellation', async () => {
    const controller = new AbortController();
    const reader = { read: () => { controller.abort(); return Promise.reject(new Error(secret)); }, cancel: vi.fn().mockResolvedValue(undefined), releaseLock: vi.fn() };
    const fetch = vi.fn().mockResolvedValue({ ok: true, body: { getReader: () => reader } });
    await expect(collect(makeProvider(fetch).stream({ ...request, signal: controller.signal }))).rejects.toMatchObject({ code: 'cancelled' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(reader.cancel).toHaveBeenCalled();
  });

  it('rejects incomplete SSE and invalid tool indices', async () => {
    const partial = vi.fn().mockResolvedValue(new Response(`data: ${JSON.stringify(chunk({}, 'stop'))}`));
    await expect(collect(makeProvider(partial).stream(request))).rejects.toMatchObject({ code: 'invalid_response' });
    const bad = vi.fn().mockResolvedValue(sse(chunk({ tool_calls: [{ index: -1, id: 'x', function: { name: 'x' } }] }), chunk({}, 'tool_calls')));
    await expect(collect(makeProvider(bad).stream(request))).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('sanitizes upstream authentication errors', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: secret } }), {
      status: 401, headers: { 'content-type': 'application/json' },
    }));
    let caught: unknown;
    try { await collect(makeProvider(fetch).stream(request)); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(ProviderError);
    expect(caught).toMatchObject({ code: 'authentication' });
    expect(JSON.stringify(caught)).not.toContain(secret);
    expect(String(caught)).not.toContain(secret);
  });
});

describe('reasoning effort parameters', () => {
  it('leaves the request untouched for auto and for unknown values', () => {
    expect(reasoningParams()).toEqual({});
    expect(reasoningParams('auto')).toEqual({});
    expect(reasoningParams('bogus' as never)).toEqual({});
  });
  it.each([
    ['flat', 'high', { reasoning_effort: 'high' }],
    ['nested', 'xhigh', { reasoning: { effort: 'xhigh' } }],
  ] as const)('sends the %s shape for %s', async (format, effort, expected) => {
    const fetch = vi.fn().mockResolvedValue(sse(chunk({}, 'stop')));
    const provider = new DeepSeekProvider({ apiKey: secret, model: 'deepseek-chat', reasoningEffort: effort, effortFormat: format }, { fetch });
    expect(await collect(provider.stream(request))).toEqual([{ type: 'finish', reason: 'stop' }]);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ model: 'deepseek-chat', stream: true, ...expected });
  });
  it('omits both shapes when no effort is configured', async () => {
    const fetch = vi.fn().mockResolvedValue(sse(chunk({}, 'stop')));
    await collect(makeProvider(fetch).stream(request));
    const body = JSON.parse(fetch.mock.calls[0][1].body);
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body).not.toHaveProperty('reasoning');
  });
});

describe('HTTP status diagnostics', () => {
  it.each([400, 402, 404, 429, 500, 503])('carries HTTP %i while discarding the error body', async (status) => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const read = vi.fn();
    const fetch = vi.fn().mockResolvedValue({ ok: false, status, body: { cancel, getReader: read } });
    const error = await collect(makeProvider(fetch).stream(request)).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'network', status });
    expect(cancel).toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
  it('keeps 401 as authentication', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: false, status: 401, body: { cancel: vi.fn().mockResolvedValue(undefined) } });
    const error = await collect(makeProvider(fetch).stream(request)).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'authentication', status: 401 });
  });
});
