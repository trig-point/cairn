export const ATOMIC_STAGING_SOURCE = String.raw`
namespace CairnAtomicFiles {
  using System;
  using System.Collections.Generic;
  using System.ComponentModel;
  using System.IO;
  using System.Runtime.InteropServices;
  using System.Security.AccessControl;
  using System.Security.Principal;
  using System.Text;
  using System.Threading;
  using Microsoft.Win32.SafeHandles;

  public sealed class RunBinding {
    public readonly string RunGuid, ParentPath, Path;
    public readonly FileIdentity ParentIdentity, Identity;
    public readonly ulong Sequence;
    public bool SourceRemovedByCleanup { get; internal set; }
    public RunBinding(string runGuid, string parentPath, string path, FileIdentity parentIdentity, FileIdentity identity, ulong sequence) {
      RunGuid = runGuid; ParentPath = parentPath; Path = path;
      ParentIdentity = parentIdentity; Identity = identity; Sequence = sequence;
    }
    internal bool Matches(RunBinding other) {
      return other != null && RunGuid == other.RunGuid && ParentPath == other.ParentPath && Path == other.Path &&
        Sequence == other.Sequence && ParentIdentity != null && Identity != null && other.ParentIdentity != null && other.Identity != null &&
        ParentIdentity.Matches(other.ParentIdentity) && Identity.Matches(other.Identity);
    }
  }

  public sealed class StagedRun : IDisposable {
    readonly DirectoryLease lease;
    readonly EventWaitHandle shutdown, cancel;
    FileIdentity sourceIdentity;
    bool disposed;
    public RunBinding Binding { get; private set; }

    StagedRun(string runGuid, ulong sequence) {
      Guid parsed;
      if (!Guid.TryParseExact(runGuid, "D", out parsed) || parsed.ToString("D") != runGuid || sequence == 0)
        throw new ArgumentException("invalid staging GUID or sequence");
      try {
        shutdown = ExclusiveEvent(runGuid, "shutdown");
        cancel = ExclusiveEvent(runGuid, "cancel");
        lease = DirectoryLease.Create(runGuid);
        Binding = new RunBinding(runGuid, lease.ParentPath, lease.Path, lease.ParentIdentity, lease.Identity, sequence);
        Check(Binding);
      } catch { Dispose(); throw; }
    }

    public static StagedRun Begin(string runGuid, ulong sequence) { return new StagedRun(runGuid, sequence); }

    static EventWaitHandle ExclusiveEvent(string runGuid, string role) {
      EventWaitHandleSecurity security = new EventWaitHandleSecurity();
      using (WindowsIdentity user = WindowsIdentity.GetCurrent()) {
        security.SetOwner(user.User);
        security.SetAccessRuleProtection(true, false);
        security.AddAccessRule(new EventWaitHandleAccessRule(user.User, EventWaitHandleRights.FullControl, AccessControlType.Allow));
      }
      bool created;
      EventWaitHandle handle = new EventWaitHandle(false, EventResetMode.ManualReset,
        @"Local\CairnAtomic-" + runGuid + "-" + role, out created, security);
      if (!created) { handle.Dispose(); throw new IOException("staging event collision: " + role); }
      return handle;
    }

    public void StageSource(byte[] source) {
      StageSource(source, delegate(FileStream stream, byte[] bytes) { stream.Write(bytes, 0, bytes.Length); });
    }

    internal void StageSource(byte[] source, Action<FileStream, byte[]> write) {
      if (source == null) throw new ArgumentNullException("source");
      Check(Binding);
      bool created;
      using (SafeFileHandle handle = Native.OpenNode(lease.LeafHandle, "worker.ps1", 0x00120183, 2, false, out created)) {
        if (!created) throw new IOException("source was not created exclusively");
        sourceIdentity = Native.Identity(handle);
        using (FileStream stream = new FileStream(handle, FileAccess.Write)) {
          write(stream, source);
          stream.Flush(true);
        }
      }
      Check(Binding);
    }

    public void Check(RunBinding expected) {
      if (disposed) throw new ObjectDisposedException("StagedRun");
      if (Binding == null || !Binding.Matches(expected)) throw new IOException("staging binding mismatch or unreadable");
      lease.Check();
      if (sourceIdentity != null) {
        bool created;
        try {
          using (SafeFileHandle source = Native.OpenNode(lease.LeafHandle, "worker.ps1", 0x00120081, 1, false, out created)) {
            if (Binding.SourceRemovedByCleanup || (Native.Attributes(source) & 0x410) != 0 || !sourceIdentity.Matches(Native.Identity(source)))
              throw new IOException("staged source identity changed");
          }
        } catch (Win32Exception failure) {
          if (!Binding.SourceRemovedByCleanup || failure.NativeErrorCode != 2) throw;
        }
      }
    }

    public void Remove(RunBinding expected) {
      Check(expected);
      lease.RemoveWithSource(sourceIdentity, delegate { Binding.SourceRemovedByCleanup = true; });
      Dispose();
    }

    public void Dispose() {
      if (disposed) return;
      disposed = true;
      if (lease != null) lease.Dispose();
      if (cancel != null) cancel.Dispose();
      if (shutdown != null) shutdown.Dispose();
    }
  }

  static partial class Native {
    [DllImport("ntdll.dll")]
    static extern int NtQueryDirectoryFile(SafeFileHandle handle, IntPtr completionEvent, IntPtr routine, IntPtr context,
      out IoStatus status, byte[] data, uint length, int kind, [MarshalAs(UnmanagedType.U1)] bool single,
      IntPtr name, [MarshalAs(UnmanagedType.U1)] bool restart);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetFileInformationByHandle(SafeFileHandle handle, int kind, byte[] data, uint length);

    internal static uint Attributes(SafeFileHandle handle) {
      byte[] data = new byte[8];
      if (!GetFileInformationByHandleEx(handle, 9, data, 8)) throw new Win32Exception(Marshal.GetLastWin32Error());
      return BitConverter.ToUInt32(data, 0);
    }

    static List<string> Children(SafeFileHandle directory) {
      List<string> names = new List<string>();
      byte[] data = new byte[65536];
      bool restart = true;
      while (true) {
        IoStatus status;
        int result = NtQueryDirectoryFile(directory, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out status,
          data, (uint)data.Length, 12, false, IntPtr.Zero, restart);
        if (result == unchecked((int)0x80000006)) return names;
        if (result != 0) throw new Win32Exception((int)RtlNtStatusToDosError(result), "run directory enumeration failed");
        long available = status.Information.ToInt64();
        if (available < 12 || available > data.Length) throw new IOException("invalid directory enumeration length");
        int offset = 0;
        while (true) {
          if (offset + 12 > available) throw new IOException("truncated directory enumeration");
          uint next = BitConverter.ToUInt32(data, offset);
          uint length = BitConverter.ToUInt32(data, offset + 8);
          if ((length & 1) != 0 || length > available - offset - 12) throw new IOException("invalid directory entry length");
          string name = Encoding.Unicode.GetString(data, offset + 12, checked((int)length));
          if (name != "." && name != "..") { RequireName(name); names.Add(name); }
          if (next == 0) break;
          if (next < 12 + length || next > available - offset) throw new IOException("invalid next directory entry");
          offset = checked(offset + (int)next);
        }
        restart = false;
      }
    }

    internal static void RemoveChildren(SafeFileHandle directory, int depth, FileIdentity sourceIdentity, Action sourceRemoved) {
      if (depth > 128) throw new IOException("run directory nesting exceeds removal limit");
      foreach (string name in Children(directory)) {
        bool isSource = String.Equals(name, "worker.ps1", StringComparison.OrdinalIgnoreCase) && sourceIdentity != null;
        bool created;
        using (SafeFileHandle child = OpenNode(directory, name, 0x00130081, 1, false, out created)) {
          FileIdentity identity = Identity(child);
          if (isSource && !sourceIdentity.Matches(identity)) throw new IOException("staged source identity changed");
          uint attributes = Attributes(child);
          if ((attributes & 0x410) == 0x10) RemoveChildren(child, depth + 1, null, null);
          using (SafeFileHandle current = OpenNode(directory, name, 0x00120080, 1, false, out created)) {
            if (!identity.Matches(Identity(current))) throw new IOException("child removal identity changed");
          }
          Delete(child);
        }
        if (isSource) sourceRemoved();
      }
    }

    internal static void Delete(SafeFileHandle handle) {
      if (!SetFileInformationByHandle(handle, 4, new byte[] { 1 }, 1))
        throw new Win32Exception(Marshal.GetLastWin32Error(), "held identity removal failed");
    }

    internal static void RequireAbsent(SafeFileHandle parent, string leaf) {
      try {
        bool created;
        using (SafeFileHandle remaining = OpenNode(parent, leaf, 0x00120080, 1, false, out created)) {
          throw new IOException("run directory removal unconfirmed");
        }
      } catch (Win32Exception failure) {
        if (failure.NativeErrorCode != 2) throw;
      }
    }
  }
}`;
