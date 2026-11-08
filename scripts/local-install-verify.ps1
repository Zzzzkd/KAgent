# Existing NSIS package only. Refuses existing installations and shortcuts;
# never recursively deletes a supplied directory or launches the user's profile.
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$Installer,
  [Parameter(Mandatory=$true)][string]$ExpectedSha256,
  [Parameter(Mandatory=$true)][string]$TestParent,
  [switch]$LaunchSmoke,
  [switch]$PreflightOnly
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Assert-PlainDirectory([string]$Directory) {
  $item = Get-Item -LiteralPath $Directory -Force
  if (-not $item.PSIsContainer) { throw 'Expected an existing directory' }
  while ($null -ne $item) {
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Linked directories are not allowed' }
    $item = $item.Parent
  }
}
function Get-KAgentInstallation {
  foreach ($hive in @('HKCU:','HKLM:')) {
    foreach ($branch in @('Software\Microsoft\Windows\CurrentVersion\Uninstall','Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall')) {
      $base = "$hive\$branch"
      if (-not (Test-Path -LiteralPath $base)) { continue }
      foreach ($key in Get-ChildItem -LiteralPath $base) {
        if ([string]$key.GetValue('DisplayName') -match '^KAgent(?:\s|$)') {
          [pscustomobject]@{ key=$key.Name; location=[string]$key.GetValue('InstallLocation'); uninstall=[string]$key.GetValue('UninstallString') }
        }
      }
    }
  }
}
function Assert-NoPackagedProcess {
  if (@(Get-Process -Name KAgent -ErrorAction SilentlyContinue).Count -ne 0) { throw 'An existing packaged KAgent process must be closed first' }
}
function Assert-TestTree {
  Assert-PlainDirectory $root
  Assert-PlainDirectory $install
  if ((Get-Content -LiteralPath $marker -Raw) -ne $token) { throw 'Test directory ownership marker changed' }
  if ([IO.Path]::GetFullPath($install) -ne (Join-Path $root 'KAgent')) { throw 'Install path escaped test root' }
  foreach ($entry in Get-ChildItem -LiteralPath $install -Recurse -Force) {
    if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Installed directory contains a link' }
  }
}
function Save-Evidence([string]$Name, $Value) {
  $Value | ConvertTo-Json -Depth 7 | Set-Content -LiteralPath (Join-Path $evidence $Name) -Encoding UTF8
}
function Wait-ProcessExit($Process, [int]$TimeoutMs) {
  if (-not $Process.WaitForExit($TimeoutMs)) { throw "Process $($Process.Id) is still running; inspect it before retrying" }
  $Process.Refresh()
  return $Process.ExitCode
}

$Installer = (Get-Item -LiteralPath $Installer).FullName
$TestParent = (Get-Item -LiteralPath $TestParent).FullName
Assert-PlainDirectory $TestParent
if ($ExpectedSha256 -notmatch '^[a-fA-F0-9]{64}$' -or (Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash -ne $ExpectedSha256) { throw 'Installer hash mismatch' }
if (@(Get-KAgentInstallation).Count -ne 0) { throw 'Existing KAgent installation found; refusing upgrade or uninstall' }
Assert-NoPackagedProcess
foreach ($folder in @('DesktopDirectory','CommonDesktopDirectory','Programs','CommonPrograms')) {
  $directory = [Environment]::GetFolderPath($folder)
  if ($directory -and (Test-Path -LiteralPath (Join-Path $directory 'KAgent.lnk'))) { throw 'Existing KAgent shortcut found; refusing overwrite' }
}
if ($PreflightOnly) { Write-Output 'Install preflight passed; no files or installation changed.'; return }
$token = [Guid]::NewGuid().ToString('N')
$root = Join-Path $TestParent "install-$token"
if (Test-Path -LiteralPath $root) { throw 'Test root already exists' }
New-Item -ItemType Directory -Path $root | Out-Null
$marker = Join-Path $root '.install-test-owner'
[IO.File]::WriteAllText($marker, $token)
$install = Join-Path $root 'KAgent'
$evidence = Join-Path $root 'evidence'
New-Item -ItemType Directory -Path $evidence | Out-Null
Save-Evidence 'preflight.json' @{ installer=$Installer; sha256=$ExpectedSha256; root=$root; install=$install; existingInstallations=0; existingPackagedProcesses=0; date=(Get-Date).ToString('o') }
Write-Output "Evidence: $evidence"
try {
$process = Start-Process -FilePath $Installer -ArgumentList "/S /currentuser /D=$install" -PassThru -WindowStyle Hidden
# The NSIS installer extracts and copies the whole application tree. On a loaded
# shared runner the same install that takes about twenty seconds locally can run
# past a minute, so the budget matches the one the upgrade verification already
# uses for the identical operation. The success criterion is unchanged: the
# installer still has to exit with code zero.
$code = Wait-ProcessExit $process 180000
Save-Evidence 'install-exit.json' @{pid=$process.Id; exitCode=$code}
if ($code -ne 0) { throw "Install failed: $code" }
Assert-TestTree
$exe = Join-Path $install 'KAgent.exe'
$uninstaller = Join-Path $install 'Uninstall KAgent.exe'
if (-not (Test-Path -LiteralPath $exe -PathType Leaf) -or -not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) { throw 'Installed layout incomplete' }
$registration = @(Get-KAgentInstallation)
if ($registration.Count -ne 1 -or $registration[0].uninstall -notlike "*`"$uninstaller`"*") { throw 'Installed registration does not match test uninstaller' }
Save-Evidence 'installed.json' @{ registration=$registration; files=@(Get-ChildItem -LiteralPath $install -File -Recurse).Count; executableSha256=(Get-FileHash -LiteralPath $exe).Hash; archiveSha256=(Get-FileHash -LiteralPath (Join-Path $install 'resources/app.asar')).Hash }
if ($LaunchSmoke) {
  foreach ($name in @('ELECTRON_RUN_AS_NODE','NODE_OPTIONS','ELECTRON_RENDERER_URL','NODE_TLS_REJECT_UNAUTHORIZED')) {
    if ([Environment]::GetEnvironmentVariable($name)) { throw "Refusing inherited $name" }
  }
  $data = Join-Path $root 'userData'
  New-Item -ItemType Directory -Path $data | Out-Null
  foreach ($attempt in @(1,2)) {
    Assert-NoPackagedProcess
    # This is the actual desktop under test; installers above remain hidden.
    $app = Start-Process -FilePath $exe -ArgumentList "--user-data-dir=`"$data`"" -PassThru
    $deadline = (Get-Date).AddSeconds(25)
    $ready = $false
    do {
      Start-Sleep -Milliseconds 250
      $app.Refresh()
      if ($app.HasExited) { break }
      $ready = $app.MainWindowTitle -eq 'KAgent' -and (Test-Path -LiteralPath (Join-Path $data 'kagent.sqlite'))
    } while (-not $ready -and (Get-Date) -lt $deadline)
    Save-Evidence "launch-$attempt.json" @{ pid=$app.Id; ready=$ready; title=$app.MainWindowTitle; userData=$data; sqliteExists=(Test-Path -LiteralPath (Join-Path $data 'kagent.sqlite')); scope='Window title and dedicated database only; no GUI actions, IPC, or graceful-quit assertion' }
    if (-not $app.HasExited) {
      $owned = Get-Process -Id $app.Id
      if ($owned.Path -ne $exe) { throw 'Owned process executable changed' }
      & taskkill.exe /PID $app.Id /T /F | Out-Null
      if ($LASTEXITCODE -ne 0) { throw 'Could not terminate owned smoke process' }
      if (-not $app.WaitForExit(10000)) { throw 'Owned smoke process still running' }
    }
    $stopDeadline = (Get-Date).AddSeconds(10)
    while (@(Get-Process KAgent -ErrorAction SilentlyContinue).Count -ne 0 -and (Get-Date) -lt $stopDeadline) { Start-Sleep -Milliseconds 250 }
    if (-not $ready) { throw 'Installed window/database readiness not observed' }
    Assert-NoPackagedProcess
  }
}
Assert-NoPackagedProcess
Assert-TestTree
$registration = @(Get-KAgentInstallation)
if ($registration.Count -ne 1 -or $registration[0].uninstall -notlike "*`"$uninstaller`"*") { throw 'Installation registration changed; refusing uninstall' }
# The NSIS uninstaller copies itself into the temporary directory and lets that
# child finish removing files after the parent process has already exited, so the
# parent's exit does not mean the uninstall finished. A preserved copy keeps a
# retry possible and lets the check wait for the real completion instead of a
# fixed short grace period. The success criterion is unchanged.
$retryUninstaller = Join-Path ([IO.Path]::GetTempPath()) ("kagent-uninstall-{0}.exe" -f $token)
Copy-Item -LiteralPath $uninstaller -Destination $retryUninstaller -Force
$attempts = @()
$code = 1
foreach ($attempt in @(1, 2)) {
  $process = Start-Process -FilePath $retryUninstaller -ArgumentList '/S /currentuser' -PassThru -WindowStyle Hidden
  # Same reasoning as the install budget above, and the same value the upgrade
  # verification uses for the identical uninstaller.
  $code = Wait-ProcessExit $process 120000
  # The child removes the registry entry after the files, so both the directory
  # and the registration have to be gone before the uninstall counts as done.
  $deadline = (Get-Date).AddSeconds(120)
  do {
    $stillPresent = Test-Path -LiteralPath $install
    $stillRegistered = @(Get-KAgentInstallation).Count -ne 0
    if (-not $stillPresent -and -not $stillRegistered) { break }
    Start-Sleep -Milliseconds 250
  } while ((Get-Date) -lt $deadline)
  $attempts += [pscustomobject]@{ attempt=$attempt; exitCode=$code; installDirectoryRemains=$stillPresent; registrationRemains=$stillRegistered }
  if (-not $stillPresent -and -not $stillRegistered) { break }
}
$remaining = @(Get-KAgentInstallation)
$leftover = @()
if (Test-Path -LiteralPath $install) {
  $leftover = @(Get-ChildItem -LiteralPath $install -Recurse -File -Force | ForEach-Object {
    [pscustomobject]@{ path=$_.FullName; length=$_.FullName.Length; exceedsMaxPath=($_.FullName.Length -gt 259) }
  })
}
$success = $code -eq 0 -and -not (Test-Path -LiteralPath $install) -and $remaining.Count -eq 0
Save-Evidence 'uninstalled.json' @{ exitCode=$code; attempts=$attempts; installDirectoryRemains=(Test-Path -LiteralPath $install); remainingFiles=$leftover; registrations=$remaining; success=$success; testDataRetained=(Test-Path -LiteralPath (Join-Path $root 'userData')) }
Remove-Item -LiteralPath $retryUninstaller -Force -ErrorAction SilentlyContinue
if (-not $success) { throw 'Uninstall incomplete; test root and evidence retained for inspection' }
Write-Output "Install/uninstall verified. Evidence retained: $evidence"
} catch {
  Save-Evidence 'failure.json' @{message=$_.Exception.Message; location=$_.InvocationInfo.PositionMessage; success=$false}
  throw
}
