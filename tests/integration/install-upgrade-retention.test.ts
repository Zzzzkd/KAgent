import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const wrapper = resolve('scripts/install-upgrade-verify.ps1');
const evidenceParent = resolve(process.env.KAGENT_INSTALL_RETENTION_TEST_PARENT ?? 'output/install-upgrade-retention-tests');
const fixtureBytes = Buffer.from('Synthetic uninstaller fixture only; this is not an executable.\r\n', 'ascii');

// Parse the real wrapper, but execute only its uninstall tail with every process,
// registry, time and installation-state operation replaced by a local function.
// Never source the wrapper, run preflight, or start an installer/uninstaller.
const harness = String.raw`$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:KAGENT_RETENTION_WRAPPER, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
$main = @($ast.EndBlock.Statements | Where-Object { $_ -is [System.Management.Automation.Language.TryStatementAst] })
if ($main.Count -ne 1) { throw 'Expected one main try block' }
$statements = @($main[0].Body.Statements)
$start = @()
for ($i = 0; $i -lt $statements.Count; $i++) {
  if ($statements[$i].Extent.Text -ceq 'Assert-NoPackagedProcess') { $start += $i }
}
if ($start.Count -ne 1) { throw 'Cannot isolate the guarded uninstall tail' }
$tail = @($statements[$start[0]..($statements.Count - 1)])
$allowed = @('Assert-NoPackagedProcess', 'Join-Path', 'Copy-Item', 'Save-Evidence', 'Get-Item', 'Get-FileHash',
  'Start-Process', 'Wait-ProcessExit', 'Get-Date', 'Test-Path', 'Get-KAgentInstallation', 'Start-Sleep', 'Write-Output')
foreach ($statement in $tail) {
  foreach ($command in $statement.FindAll({param($n) $n -is [System.Management.Automation.Language.CommandAst]}, $true)) {
    if ($command.GetCommandName() -notin $allowed) { throw ('Unsafe/unexpected uninstall-tail command: ' + $command.Extent.Text) }
  }
}
$save = $ast.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Save-Evidence'}, $true)
if (-not $save) { throw 'Missing Save-Evidence function' }
Invoke-Expression $save.Extent.Text
$install = Join-Path $env:KAGENT_RETENTION_FIXTURE 'KAgent'
$userData = Join-Path $env:KAGENT_RETENTION_FIXTURE 'userData'
$evidence = Join-Path $env:KAGENT_RETENTION_FIXTURE 'evidence'
$uninstaller = Join-Path $install 'Uninstall KAgent.exe'
$token = $env:KAGENT_RETENTION_TOKEN
$scenario = $env:KAGENT_RETENTION_SCENARIO
$script:launches = @(); $script:waits = @(); $script:sleeps = @()
$script:guardChecks = 0; $script:clock = 0
function Assert-NoPackagedProcess {
  $script:guardChecks++
  if ($scenario -eq 'guard-failure') { throw 'Synthetic packaged-process guard failure' }
  if ($scenario -eq 'retry-guard-failure' -and $script:launches.Count -eq 1) {
    throw 'Synthetic packaged-process appeared before retry'
  }
}
function Start-Process {
  param([string]$FilePath, [string]$ArgumentList, [switch]$PassThru, [string]$WindowStyle)
  $identityPath = Join-Path $evidence 'uninstaller-retained.json'
  if (-not [IO.File]::Exists($identityPath)) { throw 'Uninstaller identity must be saved before launch' }
  $script:launches += [pscustomobject]@{ path = $FilePath; arguments = $ArgumentList; passThru = [bool]$PassThru; windowStyle = $WindowStyle }
  if ($scenario -eq 'start-failure') { throw 'Synthetic uninstall launch failure' }
  return [pscustomobject]@{ Id = 4242 }
}
function Wait-ProcessExit {
  param($Process, [int]$TimeoutMs)
  $script:waits += [pscustomobject]@{ pid = $Process.Id; timeoutMs = $TimeoutMs }
  if ($scenario -eq 'wait-failure') { throw 'Synthetic uninstall wait failure' }
  if ($scenario -eq 'nonzero' -or ($scenario -in @('retry', 'retry-guard-failure') -and $script:launches.Count -eq 1)) { return 7 }
  return 0
}
function Get-Date {
  $script:clock += 121
  return ([datetime]'2026-11-12T00:00:00Z').AddSeconds($script:clock)
}
function Start-Sleep {
  param([int]$Milliseconds)
  $script:sleeps += $Milliseconds
}
function Test-Path {
  param([string]$LiteralPath, [string]$PathType)
  if ($LiteralPath -ceq $install) {
    return ($scenario -eq 'incomplete' -or ($scenario -in @('retry', 'retry-guard-failure') -and $script:launches.Count -lt 2))
  }
  if ($LiteralPath -ceq (Join-Path $userData 'kagent.sqlite')) { return $true }
  # Get-FileHash's PowerShell implementation checks the synthetic retained file.
  if ($LiteralPath -ceq (Join-Path $evidence ('kagent-upgrade-uninstall-{0}.exe' -f $token))) {
    if ($PathType -eq 'Container') { return $false }
    return [IO.File]::Exists($LiteralPath)
  }
  throw ('Unexpected Test-Path: ' + $LiteralPath)
}
function Get-KAgentInstallation {
  if ($scenario -eq 'incomplete' -or ($scenario -in @('retry', 'retry-guard-failure') -and $script:launches.Count -lt 2)) {
    [pscustomobject]@{ key = 'synthetic-registration'; location = $install; uninstall = $uninstaller }
  }
}
# Reuse the original failure-evidence catch without evaluating any installation,
# launch-smoke, registry guard, user-data helper, or preflight statements.
$newline = [Environment]::NewLine
$tailText = ($tail | ForEach-Object { $_.Extent.Text }) -join $newline
$run = [scriptblock]::Create('try {' + $newline + $tailText + $newline + '} catch ' + $main[0].CatchClauses[0].Body.Extent.Text)
$failure = $null
try { & $run | Out-Null } catch { $failure = $_.Exception.Message }
[pscustomobject]@{
  syntheticOnly = $true; parseErrors = @($errors); failure = $failure
  guardChecks = $script:guardChecks; launches = @($script:launches); waits = @($script:waits); sleeps = @($script:sleeps)
} | ConvertTo-Json -Depth 8
`;

interface ProbeResult {
  syntheticOnly: boolean;
  parseErrors: unknown[];
  failure: string | null;
  guardChecks: number;
  launches: Array<{ path: string; arguments: string; passThru: boolean; windowStyle: string }>;
  waits: Array<{ pid: number; timeoutMs: number }>;
  sleeps: number[];
}

function readJson(path: string) {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
}

function probe(scenario: string) {
  mkdirSync(evidenceParent, { recursive: true });
  const folder = mkdtempSync(join(evidenceParent, `${scenario}-`));
  const fixture = join(folder, 'fixture with spaces');
  const evidence = join(fixture, 'evidence');
  const fakeTemp = join(folder, 'fake-temp');
  for (const name of ['KAgent', 'userData', 'evidence']) mkdirSync(join(fixture, name), { recursive: true });
  mkdirSync(fakeTemp);
  const token = randomUUID().replaceAll('-', '');
  const source = join(fixture, 'KAgent', 'Uninstall KAgent.exe');
  const retained = join(evidence, `kagent-upgrade-uninstall-${token}.exe`);
  writeFileSync(source, fixtureBytes, { flag: 'wx' });
  writeFileSync(join(fakeTemp, 'sentinel.txt'), 'unchanged synthetic temp sentinel', { flag: 'wx' });
  writeFileSync(join(folder, 'sentinel.txt'), 'unchanged outside-evidence sentinel', { flag: 'wx' });
  const harnessPath = join(folder, 'harness.ps1');
  writeFileSync(harnessPath, harness, { flag: 'wx' });
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', harnessPath];
  writeFileSync(join(folder, 'invocation.json'), JSON.stringify({ command: 'powershell.exe', args, wrapper,
    fixture, scenario, token, syntheticOnly: true }, null, 2), { flag: 'wx' });
  const result = spawnSync('powershell.exe', args, { encoding: 'utf8', windowsHide: true, timeout: 15_000,
    env: { ...process.env, PSModulePath: join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
      TEMP: fakeTemp, TMP: fakeTemp, KAGENT_RETENTION_WRAPPER: wrapper, KAGENT_RETENTION_FIXTURE: fixture,
      KAGENT_RETENTION_TOKEN: token, KAGENT_RETENTION_SCENARIO: scenario } });
  writeFileSync(join(folder, 'stdout.log'), result.stdout ?? '', { flag: 'wx' });
  writeFileSync(join(folder, 'stderr.log'), result.stderr ?? '', { flag: 'wx' });
  writeFileSync(join(folder, 'process-result.json'), JSON.stringify({ status: result.status, signal: result.signal,
    error: result.error?.message }, null, 2), { flag: 'wx' });
  expect(result.error, folder).toBeUndefined();
  expect(result.status, `${folder}\n${result.stderr}`).toBe(0);
  const observed = JSON.parse(result.stdout) as ProbeResult;
  expect(observed.syntheticOnly).toBe(true);
  expect(observed.parseErrors).toEqual([]);
  const expectedGuardChecks = scenario === 'guard-failure' ? 1
    : ['retry', 'incomplete', 'retry-guard-failure'].includes(scenario) ? 3 : 2;
  expect(observed.guardChecks).toBe(expectedGuardChecks);
  expect(readFileSync(source)).toEqual(fixtureBytes);
  expect(readFileSync(join(fakeTemp, 'sentinel.txt'), 'utf8')).toBe('unchanged synthetic temp sentinel');
  expect(readdirSync(fakeTemp)).toEqual(['sentinel.txt']);
  expect(readFileSync(join(folder, 'sentinel.txt'), 'utf8')).toBe('unchanged outside-evidence sentinel');
  return { folder, evidence, source, retained, observed };
}

describe('installer wrapper retained uninstall evidence (no installation)', () => {
  it('keeps ASCII, existing helper and baseline contract, and no TEMP/permanent-delete cleanup', () => {
    const bytes = readFileSync(wrapper);
    const script = bytes.toString('ascii');
    expect(Array.from(bytes).every(byte => byte < 128)).toBe(true);
    expect(script).toContain("$helper = Join-Path $PSScriptRoot 'inspect-userdata.cjs'");
    expect(script).toMatch(/\[ValidateSet\(10, 19, 22\)\]\[int\]\$BaselineSchema = 10/);
    expect(script).toMatch(/\$retryUninstaller = Join-Path \$evidence /);
    expect(script).toContain("Save-Evidence 'uninstaller-retained.json'");
    expect(script).not.toMatch(/GetTempPath|\bRemove-Item\b|\[IO\.File\]::Delete/);
  });

  it.skipIf(process.platform !== 'win32').each([
    { scenario: 'success', attempts: 1, exitCode: 0, success: true, failure: null },
    { scenario: 'retry', attempts: 2, exitCode: 0, success: true, failure: null },
    { scenario: 'incomplete', attempts: 2, exitCode: 0, success: false, failure: 'Uninstall incomplete' },
    { scenario: 'nonzero', attempts: 1, exitCode: 7, success: false, failure: 'Uninstall incomplete' },
    { scenario: 'start-failure', attempts: 1, failure: 'Synthetic uninstall launch failure' },
    { scenario: 'wait-failure', attempts: 1, failure: 'Synthetic uninstall wait failure' },
    { scenario: 'guard-failure', attempts: 0, failure: 'Synthetic packaged-process guard failure' },
    { scenario: 'retry-guard-failure', attempts: 1, failure: 'Synthetic packaged-process appeared before retry' },
  ])('retains synthetic evidence and original control flow: $scenario', scenario => {
    const { evidence, source, retained, observed } = probe(scenario.scenario);
    expect(observed.launches).toHaveLength(scenario.attempts);
    if (scenario.scenario === 'guard-failure') {
      expect(existsSync(retained)).toBe(false);
      expect(existsSync(join(evidence, 'uninstaller-retained.json'))).toBe(false);
    } else {
      expect(readFileSync(retained)).toEqual(fixtureBytes);
      expect(readJson(join(evidence, 'uninstaller-retained.json'))).toEqual({ source, path: retained,
        bytes: fixtureBytes.length, sha256: createHash('sha256').update(fixtureBytes).digest('hex').toUpperCase() });
      for (const launch of observed.launches) {
        expect(launch).toEqual({ path: retained, arguments: '/S /currentuser', passThru: true, windowStyle: 'Hidden' });
      }
    }
    expect(observed.waits).toHaveLength(['guard-failure', 'start-failure'].includes(scenario.scenario) ? 0 : scenario.attempts);
    for (const wait of observed.waits) expect(wait).toEqual({ pid: 4242, timeoutMs: 120000 });
    expect(observed.sleeps).toEqual(['retry', 'retry-guard-failure'].includes(scenario.scenario) ? [250]
      : scenario.scenario === 'incomplete' ? [250, 250] : []);
    const uninstallReport = join(evidence, 'uninstalled.json');
    if ('success' in scenario) {
      const report = readJson(uninstallReport);
      expect(report).toMatchObject({ success: scenario.success, exitCode: scenario.exitCode, userDataRetained: true,
        installDirectoryRemains: scenario.scenario === 'incomplete' });
      expect(report.attempts).toHaveLength(scenario.attempts);
      expect(report.attempts.map((attempt: { exitCode: number }) => attempt.exitCode))
        .toEqual(scenario.scenario === 'retry' ? [7, 0] : Array(scenario.attempts).fill(scenario.exitCode));
    } else {
      expect(existsSync(uninstallReport)).toBe(false);
    }
    const failureReport = join(evidence, 'failure.json');
    if (scenario.failure === null) {
      expect(observed.failure).toBeNull();
      expect(existsSync(failureReport)).toBe(false);
    } else {
      expect(observed.failure).toContain(scenario.failure);
      expect(readJson(failureReport)).toMatchObject({ success: false, message: expect.stringContaining(scenario.failure) });
    }
    // No afterEach removal: even failed probes retain fixtures and complete logs.
  }, 20_000);
});
