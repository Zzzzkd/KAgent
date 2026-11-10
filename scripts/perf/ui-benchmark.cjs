const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '../..');
const resultDirectory = path.resolve(process.env.KAGENT_PERF_OUTPUT || path.join(root, 'output', 'perf-' + new Date().toISOString().slice(0, 10)));
const out = path.join(resultDirectory, 'fixture');
const resultFile = 'ui-benchmark-results.json';
fs.mkdirSync(out, { recursive: true });
const requireProject = createRequire(path.join(root, 'package.json'));
const requireVite = createRequire(requireProject.resolve('vite'));
const esbuild = requireVite('esbuild');
esbuild.buildSync({ entryPoints: [path.join(root, 'src/renderer/src/main.tsx')], bundle: true, minify: true, format: 'iife', platform: 'browser', outfile: path.join(out, 'app.js'), loader: { '.png': 'file', '.svg': 'file', '.ico': 'file', '.woff': 'file', '.woff2': 'file' }, define: { 'process.env.NODE_ENV': '"production"' } });
fs.writeFileSync(path.join(out, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="app.css"></head><body><div id="root"></div><script src="app.js"></script></body></html>');
const { chromium } = require(process.env.KAGENT_PLAYWRIGHT_MODULE || 'playwright');
const fixture = (count) => {
  const histories = { a: Array.from({ length: count }, (_, i) => ({ id: `m${i}`, sessionId: 'a', role: i % 2 ? 'assistant' : 'user', content: `history ${i} ` + 'plain text '.repeat(55), createdAt: '' })), b: [] };
  const sessions = ['a', 'b'].map(id => ({ id, title: `Session ${id}`, workspace: '', mode: 'chat', createdAt: '', updatedAt: '' }));
  const listeners = new Set();
  window.__audit = { request: null, emit(event) { for (const fn of listeners) fn({ sessionId: 'a', requestId: this.request?.requestId, ...event }); }, histories, reads: { sessions: 0, messages: 0, audit: 0 }, longs: [] };
  new PerformanceObserver(list => window.__audit.longs.push(...list.getEntries().map(e => ({ start: e.startTime, duration: e.duration })))).observe({ type: 'longtask', buffered: true });
  window.kagent = {
    listSessions: async () => { window.__audit.reads.sessions++; return sessions; }, createSession: async () => sessions[0],
    listMessages: async id => { window.__audit.reads.messages++; return histories[id].slice(); },
    listAudit: async () => { window.__audit.reads.audit++; return { toolCalls: [], approvals: [] }; },
    takeAuditInvalidations: async () => ({ sessionIds: [], all: false }),
    listModels: async () => ({ profiles: [{ id: 'mock-profile', name: 'Mock', baseURL: 'https://mock.example/v1', model: 'mock-model', hasApiKey: true, keyStatus: 'available' }], defaultProfileId: 'mock-profile', storageMode: 'memory-only', configStatus: 'valid' }),
    sendMessage: async input => { window.__audit.request = input; histories[input.sessionId].push({ id: 'new-user', sessionId: input.sessionId, content: input.content, role: 'user', createdAt: '' }); if (window.__audit.titleOnSend) sessions.find(s => s.id === input.sessionId).title = input.content; window.__audit.emit({ type: 'message_saved', messageId: 'new-user' }); },
    stopTask: async () => {}, onEvent: fn => { listeners.add(fn); return () => listeners.delete(fn); }
  };
};
function stats(values) { const sorted = values.slice().sort((a,b) => a-b); return { count: values.length, median: sorted[Math.floor(sorted.length * .5)], p95: sorted[Math.floor(sorted.length * .95)], max: sorted[sorted.length-1] }; }
(async () => {
  const browser = await chromium.launch({ ...(process.env.KAGENT_BROWSER_EXECUTABLE ? { executablePath: process.env.KAGENT_BROWSER_EXECUTABLE } : {}), headless: true });
  const results = { environment: { browser: browser.version(), viewport: '1280x900', source: 'current renderer source, production bundle, mock bridge, no backend/model', date: new Date().toISOString(), runtime: process.versions, platform: process.platform, os: require('node:os').release(), cpu: require('node:os').cpus()[0]?.model, memoryBytes: require('node:os').totalmem(), markdown: true }, cases: [], approvalCases: [] };
  try {
    for (const count of [20, 200, 1000]) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.addInitScript(fixture, count);
      const errors = []; page.on('pageerror', e => errors.push(e.message));
      await page.goto(pathToFileURL(path.join(out, 'index.html')).href);
      await page.waitForFunction(n => document.querySelectorAll('.message').length === n, count);
      await page.getByLabel('消息内容').fill('new user question');
      await page.waitForFunction(() => !document.querySelector('.composer-readiness'));
      await page.getByLabel('发送消息', { exact: true }).click();
      await page.waitForFunction(() => window.__audit.request !== null);
      const afterSend = await page.evaluate(() => ({ userVisible: [...document.querySelectorAll('.message.user')].some(el => el.textContent.includes('new user question')), scrollTop: document.querySelector('.conversation').scrollTop, scrollHeight: document.querySelector('.conversation').scrollHeight }));
      await page.evaluate(() => window.__audit.emit({ type: 'text', text: 'ALPHA' }));
      await page.getByRole('button', { name: 'Session b', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('.session-item.selected').textContent.includes('Session b'));
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.evaluate(() => window.__audit.emit({ type: 'text', text: 'MIDDLE' }));
      await page.getByRole('button', { name: 'Session a', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('.session-item.selected').textContent.includes('Session a'));
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.evaluate(() => window.__audit.emit({ type: 'text', text: 'OMEGA' }));
      await page.waitForFunction(() => document.querySelector('.message:last-of-type').textContent.includes('OMEGA'));
      const switched = await page.locator('.message:last-of-type .message-content').textContent();
      const perf = await page.evaluate(async () => {
        const values = [];
        window.__audit.longs = [];
        const target = document.querySelector('.message:last-of-type .message-content');
        const el = document.querySelector('.conversation'); el.scrollTop = el.scrollHeight;
        const beforeScroll = { top: el.scrollTop, height: el.scrollHeight, viewport: el.clientHeight };
        for (let i = 0; i < 80; i++) {
          await new Promise(resolve => {
            const start = performance.now();
            const observer = new MutationObserver(() => { values.push(performance.now() - start); observer.disconnect(); requestAnimationFrame(resolve); });
            observer.observe(target, { characterData: true, subtree: true, childList: true });
            window.__audit.emit({ type: 'text', text: ' incremental text\n' });
          });
        }
        return { values, longs: window.__audit.longs.slice(), domNodes: document.querySelectorAll('*').length, afterScroll: { top: el.scrollTop, height: el.scrollHeight, viewport: el.clientHeight, bottomGap: el.scrollHeight - el.scrollTop - el.clientHeight }, beforeScroll, reads: window.__audit.reads };
      });
      results.cases.push({ historyMessages: count, afterSend, switchedText: switched, eventToDOMMilliseconds: stats(perf.values), ...Object.fromEntries(Object.entries(perf).filter(([k]) => k !== 'values')), errors });
      await page.close();
    }
    for (const mode of ['ordinary', 'invisible-controls']) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.addInitScript(fixture, 20);
      await page.goto(pathToFileURL(path.join(out, 'index.html')).href);
      await page.waitForFunction(() => document.querySelectorAll('.message').length === 20);
      await page.getByLabel('消息内容').fill('new user question');
      await page.waitForFunction(() => !document.querySelector('.composer-readiness'));
      await page.getByLabel('发送消息', { exact: true }).click();
      await page.waitForFunction(() => window.__audit.request !== null);
      const perf = await page.evaluate(async mode => {
        const before = mode === 'ordinary' ? 'code line content\n'.repeat(50000) : '\u00ad'.repeat(450000);
        const proposal = { id: 'proposal', operation: 'modify', relativePath: 'test.txt', description: 'replace content', diff: { before, after: 'short replacement' } };
        const start = performance.now();
        await new Promise(resolve => {
          const observer = new MutationObserver(() => { if (document.querySelector('.approval')) { observer.disconnect(); requestAnimationFrame(resolve); } });
          observer.observe(document.getElementById('root'), { childList: true, subtree: true });
          window.__audit.emit({ type: 'approval', proposal });
        });
        const initialMilliseconds = performance.now() - start;
        const typingValues = [];
        window.__audit.longs = [];
        const typingStart = performance.now();
        for (let i = 0; i < 60; i++) {
          await new Promise(resolve => {
            const target = document.querySelector('textarea');
            const start = performance.now();
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(target, 'draft ' + i);
            target.dispatchEvent(new Event('input', { bubbles: true }));
            requestAnimationFrame(() => { typingValues.push(performance.now() - start); resolve(); });
          });
        }
        const hiddenDetails = { toggleAvailable: !!document.querySelector('[data-original-toggle]'), hiddenOriginalCharacters: document.querySelector('.diff-original')?.textContent.length ?? 0 };
        const expandStart = performance.now();
        const toggle = document.querySelector('[data-original-toggle]');
        if (toggle) toggle.click();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const expansionMilliseconds = performance.now() - expandStart;
        const expandedOriginalCharacters = [...document.querySelectorAll('.diff-original')].reduce((sum, el) => sum + el.textContent.length, 0);
        const approvalButton = document.querySelector('.approval-actions .primary').getBoundingClientRect();
        const composer = document.querySelector('.composer').getBoundingClientRect();
        // PerformanceObserver can deliver the initial approval render after typing
        // starts. Attribute tasks by their start time, not callback delivery order.
        const longTasks = window.__audit.longs.slice();
        return { mode, beforeBytes: new TextEncoder().encode(before).length, ...hiddenDetails, expandedOriginalCharacters, expansionMilliseconds, initialMilliseconds, typingValues, longTasks, initialLongTasks: longTasks.filter(task => task.start < typingStart), typingLongTasks: longTasks.filter(task => task.start >= typingStart && task.start < expandStart), expansionLongTasks: longTasks.filter(task => task.start >= expandStart), expandedLayout: { viewport: innerHeight, approvalButtonTop: approvalButton.top, approvalButtonBottom: approvalButton.bottom, composerTop: composer.top, composerBottom: composer.bottom, documentScrollHeight: document.documentElement.scrollHeight } };
      }, mode);
      results.approvalCases.push({ ...Object.fromEntries(Object.entries(perf).filter(([k]) => k !== 'typingValues')), typingEventToFrameMilliseconds: stats(perf.typingValues) });
      await page.close();
    }
    const titlePage = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await titlePage.addInitScript(fixture, 0);
    await titlePage.goto(pathToFileURL(path.join(out, 'index.html')).href);
    await titlePage.waitForFunction(() => document.querySelector('.session-item.selected'));
    await titlePage.evaluate(() => { window.__audit.titleOnSend = true; });
    await titlePage.getByLabel('消息内容').fill('首条消息生成标题');
    await titlePage.waitForFunction(() => !document.querySelector('.composer-readiness'));
    await titlePage.getByLabel('发送消息', { exact: true }).click();
    await titlePage.waitForFunction(() => document.querySelector('.session-item.selected')?.textContent.includes('首条消息生成标题'));
    results.sessionTitle = { updatedAfterMessageSaved: true, text: await titlePage.locator('.session-item.selected').textContent() };
    await titlePage.close();
  } finally { await browser.close(); }
  const crypto = require('node:crypto');
  const files = [];
  function walk(directory) { for (const item of fs.readdirSync(directory, { withFileTypes: true })) { const file = path.join(directory, item.name); if (item.isDirectory()) walk(file); else files.push(file); } }
  walk(path.join(root, 'src'));
  files.push(path.join(root, 'package.json'), path.join(root, 'pnpm-lock.yaml'), __filename);
  results.sourceManifest = Object.fromEntries(files.sort().map(file => [path.relative(root, file).split(path.sep).join('/'), crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')]));
  const checks = [];
  checks.push({ name: 'session title refresh after message_saved', pass: results.sessionTitle.updatedAfterMessageSaved });
  for (const item of results.cases) {
    checks.push({ name: `user visible ${item.historyMessages}`, pass: item.afterSend.userVisible === true });
    checks.push({ name: `session routing ${item.historyMessages}`, pass: item.switchedText === 'ALPHAMIDDLEOMEGA' });
    checks.push({ name: `page errors ${item.historyMessages}`, pass: item.errors.length === 0 });
    if (item.historyMessages === 1000) {
      checks.push({ name: '1000 history p95 <=16ms', pass: item.eventToDOMMilliseconds.p95 <= 16 });
      checks.push({ name: '1000 history no long task >50ms', pass: item.longs.every(task => task.duration <= 50) });
    }
  }
  for (const item of results.approvalCases) {
    checks.push({ name: `approval input p95 <=50ms ${item.mode}`, pass: item.typingEventToFrameMilliseconds.p95 <= 50 });
    checks.push({ name: `approval no typing task >100ms ${item.mode}`, pass: item.typingLongTasks.every(task => task.duration <= 100) });
  }
  results.checks = checks;
  process.exitCode = checks.every(check => check.pass) ? 0 : 1;
  fs.writeFileSync(path.join(resultDirectory, resultFile), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
})().catch(e => { console.error(e); process.exitCode = 1; });

