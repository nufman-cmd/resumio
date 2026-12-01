param([long]$Hwnd, [int]$X, [int]$Y)

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class EC {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L; public int T; public int R; public int B; }
}
"@
[void][EC]::SetProcessDpiAwarenessContext([IntPtr](-4))

$h = [IntPtr]$Hwnd
[void][EC]::ShowWindow($h, 9)
$fgBefore = [EC]::GetForegroundWindow()
$fgT = [EC]::GetWindowThreadProcessId($fgBefore, [IntPtr]::Zero)
$myT = [EC]::GetCurrentThreadId()
[void][EC]::AttachThreadInput($myT, $fgT, $true)
[void][EC]::BringWindowToTop($h)
[void][EC]::SetForegroundWindow($h)
[void][EC]::AttachThreadInput($myT, $fgT, $false)
Start-Sleep -Milliseconds 500

$r = New-Object EC+RECT
[void][EC]::GetWindowRect($h, [ref]$r)
"rect=$($r.L),$($r.T)..$($r.R),$($r.B) fg_match=$([EC]::GetForegroundWindow() -eq $h)"

$old = New-Object EC+POINT
[void][EC]::GetCursorPos([ref]$old)
[void][EC]::SetCursorPos($X, $Y)
Start-Sleep -Milliseconds 150
$now = New-Object EC+POINT
[void][EC]::GetCursorPos([ref]$now)
"cursor=$($now.X),$($now.Y)"

[EC]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
Start-Sleep -Milliseconds 90
[EC]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
Start-Sleep -Milliseconds 400
[void][EC]::SetCursorPos($old.X, $old.Y)
"clicked $X,$Y"
