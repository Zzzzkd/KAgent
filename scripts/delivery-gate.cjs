'use strict';
/**
 * Consolidated delivery gate for a KAgent handover.
 *
 * One command runs the gates that define "this build is the one we ship",
 * records what actually happened, and writes a version manifest next to the
 * results. Gates that cannot run are reported as skipped with the reason;
 * under --ci (or in a CI environment) a skipped gate is a failure, because a
 * gate nobody ran is not a gate that passed.
 *
 * The manifest also carries the unverified-item list. The release decision is
 * derived from it: a build with blocking unverified items is explicitly not
 * release-ready, no matter how green the automation is.
 *
 * Usage:
 *   node scripts/delivery-gate.cjs [--list] [--only a,b] [--skip a,b]
 *                                  [--out <dir>] [--installer <nsis exe>] [--ci]
 *   node scripts/delivery-gate.cjs --record <gateId> <passed|failed> [--results <file>]
 *   node scripts/delivery-gate.cjs --use-recorded [--results <file>]
 */
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const node = process.execPath;

function parseArgs(argv) {
  const args = {
    only: null, skip: [], out: path.join(root, 'output', 'delivery'), installer: null,
    ci: process.env.CI === 'true', record: null, useRecorded: false, results: null
  };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--list') args.list = true;
    else if (value === '--ci') args.ci = true;
    else if (value === '--use-recorded') args.useRecorded = true;
    else if (value === '--record') {
      // The status token may sit anywhere after the ids: --record a,b passed
      // --results <file> and --record a,b --results <file> passed both work.
      const ids = [];
      let status = null;
      for (let cursor = index + 1; cursor < argv.length; cursor += 1) {
        const token = String(argv[cursor]);
        if (token.startsWith('--')) break;
        if (['passed', 'failed'].includes(token) && status === null) status = token;
        else ids.push(token);
        index = cursor;
      }
      const parsed = { ids: ids.flatMap(item => item.split(',')).map(item => item.trim()).filter(Boolean), status };
      if (!parsed.ids.length) throw new Error('Record needs at least one gate id');
      if (!['passed', 'failed'].includes(parsed.status)) {
        throw new Error('Record needs a status of passed or failed before the next option, for example: --record a,b passed');
      }
      args.record = parsed;
    }
    else if (value === '--results') args.results = path.resolve(String(argv[++index] || ''));
    else if (value === '--only') args.only = String(argv[++index] || '').split(',').map(item => item.trim()).filter(Boolean);
    else if (value === '--skip') args.skip.push(...String(argv[++index] || '').split(',').map(item => item.trim()).filter(Boolean));
    else if (value === '--out') args.out = path.resolve(String(argv[++index] || ''));
    else if (value === '--installer') args.installer = path.resolve(String(argv[++index] || ''));
    else throw new Error(`Unknown argument: ${value}`);
  }
  if (!args.results) args.results = path.join(args.out, 'gate-results.json');
  return args;
}

function resolvePlaywright() {
  const candidates = [process.env.KAGENT_PLAYWRIGHT_MODULE, path.join(root, 'output', 'perf-tools', 'node_modules', 'playwright'), 'playwright'];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try { return require.resolve(candidate); } catch { /* try the next candidate */ }
  }
  return null;
}

function resolveBrowser() {
  if (process.env.KAGENT_BROWSER_EXECUTABLE) return process.env.KAGENT_BROWSER_EXECUTABLE;
  const programFiles = process.env['ProgramFiles(x86)'] || process.env['ProgramFiles'];
  if (programFiles) {
    const edge = path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
    if (fs.existsSync(edge)) return edge;
  }
  return null;
}

const gates = [
  {
    id: 'typecheck',
    title: 'TypeScript 类型检查',
    steps: [{ command: 'pnpm', args: ['typecheck'] }]
  },
  {
    id: 'tests',
    title: '单元与集成测试',
    steps: [{ command: 'pnpm', args: ['exec', 'vitest', 'run', '--testTimeout=15000', '--reporter=default'] }]
  },
  {
    id: 'eval-fixtures',
    title: '评测夹具与类型检查',
    steps: [{ command: 'pnpm', args: ['eval:typecheck'] }, { command: 'pnpm', args: ['eval:fixtures'] }]
  },
  {
    id: 'entry-guards',
    title: '隔离与入口守卫',
    steps: [{ command: node, args: ['--test', 'tests/e2e/isolation.node.cjs', 'tests/e2e/path-guard.node.cjs', 'tests/e2e/entry.node.cjs',
      'tests/e2e/desktop-fixture.node.cjs', 'tests/e2e/desktop-acceptance.node.cjs', 'tests/e2e/combination-guard.node.cjs',
      'tests/e2e/combination-entry.node.cjs', 'tests/e2e/combination-launcher.node.cjs', 'tests/e2e/combination-attempts.node.cjs'] }]
  },
  {
    id: 'native-node',
    title: '原生 SQLite 绑定探针',
    steps: [{ command: 'pnpm', args: ['native:node'] }]
  },
  {
    id: 'responsive-ui',
    title: '响应式四视口门禁',
    needs: 'playwright',
    steps: [{ command: 'pnpm', args: ['responsive:ui'] }]
  },
  {
    id: 'interaction-ui',
    title: '历史性能与交互预算门禁',
    needs: 'playwright',
    steps: [{ command: 'pnpm', args: ['interaction:ui'] }]
  },
  {
    id: 'installer-upgrade',
    title: '安装升级回归',
    needs: 'installer',
    steps: []
  }
];

function runStep(step, env) {
  const started = Date.now();
  const result = spawnSync(step.command, step.args, {
    cwd: root,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    shell: step.command === 'pnpm',
    timeout: 30 * 60 * 1000,
    maxBuffer: 64 * 1024 * 1024
  });
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
  const tail = output.split(/\r?\n/).slice(-40).join('\n');
  return {
    command: [step.command, ...step.args].join(' '),
    exitCode: result.status === null ? -1 : result.status,
    signal: result.signal || null,
    durationMs: Date.now() - started,
    timedOut: Boolean(result.error && result.error.code === 'ETIMEDOUT'),
    outputTail: tail
  };
}

function git(args) {
  try {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', shell: true });
    return result.status === 0 ? result.stdout.trim() : '';
  } catch { return ''; }
}

function sha256(file) {
  try { return require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return null; }
}

/** Use the single installer in dist/ when the caller did not name one. */
function findLocalInstaller() {
  const dist = path.join(root, 'dist');
  if (!fs.existsSync(dist)) return null;
  const candidates = fs.readdirSync(dist).filter(name => name.toLowerCase().endsWith('.exe'));
  return candidates.length === 1 ? path.join(dist, candidates[0]) : null;
}

function readUnverifiedItems() {
  const file = path.join(root, 'docs', '第三阶段', '未验项清单.json');
  if (!fs.existsSync(file)) return { file, missing: true, data: null };
  return { file, missing: false, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
}

/**
 * The red-line specification is immutable by decision: only the user may change
 * it, and every change has to be recorded. The recorded content hash and the
 * counts declared inside the file are checked here, so a clause cannot be
 * dropped or relaxed without a visible, reviewable act.
 */
function checkRedLines() {
  const problems = [];
  const specFile = path.join(root, 'docs', '红线规范.md');
  const baselineFile = path.join(root, 'docs', '红线基线.json');
  if (!fs.existsSync(specFile)) {
    problems.push('缺少 docs/红线规范.md');
    return { problems, clauseCount: null, declaredBlocking: null };
  }
  if (!fs.existsSync(baselineFile)) {
    problems.push('缺少 docs/红线基线.json');
    return { problems, clauseCount: null, declaredBlocking: null };
  }
  const raw = fs.readFileSync(specFile);
  const text = raw.toString('utf8');
  const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
  // Hash the normalized text, not the raw bytes: the repository does not pin
  // line endings with .gitattributes, so a checkout may store CRLF or LF.
  // The check must depend on the content only, never on the checkout.
  const sha = crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
  if (baseline.sha256 !== sha) {
    problems.push(`红线规范.md 内容已变更但基线未更新（基线 ${baseline.sha256}，实际 ${sha}）；修改红线必须在第 10 节登记变更记录并同步 docs/红线基线.json`);
  }
  const clauses = [...text.matchAll(/^\| (R\d+) \|/gm)].map((match) => match[1]);
  const expected = clauses.map((_, index) => `R${index + 1}`);
  if (clauses.join(',') !== expected.join(',')) {
    problems.push(`红线条款编号不连续或重复（实际 ${clauses.length} 条）`);
  }
  const declaredCount = Number((text.match(/^\| 红线条款总数 \| (\d+) \|/m) || [])[1]);
  if (!Number.isInteger(declaredCount)) {
    problems.push('红线规范.md 未声明「红线条款总数」');
  } else if (declaredCount !== clauses.length) {
    problems.push(`红线规范.md 声明 ${declaredCount} 条红线，实际 ${clauses.length} 条`);
  }
  const declaredBlocking = Number((text.match(/^\| 当前阻断发布的未验项 \| (\d+) \|/m) || [])[1]);
  if (!Number.isInteger(declaredBlocking)) {
    problems.push('红线规范.md 未声明「当前阻断发布的未验项」');
  }
  const requiredHeadings = [
    '## 1. 发布与宣称红线',
    '## 2. 安全与权限红线',
    '## 3. Git 与工作区红线',
    '## 4. 数据与迁移红线',
    '## 5. 验收与测试红线',
    '## 6. 性能与依赖红线',
    '## 7. 视觉与可达性红线',
    '## 8. 范围红线',
    '## 9. 仓库与工程红线',
    '## 10. 变更记录',
  ];
  for (const heading of requiredHeadings) {
    if (!text.includes(heading)) problems.push(`红线规范.md 缺少章节「${heading}」`);
  }
  return { problems, clauseCount: clauses.length, declaredBlocking };
}

/** The version and unverified-item list must agree with the code and the document. */
function checkConsistency() {
  const problems = [];
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const storage = fs.readFileSync(path.join(root, 'src', 'main', 'storage', 'sqlite.ts'), 'utf8');
  const schemaMatch = storage.match(/const SCHEMA_VERSION = (\d+);/);
  const schemaVersion = schemaMatch ? Number(schemaMatch[1]) : null;
  const unverified = readUnverifiedItems();

  if (unverified.missing) {
    problems.push('缺少 docs/第三阶段/未验项清单.json');
  } else {
    const data = unverified.data;
    if (data.appVersion !== packageJson.version) problems.push(`未验项清单记录的应用版本 ${data.appVersion} 与 package.json 的 ${packageJson.version} 不一致`);
    if (data.schemaVersion !== schemaVersion) problems.push(`未验项清单记录的数据库版本 ${data.schemaVersion} 与代码的 ${schemaVersion} 不一致`);
    const deliveryDoc = path.join(root, 'docs', '第三阶段', '交付清单.md');
    if (!fs.existsSync(deliveryDoc)) {
      problems.push('缺少 docs/第三阶段/交付清单.md');
    } else {
      const text = fs.readFileSync(deliveryDoc, 'utf8');
      for (const item of data.items || []) {
        if (!text.includes(item.id)) problems.push(`交付清单缺少未验项 ${item.id}`);
      }
      if (!text.includes(packageJson.version)) problems.push(`交付清单未记录当前应用版本 ${packageJson.version}`);
    }
  }
  const redLines = checkRedLines();
  problems.push(...redLines.problems);
  if (Number.isInteger(redLines.declaredBlocking)) {
    const blockingCount = (unverified.data?.items || []).filter((item) => item.blocksRelease).length;
    if (redLines.declaredBlocking !== blockingCount) {
      problems.push(`红线规范声明 ${redLines.declaredBlocking} 项阻断发布的未验项，未验项清单实际为 ${blockingCount} 项`);
    }
  }
  return { problems, schemaVersion, unverified };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.list) {
    for (const gate of gates) process.stdout.write(`${gate.id}\t${gate.title}\n`);
    return 0;
  }

  if (args.record) {
    // A CI step reports its own outcome here, so the manifest can be assembled
    // from the gates the pipeline actually ran.
    const file = args.results;
    const stored = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    for (const id of args.record.ids) {
      stored[id] = { status: args.record.status, recordedAt: new Date().toISOString() };
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(stored, null, 2) + '\n');
    process.stdout.write(`Recorded ${args.record.ids.join(', ')}: ${args.record.status}\n`);
    return 0;
  }

  const recorded = args.useRecorded && fs.existsSync(args.results)
    ? JSON.parse(fs.readFileSync(args.results, 'utf8'))
    : {};

  const selected = args.only ? gates.filter(gate => args.only.includes(gate.id)) : gates;
  const playwright = resolvePlaywright();
  const browser = resolveBrowser();
  const perfEnv = {};
  if (playwright) perfEnv.KAGENT_PLAYWRIGHT_MODULE = playwright;
  if (browser) perfEnv.KAGENT_BROWSER_EXECUTABLE = browser;

  const results = [];
  const installer = args.installer || findLocalInstaller();
  for (const gate of selected) {
    if (recorded[gate.id]) {
      const entry = recorded[gate.id];
      results.push({
        id: gate.id, title: gate.title, status: entry.status,
        reason: `由流水线记录（${entry.recordedAt || '未知时间'}）`, steps: [], recorded: true
      });
      process.stdout.write(`${entry.status === 'passed' ? 'PASS' : 'FAIL'} ${gate.id} (recorded)\n`);
      continue;
    }
    if (args.skip.includes(gate.id)) {
      results.push({ id: gate.id, title: gate.title, status: 'skipped', reason: '命令行跳过', steps: [] });
      process.stdout.write(`SKIP ${gate.id}\n`);
      continue;
    }
    if (gate.needs === 'playwright' && !playwright) {
      results.push({ id: gate.id, title: gate.title, status: 'skipped', reason: '未找到 playwright（KAGENT_PLAYWRIGHT_MODULE / output/perf-tools / node_modules）', steps: [] });
      process.stdout.write(`SKIP ${gate.id} (playwright 不可用)\n`);
      continue;
    }
    if (gate.needs === 'playwright' && !browser) {
      results.push({ id: gate.id, title: gate.title, status: 'skipped', reason: '未找到浏览器可执行文件（KAGENT_BROWSER_EXECUTABLE / Edge）', steps: [] });
      process.stdout.write(`SKIP ${gate.id} (浏览器不可用)\n`);
      continue;
    }
    if (gate.needs === 'installer' && !installer) {
      results.push({ id: gate.id, title: gate.title, status: 'skipped', reason: '未提供 --installer 安装包，dist/ 下也没有唯一可用的安装包', steps: [] });
      process.stdout.write(`SKIP ${gate.id} (无安装包)\n`);
      continue;
    }

    const steps = gate.needs === 'installer'
      ? [{
        command: 'powershell',
        args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'install-upgrade-verify.ps1'),
          '-Installer', installer, '-TestParent', path.join(args.out, 'upgrade-test'), '-DowngradeBeforeUpgrade']
      }]
      : gate.id === 'tests'
        // The JSON report lands next to this run's manifest so the case counts
        // can be read back into it.
        ? [{ command: 'pnpm', args: ['exec', 'vitest', 'run', '--testTimeout=15000', '--reporter=default',
          '--reporter=json', `--outputFile=${path.join(args.out, 'vitest.json').replace(/\\/g, '/')}`] }]
        : gate.steps;

    if (gate.needs === 'installer') fs.mkdirSync(path.join(args.out, 'upgrade-test'), { recursive: true });

    process.stdout.write(`RUN  ${gate.id} ...\n`);
    const stepResults = [];
    let failed = false;
    for (const step of steps) {
      const stepResult = runStep(step, perfEnv);
      stepResults.push(stepResult);
      if (stepResult.exitCode !== 0) { failed = true; break; }
    }
    const status = failed ? 'failed' : 'passed';
    results.push({ id: gate.id, title: gate.title, status, steps: stepResults });
    process.stdout.write(`${status === 'passed' ? 'PASS' : 'FAIL'} ${gate.id}\n`);
    if (failed) {
      for (const stepResult of stepResults) {
        if (stepResult.exitCode === 0) continue;
        process.stdout.write(`--- ${stepResult.command} (exit ${stepResult.exitCode}) ---\n${stepResult.outputTail}\n`);
      }
    }
  }

  const consistency = checkConsistency();
  const consistencyPassed = consistency.problems.length === 0;
  results.push({
    id: 'consistency',
    title: '版本与未验项清单一致性',
    status: consistencyPassed ? 'passed' : 'failed',
    problems: consistency.problems,
    steps: []
  });
  if (!consistencyPassed) {
    process.stdout.write(`FAIL consistency\n${consistency.problems.map(problem => `  - ${problem}`).join('\n')}\n`);
  } else {
    process.stdout.write('PASS consistency\n');
  }

  const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const unverifiedData = consistency.unverified.missing ? null : consistency.unverified.data;
  const blocking = (unverifiedData?.items || []).filter(item => item.blocksRelease);
  const failedGates = results.filter(result => result.status === 'failed');
  const skippedGates = results.filter(result => result.status === 'skipped');
  const strict = args.ci;
  const effectiveFailures = failedGates.length + (strict ? skippedGates.length : 0);

  // The test report is read back so the manifest states how many cases ran,
  // passed and were skipped. A skipped case is never counted as a passed one.
  const vitestReports = [path.join(args.out, 'vitest.json'), path.join(root, 'output', 'ci', 'vitest.json')];
  let testSummary = null;
  const vitestReport = vitestReports.find(file => fs.existsSync(file));
  if (vitestReport) {
    try {
      const report = JSON.parse(fs.readFileSync(vitestReport, 'utf8'));
      testSummary = {
        files: report.numTotalTestSuites,
        total: report.numTotalTests,
        passed: report.numPassedTests,
        failed: report.numFailedTests,
        skipped: report.numPendingTests
      };
    } catch { testSummary = { unreadable: vitestReport }; }
  }

  const manifest = {
    generatedAt: new Date().toISOString(),
    application: { name: packageJson.name, version: packageJson.version, schemaVersion: consistency.schemaVersion },
    source: {
      commit: git(['rev-parse', 'HEAD']),
      branch: git(['rev-parse', '--abbrev-ref', 'HEAD']),
      dirty: Boolean(git(['status', '--porcelain']))
    },
    environment: { node: process.version, platform: process.platform, arch: process.arch, ci: Boolean(process.env.CI) },
    installer: installer ? { path: installer, sha256: sha256(installer) } : null,
    gates: results.map(result => ({
      id: result.id,
      title: result.title,
      status: result.status,
      reason: result.reason || null,
      durationMs: result.steps.reduce((total, step) => total + (step.durationMs || 0), 0),
      commands: result.steps.map(step => step.command),
      exitCodes: result.steps.map(step => step.exitCode)
    })),
    summary: {
      passed: results.filter(result => result.status === 'passed').length,
      failed: failedGates.length,
      skipped: skippedGates.length,
      strict
    },
    testSummary,
    unverifiedItems: unverifiedData?.items || [],
    releaseDecision: {
      releaseReady: effectiveFailures === 0 && blocking.length === 0,
      blockingReasons: [
        ...failedGates.map(gate => `门禁 ${gate.id} 未通过`),
        ...(strict ? skippedGates.map(gate => `门禁 ${gate.id} 在 CI 中被跳过`) : []),
        ...blocking.map(item => `${item.id} ${item.title}`)
      ],
      note: '自动化门禁全绿不等于可以公开发布：未验项清单中的阻断项仍然阻断发布。'
    }
  };

  fs.mkdirSync(args.out, { recursive: true });
  const history = path.join(args.out, 'history');
  fs.mkdirSync(history, { recursive: true });
  const stamp = manifest.generatedAt.replace(/[:.]/g, '-');
  // A partial run must never replace the authoritative full manifest; it only
  // writes its own file and a history copy.
  const partial = Boolean(args.only) || args.skip.length > 0;
  const manifestFile = partial ? 'delivery-manifest.partial.json' : 'delivery-manifest.json';
  const reportFile = partial ? 'gate-report.partial.json' : 'gate-report.json';
  fs.writeFileSync(path.join(args.out, reportFile), JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(path.join(args.out, manifestFile), JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(path.join(history, `${stamp}-${partial ? 'partial-' : ''}delivery-manifest.json`), JSON.stringify(manifest, null, 2) + '\n');

  process.stdout.write('\n=== 交付门禁 ===\n');
  for (const result of results) {
    const duration = result.steps.reduce((total, step) => total + (step.durationMs || 0), 0);
    process.stdout.write(`${result.status.toUpperCase().padEnd(7)} ${result.id.padEnd(16)} ${(duration / 1000).toFixed(1)}s  ${result.reason || result.title}\n`);
  }
  process.stdout.write(`\n版本 ${manifest.application.version} / 数据库 schema ${manifest.application.schemaVersion} / 提交 ${manifest.source.commit.slice(0, 8)}\n`);
  if (testSummary && typeof testSummary.total === 'number') {
    process.stdout.write(`测试 ${testSummary.passed}/${testSummary.total} 通过，${testSummary.skipped} 个跳过（跳过的用例不计作通过）\n`);
  }
  process.stdout.write(`清单: ${path.join(args.out, manifestFile)}${partial ? '（部分运行，完整清单未覆盖）' : ''}\n`);
  process.stdout.write(`可公开发布: ${manifest.releaseDecision.releaseReady ? '是' : '否'}${manifest.releaseDecision.blockingReasons.length ? '（' + manifest.releaseDecision.blockingReasons.join('；') + '）' : ''}\n`);

  return effectiveFailures === 0 && consistencyPassed ? 0 : 1;
}

process.exit(main());
