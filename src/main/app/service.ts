import { dialog, type BrowserWindow } from 'electron';
import { DeepSeekProvider, ProviderError } from '../providers/deepseek';
import { SecretDecryptionError, SecretStorageUnavailableError, SecretStore } from '../security/secret-store';
import { Workspace } from '../workspace/workspace';
import { SafeAppError, type AppService } from '../ipc/register';
import type { AppEvent, AuditSummary, Message, SendMessageInput, Session, SessionMode, Settings, SettingsInput } from '../../shared/api';

/** Implemented by the persistence and agent adapters, never directly exposed to renderer. */
export interface ApplicationBackend {
  getSetting(key: string): string | undefined;
  getSettingsState(): 'valid' | 'missing' | 'corrupt';
  requireConfiguredTarget(): void;
  setSettings(value: { baseURL: string; model: string }): void;
  listSessions(): Promise<Session[]>;
  createSession(workspace: string): Promise<Session>;
  listMessages(sessionId: string): Promise<Message[]>;
  listAudit(sessionId: string): Promise<AuditSummary>;
  deleteSession(sessionId: string): Promise<void>;
  sendMessage(sessionId: string, content: string, requestId: string, emit: (event: AppEvent) => void): Promise<void>;
  stopTask(sessionId: string): Promise<void>;
  respondToApproval(approvalId: string, approved: boolean): Promise<void>;
}

export class ApplicationService implements AppService {
  private selectedWorkspace: string | undefined;
  constructor(private readonly backend: ApplicationBackend, private readonly secrets: SecretStore, private readonly emit: (event: AppEvent) => void) {}
  async selectWorkspace(window: BrowserWindow): Promise<string | null> {
    const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths[0]) return null;
    try { this.selectedWorkspace = (await Workspace.bind(result.filePaths[0])).root; }
    catch { throw new SafeAppError('无法访问所选工作区，或目录包含链接。'); }
    return this.selectedWorkspace;
  }
  async listSessions(): Promise<Session[]> { return this.backend.listSessions(); }
  async listMessages(sessionId: string): Promise<Message[]> { return this.backend.listMessages(sessionId); }
  async listAudit(sessionId: string): Promise<AuditSummary> { return this.backend.listAudit(sessionId); }
  async deleteSession(sessionId: string): Promise<void> { return this.backend.deleteSession(sessionId); }
  async createSession(mode: SessionMode): Promise<Session> {
    // A chat session is deliberately bound to no root; the backend stores an empty
    // workspacePath and must never register file tools for it.
    if (mode === 'chat') return this.backend.createSession('');
    if (!this.selectedWorkspace) throw new SafeAppError('请先选择工作区。');
    try { await Workspace.bind(this.selectedWorkspace); } catch { throw new SafeAppError('工作区不可用，请重新选择。'); }
    return this.backend.createSession(this.selectedWorkspace);
  }
  async getSettings(): Promise<Settings> {
    let secret: string | undefined;
    let status: NonNullable<Settings['apiKeyStatus']> = 'missing';
    try {
      secret = this.secrets.get();
      if (secret) status = 'available';
    } catch (error) {
      if (error instanceof SecretDecryptionError) status = 'unreadable';
      else if (error instanceof SecretStorageUnavailableError) status = 'dormant';
      else throw error;
    }
    const config = this.backend.getSettingsState();
    const settingsStatus = config === 'missing' ? (status === 'missing' ? 'fresh' : 'missing-with-key') : config;
    return { baseURL: this.backend.getSetting('baseURL') ?? 'https://api.deepseek.com', model: this.backend.getSetting('model') ?? 'deepseek-chat', hasApiKey: status !== 'missing', apiKeyStatus: status, settingsStatus, storageMode: this.secrets.mode() };
  }
  async saveSettings(input: SettingsInput): Promise<Settings> {
    let url: URL;
    try { url = new URL(input.baseURL); } catch { throw new SafeAppError('模型服务地址无效。'); }
    // HTTP would send credentials in plaintext. No embedded credentials, query or fragment.
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new SafeAppError('模型服务地址必须为不含凭据、查询或片段的 HTTPS 地址。');
    let existingSecret: string | undefined;
    try { existingSecret = this.secrets.get(); } catch (error) {
      if (!(error instanceof SecretDecryptionError || error instanceof SecretStorageUnavailableError) || input.apiKey === undefined) throw error;
    }
    const normalizedURL = url.toString().replace(/\/$/, '');
    if ([existingSecret, input.apiKey].some(secret => secret && (input.baseURL.includes(secret) || normalizedURL.includes(secret) || input.model.includes(secret)))) throw new SafeAppError('模型地址和名称不能包含密钥。');
    const changed = this.backend.getSettingsState() !== 'valid' || normalizedURL !== (this.backend.getSetting('baseURL') ?? 'https://api.deepseek.com') || input.model !== (this.backend.getSetting('model') ?? 'deepseek-chat');
    // Even when encryption is unavailable a dormant on-disk key may exist.
    if (changed && input.apiKey === undefined) throw new SafeAppError('更改模型地址或名称时，请重新输入密钥或明确清除密钥。');
    // Removing the old credential first makes interruptions fail closed. It cannot
    // guarantee power-loss atomicity across the secret and settings files.
    if (changed && input.apiKey !== undefined) {
      try { this.secrets.delete(); }
      catch { throw new SafeAppError('清除旧密钥失败或状态未知，设置未继续更新；请检查密钥状态并重新输入或清除。'); }
    }
    try { this.backend.setSettings({ baseURL: normalizedURL, model: input.model }); }
    catch { throw new SafeAppError(changed && input.apiKey !== undefined ? '模型设置保存失败或状态未知，旧密钥可能已清除；请检查设置并重新输入密钥。' : '模型设置保存失败或状态未知，请检查设置。'); }
    if (input.apiKey !== undefined) {
      try {
        if (input.apiKey === '') { if (!changed) this.secrets.delete(); }
        else this.secrets.set(input.apiKey);
      } catch { throw new SafeAppError('模型地址和名称已保存，但密钥更新失败或状态未知；请检查并重新输入密钥。'); }
    }
    try { return await this.getSettings(); }
    catch { throw new SafeAppError('设置已提交，但无法读取最终状态；请检查设置后再重试。'); }
  }
  async testConnection(): Promise<void> {
    this.backend.requireConfiguredTarget();
    const secret = this.secrets.get();
    if (!secret) throw new SafeAppError('请先设置模型密钥。');
    const model = this.backend.getSetting('model') ?? 'deepseek-chat';
    const baseURL = this.backend.getSetting('baseURL') ?? 'https://api.deepseek.com';
    const provider = new DeepSeekProvider({ apiKey: secret, model, baseURL, timeoutMs: 15_000 });
    try {
      for await (const _event of provider.stream({ messages: [{ role: 'user', content: 'Reply OK.' }] })) { /* verify complete stream */ }
    } catch (error) {
      if (error instanceof ProviderError) throw new SafeAppError(`连接测试失败：${error.message}`);
      throw new SafeAppError('连接测试失败。');
    }
  }
  async sendMessage(input: SendMessageInput): Promise<void> { return this.backend.sendMessage(input.sessionId, input.content, input.requestId, this.emit); }
  async stopTask(sessionId: string): Promise<void> { return this.backend.stopTask(sessionId); }
  async respondToApproval(input: { approvalId: string; approved: boolean }): Promise<void> { return this.backend.respondToApproval(input.approvalId, input.approved); }
}
