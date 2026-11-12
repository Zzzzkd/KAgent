import { WorkspaceError } from '../workspace/workspace';
import { FileVersionMismatchError } from './read-only';
import type { ToolError, ToolResult } from './types';

/** Static diagnostics only; never persist or echo exception text or tool-supplied messages. */
export const TOOL_ERRORS = Object.freeze({
  unknown_tool: 'Unknown tool.', invalid_arguments: 'Tool arguments failed validation.',
  invalid_call: 'Invalid or repeated tool call.', batch_invalid: 'Tool call skipped because another call in the batch is invalid.',
  approval_required: 'Approval is unavailable.', rejected: 'Tool approval was rejected.', cancelled: 'Tool execution was cancelled.',
  invalid_path: 'Invalid workspace path or operation limit.', outside_workspace: 'Path is outside the workspace.',
  link_not_allowed: 'Links are not allowed.', not_found: 'Path does not exist.', access_denied: 'Access denied.',
  not_directory: 'Path is not a directory.', not_file: 'Path is not a regular file.', too_large: 'File exceeds the size limit.',
  binary_file: 'File is not supported text.', timeout: 'Workspace operation timed out.', io_error: 'Workspace operation failed.',
  version_mismatch: 'File changed since the previous chunk; restart reading.', conflict: 'File changed before the proposal could be applied.',
  failed: 'The operation failed; a file write may have partially changed the file.', tool_failed: 'Tool execution failed.',
  invalid_tool_result: 'Tool returned an invalid or nonserializable result.',
  invalid_approval_result: 'Approval returned an invalid result.',
  outcome_unknown: 'The operation outcome is unknown; side effects may have occurred.',
  audit_failed: 'Tool audit is unavailable; check the actual operation outcome.',
  event_delivery_failed: 'Tool notification failed; durable facts remain authoritative.',
  executor_stopped: 'Tool runtime stopped after an earlier failure.', executor_busy: 'Another tool batch is running.',
  invalid_profile: 'Verification profile is unavailable.', verification_not_run: 'Verification was not approved or was cancelled.',
  verification_failed: 'Verification failed.', verification_stale: 'Verification is stale.',
  verification_unknown: 'Verification outcome is unknown.', verification_cancelled: 'Verification was cancelled.',
  verification_environment_unavailable: 'Verification environment is unavailable.',
  external_unknown: 'External request may have been received; its outcome is unknown. Do not retry automatically.',
  external_authentication: 'External service authentication failed. Check the connection.',
});
export type ToolErrorCode = keyof typeof TOOL_ERRORS;
export function safeCode(value: string): ToolErrorCode {
  return Object.hasOwn(TOOL_ERRORS, value) ? value as ToolErrorCode : 'tool_failed';
}
export function toolError(code: ToolErrorCode): ToolError { return { code, message: TOOL_ERRORS[code] }; }
export function toolFailure(code: ToolErrorCode): ToolResult { return { ok: false, error: toolError(code) }; }
export function exceptionFailure(error: unknown): ToolResult {
  if (error instanceof FileVersionMismatchError) return toolFailure('version_mismatch');
  if (error instanceof WorkspaceError) return toolFailure(safeCode(error.code.toLowerCase()));
  return toolFailure('tool_failed');
}
