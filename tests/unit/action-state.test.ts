import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  actionKey,
  dropSessionErrors,
  errorView,
  isAnyPending,
  isPending,
  issue,
  noErrors,
  pendingLabel,
  setApprovalError,
  setGlobalError,
  setPending,
  setSessionError,
  setSettingsError,
} from '../../src/renderer/src/action-state';

describe('pending actions', () => {
  it('marks and clears a single key without touching the others', () => {
    let pending = setPending({}, actionKey.settingsTest('p1'), true);
    pending = setPending(pending, actionKey.settingsSave, true);
    expect(isPending(pending, actionKey.settingsTest('p1'))).toBe(true);
    expect(isPending(pending, actionKey.settingsSave)).toBe(true);

    pending = setPending(pending, actionKey.settingsTest('p1'), false);
    expect(isPending(pending, actionKey.settingsTest('p1'))).toBe(false);
    expect(isPending(pending, actionKey.settingsSave)).toBe(true);
  });

  it('keeps the same object when nothing changes, so React can bail out', () => {
    const pending = setPending({}, 'a', true);
    expect(setPending(pending, 'a', true)).toBe(pending);
    expect(setPending(pending, 'b', false)).toBe(pending);
  });

  it('scopes keys per subject: another session never looks busy', () => {
    const pending = setPending({}, actionKey.messageSend('a'), true);
    expect(isPending(pending, actionKey.messageSend('a'))).toBe(true);
    expect(isPending(pending, actionKey.messageSend('b'))).toBe(false);
    expect(isAnyPending(pending, [actionKey.taskStop('a'), actionKey.approvalDecide('a')])).toBe(false);
  });

  it('labels only the button that owns the action', () => {
    const pending = setPending({}, actionKey.settingsSave, true);
    expect(pendingLabel(pending, actionKey.settingsSave, '保存配置', '保存中…')).toBe('保存中…');
    expect(pendingLabel(pending, actionKey.settingsTest('p1'), '测试此配置', '测试中…')).toBe('测试此配置');
  });
});

describe('error board', () => {
  it('routes each failure to exactly one surface', () => {
    const board = setSessionError(
      setSettingsError(setGlobalError(noErrors, issue('会话列表失败')), issue('保存失败')),
      'a', issue('发送失败')
    );
    const view = errorView(board, { sessionId: 'a', hasApproval: true, settingsOpen: true });
    expect(view).toEqual({
      global: { text: '会话列表失败' },
      session: { text: '发送失败' },
      approval: null,
      settings: { text: '保存失败' },
    });
  });

  it('keeps the raw cause out of the instruction', () => {
    const board = setSessionError(noErrors, 'a', issue('发送失败。请检查网络后重试。', 'ECONNRESET: socket hang up'));
    const shown = errorView(board, { sessionId: 'a', hasApproval: false, settingsOpen: false }).session;
    expect(shown?.text).toBe('发送失败。请检查网络后重试。');
    expect(shown?.text).not.toContain('ECONNRESET');
    expect(shown?.detail).toBe('ECONNRESET: socket hang up');
  });

  it('never renders a settings error outside the dialog', () => {
    const board = setSettingsError(noErrors, issue('保存失败'));
    const closed = errorView(board, { sessionId: 'a', hasApproval: false, settingsOpen: false });
    expect(closed.settings).toBeNull();
    expect(closed.session).toBeNull();
    expect(closed.global).toBeNull();
  });

  it('keeps approval failures inside the approval card', () => {
    const board = setApprovalError(noErrors, 'a', issue('提交审批失败'));
    expect(errorView(board, { sessionId: 'a', hasApproval: true, settingsOpen: false }).approval).toEqual({ text: '提交审批失败' });
    // Once the card is gone the message goes with it instead of leaking upward.
    const after = errorView(board, { sessionId: 'a', hasApproval: false, settingsOpen: false });
    expect(after.approval).toBeNull();
    expect(after.session).toBeNull();
  });

  it('hides another session\'s error after switching', () => {
    const board = setSessionError(noErrors, 'a', issue('发送失败'));
    expect(errorView(board, { sessionId: 'b', hasApproval: false, settingsOpen: false }).session).toBeNull();
    expect(errorView(board, { sessionId: 'a', hasApproval: false, settingsOpen: false }).session).toEqual({ text: '发送失败' });
  });

  it('drops every error that belonged to a deleted session', () => {
    const board = setApprovalError(setSessionError(noErrors, 'a', issue('发送失败')), 'a', issue('提交审批失败'));
    const dropped = dropSessionErrors(board, 'a');
    expect(errorView(dropped, { sessionId: 'a', hasApproval: true, settingsOpen: false })).toEqual({ global: null, session: null, approval: null, settings: null });
    expect(dropSessionErrors(noErrors, 'a')).toBe(noErrors);
  });

  it('clears a message by writing null', () => {
    const board = setSessionError(noErrors, 'a', issue('发送失败'));
    expect(errorView(setSessionError(board, 'a', null), { sessionId: 'a', hasApproval: false, settingsOpen: false }).session).toBeNull();
  });

  it('treats an identical message as unchanged', () => {
    const board = setSessionError(noErrors, 'a', issue('发送失败', 'ECONNRESET'));
    expect(setSessionError(board, 'a', issue('发送失败', 'ECONNRESET'))).toBe(board);
    expect(setSessionError(board, 'a', issue('发送失败', 'ETIMEDOUT'))).not.toBe(board);
  });
});

// The bookkeeping above is only worth anything if the app reads from it. Guard
// the wiring the same way dialog-focus.test.ts guards the dialog.
describe('renderer wiring', () => {
  const mainTsx = readFileSync(fileURLToPath(new URL('../../src/renderer/src/main.tsx', import.meta.url)), 'utf8');

  it('no longer owns a single global busy flag or error string', () => {
    expect(mainTsx).not.toContain('const [busy, setBusy]');
    expect(mainTsx).not.toContain('const [error, setError]');
    expect(mainTsx).not.toContain('setBusy(');
    expect(mainTsx).not.toContain('setError(');
  });

  it('drives every surface from its own slot', () => {
    expect(mainTsx).toContain('errorView(');
    expect(mainTsx).toContain('shown.session');
    expect(mainTsx).toContain('shown.approval');
    expect(mainTsx).toContain('shown.settings');
    expect(mainTsx).toContain('actionKey.settingsTest');
    expect(mainTsx).toContain('actionKey.approvalDecide');
  });

  it('does not gate the composer on settings work', () => {
    const sendButton = mainTsx.slice(mainTsx.indexOf('aria-label="发送消息"') - 400, mainTsx.indexOf('aria-label="发送消息"'));
    expect(sendButton).not.toContain('settings');
  });
});
