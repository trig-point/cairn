export const RUN_JOB_TYPE = `using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Threading;
public static class CairnRunJob {
  [StructLayout(LayoutKind.Sequential)] struct BasicLimit { public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes; }
  [StructLayout(LayoutKind.Sequential)] struct ExtendedLimit { public BasicLimit Basic; public IoCounters Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
  [StructLayout(LayoutKind.Sequential)] struct BasicAccounting { public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime; public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimit info, int length);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out ExtendedLimit info, int length, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out BasicAccounting info, int length, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int processId);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess, out IntPtr target, uint access, bool inherit, uint options);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern void SetLastError(int code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  const int FileNotFound = 2, AlreadyExists = 183, ExtendedLimitClass = 9, BasicAccountingClass = 1;
  const uint KillOnJobClose = 0x2000, JobAssign = 0x0001, JobQuery = 0x0004, JobTerminate = 0x0008, ProcessDupHandle = 0x0040, DuplicateSameAccess = 2;
  sealed class MissingJob : Exception { public MissingJob(string name) : base("job " + name + " does not exist") {} }
  static Exception Failure(string step) { int code = Marshal.GetLastWin32Error(); return new Exception(step + " failed: " + new Win32Exception(code).Message + " (" + code + ")"); }
  static IntPtr OpenByName(uint access, string name) {
    IntPtr job = OpenJobObject(access, false, name);
    if (job != IntPtr.Zero) return job;
    if (Marshal.GetLastWin32Error() == FileNotFound) throw new MissingJob(name);
    throw Failure("open job " + name);
  }
  public static long Create(string name, int supervisorId) {
    SetLastError(0);
    IntPtr job = CreateJobObject(IntPtr.Zero, name);
    if (job == IntPtr.Zero) throw Failure("create job " + name);
    try {
      if (Marshal.GetLastWin32Error() == AlreadyExists) throw new Exception("job " + name + " already exists");
      ExtendedLimit limit = new ExtendedLimit();
      limit.Basic.LimitFlags = KillOnJobClose;
      if (!SetInformationJobObject(job, ExtendedLimitClass, ref limit, Marshal.SizeOf(typeof(ExtendedLimit)))) throw Failure("set kill-on-close on " + name);
      ExtendedLimit readBack;
      if (!QueryInformationJobObject(job, ExtendedLimitClass, out readBack, Marshal.SizeOf(typeof(ExtendedLimit)), IntPtr.Zero)) throw Failure("read the limits of " + name);
      if (readBack.Basic.LimitFlags != KillOnJobClose) throw new Exception(name + " reads back limit flags " + readBack.Basic.LimitFlags + ", not kill-on-close alone");
      IntPtr supervisor = OpenProcess(ProcessDupHandle, false, supervisorId);
      if (supervisor == IntPtr.Zero) throw Failure("open the supervisor " + supervisorId);
      try {
        IntPtr copy;
        if (!DuplicateHandle(GetCurrentProcess(), job, supervisor, out copy, 0, false, DuplicateSameAccess)) throw Failure("duplicate the job handle into the supervisor");
        return copy.ToInt64();
      } finally { CloseHandle(supervisor); }
    } finally { CloseHandle(job); }
  }
  public static void Join(string name) {
    IntPtr job = OpenByName(JobAssign | JobQuery, name);
    try {
      if (!AssignProcessToJobObject(job, GetCurrentProcess())) throw Failure("join " + name);
      bool inside;
      if (!IsProcessInJob(GetCurrentProcess(), job, out inside)) throw Failure("check membership of " + name);
      if (!inside) throw new Exception("not in " + name + " after joining it");
    } finally { CloseHandle(job); }
  }
  static int Active(IntPtr job) {
    BasicAccounting accounting;
    if (!QueryInformationJobObject(job, BasicAccountingClass, out accounting, Marshal.SizeOf(typeof(BasicAccounting)), IntPtr.Zero)) throw Failure("count the processes of the job");
    return (int)accounting.ActiveProcesses;
  }
  public static int Count(string name) {
    IntPtr job = OpenByName(JobQuery, name);
    try { return Active(job); } finally { CloseHandle(job); }
  }
  public static void TerminateUntilEmpty(string name, uint exitCode, int pollMilliseconds) {
    IntPtr job = OpenByName(JobQuery | JobTerminate, name);
    try {
      if (!TerminateJobObject(job, exitCode)) throw Failure("terminate " + name);
      while (Active(job) > 0) Thread.Sleep(pollMilliseconds);
    } finally { CloseHandle(job); }
  }
}`;
