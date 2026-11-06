'use strict';

// This test deliberately evaluates the entry point in a capability-free VM. It
// never loads Electron, starts the packaged app, or reads any user data. Keep it
// until a pre-render, production-main-process isolation gate can be proven.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const entry = path.join(__dirname, 'packaged.cjs');

test('packaged E2E fails closed before loading any module or accessing process', () => {
  const source = fs.readFileSync(entry, 'utf8');
  const attempts = [];
  const forbidden = name => {
    attempts.push(name);
    throw new Error(`Forbidden capability accessed: ${name}`);
  };
  const context = vm.createContext({
    require: name => forbidden(`require(${name})`),
    get process() { return forbidden('process'); },
    get console() { return forbidden('console'); },
    get __dirname() { return forbidden('__dirname'); },
    get __filename() { return forbidden('__filename'); },
  }, { codeGeneration: { strings: false, wasm: false } });
  assert.throws(
    () => new vm.Script(source, { filename: entry }).runInContext(context, { timeout: 1000 }),
    error => error && /E2E disabled: user-data isolation is not verified/.test(error.message),
    'the entry point must refuse to run while isolation is unproven',
  );
  assert.deepEqual(attempts, [], 'nothing may be loaded or touched before the refusal');
});
