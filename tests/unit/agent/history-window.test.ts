import { describe, expect, it } from 'vitest';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { selectHistoryWindow } from '../../../src/main/agent/history-window';
import { exceedsContextBudget } from '../../../src/main/agent/loop';

describe('safe persisted history window', () => {
  it('keeps all user text and recent assistant replies while shedding oldest prose', () => {
    const messages: ChatCompletionMessageParam[] = [{ role: 'system', content: 'rules' }];
    for (let i = 0; i < 30; i++) {
      messages.push({ role: 'user', content: 'constraint ' + i });
      messages.push({ role: 'assistant', content: String(i).padStart(2, '0') + 'x'.repeat(1000) });
    }
    messages.push({ role: 'user', content: 'current request' });
    const result = selectHistoryWindow(messages, [], 12_000)!;
    expect(result.omittedAssistantMessages).toBeGreaterThan(0);
    expect(result.messages.filter(message => message.role === 'user')).toEqual(messages.filter(message => message.role === 'user'));
    expect(result.messages[0]).toEqual(messages[0]);
    expect(result.messages.at(-1)).toEqual(messages.at(-1));
    expect(result.messages.some(message => message.role === 'assistant' && message.content?.startsWith('29'))).toBe(true);
    expect(exceedsContextBudget(result.messages, [])).toBe(false);
  });

  it('fails closed rather than dropping user instructions or half a tool turn', () => {
    const messages: ChatCompletionMessageParam[] = Array.from({ length: 20 }, (_, i) =>
      ({ role: 'user', content: 'must keep ' + i + 'x'.repeat(1000) }));
    expect(selectHistoryWindow(messages, [], 5_000)).toBeUndefined();
    expect(() => selectHistoryWindow([{ role: 'assistant', content: null, tool_calls: [
      { id: 'x', type: 'function', function: { name: 'read_file', arguments: '{}' } }
    ] }], [])).toThrow('Invalid persisted history');
    expect(() => selectHistoryWindow([{ role: 'tool', tool_call_id: 'x', content: '{}' }], []))
      .toThrow('Invalid persisted history');
  });

  it('counts serialized tool definitions and message limits exactly', () => {
    const tools = [{ type: 'function' as const, function: { name: 'read_file', description: 'x'.repeat(2000) } }];
    const messages: ChatCompletionMessageParam[] = [{ role: 'system', content: 'rules' },
      { role: 'assistant', content: 'y'.repeat(3000) }, { role: 'user', content: 'current' }];
    const result = selectHistoryWindow(messages, tools, 2500)!;
    expect(result.omittedAssistantMessages).toBe(1);
    expect(result.messages).toEqual([messages[0], messages[2]]);
    expect(selectHistoryWindow(Array.from({ length: 101 }, () => ({ role: 'user', content: 'x' })), []))
      .toBeUndefined();
  });
});
