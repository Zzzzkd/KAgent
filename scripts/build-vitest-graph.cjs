'use strict';
const { createHash } = require('node:crypto');
const { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  rmSync, writeFileSync } = require('node:fs');
const { dirname, join, relative, resolve, sep } = require('node:path');

// Freeze the installed, lockfile-backed graph at build time. Production never
// discovers arbitrary packages from a user's workspace or runs pnpm install.
const root = resolve(__dirname, '..');
const storeRoot = join(root, 'output/vitest-store');
for (const directory of [join(root, 'output'), storeRoot]) if (existsSync(directory)) {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      realpathSync(directory).toLowerCase() !== resolve(directory).toLowerCase())
    throw new Error('Build output is not a plain project directory');
}
const lockBytes = readFileSync(join(root, 'pnpm-lock.yaml'));
const lock = lockBytes.toString('utf8');
const integrities = new Map();
let packagesSection = false;
const lines = lock.split(/\r?\n/);
for (let i = 0; i < lines.length; i++) {
  if (lines[i] === 'packages:') { packagesSection = true; continue; }
  if (lines[i] === 'snapshots:') break;
  if (!packagesSection || !/^  \S.*:$/.test(lines[i])) continue;
  const key = lines[i].slice(2, -1).replace(/^'|'$/g, '');
  const integrity = /^    resolution: \{integrity: (sha512-[A-Za-z0-9+/=]+)\}/.exec(lines[i + 1] || '')?.[1];
  if (integrity) integrities.set(key, integrity);
}
const pnpmRoot = resolve(root, 'node_modules/.pnpm');
const vitestRoot = realpathSync(resolve(root, 'node_modules/vitest'));
const typescriptRoot = realpathSync(resolve(root, 'node_modules/typescript'));
const pending = [vitestRoot, typescriptRoot], roots = new Map(), edges = [];
while (pending.length) {
  const source = pending.pop();
  if (roots.has(source)) continue;
  if (!source.toLowerCase().startsWith((pnpmRoot + sep).toLowerCase())) throw new Error('Dependency escaped pnpm root');
  const pkg = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  const dependencies = Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies }).sort();
  roots.set(source, { name: pkg.name, version: pkg.version });
  const modules = pkg.name.startsWith('@') ? dirname(dirname(source)) : dirname(source);
  for (const name of dependencies) {
    const alias = join(modules, name);
    if (!existsSync(alias)) continue;
    const target = realpathSync(alias);
    if (!target.toLowerCase().startsWith((pnpmRoot + sep).toLowerCase())) throw new Error('Dependency link escaped pnpm root');
    edges.push({ from: source, name, to: target });
    pending.push(target);
  }
}
const place = source => 'node_modules/.pnpm/' + relative(pnpmRoot, source).split(sep).join('/');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
rmSync(storeRoot, { recursive: true, force: true });
mkdirSync(storeRoot, { recursive: true });
let totalBytes = 0, fileCount = 0;
function packFiles(source, relativePath, files) {
  for (const name of readdirSync(join(source, relativePath)).sort()) {
    if (name === 'node_modules') continue; // Internal links are recorded separately.
    const item = join(source, relativePath, name);
    const stat = lstatSync(item);
    if (stat.isSymbolicLink()) throw new Error('Unexpected package link');
    const next = relativePath ? relativePath + '/' + name : name;
    if (stat.isDirectory()) { packFiles(source, next, files); continue; }
    if (!stat.isFile() || stat.size > 128 * 1024 * 1024) throw new Error('Invalid package file');
    const bytes = readFileSync(item);
    const after = lstatSync(item);
    if (bytes.length !== stat.size || after.ino !== stat.ino ||
        after.size !== stat.size || after.mtimeMs !== stat.mtimeMs)
      throw new Error('Package file changed during build');
    totalBytes += bytes.length; fileCount++;
    if (totalBytes > 128 * 1024 * 1024 || fileCount > 20000) throw new Error('Pinned graph exceeds importer limits');
    const digest = createHash('sha512').update(bytes).digest('base64');
    const compactHash = sha(bytes);
    const suffix = stat.mode & 0o111 ? '-exec' : '';
    const object = join(storeRoot, 'files', compactHash.slice(0, 2), compactHash.slice(2) + suffix);
    mkdirSync(dirname(object), { recursive: true });
    if (!existsSync(object)) writeFileSync(object, bytes);
    else if (!readFileSync(object).equals(bytes)) throw new Error('Content store collision');
    files[next] = { integrity: 'sha512-' + digest, sha256: compactHash,
      size: bytes.length, mode: stat.mode };
  }
}
const packages = [...roots].map(([source, pkg]) => {
  const integrity = integrities.get(pkg.name + '@' + pkg.version);
  if (!integrity) throw new Error('Missing lockfile integrity: ' + pkg.name + '@' + pkg.version);
  const key = Buffer.from(integrity.slice(7), 'base64').toString('hex');
  const indexPath = join(storeRoot, 'index', key.slice(0, 2), key.slice(2, 64) + '-' + pkg.name.replace('/', '+') + '@' + pkg.version + '.json');
  const files = {};
  packFiles(source, '', files);
  mkdirSync(dirname(indexPath), { recursive: true });
  writeFileSync(indexPath, JSON.stringify({ name: pkg.name, version: pkg.version, files }));
  return { ...pkg, integrity, indexDigest: sha(readFileSync(indexPath)), destination: place(source) };
}).sort((a, b) => a.destination.localeCompare(b.destination, 'en'));
const links = [{ path: 'node_modules/vitest', target: place(vitestRoot) },
  { path: 'node_modules/typescript', target: place(typescriptRoot) },
  ...edges.map(edge => ({ path: place(edge.from) + '/node_modules/' + edge.name, target: place(edge.to) }))]
  .sort((a, b) => a.path.localeCompare(b.path, 'en'));
if (packages.length > 200 || links.length > 1000) throw new Error('Pinned graph exceeds importer limits');
const manifest = { schemaVersion: 1, policy: 'vitest-3.2.4-win32-appcontainer-v1',
  lockDigest: sha(lockBytes), runnerEntry: place(vitestRoot) + '/vitest.mjs', packages, links };
mkdirSync(join(root, 'output'), { recursive: true });
writeFileSync(join(root, 'output/vitest-graph.json'), JSON.stringify(manifest, null, 2) + '\n');
process.stdout.write(`Pinned Vitest graph: ${packages.length} packages, ${links.length} links, ${fileCount} files\n`);
