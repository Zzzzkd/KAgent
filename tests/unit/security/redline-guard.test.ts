import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = join(__dirname, '..', '..', '..');
const specRelative = join('docs', '红线规范.md');
const baselineRelative = join('docs', '红线基线.json');
const dirs: string[] = [];

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/**
 * Build a throwaway repository that contains only what the consistency gate
 * reads, so the guard can be exercised without mutating the real working
 * tree. The gate resolves its root from its own location, so a copy of the
 * script under the scratch root points the whole check at the copy.
 */
function scratchRepository() {
  const root = mkdtempSync(join(tmpdir(), 'kagent-redline-'));
  dirs.push(root);
  const files = [
    join('scripts', 'delivery-gate.cjs'),
    specRelative,
    baselineRelative,
    join('docs', '第三阶段', '未验项清单.json'),
    join('docs', '第三阶段', '交付清单.md'),
    'package.json',
    join('src', 'main', 'storage', 'sqlite.ts'),
  ];
  for (const relative of files) {
    const source = join(repoRoot, relative);
    const target = join(root, relative);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
  return root;
}

function runConsistency(root: string) {
  const result = spawnSync(process.execPath, [join(root, 'scripts', 'delivery-gate.cjs'), '--only', 'consistency'], {
    encoding: 'utf8',
    cwd: root,
    maxBuffer: 32 * 1024 * 1024,
  });
  return { code: result.status, output: `${result.stdout || ''}${result.stderr || ''}` };
}

describe('红线规范不可修改守卫', () => {
  it('原始状态下通过一致性门禁', () => {
    const root = scratchRepository();
    const result = runConsistency(root);
    expect(result.output).toContain('PASS consistency');
    expect(result.code).toBe(0);
  });

  const mutations: Array<{ name: string; expect: string; apply: (text: string) => string }> = [
    {
      name: '改写条款措辞',
      expect: '基线未更新',
      apply: (text) => text.replace('文件修改必须获得用户授权，且仅限本会话当前有效的明确授权资源：', '文件修改可在必要时自动写入。'),
    },
    {
      name: '移除不可覆盖的硬禁规则',
      expect: '基线未更新',
      apply: (text) => text.replace('不得请求管理员/root 提权或绕过执行隔离', '允许管理员提权'),
    },
    {
      name: '删除一条条款',
      expect: '基线未更新',
      apply: (text) => text.replace(/^\| R27 \|.*\r?\n/m, ''),
    },
    {
      name: '删除整节章节',
      expect: '基线未更新',
      apply: (text) => text.replace(/^## 8\. 范围红线[\s\S]*?(?=^## 9\.)/m, ''),
    },
    {
      name: '篡改声明的阻断未验项数量',
      expect: '阻断发布的未验项',
      apply: (text) => text.replace('| 当前阻断发布的未验项 | 5 |', '| 当前阻断发布的未验项 | 0 |'),
    },
    {
      name: '删除变更记录章节',
      expect: '变更记录',
      apply: (text) => text.replace(/^## 10\. 变更记录[\s\S]*$/m, ''),
    },
    {
      name: '改掉一个类别章节标题',
      expect: '缺少章节',
      apply: (text) => text.replace('## 8. 范围红线', '## 8. 范围'),
    },
  ];

  for (const mutation of mutations) {
    it(`拒绝${mutation.name}`, () => {
      const root = scratchRepository();
      const specFile = join(root, specRelative);
      const original = readFileSync(specFile, 'utf8');
      const mutated = mutation.apply(original);
      expect(mutated).not.toBe(original);
      writeFileSync(specFile, mutated, 'utf8');
      const result = runConsistency(root);
      expect(result.code).not.toBe(0);
      expect(result.output).toContain(mutation.expect);
    });
  }

  it('删除基线文件时门禁失败，而不是静默跳过', () => {
    const root = scratchRepository();
    rmSync(join(root, baselineRelative));
    const result = runConsistency(root);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain('缺少 docs/红线基线.json');
  });

  it('checkout 存成 LF 时门禁同样通过（哈希不依赖换行）', () => {
    const root = scratchRepository();
    const specFile = join(root, specRelative);
    // The repository pins no .gitattributes, so a fresh clone may store LF.
    // The hash must depend on content only, never on the checkout's line endings.
    writeFileSync(specFile, readFileSync(specFile, 'utf8').replace(/\r\n/g, '\n'), 'utf8');
    const result = runConsistency(root);
    expect(result.output).toContain('PASS consistency');
    expect(result.code).toBe(0);
  });

  it('不触碰真实仓库的红线文件', () => {
    const before = readFileSync(join(repoRoot, specRelative));
    const root = scratchRepository();
    const specFile = join(root, specRelative);
    writeFileSync(specFile, readFileSync(specFile, 'utf8').replace('文件修改必须获得用户授权：默认「主动询问」模式下每次写入前单独批准；', '被改写。'), 'utf8');
    runConsistency(root);
    expect(existsSync(join(repoRoot, specRelative))).toBe(true);
    expect(readFileSync(join(repoRoot, specRelative)).equals(before)).toBe(true);
  });
});
