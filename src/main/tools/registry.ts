import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import type { ZodTypeAny } from 'zod';
import type { ToolPermission } from '../../shared/agent-protocol';
import type { AgentTool } from '../agent/loop';

export function defineTool(
  name: string,
  description: string,
  schema: ZodTypeAny,
  parameters: Record<string, unknown>,
  execute: AgentTool['execute'],
  permission: ToolPermission = 'read'
): AgentTool {
  if (!['read', 'file_write', 'verification'].includes(permission)) throw new TypeError('Invalid tool permission');
  const definition: ChatCompletionTool = { type: 'function', function: { name, description, parameters } };
  return { definition, schema, execute, permission, requiresApproval: permission !== 'read' };
}
