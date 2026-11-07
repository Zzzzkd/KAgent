/** Derived from workspace: an empty workspace has no root, no file tools and no approval path. */
export type SessionMode = 'workspace' | 'chat';
/** modelProfileId is a per-session snapshot; null/undefined follows the current default. */
export interface Session { id: string; title: string; workspace: string; mode: SessionMode; createdAt: string; updatedAt: string; modelProfileId?: string | null }
export interface Message { id: string; sessionId: string; role: 'user' | 'assistant' | 'tool' | 'system'; content: string; createdAt: string }
// unknown indicates an interrupted record whose actual outcome (including side effects) is unknown.
export interface AuditToolCall { id: string; sessionId: string; name: 'list_files' | 'read_file' | 'search_files' | 'propose_file_change' | 'unknown'; status: 'started' | 'succeeded' | 'failed' | 'cancelled' | 'unknown'; createdAt: string }
export interface AuditApproval { id: string; sessionId: string; toolCallId: string; operation: 'create' | 'modify'; status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'conflict' | 'failed' | 'unknown'; createdAt: string }
export interface AuditSummary { toolCalls: AuditToolCall[]; approvals: AuditApproval[] }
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
}
export interface SessionModelInput { sessionId: string; profileId: string }

export type AppEvent = { type: string; sessionId: string; requestId: string; [key: string]: unknown } | { type: 'audit_invalidated'; sessionId: string; requestId?: never };
export interface SendMessageInput { sessionId: string; content: string; requestId: string }
export interface KAgentApi {
  listSessions(): Promise<Session[]>;
  /** Creates an unbound session. Attach a workspace later with setSessionWorkspace. */
  createSession(): Promise<Session>;
  listMessages(sessionId: string): Promise<Message[]>;
  listAudit(sessionId: string): Promise<AuditSummary>;
  /** Subscribe to events first. Results can repeat and must be refreshed idempotently. */
  takeAuditInvalidations(): Promise<{ sessionIds: string[]; all: boolean }>;
  deleteSession(sessionId: string): Promise<void>;
  /** Main process opens the directory dialog; renderer never supplies a path. Null means cancelled. */
  setSessionWorkspace(sessionId: string): Promise<Session | null>;
  getSettings(): Promise<Settings>;
  saveSettings(input: SettingsInput): Promise<Settings>;
  testConnection(): Promise<void>;
  listModels(): Promise<ModelConfig>;
  saveModel(input: ModelProfileInput): Promise<ModelConfig>;
  deleteModel(profileId: string): Promise<ModelConfig>;
  setDefaultModel(profileId: string): Promise<ModelConfig>;
  testModel(profileId: string): Promise<void>;
  setSessionModel(input: SessionModelInput): Promise<Session>;
  sendMessage(input: SendMessageInput): Promise<void>;
  stopTask(sessionId: string): Promise<void>;
  respondToApproval(input: { approvalId: string; approved: boolean }): Promise<void>;
  onEvent(callback: (event: AppEvent) => void): () => void;
}
