import type { FileOutputView, FileOutputActionInput, FileOutputRecordInput } from './file-output';
export type { FileOutputView, FileOutputActionInput, FileOutputRecordInput } from './file-output';
import type { DirectoryScopeView, GrantDirectoryInput, NarrowDirectoryInput } from './directory-scopes';
export type { DirectoryScopeView, GrantDirectoryInput, NarrowDirectoryInput } from './directory-scopes';
import type { SkillSummary, SkillContent, SessionSkillSelection, SetSessionSkillInput } from './skills';
export type { SkillSummary, SkillContent, SessionSkillSelection, SetSessionSkillInput } from './skills';
import type { McpServiceView, SessionMcpView, SetSessionMcpInput, ExternalCallView, ExternalCallDecision } from './mcp';
export type { McpServiceView, SessionMcpView, SetSessionMcpInput, ExternalCallView, ExternalCallDecision } from './mcp';
/** An empty workspace has no project file access; exact user-selected output is separate. */
export type SessionMode = 'workspace' | 'chat';
/** Session-scoped approval policy. Only the trusted renderer may change it. */
export type ApprovalMode = 'ask' | 'smart' | 'full';
/**
 * Reasoning effort for models that expose a thinking budget. "auto" means the
 * parameter is omitted entirely, so unsupported endpoints keep working.
 */
export type ReasoningEffort = 'auto' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
/** Chat Completions services disagree on the shape: a flat field or a nested object. */
export type ReasoningEffortFormat = 'flat' | 'nested';
export const REASONING_EFFORTS: readonly ReasoningEffort[] = ['auto', 'minimal', 'low', 'medium', 'high', 'xhigh'];
export const REASONING_EFFORT_LABELS: Record<ReasoningEffort, string> = {
  auto: '自动', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '极高',
};
/** modelProfileId is a per-session snapshot; null/undefined follows the current default. */
export interface Session {
  id: string; title: string; workspace: string; mode: SessionMode; createdAt: string; updatedAt: string;
  modelProfileId?: string | null;
  /** Defaults to "ask" for new sessions and for databases upgraded from v13. */
  approvalMode: ApprovalMode;
  /** null/absent follows the model profile's default; "auto" explicitly sends nothing. */
  reasoningEffort?: ReasoningEffort | null;
  /** Project grouping and list state; null/absent means ungrouped or unset. */
  projectId?: string | null; pinnedAt?: string | null; archivedAt?: string | null;
}
export interface UpdateSessionMetaInput { sessionId: string; title?: string; pinned?: boolean; archived?: boolean }
export interface SetSessionApprovalModeInput { sessionId: string; mode: ApprovalMode }
export interface SetSessionEffortInput { sessionId: string; effort: ReasoningEffort | null }
export interface ImageAttachment { name: string; dataUrl: string }
export interface FileAttachment { name: string; content: string }
export interface Message { id: string; sessionId: string; role: 'user' | 'assistant' | 'tool' | 'system'; content: string; reasoning?: string; images?: ImageAttachment[]; files?: FileAttachment[]; createdAt: string; elapsedMs?: number }
// unknown indicates an interrupted record whose actual outcome (including side effects) is unknown.
export interface AuditToolCall { id: string; sessionId: string; name: import('./tool-id').ToolId; status: 'started' | 'succeeded' | 'failed' | 'cancelled' | 'unknown'; createdAt: string }
export interface AuditApproval { id: string; sessionId: string; toolCallId: string; operation: 'create' | 'modify'; status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'conflict' | 'failed' | 'unknown'; decidedBy: 'user' | 'policy'; createdAt: string }
export interface AuditSummary { toolCalls: AuditToolCall[]; approvals: AuditApproval[] }
export interface VerificationView {
  id: string; status: string; exitCode: number | null; durationMs: number | null;
  fingerprint: string; commandSummary: string | null; runtimeVersion: string | null;
  logAvailable: boolean; truncated: boolean; createdAt: string;
}
export interface RunHistoryItem {
  id: string; requestId: string; status: string; startedAt: string; endedAt: string | null;
  errorCode: string | null; taskStatus: string | null; changedFileCount: number | null;
  verificationAttempts: number | null; verifications: VerificationView[];
}
export interface VerificationLogPage { text: string; nextOffset: number; totalBytes: number }
export interface VerificationApprovalView {
  approvalId: string; proposalVersion: string; projectId: string; profileId: string;
  commandSummary: string; runtimeVersion: string; timeoutMs: number;
  network: 'disabled'; outputPolicy: 'private-log-10mib-7d';
}
export interface VerificationApprovalDecision {
  approvalId: string; proposalVersion: string; decision: 'approved' | 'rejected'; scope?: 'once' | 'run';
}
/** hasApiKey means a key exists, not necessarily that it can currently be used. */
export interface Settings { baseURL: string; model: string; hasApiKey: boolean; apiKeyStatus?: 'available' | 'missing' | 'unreadable' | 'dormant'; settingsStatus?: 'valid' | 'fresh' | 'missing-with-key' | 'corrupt'; storageMode: 'encrypted' | 'memory-only' }
export interface SettingsInput { baseURL: string; model: string; apiKey?: string }

/** A named model endpoint. Credentials never leave the main process. */
export type KeyStatus = 'available' | 'missing' | 'unreadable' | 'dormant';
export interface ModelProfile {
  id: string;
  name: string;
  baseURL: string;
  model: string;
  hasApiKey: boolean;
  keyStatus: KeyStatus;
  /** Per-profile default; a session may override it. "auto" omits the parameter. */
  reasoningEffort: ReasoningEffort;
  /** How the effort is spelled in the request body. */
  effortFormat: ReasoningEffortFormat;
}
export interface ModelConfig {
  profiles: ModelProfile[];
  defaultProfileId: string | null;
  storageMode: 'encrypted' | 'memory-only';
  configStatus: 'valid' | 'fresh' | 'corrupt';
}
/** apiKey: undefined keeps the stored key, '' deletes it. A changed baseURL requires an explicit key action. */
export interface ModelProfileInput {
  id?: string;
  name: string;
  baseURL: string;
  model: string;
  apiKey?: string;
  reasoningEffort?: ReasoningEffort;
  effortFormat?: ReasoningEffortFormat;
}
export interface SessionModelInput { sessionId: string; profileId: string }
/** Display-only git state of the session's workspace; name is a branch name, or a short sha when detached. */
export interface BranchInfo { name: string; detached: boolean }

import type { RunEvent } from './agent-protocol';

/** Exact line counts; absence means retained evidence cannot establish them. */
export interface ChangeLineStats { added: number; removed: number }
export interface SessionChangeSummary {
  changeId: string; runId: string; relativePath: string; operation: 'create' | 'modify';
  decision: string | null; status: string; beforeHash: string | null; afterHash: string;
  evidenceAvailable: boolean; createdAt: string;
  /** Absent on old clients/rows; absence never establishes a target identity. */
  targetId?: string | null;
  scopeId?: string | null;
  displayTarget?: string;
  resourceKind?: 'workspace' | 'directory';
  resourceLabel?: string;
  targetState?: 'resolved' | 'legacy_unresolved';
  revertedAt?: string | null;
  lineStats?: ChangeLineStats | null;
  /** Net counts for this target in the run/session, on the last effective record only. */
  runFileStats?: ChangeLineStats | null;
  sessionFileStats?: ChangeLineStats | null;
}
export interface ChangeDiffPage { available: boolean; diff: string; kind: 'exact' | 'full' | 'expired' }
export type RevertOutcome =
  | { status: 'applied'; path: string }
  | { status: 'rejected' }
  | { status: 'conflict'; guidance: string }
  | { status: 'unknown'; guidance: string }
  | { status: 'create-unsupported'; guidance: string }
  | { status: 'evidence-expired'; guidance: string };
export interface WorkspaceStatusEntry { area: string; path: string; origPath?: string }
export interface WorkspaceChanges { available: boolean; reason?: string; entries?: WorkspaceStatusEntry[];
  patch?: string; diffUnsupported?: string | null }

/** Durable run-event page: seq-validated at the store boundary. */
export interface RunEventsPage { events: RunEvent[]; lastSeq: number }
export interface RunEventsInput { sessionId: string; runId: string; afterSeq?: number; limit?: number }

/** Stable keyset cursor — never an offset, so new sessions cannot skip pages. */
export interface SessionCursor { updatedAt: string; id: string }
export type SessionScope = 'active' | 'archived' | 'all';
export interface SessionPage { items: Session[]; nextCursor: SessionCursor | null }
export interface SessionQueryInput { cursor?: SessionCursor | null; limit?: number; scope?: SessionScope }
export interface SessionSearchInput { query: string; limit?: number; scope?: SessionScope }
export interface DraftView { text: string; revision: number }
export interface SaveDraftInput { sessionId: string; text: string; /** null only when no draft exists yet. */ expectedRevision: number | null }

export type AppEvent = { type: string; sessionId: string; requestId: string; [key: string]: unknown }
  | { type: 'audit_invalidated'; sessionId: string; requestId?: never }
  | { type: 'directory_scopes_changed'; sessionId: string; requestId?: never }
  | { type: 'external_call'; sessionId: string; runId: null; requestId?: never; call: ExternalCallView }
  | { type: 'file_output'; sessionId: string; runId: null; requestId?: never; output: FileOutputView };
export interface SendMessageInput { sessionId: string; content: string; images?: ImageAttachment[]; files?: FileAttachment[]; requestId: string;
  /** Set when the user explicitly continues an interrupted run; the new run links to it. */
  parentRunId?: string }
export interface RecoveryChangeCheck { changeId: string; relativePath: string; check: 'matches-before' | 'matches-after' | 'other' | 'unreadable' }
export interface RecoveryRunSummary { runId: string; status: string; endedAt: string | null;
  changes: RecoveryChangeCheck[]; voidedApprovals: number; unknownVerifications: number }
export interface RecoverySummary { runs: RecoveryRunSummary[] }

/** A managed worktree created by the application for one task. */
export interface ManagedWorkspaceView {
  sessionId: string;
  state: 'active' | 'archived';
  branch: string;
  /** The managed worktree directory. */
  root: string;
  /** The checkout the worktree was created from and applies back to. */
  sourceRoot: string;
  baseCommit: string;
  createdAt: string;
  changedFiles: number;
}

/** What applying the task back to the main directory would change. */
export interface ApplyBackPreview {
  available: boolean;
  reason?: 'no-managed-workspace' | 'git-failed';
  files: Array<{
    relativePath: string;
    operation: 'modify' | 'create' | 'delete';
    conflict: 'source-changed' | 'source-missing' | 'binary' | null;
    blocked: 'delete-unsupported' | null;
    diff: string;
  }>;
  conflicts: string[];
}

export interface ApplyBackOutcome {
  status: 'applied' | 'rejected' | 'conflict' | 'nothing-to-apply' | 'unknown';
  applied: string[];
  skipped: string[];
  guidance: string;
}

/** The window commands the interface can ask the main process to run. */
export type WindowCommand = 'toggle_fullscreen' | 'toggle_devtools' | 'zoom_in' | 'zoom_out' | 'zoom_reset' | 'about';
export interface ProjectFilesInput { sessionId: string; directory: string }
export interface ProjectFileEntry { path: string; type: 'file' | 'directory' }
export interface ProjectDirectory { entries: ProjectFileEntry[]; truncated: boolean }
export interface ProjectFileInput { sessionId: string; path: string }
export type ProjectFilePreview = { available: true; content: string } | { available: false; reason: 'binary' | 'too-large' };
/** A main-process directory selection; workspace is display-only. */
export interface DraftWorkspaceSelection { selectionId: string; workspace: string }
export interface KAgentApi {
  listSkills(): Promise<SkillSummary[]>;
  importSkill(): Promise<SkillSummary | null>;
  readSkill(skillId: string): Promise<SkillContent>;
  getSessionSkills(sessionId: string): Promise<SessionSkillSelection>;
  setSessionSkill(input: SetSessionSkillInput): Promise<SessionSkillSelection>;
  getMcpService(): Promise<McpServiceView>;
  testMcpService(): Promise<McpServiceView>;
  getSessionMcp(sessionId: string): Promise<SessionMcpView>;
  setSessionMcp(input: SetSessionMcpInput): Promise<SessionMcpView>;
  listExternalCalls(sessionId: string): Promise<ExternalCallView[]>;
  respondExternalCall(input: ExternalCallDecision): Promise<void>;
  listDirectoryScopes(sessionId: string): Promise<DirectoryScopeView[]>;
  grantDirectory(input: GrantDirectoryInput): Promise<DirectoryScopeView | null>;
  narrowDirectory(input: NarrowDirectoryInput): Promise<DirectoryScopeView>;
  listFileOutputs(sessionId: string): Promise<FileOutputView[]>;
  actFileOutput(input: FileOutputActionInput): Promise<FileOutputView>;
  revealFileOutput(input: FileOutputRecordInput): Promise<void>;
  requestOutputRestore(input: FileOutputRecordInput): Promise<FileOutputView>;
  listSessions(): Promise<Session[]>;
  /** Creates a session only when submitted, using either a project or a native directory selection. */
  createSession(projectId?: string | null, workspaceSelectionId?: string): Promise<Session>;
  /** Selects a draft workspace without creating a persisted session. Null means cancelled. */
  selectDraftWorkspace(): Promise<DraftWorkspaceSelection | null>;
  listMessages(sessionId: string): Promise<Message[]>;
  listAudit(sessionId: string): Promise<AuditSummary>;
  listRunHistory(sessionId: string): Promise<RunHistoryItem[]>;
  readVerificationLog(input: { sessionId: string; runId: string; verificationId: string; offset: number }): Promise<VerificationLogPage>;
  /** Subscribe to events first. Results can repeat and must be refreshed idempotently. */
  takeAuditInvalidations(): Promise<{ sessionIds: string[]; all: boolean }>;
  deleteSession(sessionId: string): Promise<void>;
  /** Main process opens the directory dialog; renderer never supplies a path. Null means cancelled. */
  setSessionWorkspace(sessionId: string): Promise<Session | null>;
  /** Opens the persisted project directory in the OS file manager; accepts no path. */
  openSessionProject(sessionId: string): Promise<void>;
  /** Lists immediate children inside the persisted project; accepts only a relative directory. */
  listProjectFiles(input: ProjectFilesInput): Promise<ProjectDirectory>;
  /** Bounded, read-only UTF-8 text preview from the persisted project. */
  readProjectFile(input: ProjectFileInput): Promise<ProjectFilePreview>;
  /** Reveals a validated project file in the OS file manager without launching it. */
  revealProjectFile(input: ProjectFileInput): Promise<void>;
  /** Read-only display info. Null means no session, chat-only, or the workspace is not a git checkout. */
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
  /** Null clears the override so the session follows its model profile again. */
  setSessionEffort(input: SetSessionEffortInput): Promise<Session>;
  /** Changes only later tool calls; pending approvals are never auto-accepted. */
  setSessionApprovalMode(input: SetSessionApprovalModeInput): Promise<Session>;
  listSessionsPage(input: SessionQueryInput): Promise<SessionPage>;
  searchSessions(input: SessionSearchInput): Promise<Session[]>;
  /** Conflicting expectedRevision is rejected, never merged; the caller reloads. */
  saveDraft(input: SaveDraftInput): Promise<{ revision: number }>;
  loadDraft(sessionId: string): Promise<DraftView | null>;
  readRunEvents(input: RunEventsInput): Promise<RunEventsPage>;
  listSessionChanges(sessionId: string): Promise<SessionChangeSummary[]>;
  readChangeDiff(sessionId: string, changeId: string): Promise<ChangeDiffPage>;
  /** Revert goes through the standard patch approval card; conflicts stop it. */
  proposeRevert(sessionId: string, changeId: string): Promise<RevertOutcome>;
  /** Managed worktree: created by the application only, for a clean checkout. */
  getManagedWorkspace(sessionId: string): Promise<ManagedWorkspaceView | null>;
  createManagedWorkspace(sessionId: string): Promise<ManagedWorkspaceView>;
  previewApplyBack(sessionId: string): Promise<ApplyBackPreview>;
  /** Applying back runs the standard patch approval for every file. */
  applyBack(sessionId: string): Promise<ApplyBackOutcome>;
  /** Archiving changes list state only; nothing is deleted. */
  archiveManagedWorkspace(sessionId: string): Promise<ManagedWorkspaceView>;
  cleanupManagedWorkspace(sessionId: string): Promise<{ status: 'cleaned' | 'refused'; guidance: string }>;
  getWorkspaceChanges(sessionId: string): Promise<WorkspaceChanges>;
  getRecoverySummary(sessionId: string): Promise<RecoverySummary>;
  updateSessionMeta(input: UpdateSessionMetaInput): Promise<Session>;
  listProjects(): Promise<Array<{ id: string; displayName: string; canonicalRoot: string; lastOpenedAt: string | null }>>;
  /** Renames the persisted project label without changing its directory. */
  updateProjectName(input: { projectId: string; displayName: string }): Promise<void>;
  getPreference(key: string): Promise<unknown>;
  setPreference(key: string, value: unknown): Promise<void>;
  sendMessage(input: SendMessageInput): Promise<void>;
  stopTask(sessionId: string): Promise<void>;
  respondToApproval(input: { approvalId: string; proposalVersion: string; decision: 'approved' | 'rejected' }): Promise<void>;
  respondToVerification(input: VerificationApprovalDecision): Promise<void>;
  /** Runs a command against the window itself: zoom, full screen, developer tools. */
  runWindowCommand(command: WindowCommand): Promise<void>;
  /** The running application version, shown in the about box. */
  getAppVersion(): Promise<string>;
  onEvent(callback: (event: AppEvent) => void): () => void;
}
