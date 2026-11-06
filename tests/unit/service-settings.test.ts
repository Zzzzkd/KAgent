import { describe, expect, it, vi } from 'vitest';
import type { ApplicationBackend } from '../../src/main/app/service';
import { SecretDecryptionError, SecretStorageUnavailableError, type SecretStore } from '../../src/main/security/secret-store';

// Nothing in these tests may touch Electron, disk, the network, or a real workspace.
vi.mock('electron', () => ({ dialog: { showOpenDialog: vi.fn() }, ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));
vi.mock('../../src/main/providers/deepseek', () => ({ DeepSeekProvider: vi.fn(), ProviderError: class extends Error {} }));
// SecretStore is injected; use its real error type for corruption tests.
vi.mock('../../src/main/workspace/workspace', () => ({ Workspace: { bind: vi.fn() } }));

import { ApplicationService } from '../../src/main/app/service';
import { SafeAppError } from '../../src/main/ipc/register';

function setup(existingSecret?: string) {
  const values = new Map<string, string>();
  let secret = existingSecret;
  const backend = {
    getSetting: vi.fn((key: string) => values.get(key)),
    getSettingsState: vi.fn<() => 'valid' | 'missing' | 'corrupt'>(() => 'valid'),
    requireConfiguredTarget: vi.fn(),
    setSettings: vi.fn((value: { baseURL: string; model: string }) => { values.set('baseURL', value.baseURL); values.set('model', value.model); }),
  };
  const secrets = {
    get: vi.fn(() => secret),
    set: vi.fn((value: string) => { secret = value; }),
    delete: vi.fn(() => { secret = undefined; }),
    mode: vi.fn(() => 'memory-only' as const),
  };
  const service = new ApplicationService(backend as unknown as ApplicationBackend, secrets as unknown as SecretStore, vi.fn());
  return { service, backend, secrets, values };
}

function expectNoWrites(ctx: ReturnType<typeof setup>) {
  expect(ctx.backend.setSettings).not.toHaveBeenCalled();
  expect(ctx.secrets.set).not.toHaveBeenCalled();
  expect(ctx.secrets.delete).not.toHaveBeenCalled();
  expect(ctx.values.size).toBe(0);
}

describe('ApplicationService settings', () => {
  it.each([['missing', undefined, 'fresh'], ['missing', 'secret', 'missing-with-key'], ['corrupt', 'secret', 'corrupt']] as const)('reports %s settings safely', async (state, secret, expected) => {
    const ctx = setup(secret); ctx.backend.getSettingsState.mockReturnValue(state);
    await expect(ctx.service.getSettings()).resolves.toMatchObject({ settingsStatus: expected });
    await expect(ctx.service.saveSettings({ baseURL: 'https://api.deepseek.com', model: 'deepseek-chat' })).rejects.toThrow('重新输入密钥或明确清除');
    expectNoWrites(ctx);
  });
  it('refuses connection before reading the key if target is untrusted', async () => {
    const ctx = setup('secret');
    ctx.backend.requireConfiguredTarget.mockImplementation(() => { throw new SafeAppError('模型配置缺失或损坏'); });
    await expect(ctx.service.testConnection()).rejects.toThrow('模型配置缺失或损坏');
    expect(ctx.secrets.get).not.toHaveBeenCalled();
  });
  it('requires explicit key action when changing target', async () => {
    const ctx = setup('old-key');
    await expect(ctx.service.saveSettings({ baseURL: 'https://new.example', model: 'new' })).rejects.toThrow('重新输入密钥或明确清除');
    expectNoWrites(ctx);
  });

  it('aborts before target write when key deletion fails', async () => {
    const ctx = setup('old-key');
    ctx.secrets.delete.mockImplementation(() => { throw new Error('injected'); });
    await expect(ctx.service.saveSettings({ baseURL: 'https://new.example', model: 'new', apiKey: 'new-key' })).rejects.toThrow('清除旧密钥失败或状态未知');
    expect(ctx.backend.setSettings).not.toHaveBeenCalled();
    expect(ctx.secrets.set).not.toHaveBeenCalled();
  });

  it('reports uncertain deletion even if deletion mutated state before throwing', async () => {
    const ctx = setup('old-key');
    const deleteSecret = ctx.secrets.delete.getMockImplementation()!;
    ctx.secrets.delete.mockImplementation(() => { deleteSecret(); throw new Error('old-key'); });
    const error = await ctx.service.saveSettings({ baseURL: 'https://new.example', model: 'new', apiKey: 'new-key' }).catch(e => e);
    expect(error.message).toContain('状态未知');
    expect(error.message).not.toContain('old-key');
    expect(error.message).not.toContain('new-key');
    expect(ctx.backend.setSettings).not.toHaveBeenCalled();
  });

  it('reports uncertain target commit and never installs the new key after a partial write', async () => {
    const ctx = setup('old-key');
    ctx.backend.setSettings.mockImplementation(value => { ctx.values.set('baseURL', value.baseURL); throw new Error('new-key'); });
    const error = await ctx.service.saveSettings({ baseURL: 'https://new.example', model: 'new', apiKey: 'new-key' }).catch(e => e);
    expect(error.message).toContain('状态未知');
    expect(error.message).not.toContain('new-key');
    expect(ctx.secrets.get()).toBeUndefined();
    expect(ctx.secrets.set).not.toHaveBeenCalled();
  });

  it('does not install a new key if target write fails', async () => {
    const ctx = setup('old-key');
    ctx.backend.setSettings.mockImplementation(() => { throw new Error('injected'); });
    await expect(ctx.service.saveSettings({ baseURL: 'https://new.example', model: 'new', apiKey: 'new-key' })).rejects.toThrow('旧密钥可能已清除');
    expect(ctx.secrets.get()).toBeUndefined();
    expect(ctx.secrets.set).not.toHaveBeenCalled();
  });

  it('does not roll target back on an uncertain key write failure', async () => {
    const ctx = setup('old-key');
    ctx.secrets.set.mockImplementation(() => { throw new Error('injected'); });
    await expect(ctx.service.saveSettings({ baseURL: 'https://new.example', model: 'new', apiKey: 'new-key' })).rejects.toThrow('密钥更新失败或状态未知');
    expect(ctx.values.get('baseURL')).toBe('https://new.example');
    expect(ctx.backend.setSettings).toHaveBeenCalledOnce();
  });

  it.each(['', 'replacement'])('allows explicit recovery from decryption failure: %s', async apiKey => {
    const ctx = setup();
    ctx.secrets.get.mockImplementationOnce(() => { throw new SecretDecryptionError(); });
    await expect(ctx.service.saveSettings({ baseURL: 'https://new.example', model: 'new', apiKey })).resolves.toMatchObject({ baseURL: 'https://new.example' });
  });

  it('reports committed state when final status read fails', async () => {
    const ctx = setup('old-key');
    ctx.secrets.get.mockImplementationOnce(() => 'old-key').mockImplementationOnce(() => { throw new Error('read failed'); });
    await expect(ctx.service.saveSettings({ baseURL: 'https://new.example', model: 'new', apiKey: 'new-key' })).rejects.toThrow('设置已提交');
    expect(ctx.values.get('baseURL')).toBe('https://new.example');
    expect(ctx.secrets.set).toHaveBeenCalledOnce();
  });

  it('clears once when changing target', async () => {
    const ctx = setup('old-key');
    await ctx.service.saveSettings({ baseURL: 'https://new.example', model: 'new', apiKey: '' });
    expect(ctx.secrets.delete).toHaveBeenCalledOnce();
  });

  it('reports a dormant secret and supports explicit replacement or deletion', async () => {
    const ctx = setup();
    ctx.secrets.get.mockImplementationOnce(() => { throw new SecretStorageUnavailableError(); });
    await expect(ctx.service.getSettings()).resolves.toMatchObject({ hasApiKey: true, apiKeyStatus: 'dormant', storageMode: 'memory-only' });
    for (const apiKey of ['', 'replacement']) {
      const recovery = setup();
      recovery.secrets.get.mockImplementationOnce(() => { throw new SecretStorageUnavailableError(); });
      await expect(recovery.service.saveSettings({ baseURL: 'https://api.deepseek.com', model: 'deepseek-chat', apiKey })).resolves.toBeDefined();
      if (apiKey) expect(recovery.secrets.set).toHaveBeenCalledWith(apiKey);
      else expect(recovery.secrets.delete).toHaveBeenCalledOnce();
    }
  });

  it('propagates dormant state if saving without explicit key action', async () => {
    const ctx = setup();
    ctx.secrets.get.mockImplementationOnce(() => { throw new SecretStorageUnavailableError(); });
    await expect(ctx.service.saveSettings({ baseURL: 'https://api.deepseek.com', model: 'deepseek-chat' })).rejects.toBeInstanceOf(SecretStorageUnavailableError);
    expectNoWrites(ctx);
  });

  it('reports a corrupt secret but never swallows file read errors', async () => {
    const ctx = setup();
    ctx.secrets.get.mockImplementationOnce(() => { throw new SecretDecryptionError(); });
    await expect(ctx.service.getSettings()).resolves.toMatchObject({ hasApiKey: true, apiKeyStatus: 'unreadable' });
    ctx.secrets.get.mockImplementationOnce(() => { throw new Error('read failed'); });
    await expect(ctx.service.saveSettings({ baseURL: 'https://new.example', model: 'new', apiKey: '' })).rejects.toThrow('read failed');
    expectNoWrites(ctx);
  });
  it.each([
    { label: 'existing', existing: 'abc', apiKey: 'replacement' },
    { label: 'new', existing: 'old-secret', apiKey: 'abc' },
  ])('rejects when URL normalization exposes the $label key without writing', async ({ existing, apiKey }) => {
    const ctx = setup(existing);
    const baseURL = 'HTTPS://%61%62%63.example';
    expect(baseURL.includes('abc')).toBe(false);
    expect(new URL(baseURL).toString()).toBe('https://abc.example/');
    await expect(ctx.service.saveSettings({ baseURL, model: 'model', apiKey }))
      .rejects.toThrow(new SafeAppError('模型地址和名称不能包含密钥。'));
    expectNoWrites(ctx);
  });

  it('saves valid settings with a normalized URL and returns no secret', async () => {
    const ctx = setup();
    await expect(ctx.service.saveSettings({ baseURL: 'HTTPS://API.EXAMPLE.COM/', model: 'chat-model', apiKey: 'private-key' }))
      .resolves.toEqual({ baseURL: 'https://api.example.com', model: 'chat-model', hasApiKey: true, apiKeyStatus: 'available', settingsStatus: 'valid', storageMode: 'memory-only' });
    expect(ctx.secrets.set).toHaveBeenCalledExactlyOnceWith('private-key');
    expect(ctx.secrets.delete).toHaveBeenCalledOnce();
    expect(ctx.backend.setSettings).toHaveBeenCalledExactlyOnceWith({ baseURL: 'https://api.example.com', model: 'chat-model' });
    expect(ctx.secrets.delete.mock.invocationCallOrder[0]).toBeLessThan(ctx.backend.setSettings.mock.invocationCallOrder[0]);
    expect(ctx.backend.setSettings.mock.invocationCallOrder[0]).toBeLessThan(ctx.secrets.set.mock.invocationCallOrder[0]);
  });

  it.each([
    ['embedded username', 'https://user@example.com'],
    ['embedded password', 'https://user:password@example.com'],
    ['HTTP', 'http://example.com'],
    ['query', 'https://example.com?token=value'],
    ['fragment', 'https://example.com#fragment'],
    ['malformed URL', 'not a url'],
  ])('rejects %s without writing', async (_label, baseURL) => {
    const ctx = setup('existing-key');
    await expect(ctx.service.saveSettings({ baseURL, model: 'model', apiKey: 'new-key' })).rejects.toBeInstanceOf(SafeAppError);
    expectNoWrites(ctx);
  });
});
