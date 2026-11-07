'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');

const reportPath = process.argv[2];
if (!reportPath) throw new Error('Usage: node scripts/assert-native-vitest.cjs <vitest JSON report>');
const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
const required = [
  'tests/integration/windows-runner.test.ts',
  'tests/integration/pnpm-import.test.ts',
  'tests/integration/verification-service.test.ts',
  'tests/integration/backend-verification.test.ts',
  'tests/unit/execution/product-verification.test.ts'
];
const suites = report.testResults || [];
for (const suffix of required) {
  const found = suites.filter(suite => suite.name?.replaceAll('\\', '/').endsWith(suffix));
  assert.equal(found.length, 1, 'Missing or duplicate native suite: ' + suffix);
  assert.equal(found[0].status, 'passed', 'Native suite failed: ' + suffix);
  assert.ok(found[0].assertionResults?.length > 0, 'Native suite empty: ' + suffix);
  assert.ok(found[0].assertionResults.every(test => test.status === 'passed'),
    'Skipped or failed native assertion: ' + suffix);
}
assert.equal(report.numFailedTests, 0, 'Native tests failed');
assert.equal(report.numPendingTests, 0, 'Native tests were skipped');
assert.equal(report.numPassedTests, report.numTotalTests, 'Not every native test passed');
assert.ok(report.numTotalTests >= 17, 'Native test suite unexpectedly shrank');
process.stdout.write('Native gate: ' + report.numPassedTests + '/' + report.numTotalTests + ' passed, 0 skipped.\n');
