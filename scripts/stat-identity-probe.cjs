'use strict';
// Observational probe: reports path-stat versus handle-stat field values so CI evidence
// records how a given Node/libuv build reports file identity on the current Windows build.
// It always exits 0 unless the filesystem itself is unusable; it is evidence, not a gate.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

function pick(stat) {
  return { dev: stat.dev, ino: String(stat.ino), nlink: stat.nlink, size: stat.size,
           mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, birthtimeMs: stat.birthtimeMs };
}
function pickBig(stat) {
  return { dev: String(stat.dev), ino: String(stat.ino), nlink: String(stat.nlink), size: String(stat.size),
           mtimeMs: String(stat.mtimeMs), ctimeMs: String(stat.ctimeMs) };
}

async function probe(file) {
  const lstat1 = pick(fs.lstatSync(file));
  const lstat1Big = pickBig(fs.lstatSync(file, { bigint: true }));
  const handle1 = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  const fstat1 = pick(await handle1.stat());
  const handle2 = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  const fstat2 = pick(await handle2.stat());
  await handle2.close();
  const lstat2 = pick(fs.lstatSync(file));
  await handle1.close();
  return { lstat1, lstat1Big, fstat1, fstat2, lstat2 };
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kagent-stat-probe-'));
  const fresh = path.join(dir, 'fresh.txt');
  fs.writeFileSync(fresh, 'kagent stat identity probe');
  const report = {
    node: process.version, platform: process.platform, tmpdir: os.tmpdir(),
    fresh: await probe(fresh),
    writtenBeforeStat: await (async () => {
      const file = path.join(dir, 'restat.txt');
      fs.writeFileSync(file, 'x');
      const first = pick(fs.lstatSync(file));
      fs.appendFileSync(file, 'yy');
      return { afterLstat1: first, afterLstat2: pick(fs.lstatSync(file)) };
    })(),
  };
  console.log(JSON.stringify(report, null, 2));
}
main().catch(error => { console.error(error); process.exit(1); });
