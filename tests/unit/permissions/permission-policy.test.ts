import { describe, expect, it } from 'vitest';
import { decidePermission, type HostOperation, type PermissionInput } from '../../../src/main/permissions/permission-policy';

const base: PermissionInput = { operation: 'file_write', mode: 'full', target: 'ordinary', scope: 'read_write', active: true, sensitive: false };
describe('host permission policy', () => {
  it.each(['ask', 'smart', 'full'] as const)('hard denials precede %s mode and approval', mode => {
    for (const operation of ['recursive_destroy', 'format', 'raw_disk', 'elevation', 'isolation_bypass', 'arbitrary_execute', 'private_storage_access'] as HostOperation[])
      expect(decidePermission({ ...base, mode, operation })).toEqual({ decision: 'deny', reason: 'hard_denied' });
    for (const target of ['protected', 'system', 'volume_root'] as const)
      for (const operation of ['read', 'file_write', 'scope_grant'] as const)
        expect(decidePermission({ ...base, mode, operation, target }).decision).toBe('deny');
  });
  it.each(['ask', 'smart', 'full'] as const)('does not promote scopes in %s', mode => {
    expect(decidePermission({ ...base, mode, scope: 'read' })).toEqual({ decision: 'deny', reason: 'read_only' });
    expect(decidePermission({ ...base, mode, scope: 'none' }).decision).toBe('deny');
    expect(decidePermission({ ...base, mode, active: false }).decision).toBe('deny');
    expect(decidePermission({ ...base, mode, sensitive: true })).toEqual({ decision: 'ask', reason: 'sensitive' });
    expect(decidePermission({ ...base, mode, operation: 'external_call' }).decision).toBe('ask');
    expect(decidePermission({ ...base, mode, operation: 'user_restore' }).decision).toBe('ask');
    expect(decidePermission({ ...base, mode, operation: 'user_apply_back' }).decision).toBe('ask');
  });
  it('admits content preparation without giving a parent scope', () => {
    expect(decidePermission({ ...base, operation: 'prepare_output', target: 'not_selected', scope: 'none' }))
      .toEqual({ decision: 'ask', reason: 'select_target' });
    expect(decidePermission({ ...base, target: 'not_selected', scope: 'none' }).decision).toBe('deny');
  });
  it('requires a trusted fixed verification profile and rejects unknown operations', () => {
    expect(decidePermission({ ...base, operation: 'verification' }).decision).toBe('deny');
    expect(decidePermission({ ...base, operation: 'verification', fixedProfile: true }).decision).toBe('allow');
    expect(decidePermission({ ...base, operation: 'shell' as HostOperation }).decision).toBe('deny');
    expect(decidePermission({ ...base, mode: 'invalid' as never }).decision).toBe('deny');
  });
  it('treats quoted dangerous commands as ordinary document bytes', () => {
    const withText = { ...base, content: 'Examples: rm -rf /, sudo', description: 'sudo is not a capability' };
    expect(decidePermission(withText)).toEqual({ decision: 'allow', reason: 'ordinary_write' });
  });
});
