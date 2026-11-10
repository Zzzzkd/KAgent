import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';

import type { ToolContextRetention, ToolContextFormat } from '../tools/types';

/** Evicts only successful, known read-only payloads produced by this run. Message
 * positions and tool-call/result pairs stay intact. Never edits caller history,
 * user instructions, model text, approval results or other tool results.
 */
export class ReadContext {
  private readonly candidates: { index: number; replacement: ChatCompletionMessageParam }[] = [];
  constructor(private readonly messages: ChatCompletionMessageParam[],
    private readonly exceeds: (messages: ChatCompletionMessageParam[]) => boolean,
    private readonly notify: (count: number) => void) {}

  fit(extra: ChatCompletionMessageParam[]): boolean {
    let count = 0;
    while (this.exceeds([...this.messages, ...extra]) && this.candidates.length) {
      const candidate = this.candidates.shift()!;
      this.messages[candidate.index] = candidate.replacement;
      count++;
    }
    if (count) this.notify(count);
    return !this.exceeds([...this.messages, ...extra]);
  }

  remember(index: number, retention: ToolContextRetention, value: unknown): void {
    if (retention !== 'evictable_read') return;
    const message = this.messages[index];
    if (message?.role !== 'tool' || typeof message.content !== 'string') return;
    const metadata: Record<string, unknown> = {};
    if (value && typeof value === 'object') {
      const data = value as Record<string, unknown>;
      if (typeof data.version === 'string' && /^[a-f0-9]{64}$/.test(data.version)) metadata.version = data.version;
      for (const key of ['offset', 'nextOffset']) {
        if (data[key] === null || (Number.isSafeInteger(data[key]) && (data[key] as number) >= 0)) metadata[key] = data[key];
      }
      if (Array.isArray(data.results)) metadata.returnedItems = data.results.length;
    }
    const content = JSON.stringify({ ok: true, value: { contextCompacted: true,
      message: 'This read-only operation succeeded. Earlier payload was removed from active context to make room. Do not infer its contents; re-read a specific range only when needed. No file modification is implied.', ...metadata } });
    if (Buffer.byteLength(content) < Buffer.byteLength(message.content)) {
      this.candidates.push({ index, replacement: { ...message, content } });
    }
  }
}

/** Fit a real result, preserving a nonempty prefix and accurate continuation.
 * Invalid/unknown shapes fall back to the ordinary output-too-large handling.
 * No arbitrary JSON/string cutting, fabricated file version, or write trimming.
 */
export function fitReadOnlyValue(format: ToolContextFormat, value: unknown, fits: (candidate: unknown) => boolean): unknown | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const data = value as Record<string, unknown>;
  let count: number;
  let prefix: (length: number) => unknown;
  if (format === 'file_chunk') {
    if (typeof data.content !== 'string' || !Number.isSafeInteger(data.offset) || (data.offset as number) < 0 ||
        typeof data.version !== 'string' || !/^[a-f0-9]{64}$/.test(data.version) || typeof data.truncated !== 'boolean') return undefined;
    const points = Array.from(data.content);
    count = points.length;
    const end = (data.offset as number) + count;
    if (!Number.isSafeInteger(end) || (data.truncated ? data.nextOffset !== end : data.nextOffset !== null)) return undefined;
    prefix = length => ({ ...data, content: points.slice(0, length).join(''), nextOffset: (data.offset as number) + length, truncated: true, contextLimited: true });
  } else if (format === 'result_list' && Array.isArray(data.results) && typeof data.truncated === 'boolean') {
    const results = data.results;
    count = results.length;
    prefix = length => ({ ...data, results: results.slice(0, length), truncated: true, reason: 'context_budget' });
  } else return undefined;
  let low = 1, high = count - 1;
  let result: unknown;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = prefix(middle);
    if (fits(candidate)) { result = candidate; low = middle + 1; }
    else high = middle - 1;
  }
  return result;
}
