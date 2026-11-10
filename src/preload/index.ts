import { contextBridge, ipcRenderer } from 'electron';
import type { AppEvent, KAgentApi } from '../shared/api';

const api: KAgentApi = {
  listSessions: () => ipcRenderer.invoke('kagent:listSessions'),
  createSession: projectId => ipcRenderer.invoke('kagent:createSession', projectId === undefined ? undefined : { projectId }),
  listMessages: sessionId => ipcRenderer.invoke('kagent:listMessages', sessionId),
  listAudit: sessionId => ipcRenderer.invoke('kagent:listAudit', sessionId),
  listRunHistory: sessionId => ipcRenderer.invoke('kagent:listRunHistory', sessionId),
  readVerificationLog: input => ipcRenderer.invoke('kagent:readVerificationLog', input),
  takeAuditInvalidations: () => ipcRenderer.invoke('kagent:takeAuditInvalidations'),
  deleteSession: sessionId => ipcRenderer.invoke('kagent:deleteSession', sessionId),
  setSessionWorkspace: sessionId => ipcRenderer.invoke('kagent:setSessionWorkspace', sessionId),
  openSessionProject: sessionId => ipcRenderer.invoke('kagent:openSessionProject', sessionId),
  listProjectFiles: input => ipcRenderer.invoke('kagent:listProjectFiles', input),
  readProjectFile: input => ipcRenderer.invoke('kagent:readProjectFile', input),
  revealProjectFile: input => ipcRenderer.invoke('kagent:revealProjectFile', input),
  getSessionBranch: sessionId => ipcRenderer.invoke('kagent:getSessionBranch', sessionId),
  getSettings: () => ipcRenderer.invoke('kagent:getSettings'),
  saveSettings: input => ipcRenderer.invoke('kagent:saveSettings', input),
  testConnection: () => ipcRenderer.invoke('kagent:testConnection'),
  listModels: () => ipcRenderer.invoke('kagent:listModels'),
  discoverModels: input => ipcRenderer.invoke('kagent:discoverModels', input),
  saveModel: input => ipcRenderer.invoke('kagent:saveModel', input),
  deleteModel: profileId => ipcRenderer.invoke('kagent:deleteModel', profileId),
  setDefaultModel: profileId => ipcRenderer.invoke('kagent:setDefaultModel', profileId),
  testModel: profileId => ipcRenderer.invoke('kagent:testModel', profileId),
  setSessionModel: input => ipcRenderer.invoke('kagent:setSessionModel', input),
  setSessionEffort: input => ipcRenderer.invoke('kagent:setSessionEffort', input),
  setSessionApprovalMode: input => ipcRenderer.invoke('kagent:setSessionApprovalMode', input),
  listSessionsPage: input => ipcRenderer.invoke('kagent:listSessionsPage', input),
  searchSessions: input => ipcRenderer.invoke('kagent:searchSessions', input),
  saveDraft: input => ipcRenderer.invoke('kagent:saveDraft', input),
  loadDraft: sessionId => ipcRenderer.invoke('kagent:loadDraft', sessionId),
  readRunEvents: input => ipcRenderer.invoke('kagent:readRunEvents', input),
  updateSessionMeta: input => ipcRenderer.invoke('kagent:updateSessionMeta', input),
  listProjects: () => ipcRenderer.invoke('kagent:listProjects'),
  listSessionChanges: sessionId => ipcRenderer.invoke('kagent:listSessionChanges', sessionId),
  readChangeDiff: (sessionId, changeId) => ipcRenderer.invoke('kagent:readChangeDiff', { sessionId, changeId }),
  proposeRevert: (sessionId, changeId) => ipcRenderer.invoke('kagent:proposeRevert', { sessionId, changeId }),
  getWorkspaceChanges: sessionId => ipcRenderer.invoke('kagent:getWorkspaceChanges', sessionId),
  getManagedWorkspace: sessionId => ipcRenderer.invoke('kagent:getManagedWorkspace', sessionId),
  createManagedWorkspace: sessionId => ipcRenderer.invoke('kagent:createManagedWorkspace', sessionId),
  previewApplyBack: sessionId => ipcRenderer.invoke('kagent:previewApplyBack', sessionId),
  applyBack: sessionId => ipcRenderer.invoke('kagent:applyBack', sessionId),
  archiveManagedWorkspace: sessionId => ipcRenderer.invoke('kagent:archiveManagedWorkspace', sessionId),
  cleanupManagedWorkspace: sessionId => ipcRenderer.invoke('kagent:cleanupManagedWorkspace', sessionId),
  getRecoverySummary: sessionId => ipcRenderer.invoke('kagent:getRecoverySummary', sessionId),
  getPreference: key => ipcRenderer.invoke('kagent:getPreference', key),
  setPreference: (key, value) => ipcRenderer.invoke('kagent:setPreference', { key, value }),
  sendMessage: input => ipcRenderer.invoke('kagent:sendMessage', input),
  stopTask: sessionId => ipcRenderer.invoke('kagent:stopTask', sessionId),
  respondToApproval: input => ipcRenderer.invoke('kagent:respondToApproval', input),
  respondToVerification: input => ipcRenderer.invoke('kagent:respondToVerification', input),
  runWindowCommand: command => ipcRenderer.invoke('kagent:runWindowCommand', command),
  getAppVersion: () => ipcRenderer.invoke('kagent:getAppVersion'),
  onEvent: callback => {
    if (typeof callback !== 'function') throw new TypeError('callback must be a function');
    const listener = (_event: Electron.IpcRendererEvent, value: AppEvent): void => callback(value);
    ipcRenderer.on('kagent:event', listener);
    return () => ipcRenderer.removeListener('kagent:event', listener);
  }
};
contextBridge.exposeInMainWorld('kagent', Object.freeze(api));
