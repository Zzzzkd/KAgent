# One-command real desktop acceptance.
#
# Starts the isolated desktop instance, waits for its window, drives the
# button-level cases and writes the evidence next to the instance output.
# The instance is always stopped again, including after a failure.
[CmdletBinding()]
param(
  [string]$Output = '',
  [int]$TimeoutMs = 60000
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$project = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$desktop = Join-Path $PSScriptRoot 'desktop.cjs'
$acceptance = Join-Path $PSScriptRoot 'desktop-acceptance.ps1'

$stamp = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
$instanceOutput = Join-Path $project ("output/desktop-" + $stamp)
New-Item -ItemType Directory -Force -Path $instanceOutput | Out-Null
$log = Join-Path $instanceOutput 'desktop.log'

$process = Start-Process -FilePath 'node' -ArgumentList @($desktop) -WorkingDirectory $project `
  -RedirectStandardOutput $log -RedirectStandardError (Join-Path $instanceOutput 'desktop-error.log') -PassThru -WindowStyle Hidden
try {
  $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
  $run = $null
  while ((Get-Date) -lt $deadline) {
    $runFile = Get-ChildItem -Path (Join-Path $project 'output') -Directory -Filter 'desktop-*' |
      Where-Object { $_.Name -like "desktop-$stamp*" } | Select-Object -First 1
    if ($runFile -and (Test-Path (Join-Path $runFile.FullName 'run.json'))) {
      $run = Get-Content (Join-Path $runFile.FullName 'run.json') -Raw | ConvertFrom-Json
      break
    }
    if ($process.HasExited) { throw 'The desktop instance exited before it became ready' }
    Start-Sleep -Milliseconds 500
  }
  if (-not $run) { throw 'The desktop instance did not become ready in time' }

  $window = $null
  while ((Get-Date) -lt $deadline) {
    $window = Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -eq 'KAgent' -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if ($window) { break }
    Start-Sleep -Milliseconds 500
  }
  if (-not $window) { throw 'The desktop window did not appear' }

  $evidence = if ($Output) { $Output } else { Join-Path $instanceOutput 'acceptance' }
  & powershell -NoProfile -ExecutionPolicy Bypass -File $acceptance `
    -ProcessId $window.Id -ModelUrl $run.url -ModelKey 'synthetic-test-only' `
    -Workspace (Join-Path $run.root 'workspace') -Output $evidence
  $code = $LASTEXITCODE
  Write-Output "Acceptance evidence: $evidence"
  exit $code
} finally {
  if (-not $process.HasExited) { & taskkill.exe /PID $process.Id /T /F | Out-Null }
}
