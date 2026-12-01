param([long]$Hwnd)

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class FC {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
}
"@
$h = [IntPtr]$Hwnd
[void][FC]::ShowWindow($h, 9)
$fgBefore = [FC]::GetForegroundWindow()
$fgT = [FC]::GetWindowThreadProcessId($fgBefore, [IntPtr]::Zero)
$myT = [FC]::GetCurrentThreadId()
[void][FC]::AttachThreadInput($myT, $fgT, $true)
[void][FC]::BringWindowToTop($h)
[void][FC]::SetForegroundWindow($h)
[void][FC]::AttachThreadInput($myT, $fgT, $false)
Start-Sleep -Milliseconds 600
"fg_now=$([FC]::GetForegroundWindow()) target=$h match=$([FC]::GetForegroundWindow() -eq $h)"
