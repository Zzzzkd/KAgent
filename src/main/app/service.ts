import { dialog, type BrowserWindow } from 'electron';
import { DeepSeekProvider, ProviderError } from '../providers/deepseek';
import { SecretDecryptionError, SecretStorageUnavailableError, SecretStore } from '../security/secret-store';
import { Workspace } from '../workspace/workspace';
import { readGitBranch } from '../workspace/git-branch';
import { SafeAppError, type AppService } from '../ipc/register';
import { connectionHint } from './connection-hint';
import type { ApprovalMode, AppEvent, ApplyBackOutcome, ApplyBackPreview, AuditSummary, BranchInfo, ManagedWorkspaceView, Message, ModelConfig, ModelProfileInput, RecoverySummary, RunHistoryItem, SendMessageInput, Session, SessionModelInput, SessionQueryInput, SessionSearchInput, Settings, SettingsInput, VerificationApprovalDecision, VerificationLogPage } from '../../shared/api';
import type { ModelRegistry, ResolvedModel } from './model-config';

/** Implemented by the persistence and agent adapters, never directly exposed to renderer. */
export interface ApplicationBackend {
  getSetting(key: string): string | undefined;
  getSettingsState(): 'valid' | 'missing' | 'corrupt';
  requireConfiguredTarget(): void;
  setSettings(value: { baseURL: string; model: string }): void;
  listSessions(): Promise<Session[]>;
  listSessionsPage(input: { cursor?: { updatedAt: string; id: string } | null; limit: number; scope?: 'active' | 'archived' | 'all' }): Promise<{ items: Session[]; nextCursor: { updatedAt: string; id: string } | null }>;
  searchSessions(input: { query: string; limit?: number; scope?: 'active' | 'archived' | 'all' }): Promise<Session[]>;
  saveDraft(input: { sessionId: string; text: string; expectedRevision: number | null }): Promise<{ revision: number }>;
  loadDraft(sessionId: string): Promise<{ text: string; revision: number } | null>;
  readRunEvents(input: { sessionId: string; runId: string; afterSeq?: number; limit?: number }): Promise<{ events: unknown[]; lastSeq: number }>;
  listSessionChanges(sessionId: string): Promise<unknown[]>;
  getRecoverySummary(sessionId: string): Promise<{ runs: Array<{ runId: string; status: string; endedAt: string | null; changes: Array<{ changeId: string; relativePath: string; check: string }>; voidedApprovals: number; unknownVerifications: number }> }>;
  readChangeDiff(sessionId: string, changeId: string): Promise<{ available: boolean; diff: string; kind: string }>;
  proposeRevert(sessionId: string, changeId: string, publish: (event: { type: string; [key: string]: unknown }) => void): Promise<{ status: string; guidance?: string; path?: string }>;
  getWorkspaceChanges(sessionId: string): Promise<{ available: boolean; reason?: string; entries?: unknown[]; patch?: string; diffUnsupported?: string | null }>;
  getManagedWorkspace(sessionId: string): Promise<ManagedWorkspaceView | null>;
  createManagedWorkspace(sessionId: string): Promise<ManagedWorkspaceView>;
  previewApplyBack(sessionId: string): Promise<ApplyBackPreview>;
  applyBack(sessionId: string, publish: (event: { type: string; [key: string]: unknown }) => void): Promise<ApplyBackOutcome>;
  archiveManagedWorkspace(sessionId: string): Promise<ManagedWorkspaceView>;
  cleanupManagedWorkspace(sessionId: string): Promise<{ status: 'cleaned' | 'refused'; guidance: string }>;
  listSessionChanges(sessionId: string): Promise<unknown[]>;
  getRecoverySummary(sessionId: string): Promise<{ runs: Array<{ runId: string; status: string; endedAt: string | null; changes: Array<{ changeId: string; relativePath: string; check: string }>; voidedApprovals: number; unknownVerifications: number }> }>;
  readChangeDiff(sessionId: string, changeId: string): Promise<{ available: boolean; diff: string; kind: string }>;
  proposeRevert(sessionId: string, changeId: string, publish: (event: { type: string; [key: string]: unknown }) => void): Promise<{ status: string; guidance?: string; path?: string }>;
  getWorkspaceChanges(sessionId: string): Promise<{ available: boolean; reason?: string; entries?: unknown[]; patch?: string; diffUnsupported?: string | null }>;
  getPreference(key: string): Promise<unknown>;
  updateSessionMeta(input: { sessionId: string; title?: string; pinned?: boolean; archived?: boolean }): Promise<Session>;
  listProjects(): Promise<Array<{ id: string; displayName: string; canonicalRoot: string; lastOpenedAt: string | null }>>;
  setPreference(key: string, value: unknown): Promise<void>;
  createSession(workspace: string, modelProfileId?: string | null): Promise<Session>;
  setSessionModelProfile(sessionId: string, profileId: string | null): Promise<Session>;
  setSessionApprovalMode(sessionId: string, mode: ApprovalMode): Promise<Session>;
  bindSessionWorkspace(sessionId: string, root: string): Promise<Session>;
  listMessages(sessionId: string): Promise<Message[]>;
  listAudit(sessionId: string): Promise<AuditSummary>;
  listRunHistory(sessionId: string): Promise<RunHistoryItem[]>;
  readVerificationLog(input: { sessionId: string; runId: string; verificationId: string; offset: number }): Promise<VerificationLogPage>;
  deleteSession(sessionId: string): Promise<void>;
  sendMessage(sessionId: string, content: string, requestId: string, emit: (event: AppEvent) => void, parentRunId?: string): Promise<void>;
  stopTask(sessionId: string): Promise<void>;
  respondToApproval(approvalId: string, approved: boolean, proposalVersion?: string): Promise<void>;
  respondToVerification(input: VerificationApprovalDecision): Promise<void>;
}

export class ApplicationService implements AppService {
  constructor(private readonly backend: ApplicationBackend, private readonly secrets: SecretStore, private readonly emit: (event: AppEvent) => void, private readonly registry?: ModelRegistry,
    private readonly selectWorkspace: (window: BrowserWindow) => Promise<string | null> = async window => {
      const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'] });
      return result.canceled ? null : result.filePaths[0] ?? null;
    }) {}
  private models(): ModelRegistry {
    if (!this.registry) throw new SafeAppError('模型配置服务不可用，请重启应用后重试。');
    return this.registry;
  }
  /** Main process only: the returned object contains a credential. */
  resolveModelForSession(sessionId: string): ResolvedModel { return this.models().resolveForSession(sessionId); }
  async listModels(): Promise<ModelConfig> { return this.models().list(); }
  async saveModel(input: ModelProfileInput): Promise<ModelConfig> { return this.models().save(input); }
  async deleteModel(profileId: string): Promise<ModelConfig> { return this.models().remove(profileId); }
  async setDefaultModel(profileId: string): Promise<ModelConfig> { return this.models().setDefault(profileId); }
  async setSessionModel(input: SessionModelInput): Promise<Session> {
    if (!this.models().hasProfile(input.profileId)) throw new SafeAppError('所选模型配置不存在，请刷新设置后重试。');
    return this.backend.setSessionModelProfile(input.sessionId, input.profileId);
  }
  async setSessionApprovalMode(input: { sessionId: string; mode: ApprovalMode }): Promise<Session> {
    return this.backend.setSessionApprovalMode(input.sessionId, input.mode);
  }
  async testModel(profileId: string): Promise<void> {
    const resolved = this.models().resolve(profileId);
    const provider = new DeepSeekProvider({ apiKey: resolved.apiKey, model: resolved.model, baseURL: resolved.baseURL, timeoutMs: 15_000 });
    try {
      for await (const _event of provider.stream({ messages: [{ role: 'user', content: 'Reply OK.' }] })) { /* verify complete stream */ }
    } catch (error) {
      if (error instanceof ProviderError) throw new SafeAppError(`连接测试失败：${connectionHint({ code: error.code, status: error.status })}`);
      throw new SafeAppError('连接测试失败。');
    }
  }
  /** The dialog and Workspace.bind both live here: renderer names a session, never a path. */
  async setSessionWorkspace(sessionId: string, window: BrowserWindow): Promise<Session | null> {
    const current = (await this.backend.listSessions()).find(item => item.id === sessionId);
    if (!current) throw new SafeAppError('会话不存在。');
    if (current.workspace) throw new SafeAppError('该会话已绑定工作区。');
    const audit = await this.backend.listAudit(sessionId);
    if (audit.toolCalls.length || audit.approvals.length) throw new SafeAppError('该会话已有工具或审批记录，请新建会话后再绑定工作区。');
    const selected = await this.selectWorkspace(window);
    if (!selected) return null;
    let root: string;
    try { root = (await Workspace.bind(selected)).root; }
    catch { throw new SafeAppError('无法访问所选工作区，或目录包含链接。'); }
    return this.backend.bindSessionWorkspace(sessionId, root);
  }
  /** Chip display info, never an error surface: absence (no session, chat-only, no checkout) resolves to null. */
  async getSessionBranch(sessionId: string): Promise<BranchInfo | null> {
    const session = (await this.backend.listSessions()).find(item => item.id === sessionId);
    if (!session || !session.workspace) return null;
    try { return await readGitBranch((await Workspace.bind(session.workspace)).root); }
    catch { return null; }
  }
  async listSessions(): Promise<Session[]> { return this.backend.listSessions(); }
  async listSessionsPage(input: { cursor?: { updatedAt: string; id: string } | null; limit: number; scope?: 'active' | 'archived' | 'all' }) {
    return this.backend.listSessionsPage(input);
  }
  async searchSessions(input: { query: string; limit?: number; scope?: 'active' | 'archived' | 'all' }) {
    return this.backend.searchSessions(input);
  }
  async saveDraft(input: { sessionId: string; text: string; expectedRevision: number | null }) { return this.backend.saveDraft(input); }
  async loadDraft(sessionId: string) { return this.backend.loadDraft(sessionId); }
  async readRunEvents(input: { sessionId: string; runId: string; afterSeq?: number; limit?: number }) { return this.backend.readRunEvents(input); }
  async listSessionChanges(sessionId: string) { return this.backend.listSessionChanges(sessionId); }
  async readChangeDiff(sessionId: string, changeId: string) { return this.backend.readChangeDiff(sessionId, changeId); }
  async proposeRevert(sessionId: string, changeId: string) { return this.backend.proposeRevert(sessionId, changeId, event => this.emit(event as AppEvent)); }
  async getWorkspaceChanges(sessionId: string) { return this.backend.getWorkspaceChanges(sessionId); }
  async getManagedWorkspace(sessionId: string) { return this.backend.getManagedWorkspace(sessionId); }
  async createManagedWorkspace(sessionId: string) { return this.backend.createManagedWorkspace(sessionId); }
  async previewApplyBack(sessionId: string) { return this.backend.previewApplyBack(sessionId); }
  async applyBack(sessionId: string) { return this.backend.applyBack(sessionId, event => this.emit(event as AppEvent)); }
  async archiveManagedWorkspace(sessionId: string) { return this.backend.archiveManagedWorkspace(sessionId); }
  async cleanupManagedWorkspace(sessionId: string) { return this.backend.cleanupManagedWorkspace(sessionId); }
  async getRecoverySummary(sessionId: string): Promise<RecoverySummary> { return this.backend.getRecoverySummary(sessionId) as Promise<RecoverySummary>; }
  async getPreference(key: string): Promise<unknown> { return this.backend.getPreference(key); }
  async updateSessionMeta(input: { sessionId: string; title?: string; pinned?: boolean; archived?: boolean }) { return this.backend.updateSessionMeta(input); }
  async listProjects() { return this.backend.listProjects(); }
  async setPreference(key: string, value: unknown): Promise<void> { return this.backend.setPreference(key, value); }
  async listMessages(sessionId: string): Promise<Message[]> { return this.backend.listMessages(sessionId); }
  async listAudit(sessionId: string): Promise<AuditSummary> { return this.backend.listAudit(sessionId); }
  async listRunHistory(sessionId: string): Promise<RunHistoryItem[]> { return this.backend.listRunHistory(sessionId); }
  async readVerificationLog(input: { sessionId: string; runId: string; verificationId: string; offset: number }): Promise<VerificationLogPage> {
    return this.backend.readVerificationLog(input);
  }
  async deleteSession(sessionId: string): Promise<void> { return this.backend.deleteSession(sessionId); }
  /** New sessions start unbound: no root, no file tools, no approval path.
   * A workspace may be attached once via setSessionWorkspace. */
  async createSession(): Promise<Session> {
    const modelProfileId = this.registry?.defaultId() ?? null;
    return this.backend.createSession('', modelProfileId);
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
    return { baseURL: this.backend.getSetting('baseURL') ?? 'https://api.deepseek.com', model: this.backend.getSetting('model') ?? 'deepseek-flash', hasApiKey: status !== 'missing', apiKeyStatus: status, settingsStatus, storageMode: this.secrets.mode() };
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
    const changed = this.backend.getSettingsState() !== 'valid' || normalizedURL !== (this.backend.getSetting('baseURL') ?? 'https://api.deepseek.com') || input.model !== (this.backend.getSetting('model') ?? 'deepseek-flash');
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
    const model = this.backend.getSetting('model') ?? 'deepseek-flash';
    const baseURL = this.backend.getSetting('baseURL') ?? 'https://api.deepseek.com';
    const provider = new DeepSeekProvider({ apiKey: secret, model, baseURL, timeoutMs: 15_000 });
    try {
      for await (const _event of provider.stream({ messages: [{ role: 'user', content: 'Reply OK.' }] })) { /* verify complete stream */ }
    } catch (error) {
      if (error instanceof ProviderError) throw new SafeAppError(`连接测试失败：${connectionHint({ code: error.code, status: error.status })}`);
      throw new SafeAppError('连接测试失败。');
    }
  }
  async sendMessage(input: SendMessageInput): Promise<void> { return this.backend.sendMessage(input.sessionId, input.content, input.requestId, this.emit, input.parentRunId); }
  async stopTask(sessionId: string): Promise<void> { return this.backend.stopTask(sessionId); }
  async respondToApproval(input: { approvalId: string; proposalVersion: string; decision: 'approved' | 'rejected' }): Promise<void> {
    return this.backend.respondToApproval(input.approvalId, input.decision === 'approved', input.proposalVersion);
  }
  async respondToVerification(input: VerificationApprovalDecision): Promise<void> {
    return this.backend.respondToVerification(input);
  }
}
