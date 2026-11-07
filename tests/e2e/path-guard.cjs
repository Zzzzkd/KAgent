'use strict';

// Test-only preflight. The trusted runner must freshly create root, the marker
// with exclusive creation and a cryptographically random nonce, and the three
// empty directories before calling this function. No environment discovery or
// filesystem operations are performed except through the supplied dependencies.
// This is a point-in-time check, not protection from concurrent path replacement
// or a substitute for a disposable VM / separate OS account.
const NAMES = ['userData', 'sessionData', 'workspace'];
const MARKER = '.kagent-e2e-nonce';

function validateTestPaths({ root, nonce, sensitivePaths, resume = false }, { fs, path, platform }) {
  const fail = reason => { throw new Error(`E2E path isolation refused: ${reason}`); };
  // Reject drive-relative/root-relative paths and device namespaces.
  const absolute = value => typeof value === 'string' && path.isAbsolute(value) &&
    (/^[a-zA-Z]:\\/.test(value) || /^\\\\(?![?.]\\)[^\\/]+\\[^\\/]+(?:\\|$)/.test(value));
  const key = value => {
    const normalized = path.normalize(value);
    return platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  const overlaps = (a, b) => {
    const relative = path.relative(key(a), key(b));
    return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
  };
  const disjoint = (a, b) => !overlaps(a, b) && !overlaps(b, a);
  const directory = p => {
    const stat = fs.lstatSync(p);
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail('directory missing or linked');
  };
  const real = p => {
    const value = fs.realpathSync(p);
    if (!absolute(value)) fail('realpath is not absolute');
    return path.normalize(value);
  };

  if (!fs || !path || platform !== 'win32' || path.sep !== '\\') fail('Windows path dependencies required');
  if (!absolute(root) || root !== path.normalize(root) || root !== path.resolve(root)) fail('root must be an absolute normalized path');
  if (typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce)) fail('invalid nonce');
  if (!Array.isArray(sensitivePaths) || sensitivePaths.length === 0 || sensitivePaths.some(p => !absolute(p))) {
    fail('sensitive paths must be supplied as absolute paths');
  }

  // Inspect every lexical component so a parent junction is not accepted just
  // because the final component is an ordinary directory.
  const normalizedRoot = path.normalize(root);
  const parsed = path.parse(normalizedRoot);
  let current = parsed.root;
  directory(current);
  for (const component of normalizedRoot.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    directory(current);
  }
  const rootReal = real(normalizedRoot);
  if (key(rootReal) !== key(normalizedRoot)) fail('root resolves elsewhere');
  for (const sensitive of sensitivePaths) {
    // realpath failure (including missing or inaccessible profile) is fatal.
    if (!disjoint(rootReal, real(sensitive))) fail('root overlaps sensitive path');
  }

  const entries = fs.readdirSync(normalizedRoot);
  if (typeof resume !== 'boolean') fail('invalid resume mode');
  const expected = [MARKER, ...NAMES, ...(resume ? ['isolation.json'] : [])];
  if (entries.length !== expected.length || expected.some(name => !entries.includes(name))) fail('unexpected root contents');
  const marker = path.join(normalizedRoot, MARKER);
  const markerStat = fs.lstatSync(marker);
  if (markerStat.isSymbolicLink() || !markerStat.isFile() || markerStat.nlink !== 1) fail('invalid marker');
  if (fs.readFileSync(marker, 'utf8') !== nonce) fail('nonce mismatch');
  if (key(real(marker)) !== key(marker)) fail('marker resolves elsewhere');

  const result = {};
  for (const name of NAMES) {
    const child = path.join(normalizedRoot, name);
    directory(child);
    const childReal = real(child);
    if (key(path.dirname(childReal)) !== key(rootReal) || key(childReal) !== key(child)) fail('child resolves outside its assigned path');
    if (!resume && fs.readdirSync(child).length !== 0) fail('child contains preexisting data');
    for (const previous of Object.values(result)) {
      if (!disjoint(childReal, previous)) fail('children overlap');
    }
    result[name] = childReal;
  }
  if (resume) {
    const inspect = directory => {
      for (const entry of fs.readdirSync(directory)) {
        const child = path.join(directory, entry);
        const stat = fs.lstatSync(child);
        if (stat.isSymbolicLink() || key(real(child)) !== key(child)) fail('linked resumed data');
        if (stat.isDirectory()) inspect(child);
        else if (!stat.isFile() || stat.nlink !== 1) fail('non-regular resumed data');
      }
    };
    for (const child of Object.values(result)) inspect(child);
    const proofPath = path.join(normalizedRoot, 'isolation.json');
    const proofStat = fs.lstatSync(proofPath);
    if (proofStat.isSymbolicLink() || !proofStat.isFile() || proofStat.nlink !== 1 || key(real(proofPath)) !== key(proofPath)) fail('invalid previous isolation proof');
    const proof = JSON.parse(fs.readFileSync(proofPath, 'utf8'));
    if (proof.nonce !== nonce || proof.userData !== result.userData || proof.sessionData !== result.sessionData) fail('previous isolation proof mismatch');
  }
  return Object.freeze({ root: rootReal, ...result });
}

module.exports = { validateTestPaths, MARKER };
