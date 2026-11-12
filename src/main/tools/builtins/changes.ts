import { z } from 'zod';
import type { ToolInvocationContext } from '../host-context';
import type { ToolAvailabilityContext, ToolPack, ToolRegistration, ToolResult } from '../types';

const pathSchema = z.string().min(1).max(1024);
const MAX_MODEL_CHANGE_BYTES = 8192;
const MAX_PATCH_TEXT_BYTES = 32 * 1024;

const changeSchema = z.object({
  scopeId: z.string().uuid().optional(),
  path: pathSchema,
  operation: z.enum(['create', 'modify']),
  content: z.string().max(MAX_MODEL_CHANGE_BYTES).refine(value => Buffer.byteLength(value, 'utf8') <= MAX_MODEL_CHANGE_BYTES),
  description: z.string().max(2000),
}).strict();

const patchSchema = z.object({
  scopeId: z.string().uuid().optional(),
  path: pathSchema,
  expectedVersion: z.string().regex(/^[a-f0-9]{64}$/),
  edits: z.array(z.object({ oldText: z.string().min(1), newText: z.string() }).strict()).min(1).max(20),
  description: z.string().max(2000),
}).strict().superRefine((value, context) => {
  const bytes = value.edits.reduce((total, edit) => total + Buffer.byteLength(edit.oldText, 'utf8') + Buffer.byteLength(edit.newText, 'utf8'), 0);
  if (bytes > MAX_PATCH_TEXT_BYTES) context.addIssue({ code: z.ZodIssueCode.custom, message: 'Patch is too large' });
});

const changeDefinition = {
  type: 'function' as const,
  function: {
    name: 'propose_file_change',
    description: 'Propose a complete UTF-8 file for user approval. Content is limited to 8192 UTF-8 bytes.',
    parameters: { type: 'object', properties: {
      scopeId: { type: 'string', format: 'uuid', description: 'Explicit run resource scope ID. Omission selects only the primary project.' },
      path: { type: 'string', minLength: 1, maxLength: 1024 },
      operation: { type: 'string', enum: ['create', 'modify'] },
      content: { type: 'string', maxLength: MAX_MODEL_CHANGE_BYTES },
      description: { type: 'string', maxLength: 2000 },
    }, required: ['path', 'operation', 'content', 'description'], additionalProperties: false },
  },
};

const patchDefinition = {
  type: 'function' as const,
  function: {
    name: 'propose_file_patch',
    description: 'Propose exact replacements in one existing UTF-8 file. Supply the SHA-256 version returned by read_file.',
    parameters: { type: 'object', properties: {
      scopeId: { type: 'string', format: 'uuid', description: 'Explicit run resource scope ID. Omission selects only the primary project.' },
      path: { type: 'string', minLength: 1, maxLength: 1024 },
      expectedVersion: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      edits: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object', properties: {
        oldText: { type: 'string', minLength: 1 }, newText: { type: 'string' },
      }, required: ['oldText', 'newText'], additionalProperties: false } },
      description: { type: 'string', maxLength: 2000 },
    }, required: ['path', 'expectedVersion', 'edits', 'description'], additionalProperties: false },
  },
};

function unavailable(): ToolResult { return { ok: false, error: { code: 'approval_required', message: 'Approval is unavailable.' } }; }

const changeTool: ToolRegistration<z.infer<typeof changeSchema>> = {
  id: 'propose_file_change', apiVersion: 1, source: 'builtin', semantic: 'workspace_change', permission: 'file_write',
  contextRetention: 'durable_fact', schema: changeSchema, definition: changeDefinition,
  async invoke(context: ToolInvocationContext, args) {
    if (!context.workspace && !context.resource) return unavailable();
    return context.approval.proposeFileChange({ ...args }, context.signal);
  },
};

const patchTool: ToolRegistration<z.infer<typeof patchSchema>> = {
  id: 'propose_file_patch', apiVersion: 1, source: 'builtin', semantic: 'workspace_change', permission: 'file_write',
  contextRetention: 'durable_fact', schema: patchSchema, definition: patchDefinition,
  async invoke(context: ToolInvocationContext, args) {
    if (!context.workspace && !context.resource) return unavailable();
    return context.approval.proposeFilePatch({ scopeId: args.scopeId, path: args.path, expectedVersion: args.expectedVersion,
      edits: args.edits, description: args.description }, context.signal);
  },
};

export const FileChangeToolPack: ToolPack = Object.freeze({
  id: 'workspace-change',
  tools: (context: ToolAvailabilityContext) => (context.writableResourcesAvailable ?? context.workspaceAvailable) ? [changeTool, patchTool] : [],
});

export const fileChangeTools = Object.freeze([changeTool, patchTool]);

