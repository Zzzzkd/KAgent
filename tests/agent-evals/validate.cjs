const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { manifest, materialize } = require('./materialize.cjs');

if (manifest.cases.length !== 12 || new Set(manifest.cases.map(item => item.id)).size !== 12) {
  throw new Error('The phase-two evaluation must have 12 uniquely identified cases.');
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kagent-agent-evals-'));
try {
  for (const testCase of manifest.cases) {
    if (testCase.entry !== 'src/solution.cjs' || !testCase.assertions.length) throw new Error('Invalid fixture ' + testCase.id);
    const before = materialize(testCase.id, path.join(temp, testCase.id + '-before'));
    const reference = materialize(testCase.id, path.join(temp, testCase.id + '-reference'), true);
    const run = cwd => spawnSync(process.execPath, ['--test', 'test/solution.test.cjs'], {
      cwd, encoding: 'utf8', timeout: 10000, windowsHide: true
    });
    const initial = run(before);
    const corrected = run(reference);
    if (initial.status === 0 || corrected.status !== 0 || initial.error || corrected.error) {
      throw new Error(testCase.id + ' fixture validation failed. Initial=' + initial.status +
        ' reference=' + corrected.status + '\n' + (initial.stderr || '') + '\n' + (corrected.stderr || ''));
    }
    if (testCase.padding_bytes && fs.statSync(path.join(before, testCase.entry)).size <= 8192) {
      throw new Error(testCase.id + ' was intended to exceed the full-file proposal limit.');
    }
    process.stdout.write(testCase.id + ' initial=failed reference=passed\n');
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
