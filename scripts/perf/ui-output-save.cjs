const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '../..');
const resultDirectory = path.resolve(process.env.KAGENT_OUTPUT_SAVE_RESULTS || path.join(root, 'output', 'output-save-layout'));
const out = path.join(resultDirectory, 'fixture');
fs.mkdirSync(out, { recursive: true });
const requireProject = createRequire(path.join(root, 'package.json'));
const esbuild = createRequire(requireProject.resolve('vite'))('esbuild');
esbuild.buildSync({ entryPoints: [path.join(root, 'src/renderer/src/main.tsx')], bundle: true, minify: true,
  format: 'iife', platform: 'browser', outfile: path.join(out, 'app.js'),
  loader: { '.png': 'file', '.svg': 'file', '.ico': 'file', '.woff': 'file', '.woff2': 'file' },
  define: { 'process.env.NODE_ENV': '"production"' } });
fs.writeFileSync(path.join(out, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="app.css"></head><body><div id="root"></div><script src="app.js"></script></body></html>');
const { chromium } = require(process.env.KAGENT_PLAYWRIGHT_MODULE || 'playwright');

// The real renderer runs against a bounded in-memory bridge. These cases verify
// layout and pointer/keyboard reachability, never native dialogs or disk writes.
function fixture(scenario) {
  const session = { id: 'a', title: '文件输出布局验收', workspace: '', mode: 'chat', approvalMode: 'ask', createdAt: '', updatedAt: '' };
  const base = { pendingOutputId: 'out-1', outputRecordId: 'out-1', sessionId: 'a', runId: null, version: '1',
    state: scenario === 'collision' ? 'collision' : scenario === 'preview' ? 'awaiting_approval' : 'awaiting_location',
    basename: 'note.txt', description: '生成验收文本文件', content: '你好，桌面。\n', canRestore: false };
  if (scenario === 'preview') Object.assign(base, { operation: 'modify', before: '旧内容\n'.repeat(100), content: '新内容\n'.repeat(100), displayTarget: 'D:/synthetic/note.txt' });
  let views = [base];
  let emit = () => {};
  window.outputFixtureActions = [];
  window.kagent = {
    listSessions: async () => [session], createSession: async () => session,
    listMessages: async () => scenario === 'location-scrolled'
      ? Array.from({ length: 30 }, (_, index) => ({ id: `m-${index}`, sessionId: 'a', role: index % 2 ? 'assistant' : 'user',
        content: '用于检查滚动后按钮布局的历史内容。'.repeat(10), createdAt: '' }))
      : [{ id: 'u1', sessionId: 'a', role: 'user', content: '请生成验收文本文件', createdAt: '' }],
    listAudit: async () => ({ toolCalls: [], approvals: [] }), listRunHistory: async () => [],
    listProjects: async () => [], searchSessions: async () => [], loadDraft: async () => null,
    saveDraft: async () => ({ revision: 1 }), getPreference: async () => undefined, setPreference: async () => {},
    listSessionChanges: async () => [], getRecoverySummary: async () => ({ runs: [] }),
    readRunEvents: async () => ({ events: [], lastSeq: 0 }),
    takeAuditInvalidations: async () => ({ sessionIds: [], all: false }),
    listModels: async () => ({ profiles: [{ id: 'm', name: 'Fixture', baseURL: 'https://fixture.invalid', model: 'fixture',
      hasApiKey: true, keyStatus: 'available' }], defaultProfileId: 'm', storageMode: 'memory-only', configStatus: 'valid' }),
    sendMessage: async () => {}, stopTask: async () => {},
    listFileOutputs: async () => views,
    actFileOutput: async input => {
      window.outputFixtureActions.push(input.action);
      const next = { ...views[0], version: String(Number(views[0].version) + 1) };
      if (input.action === 'desktop' || input.action === 'overwrite') Object.assign(next, {
        state: 'awaiting_approval', operation: input.action === 'overwrite' ? 'modify' : 'create',
        before: input.action === 'overwrite' ? '旧内容\n' : null, displayTarget: 'D:/synthetic/note.txt' });
      else Object.assign(next, { state: input.action === 'approve' ? 'applied' : 'rejected', content: null });
      views = [next];
      emit({ type: 'file_output', sessionId: 'a', output: next });
      return next;
    },
    revealFileOutput: async () => { window.outputFixtureActions.push('reveal'); },
    onEvent: callback => { emit = callback; return () => {}; },
  };
}

async function geometry(page, button) {
  return button.evaluate(el => {
    const r = el.getBoundingClientRect();
    const x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2;
    const top = document.elementFromPoint(x, y);
    const bounds = node => { const v = node.getBoundingClientRect(); return { x: v.x, y: v.y, width: v.width, height: v.height, bottom: v.bottom }; };
    const composer = document.querySelector('.composer-wrap');
    return { button: bounds(el), composer: bounds(composer), stack: bounds(document.querySelector('.output-save-stack')),
      inViewport: r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1,
      receivesPointer: Boolean(top && (top === el || el.contains(top))), hitClass: top?.className ?? null,
      composerPosition: getComputedStyle(composer).position,
      fadeContent: getComputedStyle(document.querySelector('.conversation-panel'), '::after').content,
      noPageOverflow: document.scrollingElement.scrollWidth <= innerWidth + 1,
      noOverlap: r.bottom <= composer.getBoundingClientRect().top + 1 };
  });
}

(async () => {
  const browser = await chromium.launch({ headless: true,
    ...(process.env.KAGENT_BROWSER_EXECUTABLE ? { executablePath: process.env.KAGENT_BROWSER_EXECUTABLE } : {}) });
  const results = { date: new Date().toISOString(), browser: browser.version(),
    scope: 'Actual renderer with synthetic bridge; geometry, hit testing and browser interaction only. No native save acceptance.', cases: [] };
  try {
    for (const viewport of [{ name: 'wide', width: 1440, height: 900 }, { name: 'medium', width: 1100, height: 760 },
      { name: 'narrow', width: 800, height: 600 }, { name: 'zoom-200', width: 640, height: 450 }]) {
      for (const scenario of ['location', 'collision', 'preview', 'location-scrolled']) {
        const page = await browser.newPage({ viewport: { width: viewport.width, height: viewport.height } });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.addInitScript(fixture, scenario);
        await page.goto(pathToFileURL(path.join(out, 'index.html')).href);
        await page.locator('.output-save-card').waitFor();
        // A growing composer is part of the original overlap trigger.
        await page.getByRole('textbox', { name: '消息内容', exact: true }).fill('待发送草稿\n'.repeat(15));
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        if (scenario === 'location-scrolled') {
          await page.locator('.conversation').evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
          await page.getByRole('button', { name: '回到最新', exact: true }).waitFor();
        }
        const location = scenario.startsWith('location');
        const name = location ? '保存到桌面' : scenario === 'collision' ? '覆盖此文件…' : '确认覆盖';
        const button = page.getByRole('button', { name, exact: true });
        await button.scrollIntoViewIfNeeded();
        const observed = await geometry(page, button);
        const item = { viewport: viewport.name, scenario, geometry: observed, errors, interaction: false };
        results.cases.push(item);
        await page.screenshot({ path: path.join(resultDirectory, `${viewport.name}-${scenario}.png`) });
        if (observed.inViewport && observed.receivesPointer && observed.noOverlap) {
          try {
          await button.click({ timeout: 3000 });
          if (scenario !== 'preview') {
            const confirm = page.getByRole('button', { name: location ? '确认保存' : '确认覆盖', exact: true });
            await confirm.scrollIntoViewIfNeeded();
            item.confirmGeometry = await geometry(page, confirm);
            await confirm.focus();
            await page.keyboard.press('Enter');
          }
          const reveal = page.getByRole('button', { name: '在资源管理器中定位', exact: true });
          await reveal.click({ timeout: 3000 });
          item.actions = await page.evaluate(() => window.outputFixtureActions);
          item.interaction = item.actions.join(',') === (location ? 'desktop,approve,reveal' : scenario === 'collision' ? 'overwrite,approve,reveal' : 'approve,reveal');
          item.floatingRestored = await page.locator('.composer-wrap').evaluate(el => getComputedStyle(el).position === 'absolute');
          } catch (error) {
            item.interactionError = error.message;
            item.failedLayout = await page.evaluate(() => {
              const rect = selector => { const el = document.querySelector(selector); const r = el?.getBoundingClientRect();
                return el && { x: r.x, y: r.y, height: r.height, bottom: r.bottom, scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }; };
              return { conversation: rect('.conversation'), receipt: rect('.output-receipt'), composer: rect('.composer-wrap'),
                padding: getComputedStyle(document.querySelector('.conversation')).paddingBottom };
            });
            await page.screenshot({ path: path.join(resultDirectory, `${viewport.name}-${scenario}-failed.png`) });
          }
        }
        item.passed = observed.inViewport && observed.receivesPointer && observed.noOverlap && observed.noPageOverflow
          && (!item.confirmGeometry || (item.confirmGeometry.inViewport && item.confirmGeometry.receivesPointer && item.confirmGeometry.noOverlap))
          && item.interaction && item.floatingRestored && errors.length === 0;
        await page.close();
      }
    }
  } finally {
    await browser.close();
    results.passed = results.cases.length === 16 && results.cases.every(item => item.passed);
    fs.writeFileSync(path.join(resultDirectory, 'results.json'), JSON.stringify(results, null, 2) + '\n');
  }
  console.log(JSON.stringify({ passed: results.passed, cases: results.cases.length,
    failed: results.cases.filter(item => !item.passed).map(item => ({ viewport: item.viewport, scenario: item.scenario, hitClass: item.geometry.hitClass, pointer: item.geometry.receivesPointer, noOverlap: item.geometry.noOverlap })) }));
  process.exitCode = results.passed ? 0 : 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
