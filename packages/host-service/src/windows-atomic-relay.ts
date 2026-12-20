export const ATOMIC_RELAY_SOURCE = String.raw`
namespace CairnAtomicStreams {
  using System;
  using System.Runtime.InteropServices;
  using System.Threading;
  using System.Collections.Concurrent;
  using System.Collections.Generic;
  using FrameReader = CairnFrame.Reader;
  public sealed class OwnerRelay : IDisposable {
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr GetStdHandle(int kind);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetStdHandle(int kind, IntPtr handle);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateFileW(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll")] static extern uint GetFileType(IntPtr handle);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, byte[] data, int length, out int required);
    [DllImport("kernelbase.dll")] static extern bool CompareObjectHandles(IntPtr left, IntPtr right);
    static bool outputsClosed;
    sealed class Command { public CairnFrame.Item Frame; public byte[] Armed; }
    readonly Stream owner;
    readonly CairnFrame.Reader reader;
    readonly byte[] run, launch;
    readonly long runUntil, grace, bootstrapUntil;
    readonly Action<long> arm;
    readonly RequestState state;
    readonly EventWaitHandle cancel;
    readonly object writing = new object();
    readonly object timing = new object();
    readonly BlockingCollection<Command> outgoing = new BlockingCollection<Command>(2);
    readonly ManualResetEvent acknowledged = new ManualResetEvent(false);
    CairnFrame.Item acknowledgement;
    byte[] offer;
    bool permitSent;
    readonly bool needsPermit;
    volatile bool terminal, ready, disposed;
    int closing;
    public ulong Sent;
    void Arm() { lock (timing) { if (closing == 0) arm(checked(Math.Min(ready ? long.MaxValue : bootstrapUntil, state.Cutoff) + grace)); } }
    void Stop() {
      lock (timing) {
        if (disposed) return;
        state.Cancel(CairnAtomicGuardian.Now); try { cancel.Set(); } catch (ObjectDisposedException) { return; }
        if (closing == 0) { closing = 1; arm(checked(Math.Min(state.Cutoff, CairnAtomicGuardian.Now) + grace)); }
      }
    }
    public OwnerRelay(Stream owner, FrameReader reader, byte[] run, ulong sent, long runUntil, long grace, long bootstrapUntil, Action<long> arm, CairnAtomicFiles.StagedRun staged, EventWaitHandle cancel) {
      this.owner = owner; this.reader = reader; this.run = run; Sent = sent; this.runUntil = runUntil; this.grace = grace; this.bootstrapUntil = bootstrapUntil; this.arm = arm; this.cancel = cancel;
      long launchBy = Math.Min(bootstrapUntil, runUntil), now = CairnAtomicGuardian.Now;
      arm(checked(launchBy + grace));
      CairnFrame.Item source = CairnAtomicSession.ReadBefore(reader, launchBy - Math.Min(250, Math.Max(0, launchBy - now) / 4));
      if (CairnAtomicGuardian.Now >= launchBy) throw new Exception("launch deadline expired");
      if (source.Kind != CairnFrame.Launch || source.Payload.Length < 5 || source.Payload[0] > 2) throw new Exception("launch payload is invalid");
      needsPermit = source.Payload[0] == 2;
      uint budget = CairnFrame.GetU32(source.Payload, 1); bool whole = source.Payload[0] == 1;
      if (whole ? budget < 1 || budget > CairnBudget.MaxRequest : budget != 0) throw new Exception("launch budget is invalid");
      now = CairnAtomicGuardian.Now; long until = whole ? Math.Min(runUntil, checked(now + budget)) : runUntil;
      state = new RequestState(runUntil, whole, until, now); Arm();
      new System.Text.UTF8Encoding(false, true).GetString(source.Payload, 5, source.Payload.Length - 5);
      if (needsPermit) {
        launch = new byte[source.Payload.Length + 4]; launch[0] = 2;
        CairnFrame.PutU64(launch, 1, (ulong)until);
        Buffer.BlockCopy(source.Payload, 5, launch, 9, source.Payload.Length - 5);
        return;
      }
      byte[] script = new byte[source.Payload.Length - 2]; script[0] = 239; script[1] = 187; script[2] = 191;
      Buffer.BlockCopy(source.Payload, 5, script, 3, source.Payload.Length - 5); staged.StageSource(script); staged.Check(staged.Binding);
      string path = Path.Combine(staged.Binding.Path, "worker.ps1");
      if (path.StartsWith(@"\\?\", StringComparison.Ordinal)) path = path.Substring(4);
      byte[] name = System.Text.Encoding.UTF8.GetBytes(path); launch = new byte[9 + name.Length]; launch[0] = (byte)(whole ? 1 : 0);
      CairnFrame.PutU64(launch, 1, (ulong)until); Buffer.BlockCopy(name, 0, launch, 9, name.Length);
    }
    static IntPtr[] OutputAliases(IntPtr output, IntPtr error) {
      var aliases = new List<IntPtr>();
      if (output != IntPtr.Zero && output != new IntPtr(-1)) aliases.Add(output);
      if (error != output && error != IntPtr.Zero && error != new IntPtr(-1)) aliases.Add(error);
      bool outputPipe = aliases.Contains(output) && GetFileType(output) == 3, errorPipe = aliases.Contains(error) && GetFileType(error) == 3;
      if (!outputPipe && !errorPipe) return aliases.ToArray();
      byte[] snapshot = new byte[65536]; int required;
      int status = NtQueryInformationProcess(GetCurrentProcess(), 51, snapshot, snapshot.Length, out required);
      if (status == unchecked((int)0xc0000004) && required > snapshot.Length && required <= 1048576) {
        snapshot = new byte[required]; status = NtQueryInformationProcess(GetCurrentProcess(), 51, snapshot, snapshot.Length, out required);
      }
      if (status != 0 || required < 16 || required > snapshot.Length) throw new Exception("controller output handles unavailable");
      bool sawOutput = !outputPipe, sawError = !errorPipe;
      ulong count = BitConverter.ToUInt64(snapshot, 0);
      if (count > (ulong)((required - 16) / 40)) throw new Exception("controller handle snapshot is invalid");
      for (ulong index = 0; index < count; index++) {
        IntPtr candidate = new IntPtr(BitConverter.ToInt64(snapshot, checked(16 + (int)index * 40)));
        if (candidate == output) sawOutput = true; if (candidate == error) sawError = true;
        if (((outputPipe && CompareObjectHandles(output, candidate)) || (errorPipe && CompareObjectHandles(error, candidate))) && !aliases.Contains(candidate)) aliases.Add(candidate);
      }
      if (!sawOutput || !sawError) throw new Exception("standard pipe identity is absent from snapshot");
      return aliases.ToArray();
    }
    // EOF must precede the owner's acknowledgement, so no controller may retain a relay writer.
    public static void CloseOutputs() {
      if (outputsClosed) return;
      IntPtr output = GetStdHandle(-11), error = GetStdHandle(-12);
      Console.Out.Close(); Console.Error.Close();
      IntPtr[] aliases = OutputAliases(output, error);
      IntPtr nul = CreateFileW("NUL", 0x40000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
      if (nul == new IntPtr(-1)) throw new Exception("relay NUL could not open");
      if (!SetStdHandle(-11, nul) || !SetStdHandle(-12, nul)) { CairnAtomicJob.CloseHandle(nul); throw new Exception("relay handles could not be detached"); }
      outputsClosed = true;
      foreach (IntPtr alias in aliases) if (!CairnAtomicJob.CloseHandle(alias)) throw new Exception("controller relay alias could not close");
      if (GetFileType(GetStdHandle(-11)) != 2 || GetFileType(GetStdHandle(-12)) != 2) throw new Exception("relay NUL is not confirmed");
    }
    void Forward(Stream supervisor) {
      ulong sequence = 3;
      try {
        foreach (Command command in outgoing.GetConsumingEnumerable()) {
          if (command.Armed != null) CairnFrame.Write(supervisor, CairnFrame.Armed, run, sequence++, command.Armed);
          CairnFrame.Write(supervisor, command.Frame.Kind, run, sequence++, command.Frame.Payload);
        }
      } catch { Stop(); }
    }
    void ReadOwner() {
      try {
        while (true) {
          CairnFrame.Item command = reader.Read();
          if (command.Kind == CairnFrame.TerminalAck) {
            lock (writing) { if (!terminal) throw new Exception("terminal acknowledgement arrived early"); acknowledgement = command; }
            acknowledged.Set(); return;
          }
          // A command the owner sent before it read Terminal crosses it on the pipe; the run is over, so it is dropped.
          if (terminal) continue;
          try {
            if (closing != 0) throw new Exception("command arrived after stop");
            if (command.Kind == CairnFrame.Cancel) {
              if (command.Payload.Length != 0) throw new Exception("cancel payload is invalid");
              Stop(); outgoing.TryAdd(new Command { Frame = command }); continue;
            }
            if (command.Kind == CairnFrame.Permit) {
              lock (writing) {
                if (offer == null || permitSent || CairnAtomicGuardian.Now >= bootstrapUntil || !CairnAtomicSession.Constant(offer, command.Payload))
                  throw new Exception("launch permit is invalid");
                permitSent = true;
              }
              if (!outgoing.TryAdd(new Command { Frame = command })) throw new Exception("permit forwarding queue is full");
              continue;
            }
            if (needsPermit && !ready) throw new Exception("worker has not resumed");
            AcceptedRequest accepted = state.Accept(command.Kind, command.Payload, CairnAtomicGuardian.Now); Arm();
            if (!outgoing.TryAdd(new Command { Frame = command, Armed = accepted == null ? null : accepted.Armed })) throw new Exception("request forwarding queue is full");
          } catch { Stop(); }
        }
      } catch { Stop(); acknowledged.Set(); }
    }
    public CairnFrame.Item Exchange(Stream supervisor) {
      CairnFrame.Write(supervisor, CairnFrame.Launch, run, 2, launch);
      Thread forwarding = new Thread(delegate() { Forward(supervisor); }); forwarding.IsBackground = true; forwarding.Start();
      Thread input = new Thread(ReadOwner); input.IsBackground = true; input.Start();
      CairnFrame.Reader replies = new CairnFrame.Reader(supervisor, run);
      bool offered = false;
      while (true) {
        CairnFrame.Item reply = replies.Read();
        if (reply.Kind == CairnFrame.Terminal) {
          if (reply.Payload.Length != 17) throw new Exception("supervisor terminal is invalid");
          lock (timing) closing = 1;
          if (state.Cause == 124) reply.Payload[0] |= CairnStatus.SupervisorDeadline;
          else if (state.Cause != 0) reply.Payload[0] |= CairnStatus.SupervisorFault;
          outgoing.CompleteAdding(); return reply;
        }
        lock (writing) {
          if (needsPermit && !ready && CairnAtomicGuardian.Now >= bootstrapUntil
            && (reply.Kind == CairnFrame.Ready || reply.Kind == CairnFrame.Resumed)) { Stop(); continue; }
          if (reply.Kind == CairnFrame.Ready && reply.Payload.Length == (needsPermit ? 32 : 20) && !offered) {
            offered = true;
            if (needsPermit) offer = reply.Payload;
            else { ready = true; Arm(); }
          } else if (reply.Kind == CairnFrame.Resumed && permitSent && !ready
            && CairnAtomicSession.Constant(offer, reply.Payload)) {
            ready = true; Arm();
          }
          else if (reply.Kind != CairnFrame.Armed || reply.Payload.Length != 16 || !ready) throw new Exception("worker reply is invalid");
          CairnFrame.Write(owner, reply.Kind, run, Sent++, reply.Payload);
        }
      }
    }
    public ulong PublishTerminal(byte[] payload) {
      lock (writing) { ulong sequence = Sent++; CairnFrame.Write(owner, CairnFrame.Terminal, run, sequence, payload); terminal = true; return sequence; }
    }
    public CairnFrame.Item ReadAck(long until) {
      if (!acknowledged.WaitOne((int)CairnAtomicGuardian.RemainingAt(until, CairnAtomicGuardian.Now)) || acknowledgement == null) throw new Exception("terminal acknowledgement is missing");
      return acknowledgement;
    }
    public void Dispose() { disposed = true; outgoing.CompleteAdding(); }
  }

  public sealed class WorkerSession : IDisposable {
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool all, uint milliseconds);
    readonly RequestState state;
    readonly WorkerPipes pipes;
    readonly Stream control;
    readonly CairnFrame.Reader reader;
    readonly byte[] run;
    readonly EventWaitHandle cancel;
    readonly Action<long> arm;
    readonly object writing = new object();
    readonly BlockingCollection<CairnFrame.Item> payloads = new BlockingCollection<CairnFrame.Item>(2);
    ulong sent = 1;
    Thread input;
    public readonly string SourcePath;
    public readonly string[] Target;
    public WorkerSession(Stream control, CairnFrame.Reader reader, byte[] run, long runUntil, string runId, Action<long> arm) {
      this.control = control; this.reader = reader; this.run = run; this.arm = arm;
      CairnFrame.Item launch = reader.Read();
      if (launch.Kind != CairnFrame.Launch || launch.Payload.Length < 10 || launch.Payload[0] > 2) throw new Exception("launch payload is invalid");
      string spec = new System.Text.UTF8Encoding(false, true).GetString(launch.Payload, 9, launch.Payload.Length - 9);
      if (launch.Payload[0] == 2) {
        Target = spec.Split('\0');
        if (Target.Length != 3 || !AbsolutePath(Target[0]) || !AbsolutePath(Target[2])
          || !String.Equals(Path.GetExtension(Target[0]), ".exe", StringComparison.OrdinalIgnoreCase)
          || Target[1].Length == 0 || Target[1].Length >= 32000) throw new Exception("worker target is invalid");
      } else {
        SourcePath = spec;
        if (!Path.IsPathRooted(SourcePath) || Path.GetFileName(SourcePath) != "worker.ps1" || SourcePath.IndexOfAny(new char[] { '"', '\r', '\n', '\0' }) >= 0) throw new Exception("worker path is invalid");
      }
      long until = checked((long)CairnFrame.GetU64(launch.Payload, 1));
      if (until < 1 || until > runUntil) throw new Exception("launch cutoff is invalid");
      state = new RequestState(runUntil, launch.Payload[0] == 1, until, CairnAtomicGuardian.Now);
      cancel = EventWaitHandle.OpenExisting(@"Local\" + runId + "-cancel");
      try { pipes = new WorkerPipes(); } catch { cancel.Dispose(); throw; }
    }
    static bool AbsolutePath(string path) {
      return path.StartsWith(@"\\", StringComparison.Ordinal) || (path.Length >= 3 && Char.IsLetter(path[0]) && path[1] == ':' && (path[2] == '\\' || path[2] == '/'));
    }
    public IntPtr[] ChildHandles { get { return pipes.ChildHandles; } }
    public uint Cause { get { return state.Cause; } }
    void Send(byte kind, byte[] payload) { lock (writing) CairnFrame.Write(control, kind, run, sent++, payload); }
    void ReadCommands() {
      try {
        while (true) {
          CairnFrame.Item command = reader.Read();
          if (command.Kind == CairnFrame.Armed) { state.Prepare(command.Payload, CairnAtomicGuardian.Now); arm(state.Cutoff); command = reader.Read(); if (command.Kind != CairnFrame.Request && command.Kind != CairnFrame.Next) throw new Exception("prepared request is missing"); }
          else if (command.Kind == CairnFrame.Request || command.Kind == CairnFrame.Next) throw new Exception("request was not prepared");
          if (command.Kind == CairnFrame.Cancel) { if (command.Payload.Length != 0) throw new Exception("cancel payload is invalid"); state.Cancel(CairnAtomicGuardian.Now); return; }
          AcceptedRequest accepted = state.Accept(command.Kind, command.Payload, CairnAtomicGuardian.Now); arm(state.Cutoff);
          if (accepted != null && Target == null) Send(CairnFrame.Armed, accepted.Armed);
          if ((accepted != null || command.Kind == CairnFrame.EndInput) && !payloads.TryAdd(new CairnFrame.Item { Kind = command.Kind, Payload = accepted == null ? null : accepted.Input, Body = accepted == null || Target == null ? null : accepted.Armed })) throw new Exception("worker input queue is full");
        }
      } catch { state.Cancel(CairnAtomicGuardian.Now); }
    }
    void WriteInput() {
      try {
        foreach (CairnFrame.Item command in payloads.GetConsumingEnumerable()) {
          if (command.Kind == CairnFrame.EndInput) { pipes.EndInput(); return; }
          // A tool target streams, so its Armed waits until the pipe takes every byte; a script's Armed only confirms the cutoff.
          pipes.Write(command.Payload, 0); if (command.Body != null) Send(CairnFrame.Armed, command.Body);
        }
      } catch { state.Cancel(CairnAtomicGuardian.Now); }
    }
    bool Permit(byte[] ready, IntPtr owner, long until) {
      CairnFrame.Item permit = null;
      var readDone = new ManualResetEvent(false);
      Thread read = new Thread(delegate() {
        try { Send(CairnFrame.Ready, ready); permit = reader.Read(); }
        catch { }
        finally { readDone.Set(); }
      });
      read.IsBackground = true; read.Start();
      uint result = WaitForMultipleObjects(3, new IntPtr[] { owner, cancel.SafeWaitHandle.DangerousGetHandle(), readDone.SafeWaitHandle.DangerousGetHandle() }, false, CairnAtomicGuardian.RemainingAt(until, CairnAtomicGuardian.Now));
      if (result != 2) return false;
      read.Join(); readDone.Dispose();
      return permit != null && permit.Kind == CairnFrame.Permit && CairnAtomicSession.Constant(ready, permit.Payload) && CairnAtomicGuardian.Now < until;
    }
    public uint RunWorker(CairnAtomicJob.Child child, IntPtr owner, long bootstrapUntil) {
      pipes.ReleaseChildEnds();
      arm(Target == null ? state.Cutoff : Math.Min(bootstrapUntil, state.Cutoff));
      if (!state.Done(CairnAtomicGuardian.Now)) pipes.StartPumps(delegate() { state.Cancel(CairnAtomicGuardian.Now); }, Math.Min(bootstrapUntil, state.Cutoff));
      if (!state.Done(CairnAtomicGuardian.Now) && !cancel.WaitOne(0)) {
        byte[] ready = new byte[Target == null ? 20 : 32];
        CairnFrame.PutU32(ready, 0, child.Pid);
        CairnFrame.PutU64(ready, 4, ulong.Parse(CairnAtomicJob.Birth(child.Process)));
        CairnFrame.PutU64(ready, 12, (ulong)state.Cutoff);
        long launchUntil = Math.Min(bootstrapUntil, state.Cutoff);
        if (Target != null) {
          using (var holder = System.Diagnostics.Process.GetCurrentProcess()) CairnFrame.PutU32(ready, 20, (uint)holder.Id);
          CairnFrame.PutU64(ready, 24, ulong.Parse(CairnAtomicJob.Birth(CairnAtomicGuardian.CurrentProcess)));
          if (!Permit(ready, owner, launchUntil)) { state.Cancel(CairnAtomicGuardian.Now); return state.Status; }
          arm(state.Cutoff);
        }
        input = new Thread(WriteInput); input.IsBackground = true; input.Start();
        ManualResetEvent published = new ManualResetEvent(false);
        Thread notify = new Thread(delegate() {
          try {
            if (Target == null) Send(CairnFrame.Ready, ready);
            published.Set(); ReadCommands();
          } catch { state.Cancel(CairnAtomicGuardian.Now); published.Set(); }
        });
        notify.IsBackground = true; notify.Start();
        if (!published.WaitOne((int)CairnAtomicGuardian.RemainingAt(launchUntil, CairnAtomicGuardian.Now))) state.Cancel(CairnAtomicGuardian.Now);
        if (!state.Done(CairnAtomicGuardian.Now) && !cancel.WaitOne(0) && CairnAtomicGuardian.Now < launchUntil) {
          try {
            CairnAtomicJob.Resume(child);
            if (Target != null) Send(CairnFrame.Resumed, ready);
          } catch { state.Cancel(CairnAtomicGuardian.Now); }
        } else state.Cancel(CairnAtomicGuardian.Now);
        while (!state.Done(CairnAtomicGuardian.Now)) {
          uint answer = WaitForMultipleObjects(4, new IntPtr[] { child.Process, owner, cancel.SafeWaitHandle.DangerousGetHandle(), state.Changed.SafeWaitHandle.DangerousGetHandle() }, false, CairnAtomicGuardian.RemainingAt(state.Cutoff, CairnAtomicGuardian.Now));
          if (answer == 0) state.Finish(CairnAtomicJob.ExitCode(child.Process), CairnAtomicGuardian.Now);
          else if (answer == 1 || answer == 2 || answer == 0xffffffff) state.Cancel(CairnAtomicGuardian.Now);
        }
      } else state.Cancel(CairnAtomicGuardian.Now);
      return state.Status;
    }
    public bool Drain(long until) {
      payloads.CompleteAdding();
      bool inputEnded = input == null || input.Join((int)CairnAtomicGuardian.RemainingAt(until, CairnAtomicGuardian.Now));
      bool outputEnded = pipes.Drain(until);
      if (inputEnded && outputEnded) OwnerRelay.CloseOutputs();
      return inputEnded && outputEnded;
    }
    public void Terminal(byte[] payload) { Send(CairnFrame.Terminal, payload); }
    public void Dispose() { payloads.CompleteAdding(); pipes.Dispose(); cancel.Dispose(); }
  }
}
`;
