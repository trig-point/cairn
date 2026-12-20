import { ATOMIC_STREAM_SOURCE } from "./windows-atomic-streams.ts";
import { ATOMIC_RELAY_SOURCE } from "./windows-atomic-relay.ts";

/**
 * The session guardian's native half: frame codec, owner proof, budget derivation, and the terminal exchange.
 * Plain C# 5 so both the pinned compiler and the in-box .NET Framework compiler build it.
 */
export const ATOMIC_SESSION_SOURCE = String.raw`using System;
using System.ComponentModel;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
public static class CairnFrame {
  public const int Version = 1, MaxBytes = 1048576, HeaderBytes = 30, MaxDiagnosticBytes = 8192;
  public const byte ServerHello = 1, ClientProof = 2, ServerProof = 3, Budget = 4, BudgetBound = 5, Staged = 6, StagedAck = 7, Terminal = 8, TerminalAck = 9, Fault = 10, Launch = 11, Ready = 12, Request = 13, Armed = 14, Complete = 15, Next = 16, EndInput = 17, Cancel = 18, Permit = 19, Resumed = 20;
  public sealed class Item { public byte Kind; public ulong Sequence; public byte[] Payload; public byte[] Body; }
  public static void PutU32(byte[] bytes, int offset, uint value) { for (int index = 0; index < 4; index++) bytes[offset + index] = (byte)(value >> (8 * index)); }
  public static void PutU64(byte[] bytes, int offset, ulong value) { for (int index = 0; index < 8; index++) bytes[offset + index] = (byte)(value >> (8 * index)); }
  public static uint GetU32(byte[] bytes, int offset) { uint value = 0; for (int index = 3; index >= 0; index--) value = (value << 8) | bytes[offset + index]; return value; }
  public static ulong GetU64(byte[] bytes, int offset) { ulong value = 0; for (int index = 7; index >= 0; index--) value = (value << 8) | bytes[offset + index]; return value; }
  public static byte[] RunBytes(string run) {
    if (run == null || run.Length != 36) throw new Exception("run id is not a lowercase GUID");
    StringBuilder hex = new StringBuilder();
    for (int index = 0; index < 36; index++) {
      char current = run[index];
      if (index == 8 || index == 13 || index == 18 || index == 23) { if (current != '-') throw new Exception("run id is not a lowercase GUID"); continue; }
      if (!((current >= '0' && current <= '9') || (current >= 'a' && current <= 'f'))) throw new Exception("run id is not a lowercase GUID");
      hex.Append(current);
    }
    byte[] bytes = new byte[16];
    for (int index = 0; index < 16; index++) bytes[index] = Convert.ToByte(hex.ToString(index * 2, 2), 16);
    return bytes;
  }
  public static byte[] Body(byte kind, byte[] run, ulong sequence, byte[] payload) {
    if (sequence < 1 || payload.Length > MaxBytes - HeaderBytes) throw new Exception("frame is out of range");
    byte[] body = new byte[HeaderBytes + payload.Length];
    body[0] = Version; body[1] = kind;
    Buffer.BlockCopy(run, 0, body, 2, 16);
    PutU64(body, 18, sequence); PutU32(body, 26, (uint)payload.Length);
    Buffer.BlockCopy(payload, 0, body, HeaderBytes, payload.Length);
    return body;
  }
  public static void Write(Stream stream, byte kind, byte[] run, ulong sequence, byte[] payload) {
    byte[] body = Body(kind, run, sequence, payload);
    byte[] frame = new byte[4 + body.Length];
    PutU32(frame, 0, (uint)body.Length);
    Buffer.BlockCopy(body, 0, frame, 4, body.Length);
    stream.Write(frame, 0, frame.Length); stream.Flush();
  }
  public sealed class Reader {
    readonly Stream stream; readonly byte[] run; ulong expected = 1; bool failed;
    public Reader(Stream stream, byte[] run) { this.stream = stream; this.run = run; }
    byte[] Exactly(int count) {
      byte[] bytes = new byte[count]; int read = 0;
      while (read < count) { int got = stream.Read(bytes, read, count - read); if (got <= 0) throw new Exception("stream ended inside a frame"); read += got; }
      return bytes;
    }
    public Item Read() {
      if (failed) throw new Exception("reader already failed");
      try { return ReadOne(); } catch (Exception) { failed = true; throw; }
    }
    Item ReadOne() {
      uint length = GetU32(Exactly(4), 0);
      if (length < 1 || length > MaxBytes) throw new Exception("frame length is out of range");
      byte[] body = Exactly((int)length);
      if (body.Length < HeaderBytes) throw new Exception("frame is shorter than its header");
      if (body[0] != Version) throw new Exception("frame version is not supported");
      if (body[1] < 1 || body[1] > Resumed) throw new Exception("frame kind is unknown");
      for (int index = 0; index < 16; index++) if (body[2 + index] != run[index]) throw new Exception("frame belongs to another run");
      ulong sequence = GetU64(body, 18);
      if (sequence != expected) throw new Exception("frame is out of sequence");
      if (GetU32(body, 26) != (uint)(body.Length - HeaderBytes)) throw new Exception("frame lengths disagree");
      byte[] payload = new byte[body.Length - HeaderBytes];
      Buffer.BlockCopy(body, HeaderBytes, payload, 0, payload.Length);
      if (body[1] == Fault) { if (payload.Length > MaxDiagnosticBytes) throw new Exception("diagnostic is over its limit"); new UTF8Encoding(false, true).GetString(payload); }
      expected++;
      Item item = new Item(); item.Kind = body[1]; item.Sequence = sequence; item.Payload = payload; item.Body = body;
      return item;
    }
  }
}
public static class CairnBudget {
  // A tool stays up for its seat, while each request keeps the short cap.
  public const long MaxRun = CairnAtomicGuardian.MaxRun, MaxRequest = 180000, MinGrace = 4, MaxGrace = 10000, BootstrapMilliseconds = 30000;
  public static long Checked(long value) { if (value < 0) throw new Exception("budget arithmetic overflowed"); return value; }
  public static long KillReserve(long grace) { return Math.Min(1000, grace / 2); }
  public static long KillAt(long cleanupUntil, long grace) { return cleanupUntil - KillReserve(grace); }
  public static long SupervisorUntil(long cleanupUntil, long grace) { return KillAt(cleanupUntil, grace) - Math.Max(1, Math.Min(250, grace / 4)); }
  public static long AckUntil(long cleanupUntil, long grace) { return cleanupUntil - Math.Max(1, KillReserve(grace) / 2); }
  public static void RequirePartition(long now, long cleanupUntil, long grace) {
    long supervisor = SupervisorUntil(cleanupUntil, grace), kill = KillAt(cleanupUntil, grace), ack = AckUntil(cleanupUntil, grace);
    if (!(now < supervisor && supervisor < kill && kill < ack && ack < cleanupUntil)) throw new Exception("cleanup window is exhausted");
  }
  public static long CleanupUntil(long now, long runUntil, long grace) { return Math.Min(now, runUntil) + grace; }
}
public static class CairnStatus {
  public const byte Clean = 0, Unconfirmed = 1, Fault = 2, Deadline = 124;
  public const byte SupervisorClean = 1, SupervisorDeadline = 2, SupervisorFault = 4;
  /** The public status for the supervisor's private flags; a cleanup nobody confirmed always wins. */
  public static byte Public(byte flags, bool confirmed) {
    if (!confirmed || (flags & SupervisorClean) == 0) return Unconfirmed;
    return (flags & SupervisorDeadline) != 0 ? Deadline : (flags & SupervisorFault) != 0 ? Fault : Clean;
  }
}
public static class CairnAtomicSession {
  const string Protocol = "cairn-atomic-1";
  static readonly string WorkerProgram = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
  const string WorkerArguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File";
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool all, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateNamedPipeW(string name, uint openMode, uint pipeMode, uint maxInstances, uint outBuffer, uint inBuffer, uint timeout, ref SecurityAttributes security);
  [StructLayout(LayoutKind.Sequential)] struct SecurityAttributes { public int Length; public IntPtr Descriptor; public bool Inherit; }
  sealed class PipeRefused : Exception { public PipeRefused(string message) : base(message) { } }
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
  static long watchUntil;
  static bool supervisorUnconfirmed;
  static volatile bool cleanupOnOwnerLoss, supervisorKilled, ownerLost;
  static long softUntil = long.MaxValue, runUntilShared, graceShared;
  static IntPtr runningSupervisor;
  static readonly object supervisorLock = new object();
  static readonly ManualResetEvent never = new ManualResetEvent(false);
  static void KillSupervisor() { lock (supervisorLock) { if (runningSupervisor != IntPtr.Zero) TerminateProcess(runningSupervisor, 1); } }
  static IntPtr owner;
  static readonly ManualResetEvent stopped = new ManualResetEvent(false);
  static readonly AutoResetEvent changed = new AutoResetEvent(false);
  static void Die(uint code) { TerminateProcess(GetCurrentProcess(), code); }
  /** Once the owner is lost the cutoff only gets shorter, so a later arm for the full run cannot give a dead owner's worker more time. */
  static void Arm(long until) {
    long current;
    do { current = Interlocked.Read(ref watchUntil); if (ownerLost && until > current) return; } while (Interlocked.CompareExchange(ref watchUntil, until, current) != current);
    changed.Set();
  }
  /** Owner loss ends the process, unless cleanup is under way: then it ends the supervisor and latches the cutoff, so the guardian's own thread removes the directory. */
  static void Watch() {
    IntPtr[] handles = new IntPtr[] { owner, stopped.SafeWaitHandle.DangerousGetHandle(), changed.SafeWaitHandle.DangerousGetHandle() };
    while (true) {
      long now = CairnAtomicGuardian.Now, until = Interlocked.Read(ref watchUntil), soft = Interlocked.Read(ref softUntil);
      if (now >= until) Die(1);
      if (now >= soft) { Interlocked.Exchange(ref softUntil, long.MaxValue); supervisorKilled = true; KillSupervisor(); continue; }
      uint answer = WaitForMultipleObjects(3, handles, false, CairnAtomicGuardian.RemainingAt(Math.Min(until, soft), now));
      if (answer == 0 || answer == 0xffffffff) {
        if (answer != 0 || !cleanupOnOwnerLoss) Die(1);
        ownerLost = true;
        handles[0] = never.SafeWaitHandle.DangerousGetHandle();
        Arm(Math.Min(until, CairnBudget.CleanupUntil(CairnAtomicGuardian.Now, Interlocked.Read(ref runUntilShared), Interlocked.Read(ref graceShared))));
        KillSupervisor();
      }
      if (answer == 1) return;
    }
  }
  internal static bool Constant(byte[] left, byte[] right) {
    if (left.Length != right.Length) return false;
    int difference = 0;
    for (int index = 0; index < left.Length; index++) difference |= left[index] ^ right[index];
    return difference == 0;
  }
  static void Field(MemoryStream transcript, byte[] value) {
    byte[] length = new byte[4]; CairnFrame.PutU32(length, 0, (uint)value.Length);
    transcript.Write(length, 0, 4); transcript.Write(value, 0, value.Length);
  }
  static byte[] Identity(uint pid, ulong birth) { byte[] bytes = new byte[12]; CairnFrame.PutU32(bytes, 0, pid); CairnFrame.PutU64(bytes, 4, birth); return bytes; }
  static byte[] Proof(string role, byte[] secret, string run, uint ownerPid, ulong ownerBirth, uint guardianPid, ulong guardianBirth, ulong origin, byte[] serverChallenge, byte[] clientChallenge) {
    MemoryStream transcript = new MemoryStream();
    Field(transcript, Encoding.ASCII.GetBytes("cairn-atomic-owner-" + role + "-v1"));
    Field(transcript, Encoding.UTF8.GetBytes(Protocol)); Field(transcript, Encoding.ASCII.GetBytes(run));
    Field(transcript, Identity(ownerPid, ownerBirth)); Field(transcript, Identity(guardianPid, guardianBirth));
    byte[] originBytes = new byte[8]; CairnFrame.PutU64(originBytes, 0, origin);
    Field(transcript, originBytes); Field(transcript, serverChallenge); Field(transcript, clientChallenge);
    using (HMACSHA256 hmac = new HMACSHA256(secret)) return hmac.ComputeHash(transcript.ToArray());
  }
  static ulong Birth(IntPtr process) { return ulong.Parse(CairnAtomicGuardian.Birth(process), System.Globalization.CultureInfo.InvariantCulture); }
  static EventWaitHandle NewEvent(string run, string kind) {
    bool created;
    EventWaitHandle handle = new EventWaitHandle(false, EventResetMode.ManualReset, @"Local\" + run + "-" + kind, out created);
    if (!created) { handle.Dispose(); throw new Exception("named " + kind + " event already exists"); }
    return handle;
  }
  static int Failure() { return supervisorUnconfirmed ? 2 : 1; }
  sealed class SupervisorOutcome { public bool Clean, Exited, Killed; public byte Flags; public uint WorkerExit; public long CleanupUntil; }
  /** The first instance of the name, by FILE_FLAG_FIRST_PIPE_INSTANCE and one instance, so a pipe somebody else made first is refused, not shared. */
  static NamedPipeServerStream FirstInstance(string name, PipeSecurity security, bool asynchronous) {
    byte[] descriptor = security.GetSecurityDescriptorBinaryForm();
    IntPtr memory = Marshal.AllocHGlobal(descriptor.Length);
    try {
      Marshal.Copy(descriptor, 0, memory, descriptor.Length);
      SecurityAttributes attributes = new SecurityAttributes(); attributes.Length = Marshal.SizeOf(typeof(SecurityAttributes)); attributes.Descriptor = memory;
      IntPtr handle = CreateNamedPipeW(@"\\.\pipe\" + name, 0x80003u | (asynchronous ? 0x40000000u : 0u), 8, 1, 65536, 65536, 0, ref attributes);
      if (handle == new IntPtr(-1)) throw new PipeRefused("pipe " + name + " could not be created as the first instance (" + Marshal.GetLastWin32Error() + ")");
      return new NamedPipeServerStream(PipeDirection.InOut, asynchronous, false, new Microsoft.Win32.SafeHandles.SafePipeHandle(handle, true));
    } finally { Marshal.FreeHGlobal(memory); }
  }
  static string PipeName(string run) { return "cairn-atomic-" + run + "-supervisor"; }
  static PipeSecurity CurrentUserOnly() {
    PipeSecurity security = new PipeSecurity();
    security.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User, PipeAccessRights.FullControl, AccessControlType.Allow));
    return security;
  }
  static void ArmRelay(long until) {
    Arm(until); Interlocked.Exchange(ref softUntil, CairnBudget.KillAt(Interlocked.Read(ref watchUntil), Interlocked.Read(ref graceShared))); changed.Set();
  }
  static SupervisorOutcome RunSupervisor(string run, byte[] runBytes, long runUntil, long grace, long bootstrapUntil, long maxCleanupUntil, CairnAtomicStreams.OwnerRelay relay) {
    using (NamedPipeServerStream pipe = FirstInstance(PipeName(run), CurrentUserOnly(), true)) {
      string self = System.Reflection.Assembly.GetEntryAssembly().Location;
      string command = "\"" + self + "\" supervisor --protocol " + Protocol + " --guardian-pid " + System.Diagnostics.Process.GetCurrentProcess().Id + " --guardian-birth " + CairnAtomicGuardian.Birth(GetCurrentProcess()) + " --run " + run;
      var child = CairnAtomicJob.LaunchRelay(self, command, Environment.SystemDirectory);
      CloseHandle(child.Thread);
      lock (supervisorLock) { runningSupervisor = child.Process; if (ownerLost) TerminateProcess(child.Process, 1); }
      try {
        CairnAtomicStreams.OwnerRelay.CloseOutputs();
        IAsyncResult pending = pipe.BeginWaitForConnection(null, null);
        if (WaitForMultipleObjects(2, new IntPtr[] { child.Process, pending.AsyncWaitHandle.SafeWaitHandle.DangerousGetHandle() }, false, CairnAtomicGuardian.RemainingAt(bootstrapUntil, CairnAtomicGuardian.Now)) != 1) return null;
        pipe.EndWaitForConnection(pending);
        uint clientPid;
        if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out clientPid) || clientPid != child.Pid) return null;
        byte[] launch = new byte[20];
        CairnFrame.PutU64(launch, 0, (ulong)runUntil);
        CairnFrame.PutU32(launch, 8, (uint)grace);
        CairnFrame.PutU64(launch, 12, (ulong)bootstrapUntil);
        CairnFrame.Write(pipe, CairnFrame.Budget, runBytes, 1, launch);
        CairnFrame.Item reply;
        try { reply = relay.Exchange(pipe); } catch (Exception) { if (!supervisorKilled) throw; reply = null; }
        SupervisorOutcome outcome = new SupervisorOutcome();
        if (reply == null) {
          outcome.Killed = true; outcome.WorkerExit = 0xffffffff; outcome.CleanupUntil = Math.Min(maxCleanupUntil, CairnBudget.CleanupUntil(CairnAtomicGuardian.Now, runUntil, grace));
          outcome.Exited = WaitForSingleObject(child.Process, CairnAtomicGuardian.RemainingAt(maxCleanupUntil, CairnAtomicGuardian.Now)) == 0;
          return outcome;
        }
        if (reply.Kind != CairnFrame.Terminal || reply.Payload.Length != 17) return null;
        outcome.WorkerExit = CairnFrame.GetU32(reply.Payload, 1); outcome.CleanupUntil = checked((long)CairnFrame.GetU64(reply.Payload, 5));
        outcome.Exited = WaitForSingleObject(child.Process, CairnAtomicGuardian.RemainingAt(CairnBudget.KillAt(outcome.CleanupUntil, grace), CairnAtomicGuardian.Now)) == 0;
        outcome.Flags = reply.Payload[0];
        outcome.Clean = outcome.Exited && CairnAtomicJob.ExitCode(child.Process) == 0 && (outcome.Flags & CairnStatus.SupervisorClean) != 0 && CairnFrame.GetU32(reply.Payload, 13) == 0;
        return outcome;
      } finally {
        Interlocked.Exchange(ref softUntil, long.MaxValue);
        lock (supervisorLock) runningSupervisor = IntPtr.Zero;
        bool exited = WaitForSingleObject(child.Process, 0) == 0;
        if (!exited) { TerminateProcess(child.Process, 1); exited = WaitForSingleObject(child.Process, CairnAtomicGuardian.RemainingAt(maxCleanupUntil, CairnAtomicGuardian.Now)) == 0; }
        CloseHandle(child.Process);
        if (!exited) supervisorUnconfirmed = true;
      }
    }
  }
  public static int SupervisorMain(string[] arguments) {
    if (arguments.Length != 9 || arguments[1] != "--protocol" || arguments[2] != Protocol || arguments[3] != "--guardian-pid" || arguments[5] != "--guardian-birth" || arguments[7] != "--run") return 1;
    long origin = CairnAtomicGuardian.Now;
    string run = arguments[8];
    int guardianPid; ulong guardianBirth;
    if (!int.TryParse(arguments[4], System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out guardianPid) || guardianPid < 1
      || !ulong.TryParse(arguments[6], System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out guardianBirth)) return 1;
    try {
      byte[] runBytes = CairnFrame.RunBytes(run);
      owner = OpenProcess(0x101000, false, guardianPid);
      if (owner == IntPtr.Zero || Birth(owner) != guardianBirth) return 1;
      Arm(origin + CairnBudget.BootstrapMilliseconds);
      Thread watchdog = new Thread(Watch); watchdog.IsBackground = true; watchdog.Start();
      using (NamedPipeClientStream pipe = new NamedPipeClientStream(".", PipeName(run), PipeDirection.InOut, PipeOptions.Asynchronous)) {
        pipe.Connect();
        uint serverPid;
        if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out serverPid) || serverPid != (uint)guardianPid) return 1;
        CairnFrame.Reader reader = new CairnFrame.Reader(pipe, runBytes);
        CairnFrame.Item launch = reader.Read();
        if (launch.Kind != CairnFrame.Budget || launch.Payload.Length != 20) return 1;
        long runUntil = checked((long)CairnFrame.GetU64(launch.Payload, 0)), grace = CairnFrame.GetU32(launch.Payload, 8);
        long bootstrapUntil = checked((long)CairnFrame.GetU64(launch.Payload, 12));
        if (grace < CairnBudget.MinGrace || grace > CairnBudget.MaxGrace || bootstrapUntil > runUntil || CairnAtomicGuardian.Now >= bootstrapUntil) return 1;
        using (CairnAtomicStreams.WorkerSession worker = new CairnAtomicStreams.WorkerSession(pipe, reader, runBytes, runUntil, run, delegate(long until) { Arm(checked(until + grace)); }))
        using (CairnAtomicJob job = new CairnAtomicJob()) {
          CairnAtomicJob.Child child = worker.Target == null
            ? job.StartPiped(WorkerProgram, "\"" + WorkerProgram + "\" " + WorkerArguments + " \"" + worker.SourcePath + "\"", Environment.SystemDirectory, worker.ChildHandles)
            : job.StartPiped(worker.Target[0], worker.Target[1], worker.Target[2], worker.ChildHandles);
          try {
            job.Verify(child);
            job.RequireSoleHandle();
            worker.RunWorker(child, owner, Math.Min(bootstrapUntil, origin + CairnBudget.BootstrapMilliseconds));
            bool deadline = worker.Cause == 124;
            long cleanupUntil = CairnBudget.CleanupUntil(CairnAtomicGuardian.Now, runUntil, grace);
            CairnBudget.RequirePartition(CairnAtomicGuardian.Now, cleanupUntil, grace);
            job.Terminate();
            long supervisorUntil = CairnBudget.SupervisorUntil(cleanupUntil, grace);
            CairnAtomicJob.CleanupChild(child, CairnAtomicGuardian.RemainingAt(supervisorUntil, CairnAtomicGuardian.Now));
            bool drained = worker.Drain(supervisorUntil);
            while (job.Active() != 0 && CairnAtomicGuardian.Now < supervisorUntil) WaitForSingleObject(child.Process, 1);
            uint active = job.Active();
            byte[] result = new byte[17];
            result[0] = (byte)((active == 0 && drained ? CairnStatus.SupervisorClean : 0) | (deadline ? CairnStatus.SupervisorDeadline : worker.Cause != 0 ? CairnStatus.SupervisorFault : 0)); CairnFrame.PutU32(result, 1, CairnAtomicJob.ExitCode(child.Process)); CairnFrame.PutU64(result, 5, (ulong)cleanupUntil); CairnFrame.PutU32(result, 13, active);
            worker.Terminal(result);
            return active == 0 && drained ? 0 : 1;
          } finally {
            try { CairnAtomicJob.CleanupChild(child, CairnAtomicGuardian.RemainingAt(checked(runUntil + grace), CairnAtomicGuardian.Now)); }
            finally { CloseHandle(child.Thread); CloseHandle(child.Process); }
          }
        }
      }
    } catch (Exception) { return 1; }
  }
  /** Reads on a helper thread so the caller can give up before the watchdog ends the process, and unwind through its cleanup. */
  internal static CairnFrame.Item ReadBefore(CairnFrame.Reader reader, long until) {
    CairnFrame.Item item = null; Exception failure = null;
    Thread worker = new Thread(delegate() { try { item = reader.Read(); } catch (Exception caught) { failure = caught; } });
    worker.IsBackground = true; worker.Start();
    if (!worker.Join((int)Math.Min(int.MaxValue, CairnAtomicGuardian.RemainingAt(until, CairnAtomicGuardian.Now)))) throw new Exception("the owner sent nothing before the deadline");
    if (failure != null) throw failure;
    return item;
  }
  static bool TryRemove(CairnAtomicFiles.StagedRun staged, CairnAtomicFiles.RunBinding binding) {
    try { staged.Remove(binding); return true; } catch (Exception) { return false; }
  }
  public static int GuardianMain(string[] arguments) {
    if (arguments.Length != 7 || arguments[1] != "--protocol" || arguments[2] != Protocol || arguments[3] != "--owner-pid" || arguments[5] != "--run") return 1;
    long origin = CairnAtomicGuardian.Now;
    string run = arguments[6];
    int ownerPid;
    if (!int.TryParse(arguments[4], System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out ownerPid) || ownerPid < 1) return 1;
    try {
      byte[] runBytes = CairnFrame.RunBytes(run);
      owner = OpenProcess(0x101000, false, ownerPid);
      if (owner == IntPtr.Zero) return 1;
      ulong ownerBirth = Birth(owner);
      Arm(origin + CairnBudget.BootstrapMilliseconds);
      Thread watchdog = new Thread(Watch); watchdog.IsBackground = true; watchdog.Start();
      byte[] secret = new byte[32]; int filled = 0;
      using (Stream input = Console.OpenStandardInput()) { while (filled < 32) { int got = input.Read(secret, filled, 32 - filled); if (got <= 0) return 1; filled += got; } }
      using (EventWaitHandle shutdown = NewEvent(run, "shutdown"))
      using (EventWaitHandle cancel = NewEvent(run, "cancel")) {
        PipeSecurity security = new PipeSecurity();
        security.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User, PipeAccessRights.FullControl, AccessControlType.Allow));
        using (NamedPipeServerStream pipe = FirstInstance("cairn-atomic-" + run + "-owner", security, true)) {
          pipe.WaitForConnection();
          uint clientPid;
          if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out clientPid) || clientPid != (uint)ownerPid) return 1;
          uint guardianPid = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
          ulong guardianBirth = Birth(GetCurrentProcess());
          byte[] serverChallenge = new byte[32];
          using (RandomNumberGenerator random = RandomNumberGenerator.Create()) random.GetBytes(serverChallenge);
          byte[] hello = new byte[64];
          CairnFrame.PutU32(hello, 0, guardianPid); CairnFrame.PutU64(hello, 4, guardianBirth); CairnFrame.PutU32(hello, 12, (uint)ownerPid); CairnFrame.PutU64(hello, 16, ownerBirth);
          CairnFrame.PutU64(hello, 24, (ulong)origin); Buffer.BlockCopy(serverChallenge, 0, hello, 32, 32);
          ulong sent = 1;
          CairnFrame.Write(pipe, CairnFrame.ServerHello, runBytes, sent++, hello);
          CairnFrame.Reader reader = new CairnFrame.Reader(pipe, runBytes);
          CairnFrame.Item clientProof = reader.Read();
          if (clientProof.Kind != CairnFrame.ClientProof || clientProof.Payload.Length != 64) return 1;
          byte[] clientChallenge = new byte[32], presented = new byte[32];
          Buffer.BlockCopy(clientProof.Payload, 0, clientChallenge, 0, 32); Buffer.BlockCopy(clientProof.Payload, 32, presented, 0, 32);
          if (!Constant(Proof("client", secret, run, (uint)ownerPid, ownerBirth, guardianPid, guardianBirth, (ulong)origin, serverChallenge, clientChallenge), presented)) return 1;
          if (WaitForMultipleObjects(1, new IntPtr[] { owner }, false, 0) != 258) return 1;
          CairnFrame.Write(pipe, CairnFrame.ServerProof, runBytes, sent++, Proof("server", secret, run, (uint)ownerPid, ownerBirth, guardianPid, guardianBirth, (ulong)origin, serverChallenge, clientChallenge));
          CairnFrame.Item budget = reader.Read();
          if (budget.Kind != CairnFrame.Budget || budget.Payload.Length != 28) return 1;
          long runRemaining = checked((long)CairnFrame.GetU64(budget.Payload, 0)), callerRemaining = checked((long)CairnFrame.GetU64(budget.Payload, 8)), bootstrapRemaining = checked((long)CairnFrame.GetU64(budget.Payload, 16));
          long grace = CairnFrame.GetU32(budget.Payload, 24);
          if (runRemaining < 1 || callerRemaining < 1 || bootstrapRemaining < 1 || runRemaining > CairnBudget.MaxRun || grace < CairnBudget.MinGrace || grace > CairnBudget.MaxGrace) return 1;
          if (bootstrapRemaining > CairnBudget.BootstrapMilliseconds || bootstrapRemaining > runRemaining || bootstrapRemaining > callerRemaining) return 1;
          long callerUntil = checked(origin + callerRemaining), runUntil = Math.Min(checked(origin + runRemaining), callerUntil);
          long bootstrapUntil = checked(origin + bootstrapRemaining), maxCleanupUntil = checked(runUntil + grace);
          if (CairnAtomicGuardian.Now >= bootstrapUntil) return 1;
          byte[] bound = new byte[40];
          CairnFrame.PutU64(bound, 0, (ulong)origin); CairnFrame.PutU64(bound, 8, (ulong)callerUntil); CairnFrame.PutU64(bound, 16, (ulong)runUntil);
          CairnFrame.PutU64(bound, 24, (ulong)bootstrapUntil); CairnFrame.PutU64(bound, 32, (ulong)maxCleanupUntil);
          CairnFrame.Write(pipe, CairnFrame.BudgetBound, runBytes, sent++, bound);
          Arm(bootstrapUntil);
          Interlocked.Exchange(ref runUntilShared, runUntil); Interlocked.Exchange(ref graceShared, grace);
          cleanupOnOwnerLoss = true;
          using (CairnAtomicFiles.StagedRun staged = CairnAtomicFiles.StagedRun.Begin(run, sent)) {
            CairnAtomicFiles.RunBinding binding = staged.Binding;
            try {
              byte[] leaf = Encoding.UTF8.GetBytes(binding.Path), parent = Encoding.UTF8.GetBytes(binding.ParentPath);
              byte[] listed = new byte[8 + leaf.Length + parent.Length];
              CairnFrame.PutU32(listed, 0, (uint)leaf.Length); Buffer.BlockCopy(leaf, 0, listed, 4, leaf.Length);
              CairnFrame.PutU32(listed, 4 + leaf.Length, (uint)parent.Length); Buffer.BlockCopy(parent, 0, listed, 8 + leaf.Length, parent.Length);
              ulong stagedSequence = sent;
              CairnFrame.Write(pipe, CairnFrame.Staged, runBytes, sent++, listed);
              long ackBy = bootstrapUntil - Math.Min(250, (bootstrapUntil - CairnAtomicGuardian.Now) / 4);
              CairnFrame.Item staging = ReadBefore(reader, ackBy);
              if (staging.Kind != CairnFrame.StagedAck || staging.Payload.Length != 8 || CairnFrame.GetU64(staging.Payload, 0) != stagedSequence) return 1;
              if (CairnAtomicGuardian.Now >= bootstrapUntil) return 1;
              using (CairnAtomicStreams.OwnerRelay relay = new CairnAtomicStreams.OwnerRelay(pipe, reader, runBytes, sent, runUntil, grace, bootstrapUntil, ArmRelay, staged, cancel)) {
              SupervisorOutcome outcome = RunSupervisor(run, runBytes, runUntil, grace, bootstrapUntil, maxCleanupUntil, relay);
              if (outcome == null || supervisorUnconfirmed) return Failure();
              long entered = CairnAtomicGuardian.Now;
              long cleanupUntil = Math.Min(outcome.CleanupUntil, CairnBudget.CleanupUntil(entered, runUntil, grace));
              if (entered >= CairnBudget.AckUntil(cleanupUntil, grace)) return 1;
              Arm(cleanupUntil);
              bool removed = TryRemove(staged, binding);
              byte[] result = new byte[14]; result[0] = CairnStatus.Public(outcome.Flags, outcome.Clean && removed); CairnFrame.PutU64(result, 1, (ulong)cleanupUntil); CairnFrame.PutU32(result, 9, outcome.WorkerExit); result[13] = (byte)(removed ? 1 : 0);
              ulong terminalSequence = relay.PublishTerminal(result);
              byte[] terminalBody = CairnFrame.Body(CairnFrame.Terminal, runBytes, terminalSequence, result);
              var ack = relay.ReadAck(CairnBudget.AckUntil(cleanupUntil, grace));
              if (CairnAtomicGuardian.Now >= CairnBudget.AckUntil(cleanupUntil, grace)) return 1;
              byte[] expectedAck = new byte[40]; CairnFrame.PutU64(expectedAck, 0, terminalSequence);
              using (SHA256 hash = SHA256.Create()) Buffer.BlockCopy(hash.ComputeHash(terminalBody), 0, expectedAck, 8, 32);
              if (ack.Kind != CairnFrame.TerminalAck || !Constant(ack.Payload, expectedAck)) return 1;
              stopped.Set();
              return 0;
              }
            } finally { if (!supervisorUnconfirmed) TryRemove(staged, binding); }
          }
        }
      }
    } catch (PipeRefused) { return 3; } catch (Exception) { return Failure(); }
    finally { CairnAtomicStreams.OwnerRelay.CloseOutputs(); }
  }
}` + ATOMIC_STREAM_SOURCE + ATOMIC_RELAY_SOURCE;
