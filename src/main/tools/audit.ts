import type { RunEvent } from '../../shared/agent-protocol';
import type { ToolPermission } from '../../shared/agent-protocol';
import type { SqliteStore } from '../storage/sqlite';
import type { ToolAuditRecorder, ToolEventSink, ToolLifecycleEvent } from './host-context';
import type { ToolCatalog } from './types';

type AuditStore = Pick<SqliteStore, 'beginRuntimeTool' | 'finishRuntimeTool'>;
export interface SqliteToolAuditOptions {
  readonly store: AuditStore;
  readonly catalog: ToolCatalog;
  readonly sessionId: string;
  readonly runId: string;
  readonly publish: (event: RunEvent) => Promise<void> | void;
}

/** Map transient model call IDs to generated database IDs; only canonical names persist. */
export function createSqliteToolAudit(options: SqliteToolAuditOptions): {
  readonly audit: ToolAuditRecorder; readonly events: ToolEventSink;
  readonly auditId: (toolCallId: string) => string | undefined;
} {
  const { store, catalog, sessionId, runId, publish } = options;
  const calls = new Map<string, string>();
  const permissions = new Map<string, ToolPermission>();
  const pending = new Map<string, RunEvent>();
  const audit: ToolAuditRecorder = {
    start({ toolCallId, toolId, permission }) {
      if (calls.has(toolCallId)) throw new TypeError('Duplicate tool call');
      const tool = catalog.get(toolId);
      if (tool ? tool.permission !== permission : toolId !== 'unknown' || permission !== 'read') throw new TypeError('Invalid canonical tool');
      const event = store.beginRuntimeTool({ sessionId, runId, name: toolId, permission });
      if (event.type !== 'tool_started') throw new Error('Invalid tool start event');
      calls.set(toolCallId, event.toolCallId);
      permissions.set(toolCallId, permission);
      pending.set(toolCallId, event);
    },
    finish({ toolCallId, status, resultCode }) {
      if (resultCode !== 'ok' && !/^[a-z][a-z0-9_]{0,63}$/.test(resultCode)) throw new TypeError('Invalid audit result code');
      const id = calls.get(toolCallId);
      if (!id || pending.has(toolCallId)) throw new Error('Tool start was not published');
      const permission = permissions.get(toolCallId);
      const canonicalCode = resultCode === 'ok'
        ? permission === 'file_write' ? 'approved' : permission === 'verification' ? 'passed' : 'ok'
        : resultCode;
      const event = store.finishRuntimeTool({ runId, id, status, resultCode: canonicalCode });
      pending.set(toolCallId, event);
    },
  };
  const events: ToolEventSink = {
    async publish(event: ToolLifecycleEvent) {
      const persisted = pending.get(event.toolCallId);
      if (!persisted || persisted.type !== event.type ||
          event.type === 'tool_started' && persisted.type === 'tool_started' &&
            (event.toolId !== persisted.name || event.permission !== persisted.permission) ||
          event.type === 'tool_finished' && persisted.type === 'tool_finished' && event.status !== persisted.status) {
        throw new Error('Lifecycle event has no matching durable fact');
      }
      // Publication failure cannot undo a committed fact or leave the next finish blocked.
      pending.delete(event.toolCallId);
      await publish(persisted);
    },
  };
  return Object.freeze({ audit: Object.freeze(audit), events: Object.freeze(events), auditId: (id: string) => calls.get(id) });
}
