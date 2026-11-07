import type { ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions';
import { MAX_CONTEXT_BYTES, MAX_CONTEXT_MESSAGES, exceedsContextBudget } from './loop';
import type { RunEvent } from '../../shared/agent-protocol';
import type { VerificationRecord } from '../storage/verification-store';

export interface HistoryWindow {
  messages: ChatCompletionMessageParam[];
  omittedAssistantMessages: number;
}

/** Keep every user constraint and the current request. Evict only old assistant prose.
 * Persisted tool turns are not accepted here: they must be handled as complete pairs.
 */
export function selectHistoryWindow(messages: ChatCompletionMessageParam[], tools: ChatCompletionTool[],
  maxBytes = MAX_CONTEXT_BYTES, maxMessages = MAX_CONTEXT_MESSAGES): HistoryWindow | undefined {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > MAX_CONTEXT_BYTES ||
      !Number.isSafeInteger(maxMessages) || maxMessages < 2 || maxMessages > MAX_CONTEXT_MESSAGES ||
      messages.some(message => !['system', 'user', 'assistant'].includes(message.role) ||
        message.role === 'assistant' && !!message.tool_calls)) throw new TypeError('Invalid persisted history');
  const base = Buffer.byteLength(JSON.stringify({ messages: [], tools }), 'utf8');
  const sizes = messages.map(message => Buffer.byteLength(JSON.stringify(message), 'utf8'));
  let bytes = base + sizes.reduce((sum, size) => sum + size, 0) + Math.max(0, messages.length - 1);
  let count = messages.length, omittedAssistantMessages = 0;
  const omitted = new Set<number>();
  for (let index = 0; index < messages.length && (bytes > maxBytes || count > maxMessages); index++) {
    if (messages[index].role !== 'assistant') continue;
    omitted.add(index);
    bytes -= sizes[index] + (count > 1 ? 1 : 0);
    count--;
    omittedAssistantMessages++;
  }
  if (bytes > maxBytes || count > maxMessages) return undefined;
  const selected = messages.filter((_, index) => !omitted.has(index));
  if (exceedsContextBudget(selected, tools) || Buffer.byteLength(JSON.stringify({ messages: selected, tools }), 'utf8') > maxBytes)
    return undefined;
  return { messages: selected, omittedAssistantMessages };
}

/** Historic facts have no free-text body and never assert the current tree passed. */
export function priorFactCard(changeFacts: RunEvent[], verifications: VerificationRecord[]): ChatCompletionMessageParam | undefined {
  const lines: string[] = [];
  for (const event of changeFacts.slice(-5)) {
    if (event.type === 'approval_resolved') lines.push('Approval ' + event.approvalId + ': ' + event.decision + '.');
    if (event.type === 'change_finished') lines.push('Change ' + event.changeId + ': ' + event.status + '.');
  }
  for (const record of verifications.slice(-5)) {
    if (!/^[a-f0-9]{64}$/.test(record.fingerprint)) continue;
    lines.push('Historical verification ' + record.id + ': ' + record.status +
      ', exit=' + (record.exitCode ?? 'not recorded') + ', fingerprint=' + record.fingerprint + '.');
  }
  if (!lines.length) return undefined;
  return { role: 'system', content: 'Previous durable outcomes (not current-code claims). File contents and old logs are absent. ' +
    'A historical pass applies only to its fingerprint; check current files before claiming they pass. ' + lines.join(' ') };
}
