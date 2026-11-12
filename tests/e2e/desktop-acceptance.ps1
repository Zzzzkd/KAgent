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
$sensitiveFile = Join-Path $Workspace 'package.json'
$sensitiveRejectedDirectory = Join-Path $Workspace 'rejected'
$sensitiveRejectedFile = Join-Path $sensitiveRejectedDirectory 'package.json'
$sensitiveBaseline = '{"name":"desktop-fixture","version":"1.0.0"}' + "`n"
$sensitiveTarget = '{"name":"desktop-fixture","version":"2.0.0"}' + "`n"
$file = Join-Path $Workspace 'config.txt'
$results = @()

function Read-WorkspaceFile {
  if (-not (Test-Path -LiteralPath $file)) { return $null }
  return [IO.File]::ReadAllText($file, [Text.Encoding]::UTF8)
}

function Reset-SensitiveFile {
  [IO.File]::WriteAllText($sensitiveFile, $sensitiveBaseline, (New-Object Text.UTF8Encoding($false)))
}

function Test-FileBytes {
  param([Parameter(Mandatory=$true)][string]$Path, [AllowEmptyString()][string]$Expected)
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
  return [Convert]::ToBase64String([IO.File]::ReadAllBytes($Path)) -ceq `
    [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Expected))
}

function Get-FileDigest {
  param([Parameter(Mandatory=$true)][string]$Path)
  $hasher = [Security.Cryptography.SHA256]::Create()
  $stream = [IO.File]::OpenRead($Path)
  try { return [BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
  finally { $stream.Dispose(); $hasher.Dispose() }
}

function Get-WorkspaceSnapshot {
  # Walk only the isolated workspace; never follow a link or a junction.
  $root = [IO.Path]::GetFullPath($Workspace).TrimEnd([IO.Path]::DirectorySeparatorChar)
  $pending = New-Object 'System.Collections.Generic.Stack[string]'
  $pending.Push($root)
  $entries = @()
  while ($pending.Count -gt 0) {
    $directory = $pending.Pop()
    foreach ($item in @(Get-ChildItem -LiteralPath $directory -Force)) {
      if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Linked fixture entry is not allowed' }
      $relative = $item.FullName.Substring($root.Length + 1).Replace('\', '/')
      if ($item.PSIsContainer) {
        $entries += [ordered]@{ path = $relative; kind = 'directory' }
        $pending.Push($item.FullName)
      } else {
        $entries += [ordered]@{ path = $relative; kind = 'file'; bytes = $item.Length; sha256 = (Get-FileDigest -Path $item.FullName) }
      }
    }
  }
  return ConvertTo-Json -InputObject @($entries | Sort-Object { $_.path }) -Depth 4 -Compress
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

function Wait-RunComplete {
  param($Window, [int]$TimeoutMs = 30000)
  # The composer replaces Stop with Send only after the current run settles.
  # A historical success/rejection string cannot satisfy this condition.
  return $null -ne (Find-KAgentElement -Window $Window -Name $labels.send -ControlType 'Button' -TimeoutMs $TimeoutMs)
}

function Wait-AutomaticWrite {
  param($Window, [string]$Path, [string]$Expected, [int]$TimeoutMs = 30000)
  $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
  $cardReached = $false
  do {
    if (Find-KAgentElement -Window $Window -Name $labels.approve -ControlType 'Button' -TimeoutMs 1) { $cardReached = $true }
    $finished = $null -ne (Find-KAgentElement -Window $Window -Name $labels.send -ControlType 'Button' -TimeoutMs 1)
    if ($finished -and (Test-FileBytes -Path $Path -Expected $Expected)) {
      return @{ written = $true; completed = $true; cardReached = $cardReached }
    }
    Start-Sleep -Milliseconds 200
  } while ((Get-Date) -lt $deadline)
  return @{ written = (Test-FileBytes -Path $Path -Expected $Expected); completed = $finished; cardReached = $cardReached }
}

function Send-Request {
  param($Window, [string]$Request = $labels.request)
  Set-KAgentValue -Element (Wait-KAgentElement -Window $Window -Name $labels.composer -ControlType 'Edit' -TimeoutMs 10000) -Value $Request
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $Window -Name $labels.send -ControlType 'Button' -TimeoutMs 10000) | Out-Null
}

$window = Get-KAgentWindow -ProcessId $ProcessId
Show-KAgentWindow -Window $window
New-Item -ItemType Directory -Force -Path $Output | Out-Null

try {
  # Do not overwrite a prior fixture run or a user's sensitive file. A rerun
  # requires the wrapper's fresh isolated workspace, and never deletes data.
  if ((Test-Path -LiteralPath $sensitiveFile) -or (Test-Path -LiteralPath $sensitiveRejectedDirectory)) {
    throw 'Sensitive fixtures already exist; start a fresh isolated acceptance run'
  }
  New-Item -ItemType Directory -Path $sensitiveRejectedDirectory | Out-Null
  Reset-SensitiveFile
  # 0. Leave no settings page open: it replaces the workspace and hides the
  #    sidebar controls the later steps need.
  $leftover = Find-KAgentElement -Window $window -Name $labels.closeSettings -ControlType 'Button' -TimeoutMs 1500
  if ($leftover) { Invoke-KAgentElement -Element $leftover | Out-Null; Start-Sleep -Milliseconds 600 }

  # 1. Save a model profile through the real settings page.
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.settings -ControlType 'Button' -TimeoutMs 20000) | Out-Null
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.newProfile -ControlType 'Button' -TimeoutMs 15000) | Out-Null
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.provider -ControlType 'ComboBox' -TimeoutMs 10000) | Out-Null
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.customProvider -ControlType 'ListItem' -TimeoutMs 10000) | Out-Null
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
  $rejectCompleted = Wait-RunComplete -Window $window
  $rejected = Wait-Text -Window $window -Pattern $labels.noticeRejected -TimeoutMs 30000
  $afterReject = Read-WorkspaceFile
  $results += New-Result -Name $labels.scenarioReject -Passed ($approvalReached -and $rejectCompleted -and $rejected -and (Test-FileBytes -Path $file -Expected $baseline)) `
    -Detail $labels.detailReject -Facts @{ fileAfter = $afterReject; cardReached = $approvalReached; rejectedText = $rejected }

  # 4. Approve: the file must match the proposal.
  Reset-WorkspaceFile
  Send-Request -Window $window
  $card = Wait-KAgentElement -Window $window -Name $labels.approve -ControlType 'Button' -TimeoutMs 60000
  if ($card) { Invoke-KAgentElement -Element $card | Out-Null }
  $approveCompleted = Wait-RunComplete -Window $window
  $applied = Wait-Text -Window $window -Pattern $labels.noticeApplied -TimeoutMs 30000
  $afterApprove = Read-WorkspaceFile
  $results += New-Result -Name $labels.scenarioApprove -Passed ($approveCompleted -and $applied -and (Test-FileBytes -Path $file -Expected $target)) `
    -Detail $labels.detailApprove -Facts @{ fileAfter = $afterApprove; appliedText = $applied }

  # 5. Conflict: an external edit must survive the approval.
  Reset-WorkspaceFile
  Send-Request -Window $window
  $card = Wait-KAgentElement -Window $window -Name $labels.approve -ControlType 'Button' -TimeoutMs 60000
  [IO.File]::WriteAllText($file, $external, (New-Object Text.UTF8Encoding($false)))
  if ($card) { Invoke-KAgentElement -Element $card | Out-Null }
  $conflictCompleted = Wait-RunComplete -Window $window
  $conflict = Wait-Text -Window $window -Pattern $labels.noticeConflict -TimeoutMs 30000
  $afterConflict = Read-WorkspaceFile
  $results += New-Result -Name $labels.scenarioConflict -Passed ($conflictCompleted -and $conflict -and (Test-FileBytes -Path $file -Expected $external)) `
    -Detail $labels.detailConflict -Facts @{ fileAfter = $afterConflict; conflictText = $conflict }

  # 6. Stop: a pending proposal must not be applied.
  Reset-WorkspaceFile
  Send-Request -Window $window
  $card = Wait-KAgentElement -Window $window -Name $labels.approve -ControlType 'Button' -TimeoutMs 60000
  $stop = Find-KAgentElement -Window $window -Name $labels.stop -ControlType 'Button' -TimeoutMs 5000
  if ($stop) { Invoke-KAgentElement -Element $stop | Out-Null }
  $gone = Wait-ElementGone -Window $window -Name $labels.approve -TimeoutMs 30000
  $stopCompleted = Wait-RunComplete -Window $window
  $afterStop = Read-WorkspaceFile
  $results += New-Result -Name $labels.scenarioStop -Passed ($gone -and $stopCompleted -and (Test-FileBytes -Path $file -Expected $baseline)) `
    -Detail $labels.detailStop -Facts @{ fileAfter = $afterStop; approvalGone = $gone }

  # 7. Smart mode: an ordinary file change is applied without an approval card.
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.approvalMode -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.smartMode -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  $smartChip = Wait-Text -Window $window -Pattern $labels.smartMode -TimeoutMs 10000
  Reset-WorkspaceFile
  Send-Request -Window $window
  $smartWrite = Wait-AutomaticWrite -Window $window -Path $file -Expected $target
  $results += New-Result -Name $labels.scenarioSmart -Passed ($smartChip -and $smartWrite.written -and $smartWrite.completed -and -not $smartWrite.cardReached) `
    -Detail $labels.detailSmart -Facts @{ fileAfter = (Read-WorkspaceFile); write = $smartWrite; chipText = $smartChip }

  # 8. Full access needs an explicit confirmation and shows its toolbar chip.
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.approvalMode -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.fullMode -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  $confirmPrompt = $null -ne (Find-KAgentElement -Window $window -Name $labels.enableFull -ControlType 'Button' -TimeoutMs 5000)
  $cancel = Find-KAgentElement -Window $window -Name $labels.cancelFull -ControlType 'Button' -TimeoutMs 5000
  if ($cancel) { Invoke-KAgentElement -Element $cancel | Out-Null }
  Start-Sleep -Milliseconds 600
  $cancelled = Wait-Text -Window $window -Pattern $labels.smartMode -TimeoutMs 2000
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.approvalMode -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.fullMode -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.enableFull -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  $fullChip = Wait-Text -Window $window -Pattern $labels.fullMode -TimeoutMs 10000
  $results += New-Result -Name $labels.scenarioFull -Passed ($confirmPrompt -and $cancelled -and $fullChip) `
    -Detail $labels.detailFull -Facts @{ confirmPrompt = $confirmPrompt; cancelledStayedOff = $cancelled; chipShown = $fullChip }

  # 8a. Full access must actually write ordinary bytes and finish without a card.
  Reset-WorkspaceFile
  Send-Request -Window $window
  $fullWrite = Wait-AutomaticWrite -Window $window -Path $file -Expected $target
  $results += New-Result -Name $labels.scenarioFullWrite -Passed ($fullChip -and $fullWrite.written -and $fullWrite.completed -and -not $fullWrite.cardReached) `
    -Detail $labels.detailFullWrite -Facts @{ fileAfter = (Read-WorkspaceFile); write = $fullWrite }

  # 8b/c. Both sensitive create and modify still require real manual decisions.
  foreach ($case in @(
    @{ request = $labels.sensitiveCreateRequest; name = $labels.scenarioSensitiveCreateReject; detail = $labels.detailSensitiveCreateReject; path = $sensitiveRejectedFile },
    @{ request = $labels.sensitiveModifyRequest; name = $labels.scenarioSensitiveModifyReject; detail = $labels.detailSensitiveModifyReject; path = $sensitiveFile }
  )) {
    $before = Get-WorkspaceSnapshot
    Send-Request -Window $window -Request $case.request
    $sensitiveCard = Wait-KAgentElement -Window $window -Name $labels.approve -ControlType 'Button' -TimeoutMs 60000
    $pending = Get-WorkspaceSnapshot
    $sensitiveReject = Wait-KAgentElement -Window $window -Name $labels.reject -ControlType 'Button' -TimeoutMs 5000
    Invoke-KAgentElement -Element $sensitiveReject | Out-Null
    $completed = Wait-RunComplete -Window $window
    $gone = Wait-ElementGone -Window $window -Name $labels.approve -TimeoutMs 5000
    $after = Get-WorkspaceSnapshot
    $results += New-Result -Name $case.name -Passed ($null -ne $sensitiveCard -and $completed -and $gone -and $before -ceq $pending -and $before -ceq $after) `
      -Detail $case.detail -Facts @{ path = $case.path; cardReached = ($null -ne $sensitiveCard); completed = $completed; approvalGone = $gone; before = ($before | ConvertFrom-Json); pending = ($pending | ConvertFrom-Json); after = ($after | ConvertFrom-Json) }
  }

  # 8d. Rejection grants nothing: a later sensitive write must ask again.
  $before = Get-WorkspaceSnapshot
  Send-Request -Window $window -Request $labels.sensitiveModifyRequest
  $sensitiveCard = Wait-KAgentElement -Window $window -Name $labels.approve -ControlType 'Button' -TimeoutMs 60000
  $pending = Get-WorkspaceSnapshot
  Invoke-KAgentElement -Element $sensitiveCard | Out-Null
  $completed = Wait-RunComplete -Window $window
  $sensitiveWritten = Test-FileBytes -Path $sensitiveFile -Expected $sensitiveTarget
  $results += New-Result -Name $labels.scenarioSensitiveApprove -Passed ($null -ne $sensitiveCard -and $before -ceq $pending -and $completed -and $sensitiveWritten) `
    -Detail $labels.detailSensitiveApprove -Facts @{ cardReached = ($null -ne $sensitiveCard); unchangedBeforeApproval = ($before -ceq $pending); completed = $completed; exactBytes = $sensitiveWritten; sha256 = (Get-FileDigest -Path $sensitiveFile) }

  # 9. Back to ask: the manual gate returns.
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.approvalMode -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  Invoke-KAgentElement -Element (Wait-KAgentElement -Window $window -Name $labels.askMode -ControlType 'Button' -TimeoutMs 10000) | Out-Null
  $askChip = Wait-Text -Window $window -Pattern $labels.askMode -TimeoutMs 10000
  Reset-WorkspaceFile
  Send-Request -Window $window
  $askCard = Wait-KAgentElement -Window $window -Name $labels.approve -ControlType 'Button' -TimeoutMs 60000
  if ($askCard) { Invoke-KAgentElement -Element $askCard | Out-Null }
  $askCompleted = Wait-RunComplete -Window $window
  $afterAsk = Read-WorkspaceFile
  $results += New-Result -Name $labels.scenarioBackToAsk -Passed ($askChip -and $null -ne $askCard -and $askCompleted -and (Test-FileBytes -Path $file -Expected $target)) `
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
