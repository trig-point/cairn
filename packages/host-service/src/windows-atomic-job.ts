export const ATOMIC_JOB_SOURCE = String.raw`using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public sealed class CairnAtomicJob : IDisposable {
  [StructLayout(LayoutKind.Sequential)] struct BasicLimit { public long ProcessTime, JobTime; public uint Flags; public UIntPtr Minimum, Maximum; public uint ActiveLimit; public UIntPtr Affinity; public uint Priority, Scheduling; }
  [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes; }
  [StructLayout(LayoutKind.Sequential)] struct Limits { public BasicLimit Basic; public IoCounters Io; public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob; }
  [StructLayout(LayoutKind.Sequential)] struct Accounting { public long User, Kernel, PeriodUser, PeriodKernel; public uint Faults, Total, Active, Terminated; }
  [StructLayout(LayoutKind.Sequential)] public struct Startup { public int Size; public IntPtr Reserved, Desktop, Title; public uint PositionX, PositionY, Width, Height, CharsX, CharsY, Fill, Flags; public ushort Show, ReservedSize; public IntPtr ReservedBytes, Input, Output, Error; }
  [StructLayout(LayoutKind.Sequential)] struct ExtendedStartup { public Startup Startup; public IntPtr Attributes; }
  [StructLayout(LayoutKind.Sequential)] struct Security { public int Length; public IntPtr Descriptor; public bool Inherit; }
  [StructLayout(LayoutKind.Sequential)] public struct Child { public IntPtr Process, Thread; public uint Pid, Tid; }
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, int size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, out Limits limits, int size, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting counts, int size, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, uint flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string directory, ref ExtendedStartup startup, out Child child);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateFileW(string name, uint access, uint share, ref Security security, uint disposition, uint flags, IntPtr template);
  [DllImport("ntdll.dll")] static extern int NtQueryObject(IntPtr handle, int kind, byte[] information, int length, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess, out IntPtr target, uint access, bool inherit, uint options);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int kind);
  [DllImport("kernel32.dll")] static extern ulong GetTickCount64();
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetHandleInformation(IntPtr handle, out uint flags);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  IntPtr job;
  public long Handle { get { return job.ToInt64(); } }
  static void Check(bool result, string operation) { if (!result) { int code = Marshal.GetLastWin32Error(); throw new Win32Exception(code, operation + " (" + code + ")"); } }
  public CairnAtomicJob() {
    job = CreateJobObject(IntPtr.Zero, null);
    Check(job != IntPtr.Zero, "CreateJobObject");
    try {
      Limits limits = new Limits(); limits.Basic.Flags = 0x2000;
      Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Limits))), "SetInformationJobObject");
      Limits actual; uint flags;
      Check(QueryInformationJobObject(job, 9, out actual, Marshal.SizeOf(typeof(Limits)), IntPtr.Zero), "QueryInformationJobObject limits");
      Check(GetHandleInformation(job, out flags), "GetHandleInformation");
      if (actual.Basic.Flags != 0x2000 || (flags & 1) != 0) throw new Exception("job limits or inheritance mismatch");
    } catch { Dispose(); throw; }
  }
  public Child Create(string executable, string command, string directory, string fault, long cleanupUntil = long.MaxValue) {
    IntPtr size = IntPtr.Zero, list = IntPtr.Zero, handles = IntPtr.Zero, restricted = IntPtr.Zero;
    bool initialized = false, created = false; Child child = new Child();
    try {
      InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
      if (size == IntPtr.Zero || Marshal.GetLastWin32Error() != 122) throw new Exception("attribute size unavailable");
      list = Marshal.AllocHGlobal(size);
      Check(InitializeProcThreadAttributeList(list, 1, 0, ref size), "InitializeProcThreadAttributeList"); initialized = true;
      handles = Marshal.AllocHGlobal(IntPtr.Size);
      IntPtr memberJob = job;
      if (fault == "assignment") { Check(DuplicateHandle(GetCurrentProcess(), job, GetCurrentProcess(), out restricted, 4, false, 0), "query-only job handle"); memberJob = restricted; }
      Marshal.WriteIntPtr(handles, memberJob);
      Check(UpdateProcThreadAttribute(list, 0, new IntPtr(fault == "attribute" ? 0x7fffffff : 0x2000d), handles, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero), "UpdateProcThreadAttribute JOB_LIST");
      ExtendedStartup startup = new ExtendedStartup(); startup.Startup.Size = Marshal.SizeOf(typeof(ExtendedStartup)); startup.Attributes = list;
      Check(CreateProcessW(executable, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, false, 0x80004, IntPtr.Zero, directory, ref startup, out child), "CreateProcessW JOB_LIST");
      created = true;
      if (fault == "post-create") {
        System.IO.File.WriteAllText(System.IO.Path.Combine(directory, "startup"), child.Pid + ":" + Birth(child.Process));
        using (System.Threading.ManualResetEvent pause = new System.Threading.ManualResetEvent(false)) pause.WaitOne();
      }
      return child;
    } catch {
      if (created) {
        try { try { Terminate(); } finally { long now = checked((long)GetTickCount64()); CleanupChild(child, cleanupUntil <= now ? 0 : (uint)Math.Min(10000L, cleanupUntil - now)); } }
        finally { CloseHandle(child.Thread); CloseHandle(child.Process); }
      }
      throw;
    } finally {
      if (restricted != IntPtr.Zero) CloseHandle(restricted);
      if (initialized) DeleteProcThreadAttributeList(list);
      if (handles != IntPtr.Zero) Marshal.FreeHGlobal(handles);
      if (list != IntPtr.Zero) Marshal.FreeHGlobal(list);
    }
  }
  static IntPtr OpenNull(bool write) {
    Security security = new Security(); security.Length = Marshal.SizeOf(typeof(Security)); security.Inherit = true;
    IntPtr handle = CreateFileW("NUL", write ? 0x40000000u : 0x80000000u, 3, ref security, 3, 0x80, IntPtr.Zero);
    Check(handle != new IntPtr(-1), "open NUL");
    return handle;
  }
  static Child Spawn(string executable, string command, string directory, IntPtr memberJob, bool suspended, IntPtr[] inherited = null) {
    IntPtr[] endpoints = inherited ?? new IntPtr[3];
    if (endpoints.Length != 3) throw new ArgumentException("exactly three stdio handles are required");
    IntPtr size = IntPtr.Zero, list = IntPtr.Zero, handles = IntPtr.Zero, jobs = IntPtr.Zero;
    bool initialized = false; Child child = new Child();
    try {
      if (inherited == null) for (int index = 0; index < 3; index++) endpoints[index] = OpenNull(index != 0);
      int count = memberJob == IntPtr.Zero ? 1 : 2;
      InitializeProcThreadAttributeList(IntPtr.Zero, count, 0, ref size);
      if (size == IntPtr.Zero || Marshal.GetLastWin32Error() != 122) throw new Exception("attribute size unavailable");
      list = Marshal.AllocHGlobal(size);
      Check(InitializeProcThreadAttributeList(list, count, 0, ref size), "InitializeProcThreadAttributeList"); initialized = true;
      handles = Marshal.AllocHGlobal(3 * IntPtr.Size);
      for (int index = 0; index < 3; index++) Marshal.WriteIntPtr(handles, index * IntPtr.Size, endpoints[index]);
      Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x20002), handles, new IntPtr(3 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero), "UpdateProcThreadAttribute HANDLE_LIST");
      if (memberJob != IntPtr.Zero) {
        jobs = Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(jobs, memberJob);
        Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x2000d), jobs, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero), "UpdateProcThreadAttribute JOB_LIST");
      }
      ExtendedStartup startup = new ExtendedStartup(); startup.Startup.Size = Marshal.SizeOf(typeof(ExtendedStartup)); startup.Attributes = list;
      startup.Startup.Flags = 0x100; startup.Startup.Input = endpoints[0]; startup.Startup.Output = endpoints[1]; startup.Startup.Error = endpoints[2];
      Check(CreateProcessW(executable, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, true, 0x08080000u | (suspended ? 4u : 0u), IntPtr.Zero, directory, ref startup, out child), "CreateProcessW");
      return child;
    } finally {
      if (initialized) DeleteProcThreadAttributeList(list);
      if (inherited == null) foreach (IntPtr endpoint in endpoints) if (endpoint != IntPtr.Zero) CloseHandle(endpoint);
      if (jobs != IntPtr.Zero) Marshal.FreeHGlobal(jobs);
      if (handles != IntPtr.Zero) Marshal.FreeHGlobal(handles);
      if (list != IntPtr.Zero) Marshal.FreeHGlobal(list);
    }
  }
  public static Child Launch(string executable, string command, string directory) { return Spawn(executable, command, directory, IntPtr.Zero, false); }
  public static Child LaunchRelay(string executable, string command, string directory) {
    IntPtr[] endpoints = new IntPtr[3];
    try {
      endpoints[0] = OpenNull(false);
      for (int index = 1; index < 3; index++) Check(DuplicateHandle(GetCurrentProcess(), GetStdHandle(index == 1 ? -11 : -12), GetCurrentProcess(), out endpoints[index], 0, true, 2), "duplicate relay handle");
      return Spawn(executable, command, directory, IntPtr.Zero, false, endpoints);
    } finally { foreach (IntPtr endpoint in endpoints) if (endpoint != IntPtr.Zero) CloseHandle(endpoint); }
  }
  public Child Start(string executable, string command, string directory) { return Spawn(executable, command, directory, job, true); }
  public Child StartPiped(string executable, string command, string directory, IntPtr[] endpoints) { return Spawn(executable, command, directory, job, true, endpoints); }
  /** Counts every handle to this job in every process, so a holder nobody planned for refuses the run. */
  public void RequireSoleHandle() {
    byte[] information = new byte[56];
    int status = NtQueryObject(job, 0, information, information.Length, IntPtr.Zero);
    if (status != 0) throw new Exception("job handle count unavailable (" + status + ")");
    uint count = BitConverter.ToUInt32(information, 8);
    if (count != 1) throw new Exception("job has " + count + " handles");
  }
  public void Verify(Child child) {
    bool member;
    Check(IsProcessInJob(child.Process, job, out member), "IsProcessInJob");
    if (!member) throw new Exception("worker outside private job");
  }
  public static string Birth(IntPtr process) { long creation, exit, kernel, user; Check(GetProcessTimes(process, out creation, out exit, out kernel, out user), "GetProcessTimes"); return creation.ToString(System.Globalization.CultureInfo.InvariantCulture); }
  public static uint ExitCode(IntPtr process) { uint code; Check(GetExitCodeProcess(process, out code), "GetExitCodeProcess"); return code; }
  public static bool InsideSshdJob() { bool inside; Check(IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inside), "sshd job membership"); return inside; }
  public static void Resume(Child child) { if (ResumeThread(child.Thread) == 0xffffffff) throw new Win32Exception(Marshal.GetLastWin32Error(), "ResumeThread"); }
  public static bool Member(IntPtr process, IntPtr job) { bool member; Check(IsProcessInJob(process, job, out member), "IsProcessInJob observer"); return member; }
  public static uint Count(IntPtr job) { Accounting counts; Check(QueryInformationJobObject(job, 1, out counts, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero), "QueryInformationJobObject active"); return counts.Active; }
  public static void CleanupChild(Child child, uint remaining) {
    if (WaitForSingleObject(child.Process, 0) == 0) return;
    bool terminated = TerminateProcess(child.Process, 0x4341); int error = Marshal.GetLastWin32Error();
    if (WaitForSingleObject(child.Process, remaining) != 0) throw new Win32Exception(terminated ? 258 : error, "exact child termination unconfirmed");
  }
  public uint Active() { return Count(job); }
  public void Terminate() { Check(TerminateJobObject(job, 0x4341), "TerminateJobObject"); }
  public void Dispose() { if (job != IntPtr.Zero) { IntPtr held = job; job = IntPtr.Zero; Check(CloseHandle(held), "CloseHandle job"); } }
}`;
