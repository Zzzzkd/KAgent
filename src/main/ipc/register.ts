import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import type { AppEvent, AuditSummary, Message, SendMessageInput, Session, SessionMode, Settings, SettingsInput } from '../../shared/api';

/** Internal service boundary; IPC cannot supply workspace roots or executable operations. */
export interface AppService {
  listSessions(): Promise<Session[]>;
  createSession(mode: SessionMode): Promise<Session>;
  listMessages(sessionId: string): Promise<Message[]>;
  listAudit(sessionId: string): Promise<AuditSummary>;
  deleteSession(sessionId: string): Promise<void>;
  selectWorkspace(window: BrowserWindow): Promise<string | null>;
  getSettings(): Promise<Settings>;
  saveSettings(input: SettingsInput): Promise<Settings>;
  testConnection(): Promise<void>;
  sendMessage(input: SendMessageInput): Promise<void>;
  stopTask(sessionId: string): Promise<void>;
  respondToApproval(input: { approvalId: string; approved: boolean }): Promise<void>;
}

const id = z.string().uuid();
const sessionMode = z.enum(['workspace', 'chat']);
const settings = z.object({ baseURL: z.string().min(1).max(2048), model: z.string().trim().min(1).max(200), apiKey: z.string().max(4096).optional() }).strict();
const message = z.object({ sessionId: id, content: z.string().trim().min(1).max(100_000), requestId: id }).strict();
const approval = z.object({ approvalId: id, approved: z.boolean() }).strict();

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
    'kagent:listSessions': () => service.listSessions(),
    'kagent:createSession': arg => service.createSession(sessionMode.parse(arg)),
    'kagent:listMessages': arg => service.listMessages(id.parse(arg)),
    'kagent:listAudit': arg => service.listAudit(id.parse(arg)),
    'kagent:takeAuditInvalidations': arg => { z.undefined().parse(arg); return takeAuditInvalidations(); },
    'kagent:deleteSession': arg => service.deleteSession(id.parse(arg)),
    'kagent:selectWorkspace': () => service.selectWorkspace(window),
    'kagent:getSettings': () => service.getSettings(),
    'kagent:saveSettings': arg => service.saveSettings(settings.parse(arg)),
    'kagent:testConnection': () => service.testConnection(),
    'kagent:sendMessage': arg => service.sendMessage(message.parse(arg)),
    'kagent:stopTask': arg => service.stopTask(id.parse(arg)),
    'kagent:respondToApproval': arg => service.respondToApproval(approval.parse(arg)),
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
export function publishEvent(window: BrowserWindow, event: AppEvent): void {
  if (!window.isDestroyed()) window.webContents.send('kagent:event', event);
}
