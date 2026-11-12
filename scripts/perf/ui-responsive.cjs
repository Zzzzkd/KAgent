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
esbuild.buildSync({ entryPoints: [path.join(root, 'src/renderer/src/main.tsx')], bundle: true, minify: true, format: 'iife', platform: 'browser', outfile: path.join(out, 'app.js'), loader: { '.png': 'file', '.svg': 'file', '.ico': 'file', '.woff': 'file', '.woff2': 'file' }, define: { 'process.env.NODE_ENV': '"production"' } });
fs.writeFileSync(path.join(out, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="app.css"></head><body><div id="root"></div><script src="app.js"></script></body></html>');
const { chromium } = require(process.env.KAGENT_PLAYWRIGHT_MODULE || 'playwright');
// Complete mock bridge: every surface the renderer may touch responds with
// bounded fixture data and never touches a real backend.
const fixture = () => {
  const sessions = [{ id: 'a', title: '一个名字相当长的演示任务以便检查换行与省略号行为', workspace: 'D:/demo', mode: 'workspace', createdAt: '', updatedAt: '', projectId: 'p1' }];
  window.kagent = {
    listSessions: async () => sessions, createSession: async () => sessions[0],
    listMessages: async () => [
      { id: 'u1', sessionId: 'a', role: 'user', content: '你好', createdAt: '' },
      { id: 'a1', sessionId: 'a', role: 'assistant', content: '文件已生成：`src/main.ts`。也可以查看 [项目说明](README.md)。', createdAt: '', elapsedMs: 2000 },
    ], listAudit: async () => ({ toolCalls: [], approvals: [] }),
    listRunHistory: async () => [], readVerificationLog: async () => ({ text: '', nextOffset: -1, totalBytes: 0 }),
    takeAuditInvalidations: async () => ({ sessionIds: [], all: false }),
    listProjects: async () => [{ id: 'p1', displayName: '演示仓库', canonicalRoot: 'D:/demo', lastOpenedAt: null }],
    searchSessions: async () => [], loadDraft: async () => null, saveDraft: async () => ({ revision: 1 }),
    getPreference: async () => undefined, setPreference: async () => {},
    listSessionChanges: async () => [], getWorkspaceChanges: async () => ({ available: false, reason: 'not-a-repository' }),
    getRecoverySummary: async () => ({ runs: [] }), readRunEvents: async () => ({ events: [], lastSeq: 0 }),
    updateSessionMeta: async () => sessions[0], getSessionBranch: async () => ({ name: 'main', detached: false }),
    listProjectFiles: async ({ directory }) => ({ entries: directory === ''
      ? [{ path: 'src', type: 'directory' }, { path: 'README.md', type: 'file' }]
      : [{ path: 'src/main.ts', type: 'file' }], truncated: false }),
    readProjectFile: async ({ path }) => ({ available: true, content: path === 'README.md'
      ? '# Project explorer\n\nBrowse project files alongside your conversation.\n' : 'export const greeting = "Hello"\n' }),
    revealProjectFile: async input => { window.revealedFile = input; },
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
      await page.waitForSelector('.session-select', { timeout: 15_000 });
      // No whole-page horizontal overflow at any supported size.
      const overflow = await page.evaluate(() => ({ scrollWidth: document.scrollingElement.scrollWidth, innerWidth: window.innerWidth }));
      const noHorizontalOverflow = overflow.scrollWidth <= overflow.innerWidth + 1;
      // Core actions exist and are reachable (Playwright scrolls them into view on click).
      const reach = await page.evaluate(() => {
        const rect = selector => { const el = document.querySelector(selector); if (!el) return null; const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, width: r.width }; };
        return { newSession: rect('.new-session'), composer: rect('textarea[aria-label="消息内容"]'), settings: rect('.settings-link'), search: rect('button[aria-label="搜索会话"]') };
      });
      await page.getByRole('button', { name: '搜索会话', exact: true }).click();
      const searchOpens = await page.getByRole('searchbox', { name: '搜索任务', exact: true }).isVisible();
      await page.getByRole('button', { name: '关闭搜索', exact: true }).click();
      const reachable = searchOpens && ['newSession', 'composer', 'settings', 'search'].every(key => reach[key] && reach[key].width > 0);
      await page.screenshot({ path: path.join(resultDirectory, `conversation-${viewport.name}.png`) });
      await page.getByRole('button', { name: '打开侧面板', exact: true }).click();
      const explorer = page.getByRole('complementary', { name: '资源管理器', exact: true });
      await explorer.getByRole('treeitem', { name: 'README.md', exact: true }).click();
      await explorer.getByRole('region', { name: '文件内容 README.md', exact: true }).getByRole('heading', { name: 'Project explorer', exact: true }).waitFor();
      const explorerFits = await explorer.evaluate(el => {
        const bounds = el.getBoundingClientRect();
        return bounds.left >= 0 && bounds.right <= window.innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1;
      });
      await explorer.getByRole('treeitem', { name: 'src', exact: true }).click();
      await explorer.getByRole('treeitem', { name: 'main.ts', exact: true }).click();
      await explorer.getByRole('region', { name: '文件内容 src/main.ts', exact: true }).waitFor();
      await page.screenshot({ path: path.join(resultDirectory, `explorer-${viewport.name}.png`) });
      await explorer.getByRole('button', { name: '关闭侧面板', exact: true }).click();
      const explorerFocusReturns = await page.getByRole('button', { name: '打开侧面板', exact: true }).evaluate(el => document.activeElement === el);
      const fileReference = page.getByRole('button', { name: '在侧栏打开 src/main.ts', exact: true });
      await fileReference.click({ button: 'right' });
      const fileMenu = page.getByRole('menu', { name: 'src/main.ts', exact: true });
      const fileMenuFits = await fileMenu.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
      });
      await page.screenshot({ path: path.join(resultDirectory, `file-menu-${viewport.name}.png`) });
      await fileMenu.getByRole('menuitem', { name: '在资源管理器中打开', exact: true }).click();
      const fileReveal = await page.evaluate(() => window.revealedFile?.sessionId === 'a' && window.revealedFile?.path === 'src/main.ts');
      await fileReference.click();
      await explorer.getByRole('region', { name: '文件内容 src/main.ts', exact: true }).waitFor();
      const fileReferenceOpens = await explorer.getByRole('treeitem', { name: 'main.ts', exact: true }).getAttribute('aria-selected') === 'true';
      await explorer.getByRole('button', { name: '关闭侧面板', exact: true }).click();
      // Session details stay reachable without adding disclosures to a greeting.
      const quietGreeting = await page.locator('.conversation').evaluate(el =>
        !['技术详情 · 模型文本', '工作区与审查选项', '技术详情 · 审计记录'].some(text => el.textContent.includes(text)));
      const reviewTrigger = page.getByRole('button', { name: '会话改动', exact: true });
      await reviewTrigger.click();
      await page.getByRole('button', { name: '查看全部改动', exact: true }).click();
      const reviewDialog = page.getByRole('dialog', { name: '查看改动', exact: true });
      await reviewDialog.getByRole('button', { name: '工作区全部改动', exact: true }).click();
      await reviewDialog.getByText('该目录不是 Git 仓库', { exact: false }).waitFor();
      const reviewFits = await reviewDialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= window.innerWidth + 1);
      await page.screenshot({ path: path.join(resultDirectory, `review-${viewport.name}.png`) });
      await page.keyboard.press('Escape');
      const reviewFocusReturns = await reviewTrigger.evaluate(el => document.activeElement === el);
      await page.getByRole('button', { name: '会话菜单', exact: true }).click();
      const sessionMenu = page.getByRole('menu', { name: '会话操作', exact: true });
      const menuFits = await sessionMenu.evaluate(el => {
        const r = el.getBoundingClientRect();
        return r.left >= 0 && r.right <= window.innerWidth && r.width > 0;
      });
      await sessionMenu.getByRole('menuitem', { name: '操作记录', exact: true }).click();
      const history = page.getByRole('dialog', { name: '操作记录', exact: true });
      await history.getByText('暂无操作记录。', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      const historyFocusReturns = await page.getByRole('button', { name: '会话菜单', exact: true }).evaluate(el => document.activeElement === el);
      const sessionDetails = quietGreeting && reviewFits && menuFits && reviewFocusReturns && historyFocusReturns;
      // 200%-zoom proxy: the narrow case must keep everything above; sizes below
      // 800px wide are only reachable through OS zoom on the supported minimum.
      const caseResult = { viewport: viewport.name, size: `${viewport.width}x${viewport.height}`, noHorizontalOverflow, reachable, reach, searchOpens, sessionDetails, explorerFits, explorerFocusReturns,
        quietGreeting, reviewFits, menuFits, reviewFocusReturns, historyFocusReturns, fileMenuFits, fileReveal, fileReferenceOpens, pageErrors: errors };
      caseResult.passed = noHorizontalOverflow && reachable && sessionDetails && explorerFits && explorerFocusReturns && fileMenuFits && fileReveal && fileReferenceOpens && errors.length === 0;
      passed = passed && caseResult.passed;
      results.cases.push(caseResult);
      // Dark scheme flips the app background via the semantic token layer.
      const readAppBg = () => page.evaluate(() => {
        const value = getComputedStyle(document.documentElement).getPropertyValue('--bg-app').trim();
        return getComputedStyle(document.body).backgroundColor + '|' + value;
      });
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.waitForFunction(expected => document.documentElement.dataset.theme === expected
        && document.documentElement.style.colorScheme === expected
        && matchMedia('(prefers-color-scheme: dark)').matches === (expected === 'dark'), 'dark', { timeout: 5000 });
      const darkBg = await readAppBg();
      await reviewTrigger.click();
      await page.getByRole('button', { name: '查看全部改动', exact: true }).click();
      await page.screenshot({ path: path.join(resultDirectory, `review-${viewport.name}-dark.png`) });
      await page.keyboard.press('Escape');
      await page.emulateMedia({ forcedColors: 'active' });
      await reviewTrigger.click();
      await page.getByRole('button', { name: '查看全部改动', exact: true }).click();
      const forcedBorders = await reviewDialog.evaluate(el => getComputedStyle(el).borderTopStyle !== 'none');
      await page.screenshot({ path: path.join(resultDirectory, `review-${viewport.name}-contrast.png`) });
      await page.keyboard.press('Escape');
      await page.emulateMedia({ forcedColors: 'none' });
      await page.emulateMedia({ colorScheme: 'light' });
      await page.waitForFunction(expected => document.documentElement.dataset.theme === expected
        && document.documentElement.style.colorScheme === expected
        && matchMedia('(prefers-color-scheme: dark)').matches === (expected === 'dark'), 'light', { timeout: 5000 });
      const lightBg = await readAppBg();
      const darkWorks = darkBg !== lightBg;
      results.cases.at(-1).darkBg = darkBg;
      results.cases.at(-1).lightBg = lightBg;
      results.cases.at(-1).darkSchemeFlips = darkWorks;
      results.cases.at(-1).forcedBorders = forcedBorders;
      passed = passed && darkWorks && forcedBorders;
      await page.close();
    }
  } finally { await browser.close(); }
  fs.writeFileSync(path.join(resultDirectory, 'responsive-results.json'), JSON.stringify(results, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ passed, cases: results.cases.map(c => ({ viewport: c.viewport, passed: c.passed, dark: c.darkSchemeFlips })) }) + '\n');
  process.exitCode = passed ? 0 : 1;
})();
