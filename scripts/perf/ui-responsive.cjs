const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '../..');
const resultDirectory = path.resolve(process.env.KAGENT_RESPONSIVE_OUTPUT || path.join(root, 'output', 'responsive-' + new Date().toISOString().slice(0, 10)));
const out = path.join(resultDirectory, 'fixture');
fs.mkdirSync(out, { recursive: true });
const requireProject = createRequire(path.join(root, 'package.json'));
const requireVite = createRequire(requireProject.resolve('vite'));
const esbuild = requireVite('esbuild');
esbuild.buildSync({ entryPoints: [path.join(root, 'src/renderer/src/main.tsx')], bundle: true, minify: true, format: 'iife', platform: 'browser', outfile: path.join(out, 'app.js'), define: { 'process.env.NODE_ENV': '"production"' } });
fs.writeFileSync(path.join(out, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="app.css"></head><body><div id="root"></div><script src="app.js"></script></body></html>');
const { chromium } = require(process.env.KAGENT_PLAYWRIGHT_MODULE || 'playwright');
// Complete mock bridge: every surface the renderer may touch responds with
// bounded fixture data and never touches a real backend.
const fixture = () => {
  const sessions = [{ id: 'a', title: '一个名字相当长的演示任务以便检查换行与省略号行为', workspace: 'D:/demo', mode: 'workspace', createdAt: '', updatedAt: '', projectId: 'p1' }];
  window.kagent = {
    listSessions: async () => sessions, createSession: async () => sessions[0],
    listMessages: async () => [], listAudit: async () => ({ toolCalls: [], approvals: [] }),
    listRunHistory: async () => [], readVerificationLog: async () => ({ text: '', nextOffset: -1, totalBytes: 0 }),
    takeAuditInvalidations: async () => ({ sessionIds: [], all: false }),
    listProjects: async () => [{ id: 'p1', displayName: '演示仓库', canonicalRoot: 'D:/demo', lastOpenedAt: null }],
    searchSessions: async () => [], loadDraft: async () => null, saveDraft: async () => ({ revision: 1 }),
    getPreference: async () => undefined, setPreference: async () => {},
    listSessionChanges: async () => [], getWorkspaceChanges: async () => ({ available: false, reason: 'not-a-repository' }),
    getRecoverySummary: async () => ({ runs: [] }), readRunEvents: async () => ({ events: [], lastSeq: 0 }),
    updateSessionMeta: async () => sessions[0], getSessionBranch: async () => ({ name: 'main', detached: false }),
    listModels: async () => ({ profiles: [{ id: 'm', name: 'Mock', baseURL: 'https://mock.example/v1', model: 'mock-model', hasApiKey: true, keyStatus: 'available' }], defaultProfileId: 'm', storageMode: 'memory-only', configStatus: 'valid' }),
    sendMessage: async () => {}, stopTask: async () => {}, deleteSession: async () => {},
    setSessionWorkspace: async () => null, respondToApproval: async () => {}, respondToVerification: async () => {},
    onEvent: () => () => {},
  };
};
(async () => {
  const browser = await chromium.launch({ ...(process.env.KAGENT_BROWSER_EXECUTABLE ? { executablePath: process.env.KAGENT_BROWSER_EXECUTABLE } : {}), headless: true });
  const viewports = [
    { name: 'wide', width: 1440, height: 900 },
    { name: 'medium', width: 1100, height: 760 },
    { name: 'narrow', width: 800, height: 600 },
    { name: 'zoom-200', width: 640, height: 450 },
  ];
  const results = { environment: { browser: browser.version(), date: new Date().toISOString(), platform: process.platform }, cases: [] };
  let passed = true;
  try {
    for (const viewport of viewports) {
      const page = await browser.newPage({ viewport: { width: viewport.width, height: viewport.height } });
      await page.addInitScript(fixture);
      const errors = []; page.on('pageerror', e => errors.push(e.message));
      await page.goto(pathToFileURL(path.join(out, 'index.html')).href);
      await page.waitForSelector('.composer', { timeout: 15_000 });
      // No whole-page horizontal overflow at any supported size.
      const overflow = await page.evaluate(() => ({ scrollWidth: document.scrollingElement.scrollWidth, innerWidth: window.innerWidth }));
      const noHorizontalOverflow = overflow.scrollWidth <= overflow.innerWidth + 1;
      // Core actions exist and are reachable (Playwright scrolls them into view on click).
      const reach = await page.evaluate(() => {
        const rect = selector => { const el = document.querySelector(selector); if (!el) return null; const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, width: r.width }; };
        return { newSession: rect('.new-session'), composer: rect('textarea[aria-label="消息内容"]'), settings: rect('.settings-link'), search: rect('input[aria-label="搜索任务"]') };
      });
      const reachable = ['newSession', 'composer', 'settings', 'search'].every(key => reach[key] && reach[key].width > 0);
      // 200%-zoom proxy: the narrow case must keep everything above; sizes below
      // 800px wide are only reachable through OS zoom on the supported minimum.
      const caseResult = { viewport: viewport.name, size: `${viewport.width}x${viewport.height}`, noHorizontalOverflow, reachable, pageErrors: errors };
      caseResult.passed = noHorizontalOverflow && reachable && errors.length === 0;
      passed = passed && caseResult.passed;
      results.cases.push(caseResult);
      // Dark scheme flips the app background via the semantic token layer.
      const readAppBg = () => page.evaluate(() => {
        const value = getComputedStyle(document.documentElement).getPropertyValue('--bg-app').trim();
        return getComputedStyle(document.body).backgroundColor + '|' + value;
      });
      await page.emulateMedia({ colorScheme: 'dark' });
      const darkBg = await readAppBg();
      await page.emulateMedia({ colorScheme: 'light' });
      const lightBg = await readAppBg();
      const darkWorks = darkBg !== lightBg;
      results.cases.at(-1).darkSchemeFlips = darkWorks;
      passed = passed && darkWorks;
      await page.close();
    }
  } finally { await browser.close(); }
  fs.writeFileSync(path.join(resultDirectory, 'responsive-results.json'), JSON.stringify(results, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ passed, cases: results.cases.map(c => ({ viewport: c.viewport, passed: c.passed, dark: c.darkSchemeFlips })) }) + '\n');
  process.exitCode = passed ? 0 : 1;
})();
