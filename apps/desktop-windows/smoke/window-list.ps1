param([int]$ProcessId, [string]$Action, [string]$Title)
Add-Type @'
using System; using System.Collections.Generic; using System.Text; using System.Runtime.InteropServices;
public static class Win { public delegate bool Cb(IntPtr h, IntPtr l);
 [DllImport("user32.dll")] public static extern bool EnumWindows(Cb c, IntPtr l);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out R r);
 [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
 public struct R { public int L, T, Rt, B; }
 public static List<IntPtr> Of(uint id) { var found = new List<IntPtr>(); EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); var s = new StringBuilder(200); GetWindowText(h, s, 200); if (p == id && IsWindowVisible(h) && s.Length > 0) found.Add(h); return true; }, IntPtr.Zero); return found; } }
'@
$rows = foreach ($h in [Win]::Of($ProcessId)) { $r = New-Object Win+R; [void][Win]::GetWindowRect($h, [ref]$r); $s = New-Object Text.StringBuilder 200; [void][Win]::GetWindowText($h, $s, 200); [pscustomobject]@{ H = $h; Left = $r.L; Text = "$($s) at $($r.L),$($r.T) size $($r.Rt - $r.L)x$($r.B - $r.T)" } }
$rows = @($rows | Where-Object Text -like "Harborwall at*" | Sort-Object Left)
if ($Action -eq 'close') { $pick = if ($Title -eq 'newest') { $rows[-1] } else { $rows[0] }; [void][Win]::PostMessage($pick.H, 0x10, [IntPtr]::Zero, [IntPtr]::Zero); $pick.Text } else { $rows | ForEach-Object Text }
