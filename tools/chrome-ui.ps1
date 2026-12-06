# Chrome UI Automation helpers for the Adnihilator live tests.
#   -Front                 select the Claude-group Facebook tab and bring Chrome to the foreground
#   -ReloadExt             click Reload on the Adnihilator details page, exit 1 unless Chrome shows the build in fb-ad-killer/
#   -DebugMode On|Off      tick/untick Debug on the settings page and Save
#   -AuditMode On|Off      tick/untick Audit mode on the settings page and Save
#   -Dash <png>            open the accuracy dashboard, save a window screenshot, print its text
#   -SetExt <name> -ExtId <id> -State On|Off  toggle an extension on its details page (opens it in a new tab)
# Everything acts only on the Chrome window of the "Main" profile: it alone has Adnihilator and the user's Facebook session.
param([switch]$Front, [switch]$ReloadExt, [ValidateSet("On","Off")][string]$DebugMode, [ValidateSet("On","Off")][string]$AuditMode, [string]$Dash, [string]$SetExt, [string]$ExtId, [ValidateSet('On','Off')][string]$State)
$ErrorActionPreference = 'Stop'
# Chrome derives an unpacked extension's ID from its folder: SHA-256 of the path (UTF-16), first 16 bytes as a-p nibbles.
$AdnId = -join ([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::Unicode.GetBytes((Join-Path (Split-Path $PSScriptRoot -Parent) 'fb-ad-killer')))[0..15] | ForEach-Object { [char](97 + ($_ -shr 4)); [char](97 + ($_ -band 15)) })
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
Add-Type @"
using System; using System.Runtime.InteropServices;
public class CUI { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e); }
"@
$A = [System.Windows.Automation.AutomationElement]; $S = [System.Windows.Automation.TreeScope]; $CT = [System.Windows.Automation.ControlType]
function Win { $A::RootElement.FindAll($S::Children, (New-Object System.Windows.Automation.PropertyCondition($A::ClassNameProperty, "Chrome_WidgetWin_1"))) | Where-Object { $_.Current.Name -match "Google Chrome" -and (Find $_ $CT::Button | Where-Object { $_.Current.Name -eq "Main" }) } | Select-Object -First 1 }
function Find($w, $type) { $w.FindAll($S::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $type))) }
function SelectTab($w, $pattern) { $t = Find $w $CT::TabItem | Where-Object { $_.Current.Name -match $pattern } | Select-Object -First 1; if ($t) { $t.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select(); Start-Sleep -Milliseconds 800; return $true }; return $false }
function Foreground { [CUI]::keybd_event(0x12,0,0,[UIntPtr]::Zero); [CUI]::keybd_event(0x12,0,2,[UIntPtr]::Zero); [CUI]::SetForegroundWindow([IntPtr]$w.Current.NativeWindowHandle) | Out-Null; Start-Sleep -Milliseconds 300; Focused }
# Keystrokes go to whatever has focus: never send one unless that is the Main window, or Ctrl+W could close a live tab.
function Focused { if ([CUI]::GetForegroundWindow() -ne [IntPtr]$w.Current.NativeWindowHandle) { "Chrome Main window lost focus, no keys sent"; exit 1 } }
function CloseTab { Focused; [System.Windows.Forms.SendKeys]::SendWait("^w"); Start-Sleep -Milliseconds 500 }
function OpenUrl($w, $url) {
  (Find $w $CT::Button | Where-Object { $_.Current.Name -eq "New Tab" } | Select-Object -First 1).GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); Start-Sleep -Milliseconds 800
  $o = Find $w $CT::Edit | Where-Object { $_.Current.Name -eq "Address and search bar" } | Select-Object -First 1
  $o.SetFocus(); Start-Sleep -Milliseconds 200; Focused; [System.Windows.Forms.SendKeys]::SendWait($url); Start-Sleep -Milliseconds 300
  Focused; [System.Windows.Forms.SendKeys]::SendWait("{ENTER}"); Start-Sleep -Seconds 2
}
$w = Win
if (-not $w) { "no Chrome window on the Main profile"; exit 1 }
if ($ReloadExt) {
  if (-not (SelectTab $w "^Extensions - Adnihilator")) { Foreground; OpenUrl $w "chrome://extensions/?id=$AdnId" }
  $b = Find $w $CT::Button; $back = $b | Where-Object { $_.Current.Name -match "^Adnihilator details page back button$" } | Select-Object -First 1
  $r = $b | Where-Object { $_.Current.Name -eq "Reload" -and $back -and [math]::Abs($_.Current.BoundingRectangle.Y - $back.Current.BoundingRectangle.Y) -lt 5 } | Select-Object -First 1
  $r.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); Start-Sleep -Seconds 2
  $want = (Get-Content (Join-Path $PSScriptRoot "..\fb-ad-killer\manifest.json") -Raw | ConvertFrom-Json).version_name
  $seen = Find $w $CT::Text | ForEach-Object { $_.Current.Name }
  $ok = ($seen -contains "Reloaded") -and ($seen -contains $want)
  "reload: $ok (Chrome shows the build $want = $($seen -contains $want))"; if (-not $ok) { exit 1 }
}
if ($SetExt) {
  if ($ExtId -notmatch '^[a-p]{32}$' -or -not $State) { "need -ExtId (32 letters a-p) and -State"; exit 2 }
  Foreground; OpenUrl $w "chrome://extensions/?id=$ExtId"
  $title = $w.Current.Name
  $t = Find $w $CT::Button | Where-Object { $_.Current.Name -match "^(On|Off)(, extension (enabled|disabled))?$" } | Select-Object -First 1
  if (-not $t) { "toggle not found on '$title'"; CloseTab; exit 1 }
  $isOn = $t.Current.Name -match "^On"
  if (($State -eq 'On') -ne $isOn) {
    $obj = $null
    if ($t.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$obj)) { $obj.Toggle() }
    elseif ($t.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$obj)) { $obj.Invoke() }
    else { "no toggle/invoke pattern: " + (($t.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName }) -join ',') }
    Start-Sleep -Seconds 1
  }
  $t2 = Find $w $CT::Button | Where-Object { $_.Current.Name -match "^(On|Off)(, extension (enabled|disabled))?$" } | Select-Object -First 1
  "$SetExt ($title): now '$($t2.Current.Name)'"
  CloseTab   # the details tab we opened
}
# Tick/untick a settings-page checkbox (label starts with $label) and Save.
function SetOption($label, $state) {
  Foreground; OpenUrl $w "chrome-extension://$AdnId/src/options.html"; Start-Sleep -Seconds 1
  $c = Find $w $CT::CheckBox | Where-Object { $_.Current.Name -match "^$label" } | Select-Object -First 1
  if (-not $c) { "$label checkbox not found"; CloseTab; exit 1 }
  $tp = $c.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
  if ((($tp.Current.ToggleState -eq 'On') -ne ($state -eq 'On'))) { $tp.Toggle() }
  (Find $w $CT::Button | Where-Object { $_.Current.Name -eq "Save" } | Select-Object -First 1).GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); Start-Sleep -Seconds 4
  "$label now: " + $tp.Current.ToggleState
  CloseTab
}
if ($DebugMode) { SetOption "Debug" $DebugMode }
if ($AuditMode) { SetOption "Audit mode" $AuditMode }
if ($Dash) {
  # Open the accuracy dashboard, screenshot the Chrome window, print its visible text (Claude in Chrome can't open extension pages).
  Foreground; OpenUrl $w "chrome-extension://$AdnId/src/telemetry.html"; Start-Sleep -Seconds 2
  Add-Type -AssemblyName System.Drawing
  Focused
  $r = $w.Current.BoundingRectangle
  $bmp = New-Object System.Drawing.Bitmap([int]$r.Width, [int]$r.Height)
  [System.Drawing.Graphics]::FromImage($bmp).CopyFromScreen([int]$r.X, [int]$r.Y, 0, 0, $bmp.Size)
  $bmp.Save($Dash); "saved $Dash"
  (Find $w $CT::Text | ForEach-Object { $_.Current.Name } | Where-Object { $_ }) -join ' | '
}
if ($Front) { $ok = SelectTab $w "Facebook.*Part of group"; Foreground; "facebook tab selected: $ok, foreground set" }
