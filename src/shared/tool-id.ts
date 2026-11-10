/** Canonical IDs are application registrations, never model-provided audit labels. */
export type ToolId = string;
export const TOOL_ID_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
export function isToolId(value: unknown): value is ToolId {
  return typeof value === 'string' && TOOL_ID_PATTERN.exec(value)?.[0] === value;
}
