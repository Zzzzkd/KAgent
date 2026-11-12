export interface McpServiceView {
  serviceId: 'microsoft_learn';
  name: string;
  endpoint: 'https://learn.microsoft.com/api/mcp';
  toolName: 'microsoft_docs_search';
  authentication: 'none';
  connected: boolean;
  definitionDigest: string | null;
  serverVersion: string | null;
  protocolVersion: string | null;
}
export interface SessionMcpView { sessionId: string; enabled: boolean; service: McpServiceView }
export interface SetSessionMcpInput { sessionId: string; enabled: boolean }
export type ExternalCallStatus = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'succeeded' | 'failed' | 'unknown';
/** Query text exists only while this process owns the active request. */
export interface ExternalCallView {
  id: string; sessionId: string; runId: string;
  serviceId: 'microsoft_learn'; serviceName: string;
  endpoint: 'https://learn.microsoft.com/api/mcp'; toolName: 'microsoft_docs_search';
  definitionDigest: string; version: string; query: string | null;
  status: ExternalCallStatus; createdAt: string; guidance?: string;
}
export interface ExternalCallDecision { sessionId: string; id: string; version: string; decision: 'approved' | 'rejected' }
