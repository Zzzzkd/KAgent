import { describe, expect, it } from 'vitest';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { fitReadOnlyValue, ReadContext } from '../../../src/main/agent/read-context';

const version = 'a'.repeat(64);
describe('read context capacity', () => {
  it('returns an actual Unicode prefix with correct offset, version and continuation', () => {
    const value = { content: '中文😀"\n'.repeat(100), offset: 17, nextOffset: null, truncated: false, version };
    const fitted = fitReadOnlyValue('read_file', value, candidate => Buffer.byteLength(JSON.stringify(candidate)) <= 600) as typeof value & { contextLimited: boolean };
    expect(fitted.content.length).toBeGreaterThan(0);
    expect(fitted.content.length).toBeLessThan(value.content.length);
    expect(value.content.startsWith(fitted.content)).toBe(true);
    expect(fitted.nextOffset).toBe(17 + Array.from(fitted.content).length);
    expect(fitted).toMatchObject({ offset: 17, version, truncated: true, contextLimited: true });
    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(600);
    expect(fitted.content.endsWith('\ud83d')).toBe(false);
    expect(value.nextOffset).toBeNull();
  });
  it('never fabricates continuation for invalid metadata or a chunk that cannot fit', () => {
    const value = { content: 'abc', offset: 4, nextOffset: 7, truncated: true, version };
    expect(fitReadOnlyValue('read_file', value, () => false)).toBeUndefined();
    expect(fitReadOnlyValue('read_file', { ...value, nextOffset: 999 }, () => true)).toBeUndefined();
    expect(fitReadOnlyValue('read_file', { ...value, version: 'bad' }, () => true)).toBeUndefined();
    expect(fitReadOnlyValue('propose_file_change', value, () => true)).toBeUndefined();
  });
  it('keeps real list/search prefixes and signals truncation without inventing pagination', () => {
    for (const name of ['list_files', 'search_files']) {
      const value = { results: [{ path: 'one', text: 'x'.repeat(50) }, { path: 'two', text: 'y'.repeat(50) }], truncated: false };
      const fitted = fitReadOnlyValue(name, value, candidate => Buffer.byteLength(JSON.stringify(candidate)) <= 160);
      expect(fitted).toEqual({ results: [value.results[0]], truncated: true, reason: 'context_budget' });
      expect(value.results).toHaveLength(2);
    }
  });
  it('replaces only registered read payloads, retaining pairing and old snapshots', () => {
    const user = { role: 'user' as const, content: 'keep task' };
    const call = { role: 'assistant' as const, content: null, tool_calls: [{ id: 'same', type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"x"}' } }] };
    const read = { role: 'tool' as const, tool_call_id: 'same', content: JSON.stringify({ ok: true, value: { content: 'x'.repeat(2000), offset: 0, nextOffset: 2000, version } }) };
    const write = { role: 'tool' as const, tool_call_id: 'write', content: JSON.stringify({ ok: true, value: { status: 'approved', path: 'x' } }) };
    const messages: ChatCompletionMessageParam[] = [user, call, read, write];
    const snapshot = [...messages]; const events: number[] = [];
    const context = new ReadContext(messages, list => Buffer.byteLength(JSON.stringify(list)) > 1500, count => events.push(count));
    context.remember(2, 'read_file', { content: 'x'.repeat(2000), offset: 0, nextOffset: 2000, version });
    context.remember(3, 'propose_file_change', { status: 'approved' });
    expect(context.fit([])).toBe(true);
    expect(events).toEqual([1]);
    expect(messages[0]).toBe(user); expect(messages[1]).toBe(call); expect(messages[3]).toBe(write);
    expect(messages[2]).toMatchObject({ role: 'tool', tool_call_id: 'same' });
    expect(JSON.parse((messages[2] as { content: string }).content)).toMatchObject({ ok: true, value: { contextCompacted: true, offset: 0, nextOffset: 2000, version } });
    expect(snapshot[2]).toBe(read); expect(read.content).toContain('x'.repeat(2000));
  });
  it('never removes unregistered caller history, even if it looks like a read result', () => {
    const messages: ChatCompletionMessageParam[] = [{ role: 'tool', tool_call_id: 'old', content: 'x'.repeat(2000) }];
    const context = new ReadContext(messages, list => JSON.stringify(list).length > 500, () => {});
    expect(context.fit([])).toBe(false);
    expect(messages[0].content).toBe('x'.repeat(2000));
  });
});
