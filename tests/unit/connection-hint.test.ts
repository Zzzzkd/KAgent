import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
}));

import { connectionHint } from '../../src/main/app/connection-hint';
import { ApplicationService, type ApplicationBackend } from '../../src/main/app/service';
import type { SecretStore } from '../../src/main/security/secret-store';

function setupService(configured = true): ApplicationService {
  const backend = {
    getSetting: vi.fn((key: string) => (configured ? (key === 'baseURL' ? 'https://api.deepseek.com' : key === 'model' ? 'deepseek-flash' : undefined) : undefined)),
    getSettingsState: vi.fn<() => 'valid' | 'missing' | 'corrupt'>(() => 'valid'),
    requireConfiguredTarget: vi.fn(),
  };
  const secrets = { get: vi.fn(() => 'test-secret'), mode: vi.fn(() => 'memory-only' as const) };
  return new ApplicationService(backend as unknown as ApplicationBackend, secrets as unknown as SecretStore, vi.fn());
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('connection diagnostics', () => {
  it('points at the model ID when the service rejects the request', () => {
    expect(connectionHint({ code: 'network', status: 400 })).toContain('模型名称');
  });

  it.each([
    ['network', 402, '余额'],
    ['network', 404, '接口'],
    ['network', 429, '限流'],
    ['network', 503, '不可用'],
    ['network', undefined, '网络'],
    ['authentication', 401, '密钥'],
    ['timeout', undefined, '超时'],
    ['invalid_response', undefined, '流式'],
    ['cancelled', undefined, '取消'],
    ['output_limit', undefined, '安全限制'],
  ] as const)('explains %s / HTTP %s', (code, status, expected) => {
    expect(connectionHint({ code, status })).toContain(expected);
  });

  it('produces only fixed strings, never upstream content', () => {
    const hint = connectionHint({ code: 'network', status: 400 });
    expect(hint).not.toContain('sk-');
    expect(hint).not.toContain('test-secret');
    expect(connectionHint({ code: 'network', status: 400 })).toBe(hint);
  });

  it('surfaces HTTP 400 as a model-name hint through testConnection', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const fetch = vi.fn().mockResolvedValue({ ok: false, status: 400, body: { cancel } });
    vi.stubGlobal('fetch', fetch);
    await expect(setupService().testConnection()).rejects.toThrow(/模型名称/);
    expect(fetch).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalled();
  });

  it('falls back to the current official model ID when nothing is saved', async () => {
    await expect(setupService(false).getSettings()).resolves.toMatchObject({
      baseURL: 'https://api.deepseek.com', model: 'deepseek-flash',
    });
  });
});
