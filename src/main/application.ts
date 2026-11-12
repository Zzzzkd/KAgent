import { app, BrowserWindow, dialog, nativeTheme, safeStorage, session } from 'electron';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SqliteStore } from './storage/sqlite';
import { SecretStore } from './security/secret-store';
import { DesktopBackend } from './app/backend';
import { ApplicationService } from './app/service';
import { ModelConfigStore, ModelRegistry, ProfileSecrets } from './app/model-config';
import { publishEvent, registerIpc } from './ipc/register';
import { applyAppearanceTheme, installWindowChrome, overlayColors } from './app/window-shell';
import { windowChromeOptions } from './app/window-chrome';
import { createProductVerificationSetup } from './execution/product-verification';
import { PermissionService } from './permissions/permission-service';
import { LearnMcpClient } from './mcp/client';

export interface ApplicationOptions {
  selectWorkspace?: (window: BrowserWindow) => Promise<string | null>;
}

/** Called only after the entry point has selected its data paths. Importing this
 * module does not acquire locks, open storage, register IPC or create windows. */
export function startApplication(options: ApplicationOptions = {}): void {
const openShutdowns = new Set<() => Promise<void>>();
let quitting = false;
let quitReady = false;
let ready = false;
let windowClosing = false;

function createWindow(): void {
  let window: BrowserWindow | undefined;
  let store: SqliteStore | undefined;
  let backend: DesktopBackend | undefined;
  let unregister: (() => void) | undefined;
  let shutdownWindow: (() => Promise<void>) | undefined;
  try {
    window = new BrowserWindow({
      // minWidth/minHeight are load-bearing, not cosmetic: 800x600 is the smallest
      // size the renderer is verified at (sidebar 200 + composer 600, settings
      // dialog 90vh). The <=900px CSS breakpoint and `verify-p1-layout.cjs` both
      // assume this floor — lowering it needs a new layout pass, not just a number.
      width: 1100, height: 760, minWidth: 800, minHeight: 600, show: false,
      icon: app.isPackaged
        ? join(__dirname, '../renderer/kagent-icon.png')
        : join(app.getAppPath(), 'src/renderer/public/kagent-icon.png'),
      // No native title bar: the renderer draws the header, the platform keeps
      // the window controls in the top right corner.
      ...windowChromeOptions(overlayColors()),
      webPreferences: { preload: join(__dirname, '../preload/index.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
    });
    const currentWindow = window;
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    // The chrome is chrome: a failure here must never keep the window closed.
    try { installWindowChrome(window); } catch { /* the app starts with the default window */ }
    const dev = process.env.ELECTRON_RENDERER_URL;
    const url = dev ?? pathToFileURL(join(__dirname, '../renderer/index.html')).toString();
    const userData = app.getPath('userData');
    const permissions = new PermissionService({ userData,
      installPaths: [process.execPath, ...(app.isPackaged ? [app.getAppPath(), process.resourcesPath] : []),
        ...(!app.isPackaged && process.env.KAGENT_ENABLE_VERIFICATION === '1' ? [join(app.getAppPath(), 'output')] : []),
        ...(process.env.KAGENT_NODE_RUNTIME_PATH ? [process.env.KAGENT_NODE_RUNTIME_PATH] : [])] });
    const legacySettingsPath = join(userData, 'settings.json');
    const legacySecretPath = join(userData, 'secret.bin');
    const secrets = new SecretStore(safeStorage, legacySecretPath);
    store = new SqliteStore(join(userData, 'kagent.sqlite'));
    // Restore before the renderer loads or the hidden window is shown, so its
    // first paint and native caption controls use the saved appearance.
    applyAppearanceTheme(window, store.getPreference('ui.theme'));
    // The single-instance lock is held; stale audit entries cannot be resumed.
    store.recoverInterruptedAudit();
    // Multiple named model profiles. Legacy settings.json + secret.bin are imported
    // as the first profile on first launch; no key is ever decrypted or rewritten.
    const models = new ModelConfigStore(join(userData, 'model-profiles.json'), legacySettingsPath);
    const modelSecrets = new ProfileSecrets(safeStorage, userData, legacySecretPath);
    const registry = new ModelRegistry(
      models,
      modelSecrets,
      sessionId => store?.getSession(sessionId)?.modelProfileId ?? null,
      profileId => { try { backend?.clearModelProfile(profileId); } catch { /* A stale binding fails closed at resolve time. */ } },
    );
    let rendererReady = false;
    let deliveryWarningShown = false;
    const pendingAudit = new Set<string>();
    let allAuditInvalid = false;
    // Subscribe before taking the snapshot. Do not clear it: the IPC reply itself
    // can be lost to a second reload. Repeated invalidations are idempotent.
    const takeAuditInvalidations = () => {
      rendererReady = true;
      deliveryWarningShown = false;
      return { sessionIds: [...pendingAudit], all: allAuditInvalid };
    };
    const verificationSetup = createProductVerificationSetup({ enabled: process.env.KAGENT_ENABLE_VERIFICATION === '1',
      store, userData, appPath: app.getAppPath(), resourcesPath: process.resourcesPath,
      isPackaged: app.isPackaged, runtimePath: process.env.KAGENT_NODE_RUNTIME_PATH, permissions });
    backend = new DesktopBackend(store, secrets, legacySettingsPath, ({ sessionId, writeFailed, auditFailed }) => {
      if (!allAuditInvalid) {
        pendingAudit.add(sessionId);
        if (pendingAudit.size > 1024) { pendingAudit.clear(); allAuditInvalid = true; }
      }
      let deliveryFailed = false;
      try { if (rendererReady) publishEvent(currentWindow, { type: 'audit_invalidated', sessionId }); }
      catch {
        rendererReady = false;
        if (!deliveryWarningShown) { deliveryWarningShown = true; deliveryFailed = true; }
      }
      // Static text only: never include an exception, path, proposal or credential.
      const detail = writeFailed && auditFailed ? '写入结果可能异常，文件可能已修改；审计记录也未能完整保存。请检查实际文件状态，不要仅依赖审计记录。'
        : writeFailed ? '写入结果可能异常，文件可能已修改。请检查实际文件状态。'
        : auditFailed ? '任务审计记录未能完整保存；请检查实际文件状态，不要仅依赖审计记录。' : '';
      const deliveryDetail = deliveryFailed ? '界面审计状态可能未更新，请刷新界面以重新加载审计记录；必要时核对实际文件状态。' : '';
      if (detail || deliveryDetail) dialog.showErrorBox('任务状态提醒', [detail, deliveryDetail].filter(Boolean).join('\n'));
    }, sessionId => registry.resolveForSession(sessionId), verificationSetup, permissions,
    () => new LearnMcpClient({ fetch: (input, init) => session.fromPartition('kagent-readonly-docs').fetch(
      input instanceof URL ? input.href : input, { ...init, bypassCustomProtocolHandlers: true }) }));
    // The first main-frame navigation is the initial load; subsequent document
    // navigations and renderer crashes invalidate any pending renderer approvals.
    let initialNavigation = true;
    currentWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (!isMainFrame || isInPlace) return;
      rendererReady = false;
      if (initialNavigation) { initialNavigation = false; return; }
      backend?.cancelAll();
    });
    currentWindow.webContents.on('render-process-gone', () => { initialNavigation = false; rendererReady = false; backend?.cancelAll(); });
    const service = new ApplicationService(backend, secrets, event => publishEvent(currentWindow, event), registry, options.selectWorkspace);
    unregister = registerIpc(window, url, service, takeAuditInvalidations);
    let shutdown: Promise<void> | undefined;
    const shutdownOwnedWindow = () => {
      if (shutdown) return shutdown;
      windowClosing = true;
      const unregisterWindow = unregister; unregister = undefined;
      try { unregisterWindow?.(); } catch { /* Still drain tasks and close the store. */ }
      const currentBackend = backend!;
      shutdown = currentBackend.close().then(() => {
        if (currentBackend.hasShutdownAuditFailure && currentBackend.hasShutdownWriteFailure) {
          dialog.showErrorBox('关闭期间操作异常', '关闭期间写入失败，文件可能已留下部分修改；审计记录也未能完整保存。请检查实际文件状态，不要仅依赖审计记录。');
        } else if (currentBackend.hasShutdownWriteFailure) {
          dialog.showErrorBox('关闭期间写入失败', '关闭期间写入失败，文件可能已留下部分修改。请检查实际文件状态。');
        } else if (currentBackend.hasShutdownAuditFailure) {
          dialog.showErrorBox('审计记录保存失败', '关闭期间的操作可能已实际修改文件，但审计记录未能完整保存。请检查实际文件状态，不要仅依赖审计记录。');
        }
        backend = undefined; store = undefined;
        openShutdowns.delete(shutdownOwnedWindow);
        if (!currentWindow.isDestroyed()) currentWindow.destroy();
        windowClosing = false;
      }, error => {
        // Keep the window and closed-to-new-work backend available for another attempt.
        shutdown = undefined;
        throw error;
      });
      return shutdown;
    };
    shutdownWindow = shutdownOwnedWindow;
    openShutdowns.add(shutdownOwnedWindow);
    const reportCloseFailure = () => {
      if (!currentWindow.isDestroyed()) dialog.showErrorBox('关闭失败', '无法安全关闭应用数据。请重试关闭；如问题持续，请联系支持人员。');
    };
    window.on('close', event => { event.preventDefault(); void shutdownOwnedWindow().catch(reportCloseFailure); });
    // If there is no window left to retry from, provide an explicit recovery path.
    let recovering = false;
    const recoverDestroyedWindow = async () => {
      if (recovering) return;
      recovering = true;
      try {
        let failed = false;
        while (true) {
          try {
            await shutdownOwnedWindow();
            if (failed && openShutdowns.size === 0 && !quitReady && !quitting) app.quit();
            return;
          }
          catch {
            failed = true;
            const result = await dialog.showMessageBox({
              type: 'error', title: '关闭失败',
              message: '无法安全关闭应用数据。',
              detail: '请重试；如果持续失败，请联系支持人员。强制退出可能导致数据或审计记录丢失。',
              buttons: ['重试', '强制退出'], defaultId: 0, cancelId: 0, noLink: true,
            });
            if (result.response === 1) { app.exit(1); return; }
          }
        }
      } finally { recovering = false; }
    };
    window.on('closed', () => { void recoverDestroyedWindow(); });
    void backend.initializeExtensions().then(() => {
      if (!currentWindow.isDestroyed()) return currentWindow.loadURL(url);
    }).catch(() => {
      if (currentWindow.isDestroyed()) return;
      // Never expose a renderer URL or raw filesystem/network error.
      dialog.showErrorBox('启动失败', '无法加载应用界面。请重试；如果问题持续，请联系支持人员。');
      currentWindow.close();
    });
    window.show();
  } catch {
    // Once the shutdown handler is installed, it owns all resources for this attempt.
    if (shutdownWindow) {
      quitting = true;
      dialog.showErrorBox('启动失败', '无法初始化应用。请检查数据文件是否可访问，然后重试；如问题持续，请联系支持人员。');
      void shutdownWindow().then(() => { quitReady = true; app.quit(); }).catch(() => {
        quitting = false;
        if (window && !window.isDestroyed()) window.show();
        dialog.showErrorBox('关闭失败', '无法安全关闭应用数据。请重试关闭；如问题持续，请联系支持人员。');
      });
      return;
    }
    // Only release resources created by this attempt, never another window's backend.
    const unregisterWindow = unregister; unregister = undefined;
    const failedBackend = backend; backend = undefined;
    const failedStore = store; store = undefined;
    try { unregisterWindow?.(); } catch { /* Keep cleanup failures from hiding the startup error. */ }
    quitting = true;
    dialog.showErrorBox('启动失败', '无法初始化应用。请检查数据文件是否可访问，然后重试；如问题持续，请联系支持人员。');
    // Hold the startup barrier until this attempt's resources are safely closed.
    // Do not depend on window-all-closed (there may never have been a window).
    const cleanup = () => failedBackend ? failedBackend.close() : Promise.resolve().then(() => failedStore?.close());
    openShutdowns.add(cleanup);
    if (window && !window.isDestroyed()) window.destroy();
    void (async () => {
      while (true) {
        try {
          await cleanup();
          openShutdowns.delete(cleanup);
          quitReady = true;
          app.quit();
          return;
        } catch {
          const result = await dialog.showMessageBox({
            type: 'error', title: '关闭失败', message: '无法安全关闭应用数据。',
            detail: '请重试；如果持续失败，请联系支持人员。强制退出可能导致数据或审计记录丢失。',
            buttons: ['重试', '强制退出'], defaultId: 0, cancelId: 0, noLink: true,
          });
          if (result.response === 1) { app.exit(1); return; }
        }
      }
    })();
  }
}
const ownsInstanceLock = app.requestSingleInstanceLock();
if (!ownsInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!ready) return;
    if (quitting || windowClosing) {
      dialog.showErrorBox('正在关闭', '应用正在安全关闭数据，请关闭完成后重新启动；若关闭失败，请在原窗口重试。');
      return;
    }
    const window = BrowserWindow.getAllWindows().find(candidate => !candidate.isDestroyed());
    if (window) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    } else if (openShutdowns.size === 0) {
      createWindow();
    } else {
      dialog.showErrorBox('正在关闭', '应用正在安全关闭数据，请稍后重试。');
    }
  });
app.whenReady().then(() => {
  ready = true;
  createWindow();
  app.on('activate', () => { if (!quitting && openShutdowns.size === 0 && BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('before-quit', event => {
  if (quitReady || openShutdowns.size === 0) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  void Promise.all([...openShutdowns].map(shutdown => shutdown())).then(() => {
    quitReady = true;
    app.quit();
  }).catch(() => {
    quitting = false;
    // An already destroyed window runs its own retry/exit recovery dialog.
    if (BrowserWindow.getAllWindows().length > 0) {
      dialog.showErrorBox('关闭失败', '无法安全关闭应用数据。请重试关闭；如问题持续，请联系支持人员。');
    }
  });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}

}
