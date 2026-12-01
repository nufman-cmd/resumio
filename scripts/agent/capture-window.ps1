param([long]$Hwnd = 329070, [string]$Out = "C:\Users\maxis\AppData\Local\hermes\cache\scratch\win.png")

Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class R3 {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L; public int T; public int R; public int B; }
}
"@
[void][R3]::SetProcessDpiAwarenessContext([IntPtr](-4))

$h = [IntPtr]$Hwnd
$fgBefore = [R3]::GetForegroundWindow()
"fg_before=$fgBefore iconic=$([R3]::IsIconic($h))"

# SW_SHOWNOACTIVATE: показать без передачи фокуса
[void][R3]::ShowWindow($h, 4)
Start-Sleep -Milliseconds 700

$r = New-Object R3+RECT
[void][R3]::GetWindowRect($h, [ref]$r)
$w = $r.R - $r.L; $hh = $r.B - $r.T
"restored ${w}x${hh}; fg_now=$([R3]::GetForegroundWindow()) (focus kept: $([R3]::GetForegroundWindow() -eq $fgBefore))"

$bmp = New-Object System.Drawing.Bitmap $w, $hh
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
$ok = [R3]::PrintWindow($h, $hdc, 2)
$g.ReleaseHdc($hdc); $g.Dispose()
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
"PrintWindow=$ok saved=$Out"

# обратно в минимум, чтобы не мешать
[void][R3]::ShowWindow($h, 6)
"minimized again; fg=$([R3]::GetForegroundWindow())"
