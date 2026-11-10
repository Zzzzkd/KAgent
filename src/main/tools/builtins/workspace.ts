import { z } from 'zod';
import { LIMITS, listFiles, readFileChunk, searchFiles } from '../read-only';
import type { ToolInvocationContext } from '../host-context';
import type { ToolAvailabilityContext, ToolPack, ToolRegistration } from '../types';

const pathSchema = z.string().max(1024);
const resultLimitSchema = z.number().int().min(1).max(LIMITS.maxResults).optional();
const resultLimitParameter = { type: 'integer', minimum: 1, maximum: LIMITS.maxResults,
  description: 'Maximum number of results; default 200. Overall context limits still apply.' };

const listSchema = z.object({ directory: pathSchema.optional(), limit: resultLimitSchema }).strict();
const readSchema = z.object({ path: pathSchema.min(1), offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.number().int().min(1).max(8192).optional(), expectedVersion: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict();
const searchSchema = z.object({ query: z.string().min(1).max(LIMITS.maxQueryLength), mode: z.enum(['name', 'text']),
  directory: pathSchema.optional(), limit: resultLimitSchema }).strict();

function workspace(context: ToolInvocationContext) {
  if (!context.workspace) throw new Error('Workspace is unavailable');
  return context.workspace;
}

const listTool: ToolRegistration<z.infer<typeof listSchema>> = {
  id: 'list_files', apiVersion: 1, source: 'builtin', semantic: 'workspace_read', permission: 'read',
  contextRetention: 'evictable_read', contextFormat: 'result_list', schema: listSchema,
  definition: { type: 'function', function: { name: 'list_files', description: 'List immediate files in workspace; results may be truncated and cannot be paginated.',
    parameters: { type: 'object', properties: { directory: { type: 'string', maxLength: 1024 }, limit: resultLimitParameter }, additionalProperties: false } } },
  async invoke(context, args) { return { ok: true, value: await listFiles(workspace(context), args.directory, args.limit, { signal: context.signal, deadline: Date.now() + 10_000 }) }; },
};

const readTool: ToolRegistration<z.infer<typeof readSchema>> = {
  id: 'read_file', apiVersion: 1, source: 'builtin', semantic: 'workspace_read', permission: 'read',
  contextRetention: 'evictable_read', contextFormat: 'file_chunk', schema: readSchema,
  definition: { type: 'function', function: { name: 'read_file', description: 'Read a UTF-8 workspace file chunk. Offsets and limits count zero-based Unicode code points, including a BOM. The result contains content, offset, nextOffset, truncated and version (lowercase SHA-256). For subsequent pages use nextOffset and expectedVersion from the previous result; a changed file causes a version mismatch. The returned chunk may be shortened to fit the overall context budget (contextLimited=true); always continue from the actual nextOffset, never the requested limit. Use expectedVersion for continuation. The whole file is read first and remains subject to the file size limit.',
    parameters: { type: 'object', properties: { path: { type: 'string', minLength: 1, maxLength: 1024 }, offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: 'Zero-based Unicode code point offset, including BOM; default 0.' },
      limit: { type: 'integer', minimum: 1, maximum: 8192, description: 'Maximum code points; default 4096. Overall context budget still applies.' }, expectedVersion: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Version from a previous chunk, to detect file changes.' } }, required: ['path'], additionalProperties: false } } },
  async invoke(context, args) { return { ok: true, value: await readFileChunk(workspace(context), args.path, { offset: args.offset, limit: args.limit, expectedVersion: args.expectedVersion, signal: context.signal, deadline: Date.now() + 10_000 }) }; },
};

const searchTool: ToolRegistration<z.infer<typeof searchSchema>> = {
  id: 'search_files', apiVersion: 1, source: 'builtin', semantic: 'workspace_read', permission: 'read',
  contextRetention: 'evictable_read', contextFormat: 'result_list', schema: searchSchema,
  definition: { type: 'function', function: { name: 'search_files', description: 'Search workspace file names or UTF-8 text.',
    parameters: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: LIMITS.maxQueryLength }, mode: { type: 'string', enum: ['name', 'text'] },
      directory: { type: 'string', maxLength: 1024 }, limit: resultLimitParameter }, required: ['query', 'mode'], additionalProperties: false } } },
  async invoke(context, args) { return { ok: true, value: await searchFiles(workspace(context), { ...args, signal: context.signal }) }; },
};

/** Built-in read tools. Registration is static; workspace visibility is selected per run. */
export const WorkspaceToolPack: ToolPack = Object.freeze({
  id: 'workspace',
  tools: (context: ToolAvailabilityContext) => context.workspaceAvailable ? [listTool, readTool, searchTool] : [],
});

export const workspaceTools = Object.freeze([listTool, readTool, searchTool]);

