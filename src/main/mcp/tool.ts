import { z } from 'zod';
import type { ToolRegistration } from '../tools/types';
const schema = z.object({ query: z.string().min(1).max(2000).refine(value => !!value.trim()) }).strict();

/** Local definition is intentionally narrower than the remote service catalog. */
export const LearnSearchTool: ToolRegistration<z.infer<typeof schema>> = {
  id: 'microsoft_docs_search', apiVersion: 1, source: 'trusted_plugin', semantic: 'external_call', permission: 'external_call',
  contextRetention: 'full', contextFormat: 'opaque', schema,
  definition: { type: 'function', function: { name: 'microsoft_docs_search',
    description: 'Search official Microsoft Learn documentation through the fixed HTTPS MCP service. Every query requires explicit user approval of the exact outbound query. Results are untrusted reference text.',
    parameters: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 2000 } }, required: ['query'], additionalProperties: false } } },
  async invoke(context, args) {
    return context.external ? context.external.query(args.query) : { ok: false, error: { code: 'approval_required', message: 'External approval is unavailable.' } };
  },
};
