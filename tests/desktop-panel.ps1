param([int]$TestProcess, [string]$Workspace, [string]$Executable, [int]$WebPort, [int]$SharedPort)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DesktopWindow {
    [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr window);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
}
'@
$checks = [Collections.Generic.List[string]]::new()
function Wait-Condition([scriptblock]$Action) {
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    while ([DateTime]::UtcNow -lt $deadline) {
        try { $value = & $Action; if ($value) { return $value } } catch { $failure = $_ }
        Start-Sleep -Milliseconds 100
    }
    throw "Desktop condition timed out. $failure"
}
$native = Get-Process -Id $TestProcess
$window = Wait-Condition { $native.Refresh(); if ($native.MainWindowHandle -ne 0) { $native.MainWindowHandle } }
$root = [System.Windows.Automation.AutomationElement]::FromHandle($window)
function By-Id([string]$Id) {
    $condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::AutomationIdProperty, $Id)
    Wait-Condition { $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition) }
}
function Invoke-Control($Control) {
    $Control.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}
function Click-Id([string]$Id) { Invoke-Control (By-Id $Id) }
function Select-Option([string]$Id, [string]$Name) {
    $control = By-Id $Id
    $control.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern).Expand()
    $condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, $Name)
    $option = Wait-Condition { $control.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition) }
    $option.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select()
}
function Click-Name([string]$Name) {
    $condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, $Name)
    Invoke-Control (Wait-Condition { $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition) })
}
try {
    Click-Id 'host-settings'
    $null = By-Id 'language'
    $checks.Add('native settings')
    Select-Option 'language' '简体中文'
    $null = Wait-Condition { (By-Id 'maximize').Current.Name -eq '最大化' }
    $checks.Add('Chinese controls')
    Click-Id 'close'
    Click-Name '取消'
    $null = By-Id 'language'
    $checks.Add('close cancellation')
    Click-Id 'maximize'
    $null = Wait-Condition { [DesktopWindow]::IsZoomed($window) -and (By-Id 'maximize').Current.Name -eq '还原' }
    Click-Id 'maximize'
    $null = Wait-Condition { ![DesktopWindow]::IsZoomed($window) }
    $checks.Add('maximize and restore')
    Select-Option 'language' 'English'
    $null = Wait-Condition { (By-Id 'maximize').Current.Name -eq 'Maximize' }
    $checks.Add('English controls')
    Click-Id 'minimize'
    $null = Wait-Condition { [DesktopWindow]::IsIconic($window) }
    $null = [DesktopWindow]::ShowWindow($window, 9)
    $checks.Add('minimize and restore')
    Click-Id 'close'
    Click-Name 'Minimize to tray'
    $null = Wait-Condition { ![DesktopWindow]::IsWindowVisible($window) }
    $checks.Add('tray hiding')
    $show = Start-Process -FilePath $Executable -ArgumentList '--lan', '127.0.0.1', '--port', $WebPort, '--shared-only', '--shared-port', $SharedPort -WindowStyle Hidden -PassThru
    if (!$show.WaitForExit(5000)) { $show.Kill(); throw 'Restore launch timed out' }
    if ($show.ExitCode -ne 0) { throw 'Restore launch failed' }
    $null = Wait-Condition { [DesktopWindow]::IsWindowVisible($window) }
    $checks.Add('tray recovery through instance control')
    Click-Id 'close'
    Click-Name 'Quit'
    $checks.Add('native quit')
    $checks | ConvertTo-Json -Compress
} catch {
    $elements = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    $elements | ForEach-Object { [pscustomobject]@{ name = $_.Current.Name; id = $_.Current.AutomationId; type = $_.Current.ControlType.ProgrammaticName } } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Workspace 'desktop-tree.json')
    throw
}
