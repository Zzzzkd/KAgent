import type { ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions';
import type { ZodTypeAny } from 'zod';
import { ProviderError, type DeepSeekEvent, type DeepSeekRequest } from '../providers/deepseek';
import { ReadContext, fitReadOnlyValue } from './read-context';
import type { ToolPermission } from '../../shared/agent-protocol';
import { boundedCapabilities, CONSERVATIVE_PROVIDER_CAPABILITIES, type ProviderCapabilities } from '../providers/capabilities';
import { createLegacyToolRuntime } from '../tools/legacy-runtime';
import { ToolExecutor } from '../tools/executor';
import type { ToolFact, ToolContextRetention, ToolContextFormat, ToolSemantic, ToolExecutionStatus } from '../tools/types';
import type { ToolHostContext } from '../tools/host-context';
import type { ToolCatalog } from '../tools/types';

/** All tool handlers, including approval handlers, must honor signal before side effects. */
export interface AgentTool {
  definition: ChatCompletionTool;
  schema: Pick<ZodTypeAny, 'safeParse'>;
  execute: (args: any, signal: AbortSignal) => Promise<unknown>;
  permission?: ToolPermission;
  requiresApproval?: boolean;
  semantic?: ToolSemantic;
  executeResult?: (args: any, signal: AbortSignal, callId: string) => Promise<ToolResult>;
  contextRetention?: ToolContextRetention;
  contextFormat?: ToolContextFormat;
}
export type AgentEvent =
  | { type: 'context_compacted'; count: number }
  | { type: 'reasoning'; text: string }
  | { type: 'text'; text: string }
  | { type: 'tool_start'; id: string; name: string }
  | { type: 'awaiting_approval'; id: string; name: string }
  | { type: 'tool_result'; id: string; name: string; result: ToolResult; outputOmittedAfterSuccess?: true; facts?: readonly ToolFact[]; executionStatus?: ToolExecutionStatus; semantic?: ToolSemantic };
export type ToolResult = import('../tools/types').ToolResult;
export interface AgentOptions {
  provider: { stream(request: DeepSeekRequest): AsyncIterable<DeepSeekEvent> };
  messages: ChatCompletionMessageParam[];
  tools?: AgentTool[];
  signal?: AbortSignal;
  maxToolSteps?: number;
  onEvent?: (event: AgentEvent) => void;
  /** Must obtain explicit approval and return the actual execution result, or a rejection/error result. On cancellation it must settle only after any in-flight side effects have stopped. */
  approveTool?: (tool: AgentTool, args: any, signal: AbortSignal, callId?: string) => Promise<ToolResult>;
  /** Trusted, deterministic check: a true result means the approval gate will auto-approve, so no user-facing "awaiting" state is emitted. */
  autoDecision?: (tool: AgentTool, args: unknown) => boolean;
  capabilities?: ProviderCapabilities;
  /** The application owns the catalog lifetime; the loop owns its cancellation signal. */
  runtime?: { catalog: ToolCatalog; createHost(signal: AbortSignal): ToolHostContext };
  /** Stop after a completed tool result without leaving an unpaired tool call. */
  stopAfterToolResult?: (event: Extract<AgentEvent, { type: 'tool_result' }>) => AgentResult['error'] | undefined;
}
export interface AgentResult {
  status: 'completed' | 'cancelled' | 'failed' | 'step_limit';
  messages: ChatCompletionMessageParam[];
  steps: number;
  text?: string;
  reasoning?: string;
  error?: { code: string; message: string };
}

// Default budget for unknown models, not a global ceiling or a token guarantee.
// A resolved provider budget includes serialized tools, metadata and all content.
export const MAX_CONTEXT_BYTES = CONSERVATIVE_PROVIDER_CAPABILITIES.contextBytes;
export const MAX_CONTEXT_MESSAGES = CONSERVATIVE_PROVIDER_CAPABILITIES.contextMessages;
// Image payloads are bounded separately from the text/tool context budget.
export const MAX_CONTEXT_IMAGE_CHARS = 56 * 1024 * 1024;
export function contextBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value, (_key, item: unknown) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const part = item as { type?: unknown; image_url?: { url?: unknown } };
      if (part.type === 'image_url' && typeof part.image_url?.url === 'string' && /^data:image\/(png|jpeg|webp);base64,/.test(part.image_url.url))
        return { ...part, image_url: { ...part.image_url, url: '[image]' } };
    }
    return item;
  }), 'utf8');
}
export function imagePayloadChars(messages: ChatCompletionMessageParam[]): number {
  let size = 0;
  for (const message of messages) if (message.role === 'user' && Array.isArray(message.content)) for (const part of message.content) if (part.type === 'image_url') size += part.image_url.url.length;
  return size;
}
// Bound each model response before appending or emitting its next fragment.
export const MAX_RESPONSE_TEXT_CHARS = 1024 * 1024;
// Reserve a message slot and room for a modest next user turn.
export const NEXT_USER_TURN_RESERVE_CHARS = 4096;
const OUTPUT_LIMIT_ERROR = { code: 'output_limit', message: '模型输出超过安全限制，已停止生成。' } as const;
export const CONTEXT_LIMIT_ERROR = { code: 'context_limit', message: '上下文超过安全限制，无法继续发送。请新建会话或缩小任务范围；已执行的操作请以审批结果和实际文件为准。' } as const;
export function exceedsContextBudget(messages: ChatCompletionMessageParam[], tools: ChatCompletionTool[],
  maxBytes = MAX_CONTEXT_BYTES, maxMessages = MAX_CONTEXT_MESSAGES): boolean {
  return messages.length > maxMessages || imagePayloadChars(messages) > MAX_CONTEXT_IMAGE_CHARS || contextBytes({ messages, tools }) > maxBytes;
}

class Cancelled extends Error {}
const failure = (code: string, message: string): ToolResult => ({ ok: false, error: { code, message } });
// Select trusted, static messages only; neither SDK errors nor ProviderError.message
// may cross the agent boundary, even if a provider has modified the error object.
function providerFailure(error: ProviderError): AgentResult['error'] {
  switch (error.code) {
    case 'authentication': return { code: 'authentication', message: '模型认证失败，请检查 API 密钥及服务配置。' };
    case 'timeout': return { code: 'timeout', message: '模型请求超时，请检查网络后重试。' };
    case 'network': return { code: 'network', message: '模型连接失败，请检查网络及服务配置后重试。' };
    case 'invalid_response': return { code: 'invalid_response', message: '模型返回了无效或不完整的响应，请重试。' };
    case 'output_limit': return OUTPUT_LIMIT_ERROR;
    default: return { code: 'agent_failed', message: 'Agent could not complete the request.' };
  }
}
function check(signal: AbortSignal): void { if (signal.aborted) throw new Cancelled(); }
/** Race non-cooperative dependencies while ensuring their late rejection is observed. */
function abortable<T>(work: PromiseLike<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) { reject(new Cancelled()); return; }
    const abort = () => { cleanup(); reject(new Cancelled()); };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(work).then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}

/** Runs one conversation. Model text is untrusted; tool_result events are the authoritative execution record. */
export async function runAgent(options: AgentOptions): Promise<AgentResult> {
  const messages = [...options.messages];
  const capabilities = boundedCapabilities(options.capabilities ?? CONSERVATIVE_PROVIDER_CAPABILITIES);
  const availableTools = capabilities.toolCalls === 'unavailable' ? [] : options.tools ?? [];
  const nextUserReserve = Math.min(NEXT_USER_TURN_RESERVE_CHARS,
    Math.max(512, Math.floor(capabilities.contextBytes / 5)));
  const limit = options.maxToolSteps ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('maxToolSteps must be a nonnegative safe integer');
  const controller = new AbortController();
  const forwardAbort = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener('abort', forwardAbort, { once: true });
  const signal = controller.signal;
  let steps = 0;
  const emit = (event: AgentEvent) => { check(signal); options.onEvent?.(event); check(signal); };
  let reasoning = '';
  const outcome = (status: AgentResult['status'], error?: AgentResult['error'], text?: string): AgentResult => ({ status, messages, steps,
    ...(error && { error }), ...(text !== undefined && { text }), ...(reasoning && { reasoning }) });
  let legacy: ReturnType<typeof createLegacyToolRuntime> | undefined;
  try {
    legacy = options.runtime ? undefined : createLegacyToolRuntime({ ...options, tools: availableTools, signal,
      emitApproval: (id, name) => emit({ type: 'awaiting_approval', id, name }) });
    const catalog = options.runtime?.catalog ?? legacy!.catalog;
    const host = options.runtime ? options.runtime.createHost(signal) : legacy!.host;
    if (host.signal !== signal) throw new Error('Host must use the run signal');
    const definitions = capabilities.toolCalls === 'unavailable' ? [] : catalog.definitions();
    if (capabilities.toolCalls === 'unavailable' && catalog.tools.length) throw new Error('Unavailable model cannot receive tools');
    const executor = new ToolExecutor({ catalog, host: { ...host, events: {
      async publish(event) {
        await host.events.publish(event);
        if (event.type === 'tool_started') emit({ type: 'tool_start', id: event.toolCallId, name: event.toolId });
      },
    } } });
    const exceeds = (candidate: ChatCompletionMessageParam[]) => exceedsContextBudget(candidate, definitions,
      capabilities.contextBytes, capabilities.contextMessages);
    const context = new ReadContext(messages, exceeds, count => emit({ type: 'context_compacted', count }));
    while (true) {
      check(signal);
      if (!context.fit([])) return outcome('failed', CONTEXT_LIMIT_ERROR);
      const calls: Extract<DeepSeekEvent, { type: 'tool_call' }>[] = [];
      const textFits = (content: string) => context.fit([
        { role: 'assistant', content }, { role: 'user', content: 'x'.repeat(nextUserReserve) },
      ]);
      // Even an empty completion must leave space for a subsequent user turn.
      if (!textFits('')) return outcome('failed', CONTEXT_LIMIT_ERROR);
      let text = '', toolReasoning = '';
      let roundHasReasoning = false;
      let finish: string | null | undefined;
      let iterator: AsyncIterator<DeepSeekEvent>;
      try {
        iterator = options.provider.stream({ messages: [...messages], tools: definitions, signal })[Symbol.asyncIterator]();
      } catch (error) {
        if (signal.aborted || error instanceof Cancelled || (error instanceof ProviderError && error.code === 'cancelled')) return outcome('cancelled');
        return outcome('failed', error instanceof ProviderError ? providerFailure(error) : { code: 'agent_failed', message: 'Agent could not complete the request.' });
      }
      let streamDone = false;
      try {
        while (true) {
          check(signal);
          let item: IteratorResult<DeepSeekEvent>;
          try {
            item = await abortable(iterator.next(), signal);
          } catch (error) {
            if (signal.aborted || error instanceof Cancelled || (error instanceof ProviderError && error.code === 'cancelled')) return outcome('cancelled');
            return outcome('failed', error instanceof ProviderError ? providerFailure(error) : { code: 'agent_failed', message: 'Agent could not complete the request.' });
          }
          check(signal);
          if (item.done) { streamDone = true; break; }
          const event = item.value;
          if (finish !== undefined) throw new Error('Events after finish');
          if (event.type === 'text') {
            if (event.text.length > capabilities.maxOutputChars - reasoning.length - text.length) return outcome('failed', OUTPUT_LIMIT_ERROR);
            const nextText = text + event.text;
            if (!textFits(nextText)) return outcome('failed', CONTEXT_LIMIT_ERROR);
            text = nextText;
            emit(event);
          }
          else if (event.type === 'reasoning') {
            const fragment = (!roundHasReasoning && reasoning ? '\n\n' : '') + event.text;
            if (fragment.length > capabilities.maxOutputChars - reasoning.length - text.length) return outcome('failed', OUTPUT_LIMIT_ERROR);
            reasoning += fragment;
            roundHasReasoning = true;
            if (event.continuation) toolReasoning += event.text;
            emit({ type: 'reasoning', text: fragment });
          }
          else if (event.type === 'tool_call') calls.push(event);
          else if (event.type === 'finish') finish = event.reason;
          else throw new Error('Unknown provider event');
        }
      } finally {
        // Do not wait for a non-cooperative stream on cancellation or failure.
        if (!streamDone && iterator.return) {
          try { void Promise.resolve(iterator.return()).catch(() => {}); } catch { /* best-effort cleanup */ }
        }
      }
      check(signal);
      if (finish === 'stop' && calls.length === 0) {
        messages.push({ role: 'assistant', content: text });
        return outcome('completed', undefined, text);
      }
      if (finish !== 'tool_calls' || calls.length === 0 || calls.some(c => !c.id || !c.name) || new Set(calls.map(c => c.id)).size !== calls.length) {
        return outcome('failed', { code: 'invalid_response', message: 'Model returned an incomplete or invalid response.' });
      }
      // A batch is indivisible for budgeting: do not execute a prefix and leave
      // the remaining calls without results when the remaining budget is too small.
      if (calls.length > limit - steps) return outcome('step_limit', { code: 'step_limit', message: 'Tool step limit reached.' });
      messages.push({ role: 'assistant', content: text || null,
        ...(toolReasoning && { reasoning_content: toolReasoning }),
        tool_calls: calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } })) });
      const tooLarge = failure('output_too_large', 'Tool output exceeds the context budget; retry with a smaller limit or narrower query.');
      const shortResult = JSON.stringify(tooLarge);
      const reserved = (start: number): ChatCompletionMessageParam[] => [
        ...calls.slice(start).map(c => ({ role: 'tool' as const, tool_call_id: c.id, content: shortResult })),
        { role: 'assistant', content: '' }, { role: 'user', content: 'x'.repeat(nextUserReserve) },
      ];
      // Do not begin a batch unless even short error results can fit.
      if (!context.fit(reserved(0))) return outcome('failed', CONTEXT_LIMIT_ERROR);
      const batch = executor.prepareBatch(calls);
      try {
        for (const [index, call] of calls.entries()) {
          check(signal);
          steps++;
          const execution = await batch.next();
          const tool = execution.tool;
          const { facts, ...payload } = execution.result;
          let result: ToolResult = payload;
          if (signal.aborted) {
            // Effects settle before cancellation. Preserve the result and facts for the caller.
            if (tool && tool.permission !== 'read') {
              messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(payload) });
              options.onEvent?.({ type: 'tool_result', id: call.id, name: call.name, result: payload,
                ...(facts?.length && { facts }), executionStatus: execution.status, semantic: tool.semantic });
            }
            return outcome('cancelled', execution.fatalError);
          }
          if (execution.fatalError && !result.ok && result.error.code === 'audit_failed') return outcome('failed', execution.fatalError);
          let outputOmittedAfterSuccess = false;
          let serialized: string;
          try {
            serialized = JSON.stringify(result);
            if (!serialized || (result.ok && !Object.prototype.hasOwnProperty.call(JSON.parse(serialized), 'value'))) throw new Error();
          } catch { result = failure('invalid_tool_result', 'Tool result is not serializable.'); serialized = JSON.stringify(result); }
          let toolMessage: ChatCompletionMessageParam = { role: 'tool', tool_call_id: call.id, content: serialized };
          // Only known read-only tools can have their successful result replaced.
          if (result.ok && tool?.permission === 'read' && tool.contextRetention === 'evictable_read' && !context.fit([toolMessage, ...reserved(index + 1)])) {
            const prefix = fitReadOnlyValue(tool?.contextFormat ?? 'opaque', result.value, value => !exceedsContextBudget([
              ...messages, { role: 'tool', tool_call_id: call.id, content: JSON.stringify({ ok: true, value }) }, ...reserved(index + 1),
            ], definitions, capabilities.contextBytes, capabilities.contextMessages));
            if (prefix !== undefined) result = { ok: true, value: prefix };
            else { result = tooLarge; outputOmittedAfterSuccess = true; }
            serialized = JSON.stringify(result);
            toolMessage = { role: 'tool', tool_call_id: call.id, content: serialized };
          }
          messages.push(toolMessage);
          if (result.ok && tool?.permission === 'read') context.remember(messages.length - 1, tool.contextRetention, result.value);
          const resultEvent: Extract<AgentEvent, { type: 'tool_result' }> =
            { type: 'tool_result', id: call.id, name: call.name, result,
              ...(facts?.length && { facts }),
              ...((options.runtime || facts?.length) && { executionStatus: execution.status, semantic: tool?.semantic }),
              ...(outputOmittedAfterSuccess && { outputOmittedAfterSuccess: true as const }) };
          emit(resultEvent);
          // Keep true results (especially approved writes), but stop before any later
          // side effect if the actual result and reserved messages no longer fit.
          if (!context.fit(reserved(index + 1))) return outcome('failed', CONTEXT_LIMIT_ERROR);
          const stopError = options.stopAfterToolResult?.(resultEvent);
          if (stopError || execution.fatalError) return outcome('failed', stopError ?? execution.fatalError);
        }
      } finally { batch.dispose(); }
    }
  } catch (error) {
    if (signal.aborted || error instanceof Cancelled) return outcome('cancelled');
    return outcome('failed', { code: 'agent_failed', message: 'Agent could not complete the request.' });
  } finally {
    legacy?.dispose();
    options.signal?.removeEventListener('abort', forwardAbort);
    controller.abort();
  }
}
