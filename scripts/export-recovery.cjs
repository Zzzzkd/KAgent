// Explicit, offline recovery export. Never overwrites a destination or applies a change.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

function exportRecovery(capsulePath, destination) {
  const stat = fs.lstatSync(capsulePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024) throw new Error('Invalid recovery file');
  const record = JSON.parse(fs.readFileSync(capsulePath, 'utf8'));
  if (record.version !== 1 || typeof record.originalBase64 !== 'string' || typeof record.sha256 !== 'string' ||
      typeof record.workspaceRoot !== 'string' || !path.isAbsolute(record.workspaceRoot) || typeof record.relativePath !== 'string' ||
      path.isAbsolute(record.relativePath) || path.win32.isAbsolute(record.relativePath) || record.relativePath.split(/[\\/]/).includes('..')) throw new Error('Invalid recovery record');
  const original = Buffer.from(record.originalBase64, 'base64');
  if (original.length > 1024 * 1024 || original.toString('base64') !== record.originalBase64 ||
      createHash('sha256').update(original).digest('hex') !== record.sha256) throw new Error('Recovery checksum mismatch');
  if (path.resolve(destination).toLowerCase() === path.resolve(record.workspaceRoot, record.relativePath).toLowerCase()) throw new Error('Export to a separate file, then compare it with the current target');
  const fd = fs.openSync(destination, 'wx', 0o600);
  try { fs.writeFileSync(fd, original); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  return { bytes: original.length, sha256: record.sha256 };
}

module.exports = { exportRecovery };
if (require.main === module) {
  try {
    if (process.argv.length !== 4) throw new Error('Usage: node scripts/export-recovery.cjs <capsule.json> <new-output-file>');
    console.log(JSON.stringify(exportRecovery(process.argv[2], process.argv[3])));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
