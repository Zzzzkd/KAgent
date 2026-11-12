/** Opt-in acceptance diagnostics. Nothing from this module enters production code. */
export type ObservedFinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'function_call' | 'other';

/** Only fixed names, counters, booleans and allowlisted values may leave the observer. */
export interface ProviderObservation {
  schemaVersion: 1;
  requestOrdinal: number;
  status: number | null;
  bodyPresent: boolean | null;
  bodyBytes: number;
  fetchFailed: boolean;
  transportEof: boolean;
  /** Can be normal: the production parser cancels its reader after receiving DONE. */
  transportCancelled: boolean;
  transportReadFailed: boolean;
  /** True requires an observed EOF; cancellation, read failure or a limit leaves null. */
  utf8Valid: boolean | null;
  sseCompleteEvents: number;
  sseJsonInvalid: number;
  sseShapeInvalid: number;
  doneSeen: boolean;
  finishReason: ObservedFinishReason | null;
  /** Bytes in the last inspected SSE event that has not reached a blank line. */
  partialPendingBytes: number;
  diagnosticLimitReached: boolean;
  diagnosticFailed: boolean;
}

// These are diagnostic ceilings, not permission to accept a production response.
const MAX_DIAGNOSTIC_BYTES = 16 * 1024 * 1024;
const MAX_EVENT_BYTES = 2 * 1024 * 1024;
const MAX_DATA_LINES = 65_536;
const finishReasons = new Set(['stop', 'length', 'tool_calls', 'content_filter', 'function_call']);
const bodyMethods = new Set<PropertyKey>(['arrayBuffer', 'blob', 'bytes', 'formData', 'json', 'text']);
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const add = (value: number, amount: number): number => Math.min(Number.MAX_SAFE_INTEGER, value + amount);

function initial(requestOrdinal: number): ProviderObservation {
  return {
    schemaVersion: 1, requestOrdinal, status: null, bodyPresent: null, bodyBytes: 0,
    fetchFailed: false, transportEof: false, transportCancelled: false, transportReadFailed: false,
    utf8Valid: null, sseCompleteEvents: 0, sseJsonInvalid: 0, sseShapeInvalid: 0,
    doneSeen: false, finishReason: null, partialPendingBytes: 0,
    diagnosticLimitReached: false, diagnosticFailed: false,
  };
}

/** Inspect JSON structure without copying any model text or arbitrary string into a record. */
function validShape(chunk: unknown): chunk is { choices: Record<string, unknown>[] } {
  if (!object(chunk) || chunk.error != null || !Array.isArray(chunk.choices) || chunk.choices.length > 1) return false;
  if (chunk.choices.length === 0) return true;
  const choice = chunk.choices[0];
  if (!object(choice) || (choice.index != null && choice.index !== 0) || !object(choice.delta)) return false;
  const delta = choice.delta;
  if ((delta.reasoning_content != null && typeof delta.reasoning_content !== 'string') ||
    (delta.content != null && typeof delta.content !== 'string') ||
    (delta.tool_calls != null && !Array.isArray(delta.tool_calls))) return false;
  for (const part of (delta.tool_calls ?? []) as unknown[]) {
    if (!object(part) || !Number.isSafeInteger(part.index) || (part.index as number) < 0 ||
      (part.type != null && part.type !== 'function') || (part.id != null && typeof part.id !== 'string') ||
      (part.function != null && !object(part.function))) return false;
    const fn = part.function;
    if (object(fn) && ((fn.name != null && typeof fn.name !== 'string') ||
      (fn.arguments != null && typeof fn.arguments !== 'string'))) return false;
  }
  return choice.finish_reason == null || (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0);
}

class Inspection {
  readonly record: ProviderObservation;
  private decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  private inspectedBytes = 0;
  private line = '';
  private data: string[] = [];
  private eventType = '';
  private firstLine = true;
  private skipLf = false;
  private resetAfterCr = false;
  private stopped = false;
  private sawFinish = false;

  constructor(ordinal: number) { this.record = initial(ordinal); }

  private clear(): void { this.line = ''; this.data = []; this.eventType = ''; }
  private limit(): void { this.record.diagnosticLimitReached = true; this.stopped = true; this.clear(); }

  private decode(bytes?: Uint8Array, stream = false): string | undefined {
    try { return this.decoder.decode(bytes, { stream }); }
    catch { this.record.utf8Valid = false; this.stopped = true; this.clear(); return undefined; }
  }

  private completeLine(): boolean {
    let line = this.line; this.line = '';
    if (this.firstLine) { this.firstLine = false; if (line.startsWith('\ufeff')) line = line.slice(1); }
    if (line === '') {
      const invalidEventType = this.eventType !== '' && this.eventType !== 'message';
      if (this.data.length) {
        this.record.sseCompleteEvents++;
        const value = this.data.join('\n');
        let invalidShape = invalidEventType;
        if (value === '[DONE]') this.record.doneSeen = true;
        else {
          let chunk: unknown;
          try { chunk = JSON.parse(value); }
          catch { this.record.sseJsonInvalid++; }
          if (chunk !== undefined) {
            if (!validShape(chunk)) invalidShape = true;
            else if (chunk.choices.length) {
              const choice = chunk.choices[0], delta = choice.delta as Record<string, unknown>;
              if (this.sawFinish && (choice.finish_reason != null || Object.values(delta).some(value =>
                value != null && value !== '' && (!Array.isArray(value) || value.length > 0)))) invalidShape = true;
              if (typeof choice.finish_reason === 'string') {
                this.sawFinish = true;
                this.record.finishReason = finishReasons.has(choice.finish_reason)
                  ? choice.finish_reason as ObservedFinishReason : 'other';
              }
            }
          }
        }
        if (invalidShape) this.record.sseShapeInvalid++;
      } else if (invalidEventType) this.record.sseShapeInvalid++;
      this.data = []; this.eventType = '';
      return true;
    }
    if (line.startsWith(':')) return false;
    const colon = line.indexOf(':'), field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') {
      if (this.data.length >= MAX_DATA_LINES) this.limit();
      else this.data.push(value);
    } else if (field === 'event') this.eventType = value;
    return false;
  }

  bytes(bytes: Uint8Array): void {
    this.record.bodyBytes = add(this.record.bodyBytes, bytes.byteLength);
    if (this.stopped) return;
    try {
      let start = 0;
      for (let i = 0; i < bytes.length; i++) {
        if (this.inspectedBytes >= MAX_DIAGNOSTIC_BYTES) { this.limit(); return; }
        this.inspectedBytes++;
        const byte = bytes[i];
        if (this.skipLf) {
          this.skipLf = false;
          if (byte === 10) {
            if (!this.resetAfterCr) this.record.partialPendingBytes++;
            this.resetAfterCr = false; start = i + 1; continue;
          }
          this.resetAfterCr = false;
        }
        if (++this.record.partialPendingBytes > MAX_EVENT_BYTES) { this.limit(); return; }
        if (byte === 10 || byte === 13) {
          const decoded = this.decode(bytes.subarray(start, i));
          if (decoded === undefined) return;
          this.line += decoded;
          const blank = this.completeLine();
          if (this.stopped) return;
          if (blank) this.record.partialPendingBytes = 0;
          start = i + 1;
          if (byte === 13) { this.skipLf = true; this.resetAfterCr = blank; }
        }
      }
      const decoded = this.decode(bytes.subarray(start), true);
      if (decoded !== undefined) this.line += decoded;
    } catch {
      // A diagnostic problem must neither change delivered bytes nor become a transport error.
      this.record.diagnosticFailed = true; this.stopped = true; this.clear();
    }
  }

  eof(): void {
    this.record.transportEof = true;
    if (!this.stopped && this.decode() !== undefined) this.record.utf8Valid = true;
    // As in SSE, EOF never dispatches an event that lacks its terminating blank line.
    this.clear();
  }
}

/** Read only the URL needed for exact scope selection, never request init, headers or body. */
function matches(input: RequestInfo | URL, expectedEndpoint: string): boolean {
  if (typeof input === 'string') return input === expectedEndpoint;
  try {
    if (input instanceof URL) return Object.getOwnPropertyDescriptor(URL.prototype, 'href')!.get!.call(input) === expectedEndpoint;
    if (typeof Request !== 'undefined' && input instanceof Request)
      return Object.getOwnPropertyDescriptor(Request.prototype, 'url')!.get!.call(input) === expectedEndpoint;
  } catch { /* Unrecognized input remains entirely outside observation. */ }
  return false;
}

function responseWithBody(source: Response, body: Response): Response {
  return new Proxy(source, { get(target, property) {
    if (property === 'body' || property === 'bodyUsed' || bodyMethods.has(property)) {
      const value = Reflect.get(body, property, body);
      return typeof value === 'function' ? value.bind(body) : value;
    }
    // Only a consumer explicitly asking to clone can cause a tee; installation never clones.
    if (property === 'clone') return () => responseWithBody(source, body.clone());
    const value = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

/**
 * Temporarily observe only the exact chat/completions endpoint supplied by the harness.
 * Snapshots contain no request, URL, payload, header, exception or arbitrary upstream text.
 * Counts describe consumed bytes only. DONE followed by cancellation can be normal success.
 */
export function installProviderObservation(expectedEndpoint: string, onRecord: (record: ProviderObservation) => void): () => void {
  const originalFetch = globalThis.fetch;
  let installed = true, ordinal = 0;
  const active = new Set<Inspection>();
  const publish = (inspection: Inspection): void => {
    if (!installed) return;
    try { onRecord(Object.freeze({ ...inspection.record })); } catch { /* Diagnostics cannot affect the request. */ }
  };
  const wrapped: typeof globalThis.fetch = async function (this: unknown, ...args) {
    if (!matches(args[0], expectedEndpoint)) return originalFetch.apply(this, args);
    const inspection = new Inspection(++ordinal), record = inspection.record;
    active.add(inspection); publish(inspection);
    let response: Response;
    try { response = await originalFetch.apply(this, args); }
    catch (error) { record.fetchFailed = true; publish(inspection); active.delete(inspection); throw error; }
    record.status = Number.isInteger(response.status) && response.status >= 0 && response.status <= 599 ? response.status : null;
    record.bodyPresent = response.body !== null;
    publish(inspection);
    if (!response.body) { active.delete(inspection); return response; }
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    try { reader = response.body.getReader(); }
    catch { record.diagnosticFailed = true; publish(inspection); active.delete(inspection); return response; }
    let cancelled = false;
    const release = (): void => { try { reader.releaseLock(); } catch { /* A pending read releases after cancellation. */ } };
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        let result: ReadableStreamReadResult<Uint8Array>;
        try { result = await reader.read(); }
        catch (error) {
          if (!cancelled) { record.transportReadFailed = true; publish(inspection); controller.error(error); }
          active.delete(inspection); release(); return;
        }
        if (cancelled) return;
        if (result.done) {
          if (installed) inspection.eof();
          publish(inspection); active.delete(inspection); release(); controller.close();
        } else {
          if (installed) inspection.bytes(result.value);
          publish(inspection); controller.enqueue(result.value);
        }
      },
      async cancel(reason) {
        cancelled = true; record.transportCancelled = true; publish(inspection); active.delete(inspection);
        try { await reader.cancel(reason); } finally { release(); }
      },
    }, { highWaterMark: 0 });
    return responseWithBody(response, new Response(body));
  };
  globalThis.fetch = wrapped;
  return () => {
    if (!installed) return;
    for (const inspection of active) publish(inspection);
    installed = false; active.clear();
    if (globalThis.fetch === wrapped) globalThis.fetch = originalFetch;
  };
}
