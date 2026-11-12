import { afterEach, describe, expect, it, vi } from 'vitest';
import { installProviderObservation, type ProviderObservation } from '../../agent-evals/provider-observation';

const endpoint = 'https://model.example.test/v1/chat/completions';
const encoder = new TextEncoder();
const restores: (() => void)[] = [];
afterEach(() => { for (const restore of restores.splice(0).reverse()) restore(); vi.unstubAllGlobals(); });

function install() {
  const records = new Map<number, ProviderObservation>();
  const restore = installProviderObservation(endpoint, record => records.set(record.requestOrdinal, record));
  restores.push(restore);
  return { records, restore, latest: () => records.get(records.size)! };
}
const event = (delta: object = {}, finish_reason: string | null = null): string =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
function source(chunks: Uint8Array[], options: { error?: unknown; cancel?: (reason: unknown) => void } = {}) {
  let index = 0;
  const read = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (index < chunks.length) controller.enqueue(chunks[index++]);
    else if (options.error) controller.error(options.error);
    else controller.close();
  });
  const stream = new ReadableStream<Uint8Array>({ pull: read, cancel: options.cancel }, { highWaterMark: 0 });
  return { response: new Response(stream, { headers: { 'x-response-secret': 'never-record-me' } }), read };
}
async function consume(response: Response): Promise<Uint8Array[]> {
  const reader = response.body!.getReader(), chunks: Uint8Array[] = [];
  while (true) { const part = await reader.read(); if (part.done) break; chunks.push(part.value); }
  return chunks;
}

describe('acceptance provider observation', () => {
  it('passes the same chunks and boundaries without reading ahead', async () => {
    const bytes = encoder.encode(event({ content: '中文' }, 'stop') + 'data: [DONE]\r\n\r\n');
    const split = bytes.indexOf(0xe4) + 1;
    const chunks = [bytes.subarray(0, split), bytes.subarray(split, split + 1), bytes.subarray(split + 1)];
    const original = source(chunks);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(original.response));
    const observed = install();
    const response = await fetch(endpoint);
    expect(original.read).not.toHaveBeenCalled();
    const delivered = await consume(response);
    expect(delivered).toHaveLength(chunks.length);
    delivered.forEach((chunk, index) => expect(chunk).toBe(chunks[index]));
    expect(observed.latest()).toMatchObject({ requestOrdinal: 1, status: 200, bodyPresent: true,
      bodyBytes: bytes.length, transportEof: true, transportCancelled: false,
      transportReadFailed: false, utf8Valid: true, sseCompleteEvents: 2,
      sseJsonInvalid: 0, sseShapeInvalid: 0, doneSeen: true, finishReason: 'stop',
      partialPendingBytes: 0, diagnosticLimitReached: false, diagnosticFailed: false });
  });

  it('handles split CRLF, comments, BOM and multiline data without storing text', async () => {
    const text = '\ufeff: comment\r\nevent: message\r\ndata: {"choices":\r\ndata: []}\r\n\r\ndata: [DONE]\r\n\r\n';
    const bytes = encoder.encode(text), original = source(Array.from(bytes, byte => Uint8Array.of(byte)));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(original.response));
    const observed = install();
    await consume(await fetch(endpoint));
    expect(observed.latest()).toMatchObject({ transportEof: true, utf8Valid: true,
      sseCompleteEvents: 2, sseJsonInvalid: 0, sseShapeInvalid: 0, doneSeen: true, partialPendingBytes: 0 });
    expect(JSON.stringify([...observed.records.values()])).not.toContain('comment');
  });

  it.each([
    ['no DONE', event({}, 'stop'), { doneSeen: false, finishReason: 'stop', partialPendingBytes: 0, sseCompleteEvents: 1 }],
    ['partial SSE event', 'data: [DONE]', { doneSeen: false, finishReason: null, partialPendingBytes: 12, sseCompleteEvents: 0 }],
    ['DONE without finish', 'data: [DONE]\n\n', { doneSeen: true, finishReason: null, partialPendingBytes: 0, sseCompleteEvents: 1 }],
  ])('distinguishes EOF with %s', async (_label, input, expected) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(source([encoder.encode(input)]).response));
    const observed = install();
    await consume(await fetch(endpoint));
    expect(observed.latest()).toMatchObject({ ...expected, transportEof: true, utf8Valid: true });
  });

  it('counts malformed JSON and shapes, while redacting arbitrary finish reasons', async () => {
    const arbitrary = 'credential-looking-unknown-reason';
    const payload = 'data: {broken\n\ndata: {"choices":"bad"}\n\n'
      + event({}, arbitrary) + 'data: [DONE]\n\n';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(source([encoder.encode(payload)]).response));
    const observed = install();
    await consume(await fetch(endpoint));
    expect(observed.latest()).toMatchObject({ sseCompleteEvents: 4, sseJsonInvalid: 1,
      sseShapeInvalid: 1, finishReason: 'other', doneSeen: true, utf8Valid: true });
    const serialized = JSON.stringify([...observed.records.values()]);
    for (const forbidden of [arbitrary, payload, endpoint, 'never-record-me', 'broken', 'choices']) expect(serialized).not.toContain(forbidden);
  });

  it.each([
    [Uint8Array.of(0xc3, 0x28), false],
    [Uint8Array.of(0xe4, 0xb8), false],
  ])('forwards malformed or incomplete UTF8 unchanged and records invalidity', async (bytes, expected) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(source([bytes]).response));
    const observed = install();
    expect((await consume(await fetch(endpoint)))[0]).toBe(bytes);
    expect(observed.latest()).toMatchObject({ transportEof: true, utf8Valid: expected, bodyBytes: bytes.length });
  });

  it('forwards cancellation reason exactly; DONE followed by cancel is not EOF or read failure', async () => {
    const cancel = vi.fn(), bytes = encoder.encode(event({}, 'stop') + 'data: [DONE]\n\n');
    const original = source([bytes], { cancel });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(original.response));
    const observed = install(), reader = (await fetch(endpoint)).body!.getReader();
    expect((await reader.read()).value).toBe(bytes);
    const reason = { get secret() { throw new Error('must not inspect cancel reason'); } };
    await reader.cancel(reason);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel.mock.calls[0][0]).toBe(reason);
    expect(original.read).toHaveBeenCalledTimes(1);
    expect(observed.latest()).toMatchObject({ doneSeen: true, finishReason: 'stop', transportCancelled: true,
      transportEof: false, transportReadFailed: false, utf8Valid: null });
  });

  it('forwards source read errors unchanged and never copies exception contents', async () => {
    const error = new Error('raw-transport-secret');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(source([encoder.encode('data: {')], { error }).response));
    const observed = install(), reader = (await fetch(endpoint)).body!.getReader();
    await reader.read();
    await expect(reader.read()).rejects.toBe(error);
    expect(observed.latest()).toMatchObject({ transportReadFailed: true, transportEof: false,
      transportCancelled: false, utf8Valid: null, partialPendingBytes: 7 });
    expect(JSON.stringify(observed.latest())).not.toContain(error.message);
  });

  it('forwards fetch rejection unchanged with only a safe failure flag', async () => {
    const error = new Error('raw-fetch-secret');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(error));
    const observed = install();
    await expect(fetch(endpoint)).rejects.toBe(error);
    expect(observed.latest()).toMatchObject({ status: null, fetchFailed: true, bodyPresent: null, bodyBytes: 0 });
    expect(JSON.stringify(observed.latest())).not.toContain(error.message);
  });

  it('does not read request parameters, headers or body and forwards their original references', async () => {
    const init = Object.defineProperties({}, {
      headers: { get() { throw new Error('headers must not be read'); } },
      body: { get() { throw new Error('body must not be read'); } },
      method: { get() { throw new Error('method must not be read'); } },
    }) as RequestInit;
    const implementation = vi.fn().mockImplementation((_input, received) => {
      expect(received).toBe(init); return Promise.resolve(source([]).response);
    });
    vi.stubGlobal('fetch', implementation);
    install();
    const url = new URL(endpoint);
    await consume(await fetch(url, init));
    expect(implementation.mock.calls[0][0]).toBe(url);
  });

  it('observes native Request URL only and assigns per-install request ordinals', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(source([]).response)));
    const observed = install();
    const request = new Request(endpoint, { method: 'POST', body: 'secret request contents' });
    Object.defineProperties(request, {
      headers: { get() { throw new Error('must not read request headers'); } },
      body: { get() { throw new Error('must not read request body'); } },
    });
    await consume(await fetch(request));
    await consume(await fetch(endpoint));
    expect([...observed.records.keys()]).toEqual([1, 2]);
    expect(JSON.stringify([...observed.records.values()])).not.toContain('secret request contents');
  });

  it('leaves every non-exact endpoint response and reader untouched', async () => {
    const original = source([]), getReader = vi.spyOn(original.response.body!, 'getReader');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(original.response));
    const observed = install();
    for (const input of [endpoint + '?secret=1', endpoint + '/', endpoint.replace('model.', 'other.')])
      expect(await fetch(input)).toBe(original.response);
    expect(getReader).not.toHaveBeenCalled();
    expect(original.read).not.toHaveBeenCalled();
    expect(observed.records.size).toBe(0);
  });

  it('keeps diagnostic memory bounded while passing every byte beyond the event limit', async () => {
    const bytes = new Uint8Array(2 * 1024 * 1024 + 2).fill(65);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(source([bytes, encoder.encode('data: [DONE]\n\n')]).response));
    const observed = install(), delivered = await consume(await fetch(endpoint));
    expect(delivered[0]).toBe(bytes);
    expect(observed.latest()).toMatchObject({ bodyBytes: bytes.length + 14, diagnosticLimitReached: true,
      doneSeen: false, transportEof: true, utf8Valid: null, partialPendingBytes: 2 * 1024 * 1024 + 1 });
  });

  it('isolates callback failures and preserves Response body methods and metadata', async () => {
    const sourceResponse = new Response('safe-body', { status: 201, statusText: 'Created', headers: { 'x-test': 'value' } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sourceResponse));
    restores.push(installProviderObservation(endpoint, () => { throw new Error('callback failure'); }));
    const response = await fetch(endpoint);
    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(201);
    expect(response.statusText).toBe('Created');
    expect(response.headers.get('x-test')).toBe('value');
    expect(response.bodyUsed).toBe(false);
    expect(await response.text()).toBe('safe-body');
    expect(response.bodyUsed).toBe(true);
  });

  it('restores idempotently, stops callbacks for open bodies and preserves a later replacement', async () => {
    const implementation = vi.fn().mockImplementation(() => Promise.resolve(source([encoder.encode('data: [DONE]\n\n')]).response));
    vi.stubGlobal('fetch', implementation);
    const records: ProviderObservation[] = [];
    const restore = installProviderObservation(endpoint, record => records.push(record));
    restores.push(restore);
    const response = await fetch(endpoint), replacement = vi.fn() as unknown as typeof fetch;
    globalThis.fetch = replacement;
    restore();
    const count = records.length;
    await consume(response);
    restore();
    expect(records).toHaveLength(count);
    expect(globalThis.fetch).toBe(replacement);
    const restoreAgain = installProviderObservation(endpoint, () => {});
    restores.push(restoreAgain);
    restoreAgain();
    expect(globalThis.fetch).toBe(replacement);
  });
});
