'use strict';
throw new Error('E2E disabled: user-data isolation is not verified. Do not run until isolation is proven.');
// Run with: set PLAYWRIGHT_CORE=<absolute playwright-core directory> && node tests/e2e/packaged.cjs
// Requires Python with cryptography. The app uses a child-only temporary CA, not disabled TLS validation.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const https = require('node:https');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { _electron: electron } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kagent-e2e-'));
const workspace = path.join(root, 'workspace'); fs.mkdirSync(workspace);
fs.mkdirSync(path.join(root, 'userData'));
const target = path.join(workspace, 'note.txt'); fs.writeFileSync(target, 'original');
let app, server;
(async () => {
  execFileSync(process.env.PYTHON || 'python', [path.join(__dirname, 'certificate.py'), root]);
  const calls = [];
  server = https.createServer({ key: fs.readFileSync(path.join(root, 'server-key.pem')), cert: fs.readFileSync(path.join(root, 'server.pem')) }, (req, res) => {
    const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
      try {
        assert.equal(req.method, 'POST'); assert.equal(req.url, '/chat/completions');
        assert.equal(req.headers.authorization, 'Bearer test-only-fake-key');
        const body = JSON.parse(Buffer.concat(chunks)); calls.push(body);
        const toolMessages = body.messages.filter(m => m.role === 'tool');
        let delta, reason;
        if (!body.tools) { delta = { content: 'OK' }; reason = 'stop'; }
        else if (toolMessages.length === 0) { delta = { tool_calls: [{ index: 0, id: 'read-id', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'note.txt' }) } }] }; reason = 'tool_calls'; }
        else if (toolMessages.length === 1) { assert.equal(JSON.parse(toolMessages[0].content).value, 'original'); delta = { tool_calls: [{ index: 0, id: 'change-id', type: 'function', function: { name: 'propose_file_change', arguments: JSON.stringify({ path: 'note.txt', operation: 'modify', content: 'updated', description: 'test change' }) } }] }; reason = 'tool_calls'; }
        else { delta = { content: 'Mock task completed.' }; reason = 'stop'; }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: reason }] }) + '\n\ndata: [DONE]\n\n');
      } catch (e) { console.error('Mock assertion:', e.message); res.writeHead(500); res.end(); }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env, APPDATA: path.join(root, 'userData'), LOCALAPPDATA: path.join(root, 'userData'), NODE_EXTRA_CA_CERTS: path.join(root, 'ca.pem') };
  delete env.NODE_OPTIONS; delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL; delete env.NODE_TLS_REJECT_UNAUTHORIZED;
  app = await electron.launch({ executablePath: path.resolve('dist/win-unpacked/KAgent.exe'), env, timeout: 30000 });
  const page = await app.firstWindow(); page.setDefaultTimeout(15000);
  await page.getByRole('button', { name: '设置' }).click();
  await page.getByRole('button', { name: '＋ 添加供应商' }).click();
  await page.getByLabel('配置名称').fill('Loopback Fixture');
  await page.getByLabel('模型名称').fill('mock-model');
  await page.getByLabel('API 地址').fill(`https://127.0.0.1:${server.address().port}`);
  await page.getByLabel('API Key').fill('test-only-fake-key');
  await page.getByRole('button', { name: '保存配置' }).click();
  await page.getByText('模型配置已保存。').waitFor();
  await page.getByRole('button', { name: '更多操作' }).click();
  await page.getByRole('menuitem', { name: '测试此配置' }).click();
  await page.getByText('连接测试成功。').waitFor();
  await page.getByRole('button', { name: '返回工作区' }).click();
  await page.getByRole('button', { name: /新建会话/ }).click();
  try { await page.getByText(workspace, { exact: true }).first().waitFor(); } catch (e) { console.error('UI:', await page.locator('body').innerText()); throw e; }
  for (const approve of [false, true]) {
    await page.getByLabel('消息内容').fill(approve ? 'approve task' : 'reject task');
    await page.getByRole('button', { name: /发送/ }).click();
    const approval = page.getByRole('region', { name: '文件修改审批' });
    await approval.waitFor(); assert.equal(fs.readFileSync(target, 'utf8'), 'original');
    await approval.getByText('original', { exact: true }).waitFor();
    await approval.getByText('updated', { exact: true }).waitFor();
    await approval.getByRole('button', { name: approve ? '批准变更' : '拒绝' }).click();
    await page.getByText(approve ? /已批准并应用/ : /已拒绝/).waitFor();
    await page.getByText('Mock task completed.', { exact: true }).last().waitFor();
    assert.equal(fs.readFileSync(target, 'utf8'), approve ? 'updated' : 'original');
  }
  await page.reload();
  await page.getByText('reject task', { exact: true }).waitFor();
  await page.getByText('approve task', { exact: true }).waitFor();
  assert.ok(calls.length >= 7); console.log('PASS packaged UI, IPC, HTTPS mock, read, reject, approve and history');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => {
  if (app) await app.close().catch(() => {});
  if (server) await new Promise(resolve => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
});
