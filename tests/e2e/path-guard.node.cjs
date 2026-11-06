'use strict';

// All filesystem observations are simulated; no real profiles, Electron or
// runner-created files are touched by these tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { validateTestPaths, MARKER } = require('./path-guard.cjs');

const nonce = 'ab'.repeat(32);
function fixture() {
  const dirs = new Set(['C:\\', 'C:\\temp', 'C:\\temp\\run', 'C:\\temp\\run\\userData', 'C:\\temp\\run\\sessionData', 'C:\\temp\\run\\workspace']);
  const files = new Set([`C:\\temp\\run\\${MARKER}`]);
  const links = new Set();
  const aliases = new Map();
  const entries = new Map([
    ['C:\\temp\\run', [MARKER, 'userData', 'sessionData', 'workspace']],
    ['C:\\temp\\run\\userData', []], ['C:\\temp\\run\\sessionData', []], ['C:\\temp\\run\\workspace', []],
  ]);
  let contents = nonce;
  const fs = {
    lstatSync(p) {
      if (!dirs.has(p) && !files.has(p) && !links.has(p)) throw new Error('ENOENT');
      return { nlink: 1, isDirectory: () => dirs.has(p), isFile: () => files.has(p), isSymbolicLink: () => links.has(p) };
    },
    realpathSync(p) {
      if (p === 'C:\\users\\person\\profile') return p;
      if (!dirs.has(p) && !files.has(p) && !links.has(p)) throw new Error('ENOENT');
      return aliases.get(p) || p;
    },
    readdirSync(p) { if (!entries.has(p)) throw new Error('ENOENT'); return [...entries.get(p)]; },
    readFileSync() { return contents; },
  };
  return {
    input: { root: 'C:\\temp\\run', nonce, sensitivePaths: ['C:\\users\\person\\profile'] },
    deps: { fs, path: path.win32, platform: 'win32' }, dirs, files, links, aliases, entries,
    setContents(value) { contents = value; },
  };
}
function check(f) { return validateTestPaths(f.input, f.deps); }
function rejects(name, mutate) {
  test(name, () => { const f = fixture(); mutate(f); assert.throws(() => check(f)); });
}

test('accepts freshly prepared disjoint directories and returns resolved paths', () => {
  assert.deepEqual(check(fixture()), {
    root: 'C:\\temp\\run', userData: 'C:\\temp\\run\\userData',
    sessionData: 'C:\\temp\\run\\sessionData', workspace: 'C:\\temp\\run\\workspace',
  });
});
rejects('relative root', f => { f.input.root = 'temp\\run'; });
rejects('root-relative Windows path', f => { f.input.root = '\\temp\\run'; });
rejects('root containing parent traversal even when normalization reaches valid root', f => { f.input.root = 'C:\\temp\\other\\..\\run'; });
rejects('root containing dot segment', f => { f.input.root = 'C:\\temp\\.\\run'; });
rejects('root with forward separators', f => { f.input.root = 'C:/temp/run'; });
rejects('POSIX platform is refused', f => { f.deps.platform = 'posix'; f.deps.path = path.posix; });
rejects('POSIX path dependency is refused even with win32 platform', f => { f.deps.path = path.posix; });
rejects('missing root', f => { f.dirs.delete(f.input.root); });
rejects('linked root', f => { f.links.add(f.input.root); });
rejects('linked root ancestor', f => { f.links.add('C:\\temp'); });
rejects('root realpath alias', f => { f.aliases.set(f.input.root, 'C:\\other'); });
rejects('bad nonce format', f => { f.input.nonce = 'short'; });
rejects('wrong nonce marker', f => { f.setContents('cd'.repeat(32)); });
rejects('missing marker', f => { f.files.clear(); });
rejects('linked marker', f => { f.links.add(`C:\\temp\\run\\${MARKER}`); });
rejects('hard-linked marker', f => {
  const original = f.deps.fs.lstatSync;
  f.deps.fs.lstatSync = p => p.endsWith(MARKER) ? { ...original(p), nlink: 2 } : original(p);
});
rejects('marker realpath alias', f => { f.aliases.set(`C:\\temp\\run\\${MARKER}`, 'C:\\elsewhere'); });
rejects('additional root data', f => { f.entries.get(f.input.root).push('existing'); });
rejects('missing child', f => { f.dirs.delete('C:\\temp\\run\\workspace'); });
rejects('linked child', f => { f.links.add('C:\\temp\\run\\workspace'); });
rejects('child resolves outside root', f => { f.aliases.set('C:\\temp\\run\\workspace', 'C:\\elsewhere\\workspace'); });
rejects('child resolves onto another child', f => { f.aliases.set('C:\\temp\\run\\workspace', 'C:\\temp\\run\\userData'); });
rejects('child contains preexisting data', f => { f.entries.get('C:\\temp\\run\\userData').push('config.json'); });
rejects('sensitive paths cannot be omitted', f => { f.input.sensitivePaths = []; });
rejects('sensitive path must be absolute', f => { f.input.sensitivePaths = ['profile']; });
rejects('sensitive path realpath failure', f => { f.input.sensitivePaths = ['C:\\missing']; });
for (const [name, sensitive] of [
  ['same', 'c:\\TEMP\\RUN'], ['ancestor', 'C:\\temp'], ['descendant', 'C:\\temp\\run\\workspace'],
]) {
  rejects(`sensitive ${name} overlaps root`, f => {
    f.input.sensitivePaths = [sensitive];
    const original = f.deps.fs.realpathSync;
    f.deps.fs.realpathSync = p => p === sensitive ? p : original(p);
  });
}
rejects('unreadable marker is fatal', f => { f.deps.fs.readFileSync = () => { throw new Error('EACCES'); }; });
