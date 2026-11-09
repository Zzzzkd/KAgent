import type { ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions';
import type { ZodTypeAny } from 'zod';
import { ProviderError, type DeepSeekEvent, type DeepSeekRequest } from '../providers/deepseek';
import { WorkspaceError } from '../workspace/workspace';
import { FileVersionMismatchError } from '../tools/read-only';
import { ReadContext, READ_ONLY_NAMES, fitReadOnlyValue } from './read-context';
import type { ToolPermission } from '../../shared/agent-protocol';
import { boundedCapabilities, CONSERVATIVE_PROVIDER_CAPABILITIES, type ProviderCapabilities } from '../providers/capabilities';

/** All tool handlers, including approval handlers, must honor signal before side effects. */
export interface AgentTool {
  definition: ChatCompletionTool;
  schema: ZodTypeAny;
  execute: (args: any, signal: AbortSignal) => Promise<unknown>;
  permission?: ToolPermission;
  requiresApproval?: boolean;
}
function needsApproval(tool: AgentTool | undefined): boolean {
  return !!tool && (tool.permission ? tool.permission !== 'read' : tool.requiresApproval === true);
}
export type AgentEvent =
  | { type: 'context_compacted'; count: number }
  | { type: 'text'; text: string }
  | { type: 'tool_start'; id: string; name: string }
  | { type: 'awaiting_approval'; id: string; name: string }
  | { type: 'tool_result'; id: string; name: string; result: ToolResult; outputOmittedAfterSuccess?: true };
export type ToolResult = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } };
export interface AgentOptions {
  provider: { stream(request: DeepSeekRequest): AsyncIterable<DeepSeekEvent> };
  messages: ChatCompletionMessageParam[];
  tools: AgentTool[];
  signal?: AbortSignal;
  maxToolSteps?: number;
  onEvent?: (event: AgentEvent) => void;
  /** Must obtain explicit approval and return the actual execution result, or a rejection/error result. On cancellation it must settle only after any in-flight side effects have stopped. */
  approveTool?: (tool: AgentTool, args: any, signal: AbortSignal, callId?: string) => Promise<ToolResult>;
  /** Trusted, deterministic check: a true result means the approval gate will auto-approve, so no user-facing "awaiting" state is emitted. */
  autoDecision?: (tool: AgentTool, args: unknown) => boolean;
  capabilities?: ProviderCapabilities;
  /** Stop after a completed tool result without leaving an unpaired tool call. */
  stopAfterToolResult?: (event: Extract<AgentEvent, { type: 'tool_result' }>) => AgentResult['error'] | undefined;
}
export interface AgentResult {
  status: 'completed' | 'cancelled' | 'failed' | 'step_limit';
  messages: ChatCompletionMessageParam[];
  steps: number;
  text?: string;
  error?: { code: string; message: string };
}

// A conservative transport-size proxy, not a model-specific token guarantee. Include
// serialized tool definitions and message metadata as well as all content.
export const MAX_CONTEXT_BYTES = 48_000;
export const MAX_CONTEXT_MESSAGES = 100;
// Bound each model response before appending or emitting its next fragment.
export const MAX_RESPONSE_TEXT_CHARS = 1024 * 1024;
// Reserve a message slot and room for a modest next user turn.
export const NEXT_USER_TURN_RESERVE_CHARS = 4096;
const OUTPUT_LIMIT_ERROR = { code: 'output_limit', message: '模型输出超过安全限制，已停止生成。' } as const;
export const CONTEXT_LIMIT_ERROR = { code: 'context_limit', message: '上下文超过安全限制，无法继续发送。请新建会话或缩小任务范围；已执行的操作请以审批结果和实际文件为准。' } as const;
export function exceedsContextBudget(messages: ChatCompletionMessageParam[], tools: ChatCompletionTool[],
  maxBytes = MAX_CONTEXT_BYTES, maxMessages = MAX_CONTEXT_MESSAGES): boolean {
  return messages.length > maxMessages || Buffer.byteLength(JSON.stringify({ messages, tools }), 'utf8') > maxBytes;
}

class Cancelled extends Error {}
const failure = (code: string, message: string): ToolResult => ({ ok: false, error: { code, message } });
// Only trusted error types receive static diagnostics; never expose their messages.
function toolFailure(error: unknown): ToolResult {
  if (error instanceof FileVersionMismatchError) return failure('version_mismatch', 'File changed since the previous chunk; restart reading.');
  if (error instanceof WorkspaceError) {
    switch (error.code) {
      case 'INVALID_PATH': return failure('invalid_path', 'Invalid workspace path or operation limit.');
      case 'OUTSIDE_WORKSPACE': return failure('outside_workspace', 'Path is outside the workspace.');
      case 'LINK_NOT_ALLOWED': return failure('link_not_allowed', 'Links are not allowed.');
      case 'NOT_FOUND': return failure('not_found', 'Path does not exist.');
      case 'ACCESS_DENIED': return failure('access_denied', 'Access denied.');
      case 'NOT_DIRECTORY': return failure('not_directory', 'Path is not a directory.');
      case 'NOT_FILE': return failure('not_file', 'Path is not a regular file.');
      case 'TOO_LARGE': return failure('too_large', 'File exceeds the size limit.');
      case 'BINARY_FILE': return failure('binary_file', 'File is not supported text.');
      case 'TIMEOUT': return failure('timeout', 'Workspace operation timed out.');
      case 'IO_ERROR': return failure('io_error', 'Workspace operation failed.');
    }
  }
  return failure('tool_failed', 'Tool execution or approval failed.');
}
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
  const availableTools = capabilities.toolCalls === 'unavailable' ? [] : options.tools;
  const nextUserReserve = Math.min(NEXT_USER_TURN_RESERVE_CHARS,
    Math.max(512, Math.floor(capabilities.contextBytes / 5)));
  const limit = options.maxToolSteps ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('maxToolSteps must be a nonnegative safe integer');
  const tools = new Map<string, AgentTool>();
  for (const tool of availableTools) {
    const name = tool.definition.function.name;
    if (!name || tools.has(name)) throw new Error('Tool names must be nonempty and unique');
    tools.set(name, tool);
  }
  const controller = new AbortController();
  const forwardAbort = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener('abort', forwardAbort, { once: true });
  const signal = controller.signal;
  let steps = 0;
  const emit = (event: AgentEvent) => { check(signal); options.onEvent?.(event); check(signal); };
  const outcome = (status: AgentResult['status'], error?: AgentResult['error'], text?: string): AgentResult => ({ status, messages, steps, ...(error && { error }), ...(text !== undefined && { text }) });
  const definitions = availableTools.map(t => t.definition);
  const exceeds = (candidate: ChatCompletionMessageParam[]) => exceedsContextBudget(candidate, definitions,
    capabilities.contextBytes, capabilities.contextMessages);
  const context = new ReadContext(messages, exceeds, count => emit({ type: 'context_compacted', count }));
  try {
    while (true) {
      check(signal);
      if (!context.fit([])) return outcome('failed', CONTEXT_LIMIT_ERROR);
      const calls: Extract<DeepSeekEvent, { type: 'tool_call' }>[] = [];
      const textFits = (content: string) => context.fit([
        { role: 'assistant', content }, { role: 'user', content: 'x'.repeat(nextUserReserve) },
      ]);
      // Even an empty completion must leave space for a subsequent user turn.
      if (!textFits('')) return outcome('failed', CONTEXT_LIMIT_ERROR);
      let text = '';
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
            if (event.text.length > capabilities.maxOutputChars - text.length) return outcome('failed', OUTPUT_LIMIT_ERROR);
            const nextText = text + event.text;
            if (!textFits(nextText)) return outcome('failed', CONTEXT_LIMIT_ERROR);
            text = nextText;
            emit(event);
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
      // Validate the whole batch before allowing any execution or approval.
      const prepared = calls.map(call => {
        const tool = tools.get(call.name);
        if (!tool) return { tool: undefined, args: undefined, error: failure('unknown_tool', 'Unknown tool.') };
        let parsed: unknown;
        try { parsed = JSON.parse(call.arguments); }
        catch { return { tool, args: undefined, error: failure('invalid_arguments', 'Tool arguments are not valid JSON.') }; }
        try {
          const validated = tool.schema.safeParse(parsed);
          if (!validated.success) return { tool, args: undefined, error: failure('invalid_arguments', 'Tool arguments failed validation.') };
          return { tool, args: validated.data, error: undefined };
        } catch {
          return { tool, args: undefined, error: failure('invalid_arguments', 'Tool arguments failed validation.') };
        }
      });
      const invalidBatch = prepared.some(entry => entry.error);
      messages.push({ role: 'assistant', content: text || null, tool_calls: calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } })) });
      const tooLarge = failure('output_too_large', 'Tool output exceeds the context budget; retry with a smaller limit or narrower query.');
      const shortResult = JSON.stringify(tooLarge);
      const reserved = (start: number): ChatCompletionMessageParam[] => [
        ...calls.slice(start).map(c => ({ role: 'tool' as const, tool_call_id: c.id, content: shortResult })),
        { role: 'assistant', content: '' }, { role: 'user', content: 'x'.repeat(nextUserReserve) },
      ];
      // Do not begin a batch unless even short error results can fit.
      if (!context.fit(reserved(0))) return outcome('failed', CONTEXT_LIMIT_ERROR);
      for (const [index, call] of calls.entries()) {
        check(signal);
        steps++;
        emit({ type: 'tool_start', id: call.id, name: call.name });
        const { tool, args, error: validationError } = prepared[index];
        let result: ToolResult;
        if (invalidBatch) result = validationError ?? failure('batch_invalid', 'Tool call skipped because another call in the batch is invalid.');
        else {
          // A valid batch necessarily has a tool for each call.
          const validatedTool = tool!;
          try {
            check(signal);
            if (needsApproval(validatedTool)) {
              if (!options.approveTool) result = failure('approval_required', 'Approval is unavailable.');
              else {
                if (options.autoDecision?.(validatedTool, args) !== true)
                  emit({ type: 'awaiting_approval', id: call.id, name: call.name });
                // Approval may include an in-flight write: do not report cancellation until it settles.
                // The call id lets the caller find the audit record even when no
                // "awaiting approval" event was emitted for an auto-approved call.
                const approved = await options.approveTool(validatedTool, args, signal, call.id);
                check(signal);
                if (!approved || typeof approved !== 'object' || (approved.ok !== true && approved.ok !== false) || (approved.ok === false && (!approved.error || typeof approved.error.code !== 'string' || typeof approved.error.message !== 'string'))) {
                  result = failure('invalid_approval_result', 'Approval returned an invalid result.');
                } else result = approved;
              }
            } else {
              const value = await abortable(validatedTool.execute(args, signal), signal);
              check(signal);
              result = { ok: true, value };
            }
          } catch (error) {
            if (signal.aborted || error instanceof Cancelled) throw new Cancelled();
            result = needsApproval(validatedTool) ? failure('tool_failed', 'Tool execution or approval failed.') : toolFailure(error);
          }
        }
        check(signal);
        let outputOmittedAfterSuccess = false;
        let serialized: string;
        try {
          serialized = JSON.stringify(result);
          if (!serialized || (result.ok && !Object.prototype.hasOwnProperty.call(JSON.parse(serialized), 'value'))) throw new Error();
        } catch { result = failure('invalid_tool_result', 'Tool result is not serializable.'); serialized = JSON.stringify(result); }
        let toolMessage: ChatCompletionMessageParam = { role: 'tool', tool_call_id: call.id, content: serialized };
        // Only known read-only tools can have their successful result replaced.
        if (result.ok && !needsApproval(tool) && READ_ONLY_NAMES.has(call.name) && !context.fit([toolMessage, ...reserved(index + 1)])) {
          const prefix = fitReadOnlyValue(call.name, result.value, value => !exceedsContextBudget([
            ...messages, { role: 'tool', tool_call_id: call.id, content: JSON.stringify({ ok: true, value }) }, ...reserved(index + 1),
          ], definitions, capabilities.contextBytes, capabilities.contextMessages));
          if (prefix !== undefined) result = { ok: true, value: prefix };
          else { result = tooLarge; outputOmittedAfterSuccess = true; }
          serialized = JSON.stringify(result);
          toolMessage = { role: 'tool', tool_call_id: call.id, content: serialized };
        }
        messages.push(toolMessage);
        if (result.ok && !needsApproval(tool)) context.remember(messages.length - 1, call.name, result.value);
        const resultEvent: Extract<AgentEvent, { type: 'tool_result' }> =
          { type: 'tool_result', id: call.id, name: call.name, result,
            ...(outputOmittedAfterSuccess && { outputOmittedAfterSuccess: true as const }) };
        emit(resultEvent);
        // Keep true results (especially approved writes), but stop before any later
        // side effect if the actual result and reserved messages no longer fit.
        if (!context.fit(reserved(index + 1))) return outcome('failed', CONTEXT_LIMIT_ERROR);
        const stopError = options.stopAfterToolResult?.(resultEvent);
        if (stopError) return outcome('failed', stopError);
      }
    }
  } catch (error) {
    if (signal.aborted || error instanceof Cancelled) return outcome('cancelled');
    return outcome('failed', { code: 'agent_failed', message: 'Agent could not complete the request.' });
  } finally {
    options.signal?.removeEventListener('abort', forwardAbort);
    controller.abort();
  }
}
