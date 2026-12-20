export const ATOMIC_GUARDIAN_SOURCE = String.raw`
public sealed class CairnAtomicGuardian : IDisposable {
  // The run ceiling lives here because the supervisor files compile this class alone; it only caps the run a caller asks for.
  public const long MaxRun = 7200000;
  [StructLayout(LayoutKind.Sequential)] struct Startup { public int Size; public IntPtr Reserved, Desktop, Title; public uint PositionX, PositionY, Width, Height, CharsX, CharsY, Fill, Flags; public ushort Show, ReservedSize; public IntPtr ReservedBytes, Input, Output, Error; }
  [StructLayout(LayoutKind.Sequential)] struct Child { public IntPtr Process, Thread; public uint Pid, Tid; }
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll")] public static extern ulong GetTickCount64();
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int kind);
  [DllImport("kernel32.dll")] static extern uint GetFileType(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetStdHandle(int kind, IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool all, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string directory, ref Startup startup, out Child child);
  readonly System.Threading.EventWaitHandle shutdown, cancel;
  readonly IntPtr guardian;
  readonly string root;
  public readonly long RunUntil;
  public readonly int Grace;
  public int Pid { get; private set; }
  public string CreationTime { get { return Birth(guardian); } }
  public static long Now { get { return checked((long)GetTickCount64()); } }
  public static IntPtr CurrentProcess { get { return GetCurrentProcess(); } }
  public static string Birth(IntPtr process) { long creation, exit, kernel, user; if (!GetProcessTimes(process, out creation, out exit, out kernel, out user)) throw new Win32Exception(Marshal.GetLastWin32Error(), "GetProcessTimes"); return creation.ToString(System.Globalization.CultureInfo.InvariantCulture); }
  static uint ExitCode(IntPtr process) { uint code; if (!GetExitCodeProcess(process, out code)) throw new Win32Exception(Marshal.GetLastWin32Error(), "GetExitCodeProcess"); return code; }
  public static long CleanupUntil(long now, long runUntil, int grace) { return Math.Min(checked(now + grace), checked(runUntil + grace)); }
  public static uint RemainingAt(long until, long now) { if (now < 0) throw new ArgumentOutOfRangeException("now"); return until <= now ? 0 : (uint)Math.Min(uint.MaxValue - 1L, until - now); }
  public static uint Remaining(long until) { return RemainingAt(until, Now); }
  public static long KillAt(long cutoff, int grace) { return checked(cutoff - Math.Min(1000, grace / 2)); }
  public static long SupervisorUntil(long cutoff, int grace) { return Math.Max(0, checked(KillAt(cutoff, grace) - Math.Max(1, Math.Min(250, grace / 4)))); }
  public static long ValidateCutoff(long cutoff, long started, long runUntil, int grace) { if (cutoff < started || cutoff > checked(runUntil + grace)) throw new Exception("cleanup cutoff outside run window"); return cutoff; }
  static void ValidateWindow(long started, long runUntil, int grace) { if (started < 0 || runUntil <= started || runUntil - started > MaxRun || grace < 1 || grace > 10000) throw new Exception("invalid guardian window"); }
  static string EventName(string root, string kind) { return @"Local\" + System.IO.Path.GetFileName(root) + "-" + kind; }
  public static IntPtr Open(int pid, string birth) {
    IntPtr process = OpenProcess(0x101001, false, pid);
    if (process == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcess identity");
    try { if (Birth(process) != birth) throw new Exception("creation FILETIME mismatch"); return process; }
    catch { CloseHandle(process); throw; }
  }
  public static void RequireGone(IntPtr process) { if (WaitForSingleObject(process, 0) != 0) throw new Exception("exact identity is not confirmed gone"); }
  public static void Kill(IntPtr process) { if (!TerminateProcess(process, 0x4341)) throw new Win32Exception(Marshal.GetLastWin32Error(), "TerminateProcess exact handle"); }
  public CairnAtomicGuardian(string root, string executable, long started, long runUntil, int grace) {
    ValidateWindow(started, runUntil, grace);
    this.root = root; RunUntil = runUntil; Grace = grace;
    shutdown = new System.Threading.EventWaitHandle(false, System.Threading.EventResetMode.ManualReset, EventName(root, "shutdown"));
    cancel = new System.Threading.EventWaitHandle(false, System.Threading.EventResetMode.ManualReset, EventName(root, "cancel"));
    try {
      if ((executable + root).IndexOfAny(new char[] {'"', '\r', '\n'}) >= 0) throw new Exception("invalid fixed launcher path");
      int supervisor = System.Diagnostics.Process.GetCurrentProcess().Id;
      string command = "\"" + executable + "\" \"" + root + "\" " + supervisor + " " + Birth(GetCurrentProcess()) + " " + started + " " + runUntil + " " + grace;
      Startup startup = new Startup(); startup.Size = Marshal.SizeOf(typeof(Startup));
      Child child;
      if (!CreateProcessW(executable, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, false, 8, IntPtr.Zero, root, ref startup, out child)) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcess guardian");
      guardian = child.Process; Pid = checked((int)child.Pid); CloseHandle(child.Thread);
      uint armedState = WaitForSingleObject(guardian, 0);
      while (true) {
        if (Remaining(runUntil) == 0 || armedState != 258) {
          string error = System.IO.Path.Combine(root, "guardian-error");
          throw new Exception("guardian not armed: " + (System.IO.File.Exists(error) ? System.IO.File.ReadAllText(error) : "no error receipt, exit=" + ExitCode(guardian)));
        }
        if (System.IO.File.Exists(System.IO.Path.Combine(root, "armed"))) {
          try {
            string receipt = System.IO.File.ReadAllText(System.IO.Path.Combine(root, "armed"));
            if (receipt != Pid + ":" + CreationTime + ":no-pipes") throw new Exception("guardian acknowledgement mismatch");
            break;
          } catch (System.IO.IOException failure) {
            if (failure.HResult != unchecked((int)0x80070020)) throw;
          }
        }
        armedState = WaitForSingleObject(guardian, Math.Min(20, Remaining(runUntil)));
      }
    } catch {
      try { if (guardian != IntPtr.Zero) { if (WaitForSingleObject(guardian, 0) == 258) Kill(guardian); if (WaitForSingleObject(guardian, Remaining(CleanupUntil(Now, RunUntil, Grace))) != 0) throw new Exception("unarmed guardian cleanup unconfirmed"); } }
      finally { Dispose(); }
      throw;
    }
  }
  public uint Wait(IntPtr worker) {
    uint answer = WaitForMultipleObjects(3, new IntPtr[] { worker, guardian, cancel.SafeWaitHandle.DangerousGetHandle() }, false, Remaining(RunUntil));
    if (answer != 0 && answer != 1 && answer != 2 && answer != 258) throw new Win32Exception(Marshal.GetLastWin32Error(), "worker wait");
    return answer;
  }
  public long BeginCleanup() {
    long cutoff = CleanupUntil(Now, RunUntil, Grace);
    System.IO.File.WriteAllText(System.IO.Path.Combine(root, "cleanup-until"), cutoff.ToString(System.Globalization.CultureInfo.InvariantCulture));
    shutdown.Set(); return SupervisorUntil(cutoff, Grace);
  }
  public static void Guard(string root, int pid, string birth, long started, long runUntil, int grace) {
    ValidateWindow(started, runUntil, grace);
    IntPtr supervisor = Open(pid, birth);
    System.Collections.Generic.List<IntPtr> stdio = new System.Collections.Generic.List<IntPtr>();
    long finalCutoff = checked(runUntil + grace);
    try {
      using (System.Threading.EventWaitHandle shutdown = System.Threading.EventWaitHandle.OpenExisting(EventName(root, "shutdown")))
      using (System.Threading.EventWaitHandle cancel = System.Threading.EventWaitHandle.OpenExisting(EventName(root, "cancel"))) {
        foreach (int kind in new int[] { -10, -11, -12 }) {
          if (GetFileType(GetStdHandle(kind)) == 3) throw new Exception("guardian inherited a pipe");
          IntPtr nul = CreateFileW("NUL", 0xc0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
          if (nul == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error(), "open guardian NUL");
          stdio.Add(nul);
          if (!SetStdHandle(kind, nul) || GetFileType(GetStdHandle(kind)) != 2) throw new Exception("guardian NUL stdio unconfirmed");
        }
        System.IO.File.WriteAllText(System.IO.Path.Combine(root, "armed.tmp"), System.Diagnostics.Process.GetCurrentProcess().Id + ":" + Birth(GetCurrentProcess()) + ":no-pipes");
        System.IO.File.Move(System.IO.Path.Combine(root, "armed.tmp"), System.IO.Path.Combine(root, "armed"));
        uint reason = WaitForMultipleObjects(2, new IntPtr[] { supervisor, shutdown.SafeWaitHandle.DangerousGetHandle() }, false, Remaining(runUntil));
        if (reason != 0) {
          finalCutoff = CleanupUntil(Now, runUntil, grace);
          if (reason != 1 && reason != 258) throw new Win32Exception(Marshal.GetLastWin32Error(), "guardian wait");
          long cutoff = finalCutoff;
          if (reason == 1) cutoff = Math.Min(cutoff, ValidateCutoff(long.Parse(System.IO.File.ReadAllText(System.IO.Path.Combine(root, "cleanup-until")), System.Globalization.CultureInfo.InvariantCulture), started, runUntil, grace));
          finalCutoff = cutoff;
          cancel.Set();
          long killAt = KillAt(cutoff, grace);
          if (WaitForSingleObject(supervisor, Remaining(killAt)) != 0) Kill(supervisor);
          if (WaitForSingleObject(supervisor, Remaining(cutoff)) != 0) throw new Exception("supervisor termination unconfirmed");
        }
        RequireGone(supervisor);
        long confirmedAt = Now;
        if (confirmedAt > finalCutoff) throw new Exception("supervisor shutdown exceeded shared cutoff");
        System.IO.File.WriteAllText(System.IO.Path.Combine(root, "guardian-done"), confirmedAt + ":" + finalCutoff);
      }
    } catch {
      if (WaitForSingleObject(supervisor, 0) == 258) Kill(supervisor);
      if (WaitForSingleObject(supervisor, Remaining(finalCutoff)) != 0) throw new Exception("guardian failure cleanup unconfirmed");
      throw;
    } finally { foreach (IntPtr handle in stdio) CloseHandle(handle); CloseHandle(supervisor); }
  }
  public static int Main(string[] arguments) {
    if (arguments.Length != 6) return 1;
    try { Guard(arguments[0], int.Parse(arguments[1]), arguments[2], long.Parse(arguments[3]), long.Parse(arguments[4]), int.Parse(arguments[5])); return 0; }
    catch (Exception failure) { System.IO.File.WriteAllText(System.IO.Path.Combine(arguments[0], "guardian-error"), failure.Message); return 1; }
  }
  public void Dispose() {
    if (guardian != IntPtr.Zero) CloseHandle(guardian);
    shutdown.Dispose(); cancel.Dispose();
  }
}`;
