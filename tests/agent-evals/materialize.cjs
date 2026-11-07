const fs = require('node:fs');
const path = require('node:path');

const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'cases.json'), 'utf8'));

function materialize(caseId, destination, reference = false) {
  const testCase = manifest.cases.find(item => item.id === caseId);
  if (!testCase) throw new Error('Unknown fixture: ' + caseId);
  const root = path.resolve(destination);
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(root, 'src'));
  fs.mkdirSync(path.join(root, 'test'));
  const padding = testCase.padding_bytes ? '// ' + 'x'.repeat(testCase.padding_bytes) + '\n' : '';
  fs.writeFileSync(path.join(root, testCase.entry),
    (reference ? testCase.referenceAfter : testCase.before) + padding, 'utf8');
  const assertions = testCase.assertions.map((item, index) => {
    const args = JSON.stringify(item.args);
    // A JavaScript object literal treats "__proto__" specially. Parse fixture
    // JSON at runtime so the expected object keeps that own property.
    const expected = 'JSON.parse(' + JSON.stringify(JSON.stringify(item.expected)) + ')';
    const after = item.expectedArgsAfter === undefined ? ''
      : 'assert.deepStrictEqual(args, ' + JSON.stringify(item.expectedArgsAfter) + ');\n';
    return 'test(' + JSON.stringify('case ' + testCase.id + ' assertion ' + (index + 1)) + ', () => {\n  const args = ' + args + ';\n  assert.deepStrictEqual(subject(...args), ' + expected + ');\n  ' + after + '});';
  });
  const source = [
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "const subject = require('../src/solution.cjs')[" + JSON.stringify(testCase.export) + "];",
    ...assertions,
    ''
  ].join('\n');
  fs.writeFileSync(path.join(root, 'test', 'solution.test.cjs'), source, 'utf8');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ private: true, scripts: { test: manifest.runner } }, null, 2) + '\n', 'utf8');
  return root;
}

if (require.main === module) {
  const [caseId, destination, flag] = process.argv.slice(2);
  if (!caseId || !destination || (flag && flag !== '--reference')) {
    console.error('Usage: node materialize.cjs E01 <new-directory> [--reference]');
    process.exitCode = 2;
  } else {
    materialize(caseId, destination, flag === '--reference');
  }
}

module.exports = { manifest, materialize };
