# Windows UI Automation driver for the real KAgent desktop window.
#
# The desktop acceptance in the test guide is performed with real control
# invocations on the visible application window: no CDP, no test IPC. This
# helper only looks up accessibility elements and invokes them.
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase | Out-Null
Add-Type -AssemblyName System.Windows.Forms | Out-Null

if (-not ('KAgentWindow' -as [type])) {
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class KAgentWindow {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr handle);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr handle, int command);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  public const uint LEFTDOWN = 0x0002, LEFTUP = 0x0004;
}
"@
}

function Get-KAgentWindow {
  param([Parameter(Mandatory=$true)][int]$ProcessId)
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $condition = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $ProcessId)
  $window = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $condition)
  if (-not $window) { throw "No window for process $ProcessId" }
  return $window
}

function Show-KAgentWindow {
  param([Parameter(Mandatory=$true)]$Window)
  $handle = [IntPtr]$Window.Current.NativeWindowHandle
  [KAgentWindow]::ShowWindow($handle, 9) | Out-Null
  [KAgentWindow]::SetForegroundWindow($handle) | Out-Null
  Start-Sleep -Milliseconds 400
}

function Get-KAgentTreeSize {
  param([Parameter(Mandatory=$true)]$Window)
  return $Window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition).Count
}

function Find-KAgentElement {
  param(
    [Parameter(Mandatory=$true)]$Window,
    [Parameter(Mandatory=$true)][string]$Name,
    [string]$ControlType = '',
    [int]$TimeoutMs = 20000
  )
  $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
  do {
    $all = $Window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($element in $all) {
      if ($element.Current.Name -ne $Name) { continue }
      # A separate variable name: PowerShell is case-insensitive, so $controlType
      # would overwrite the $ControlType filter parameter.
      $elementType = $element.Current.ControlType
      if ($ControlType -and $elementType -and $elementType.ProgrammaticName -notlike "*$ControlType") { continue }
      return $element
    }
    Start-Sleep -Milliseconds 250
  } while ((Get-Date) -lt $deadline)
  return $null
}

function Wait-KAgentElement {
  param(
    [Parameter(Mandatory=$true)]$Window,
    [Parameter(Mandatory=$true)][string]$Name,
    [string]$ControlType = '',
    [int]$TimeoutMs = 20000
  )
  $element = Find-KAgentElement -Window $Window -Name $Name -ControlType $ControlType -TimeoutMs $TimeoutMs
  if (-not $element) { throw "Element not found: $Name" }
  return $element
}

function Invoke-KAgentElement {
  param([Parameter(Mandatory=$true)]$Element)
  $pattern = $null
  if ($Element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
    $pattern.Invoke()
    return 'invoke'
  }
  # Fall back to a real pointer click on the element's visible rectangle.
  $scroll = $null
  if ($Element.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$scroll)) { $scroll.ScrollIntoView() }
  $rect = $Element.Current.BoundingRectangle
  [KAgentWindow]::SetCursorPos([int]($rect.X + $rect.Width / 2), [int]($rect.Y + $rect.Height / 2)) | Out-Null
  [KAgentWindow]::mouse_event([KAgentWindow]::LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
  [KAgentWindow]::mouse_event([KAgentWindow]::LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
  return 'click'
}

function Set-KAgentValue {
  param(
    [Parameter(Mandatory=$true)]$Element,
    [Parameter(Mandatory=$true)][string]$Value
  )
  $pattern = $null
  if ($Element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
    try { $pattern.SetValue($Value); return } catch { /* fall through to typing */ }
  }
  # Password fields refuse value assignment; type into the focused element.
  $Element.SetFocus()
  Start-Sleep -Milliseconds 120
  [System.Windows.Forms.SendKeys]::SendWait($Value)
}

function Set-KAgentText {
  param(
    [Parameter(Mandatory=$true)]$Element,
    [Parameter(Mandatory=$true)][string]$Value
  )
  Set-KAgentValue -Element $Element -Value $Value
}

function Get-KAgentText {
  param([Parameter(Mandatory=$true)]$Window)
  $all = $Window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $parts = @()
  foreach ($element in $all) {
    $elementType = $element.Current.ControlType
    if ($elementType -and $elementType.ProgrammaticName -match 'Text|Document') {
      if ($element.Current.Name) { $parts += $element.Current.Name }
    }
  }
  return ($parts -join "`n")
}
