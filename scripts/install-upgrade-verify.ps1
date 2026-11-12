# Install-then-upgrade regression for an existing installation.
#
# Runs entirely inside a dedicated test root: it refuses to touch a real
# KAgent installation, a running packaged process or existing shortcuts, never
# launches the user's own profile, and never deletes anything outside the test
# root it created. The upgrade source is either an older installer or, when no
# baseline is given, the same installer installed over itself.
#
# The data oracle seeds records in the dedicated user data directory before
# the upgrade. After the upgraded build has run, those records and change
# evidence must survive, the schema must equal the current
# source version, and a new intact backup must preserve the baseline shape.
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Installer,
  [Parameter(Mandatory = $true)][string]$TestParent,
  [string]$BaselineInstaller,
  [switch]$DowngradeBeforeUpgrade,
  [ValidateSet(10, 19, 22)][int]$BaselineSchema = 10,
  [switch]$PreflightOnly
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$helper = Join-Path $PSScriptRoot 'inspect-userdata.cjs'

function Assert-PlainDirectory([string]$Directory) {
  $item = Get-Item -LiteralPath $Directory -Force
  if (-not $item.PSIsContainer) { throw 'Expected an existing directory' }
  while ($null -ne $item) {
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Linked directories are not allowed' }
    $item = $item.Parent
  }
}
function Get-KAgentInstallation {
  foreach ($hive in @('HKCU:', 'HKLM:')) {
    foreach ($branch in @('Software\Microsoft\Windows\CurrentVersion\Uninstall', 'Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall')) {
      $base = "$hive\$branch"
      if (-not (Test-Path -LiteralPath $base)) { continue }
      foreach ($key in Get-ChildItem -LiteralPath $base) {
        if ([string]$key.GetValue('DisplayName') -match '^KAgent(?:\s|$)') {
          [pscustomobject]@{ key = $key.Name; location = [string]$key.GetValue('InstallLocation'); uninstall = [string]$key.GetValue('UninstallString') }
        }
      }
    }
  }
}
function Assert-NoPackagedProcess {
  if (@(Get-Process -Name KAgent -ErrorAction SilentlyContinue).Count -ne 0) { throw 'An existing packaged KAgent process must be closed first' }
}
function Save-Evidence([string]$Name, $Value) {
  $Value | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $evidence $Name) -Encoding UTF8
}
function Wait-ProcessExit($Process, [int]$TimeoutMs) {
  if (-not $Process.WaitForExit($TimeoutMs)) { throw "Process $($Process.Id) is still running; inspect it before retrying" }
  $Process.Refresh()
  return $Process.ExitCode
}
function Get-UserDataFacts([string]$Mode, [string]$Argument) {
  $helperArguments = @($helper, $Mode, $userData)
  if ($Argument) { $helperArguments += $Argument }
  # Redirect both native streams directly. PowerShell 5.1 otherwise converts
  # stderr into NativeCommandError and Stop can discard the actual assertion.
  $start = New-Object System.Diagnostics.ProcessStartInfo
  $start.FileName = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
  $start.Arguments = ($helperArguments | ForEach-Object {
    $quoted = [regex]::Replace([string]$_, '(\\*)"', '$1$1\"')
    '"' + [regex]::Replace($quoted, '(\\+)$', '$1$1') + '"'
  }) -join ' '
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $start.StandardOutputEncoding = [Text.Encoding]::UTF8
  $start.StandardErrorEncoding = [Text.Encoding]::UTF8
  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $start
  try {
    if (-not $process.Start()) { throw 'Cannot start the data oracle' }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit(60000)) {
      $process.Kill()
      [void]$process.WaitForExit(5000)
      throw 'Data oracle timed out after 60 seconds'
    }
    $output = $stdoutTask.GetAwaiter().GetResult()
    $errorOutput = $stderrTask.GetAwaiter().GetResult()
    $code = $process.ExitCode
    if ($code -ne 0) {
      Save-Evidence "$Mode-oracle-failure.json" @{ mode = $Mode; exitCode = $code; stdout = $output; stderr = $errorOutput }
      throw "inspect-userdata $Mode failed (exit $code).`nSTDOUT:`n$output`nSTDERR:`n$errorOutput"
    }
    if ($errorOutput) { [Console]::Error.WriteLine($errorOutput) }
    return ($output | ConvertFrom-Json)
  } finally { $process.Dispose() }
}
function Install-Build([string]$Path, [string]$Label) {
  $process = Start-Process -FilePath $Path -ArgumentList "/S /currentuser /D=$install" -PassThru -WindowStyle Hidden
  $code = Wait-ProcessExit $process 180000
  Save-Evidence "$Label-exit.json" @{ label = $Label; installer = $Path; pid = $process.Id; exitCode = $code }
  if ($code -ne 0) { throw "$Label install failed: $code" }
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf) -or -not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) { throw "$Label layout incomplete" }
  $registration = @(Get-KAgentInstallation)
  if ($registration.Count -ne 1 -or $registration[0].uninstall -notlike "*`"$uninstaller`"*") { throw "$Label registration mismatch" }
  return @{ label = $Label; exitCode = $code; registration = $registration; fileCount = @(Get-ChildItem -LiteralPath $install -File -Recurse).Count; asarSha256 = (Get-FileHash -LiteralPath (Join-Path $install 'resources/app.asar')).Hash; exeSha256 = (Get-FileHash -LiteralPath $exe).Hash }
}
function Invoke-LaunchSmoke([string]$Label) {
  Assert-NoPackagedProcess
  foreach ($name in @('ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_RENDERER_URL', 'NODE_TLS_REJECT_UNAUTHORIZED')) {
    if ([Environment]::GetEnvironmentVariable($name)) { throw "Refusing inherited $name" }
  }
  $app = Start-Process -FilePath $exe -ArgumentList "--user-data-dir=`"$userData`"" -PassThru
  $deadline = (Get-Date).AddSeconds(40)
  $ready = $false
  do {
    Start-Sleep -Milliseconds 250
    $app.Refresh()
    if ($app.HasExited) { break }
    $ready = $app.MainWindowTitle -eq 'KAgent' -and (Test-Path -LiteralPath (Join-Path $userData 'kagent.sqlite'))
  } while (-not $ready -and (Get-Date) -lt $deadline)
  $title = $app.MainWindowTitle
  $exited = $app.HasExited
  if (-not $app.HasExited) {
    $owned = Get-Process -Id $app.Id
    if ($owned.Path -ne $exe) { throw 'Owned process executable changed' }
    & taskkill.exe /PID $app.Id /T /F | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not terminate owned smoke process' }
    if (-not $app.WaitForExit(15000)) { throw 'Owned smoke process still running' }
  }
  $stopDeadline = (Get-Date).AddSeconds(15)
  while (@(Get-Process KAgent -ErrorAction SilentlyContinue).Count -ne 0 -and (Get-Date) -lt $stopDeadline) { Start-Sleep -Milliseconds 250 }
  Save-Evidence "$Label-launch.json" @{ label = $Label; pid = $app.Id; ready = $ready; title = $title; exited = $exited; userData = $userData; scope = 'Window title and dedicated database only; no GUI actions, no IPC, no graceful-quit assertion' }
  if (-not $ready) { throw "$Label launch did not reach a window with its database" }
  Assert-NoPackagedProcess
}

$Installer = (Get-Item -LiteralPath $Installer).FullName
$TestParent = (Get-Item -LiteralPath $TestParent).FullName
Assert-PlainDirectory $TestParent
if (-not $PreflightOnly -and -not $BaselineInstaller -and -not $DowngradeBeforeUpgrade) { throw 'Specify BaselineInstaller or DowngradeBeforeUpgrade to prepare legacy records' }
if ($BaselineInstaller -and $DowngradeBeforeUpgrade) { throw 'Choose either BaselineInstaller or DowngradeBeforeUpgrade' }
if ($PSBoundParameters.ContainsKey('BaselineSchema') -and -not $DowngradeBeforeUpgrade) { throw 'BaselineSchema requires DowngradeBeforeUpgrade' }
if ($BaselineInstaller) { $BaselineInstaller = (Get-Item -LiteralPath $BaselineInstaller).FullName }
Assert-NoPackagedProcess
if (@(Get-KAgentInstallation).Count -ne 0) { throw 'Existing KAgent installation found; refusing to touch it' }
foreach ($folder in @('DesktopDirectory', 'CommonDesktopDirectory', 'Programs', 'CommonPrograms')) {
  $directory = [Environment]::GetFolderPath($folder)
  if ($directory -and (Test-Path -LiteralPath (Join-Path $directory 'KAgent.lnk'))) { throw 'Existing KAgent shortcut found; refusing overwrite' }
}
$preflight = @{
  installer = $Installer; installerSha256 = (Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash
  baselineInstaller = $BaselineInstaller
  baselineSha256 = if ($BaselineInstaller) { (Get-FileHash -LiteralPath $BaselineInstaller -Algorithm SHA256).Hash } else { $null }
  downgradeBeforeUpgrade = [bool]$DowngradeBeforeUpgrade
  baselineSchema = if ($DowngradeBeforeUpgrade) { $BaselineSchema } else { $null }
  testParent = $TestParent; existingInstallations = 0; existingPackagedProcesses = 0; date = (Get-Date).ToString('o')
}
if ($PreflightOnly) { $preflight | ConvertTo-Json -Depth 6; Write-Output 'Upgrade preflight passed; no files or installation changed.'; return }

$token = [Guid]::NewGuid().ToString('N')
$root = Join-Path $TestParent "upgrade-$token"
if (Test-Path -LiteralPath $root) { throw 'Test root already exists' }
New-Item -ItemType Directory -Path $root | Out-Null
$marker = Join-Path $root '.upgrade-test-owner'
[IO.File]::WriteAllText($marker, $token)
$install = Join-Path $root 'KAgent'
$userData = Join-Path $root 'userData'
$evidence = Join-Path $root 'evidence'
New-Item -ItemType Directory -Path $install, $userData, $evidence | Out-Null
$exe = Join-Path $install 'KAgent.exe'
$uninstaller = Join-Path $install 'Uninstall KAgent.exe'
$preflight.root = $root; $preflight.install = $install; $preflight.userData = $userData
Save-Evidence 'preflight.json' $preflight
Write-Output "Evidence: $evidence"

try {
  $baselineFacts = $null
  if ($BaselineInstaller) {
    # The older build creates the legacy schema and the legacy records.
    $baselineInstall = Install-Build $BaselineInstaller 'baseline'
    Invoke-LaunchSmoke 'baseline'
    $baselineFacts = Get-UserDataFacts 'inspect'
    # Place the legacy record the upgrade has to preserve.
    $seeded = Get-UserDataFacts 'seed'
    $baselineFacts = Get-UserDataFacts 'inspect'
    if ($baselineFacts.legacySessions -lt 1 -or $baselineFacts.legacyMessages -lt 1) { throw 'Baseline record was not written' }
    Save-Evidence 'baseline.json' @{ install = $baselineInstall; facts = $baselineFacts; seeded = $seeded }
    Write-Output "Baseline installed: schema=$($baselineFacts.schemaVersion) legacySessions=$($baselineFacts.legacySessions)"
  } elseif ($DowngradeBeforeUpgrade) {
    # No older installer is available: install the current build, roll its
    # database back to the requested fixture, and run the real migration path.
    # v22 restores the old tool permission CHECK while retaining output/FK data.
    # v19 also removes v20 metadata; v10 keeps the legacy CLI behavior.
    $baselineInstall = Install-Build $Installer 'baseline'
    Invoke-LaunchSmoke 'baseline'
    $seeded = Get-UserDataFacts 'seed'
    $downgraded = Get-UserDataFacts 'downgrade' ([string]$BaselineSchema)
    $baselineFacts = Get-UserDataFacts 'inspect'
    if ($baselineFacts.schemaVersion -ne $BaselineSchema) { throw "Downgrade did not reach schema ${BaselineSchema}: $($baselineFacts.schemaVersion)" }
    if ($baselineFacts.legacySessions -lt 1 -or $baselineFacts.legacyMessages -lt 1) { throw 'Baseline record was not written' }
    Save-Evidence 'baseline.json' @{ install = $baselineInstall; facts = $baselineFacts; seeded = $seeded; downgraded = $downgraded }
    Write-Output "Baseline prepared: schema=$($baselineFacts.schemaVersion) legacySessions=$($baselineFacts.legacySessions)"
  }

  # Upgrade: the new build is installed over the same directory.
  $upgradeInstall = Install-Build $Installer 'upgrade'
  Invoke-LaunchSmoke 'upgrade'
  $upgradedFacts = Get-UserDataFacts 'inspect'
  Save-Evidence 'upgrade.json' @{ install = $upgradeInstall; facts = $upgradedFacts }
  Write-Output "Upgraded: schema=$($upgradedFacts.schemaVersion) legacySessions=$($upgradedFacts.legacySessions) backups=$($upgradedFacts.backups.Count)"

  $verifiedFacts = Get-UserDataFacts 'verify' (Join-Path $evidence 'baseline.json')
  Save-Evidence 'upgrade.json' @{ install = $upgradeInstall; facts = $verifiedFacts }
  Write-Output "Upgrade data oracle passed: schema=$($verifiedFacts.upgradeVerification.expectedSchemaVersion) baseline=$($verifiedFacts.upgradeVerification.baselineSchemaVersion)"

  # Uninstall and confirm the machine is left clean.
  Assert-NoPackagedProcess
  # Retain the test-owned retry uninstaller and its identity, including on failure.
  $retryUninstaller = Join-Path $evidence ("kagent-upgrade-uninstall-{0}.exe" -f $token)
  Copy-Item -LiteralPath $uninstaller -Destination $retryUninstaller -Force
  Save-Evidence 'uninstaller-retained.json' @{
    source = $uninstaller; path = $retryUninstaller
    bytes = (Get-Item -LiteralPath $retryUninstaller).Length; sha256 = (Get-FileHash -LiteralPath $retryUninstaller -Algorithm SHA256).Hash
  }
  $attempts = @()
  $code = 1
  foreach ($attempt in @(1, 2)) {
    Assert-NoPackagedProcess
    $process = Start-Process -FilePath $retryUninstaller -ArgumentList '/S /currentuser' -PassThru -WindowStyle Hidden
    $code = Wait-ProcessExit $process 120000
    $deadline = (Get-Date).AddSeconds(120)
    do {
      $stillPresent = Test-Path -LiteralPath $install
      $stillRegistered = @(Get-KAgentInstallation).Count -ne 0
      if (-not $stillPresent -and -not $stillRegistered) { break }
      Start-Sleep -Milliseconds 250
    } while ((Get-Date) -lt $deadline)
    $attempts += [pscustomobject]@{ attempt = $attempt; exitCode = $code; installDirectoryRemains = $stillPresent; registrationRemains = $stillRegistered }
    if (-not $stillPresent -and -not $stillRegistered) { break }
  }
  $remaining = @(Get-KAgentInstallation)
  $success = $code -eq 0 -and -not (Test-Path -LiteralPath $install) -and $remaining.Count -eq 0
  Save-Evidence 'uninstalled.json' @{ exitCode = $code; attempts = $attempts; success = $success; installDirectoryRemains = (Test-Path -LiteralPath $install); registrations = $remaining; userDataRetained = (Test-Path -LiteralPath (Join-Path $userData 'kagent.sqlite')) }
  if (-not $success) { throw 'Uninstall incomplete; test root and evidence retained for inspection' }
  Write-Output "Upgrade regression verified. Evidence retained: $evidence"
} catch {
  Save-Evidence 'failure.json' @{ message = $_.Exception.Message; location = $_.InvocationInfo.PositionMessage; success = $false }
  throw
}
