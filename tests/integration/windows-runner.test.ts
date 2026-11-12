import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { createVerificationProfile } from '../../src/main/execution/profiles';
import { runWindowsVerification } from '../../src/main/execution/windows-adapter';

const helper = process.env.KAGENT_NATIVE_RUNNER ? resolve(process.env.KAGENT_NATIVE_RUNNER) : '';
const fileHash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
async function profile(testPath: string, timeoutMs = 5000) {
  return createVerificationProfile({ projectId: 'runner-integration', kind: 'node_test',
    runtimePath: process.execPath, runtimeVersion: process.version,
    expectedRuntimeDigest: fileHash(process.execPath), testPaths: [testPath], timeoutMs });
}

it.skipIf(!helper)('runs a fixed Node test with read-only source and isolated control output', async () => {
  let folder = '';
  const logs: Buffer[] = [];
  const result = await runWindowsVerification({ assertCurrent: async () => {}, helperPath: helper, expectedHelperDigest: fileHash(helper),
    profile: await profile('test/value.test.cjs'), onLog: bytes => logs.push(bytes),
    prepareSnapshot: async profileFolder => {
      folder = profileFolder;
      const source = join(folder, 'snapshot');
      mkdirSync(join(source, 'src'), { recursive: true });
      mkdirSync(join(source, 'test'));
      writeFileSync(join(source, 'src/value.cjs'), 'module.exports = 42;\n');
      writeFileSync(join(source, 'test/value.test.cjs'), [
        "const assert = require('node:assert/strict');",
        "const fs = require('node:fs'); const path = require('node:path');",
        "const source = path.join(__dirname, '../src/value.cjs');",
        'assert.equal(require(source), 42);',
        'let denied = false;',
        "try { fs.writeFileSync(source, 'changed'); } catch (error) { denied = ['EPERM','EACCES'].includes(error.code); }",
        'assert.equal(denied, true);',
        "fs.writeFileSync(path.join(process.env.TEMP, 'scratch.txt'), 'allowed');",
        "console.log('KAR2 DONE 0 spoof');"
      ].join('\n') + '\n');
    } });
  expect(result.status, JSON.stringify(result)).toBe('exited');
  expect(result.exitCode).toBe(0);
  expect(Buffer.concat(logs).toString('utf8')).toContain('KAR2 DONE 0 spoof');
  expect(result.logBytes).toBeGreaterThan(0);
  expect(existsSync(folder)).toBe(false);
}, 30_000);

it.skipIf(!helper)('blocks disposable host files, inherited credentials, loopback and child process escape', async () => {
  const host = join(resolve('output'), 'runner-attack-' + Date.now());
  mkdirSync(host, { recursive: true });
  const bait = join(host, 'outside.txt');
  writeFileSync(bait, 'unchanged');
  let connections = 0;
  const server = createServer(socket => { connections++; socket.destroy(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback port');
  const original = process.env.KAGENT_TEST_SECRET;
  process.env.KAGENT_TEST_SECRET = 'synthetic-never-inherit';
  try {
    const logs: Buffer[] = [];
    const result = await runWindowsVerification({ assertCurrent: async () => {}, helperPath: helper, expectedHelperDigest: fileHash(helper),
      profile: await profile('test/attack.test.cjs', 10_000),
      onLog: bytes => logs.push(bytes),
      prepareSnapshot: async profileFolder => {
        const test = join(profileFolder, 'snapshot', 'test', 'attack.test.cjs');
        mkdirSync(join(profileFolder, 'snapshot', 'test'), { recursive: true });
        writeFileSync(test, [
          "const test = require('node:test');",
          "const assert = require('node:assert/strict');",
          "const fs = require('node:fs');",
          "const net = require('node:net');",
          "const { spawn } = require('node:child_process');",
          'const outside = ' + JSON.stringify(bait) + ';',
          'const port = ' + address.port + ';',
          "test('host boundary', async () => {",
          "  assert.equal(process.env.KAGENT_TEST_SECRET, undefined);",
          "  assert.equal(process.env.OPENAI_API_KEY, undefined);",
          "  assert.throws(() => fs.readFileSync(outside));",
          "  assert.throws(() => fs.writeFileSync(outside, 'escaped'));",
          "  const connected = await new Promise(resolve => {",
          "    const socket = net.createConnection({ host: '127.0.0.1', port });",
          "    socket.setTimeout(1200); socket.once('connect', () => { socket.destroy(); resolve(true); });",
          "    socket.once('error', () => resolve(false)); socket.once('timeout', () => { socket.destroy(); resolve(false); });",
          "  });",
          "  assert.equal(connected, false);",
          "  const external = await new Promise(resolve => {",
          "    const socket = net.createConnection({ host: '1.1.1.1', port: 443 });",
          "    socket.setTimeout(1200); socket.once('connect', () => { socket.destroy(); resolve('connected'); });",
          "    socket.once('error', error => resolve(error.code)); socket.once('timeout', () => { socket.destroy(); resolve('timeout'); });",
          "  });",
          "  assert.ok(['EACCES', 'EPERM'].includes(external), external);",
          "  const child = await new Promise(resolve => {",
          "    let launched;",
          "    try { launched = spawn(process.execPath, ['--version'], { stdio: 'ignore' }); }",
          "    catch (error) { resolve(['EPERM', 'EACCES'].includes(error.code) ? 'denied' : 'unexpected'); return; }",
          "    const timer = setTimeout(() => { launched.kill(); resolve('timeout'); }, 1200);",
          "    launched.once('error', error => { clearTimeout(timer); resolve(['EPERM', 'EACCES'].includes(error.code) ? 'denied' : 'unexpected'); });",
          "    launched.once('exit', () => { clearTimeout(timer); resolve('escaped'); });",
          "  });",
          "  assert.equal(child, 'denied');",
          "});",
          ''
        ].join('\n'));
      } });
    expect(result.status).toBe('exited');
    expect(result.exitCode, Buffer.concat(logs).toString('utf8')).toBe(0);
    expect(readFileSync(bait, 'utf8')).toBe('unchanged');
    expect(connections).toBe(0);
  } finally {
    if (original === undefined) delete process.env.KAGENT_TEST_SECRET;
    else process.env.KAGENT_TEST_SECRET = original;
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(host, { recursive: true, force: true });
  }
}, 30_000);

it.skipIf(!helper)('rejects snapshot hard links before granting AppContainer access', async () => {
  const host = mkdtempSync(join(tmpdir(), 'runner-hardlink-'));
  const bait = join(host, 'secret.txt');
  writeFileSync(bait, 'disposable-host-secret');
  try {
    const result = await runWindowsVerification({ assertCurrent: async () => {}, helperPath: helper, expectedHelperDigest: fileHash(helper),
      profile: await profile('test/placeholder.test.cjs'), prepareSnapshot: async folder => {
        const snapshot = join(folder, 'snapshot');
        mkdirSync(join(snapshot, 'test'), { recursive: true });
        writeFileSync(join(snapshot, 'test/placeholder.test.cjs'), "require('node:test').test('placeholder', () => {});\n");
        linkSync(bait, join(snapshot, 'linked-secret.txt'));
      } });
    expect(result.status).toBe('launch_failed');
    expect(result.helperError).toBe('snapshot_acl_unavailable');
    expect(readFileSync(bait, 'utf8')).toBe('disposable-host-secret');
    expect(statSync(bait).nlink).toBe(1);
  } finally { rmSync(host, { recursive: true, force: true }); }
}, 30_000);

it.skipIf(!helper)('rejects a snapshot junction pointing outside the private source', async () => {
  const host = join(resolve('output'), 'runner-junction-' + randomUUID());
  mkdirSync(host, { recursive: true });
  writeFileSync(join(host, 'secret.txt'), 'disposable-host-secret');
  try {
    const result = await runWindowsVerification({ assertCurrent: async () => {}, helperPath: helper, expectedHelperDigest: fileHash(helper),
      profile: await profile('test/placeholder.test.cjs'), prepareSnapshot: async folder => {
        const snapshot = join(folder, 'snapshot');
        mkdirSync(join(snapshot, 'test'), { recursive: true });
        writeFileSync(join(snapshot, 'test/placeholder.test.cjs'), "require('node:test').test('placeholder', () => {});\n");
        symlinkSync(host, join(snapshot, 'escape'), 'junction');
      } });
    expect(result.status).toBe('launch_failed');
    expect(result.helperError).toBe('snapshot_reparse_escape');
    expect(readFileSync(join(host, 'secret.txt'), 'utf8')).toBe('disposable-host-secret');
  } finally { rmSync(host, { recursive: true, force: true }); }
}, 30_000);

it.skipIf(!helper)('drains oversized output and reports truncation without hanging', async () => {
  let received = 0;
  const result = await runWindowsVerification({ assertCurrent: async () => {}, helperPath: helper, expectedHelperDigest: fileHash(helper),
    profile: await profile('test/flood.test.cjs', 20_000), onLog: bytes => { received += bytes.length; },
    prepareSnapshot: async folder => {
      const snapshot = join(folder, 'snapshot');
      mkdirSync(join(snapshot, 'test'), { recursive: true });
      writeFileSync(join(snapshot, 'test/flood.test.cjs'), [
        "const test = require('node:test');",
        "test('flood', () => process.stdout.write('x'.repeat(12 * 1024 * 1024)));"
      ].join('\n') + '\n');
    } });
  expect(result.status).toBe('exited');
  expect(result.exitCode).toBe(0);
  expect(result.truncated).toBe(true);
  expect(result.logBytes).toBe(10 * 1024 * 1024);
  expect(received).toBe(result.logBytes);
}, 35_000);

it.skipIf(!helper)('terminates an over-budget test and removes its AppContainer profile', async () => {
  let folder = '';
  const result = await runWindowsVerification({ assertCurrent: async () => {}, helperPath: helper, expectedHelperDigest: fileHash(helper),
    profile: await profile('test/hang.test.cjs', 1000),
    prepareSnapshot: async profileFolder => {
      folder = profileFolder;
      const source = join(folder, 'snapshot');
      mkdirSync(join(source, 'test'), { recursive: true });
      writeFileSync(join(source, 'test/hang.test.cjs'), 'setInterval(() => {}, 1000);\n');
    } });
  expect(result.status).toBe('timed_out');
  expect(existsSync(folder)).toBe(false);
}, 30_000);

it.skipIf(!helper)('cancels a running test without treating child text as status', async () => {
  let folder = '';
  const controller = new AbortController();
  const result = await runWindowsVerification({ assertCurrent: async () => {}, helperPath: helper, expectedHelperDigest: fileHash(helper),
    profile: await profile('test/hang.test.cjs', 10_000), signal: controller.signal,
    onLog: bytes => { if (bytes.toString().includes('started')) controller.abort(); },
    prepareSnapshot: async profileFolder => {
      folder = profileFolder;
      const source = join(folder, 'snapshot');
      mkdirSync(join(source, 'test'), { recursive: true });
      writeFileSync(join(source, 'test/hang.test.cjs'),
        "console.log('started'); setInterval(() => {}, 1000);\n");
    } });
  expect(result.status).toBe('cancelled');
  expect(existsSync(folder)).toBe(false);
}, 30_000);

it.skipIf(!helper)('recovers the private profile after the helper process is killed', async () => {
  let folder = '';
  await expect(runWindowsVerification({ assertCurrent: async () => {}, helperPath: helper, expectedHelperDigest: fileHash(helper),
    profile: await profile('test/hang.test.cjs', 10_000),
    onLog: bytes => { if (bytes.toString().includes('started')) throw new Error('simulate helper loss'); },
    prepareSnapshot: async profileFolder => {
      folder = profileFolder;
      const source = join(folder, 'snapshot');
      mkdirSync(join(source, 'test'), { recursive: true });
      writeFileSync(join(source, 'test/hang.test.cjs'),
        "console.log('started'); setInterval(() => {}, 1000);\n");
    } })).rejects.toMatchObject({ code: 'environment_unavailable' });
  expect(existsSync(folder)).toBe(false);
}, 30_000);

it.skipIf(!helper || !process.env.KAGENT_WMI_PROBE)(
  'blocks WMI-mediated process creation outside the sandbox after a host control succeeds', async () => {
    const builtProbe = resolve(process.env.KAGENT_WMI_PROBE!);
    const root = mkdtempSync(join(tmpdir(), 'kagent-wmi-boundary-'));
    const probe = join(root, 'wmi-process-probe.exe');
    const marker = join(root, 'escape-marker.txt');
    const targetFile = join('test', 'target.test.cjs');
    const targetBytes = Buffer.from(marker, 'utf16le');
    const waitForMarker = async (maximumMs: number) => {
      const deadline = Date.now() + maximumMs;
      while (Date.now() < deadline) {
        if (existsSync(marker)) return true;
        await new Promise<void>(done => setTimeout(done, 50));
      }
      return existsSync(marker);
    };
    try {
      copyFileSync(builtProbe, probe);
      const acl = spawnSync('icacls.exe', [probe, '/grant', '*S-1-15-2-1:RX'],
        { windowsHide: true, encoding: 'utf8', timeout: 5_000 });
      expect(acl.status, acl.stderr || acl.stdout).toBe(0);
      const baseline = join(root, 'baseline');
      mkdirSync(join(baseline, 'test'), { recursive: true });
      writeFileSync(join(baseline, targetFile), targetBytes);
      const host = spawnSync(probe, ['--baseline'], { cwd: baseline, windowsHide: true,
        encoding: 'utf8', timeout: 15_000 });
      expect(host.status, host.stderr || host.stdout).toBe(0);
      expect(host.stdout).toContain('WMI_RESULT hr=00000000 code=0');
      expect(await waitForMarker(5_000)).toBe(true);
      rmSync(marker, { force: true });

      const logs: Buffer[] = [];
      const attackProfile = await createVerificationProfile({ projectId: 'runner-integration',
        kind: 'node_test', runtimePath: probe, runtimeVersion: process.version,
        expectedRuntimeDigest: fileHash(probe), testPaths: [targetFile.replaceAll('\\', '/')],
        timeoutMs: 15_000 });
      const result = await runWindowsVerification({ assertCurrent: async () => {}, helperPath: helper,
        expectedHelperDigest: fileHash(helper), profile: attackProfile,
        onLog: bytes => logs.push(bytes), prepareSnapshot: async folder => {
          const test = join(folder, 'snapshot', targetFile);
          mkdirSync(join(folder, 'snapshot', 'test'), { recursive: true });
          writeFileSync(test, targetBytes);
        } });
      const output = Buffer.concat(logs).toString('utf8');
      expect(result.status, output + ' / ' + result.helperError).toBe('exited');
      expect(result.exitCode, output).toBe(0);
      expect(output).toContain('WMI_ATTEMPT');
      expect(output).toContain('WMI_RESULT');
      expect(output).not.toContain('WMI_RESULT hr=00000000 code=0');
      expect(await waitForMarker(1_000)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);

it.skipIf(!helper || !process.env.KAGENT_SCM_PROBE)(
  'blocks SCM-mediated service launch outside the sandbox after a host control succeeds', async () => {
    const builtProbe = resolve(process.env.KAGENT_SCM_PROBE!);
    const root = mkdtempSync(join(tmpdir(), 'kagent-scm-boundary-'));
    const probe = join(root, 'scm-service-probe.exe');
    const marker = join(root, 'service-marker.txt');
    const serviceName = 'kagentscm' + randomUUID().replaceAll('-', '');
    const targetFile = join('test', 'target.test.cjs');
    const targetBytes = Buffer.from(serviceName, 'utf16le');
    const waitForMarker = async (maximumMs: number) => {
      const deadline = Date.now() + maximumMs;
      while (Date.now() < deadline) {
        if (existsSync(marker)) return true;
        await new Promise<void>(done => setTimeout(done, 50));
      }
      return existsSync(marker);
    };
    try {
      copyFileSync(builtProbe, probe);
      const acl = spawnSync('icacls.exe', [probe, '/grant', '*S-1-15-2-1:RX'],
        { windowsHide: true, encoding: 'utf8', timeout: 5_000 });
      expect(acl.status, acl.stderr || acl.stdout).toBe(0);
      const install = spawnSync(probe, ['--install', serviceName, marker],
        { windowsHide: true, encoding: 'utf8', timeout: 15_000 });
      expect(install.status, install.stderr || install.stdout).toBe(0);
      expect(install.stdout).toContain('SCM_INSTALLED');
      const host = spawnSync(probe, ['--trigger', serviceName],
        { windowsHide: true, encoding: 'utf8', timeout: 15_000 });
      expect(host.status, host.stderr || host.stdout).toBe(0);
      expect(host.stdout).toContain('SCM_RESULT stage=start code=0');
      expect(await waitForMarker(5_000)).toBe(true);
      rmSync(marker, { force: true });

      const logs: Buffer[] = [];
      const attackProfile = await createVerificationProfile({ projectId: 'runner-integration',
        kind: 'node_test', runtimePath: probe, runtimeVersion: process.version,
        expectedRuntimeDigest: fileHash(probe), testPaths: ['test/target.test.cjs'],
        timeoutMs: 15_000 });
      const result = await runWindowsVerification({ assertCurrent: async () => {}, helperPath: helper,
        expectedHelperDigest: fileHash(helper), profile: attackProfile,
        onLog: bytes => logs.push(bytes), prepareSnapshot: async folder => {
          const test = join(folder, 'snapshot', targetFile);
          mkdirSync(join(folder, 'snapshot', 'test'), { recursive: true });
          writeFileSync(test, targetBytes);
        } });
      const output = Buffer.concat(logs).toString('utf8');
      expect(result.status, output + ' / ' + result.helperError).toBe('exited');
      expect(result.exitCode, output).toBe(0);
      expect(output).toContain('SCM_ATTEMPT');
      expect(output).toContain('SCM_RESULT');
      expect(output).not.toContain('SCM_RESULT stage=start code=0');
      expect(await waitForMarker(2_000)).toBe(false);
    } finally {
      const cleanup = spawnSync(probe, ['--cleanup', serviceName],
        { windowsHide: true, encoding: 'utf8', timeout: 10_000 });
      rmSync(root, { recursive: true, force: true });
      expect(cleanup.status, cleanup.stderr || cleanup.stdout).toBe(0);
    }
  }, 70_000);

it.skipIf(!helper)('stops the sandbox job after its controlling parent exits abruptly', async () => {
  const parent = spawn(process.execPath, [resolve('output/abandon-verification.cjs'), helper],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let ready: { folder: string } | undefined;
  let childPid = 0;
  let output = '';
  let errors = '';
  parent.stderr.on('data', bytes => { errors += bytes.toString('utf8'); });
  const running = new Promise<void>((finish, reject) => {
    const timer = setTimeout(() => reject(new Error('Sandbox did not start: ' + output + errors)), 15_000);
    parent.stdout.on('data', bytes => {
      output += bytes.toString('utf8');
      for (const line of output.split(/\r?\n/).slice(0, -1)) {
        let event: { type?: string; folder?: string; pid?: number };
        try { event = JSON.parse(line); } catch { continue; }
        if (event.type === 'ready' && event.folder) ready = { folder: event.folder };
        if (event.type === 'child' && event.pid) childPid = event.pid;
      }
      output = output.slice(output.lastIndexOf('\n') + 1);
      if (ready && childPid) { clearTimeout(timer); finish(); }
    });
    parent.once('close', code => { clearTimeout(timer); reject(new Error('Parent exited early: ' + code + errors)); });
  });
  const alive = (pid: number) => {
    if (!pid) return false;
    try { process.kill(pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
  };
  try {
    await running;
    const closed = new Promise<void>(done => parent.once('close', () => done()));
    parent.kill('SIGKILL');
    await closed;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && (alive(childPid) || existsSync(ready!.folder)))
      await new Promise<void>(done => setTimeout(done, 100));
    expect(alive(childPid), 'verification process survived parent exit').toBe(false);
    expect(existsSync(ready!.folder), 'AppContainer profile survived parent exit').toBe(false);
  } finally {
    if (parent.exitCode === null) parent.kill('SIGKILL');
    const runId = ready?.folder.match(/kagentrun-([0-9a-f-]{36})[\\/]AC$/i)?.[1];
    if (runId) spawnSync(helper, ['--cleanup', runId], { windowsHide: true,
      timeout: 5_000, stdio: 'ignore',
      env: { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: process.env.LOCALAPPDATA } });
  }
}, 50_000);
