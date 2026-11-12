const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '../..');
const output = path.resolve(process.env.KAGENT_CHANGES_OUTPUT || path.join(root, 'output', 'changes-ui'));
const fixtureDirectory = path.join(output, 'fixture');
fs.mkdirSync(fixtureDirectory, { recursive: true });
const project = createRequire(path.join(root, 'package.json'));
createRequire(project.resolve('vite'))('esbuild').buildSync({
  entryPoints: [path.join(root, 'src/renderer/src/main.tsx')], bundle: true, minify: true,
  format: 'iife', platform: 'browser', outfile: path.join(fixtureDirectory, 'app.js'),
  loader: { '.png': 'file', '.svg': 'file', '.ico': 'file' }, define: { 'process.env.NODE_ENV': '"production"' },
});
fs.writeFileSync(path.join(fixtureDirectory, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="app.css"></head><body><div id="root"></div><script src="app.js"></script></body></html>');
const { chromium } = require(process.env.KAGENT_PLAYWRIGHT_MODULE || 'playwright');

// Exercise the actual app over deterministic IPC facts, without touching user data.
function fixture() {
  const sessions = [
    { id: 'a', title: '变更展示示例', workspace: 'D:/demo', projectId: 'p1', mode: 'workspace', approvalMode: 'ask', createdAt: '', updatedAt: '' },
    { id: 'b', title: '空会话', workspace: '', projectId: null, mode: 'chat', approvalMode: 'ask', createdAt: '', updatedAt: '' },
  ];
  const changes = [
    { changeId: 'create-apple', runId: 'r1', relativePath: 'apple.md', operation: 'create', createdAt: '2026-11-10T01:00:01Z', lineStats: { added: 5, removed: 0 }, runFileStats: { added: 5, removed: 0 } },
    { changeId: 'apple-first', runId: 'r2', relativePath: 'apple.md', operation: 'modify', createdAt: '2026-11-10T01:01:01Z', lineStats: { added: 2, removed: 1 } },
    { changeId: 'apple-last', runId: 'r2', relativePath: 'apple.md', operation: 'modify', createdAt: '2026-11-10T01:01:02Z', lineStats: { added: 2, removed: 1 }, runFileStats: { added: 3, removed: 1 }, sessionFileStats: { added: 7, removed: 0 } },
    { changeId: 'checklist', runId: 'r2', relativePath: 'docs/checklist.md', operation: 'create', createdAt: '2026-11-10T01:01:03Z', lineStats: { added: 4, removed: 0 }, runFileStats: { added: 4, removed: 0 }, sessionFileStats: { added: 4, removed: 0 } },
    { changeId: 'styles', runId: 'r2', relativePath: 'src/styles.css', operation: 'modify', createdAt: '2026-11-10T01:01:04Z', revertedAt: '2026-11-10T01:02:00Z', lineStats: { added: 1, removed: 1 } },
    { changeId: 'tests', runId: 'r2', relativePath: 'tests/catalog.test.ts', operation: 'create', createdAt: '2026-11-10T01:01:05Z', lineStats: { added: 10, removed: 0 }, runFileStats: { added: 10, removed: 0 }, sessionFileStats: { added: 10, removed: 0 } },
  ].map(change => ({ decision: 'approved', status: 'applied', beforeHash: 'a'.repeat(64), afterHash: 'b'.repeat(64), evidenceAvailable: true, ...change }));
  window.kagent = {
    listSessions: async () => sessions, listProjects: async () => [{ id: 'p1', displayName: 'KAgent', canonicalRoot: 'D:/demo', lastOpenedAt: null }],
    listMessages: async sessionId => sessionId === 'a' ? [
      { id: 'u1', sessionId, requestId: 'q1', role: 'user', content: '整理产品资料，保存到项目里。', createdAt: '2026-11-10T01:00:00Z' },
      { id: 'a1', sessionId, requestId: 'q1', role: 'assistant', content: '已整理产品资料，保存到 `apple.md`。', elapsedMs: 2000, createdAt: '2026-11-10T01:00:02Z' },
      { id: 'u2', sessionId, requestId: 'q2', role: 'user', content: '补充产品说明，加上检查清单和测试。', createdAt: '2026-11-10T01:01:00Z' },
      { id: 'a2', sessionId, requestId: 'q2', role: 'assistant', content: '已补充产品说明，并添加检查清单和测试。\n\n样式调整已撤销，文件恢复到修改前的内容。', elapsedMs: 6000, createdAt: '2026-11-10T01:01:06Z' },
    ] : [],
    listRunHistory: async id => id === 'a' ? [2, 1].map(n => ({ id: `r${n}`, requestId: `q${n}`, status: 'completed', startedAt: `2026-11-10T01:0${n - 1}:00Z`, endedAt: `2026-11-10T01:0${n - 1}:06Z`, errorCode: null, taskStatus: 'unverified', changedFileCount: n, verificationAttempts: n === 2 ? 1 : 0, verifications: n === 2 ? [{ id: 'v1', status: 'passed', commandSummary: 'pnpm test -- tests/catalog.test.ts', runtimeVersion: '24', exitCode: 0, durationMs: 100, fingerprint: 'f'.repeat(64), logAvailable: false, truncated: false, createdAt: '2026-11-10T01:01:05Z' }] : [] })) : [],
    listSessionChanges: async id => id === 'a' ? changes : [],
    readChangeDiff: async (sessionId, changeId) => { window.lastDiff = { sessionId, changeId }; return { available: true, kind: 'full', diff: '--- apple.md\n+++ apple.md\n@@ -1 +1 @@\n-旧产品说明\n+更新后的产品说明\n' }; },
    listProjectFiles: async ({ directory }) => ({ entries: directory ? [] : [{ path: 'apple.md', type: 'file' }, { path: 'docs', type: 'directory' }, { path: 'tests', type: 'directory' }], truncated: false }),
    readProjectFile: async input => { window.lastFile = input; return { available: true, content: '# 产品说明\n\n更新后的产品说明。\n' }; },
    listAudit: async () => ({ toolCalls: [], approvals: [] }), getRecoverySummary: async () => ({ runs: [] }),
    readRunEvents: async () => ({ events: [], lastSeq: 0 }), takeAuditInvalidations: async () => ({ sessionIds: [], all: false }),
    getWorkspaceChanges: async () => ({ available: false, reason: 'not-a-repository' }),
    loadDraft: async () => null, saveDraft: async () => ({ revision: 1 }), getPreference: async () => undefined, setPreference: async () => {},
    listModels: async () => ({ profiles: [{ id: 'm', name: 'Demo', model: 'deepseek-flash', baseURL: 'https://example.invalid', hasApiKey: true, keyStatus: 'available' }], defaultProfileId: 'm', configStatus: 'valid', storageMode: 'memory-only' }),
    getSessionBranch: async () => null, onEvent: () => () => {},
    createSession: async () => sessions[1], sendMessage: async () => {}, stopTask: async () => {}, deleteSession: async () => {},
    setSessionWorkspace: async () => sessions[0], updateSessionMeta: async () => sessions[0], searchSessions: async () => [],
    respondToApproval: async () => {}, proposeRevert: async () => ({ status: 'rejected' }),
  };
}

(async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.KAGENT_BROWSER_EXECUTABLE ? { executablePath: process.env.KAGENT_BROWSER_EXECUTABLE } : {}) });
  const results = [];
  try {
    for (const config of [
      { name: 'wide-light', width: 1440, height: 1000, colorScheme: 'light' },
      { name: 'wide-dark', width: 1440, height: 1000, colorScheme: 'dark' },
      { name: 'narrow-light', width: 800, height: 600, colorScheme: 'light' },
      { name: 'compact-dark', width: 640, height: 450, colorScheme: 'dark' },
    ]) {
      const page = await browser.newPage({ viewport: { width: config.width, height: config.height }, colorScheme: config.colorScheme, reducedMotion: 'reduce' });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(fixture);
      await page.goto(pathToFileURL(path.join(fixtureDirectory, 'index.html')).href);
      await page.waitForFunction(() => document.querySelectorAll('.message.assistant .turn-activity').length === 2);
      const replies = page.locator('.message.assistant');
      assert.equal(await replies.nth(0).locator('.turn-activity-file').count(), 1);
      const latest = replies.nth(1).locator('.turn-activity');
      assert.equal(await latest.evaluate(el => el.open), false);
      assert.equal(await latest.locator('summary').innerText(), '编辑了文件并运行了命令');
      assert.equal(await latest.locator('.turn-activity-file').first().isVisible(), false);
      await page.screenshot({ path: path.join(output, `collapsed-${config.name}.png`) });
      await latest.locator('summary').click();
      assert.equal(await latest.evaluate(el => el.open), true);
      assert.equal(await latest.locator('.turn-activity-file').count(), 4);
      assert.equal(await latest.locator('.turn-activity-file').first().getAttribute('title'), 'D:/demo/apple.md');
      assert.equal(await latest.locator('.review-line-stats').first().innerText(), '+3\n−1');
      assert.match(await latest.locator('.turn-activity-command').innerText(), /已运行\s+pnpm test/);
      assert.match(await latest.innerText(), /已撤销/);
      assert.equal(await page.locator('.composer-tools').getByRole('button', { name: '查看改动', exact: true }).count(), 0);
      await page.screenshot({ path: path.join(output, `conversation-${config.name}.png`) });
      await latest.locator('.turn-activity-file').first().click();
      await page.locator('#project-explorer .explorer-file-content').waitFor();
      assert.deepEqual(await page.evaluate(() => window.lastFile), { sessionId: 'a', path: 'apple.md' });
      assert.equal(await page.getByRole('dialog', { name: '本轮改动', exact: true }).count(), 0);
      await page.screenshot({ path: path.join(output, `sidebar-${config.name}.png`) });
      await page.getByRole('button', { name: '关闭侧面板', exact: true }).click();
      assert.equal(await latest.evaluate(el => el.open), true);
      await latest.locator('summary').focus();
      await page.keyboard.press('Enter');
      assert.equal(await latest.evaluate(el => el.open), false);
      await page.keyboard.press('Space');
      assert.equal(await latest.evaluate(el => el.open), true);
      await latest.getByRole('button', { name: '查看变更', exact: true }).click();
      const detail = page.getByRole('dialog', { name: '本轮改动', exact: true });
      assert.equal(await detail.locator('.review-change-record').count(), 5);
      await page.keyboard.press('Escape');
      const trigger = page.getByRole('button', { name: '会话改动', exact: true });
      await trigger.click();
      const overview = page.getByRole('dialog', { name: '会话改动概览', exact: true });
      await overview.waitFor();
      assert.equal(await overview.locator('.session-changes-overview .review-line-stats').innerText(), '+21\n−0');
      const fits = await overview.evaluate(el => {
        const bounds = el.getBoundingClientRect();
        return bounds.left >= 0 && bounds.top >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight && el.scrollWidth <= el.clientWidth + 1;
      });
      assert.equal(fits, true);
      await page.screenshot({ path: path.join(output, `overview-${config.name}.png`) });
      await page.keyboard.press('Escape');
      assert.equal(await trigger.evaluate(el => document.activeElement === el), true);
      await trigger.click();
      await overview.getByRole('button', { name: '查看全部改动', exact: true }).click();
      const all = page.getByRole('dialog', { name: '查看改动', exact: true });
      assert.equal(await all.locator('.review-change-record').count(), 6);
      await page.keyboard.press('Escape');
      assert.equal(await trigger.evaluate(el => document.activeElement === el), true);
      await trigger.click();
      await page.getByRole('button', { name: '空会话', exact: true }).click({ position: { x: 24, y: 16 } });
      await page.waitForFunction(() => document.querySelectorAll('.message').length === 0);
      assert.equal(await page.getByRole('dialog', { name: '会话改动概览', exact: true }).count(), 0);
      await page.getByRole('button', { name: '会话改动', exact: true }).click();
      assert.match(await page.getByRole('dialog', { name: '会话改动概览', exact: true }).innerText(), /还没有文件改动/);
      assert.equal(await page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth + 1), true);
      assert.deepEqual(errors, []);
      results.push({ ...config, passed: true });
      await page.close();
    }
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(results, null, 2));
    console.log(JSON.stringify({ cases: results, output }, null, 2));
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
