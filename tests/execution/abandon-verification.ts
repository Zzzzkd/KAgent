// Test-only entry bundled to CJS so a separate Node process exercises the real adapter.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createVerificationProfile } from '../../src/main/execution/profiles';
import { runWindowsVerification } from '../../src/main/execution/windows-adapter';

const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

async function main(): Promise<void> {
  const helperPath = process.argv[2];
  if (!helperPath) throw new Error('Helper path required');
  const profile = await createVerificationProfile({ projectId: 'parent-loss-probe',
    kind: 'node_test', runtimePath: process.execPath, runtimeVersion: process.version,
    expectedRuntimeDigest: digest(process.execPath), testPaths: ['test/hang.test.cjs'],
    timeoutMs: 30_000 });
  let logs = '';
  let reportedChild = false;
  const result = await runWindowsVerification({ assertCurrent: async () => {}, helperPath, expectedHelperDigest: digest(helperPath),
    profile, prepareSnapshot: async folder => {
      const testRoot = join(folder, 'snapshot', 'test');
      mkdirSync(testRoot, { recursive: true });
      writeFileSync(join(testRoot, 'hang.test.cjs'),
        "require('node:test').test('hang', () => { console.log('CHILD_STARTED ' + process.pid); return new Promise(() => {}); });\n");
      process.stdout.write(JSON.stringify({ type: 'ready', folder }) + '\n');
    }, onLog: bytes => {
      logs = (logs + bytes.toString('utf8')).slice(-1024);
      const match = logs.match(/CHILD_STARTED (\d+)/);
      if (match && !reportedChild) {
        reportedChild = true;
        process.stdout.write(JSON.stringify({ type: 'child', pid: Number(match[1]) }) + '\n');
      }
    } });
  process.stdout.write(JSON.stringify({ type: 'done', status: result.status }) + '\n');
}

setTimeout(() => process.exit(3), 20_000).unref();
void main().catch(error => {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
