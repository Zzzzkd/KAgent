import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { runWindowCommand } from '../app/window-shell';
import type { AppEvent, ApplyBackOutcome, ApplyBackPreview, AuditSummary, BranchInfo, ManagedWorkspaceView, Message, ModelConfig, ModelProfileInput, RecoverySummary, RunHistoryItem, SaveDraftInput, SendMessageInput, Session, SessionModelInput, SetSessionApprovalModeInput, SetSessionEffortInput, SessionQueryInput, SessionSearchInput, Settings, SettingsInput, UpdateSessionMetaInput, VerificationApprovalDecision, VerificationLogPage } from '../../shared/api';
import { REASONING_EFFORTS, type ReasoningEffort } from '../../shared/api';
import { publishEvent } from '../app/events';

/** Internal service boundary; IPC cannot supply workspace roots or executable operations. */
export interface AppService {
  listProjectFiles(input: import('../../shared/api').ProjectFilesInput): Promise<import('../../shared/api').ProjectDirectory>;
  readProjectFile(input: import('../../shared/api').ProjectFileInput): Promise<import('../../shared/api').ProjectFilePreview>;
  revealProjectFile(input: import('../../shared/api').ProjectFileInput): Promise<void>;
  listSessions(): Promise<Session[]>;
  listSessionsPage(input: SessionQueryInput): Promise<{ items: Session[]; nextCursor: { updatedAt: string; id: string } | null }>;
  searchSessions(input: SessionSearchInput): Promise<Session[]>;
  saveDraft(input: SaveDraftInput): Promise<{ revision: number }>;
  loadDraft(sessionId: string): Promise<{ text: string; revision: number } | null>;
  readRunEvents(input: { sessionId: string; runId: string; afterSeq?: number; limit?: number }): Promise<{ events: unknown[]; lastSeq: number }>;
  listSessionChanges(sessionId: string): Promise<unknown[]>;
  getRecoverySummary(sessionId: string): Promise<RecoverySummary>;
  readChangeDiff(sessionId: string, changeId: string): Promise<{ available: boolean; diff: string; kind: string }>;
  proposeRevert(sessionId: string, changeId: string): Promise<{ status: string; guidance?: string; path?: string }>;
  getManagedWorkspace(sessionId: string): Promise<ManagedWorkspaceView | null>;
  createManagedWorkspace(sessionId: string): Promise<ManagedWorkspaceView>;
  previewApplyBack(sessionId: string): Promise<ApplyBackPreview>;
  applyBack(sessionId: string): Promise<ApplyBackOutcome>;
  archiveManagedWorkspace(sessionId: string): Promise<ManagedWorkspaceView>;
  cleanupManagedWorkspace(sessionId: string): Promise<{ status: 'cleaned' | 'refused'; guidance: string }>;
  getWorkspaceChanges(sessionId: string): Promise<{ available: boolean; reason?: string; entries?: unknown[]; patch?: string; diffUnsupported?: string | null }>;
  getPreference(key: string): Promise<unknown>;
  updateSessionMeta(input: UpdateSessionMetaInput): Promise<Session>;
  listProjects(): Promise<Array<{ id: string; displayName: string; canonicalRoot: string; lastOpenedAt: string | null }>>;
  setPreference(key: string, value: unknown): Promise<void>;
  createSession(projectId?: string | null): Promise<Session>;
  listMessages(sessionId: string): Promise<Message[]>;
  listAudit(sessionId: string): Promise<AuditSummary>;
  listRunHistory(sessionId: string): Promise<RunHistoryItem[]>;
  readVerificationLog(input: { sessionId: string; runId: string; verificationId: string; offset: number }): Promise<VerificationLogPage>;
  deleteSession(sessionId: string): Promise<void>;
  setSessionWorkspace(sessionId: string, window: BrowserWindow): Promise<Session | null>;
  openSessionProject(sessionId: string): Promise<void>;
  getSessionBranch(sessionId: string): Promise<BranchInfo | null>;
  getSettings(): Promise<Settings>;
  saveSettings(input: SettingsInput): Promise<Settings>;
  testConnection(): Promise<void>;
  listModels(): Promise<ModelConfig>;
  discoverModels(input: { baseURL: string; apiKey: string }): Promise<string[]>;
  saveModel(input: ModelProfileInput): Promise<ModelConfig>;
  deleteModel(profileId: string): Promise<ModelConfig>;
  setDefaultModel(profileId: string): Promise<ModelConfig>;
  testModel(profileId: string): Promise<void>;
  setSessionModel(input: SessionModelInput): Promise<Session>;
  setSessionEffort(input: SetSessionEffortInput): Promise<Session>;
  setSessionApprovalMode(input: SetSessionApprovalModeInput): Promise<Session>;
  sendMessage(input: SendMessageInput): Promise<void>;
  stopTask(sessionId: string): Promise<void>;
  respondToApproval(input: { approvalId: string; proposalVersion: string; decision: 'approved' | 'rejected' }): Promise<void>;
  respondToVerification(input: VerificationApprovalDecision): Promise<void>;
}

const id = z.string().uuid();
const projectFiles = z.object({ sessionId: id, directory: z.string().max(4096) }).strict();
const projectFile = z.object({ sessionId: id, path: z.string().min(1).max(4096) }).strict();
const settings = z.object({ baseURL: z.string().min(1).max(2048), model: z.string().trim().min(1).max(200), apiKey: z.string().max(4096).optional() }).strict();
const reasoningEffort = z.enum(REASONING_EFFORTS as [ReasoningEffort, ...ReasoningEffort[]]);
const modelProfile = z.object({
  id: id.optional(),
  name: z.string().trim().min(1).max(80),
  baseURL: z.string().min(1).max(2048),
  model: z.string().trim().min(1).max(200),
  apiKey: z.string().max(4096).optional(),
  reasoningEffort: reasoningEffort.optional(),
  effortFormat: z.enum(['flat', 'nested']).optional(),
}).strict();
const sessionModel = z.object({ sessionId: id, profileId: id }).strict();
const sessionEffort = z.object({ sessionId: id, effort: reasoningEffort.nullable() }).strict();
const approvalMode = z.enum(['ask', 'smart', 'full']);
const sessionApprovalMode = z.object({ sessionId: id, mode: approvalMode }).strict();
const message = z.object({ sessionId: id, content: z.string().trim().max(100_000), images: z.array(z.object({ name: z.string().min(1).max(255), dataUrl: z.string().max(14_000_100) }).strict()).max(4).optional(), files: z.array(z.object({ name: z.string().min(1).max(255), content: z.string().min(1).max(24 * 1024) }).strict()).max(4).optional(), requestId: id, parentRunId: id.optional() }).strict().refine(value => (!!value.content || !!value.images?.length || !!value.files?.length) && (value.images?.length ?? 0) + (value.files?.length ?? 0) <= 4);
const approval = z.object({ approvalId: id, proposalVersion: z.string().regex(/^[a-f0-9]{64}$/), decision: z.enum(['approved', 'rejected']) }).strict();
const verificationLog = z.object({ sessionId: id, runId: id, verificationId: id, offset: z.number().int().min(0).max(10 * 1024 * 1024) }).strict();
const sessionCursor = z.object({ updatedAt: z.string().min(1).max(64), id }).strict();
const sessionQuery = z.object({ cursor: sessionCursor.nullable().optional(), limit: z.number().int().min(1).max(100).optional(), scope: z.enum(['active', 'archived', 'all']).optional() }).strict();
const sessionSearch = z.object({ query: z.string().trim().min(1).max(200), limit: z.number().int().min(1).max(50).optional(), scope: z.enum(['active', 'archived', 'all']).optional() }).strict();
const saveDraftInput = z.object({ sessionId: id, text: z.string().max(64 * 1024), expectedRevision: z.number().int().min(1).nullable() }).strict();
const preferenceKey = z.string().regex(/^[a-z0-9._-]{1,64}$/);
const createSession = z.object({ projectId: id.nullable().optional() }).strict();
const updateSessionMeta = z.object({ sessionId: id, title: z.string().trim().min(1).max(200).optional(),
  pinned: z.boolean().optional(), archived: z.boolean().optional() }).strict().refine(value =>
    value.title !== undefined || value.pinned !== undefined || value.archived !== undefined);
const changeId = z.string().regex(/^[a-f0-9]{64}$/);
const runEventsQuery = z.object({ sessionId: id, runId: id, afterSeq: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(100).optional() }).strict();
const preferenceSet = z.object({ key: preferenceKey, value: z.unknown() }).strict();
// The renderer may only ask for the window commands the interface offers.
const windowCommand = z.enum(['toggle_fullscreen', 'toggle_devtools', 'zoom_in', 'zoom_out', 'zoom_reset', 'about']);
const verificationDecision = z.object({ approvalId: id, proposalVersion: z.string().regex(/^[a-f0-9]{64}$/),
  decision: z.enum(['approved', 'rejected']), scope: z.enum(['once', 'run']).optional() }).strict().refine(value =>
    value.decision === 'approved' ? value.scope !== undefined : value.scope === undefined);

/** Authenticate the current top-level document, not merely its webContents ID. */
export function registerIpc(window: BrowserWindow, trustedUrl: string, service: AppService, takeAuditInvalidations: () => { sessionIds: string[]; all: boolean } = () => ({ sessionIds: [], all: false })): () => void {
  const trusted = new URL(trustedUrl);
  function authenticate(event: IpcMainInvokeEvent): void {
    if (window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Unauthorized request');
    let url: URL;
    try { url = new URL(event.senderFrame.url); } catch { throw new Error('Unauthorized request'); }
    if (url.protocol !== trusted.protocol || url.host !== trusted.host || url.pathname !== trusted.pathname || url.search !== trusted.search) throw new Error('Unauthorized request');
  }
  const handlers: Record<string, (arg: unknown) => unknown> = {
    'kagent:listProjectFiles': arg => service.listProjectFiles(projectFiles.parse(arg)),
    'kagent:readProjectFile': arg => service.readProjectFile(projectFile.parse(arg)),
    'kagent:revealProjectFile': arg => service.revealProjectFile(projectFile.parse(arg)),
    'kagent:listSessions': () => service.listSessions(),
    'kagent:createSession': arg => {
      if (arg === undefined) return service.createSession();
      return service.createSession(createSession.parse(arg).projectId);
    },
    'kagent:listMessages': arg => service.listMessages(id.parse(arg)),
    'kagent:listAudit': arg => service.listAudit(id.parse(arg)),
    'kagent:listRunHistory': arg => service.listRunHistory(id.parse(arg)),
    'kagent:readVerificationLog': arg => service.readVerificationLog(verificationLog.parse(arg)),
    'kagent:takeAuditInvalidations': arg => { z.undefined().parse(arg); return takeAuditInvalidations(); },
    'kagent:deleteSession': arg => service.deleteSession(id.parse(arg)),
    'kagent:setSessionWorkspace': arg => service.setSessionWorkspace(id.parse(arg), window),
    'kagent:openSessionProject': arg => service.openSessionProject(id.parse(arg)),
    'kagent:getSessionBranch': arg => service.getSessionBranch(id.parse(arg)),
    'kagent:getSettings': () => service.getSettings(),
    'kagent:saveSettings': arg => service.saveSettings(settings.parse(arg)),
    'kagent:testConnection': () => service.testConnection(),
    'kagent:listModels': arg => { z.undefined().parse(arg); return service.listModels(); },
    'kagent:discoverModels': arg => service.discoverModels(z.object({ baseURL: z.string().min(1).max(2048), apiKey: z.string().min(1).max(4096) }).strict().parse(arg)),
    'kagent:saveModel': arg => service.saveModel(modelProfile.parse(arg)),
    'kagent:deleteModel': arg => service.deleteModel(id.parse(arg)),
    'kagent:setDefaultModel': arg => service.setDefaultModel(id.parse(arg)),
    'kagent:testModel': arg => service.testModel(id.parse(arg)),
    'kagent:setSessionModel': arg => service.setSessionModel(sessionModel.parse(arg)),
    'kagent:setSessionEffort': arg => service.setSessionEffort(sessionEffort.parse(arg)),
    'kagent:setSessionApprovalMode': arg => service.setSessionApprovalMode(sessionApprovalMode.parse(arg)),
    'kagent:listSessionsPage': arg => service.listSessionsPage(sessionQuery.parse(arg)),
    'kagent:searchSessions': arg => service.searchSessions(sessionSearch.parse(arg)),
    'kagent:saveDraft': arg => service.saveDraft(saveDraftInput.parse(arg)),
    'kagent:loadDraft': arg => service.loadDraft(id.parse(arg)),
    'kagent:getPreference': arg => service.getPreference(preferenceKey.parse(arg)),
    'kagent:readRunEvents': arg => service.readRunEvents(runEventsQuery.parse(arg)),
    'kagent:updateSessionMeta': arg => service.updateSessionMeta(updateSessionMeta.parse(arg)),
    'kagent:listProjects': arg => { z.undefined().parse(arg); return service.listProjects(); },
    'kagent:listSessionChanges': arg => service.listSessionChanges(id.parse(arg)),
    'kagent:readChangeDiff': arg => service.readChangeDiff(id.parse(arg), changeId.parse(arg)),
    'kagent:proposeRevert': arg => service.proposeRevert(id.parse(arg), changeId.parse(arg)),
    'kagent:getManagedWorkspace': arg => service.getManagedWorkspace(id.parse(arg)),
    'kagent:createManagedWorkspace': arg => service.createManagedWorkspace(id.parse(arg)),
    'kagent:previewApplyBack': arg => service.previewApplyBack(id.parse(arg)),
    'kagent:applyBack': arg => service.applyBack(id.parse(arg)),
    'kagent:archiveManagedWorkspace': arg => service.archiveManagedWorkspace(id.parse(arg)),
    'kagent:cleanupManagedWorkspace': arg => service.cleanupManagedWorkspace(id.parse(arg)),
    'kagent:getWorkspaceChanges': arg => service.getWorkspaceChanges(id.parse(arg)),
    'kagent:getRecoverySummary': arg => service.getRecoverySummary(id.parse(arg)),
    'kagent:setPreference': arg => { const input = preferenceSet.parse(arg); return service.setPreference(input.key, input.value); },
    'kagent:sendMessage': arg => service.sendMessage(message.parse(arg)),
    'kagent:stopTask': arg => service.stopTask(id.parse(arg)),
    'kagent:respondToApproval': arg => service.respondToApproval(approval.parse(arg)),
    'kagent:respondToVerification': arg => service.respondToVerification(verificationDecision.parse(arg)),
    'kagent:runWindowCommand': arg => { runWindowCommand(window, windowCommand.parse(arg)); },
    'kagent:getAppVersion': () => app.getVersion(),
  };
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, async (event, arg) => {
      authenticate(event);
      try { return await handler(arg); }
      catch (error) {
        // Do not relay raw SDK, database, filesystem or validation errors to renderer.
        if (error instanceof SafeAppError) throw new Error(error.message);
        throw new Error('操作失败，请检查设置或重试。');
      }
    });
  }
  return () => { for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel); };
}

export class SafeAppError extends Error {}
export { publishEvent } from '../app/events';
