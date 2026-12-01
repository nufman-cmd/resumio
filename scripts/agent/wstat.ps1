# Читает страницу из окна Edge в файл: фокус -> Ctrl+A -> Ctrl+C -> буфер.
# Использование: powershell -File wstat.ps1 -Url "https://..." -Out "C:\path\file.txt" [-Wait 9]
param(
  [string]$Url,
  [string]$Out,
  [int]$Wait = 9,
  [switch]$NoNav,
  [int]$Down = 0
)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
}
"@
function Focus($h) {
  $fg = [W]::GetForegroundWindow()
  $t1 = [W]::GetWindowThreadProcessId($fg, [IntPtr]::Zero)
  $t2 = [W]::GetCurrentThreadId()
  [void][W]::AttachThreadInput($t2, $t1, $true)
  [void][W]::ShowWindow($h, 9)
  [void][W]::SetForegroundWindow($h)
  [void][W]::AttachThreadInput($t2, $t1, $false)
  Start-Sleep -Milliseconds 400
}
$edge = Get-Process msedge | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $edge) { Write-Error "нет окна Edge"; exit 1 }
$h = $edge.MainWindowHandle
Focus $h
if (-not $NoNav) {
  $root0 = [System.Windows.Automation.AutomationElement]::FromHandle($h)
$edits = $root0.FindAll(
  [System.Windows.Automation.TreeScope]::Descendants,
  (New-Object System.Windows.Automation.PropertyCondition(
     [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
     [System.Windows.Automation.ControlType]::Edit)))
$ab = $null
$names = @()
foreach ($e in $edits) {
  $n = "" + $e.Current.Name
  $names += $n
  if ($n -like "*дресн*" -or $n -like "http*" -or $n -like "*Адрес*") { $ab = $e; break }
}
if (-not $ab) {
  Write-Host ("Edits: " + ($names -join " | "))
  Write-Error "адресная строка не найдена"; exit 4
}
$vp = $ab.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
$vp.SetValue($Url)
Start-Sleep -Milliseconds 400
[System.Windows.Forms.SendKeys]::SendWait("{ENTER}")
Start-Sleep -Seconds $Wait
}
if ($Down -gt 0) {
  Focus $h
  # Клик по пустому месту страницы не нужен: PGDN работает по фокусу документа.
  for ($i = 0; $i -lt $Down; $i++) {
    [System.Windows.Forms.SendKeys]::SendWait("{PGDN}")
    Start-Sleep -Milliseconds 700
  }
  Start-Sleep -Seconds 2
}
# Текст страницы читаем через UIA TextPattern: буфер и фокус тут не нужны,
# а Ctrl+A после Ctrl+L попадал в адресную строку и копировал URL.
$root = [System.Windows.Automation.AutomationElement]::FromHandle($h)
$cond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
  [System.Windows.Automation.ControlType]::Document)
$doc = $null
$deadline = (Get-Date).AddSeconds(8)
while (-not $doc -and (Get-Date) -lt $deadline) {
  $docs = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
  foreach ($d in $docs) {
    if ($d.Current.Name -and $d.Current.Name.Trim() -ne "") { $doc = $d; break }
  }
  if (-not $doc) { Start-Sleep -Milliseconds 500 }
}
if (-not $doc) { Write-Error "документ не найден"; exit 2 }
$txt = ""
try {
  $tp = $doc.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern)
  $txt = $tp.DocumentRange.GetText(-1)
} catch {
  Write-Error ("TextPattern недоступен: " + $_.Exception.Message); exit 3
}
[System.IO.File]::WriteAllText($Out, $txt, [System.Text.Encoding]::UTF8)
Write-Host ("title='" + $doc.Current.Name + "' chars=" + $txt.Length + " -> " + $Out)
