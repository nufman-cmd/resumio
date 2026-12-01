param([long]$Hwnd)
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class GR {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L; public int T; public int R; public int B; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
}
"@
[void][GR]::SetProcessDpiAwarenessContext([IntPtr](-4))
$h = [IntPtr]$Hwnd
$wr = New-Object GR+RECT
[void][GR]::GetWindowRect($h, [ref]$wr)
$cr = New-Object GR+RECT
[void][GR]::GetClientRect($h, [ref]$cr)
$p = New-Object GR+POINT
$p.X = 0; $p.Y = 0
[void][GR]::ClientToScreen($h, [ref]$p)
"window=$($wr.L),$($wr.T)..$($wr.R),$($wr.B)"
"client_origin=$($p.X),$($p.Y) client_size=$($cr.R - $cr.L)x$($cr.B - $cr.T)"
