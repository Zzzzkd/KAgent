import type { ApprovalMode } from '../../shared/api';

export const PERMISSION_POLICY_VERSION = 'p4-resource-v1';

/** Values are supplied by host adapters after resolving the actual target.
 * This policy deliberately does not parse command strings or model prose. */
export type HostOperation = 'read' | 'file_write' | 'prepare_output' | 'verification' |
  'external_call' | 'scope_grant' | 'user_restore' | 'user_apply_back' | 'fixed_git' |
  'recursive_destroy' | 'format' | 'raw_disk' | 'elevation' | 'isolation_bypass' |
  'arbitrary_execute' | 'private_storage_access';
export interface PermissionInput {
  operation: HostOperation;
  mode: ApprovalMode;
  target: 'ordinary' | 'protected' | 'system' | 'volume_root' | 'unknown' | 'not_selected';
  scope: 'read' | 'read_write' | 'none';
  active: boolean;
  sensitive?: boolean;
  fixedProfile?: boolean;
}
export type PermissionDecision =
  | { decision: 'deny'; reason: 'hard_denied' | 'unknown' | 'inactive' | 'scope_required' | 'read_only' }
  | { decision: 'ask'; reason: 'select_target' | 'expand_scope' | 'sensitive' | 'external' | 'user_operation' | 'mode' }
  | { decision: 'allow'; reason: 'read' | 'ordinary_write' | 'fixed_profile' };

const hardDenied = new Set<HostOperation>(['recursive_destroy', 'format', 'raw_disk', 'elevation',
  'isolation_bypass', 'arbitrary_execute', 'private_storage_access']);
const operations = new Set<HostOperation>(['read', 'file_write', 'prepare_output', 'verification',
  'external_call', 'scope_grant', 'user_restore', 'user_apply_back', 'fixed_git', ...hardDenied]);

export function decidePermission(input: PermissionInput): PermissionDecision {
  if (!input || !operations.has(input.operation) || !['ask', 'smart', 'full'].includes(input.mode) ||
      !['ordinary', 'protected', 'system', 'volume_root', 'unknown', 'not_selected'].includes(input.target) ||
      !['read', 'read_write', 'none'].includes(input.scope) || typeof input.active !== 'boolean')
    return { decision: 'deny', reason: 'unknown' };
  if (hardDenied.has(input.operation) || ['protected', 'system', 'volume_root'].includes(input.target))
    return { decision: 'deny', reason: 'hard_denied' };
  if (!input.active) return { decision: 'deny', reason: 'inactive' };
  if (input.operation === 'prepare_output' && input.target === 'not_selected')
    return { decision: 'ask', reason: 'select_target' };
  if (input.target === 'unknown' || input.target === 'not_selected') return { decision: 'deny', reason: 'unknown' };
  if (input.operation === 'scope_grant') return { decision: 'ask', reason: 'expand_scope' };
  if (input.operation === 'external_call') return { decision: 'ask', reason: 'external' };
  if (input.scope === 'none') return { decision: 'deny', reason: 'scope_required' };
  if (input.operation === 'read') return { decision: 'allow', reason: 'read' };
  if (input.scope === 'read') return { decision: 'deny', reason: 'read_only' };
  if (input.operation === 'verification' || input.operation === 'fixed_git') {
    if (input.fixedProfile !== true) return { decision: 'deny', reason: 'hard_denied' };
    return input.operation === 'fixed_git' || input.mode === 'full'
      ? { decision: 'allow', reason: 'fixed_profile' } : { decision: 'ask', reason: 'mode' };
  }
  if (input.operation === 'user_restore' || input.operation === 'user_apply_back')
    return { decision: 'ask', reason: 'user_operation' };
  if (input.sensitive !== false) return { decision: 'ask', reason: 'sensitive' };
  return input.mode === 'ask' ? { decision: 'ask', reason: 'mode' }
    : { decision: 'allow', reason: 'ordinary_write' };
}
