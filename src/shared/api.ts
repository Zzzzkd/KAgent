/** A chat session has no workspace root, no file tools and no approval path. */
export type SessionMode = 'workspace' | 'chat';
export interface Session { id: string; title: string; workspace: string; mode: SessionMode; createdAt: string; updatedAt: string }
export interface Message { id: string; sessionId: string; role: 'user' | 'assistant' | 'tool' | 'system'; content: string; createdAt: string }
// unknown indicates an interrupted record whose actual outcome (including side effects) is unknown.
export interface AuditToolCall { id: string; sessionId: string; name: 'list_files' | 'read_file' | 'search_files' | 'propose_file_change' | 'unknown'; status: 'started' | 'succeeded' | 'failed' | 'cancelled' | 'unknown'; createdAt: string }
export interface AuditApproval { id: string; sessionId: string; toolCallId: string; operation: 'create' | 'modify'; status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'conflict' | 'failed' | 'unknown'; createdAt: string }
export interface AuditSummary { toolCalls: AuditToolCall[]; approvals: AuditApproval[] }
/** hasApiKey means a key exists, not necessarily that it can currently be used. */
export interface Settings { baseURL: string; model: string; hasApiKey: boolean; apiKeyStatus?: 'available' | 'missing' | 'unreadable' | 'dormant'; settingsStatus?: 'valid' | 'fresh' | 'missing-with-key' | 'corrupt'; storageMode: 'encrypted' | 'memory-only' }
export interface SettingsInput { baseURL: string; model: string; apiKey?: string }
export type AppEvent = { type: string; sessionId: string; requestId: string; [key: string]: unknown } | { type: 'audit_invalidated'; sessionId: string; requestId?: never };
export interface SendMessageInput { sessionId: string; content: string; requestId: string }
export interface KAgentApi {
  listSessions(): Promise<Session[]>;
  createSession(mode: SessionMode): Promise<Session>;
  listMessages(sessionId: string): Promise<Message[]>;
  listAudit(sessionId: string): Promise<AuditSummary>;
  /** Subscribe to events first. Results can repeat and must be refreshed idempotently. */
  takeAuditInvalidations(): Promise<{ sessionIds: string[]; all: boolean }>;
  deleteSession(sessionId: string): Promise<void>;
  selectWorkspace(): Promise<string | null>;
  getSettings(): Promise<Settings>;
  saveSettings(input: SettingsInput): Promise<Settings>;
  testConnection(): Promise<void>;
  sendMessage(input: SendMessageInput): Promise<void>;
  stopTask(sessionId: string): Promise<void>;
  respondToApproval(input: { approvalId: string; approved: boolean }): Promise<void>;
  onEvent(callback: (event: AppEvent) => void): () => void;
}
