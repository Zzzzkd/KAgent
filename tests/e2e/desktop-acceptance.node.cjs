'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, 'desktop-acceptance.ps1');

test('PowerShell acceptance parses, remains ASCII and resolves every label', () => {
  const bytes = fs.readFileSync(script);
  assert.ok(bytes.every(byte => byte < 128));
  const labels = require('./desktop-labels.json');
  for (const [, name] of bytes.toString().matchAll(/\$labels\.([a-zA-Z][a-zA-Z0-9]*)/g)) {
    assert.equal(typeof labels[name], 'string', `Missing desktop label: ${name}`);
  }
});

test('acceptance byte/snapshot/wait oracles reject drift without loading UI Automation', { skip: process.platform !== 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kagent-acceptance-oracle-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  fs.mkdirSync(path.join(workspace, 'empty-directory'));
  fs.writeFileSync(path.join(workspace, 'config.txt'), 'port=3000\n');
  // Only AST-selected pure/file functions are evaluated. The driver import,
  // startup statements and the script's real-window main body never execute.
  const code = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version Latest
$errors = $null
$tokens = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:KAGENT_ORACLE_SCRIPT, [ref]$tokens, [ref]$errors)
if ($errors.Count -gt 0) { throw ($errors | Out-String) }
$allowed = @('Test-FileBytes', 'Get-FileDigest', 'Get-WorkspaceSnapshot', 'Wait-RunComplete', 'Wait-AutomaticWrite')
$functions = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -in $allowed }, $true))
if ($functions.Count -ne $allowed.Count) { throw 'Missing acceptance oracle function' }
foreach ($function in $functions) { Invoke-Expression $function.Extent.Text }
$Workspace = $env:KAGENT_ORACLE_WORKSPACE
$file = Join-Path $Workspace 'config.txt'
$expected = "port=3000" + [char]10
if (-not (Test-FileBytes -Path $file -Expected $expected)) { throw 'Exact bytes rejected' }
$before = Get-WorkspaceSnapshot
$entries = $before | ConvertFrom-Json
if ($entries.Count -ne 2 -or $entries[1].kind -ne 'directory') { throw 'Snapshot omitted an empty directory' }
[IO.File]::WriteAllText($file, $expected, (New-Object Text.UTF8Encoding($true)))
if (Test-FileBytes -Path $file -Expected $expected) { throw 'BOM drift was accepted' }
if ($before -ceq (Get-WorkspaceSnapshot)) { throw 'Byte drift was omitted' }
[IO.File]::WriteAllText($file, $expected, (New-Object Text.UTF8Encoding($false)))
if ($before -cne (Get-WorkspaceSnapshot)) { throw 'Restored exact bytes did not match' }
[IO.Directory]::CreateDirectory((Join-Path $Workspace 'unexpected-directory')) | Out-Null
if ($before -ceq (Get-WorkspaceSnapshot)) { throw 'Directory side effect was omitted' }
[IO.File]::WriteAllText((Join-Path $Workspace 'unexpected.txt'), 'unexpected')
if ($before -ceq (Get-WorkspaceSnapshot)) { throw 'Sibling write was omitted' }

$labels = @{ send = 'send'; approve = 'approve' }
$script:ready = $false
$script:showApproval = $false
function Find-KAgentElement {
  param($Window, [string]$Name, [string]$ControlType, [int]$TimeoutMs)
  if (($Name -eq 'send' -and $script:ready) -or ($Name -eq 'approve' -and $script:showApproval)) { return @{ Name = $Name } }
  return $null
}
if (Wait-RunComplete -Window 'fake' -TimeoutMs 1) { throw 'An unfinished run was accepted' }
$script:ready = $true
if (-not (Wait-RunComplete -Window 'fake' -TimeoutMs 1)) { throw 'A finished run was not observed' }
$script:showApproval = $true
$withCard = Wait-AutomaticWrite -Window 'fake' -Path $file -Expected $expected -TimeoutMs 1
if (-not $withCard.cardReached -or -not $withCard.written -or -not $withCard.completed) { throw 'Manual approval was hidden by written bytes' }
$script:showApproval = $false
$automatic = Wait-AutomaticWrite -Window 'fake' -Path $file -Expected $expected -TimeoutMs 1
if ($automatic.cardReached -or -not $automatic.written -or -not $automatic.completed) { throw 'Automatic write oracle failed' }
$script:ready = $false
$unfinished = Wait-AutomaticWrite -Window 'fake' -Path $file -Expected $expected -TimeoutMs 1
if ($unfinished.completed -or -not $unfinished.written) { throw 'Written bytes alone satisfied completion' }
if ('System.Windows.Automation.AutomationElement' -as [type]) { throw 'UI Automation was loaded' }
Write-Output 'AST, byte identity, workspace snapshots and run completion verified; zero GUI execution.'
`;
  try {
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(code, 'utf16le').toString('base64')], {
      env: { ...process.env, KAGENT_ORACLE_SCRIPT: script, KAGENT_ORACLE_WORKSPACE: workspace },
      encoding: 'utf8', windowsHide: true, timeout: 15_000,
    });
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /zero GUI execution/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
