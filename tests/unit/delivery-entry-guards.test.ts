import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';

const file = join(__dirname, '..', '..', 'scripts', 'delivery-gate.cjs');

interface Gate {
  id: string;
  steps: Array<{ command: string; args: string[] }>;
}

function configuredGates(): Gate[] {
  const source = readFileSync(file, 'utf8');
  const invocation = /^process\.exit\(main\(\)\);$/gm;
  expect(source.match(invocation)).toHaveLength(1);
  const result: { gates?: Gate[] } = {};
  new Script(source.replace(invocation, 'globalThis.gates = gates;'), { filename: file }).runInNewContext({
    __dirname: dirname(file),
    require: createRequire(file),
    process: { execPath: process.execPath },
    globalThis: result,
  });
  return result.gates!;
}

describe('delivery entry guards', () => {
  it('runs existing isolation guards and all combination suites in the unified gate', () => {
    const gate = configuredGates().find(item => item.id === 'entry-guards');
    expect(gate?.steps).toHaveLength(1);
    expect(gate!.steps[0].command).toBe(process.execPath);
    expect(gate!.steps[0].args).toEqual([
      '--test',
      'tests/e2e/isolation.node.cjs',
      'tests/e2e/path-guard.node.cjs',
      'tests/e2e/entry.node.cjs',
      'tests/e2e/desktop-fixture.node.cjs',
      'tests/e2e/desktop-acceptance.node.cjs',
      'tests/e2e/combination-guard.node.cjs',
      'tests/e2e/combination-entry.node.cjs',
      'tests/e2e/combination-launcher.node.cjs',
      'tests/e2e/combination-attempts.node.cjs',
    ]);
  });
});
