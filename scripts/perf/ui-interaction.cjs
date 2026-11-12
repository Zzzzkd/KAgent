const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '../..');
const resultDirectory = path.resolve(process.env.KAGENT_INTERACTION_OUTPUT || path.join(root, 'output', 'interaction-' + new Date().toISOString().slice(0, 10)));
const out = path.join(resultDirectory, 'fixture');
fs.mkdirSync(out, { recursive: true });
const requireProject = createRequire(path.join(root, 'package.json'));
const requireVite = createRequire(requireProject.resolve('vite'));
const esbuild = requireVite('esbuild');
esbuild.buildSync({ entryPoints: [path.join(root, 'src/renderer/src/main.tsx')], bundle: true, minify: true, format: 'iife', platform: 'browser', outfile: path.join(out, 'app.js'), loader: { '.png': 'file', '.svg': 'file', '.ico': 'file', '.woff': 'file', '.woff2': 'file' }, define: { 'process.env.NODE_ENV': '"production"' } });
fs.writeFileSync(path.join(out, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="app.css"></head><body><div id="root"></div><script src="app.js"></script></body></html>');
const { chromium } = require(process.env.KAGENT_PLAYWRIGHT_MODULE || 'playwright');
const fixture = () => {
  const histories = { a: Array.from({ length: 1000 }, (_, i) => ({ id: `m${i}`, sessionId: 'a', role: i % 2 ? 'assistant' : 'user', content: `历史 ${i} ` + 'plain text '.repeat(40), createdAt: '' })), b: [] };
  const sessions = [{ id: 'a', title: '一千条历史的会话', workspace: 'D:/demo', mode: 'workspace', createdAt: '', updatedAt: '', projectId: 'p1' },
    { id: 'b', title: '空会话', workspace: '', mode: 'chat', createdAt: '', updatedAt: '', projectId: null }];
  const changes = Array.from({ length: 100 }, (_, i) => ({ changeId: `c${i}`, runId: 'r1', relativePath: `src/file-${i}.ts`,
    operation: 'modify', decision: 'approved', status: 'applied', beforeHash: 'a'.repeat(64), afterHash: 'b'.repeat(64),
    evidenceAvailable: false, createdAt: '' }));
  window.kagent = {
    listSessions: async () => sessions, createSession: async () => sessions[0],
    listMessages: async id => histories[id].slice(),
    listAudit: async () => ({ toolCalls: [], approvals: [] }),
    listRunHistory: async () => [{ id: 'r1', requestId: 'q', status: 'completed', startedAt: '', endedAt: '', errorCode: null,
      taskStatus: 'verified', changedFileCount: 100, verificationAttempts: 1,
      verifications: [{ id: 'v1', status: 'passed', exitCode: 0, durationMs: 1200, fingerprint: 'f'.repeat(64),
        commandSummary: '验证运行', runtimeVersion: 'v24', logAvailable: true, truncated: false, createdAt: '' }] }],
    readVerificationLog: async () => ({ text: 'line\n', nextOffset: -1, totalBytes: 5 }),
    takeAuditInvalidations: async () => ({ sessionIds: [], all: false }),
    listProjects: async () => [{ id: 'p1', displayName: '演示仓库', canonicalRoot: 'D:/demo', lastOpenedAt: null }],
    searchSessions: async () => [], loadDraft: async () => null, saveDraft: async () => ({ revision: 1 }),
    getPreference: async () => undefined, setPreference: async () => {},
    listSessionChanges: async () => changes,
    readChangeDiff: async () => ({ available: true, diff: '-old\n+new', kind: 'exact' }),
    proposeRevert: async () => ({ status: 'rejected' }),
    getWorkspaceChanges: async () => ({ available: false, reason: 'not-a-repository' }),
    getRecoverySummary: async () => ({ runs: [] }), readRunEvents: async () => ({ events: [], lastSeq: 0 }),
    updateSessionMeta: async () => sessions[0], getSessionBranch: async () => ({ name: 'main', detached: false }),
    listModels: async () => ({ profiles: [{ id: 'm', name: 'Mock', baseURL: 'https://mock.example/v1', model: 'mock-model', hasApiKey: true, keyStatus: 'available' }], defaultProfileId: 'm', storageMode: 'memory-only', configStatus: 'valid' }),
    sendMessage: async () => {}, stopTask: async () => {}, deleteSession: async () => {},
    setSessionWorkspace: async () => null, respondToApproval: async () => {}, respondToVerification: async () => {},
    onEvent: () => () => {},
  };
};
function stats(values) { const sorted = values.slice().sort((a,b) => a-b); return { count: values.length, median: Math.round(sorted[Math.floor(sorted.length * .5)]), p95: Math.round(sorted[Math.floor(sorted.length * .95)]) }; }
// The budgets below are the fixed-machine budgets from the phase-three plan.
// A shared CI runner is not that machine, so it may raise them to a regression
// guard; the strict numbers stay the default everywhere else.
const budget = (name, fallback) => {
  const raw = process.env[name];
  const value = raw === undefined ? fallback : Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const budgets = {
  historyFirstPaintMs: budget('KAGENT_INTERACTION_MAX_FIRST_PAINT_MS', 200),
  panelToggleMs: budget('KAGENT_INTERACTION_MAX_PANEL_TOGGLE_MS', 200),
  typingMs: budget('KAGENT_INTERACTION_MAX_TYPING_MS', 50)
};
(async () => {
  const browser = await chromium.launch({ ...(process.env.KAGENT_BROWSER_EXECUTABLE ? { executablePath: process.env.KAGENT_BROWSER_EXECUTABLE } : {}), headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.addInitScript(fixture);
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  const results = { environment: { browser: browser.version(), date: new Date().toISOString(), histories: 1000, changes: 100,
    budgets } , cases: {} };
  try {
    // 历史首屏: reopening the 1000-message session — app ready → messages painted.
    // Warm up first (bundle parse and bootstrap are not part of the budget).
    await page.goto(pathToFileURL(path.join(out, 'index.html')).href);
    await page.waitForSelector('.composer', { timeout: 20_000 });
    await page.getByRole('button', { name: '空会话', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('.message'), null, { timeout: 20_000 });
    const firstPaint = [];
    for (let i = 0; i < 5; i++) {
      const start = Date.now();
      await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll('.session-select'));
        buttons.find(b => b.textContent.includes('一千条历史的会话')).click();
      });
      await page.waitForFunction(() => document.querySelectorAll('.message').length === 1000, null, { timeout: 20_000 });
      firstPaint.push(Date.now() - start);
      await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll('.session-select'));
        buttons.find(b => b.textContent.includes('空会话')).click();
      });
      await page.waitForFunction(() => !document.querySelector('.message'), null, { timeout: 20_000 });
    }
    results.cases.historyFirstPaint = stats(firstPaint);
    // The last history sample leaves the empty session selected. Review and
    // typing measure the workspace session with its full history mounted.
    await page.getByRole('button', { name: '一千条历史的会话', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.message').length === 1000, null, { timeout: 20_000 });
    await page.getByRole('button', { name: '会话改动', exact: true }).click();
    await page.getByRole('button', { name: '查看全部改动', exact: true }).click();
    // 面板切换: review tab toggle, five samples.
    const toggles = [];
    for (let i = 0; i < 5; i++) {
      const start = Date.now();
      await page.evaluate(() => {
        const button = Array.from(document.querySelectorAll('.review-tabs button')).find(b => b.textContent?.includes('工作区全部改动'));
        button.click();
      });
      await page.waitForFunction(() => document.querySelector('.review-panel .help')?.textContent.includes('该目录不是 Git 仓库'), null, { timeout: 5_000 });
      await page.evaluate(() => {
        const button = Array.from(document.querySelectorAll('.review-tabs button')).find(b => b.textContent?.includes('本会话改动'));
        button.click();
      });
      await page.waitForFunction(() => document.querySelectorAll('.review-panel .activity-result').length === 100, null, { timeout: 5_000 });
      toggles.push(Date.now() - start);
    }
    results.cases.panelToggle = stats(toggles);
    await page.getByRole('button', { name: '关闭查看改动', exact: true }).click();
    // 输入响应: per-keystroke value reflection with 1000 messages mounted, 30 samples.
    const typing = [];
    await page.waitForSelector('textarea[aria-label="消息内容"]');
    for (let i = 0; i < 30; i++) {
      const measure = await page.evaluate(() => new Promise(resolve => {
        const area = document.querySelector('textarea[aria-label="消息内容"]');
        const before = area.value;
        let start;
        const onInput = () => {
          requestAnimationFrame(() => { resolve(Date.now() - start); area.removeEventListener('input', onInput); });
        };
        area.addEventListener('input', onInput);
        start = Date.now();
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        setter.call(area, before + '字');
        area.dispatchEvent(new window.Event('input', { bubbles: true }));
      }));
      typing.push(measure);
    }
    results.cases.typing = stats(typing);
    results.cases.pageErrors = errors;
    results.passed = results.cases.historyFirstPaint.p95 <= budgets.historyFirstPaintMs && results.cases.panelToggle.p95 <= budgets.panelToggleMs
      && results.cases.typing.p95 <= budgets.typingMs && errors.length === 0;
  } finally { await browser.close(); }
  fs.writeFileSync(path.join(resultDirectory, 'interaction-results.json'), JSON.stringify(results, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ passed: results.passed,
    historyFirstPaintP95: results.cases.historyFirstPaint?.p95, panelToggleP95: results.cases.panelToggle?.p95,
    typingP95: results.cases.typing?.p95, errors: errors.length }) + '\n');
  process.exitCode = results.passed ? 0 : 1;
})();
