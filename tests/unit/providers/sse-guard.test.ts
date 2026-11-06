import { describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { guardedFetch, SSEOutputLimitError, MAX_SSE_EVENT_BYTES } from '../../../src/main/providers/sse-guard';
import { DeepSeekProvider } from '../../../src/main/providers/deepseek';

const enc = new TextEncoder();
const bytes = (s: string) => enc.encode(s);
async function consume(body: unknown) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of body as AsyncIterable<Uint8Array>) chunks.push(chunk);
  return Buffer.concat(chunks.map(c => Buffer.from(c))).toString();
}
const wrap = (response: Response, total = 100, event = 20) =>
  guardedFetch(vi.fn().mockResolvedValue(response), { total, event })('https://example.test');

describe('SSE transport guard', () => {
  it.each(['\n\n', '\r\r', '\r\n\r\n'])('tracks %j across chunks, preserves bytes and exact boundaries', async delimiter => {
    const input = ['abc' + delimiter.slice(0, 1), delimiter.slice(1) + 'xyz' + delimiter];
    const response = new Response(new ReadableStream({ start(c) { input.forEach(s => c.enqueue(bytes(s))); c.close(); } }));
    const result = await wrap(response, 100, 3 + delimiter.length);
    expect(await consume(result.body)).toBe(input.join(''));
  });
  it('enforces event bytes across chunks and cancels the source', async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ start(c) { c.enqueue(bytes('123')); c.enqueue(bytes('456')); }, cancel }));
    const result = await wrap(response, 100, 5);
    await expect(consume(result.body)).rejects.toBeInstanceOf(SSEOutputLimitError);
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('enforces total bytes over many small events', async () => {
    const result = await wrap(new Response('a\n\na\n\na\n\n'), 8, 3);
    await expect(consume(result.body)).rejects.toBeInstanceOf(SSEOutputLimitError);
  });
  it('destroys Node stream on early consumer return', async () => {
    const body = Readable.from([bytes('abc\n\n'), bytes('def\n\n')]);
    const fake = { ok: true, body, status: 200, headers: new Headers() } as unknown as Response;
    const result = await wrap(fake);
    for await (const _ of result.body as unknown as AsyncIterable<Uint8Array>) break;
    expect(body.destroyed).toBe(true);
  });
  it('destroys Node stream when the event limit is exceeded', async () => {
    const body = Readable.from([bytes('123'), bytes('456')]);
    const fake = { ok: true, body, status: 200, headers: new Headers() } as unknown as Response;
    const result = await wrap(fake, 100, 5);
    await expect(consume(result.body)).rejects.toBeInstanceOf(SSEOutputLimitError);
    expect(body.destroyed).toBe(true);
  });
  it('does not mutate the injected fetch or its request options', async () => {
    const original = new Response('ok\n\n');
    const fetch = vi.fn().mockResolvedValue(original);
    const init = Object.freeze({ method: 'POST' });
    const result = await guardedFetch(fetch, { total: 100, event: 100 })('https://example.test', init);
    expect(fetch).toHaveBeenCalledWith('https://example.test', init);
    expect(await consume(result.body)).toBe('ok\n\n');
    expect(original.body).not.toBe(result.body);
  });
  it('returns unsuccessful responses unchanged', async () => {
    const original = new Response('failure', { status: 401 });
    expect(await wrap(original)).toBe(original);
  });
  it('classifies an oversized event without exposing the body', async () => {
    const response = new Response('x'.repeat(MAX_SSE_EVENT_BYTES + 1));
    const provider = new DeepSeekProvider({ apiKey: 'secret', model: 'test' }, { fetch: vi.fn().mockResolvedValue(response) });
    await expect((async () => { for await (const _ of provider.stream({ messages: [] })) { /* consume */ } })())
      .rejects.toMatchObject({ code: 'output_limit' });
  });
  it('rejects plaintext endpoints before invoking fetch', async () => {
    const fetch = vi.fn();
    const provider = new DeepSeekProvider({ apiKey: 'secret', model: 'test', baseURL: 'http://127.0.0.1:1234' }, { fetch });
    await expect((async () => { for await (const _ of provider.stream({ messages: [] })) { /* consume */ } })())
      .rejects.toMatchObject({ code: 'network' });
    expect(fetch).not.toHaveBeenCalled();
  });
});
