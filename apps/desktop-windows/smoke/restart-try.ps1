param([string]$Exe)
Add-Type @'
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class T { public delegate bool Cb(IntPtr h, IntPtr l);
 [DllImport("user32.dll")] public static extern bool EnumWindows(Cb c, IntPtr l);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
 public static IntPtr Find(uint id, string cls, string title) { IntPtr hit = IntPtr.Zero; EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p != id) return true; var c = new StringBuilder(200); GetClassName(h, c, 200); var t = new StringBuilder(200); GetWindowText(h, t, 200); if ((!string.IsNullOrEmpty(cls) && c.ToString() == cls) || (!string.IsNullOrEmpty(title) && t.ToString() == title && IsWindowVisible(h))) hit = h; return true; }, IntPtr.Zero); return hit; } }
'@
$name = [IO.Path]::GetFileNameWithoutExtension($Exe)
function Wait-Until([scriptblock]$Read, [string]$What) { $end = (Get-Date).AddSeconds(12); while ((Get-Date) -lt $end) { $v = & $Read; if ($v) { return $v }; Start-Sleep -Milliseconds 150 }; throw "never happened: $What" }
$first = Start-Process $Exe -PassThru
$current = $first.Id
try {
  foreach ($hidden in $false, $true) {
    $tray = Wait-Until { $h = [T]::Find($current, 'tray_icon_app', $null); if ($h -ne [IntPtr]::Zero) { $h } } 'tray icon'
    $win = Wait-Until { $h = [T]::Find($current, $null, 'Harborwall'); if ($h -ne [IntPtr]::Zero) { $h } } 'window'
    if ($hidden) { [void][T]::PostMessage($win, 0x10, [IntPtr]::Zero, [IntPtr]::Zero); [void](Wait-Until { [T]::Find($current, $null, 'Harborwall') -eq [IntPtr]::Zero } 'window hidden') }
    [void][T]::PostMessage($tray, 0x111, [IntPtr]1007, [IntPtr]::Zero)
    [void](Wait-Until { -not (Get-Process -Id $current -ErrorAction SilentlyContinue) } 'old one gone')
    $new = Wait-Until { Get-Process $name -ErrorAction SilentlyContinue | Where-Object Id -ne $current } 'new one started'
    [void](Wait-Until { [T]::Find($new.Id, $null, 'Harborwall') -ne [IntPtr]::Zero } 'new window on screen')
    Start-Sleep -Milliseconds 1500
    "ok - restarted, started hidden in tray: $hidden, old $current, new $($new.Id), copies running: $(@(Get-Process $name).Count), same file: $($new.Path -eq $Exe)"
    $current = $new.Id
  }
} catch { "NOT OK - $_"; exit 1 } finally { Get-Process $name -ErrorAction SilentlyContinue | Where-Object Path -eq $Exe | Stop-Process -Force }
