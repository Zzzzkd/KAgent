import { z } from 'zod';
import { MAX_MODEL_CHANGE_BYTES } from '../../permissions/change-approval';
import { safeRelativeParts } from '../../permissions/resource-resolver';
import type { ToolAvailabilityContext, ToolPack, ToolRegistration } from '../types';

export const fileOutputSchema = z.object({
  basename: z.string().min(1).max(255).refine(value => {
    try { return !value.includes('/') && !value.includes('\\') && safeRelativeParts(value).length === 1; }
    catch { return false; }
  }),
  content: z.string().max(MAX_MODEL_CHANGE_BYTES).refine(value => Buffer.byteLength(value, 'utf8') <= MAX_MODEL_CHANGE_BYTES && !value.includes('\0')),
  description: z.string().max(2000),
}).strict();

export const fileOutputTool: ToolRegistration<z.infer<typeof fileOutputSchema>> = {
  id: 'propose_file_output', apiVersion: 1, source: 'builtin', semantic: 'file_output', permission: 'file_write',
  contextRetention: 'durable_fact', schema: fileOutputSchema,
  definition: { type: 'function', function: {
    name: 'propose_file_output',
    description: 'Propose a UTF-8 text output (at most 8192 bytes). The user must choose Desktop or a native Save location and confirm the exact file and content. This grants no directory access. Never pass a path as basename or claim it is saved before the result.',
    parameters: { type: 'object', properties: { basename: { type: 'string', minLength: 1, maxLength: 255 },
      content: { type: 'string', maxLength: MAX_MODEL_CHANGE_BYTES }, description: { type: 'string', maxLength: 2000 } },
      required: ['basename', 'content', 'description'], additionalProperties: false },
  } },
  async invoke(context, input) {
    return context.output ? context.output.propose(input, context.signal)
      : { ok: false, error: { code: 'approval_required', message: 'Output saving is unavailable.' } };
  },
};

export const FileOutputToolPack: ToolPack = Object.freeze({ id: 'file-output',
  tools: (context: ToolAvailabilityContext) => context.fileOutputAvailable === true ? [fileOutputTool] : [] });
