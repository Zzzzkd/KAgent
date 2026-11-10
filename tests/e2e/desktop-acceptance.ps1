# Real desktop acceptance for the visible KAgent application.
#
# Every step is a real accessibility invocation on the running window: no CDP,
# no test IPC. The file state is checked from outside the application, byte by
# byte, so a passing run means the window really drove the real files.
#
# Interface wording lives in desktop-labels.json: this file stays ASCII so
# Windows PowerShell reads it without depending on a code page.
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][int]$ProcessId,
  [Parameter(Mandatory=$true)][string]$ModelUrl,
  [Parameter(Mandatory=$true)][string]$ModelKey,
  [Parameter(Mandatory=$true)][string]$Workspace,
  [Parameter(Mandatory=$true)][string]$Output
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'uia-driver.ps1')

$labels = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'desktop-labels.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$baseline = "port=3000`n"
$target = "port=8080`n"
$external = "port=4000`n"
$file = Join-Path $Workspace 'config.txt'
$results = @()

function Read-WorkspaceFile {
  if (-not (Test-Path -LiteralPath $file)) { return $null }
  return [IO.File]::ReadAllText($file, [Text.Encoding]::UTF8)
}

function Reset-WorkspaceFile {
  [IO.File]::WriteAllText($file, $baseline, (New-Object Text.UTF8Encoding($false)))
}

function New-Result {
  param([string]$Name, [bool]$Passed, [string]$Detail, [hashtable]$Facts = @{})
  return [ordered]@{ name = $Name; passed = $Passed; detail = $Detail; facts = $Facts }
}

function Wait-Text {
  param($Window, [string]$Pattern, [int]$TimeoutMs = 30000)
  $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
  do {
    $text = Get-KAgentText -Window $Window
    if ($text -match $Pattern) { return $true }
    Start-Sleep -Milliseconds 400
  } while ((Get-Date) -lt $deadline)
  return $false
}

function Wait-ElementGone {
  param($Window, [string]$Name, [int]$TimeoutMs = 30000)
  $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
  do {
    if (-not (Find-KAgentElement -Window $Window -Name $Name -TimeoutMs 500)) { return $true }
    Start-Sleep -Milliseconds 400
  } while ((Get-Date) -lt $deadline)
  return $false
}

function Send-Request {
  param($Window)
  Set-KAgentValue -Element (Wait-KAgentElement -Window $Window -Name $labels.composer -ControlType 'Edit' -TimeoutMs 10000) -Value $labels.request
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $Window -Name $labels.send -ControlType 'Button' -TimeoutMs 10000) | Out-Null
}

$window = Get-KAgentWindow -ProcessId $ProcessId
Show-KAgentWindow -Window $window
New-Item -ItemType Directory -Force -Path $Output | Out-Null

try {
  # 0. Leave no settings page open: it replaces the workspace and hides the
  #    sidebar controls the later steps need.
  $leftover = Find-KAgentElement -Window $window -Name $labels.closeSettings -ControlType 'Button' -TimeoutMs 1500
  if ($leftover) { Invoke-KAgentElement -Element $leftover | Out-Null; Start-Sleep -Milliseconds 600 }

  # 1. Save a model profile through the real settings page.
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.settings -ControlType 'Button' -TimeoutMs 20000) | Out-Null
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.newProfile -ControlType 'Button' -TimeoutMs 15000) | Out-Null
  Set-KAgentValue -Element (Wait-KAgentElement -Window $window -Name $labels.profileName -ControlType 'Edit' -TimeoutMs 10000) -Value 'Loopback Fixture'
  Set-KAgentValue -Element (Wait-KAgentElement -Window $window -Name $labels.baseUrl -ControlType 'Edit' -TimeoutMs 10000) -Value $ModelUrl
  Set-KAgentValue -Element (Wait-KAgentElement -Window $window -Name $labels.modelName -ControlType 'Edit' -TimeoutMs 10000) -Value 'fixture-model'
  Set-KAgentValue -Element (Wait-KAgentElement -Window $window -Name $labels.apiKey -ControlType 'Edit' -TimeoutMs 10000) -Value $ModelKey
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.saveProfile -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  $saved = Wait-Text -Window $window -Pattern $labels.savedNotice -TimeoutMs 20000
  $results += New-Result -Name $labels.scenarioProfile -Passed $saved -Detail $labels.detailProfile -Facts @{ modelUrl = $ModelUrl }
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.closeSettings -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  Start-Sleep -Milliseconds 800

  # 2. New session and workspace binding.
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.newSession -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  Start-Sleep -Milliseconds 800
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.bindWorkspace -ControlType 'Button' -TimeoutMs 15000) | Out-Null
  $bound = Wait-Text -Window $window -Pattern $labels.boundNotice -TimeoutMs 20000
  $results += New-Result -Name $labels.scenarioBind -Passed $bound -Detail $labels.detailBind -Facts @{ workspace = $Workspace }

  # 3. Reject: the file must stay at the baseline.
  Reset-WorkspaceFile
  Send-Request -Window $window
  $card = Wait-KAgentElement -Window $window -Name $labels.approve -ControlType 'Button' -TimeoutMs 60000
  $approvalReached = $null -ne $card
  $reject = Find-KAgentElement -Window $window -Name $labels.reject -ControlType 'Button' -TimeoutMs 5000
  if ($reject) { Invoke-KAgentElement -Element $reject | Out-Null }
  $rejected = Wait-Text -Window $window -Pattern $labels.noticeRejected -TimeoutMs 30000
  $afterReject = Read-WorkspaceFile
  $results += New-Result -Name $labels.scenarioReject -Passed ($approvalReached -and $rejected -and $afterReject -eq $baseline) `
    -Detail $labels.detailReject -Facts @{ fileAfter = $afterReject; cardReached = $approvalReached; rejectedText = $rejected }

  # 4. Approve: the file must match the proposal.
  Reset-WorkspaceFile
  Send-Request -Window $window
  $card = Wait-KAgentElement -Window $window -Name $labels.approve -ControlType 'Button' -TimeoutMs 60000
  if ($card) { Invoke-KAgentElement -Element $card | Out-Null }
  $applied = Wait-Text -Window $window -Pattern $labels.noticeApplied -TimeoutMs 30000
  $afterApprove = Read-WorkspaceFile
  $results += New-Result -Name $labels.scenarioApprove -Passed ($applied -and $afterApprove -eq $target) `
    -Detail $labels.detailApprove -Facts @{ fileAfter = $afterApprove; appliedText = $applied }

  # 5. Conflict: an external edit must survive the approval.
  Reset-WorkspaceFile
  Send-Request -Window $window
  $card = Wait-KAgentElement -Window $window -Name $labels.approve -ControlType 'Button' -TimeoutMs 60000
  [IO.File]::WriteAllText($file, $external, (New-Object Text.UTF8Encoding($false)))
  if ($card) { Invoke-KAgentElement -Element $card | Out-Null }
  $conflict = Wait-Text -Window $window -Pattern $labels.noticeConflict -TimeoutMs 30000
  $afterConflict = Read-WorkspaceFile
  $results += New-Result -Name $labels.scenarioConflict -Passed ($conflict -and $afterConflict -eq $external) `
    -Detail $labels.detailConflict -Facts @{ fileAfter = $afterConflict; conflictText = $conflict }

  # 6. Stop: a pending proposal must not be applied.
  Reset-WorkspaceFile
  Send-Request -Window $window
  $card = Wait-KAgentElement -Window $window -Name $labels.approve -ControlType 'Button' -TimeoutMs 60000
  $stop = Find-KAgentElement -Window $window -Name $labels.stop -ControlType 'Button' -TimeoutMs 5000
  if ($stop) { Invoke-KAgentElement -Element $stop | Out-Null }
  $gone = Wait-ElementGone -Window $window -Name $labels.approve -TimeoutMs 30000
  $afterStop = Read-WorkspaceFile
  $results += New-Result -Name $labels.scenarioStop -Passed ($gone -and $afterStop -eq $baseline) `
    -Detail $labels.detailStop -Facts @{ fileAfter = $afterStop; approvalGone = $gone }

  # 7. Smart mode: an ordinary file change is applied without an approval card.
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.approvalMode -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.smartMode -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  $smartChip = Wait-Text -Window $window -Pattern $labels.smartMode -TimeoutMs 10000
  Reset-WorkspaceFile
  Send-Request -Window $window
  $smartApplied = $false
  $smartDeadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $smartDeadline) {
    if ((Read-WorkspaceFile) -eq $target) { $smartApplied = $true; break }
    Start-Sleep -Milliseconds 400
  }
  $smartCard = Find-KAgentElement -Window $window -Name $labels.approve -ControlType 'Button' -TimeoutMs 2000
  $results += New-Result -Name $labels.scenarioSmart -Passed ($smartChip -and $smartApplied -and -not $smartCard) `
    -Detail $labels.detailSmart -Facts @{ fileAfter = (Read-WorkspaceFile); cardReached = ($null -ne $smartCard); chipText = $smartChip }

  # 8. Full access needs an explicit confirmation and shows its toolbar chip.
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.approvalMode -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.fullMode -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  $confirmPrompt = $null -ne (Find-KAgentElement -Window $window -Name $labels.enableFull -ControlType 'Button' -TimeoutMs 5000)
  $cancel = Find-KAgentElement -Window $window -Name $labels.cancelFull -ControlType 'Button' -TimeoutMs 5000
  if ($cancel) { Invoke-KAgentElement -Element $cancel | Out-Null }
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.approvalMode -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  Start-Sleep -Milliseconds 600
  $cancelled = Wait-Text -Window $window -Pattern $labels.smartMode -TimeoutMs 2000
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.approvalMode -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.fullMode -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.enableFull -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  $fullChip = Wait-Text -Window $window -Pattern $labels.fullMode -TimeoutMs 10000
  $results += New-Result -Name $labels.scenarioFull -Passed ($confirmPrompt -and $cancelled -and $fullChip) `
    -Detail $labels.detailFull -Facts @{ confirmPrompt = $confirmPrompt; cancelledStayedOff = $cancelled; chipShown = $fullChip }

  # 9. Back to ask: the manual gate returns.
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.approvalMode -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.askMode -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  $askChip = Wait-Text -Window $window -Pattern $labels.askMode -TimeoutMs 10000
  Reset-WorkspaceFile
  Send-Request -Window $window
  $askCard = Wait-KAgentElement -Window $window -Name $labels.approve -ControlType 'Button' -TimeoutMs 60000
  if ($askCard) { Invoke-KAgentElement -Element $askCard | Out-Null }
  $afterAsk = Read-WorkspaceFile
  $results += New-Result -Name $labels.scenarioBackToAsk -Passed ($askChip -and $null -ne $askCard -and $afterAsk -eq $target) `
    -Detail $labels.detailBackToAsk -Facts @{ fileAfter = $afterAsk; cardReached = ($null -ne $askCard) }

  $summary = [ordered]@{
    generatedAt = (Get-Date).ToString('o')
    processId = $ProcessId
    modelUrl = $ModelUrl
    workspace = $Workspace
    baseline = $baseline
    results = $results
    passed = @($results | Where-Object { $_.passed }).Count
    failed = @($results | Where-Object { -not $_.passed }).Count
  }
  $summary | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $Output 'acceptance.json') -Encoding UTF8
  Write-Output ($summary | ConvertTo-Json -Depth 8)
  if ($summary.failed -gt 0) { exit 1 }
} catch {
  $failure = [ordered]@{ generatedAt = (Get-Date).ToString('o'); error = $_.Exception.Message; results = $results }
  $failure | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $Output 'acceptance-failure.json') -Encoding UTF8
  Write-Output ($failure | ConvertTo-Json -Depth 8)
  exit 1
}
