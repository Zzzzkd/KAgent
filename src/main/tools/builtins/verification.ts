import { z } from 'zod';
import { StringDecoder } from 'node:string_decoder';
import type { ToolInvocationContext, VerificationBridge } from '../host-context';
import type { ToolAvailabilityContext, ToolPack, ToolRegistration } from '../types';
import type { AgentTool } from '../../agent/loop';

const schema = z.object({ profileId: z.string().uuid() }).strict();
const definition = {
  type: 'function' as const,
  function: {
    name: 'run_verification',
    description: 'Run a preconfigured isolated test profile after approval. Supply only a profileId.',
    parameters: { type: 'object', properties: { profileId: { type: 'string', format: 'uuid' } },
      required: ['profileId'], additionalProperties: false },
  },
};

const verificationTool: ToolRegistration<z.infer<typeof schema>> = {
  id: 'run_verification', apiVersion: 1, source: 'builtin', semantic: 'verification', permission: 'verification',
  contextRetention: 'durable_fact', schema, definition,
  async invoke(context: ToolInvocationContext, args) {
    const bridge = context.verification;
    if (!bridge || !bridge.profileIds.includes(args.profileId)) return { ok: false, error: { code: 'invalid_profile', message: 'Verification profile is unavailable.' } };
    const outcome = await bridge.execute(args.profileId, context.signal);
    if (outcome.status === 'not_run') return { ok: false, error: { code: 'verification_not_run', message: 'Verification was not approved or was cancelled.' } };
    const record = outcome.record;
    let logExcerpt = '';
    if (record.logId && bridge.readLog) {
      try {
        const clean = String(await bridge.readLog(record)).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ');
        logExcerpt = new StringDecoder('utf8').write(Buffer.from(clean).subarray(0, 16 * 1024));
      } catch { logExcerpt = '[Verification log unavailable.]'; }
    }
    const fact = { kind: 'verification' as const, verificationId: record.id, status: outcome.status,
      exitCode: record.exitCode, fingerprint: record.fingerprint, logId: record.logId,
      truncated: !!record.truncated };
    const value = { status: outcome.status, exitCode: record.exitCode, fingerprint: record.fingerprint,
      verificationId: record.id, logId: record.logId, truncated: !!record.truncated, logExcerpt };
    if (outcome.status === 'passed') return { ok: true, value, facts: [fact] };
    return { ok: false, error: { code: `verification_${outcome.status}`, message: 'Verification did not pass.' }, details: value, facts: [fact] };
  },
};

export const VerificationToolPack: ToolPack = Object.freeze({
  id: 'verification',
  tools: (context: ToolAvailabilityContext) => context.verificationAvailable && context.toolCalls === 'verified' ? [verificationTool] : [],
});

export const verificationTools = Object.freeze([verificationTool]);

/** Legacy callers share the same verification implementation as native catalogs. */
export function createLegacyVerificationTool(verification: VerificationBridge): AgentTool {
  return { definition: verificationTool.definition, schema: verificationTool.schema,
    permission: verificationTool.permission, requiresApproval: true,
    semantic: verificationTool.semantic, contextRetention: verificationTool.contextRetention,
    executeResult: (args, signal, toolCallId) => verificationTool.invoke({ sessionId: 'legacy', runId: 'legacy',
      toolCallId, signal, verification, approval: {
        async proposeFileChange() { throw new Error('Unavailable'); },
        async proposeFilePatch() { throw new Error('Unavailable'); },
      } }, args),
    async execute() { throw new Error('Verification approval path required'); } };
}
