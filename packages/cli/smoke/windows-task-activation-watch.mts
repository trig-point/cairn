// Logs every console or Windows Terminal window that opens, with the process chain behind it.
const WATCH_SCRIPT = String.raw`$ErrorActionPreference = 'Continue'
Add-Type -TypeDefinition @'
using System; using System.Text; using System.IO; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class WindowWatch {
  delegate void WinEventDelegate(IntPtr hookHandle, uint eventType, IntPtr windowHandle, int objectId, int childId, uint thread, uint time);
  [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint minEvent, uint maxEvent, IntPtr module, WinEventDelegate callback, uint processId, uint threadId, uint flags);
  [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hookHandle);
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr windowHandle, out int processId);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr windowHandle, StringBuilder text, int capacity);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr windowHandle, StringBuilder text, int capacity);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr windowHandle, uint flags);
  [StructLayout(LayoutKind.Sequential)] public struct MSG { public IntPtr window; public uint message; public IntPtr wordParameter; public IntPtr longParameter; public uint time; public int pointX; public int pointY; }
  [DllImport("user32.dll")] static extern bool PeekMessage(out MSG message, IntPtr windowHandle, uint minMessage, uint maxMessage, uint remove);
  [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG message);
  [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG message);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct PE32 { public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID; public uint th32ModuleID; public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string szExeFile; }
  [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snapshot, ref PE32 entry);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern bool Process32NextW(IntPtr snapshot, ref PE32 entry);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  static string outPath; static WinEventDelegate keep; static HashSet<uint> older = new HashSet<uint>(); static HashSet<uint> recent = new HashSet<uint>(); static Dictionary<uint, PE32> lastMap = new Dictionary<uint, PE32>();
  static Dictionary<uint, PE32> Snap() {
    var map = new Dictionary<uint, PE32>();
    IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
    PE32 entry = new PE32(); entry.dwSize = (uint)Marshal.SizeOf(typeof(PE32));
    if (Process32FirstW(snapshot, ref entry)) { do { map[entry.th32ProcessID] = entry; } while (Process32NextW(snapshot, ref entry)); }
    CloseHandle(snapshot); return map;
  }
  static string ChainIn(Dictionary<uint, PE32> map, uint start) {
    var text = new StringBuilder(); uint current = start;
    for (int depth = 0; depth < 6 && map.ContainsKey(current); depth++) { var process = map[current]; text.Append(" <- " + process.szExeFile + "(" + process.th32ProcessID + ")"); current = process.th32ParentProcessID; }
    return text.ToString();
  }
  public static void Run(int seconds, string path) {
    outPath = path; keep = new WinEventDelegate(Callback);
    IntPtr hook = SetWinEventHook(0x8002, 0x8002, IntPtr.Zero, keep, 0, 0, 0);
    File.AppendAllText(outPath, DateTime.Now.ToString("HH:mm:ss") + " watch started hook=" + (hook != IntPtr.Zero) + "\r\n");
    DateTime end = DateTime.Now.AddSeconds(seconds); MSG message; DateTime nextSnap = DateTime.Now;
    while (DateTime.Now < end) {
      while (PeekMessage(out message, IntPtr.Zero, 0, 0, 1)) { TranslateMessage(ref message); DispatchMessage(ref message); }
      if (DateTime.Now >= nextSnap) { older = recent; lastMap = Snap(); recent = new HashSet<uint>(lastMap.Keys); nextSnap = DateTime.Now.AddMilliseconds(250); }
      System.Threading.Thread.Sleep(5);
    }
    UnhookWinEvent(hook);
    File.AppendAllText(outPath, DateTime.Now.ToString("HH:mm:ss") + " watch ended\r\n");
  }
  static void Callback(IntPtr hookHandle, uint eventType, IntPtr windowHandle, int objectId, int childId, uint thread, uint time) {
    if (objectId != 0 || windowHandle == IntPtr.Zero) return;
    if (GetAncestor(windowHandle, 2) != windowHandle) return;
    StringBuilder className = new StringBuilder(100); GetClassName(windowHandle, className, 100); string windowClass = className.ToString();
    if (windowClass != "ConsoleWindowClass" && windowClass != "CASCADIA_HOSTING_WINDOW_CLASS") return;
    int windowProcess; GetWindowThreadProcessId(windowHandle, out windowProcess);
    StringBuilder title = new StringBuilder(200); GetWindowText(windowHandle, title, 200);
    var now = Snap(); var created = new StringBuilder();
    foreach (var pair in now) { if (!older.Contains(pair.Key)) { string image = pair.Value.szExeFile.ToLowerInvariant(); if (image == "conhost.exe" || image == "openconsole.exe") continue; var merged = new Dictionary<uint, PE32>(lastMap); foreach (var other in now) merged[other.Key] = other.Value; created.Append("\r\n    new: " + pair.Value.szExeFile + "(" + pair.Key + ")" + ChainIn(merged, pair.Value.th32ParentProcessID)); } }
    File.AppendAllText(outPath, DateTime.Now.ToString("HH:mm:ss.fff") + " " + windowClass + " title=" + title + ChainIn(now, (uint)windowProcess) + created.ToString() + "\r\n");
  }
}
'@
[WindowWatch]::Run({{SECONDS}}, '{{LOG}}')
`;

/** The recorder script, with how long it watches and where it logs filled in. */
export const windowWatchScript = (seconds: number, log: string): string =>
  WATCH_SCRIPT.replace("{{SECONDS}}", () => String(seconds)).replace("{{LOG}}", () => log.replaceAll("'", "''"));
