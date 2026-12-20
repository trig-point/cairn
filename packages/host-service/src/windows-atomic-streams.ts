export const ATOMIC_STREAM_SOURCE = String.raw`
namespace CairnAtomicStreams {
  using System;
  using System.ComponentModel;
  using System.Runtime.InteropServices;
  using System.Threading;
  using Microsoft.Win32.SafeHandles;

  public sealed class AcceptedRequest {
    public readonly byte[] Armed, Input;
    public AcceptedRequest(byte[] armed, byte[] input) { Armed = armed; Input = input; }
  }

  public sealed class RequestState {
    const int RequestHeaderBytes = 12;
    readonly object gate = new object();
    readonly long runUntil;
    readonly bool wholeScript;
    ulong current, last, prepared;
    long requestUntil, preparedUntil;
    bool ended, finished;
    uint status, cause;
    public readonly AutoResetEvent Changed = new AutoResetEvent(false);
    public RequestState(long runUntil, bool wholeScript, long initialUntil, long now) {
      this.runUntil = runUntil; this.wholeScript = wholeScript;
      if (wholeScript) { current = last = 1; requestUntil = Math.Min(runUntil, initialUntil); }
      Check(now);
    }
    long Until { get { return prepared != 0 ? preparedUntil : current == 0 ? runUntil : Math.Min(runUntil, requestUntil); } }
    void Check(long now) { if (!finished && now >= Until) { finished = true; status = cause = 124; Changed.Set(); } }
    void Arm(ulong id, long until, long now) {
      if (id == 0 || id <= last || until <= now || until - now > CairnBudget.MaxRequest) throw new Exception("request is out of range");
      current = last = id; requestUntil = Math.Min(runUntil, until);
    }
    // The guardian arms before forwarding bytes, so a stalled payload cannot restart its budget.
    public void Prepare(byte[] armed, long now) {
      lock (gate) {
        Check(now);
        if (finished || ended || wholeScript || prepared != 0 || armed.Length != 16) throw new Exception("request preparation is invalid");
        ulong id = CairnFrame.GetU64(armed, 0); long until = checked((long)CairnFrame.GetU64(armed, 8));
        if (id == 0 || id <= last || until < 1 || until > runUntil || until > checked(now + CairnBudget.MaxRequest)) throw new Exception("prepared cutoff is invalid");
        prepared = id; preparedUntil = until; Check(now); Changed.Set();
      }
    }
    public long Cutoff { get { lock (gate) return Until; } }
    public bool Done(long now) { lock (gate) { Check(now); return finished; } }
    public uint Status { get { lock (gate) return status; } }
    public uint Cause { get { lock (gate) return cause; } }
    public void Finish(uint exit, long now) { lock (gate) { Check(now); if (!finished) { finished = true; status = exit; } Changed.Set(); } }
    public void Cancel(long now) { lock (gate) { Check(now); if (!finished) { finished = true; status = cause = 1; } Changed.Set(); } }
    public AcceptedRequest Accept(byte kind, byte[] payload, long now) {
      lock (gate) {
        Check(now);
        if (finished || ended) throw new Exception("request arrived after settlement");
        int offset = kind == CairnFrame.Next ? 8 : 0;
        if (kind == CairnFrame.Request || kind == CairnFrame.Next) {
          if (wholeScript || payload.Length < offset + RequestHeaderBytes || payload.Length > CairnFrame.MaxBytes - CairnFrame.HeaderBytes) throw new Exception("request payload is invalid");
          if (kind == CairnFrame.Next) {
            if (current == 0 || CairnFrame.GetU64(payload, 0) != current) throw new Exception("completion does not match request");
          } else if (current != 0) throw new Exception("request is already outstanding");
          uint budget = CairnFrame.GetU32(payload, offset + 8);
          if (budget < 1 || budget > CairnBudget.MaxRequest) throw new Exception("request budget is out of range");
          byte[] input = new byte[payload.Length - offset - RequestHeaderBytes];
          Buffer.BlockCopy(payload, offset + RequestHeaderBytes, input, 0, input.Length);
          ulong id = CairnFrame.GetU64(payload, offset);
          if (prepared != 0 && (prepared != id || preparedUntil > checked(now + budget))) throw new Exception("prepared request does not match");
          Arm(id, prepared != 0 ? preparedUntil : checked(now + budget), now); prepared = 0;
          Changed.Set();
          byte[] armed = new byte[16]; CairnFrame.PutU64(armed, 0, current); CairnFrame.PutU64(armed, 8, (ulong)Until);
          return new AcceptedRequest(armed, input);
        }
        if (prepared != 0) throw new Exception("prepared request is missing");
        if (kind == CairnFrame.Complete) {
          if (wholeScript || payload.Length != 8 || current == 0 || CairnFrame.GetU64(payload, 0) != current) throw new Exception("completion does not match request");
          current = 0; Changed.Set(); return null;
        }
        if (kind != CairnFrame.EndInput || payload.Length != 0 || (!wholeScript && current != 0)) throw new Exception("input cannot end with an outstanding request");
        ended = true; return null;
      }
    }
  }

  public sealed class WorkerPipes : IDisposable {
    [StructLayout(LayoutKind.Sequential)] struct Security { public int Length; public IntPtr Descriptor; public bool Inherit; }
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool CreatePipe(out IntPtr read, out IntPtr write, ref Security security, uint size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool CancelSynchronousIo(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenThread(uint access, bool inherit, uint id);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    readonly IntPtr[] child = new IntPtr[3], parent = new IntPtr[3];
    readonly Thread[] pumps = new Thread[2];
    readonly IntPtr[] pumpThreads = new IntPtr[2];
    readonly ManualResetEvent[] pumpStarted = { new ManualResetEvent(false), new ManualResetEvent(false) };
    FileStream input;
    volatile bool failed;
    bool disposed;
    public IntPtr[] ChildHandles { get { return child; } }
    public WorkerPipes() {
      try {
        Security security = new Security(); security.Length = Marshal.SizeOf(typeof(Security)); security.Inherit = true;
        for (int index = 0; index < 3; index++) {
          IntPtr read, write;
          if (!CreatePipe(out read, out write, ref security, 65536)) throw new Win32Exception(Marshal.GetLastWin32Error(), "create worker pipe");
          child[index] = index == 0 ? read : write; parent[index] = index == 0 ? write : read;
          if (!SetHandleInformation(parent[index], 1, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "exclude parent pipe");
        }
        input = new FileStream(new SafeFileHandle(parent[0], false), FileAccess.Write, 4096);
      } catch { Dispose(); throw; }
    }
    public void ReleaseChildEnds() {
      for (int index = 0; index < 3; index++) if (child[index] != IntPtr.Zero) { CairnAtomicJob.CloseHandle(child[index]); child[index] = IntPtr.Zero; }
    }
    public void StartPumps(Action fail, long until) {
      for (int index = 0; index < 2; index++) {
        int slot = index;
        pumps[slot] = new Thread(delegate() {
          pumpThreads[slot] = OpenThread(1, false, GetCurrentThreadId()); pumpStarted[slot].Set();
          try {
            if (pumpThreads[slot] == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "open pump thread");
            using (FileStream output = new FileStream(new SafeFileHandle(parent[slot + 1], false), FileAccess.Read, 4096)) {
              Stream target = slot == 0 ? Console.OpenStandardOutput() : Console.OpenStandardError();
              byte[] buffer = new byte[65536]; int count;
              while ((count = output.Read(buffer, 0, buffer.Length)) != 0) { target.Write(buffer, 0, count); target.Flush(); }
            }
          } catch { failed = true; fail(); }
        });
        pumps[slot].IsBackground = true; pumps[slot].Start();
      }
      for (int index = 0; index < 2; index++) if (!pumpStarted[index].WaitOne((int)CairnAtomicGuardian.RemainingAt(until, CairnAtomicGuardian.Now)) || pumpThreads[index] == IntPtr.Zero) throw new Exception("pipe pump did not arm");
    }
    public void Write(byte[] bytes, int offset) { input.Write(bytes, offset, bytes.Length - offset); input.Flush(); }
    public void EndInput() { input.Dispose(); input = null; CairnAtomicJob.CloseHandle(parent[0]); parent[0] = IntPtr.Zero; }
    public bool Drain(long until) {
      foreach (Thread pump in pumps) if (pump != null && !pump.Join((int)CairnAtomicGuardian.RemainingAt(until, CairnAtomicGuardian.Now))) return false;
      return !failed;
    }
    public void Dispose() {
      if (disposed) return;
      disposed = true;
      ReleaseChildEnds();
      for (int index = 0; index < 2; index++) if (pumps[index] != null && pumpStarted[index].WaitOne(0) && pumpThreads[index] != IntPtr.Zero) {
        CancelSynchronousIo(pumpThreads[index]); CairnAtomicJob.CloseHandle(pumpThreads[index]); pumpThreads[index] = IntPtr.Zero;
      }
      for (int index = 0; index < 3; index++) if (parent[index] != IntPtr.Zero) { CairnAtomicJob.CloseHandle(parent[index]); parent[index] = IntPtr.Zero; }
    }
  }
}
`;
