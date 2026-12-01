param([int]$X, [int]$Y)

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W2 {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L; public int T; public int R; public int B; }
}
"@

# -4 = DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2: координаты и курсор в физических пикселях
[void][W2]::SetProcessDpiAwarenessContext([IntPtr](-4))

$p = Get-Process browser -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }
if (-not $p) { "ERR: no browser window"; exit 1 }
$h = $p[0].MainWindowHandle

$r = New-Object W2+RECT
[void][W2]::GetWindowRect($h, [ref]$r)
"hwnd=$h rect=$($r.L),$($r.T)..$($r.R),$($r.B)"

if ($X -lt $r.L -or $X -gt $r.R -or $Y -lt $r.T -or $Y -gt $r.B) { "ERR: point outside window"; exit 2 }

[void][W2]::ShowWindow($h, 9)          # SW_RESTORE
$fgBefore = [W2]::GetForegroundWindow()
$fgThread = [W2]::GetWindowThreadProcessId($fgBefore, [IntPtr]::Zero)
$myThread = [W2]::GetCurrentThreadId()
[void][W2]::AttachThreadInput($myThread, $fgThread, $true)
[void][W2]::BringWindowToTop($h)
[void][W2]::SetForegroundWindow($h)
[void][W2]::AttachThreadInput($myThread, $fgThread, $false)
Start-Sleep -Milliseconds 500

$fg = [W2]::GetForegroundWindow()
"fg_before=$fgBefore fg_now=$fg target=$h match=$($fg -eq $h)"

$old = New-Object W2+POINT
[void][W2]::GetCursorPos([ref]$old)
[void][W2]::SetCursorPos($X, $Y)
Start-Sleep -Milliseconds 150
$now = New-Object W2+POINT
[void][W2]::GetCursorPos([ref]$now)
"cursor=$($now.X),$($now.Y) asked=$X,$Y"

[W2]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
Start-Sleep -Milliseconds 80
[W2]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
Start-Sleep -Milliseconds 400
[void][W2]::SetCursorPos($old.X, $old.Y)
"click done, cursor restored"
