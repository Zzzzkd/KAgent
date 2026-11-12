const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '../..');
const output = path.resolve(process.env.KAGENT_HISTORY_OUTPUT || path.join(root, 'output', 'history-ui'));
const fixtureDirectory = path.join(output, 'fixture');
fs.mkdirSync(fixtureDirectory, { recursive: true });
const project = createRequire(path.join(root, 'package.json'));
createRequire(project.resolve('vite'))('esbuild').buildSync({
  entryPoints: [path.join(root, 'src/renderer/src/main.tsx')], bundle: true, minify: true,
  format: 'iife', platform: 'browser', outfile: path.join(fixtureDirectory, 'app.js'),
  loader: { '.png': 'file', '.svg': 'file', '.ico': 'file' }, define: { 'process.env.NODE_ENV': '"production"' },
});
fs.writeFileSync(path.join(fixtureDirectory, 'index.html'), '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><link rel="stylesheet" href="app.css"></head><body><div id="root"></div><script src="app.js"></script></body></html>');
const { chromium } = require(process.env.KAGENT_PLAYWRIGHT_MODULE || path.join(root, 'output/perf-tools/node_modules/playwright'));

// A deterministic bridge exercises the actual application without user data.
function fixture() {
  const session = { id: 'a', title: '整理产品资料', workspace: 'D:/demo', projectId: 'p1', mode: 'workspace', createdAt: '', updatedAt: '' };
  const at = time => `2026-11-10T${time}+08:00`;
  const tool = (id, name, time, status = 'succeeded') => ({ id, name, sessionId: 'a', status, createdAt: at(time) });
  const approval = (id, toolCallId, time, status, decidedBy = 'user', operation = 'modify') => ({ id, toolCallId, sessionId: 'a', operation, status, decidedBy, createdAt: at(time) });
  window.historyFixture = {
    toolCalls: [tool('browse-1', 'list_files', '14:05:43'), tool('read-1', 'read_file', '14:05:53'),
      tool('browse-2', 'list_files', '14:17:19'), tool('create-1', 'propose_file_change', '14:17:59'),
      tool('read-2', 'read_file', '14:18:09'), tool('patch-1', 'propose_file_patch', '14:18:18'),
      tool('check-1', 'run_verification', '14:18:24', 'failed'), tool('patch-2', 'propose_file_patch', '14:19:02')],
    approvals: [approval('approval-create', 'create-1', '14:17:59', 'approved', 'user', 'create'),
      approval('approval-patch', 'patch-1', '14:18:18', 'approved', 'policy'),
      approval('approval-waiting', 'patch-2', '14:19:03', 'pending')],
  };
  window.kagent = {
    listSessions: async () => [session], listProjects: async () => [{ id: 'p1', displayName: 'KTest', canonicalRoot: 'D:/demo', lastOpenedAt: null }],
    listMessages: async () => [
      { id: 'u', sessionId: 'a', role: 'user', content: '把产品资料整理成一份文档，并检查内容。', createdAt: at('14:05:30') },
      { id: 'a', sessionId: 'a', role: 'assistant', content: '资料已整理。\n\n包含产品分类、主要参数与选购说明，可以继续补充详细的对比信息。', createdAt: at('14:19:08') },
    ],
    listAudit: async () => window.historyFixture, takeAuditInvalidations: async () => ({ sessionIds: [], all: false }),
    listRunHistory: async () => [], listSessionChanges: async () => [], getRecoverySummary: async () => ({ runs: [] }), readRunEvents: async () => ({ events: [], lastSeq: 0 }),
    getWorkspaceChanges: async () => ({ available: false, reason: 'not-a-repository' }),
    loadDraft: async () => null, saveDraft: async () => ({ revision: 1 }), getPreference: async () => undefined, setPreference: async () => {},
    listModels: async () => ({ profiles: [{ id: 'm', name: 'Demo', model: 'demo', baseURL: 'https://example.invalid', hasApiKey: true, keyStatus: 'available' }], defaultProfileId: 'm', configStatus: 'valid', storageMode: 'memory-only' }),
    getSessionBranch: async () => null, onEvent: callback => { window.emitHistoryEvent = callback; return () => {}; },
    createSession: async () => session, sendMessage: async () => {}, stopTask: async () => {}, deleteSession: async () => {},
    setSessionWorkspace: async () => session, updateSessionMeta: async () => session, searchSessions: async () => [], respondToApproval: async () => {},
  };
}

(async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.KAGENT_BROWSER_EXECUTABLE ? { executablePath: process.env.KAGENT_BROWSER_EXECUTABLE } : {}) });
  const results = [];
  try {
    for (const config of [
      { name: 'light', width: 1440, height: 1040, colorScheme: 'light' },
      { name: 'dark', width: 1440, height: 1040, colorScheme: 'dark' },
      { name: 'compact', width: 480, height: 760, colorScheme: 'light' },
      { name: 'short', width: 800, height: 520, colorScheme: 'dark' },
    ]) {
      const page = await browser.newPage({ viewport: { width: config.width, height: config.height }, colorScheme: config.colorScheme, timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' });
      const errors = []; page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(fixture);
      await page.goto(pathToFileURL(path.join(fixtureDirectory, 'index.html')).href);
      const trigger = page.getByRole('button', { name: '会话菜单', exact: true });
      await trigger.click();
      await page.getByRole('menuitem', { name: '操作记录', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '操作记录', exact: true });
      await dialog.locator('.history-row').first().waitFor();
      assert.equal(await dialog.locator('.history-row').count(), 8);
      assert.equal(await dialog.locator('.history-approval').count(), 3);
      assert.equal(await dialog.locator('.history-time').first().innerText(), '14:05:43');
      await page.mouse.move(0, 0);
      await dialog.screenshot({ path: path.join(output, `${config.name}.png`) });
      const search = dialog.getByRole('searchbox', { name: '搜索操作记录' });
      await search.fill('人工批准');
      assert.equal(await dialog.locator('.history-row').count(), 1);
      assert.equal(await dialog.locator('.history-row').getAttribute('data-history-id'), 'tool-create-1');
      await dialog.getByRole('button', { name: '清除筛选' }).click();
      await dialog.getByRole('button', { name: /需关注/ }).click();
      assert.equal(await dialog.locator('.history-row').count(), 2);
      await dialog.screenshot({ path: path.join(output, `${config.name}-attention.png`) });
      await dialog.getByRole('button', { name: '清除筛选' }).click();
      await dialog.getByRole('button', { name: /当前最早在前/ }).click();
      assert.equal(await dialog.locator('.history-row').first().getAttribute('data-history-id'), 'tool-patch-2');
      const summary = dialog.locator('.history-record > summary').first();
      await summary.focus(); await page.keyboard.press('Enter');
      assert.equal(await dialog.locator('.history-record').first().evaluate(el => el.open), true);
      assert.equal(await dialog.locator('.history-record').first().locator('.history-detail').isVisible(), true);
      await dialog.screenshot({ path: path.join(output, `${config.name}-detail.png`) });
      const fits = await dialog.evaluate(el => {
        const nodes = [el, ...el.querySelectorAll('.session-details-body, .history-detail, .history-controls, .history-filters')];
        const bounds = el.getBoundingClientRect();
        return bounds.left >= 0 && bounds.right <= innerWidth && nodes.every(node => node.scrollWidth <= node.clientWidth + 1)
          && [...el.querySelectorAll('.history-record > summary')].every(node => {
            const rect = node.getBoundingClientRect();
            return rect.left >= bounds.left && rect.right <= bounds.right;
          });
      });
      assert.equal(fits, true, `${config.name}: horizontal overflow`);
      const contrast = await dialog.evaluate(() => {
        const lum = text => {
          const values = text.match(/[\d.]+/g).slice(0, 3).map(Number).map(v => v / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
          return .2126 * values[0] + .7152 * values[1] + .0722 * values[2];
        };
        const background = lum(getComputedStyle(document.querySelector('.session-details-dialog')).backgroundColor);
        return Object.fromEntries(['.history-title', '.history-time', '.history-context', '.history-state.is-pending'].map(selector => {
          const foreground = lum(getComputedStyle(document.querySelector(selector)).color);
          return [selector, Number(((Math.max(background, foreground) + .05) / (Math.min(background, foreground) + .05)).toFixed(2))];
        }));
      });
      assert.ok(Object.values(contrast).every(value => value >= 4.5), `${config.name}: insufficient text contrast`);
      await page.keyboard.press('Escape');
      assert.equal(await dialog.count(), 0);
      assert.equal(await trigger.evaluate(el => document.activeElement === el), true);
      assert.deepEqual(errors, []);
      results.push({ name: config.name, fits, contrast, errors });
      await page.close();
    }
  } finally { await browser.close(); }
  fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(results, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ passed: true, results, output }, null, 2) + '\n');
})().catch(error => { console.error(error); process.exitCode = 1; });
