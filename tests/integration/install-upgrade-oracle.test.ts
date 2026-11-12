import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../../src/main/storage/sqlite';

interface Facts {
  schemaVersion: number;
  expectedSchemaVersion: number;
  tables: string[];
  fileChangeColumns: string[];
  backups: string[];
  configuration: Array<{ name: string; bytes: number; sha256: string }>;
  runToolPermissions: string[];
  outputColumns: string[];
  outputForeignKeys: Array<{ id: number; table: string; from: string; to: string }>;
  outputDependencies: Array<{ type: string; name: string; sql: string }>;
  foreignKeyCheck: unknown[];
  legacyRecords: Record<string, Array<Record<string, unknown>>>;
  upgradeVerification?: {
    passed: boolean;
    baselineSchemaVersion: number;
    expectedSchemaVersion: number;
    verifiedBackups: Array<{ name: string; schemaVersion: number; quickCheck: string }>;
  };
}

const folders: string[] = [];
const helper = resolve('scripts/inspect-userdata.cjs');
const metadata = ['reverted_at', 'lines_added', 'lines_removed'];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

function invoke(folder: string, mode: string, argument?: string) {
  const result = spawnSync(process.execPath, [helper, mode, folder, ...(argument ? [argument] : [])],
    { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  return { status: result.status, output: result.stdout + result.stderr, stdout: result.stdout };
}
function facts(folder: string, mode = 'inspect', argument?: string): Facts {
  const result = invoke(folder, mode, argument);
  expect(result.status, result.output).toBe(0);
  return JSON.parse(result.stdout) as Facts;
}
function mutate(folder: string, sql: string, file = 'kagent.sqlite') {
  const db = new Database(join(folder, file));
  try { db.exec(sql); } finally { db.close(); }
}
function profile() {
  const parent = mkdtempSync(join(tmpdir(), 'kagent-upgrade-oracle-'));
  folders.push(parent);
  const token = randomUUID().replaceAll('-', '');
  const root = join(parent, `upgrade-${token}`);
  const folder = join(root, 'userData');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(root, '.upgrade-test-owner'), token);
  new SqliteStore(join(folder, 'kagent.sqlite')).close();
  return { folder, root, parent };
}
function fixture(target?: '10' | '19' | '22', versionOnly = false) {
  const { folder, root, parent } = profile();
  facts(folder, 'seed');
  if (versionOnly) mutate(folder, `PRAGMA user_version = ${target ?? '10'};`);
  else facts(folder, 'downgrade', target);
  const baseline = facts(folder);
  const baselineFile = join(folder, 'baseline.json');
  // Windows PowerShell Save-Evidence writes UTF-8 with BOM and a facts wrapper.
  writeFileSync(baselineFile, '\uFEFF' + JSON.stringify({ facts: baseline }), 'utf8');
  return { folder, root, parent, baseline, baselineFile };
}
function upgrade(folder: string) {
  const store = new SqliteStore(join(folder, 'kagent.sqlite'));
  try { store.recoverInterruptedAudit(); } finally { store.close(); }
}

describe('installed upgrade data oracle', () => {
  it('migrates a real v22 permission constraint while preserving output child/self FKs, resource history and configuration', () => {
    const { folder, baseline, baselineFile } = fixture('22');
    expect(baseline.schemaVersion).toBe(22);
    expect(baseline.runToolPermissions).toEqual(['read', 'file_write', 'verification']);
    expect(baseline.tables).not.toContain('external_calls');
    expect(baseline.tables).not.toContain('session_mcp_config');
    expect(baseline.legacyRecords.run_tool_calls).toHaveLength(3);
    expect(baseline.legacyRecords.output_records).toHaveLength(2);
    expect(baseline.legacyRecords.run_resource_snapshots).toHaveLength(1);
    expect(baseline.legacyRecords.resource_scopes).toHaveLength(1);
    expect(baseline.configuration.map(item => item.name)).toEqual(['model-profiles.json', 'settings.json']);
    const external = `INSERT INTO run_tool_calls SELECT 'new-tool',run_id,name,'external_call',status,result_code,started_at,ended_at FROM run_tool_calls LIMIT 1`;
    expect(() => mutate(folder, external)).toThrow(/CHECK constraint failed/);
    upgrade(folder);
    const verified = facts(folder, 'verify', baselineFile);
    expect(verified.upgradeVerification).toMatchObject({ passed: true, baselineSchemaVersion: 22,
      expectedSchemaVersion: 23, verifiedBackups: [{ schemaVersion: 22, quickCheck: 'ok' }] });
    expect(verified.runToolPermissions).toEqual(['read', 'file_write', 'verification', 'external_call']);
    expect(verified.foreignKeyCheck).toEqual([]);
    expect(verified.legacyRecords).toEqual(baseline.legacyRecords);
    expect(verified.configuration).toEqual(baseline.configuration);
    expect(verified.outputForeignKeys).toEqual(baseline.outputForeignKeys);
    expect(verified.outputForeignKeys).toEqual(expect.arrayContaining([
      expect.objectContaining({ table: 'run_tool_calls', from: 'tool_audit_id', to: 'id' }),
      expect.objectContaining({ table: 'output_records', from: 'source_output_id', to: 'output_id' }),
      expect.objectContaining({ table: 'output_records', from: 'session_id', to: 'session_id' }),
    ]));
    expect(verified.outputDependencies).toEqual(baseline.outputDependencies);
    expect(verified.outputDependencies.map(item => item.name)).toContain('upgrade_oracle_output_status');
    expect(() => mutate(folder, "UPDATE output_records SET description='changed'")).toThrow('upgrade oracle output guard');
    expect(() => mutate(folder, `BEGIN; ${external}; ROLLBACK;`)).not.toThrow();
    upgrade(folder);
    expect(facts(folder, 'verify', baselineFile).backups).toEqual(verified.backups);
  });

  it('uses a true v19 column shape and verifies exact records, null metadata and intact old backup', () => {
    const { folder, baseline, baselineFile } = fixture('19');
    expect(baseline.schemaVersion).toBe(19);
    expect(baseline.tables).not.toContain('external_calls');
    expect(baseline.tables).not.toContain('session_mcp_config');
    expect(baseline.fileChangeColumns.filter(column => metadata.includes(column))).toEqual([]);
    expect(baseline.legacyRecords.file_changes).toHaveLength(2);
    expect(baseline.legacyRecords.file_changes.map(row => row.evidence_json).sort())
      .toEqual(['null', JSON.stringify({ kind: 'full_file', before: 'before\n', after: 'after\n' })].sort());
    upgrade(folder);
    const verified = facts(folder, 'verify', baselineFile);
    expect(verified.schemaVersion).toBe(23);
    expect(verified.upgradeVerification).toMatchObject({ passed: true,
      baselineSchemaVersion: 19, expectedSchemaVersion: 23,
      verifiedBackups: [{ schemaVersion: 19, quickCheck: 'ok' }] });
    expect(verified.legacyRecords.file_changes.map(row => metadata.map(column => row[column])))
      .toEqual([[null, null, null], [null, null, null]]);
    expect(baseline.fileChangeColumns).not.toContain('target_id');
    expect(verified.legacyRecords.file_changes.map(row => [row.target_id, row.scope_id, row.target_state]))
      .toEqual([[null, null, 'legacy_unresolved'], [null, null, 'legacy_unresolved']]);
  });

  it('keeps the default v10 downgrade CLI compatible with real current migrations', () => {
    const { folder, baseline, baselineFile } = fixture();
    expect(baseline.schemaVersion).toBe(10);
    expect(baseline.tables).not.toContain('external_calls');
    expect(baseline.tables).not.toContain('session_mcp_config');
    upgrade(folder);
    expect(facts(folder, 'verify', baselineFile).upgradeVerification?.passed).toBe(true);
  });

  it('rejects a schema that advanced but still does not equal the current source version', () => {
    const { folder, baselineFile } = fixture();
    upgrade(folder);
    mutate(folder, 'PRAGMA user_version = 19;');
    const result = invoke(folder, 'verify', baselineFile);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('Installed schema does not match current SCHEMA_VERSION');
  });

  it.each([
    ["UPDATE file_changes SET after_hash = '" + '0'.repeat(64) + "'", 'changed file_changes record'],
    ["UPDATE file_changes SET evidence_json = 'null'", 'changed file_changes record'],
    ["UPDATE messages SET content = 'rewritten'", 'changed messages record'],
    ['UPDATE file_changes SET lines_added = 0', 'Migration invented old metadata'],
    ['ALTER TABLE file_changes DROP COLUMN lines_removed', 'Missing migrated column'],
  ])('rejects changed facts or incomplete metadata: %s', (sql, failure) => {
    const { folder, baselineFile } = fixture('19');
    upgrade(folder);
    mutate(folder, sql);
    const result = invoke(folder, 'verify', baselineFile);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(failure);
  });

  it('rejects a v19 version number when the fixture already contained the v20 columns', () => {
    const { folder, baselineFile } = fixture('19', true);
    upgrade(folder);
    const result = invoke(folder, 'verify', baselineFile);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('v19 fixture already contained');
  });

  it('rejects a version-only v22 fixture that skips the tool permission rebuild', () => {
    const { folder, baselineFile } = fixture('22', true);
    upgrade(folder);
    const result = invoke(folder, 'verify', baselineFile);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('Baseline did not restore the old tool permission CHECK');
  });

  it('allows startup autosave to advance draft metadata while preserving its original text and owner', () => {
    const { folder, baseline, baselineFile } = fixture('22');
    upgrade(folder);
    const draft = baseline.legacyRecords.drafts[0];
    const updatedAt = new Date(Date.parse(String(draft.updated_at)) + 1000).toISOString();
    mutate(folder, `UPDATE drafts SET revision=revision+1,updated_at='${updatedAt}'`);
    const verified = facts(folder, 'verify', baselineFile);
    expect(verified.upgradeVerification?.passed).toBe(true);
    expect(verified.legacyRecords.drafts[0]).toEqual({ ...draft, revision: Number(draft.revision) + 1, updated_at: updatedAt });
    const backup = new Database(join(folder, verified.backups[0]), { readonly: true });
    try { expect(backup.prepare('SELECT * FROM drafts').get()).toEqual(draft); } finally { backup.close(); }
  });

  it.each([
    ['revision=2', 'draft revision regressed or is invalid'],
    ['revision=3.5', 'draft revision regressed or is invalid'],
    ["updated_at='not-a-date'", 'draft updated_at regressed or is invalid'],
    ["updated_at='2000-01-01T00:00:00.000Z'", 'draft updated_at regressed or is invalid'],
    ["updated_at='2099-02-30T00:00:00.000Z'", 'draft updated_at regressed or is invalid'],
  ])('rejects invalid or regressed startup draft metadata: %s', (assignment, failure) => {
    const { folder, baselineFile } = fixture('22');
    mutate(folder, 'UPDATE drafts SET revision=3');
    writeFileSync(baselineFile, JSON.stringify({ facts: facts(folder) }));
    upgrade(folder);
    mutate(folder, `UPDATE drafts SET ${assignment}`);
    const result = invoke(folder, 'verify', baselineFile);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(failure);
  });

  it.each(['revision=revision+1', "updated_at='2099-01-01T00:00:00.000Z'"])
    ('requires exact draft metadata in the pre-migration backup: %s', assignment => {
      const { folder, baselineFile } = fixture('22');
      upgrade(folder);
      mutate(folder, `UPDATE drafts SET ${assignment}`, facts(folder).backups[0]);
      const result = invoke(folder, 'verify', baselineFile);
      expect(result.status).not.toBe(0);
      expect(result.output).toContain('Backup: changed drafts record');
    });

  it.each([
    ["UPDATE run_tool_calls SET result_code='rewritten'", 'changed run_tool_calls record'],
    ["UPDATE tool_calls SET name='changed_tool'", 'changed tool_calls record'],
    ["UPDATE approvals SET decided_by='policy'", 'changed approvals record'],
    ["UPDATE output_records SET evidence_json='null'", 'changed output_records record'],
    ["UPDATE run_resource_snapshots SET policy_version='rewritten'", 'changed run_resource_snapshots record'],
    ["UPDATE resource_scopes SET revision=2", 'changed resource_scopes record'],
    ["UPDATE drafts SET text='rewritten'", 'changed drafts record'],
    ["UPDATE ui_preferences SET value_json='null'", 'changed ui_preferences record'],
    ['DROP INDEX upgrade_oracle_output_status', 'Output indexes or triggers changed'],
    ['DROP TRIGGER upgrade_oracle_output_guard', 'Output indexes or triggers changed'],
    ["PRAGMA foreign_keys=OFF; UPDATE output_records SET source_output_id='missing-output' WHERE source='user_restore'", 'Upgraded database has broken foreign keys'],
  ])('detects lost v22 history or structure: %s', (sql, failure) => {
    const { folder, baselineFile } = fixture('22');
    upgrade(folder);
    mutate(folder, sql);
    const result = invoke(folder, 'verify', baselineFile);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(failure);
  });

  it.each(['settings.json', 'model-profiles.json', 'secret.bin', 'secret-00000000-0000-4000-8000-000000000022.bin'])
    ('fingerprints %s without disclosing its contents and rejects changes', name => {
      const { folder, baselineFile } = fixture('22');
      const secret = 'private-fixture-content-do-not-emit';
      if (name.endsWith('.bin')) writeFileSync(join(folder, name), secret);
      const before = facts(folder);
      writeFileSync(baselineFile, JSON.stringify({ facts: before }));
      expect(JSON.stringify(before)).not.toContain(secret);
      expect(before.configuration.find(item => item.name === name)).toMatchObject({ sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
      upgrade(folder);
      writeFileSync(join(folder, name), 'changed fixture file');
      const result = invoke(folder, 'verify', baselineFile);
      expect(result.status).not.toBe(0);
      expect(result.output).toContain(`Changed or missing configuration: ${name}`);
    });

  it.each([
    ["UPDATE run_tool_calls SET result_code='rewritten'", 'Backup: changed run_tool_calls record'],
    ["UPDATE output_records SET evidence_json='null'", 'Backup: changed output_records record'],
    ['DROP INDEX upgrade_oracle_output_status', 'Backup schema objects differ from baseline'],
    ["PRAGMA foreign_keys=OFF; UPDATE output_records SET source_output_id='missing-output' WHERE source='user_restore'", 'Backup has broken foreign keys'],
  ])('checks v22 pre-migration backup history and schema: %s', (sql, failure) => {
    const { folder, baselineFile } = fixture('22');
    upgrade(folder);
    mutate(folder, sql, facts(folder).backups[0]);
    const result = invoke(folder, 'verify', baselineFile);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(failure);
  });

  it('preserves pre-existing backup bytes while separately requiring a fresh migration backup', () => {
    const { folder, baselineFile } = fixture('22');
    const oldBackup = 'kagent.sqlite.pre-v22-existing.bak';
    copyFileSync(join(folder, 'kagent.sqlite'), join(folder, oldBackup));
    writeFileSync(baselineFile, JSON.stringify({ facts: facts(folder) }));
    upgrade(folder);
    expect(facts(folder, 'verify', baselineFile).upgradeVerification?.passed).toBe(true);
    writeFileSync(join(folder, oldBackup), 'changed old backup');
    const result = invoke(folder, 'verify', baselineFile);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(`Changed or missing existing backup: ${oldBackup}`);
  });

  it.each(['seed', 'downgrade'])('refuses %s on an unowned profile without altering its database', mode => {
    const folder = mkdtempSync(join(tmpdir(), 'kagent-unowned-oracle-')); folders.push(folder);
    new SqliteStore(join(folder, 'kagent.sqlite')).close();
    const before = readFileSync(join(folder, 'kagent.sqlite'));
    const result = invoke(folder, mode, mode === 'downgrade' ? '22' : undefined);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('Mutation requires an owned upgrade fixture profile');
    expect(readFileSync(join(folder, 'kagent.sqlite'))).toEqual(before);
    expect(facts(folder).schemaVersion).toBe(23);
  });

  it.each(['seed', 'downgrade'])('refuses %s when the ownership marker is wrong', mode => {
    const { folder, root } = profile();
    writeFileSync(join(root, '.upgrade-test-owner'), 'wrong-owner');
    const before = readFileSync(join(folder, 'kagent.sqlite'));
    const result = invoke(folder, mode, mode === 'downgrade' ? '22' : undefined);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('Upgrade fixture owner marker does not match');
    expect(readFileSync(join(folder, 'kagent.sqlite'))).toEqual(before);
  });

  it('refuses a linked profile and a hardlinked database before seed writes', () => {
    const { folder, root, parent } = profile();
    const aliasToken = randomUUID().replaceAll('-', '');
    const aliasRoot = join(parent, `upgrade-${aliasToken}`);
    mkdirSync(aliasRoot);
    writeFileSync(join(aliasRoot, '.upgrade-test-owner'), aliasToken);
    const alias = join(aliasRoot, 'userData');
    symlinkSync(folder, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const before = readFileSync(join(folder, 'kagent.sqlite'));
    expect(invoke(alias, 'seed').output).toContain('Fixture path must be plain');
    linkSync(join(folder, 'kagent.sqlite'), join(root, 'shared.sqlite'));
    expect(invoke(folder, 'seed').output).toContain('Fixture file must not share another hard link');
    expect(readFileSync(join(folder, 'kagent.sqlite'))).toEqual(before);
  });

  it('keeps the installer wrapper ASCII and exposes BaselineSchema 22', () => {
    const script = readFileSync(resolve('scripts/install-upgrade-verify.ps1'));
    expect(Array.from(script).every(byte => byte < 128)).toBe(true);
    expect(script.toString('ascii')).toMatch(/\[ValidateSet\(10, 19, 22\)\]\[int\]\$BaselineSchema/);
  });

  it.skipIf(process.platform !== 'win32').each([0, 7])
    ('captures complete native stderr separately from JSON and preserves exit %i', exitCode => {
      // Load only these two function ASTs. Never source or execute the installer.
      const { folder } = profile();
      const probe = join(folder, 'native probe.cjs');
      const marker = 'LAST_NATIVE_ERROR_LINE';
      writeFileSync(probe, `process.stdout.write(JSON.stringify({ok:true,args:process.argv.slice(2)}));
        process.stderr.write('first native line\\n'+'x'.repeat(90000)+'\\n${marker}\\n');process.exitCode=${exitCode};`);
      const command = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue';
        [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $tokens=$null; $errors=$null;
        $ast=[System.Management.Automation.Language.Parser]::ParseFile($env:KAGENT_ORACLE_WRAPPER,[ref]$tokens,[ref]$errors);
        if ($errors.Count) { throw 'Wrapper parse failed' };
        foreach ($name in @('Save-Evidence','Get-UserDataFacts')) {
          $function=$ast.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true);
          if (-not $function) { throw 'Missing function' }; Invoke-Expression $function.Extent.Text;
        };
        $helper=$env:KAGENT_ORACLE_PROBE; $userData=$env:KAGENT_ORACLE_PROFILE; $evidence=$userData;
        try { Get-UserDataFacts 'inspect' 'space and "quote" tail\\' | ConvertTo-Json -Compress; exit 0 }
        catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
        { encoding: 'utf8', windowsHide: true, timeout: 15_000, maxBuffer: 2 * 1024 * 1024,
          env: { ...process.env, KAGENT_ORACLE_WRAPPER: resolve('scripts/install-upgrade-verify.ps1'),
            KAGENT_ORACLE_PROBE: probe, KAGENT_ORACLE_PROFILE: folder } });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(exitCode === 0 ? 0 : 1);
      expect(result.stderr).toContain(marker);
      if (exitCode === 0) {
        expect(JSON.parse(result.stdout)).toEqual({ ok: true, args: ['inspect', folder, 'space and "quote" tail\\'] });
      } else {
        expect(result.stderr).toContain('inspect-userdata inspect failed (exit 7)');
        const saved = JSON.parse(readFileSync(join(folder, 'inspect-oracle-failure.json'), 'utf8').replace(/^\uFEFF/, '')) as
          { exitCode: number; stdout: string; stderr: string };
        expect(saved.exitCode).toBe(7);
        expect(saved.stderr).toBe(`first native line\n${'x'.repeat(90000)}\n${marker}\n`);
        expect(JSON.parse(saved.stdout)).toEqual({ ok: true, args: ['inspect', folder, 'space and "quote" tail\\'] });
      }
    });

  it('requires a new backup, rather than accepting a pre-existing backup filename', () => {
    const { folder, baselineFile } = fixture('19');
    upgrade(folder);
    const saved = JSON.parse(readFileSync(baselineFile, 'utf8').replace(/^\uFEFF/, '')) as { facts: Facts };
    saved.facts.backups = facts(folder).backups;
    writeFileSync(baselineFile, JSON.stringify(saved));
    const result = invoke(folder, 'verify', baselineFile);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('No new pre-migration backup was kept');
  });

  it('rejects a backup whose original evidence was altered', () => {
    const { folder, baselineFile } = fixture('19');
    upgrade(folder);
    const backup = facts(folder).backups[0];
    mutate(folder, "UPDATE file_changes SET evidence_json = 'null'", backup);
    const result = invoke(folder, 'verify', baselineFile);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('Backup: changed file_changes record');
  });
});

