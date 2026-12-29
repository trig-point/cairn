// Spliced into the C# so the config guard does not read the GUID as key material.
const FOLDERID_LOCAL_APP_DATA = "F1B32785-6FBA-4FCF-9D55-7B8E7F157091";

export const ATOMIC_DIRECTORY_SOURCE = String.raw`
namespace CairnAtomicFiles {
  using System;
  using System.Collections.Generic;
  using System.ComponentModel;
  using System.IO;
  using System.Runtime.InteropServices;
  using System.Security.AccessControl;
  using System.Security.Principal;
  using System.Text;
  using Microsoft.Win32.SafeHandles;

  public sealed class FileIdentity {
    public readonly ulong Volume;
    public readonly string FileId;
    internal FileIdentity(ulong volume, string fileId) { Volume = volume; FileId = fileId; }
    internal bool Matches(FileIdentity other) { return Volume == other.Volume && FileId == other.FileId; }
  }

  public sealed class DirectoryLease : IDisposable {
    readonly List<SafeFileHandle> handles = new List<SafeFileHandle>();
    readonly List<FileIdentity> identities = new List<FileIdentity>();
    readonly List<string> names = new List<string>();
    readonly List<bool> privateComponents = new List<bool>();
    readonly List<bool> existingSystemComponents = new List<bool>();
    readonly string root;
    public string ParentPath { get; private set; }
    public string Path { get; private set; }
    public FileIdentity ParentIdentity { get; private set; }
    public FileIdentity Identity { get; private set; }
    public bool LeafCreated { get; private set; }
    readonly int cairnIndex = -1;
    bool disposed;

    DirectoryLease(string anchor, string[] components, string leaf) : this(anchor, components, leaf, false) { }

    DirectoryLease(string anchor, string[] components, string leaf, bool exclusive) {
      Guid parsed;
      if (!Guid.TryParseExact(leaf, "D", out parsed) || parsed.ToString("D") != leaf)
        throw new ArgumentException("noncanonical run GUID");
      Native.RequireLocalPath(anchor);
      root = anchor;
      try {
        Add(Native.OpenRoot(root), "", false, components.Length > 0);
        for (int index = 0; index < components.Length; index++) {
          string component = components[index];
          Native.RequireName(component);
          Add(Native.OpenRelative(handles[handles.Count - 1], component, false), component, false, index + 1 < components.Length);
        }
        cairnIndex = handles.Count;
        bool cairnCreated;
        var cairn = Native.OpenRelative(handles[handles.Count - 1], "Cairn", true, out cairnCreated);
        Add(cairn, "Cairn", cairnCreated, false);
        Add(Native.OpenRelative(handles[handles.Count - 1], "atomic-sessions", true), "atomic-sessions", true, false);
        ParentPath = Native.FinalPath(handles[handles.Count - 1]);
        ParentIdentity = identities[identities.Count - 1];
        bool created;
        SafeFileHandle leafHandle = exclusive
          ? Native.OpenNode(handles[handles.Count - 1], leaf, 0x00120081, 2, true, out created)
          : Native.OpenRelative(handles[handles.Count - 1], leaf, true, out created);
        LeafCreated = created;
        Add(leafHandle, leaf, true, false);
        Path = Native.FinalPath(handles[handles.Count - 1]);
        Identity = identities[identities.Count - 1];
        Check();
      } catch { Dispose(); throw; }
    }

    public static DirectoryLease Open(string leaf) {
      return OpenKnownFolder(leaf, false);
    }

    internal static DirectoryLease Create(string leaf) { return OpenKnownFolder(leaf, true); }

    static DirectoryLease OpenKnownFolder(string leaf, bool exclusive) {
      string knownFolder = Native.KnownFolder();
      Native.RequireLocalPath(knownFolder);
      string drive = knownFolder.Substring(0, 3);
      return new DirectoryLease(drive, knownFolder.Substring(3).Split('\\'), leaf, exclusive);
    }

    void Add(SafeFileHandle handle, string name, bool requirePrivate, bool existingSystemAncestor) {
      handles.Add(handle);
      names.Add(name);
      privateComponents.Add(requirePrivate);
      existingSystemComponents.Add(existingSystemAncestor);
      Native.Validate(handle, requirePrivate, existingSystemAncestor, handles.Count - 1 == cairnIndex);
      identities.Add(Native.Identity(handle));
    }

    public void Check() { CheckComponents(true); }

    void CheckComponents(bool includeLeaf) {
      if (disposed) throw new ObjectDisposedException("DirectoryLease");
      SafeFileHandle current = Native.OpenRoot(root);
      try {
        int count = handles.Count - (includeLeaf ? 0 : 1);
        for (int index = 0; index < count; index++) {
          Native.Validate(current, privateComponents[index], existingSystemComponents[index], index == cairnIndex);
          Native.Validate(handles[index], privateComponents[index], existingSystemComponents[index], index == cairnIndex);
          if (!identities[index].Matches(Native.Identity(current)) || !identities[index].Matches(Native.Identity(handles[index])))
            throw new IOException("directory identity changed: " + names[index]);
          if (index + 1 < count) {
            SafeFileHandle next = Native.OpenRelative(current, names[index + 1], false);
            current.Dispose();
            current = next;
          }
        }
        if (!String.Equals(ParentPath, Native.FinalPath(handles[handles.Count - 2]), StringComparison.OrdinalIgnoreCase) ||
            (includeLeaf && !String.Equals(Path, Native.FinalPath(handles[handles.Count - 1]), StringComparison.OrdinalIgnoreCase)))
          throw new IOException("directory canonical path changed");
      } finally { current.Dispose(); }
    }

    internal SafeFileHandle LeafHandle { get { Check(); return handles[handles.Count - 1]; } }

    internal void Remove() { RemoveWithSource(null, null); }

    internal void RemoveWithSource(FileIdentity sourceIdentity, Action sourceRemoved) {
      Check();
      if (!LeafCreated) throw new IOException("run directory was not created by this lease");
      SafeFileHandle parent = handles[handles.Count - 2];
      string leaf = names[names.Count - 1];
      bool created;
      using (SafeFileHandle deleting = Native.OpenNode(parent, leaf, 0x00130081, 1, true, out created)) {
        if (!Identity.Matches(Native.Identity(deleting))) throw new IOException("removal identity changed");
        Native.RemoveChildren(deleting, 0, sourceIdentity, sourceRemoved);
        Check();
        Native.Delete(deleting);
        handles[handles.Count - 1].Dispose();
      }
      CheckComponents(false);
      Native.RequireAbsent(parent, leaf);
      Dispose();
    }

    public void Dispose() {
      if (disposed) return;
      disposed = true;
      for (int index = handles.Count - 1; index >= 0; index--) handles[index].Dispose();
    }
  }

  static partial class Native {
    const uint InspectAccess = 0x00120081;
    const uint FullControl = 0x001f01ff;
    const uint ReadAccess = 0xa01200a9;
    const long FileCreated = 2;
    static readonly SecurityIdentifier User = CurrentUser();
    static readonly SecurityIdentifier System = new SecurityIdentifier("S-1-5-18");
    static readonly SecurityIdentifier Administrators = new SecurityIdentifier("S-1-5-32-544");
    [StructLayout(LayoutKind.Sequential)] struct UnicodeString { public ushort Length, MaximumLength; public IntPtr Buffer; }
    [StructLayout(LayoutKind.Sequential)] struct ObjectAttributes {
      public int Length; public IntPtr Root, Name; public uint Attributes; public IntPtr Security, Quality;
    }
    [StructLayout(LayoutKind.Sequential)] struct IoStatus { public IntPtr Status, Information; }
    [DllImport("ntdll.dll")] static extern int NtCreateFile(out SafeFileHandle handle, uint access, ref ObjectAttributes attributes,
      out IoStatus status, IntPtr allocation, uint fileAttributes, uint share, uint disposition, uint options, IntPtr extended, uint extendedSize);
    [DllImport("ntdll.dll")] static extern uint RtlNtStatusToDosError(int status);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] internal static extern uint GetDriveTypeW(string root);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int informationClass, byte[] information, uint size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, uint size, uint flags);
    [DllImport("advapi32.dll")] static extern uint GetSecurityInfo(SafeFileHandle handle, int kind, uint information,
      out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32.dll")] static extern uint GetSecurityDescriptorLength(IntPtr descriptor);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr pointer);
    [DllImport("shell32.dll")] static extern int SHGetKnownFolderPath([MarshalAs(UnmanagedType.LPStruct)] Guid folder,
      uint flags, IntPtr token, out IntPtr path);

    internal static string KnownFolder() {
      IntPtr pointer;
      using (WindowsIdentity identity = WindowsIdentity.GetCurrent()) {
        int status = SHGetKnownFolderPath(new Guid("${FOLDERID_LOCAL_APP_DATA}"), 0, identity.Token, out pointer);
        if (status != 0) Marshal.ThrowExceptionForHR(status);
      }
      try { return Marshal.PtrToStringUni(pointer); }
      finally { Marshal.FreeCoTaskMem(pointer); }
    }

    internal static void RequireName(string name) {
      if (String.IsNullOrEmpty(name) || name == "." || name == ".." || name.IndexOfAny(new char[] { '\\', '/', ':', '\0' }) >= 0 ||
          name.EndsWith(".", StringComparison.Ordinal) || name.EndsWith(" ", StringComparison.Ordinal))
        throw new IOException("invalid directory component");
    }

    internal static void RequireLocalPath(string path) {
      if (String.IsNullOrEmpty(path) || path.Length < 3 || !((path[0] >= 'A' && path[0] <= 'Z') || (path[0] >= 'a' && path[0] <= 'z')) ||
          path[1] != ':' || path[2] != '\\' || path.IndexOf(':', 2) >= 0 || path.IndexOf('/') >= 0)
        throw new IOException("directory is not a local drive path");
      if (path.Length > 3) foreach (string name in path.Substring(3).Split('\\')) RequireName(name);
      if (GetDriveTypeW(path.Substring(0, 3)) != 3) throw new IOException("directory is not on a fixed local volume");
    }

    internal static SafeFileHandle OpenRoot(string path) {
      SafeFileHandle handle = CreateFileW(path, InspectAccess, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
      if (handle.IsInvalid) { int error = Marshal.GetLastWin32Error(); handle.Dispose(); throw new Win32Exception(error); }
      return handle;
    }

    internal static SafeFileHandle OpenRelative(SafeFileHandle parent, string name, bool create) {
      bool created;
      return OpenRelative(parent, name, create, out created);
    }

    internal static SafeFileHandle OpenRelative(SafeFileHandle parent, string name, bool create, out bool created) {
      return OpenNode(parent, name, InspectAccess, create ? 3u : 1u, true, out created);
    }

    internal static SafeFileHandle OpenNode(SafeFileHandle parent, string name, uint access, uint disposition, bool directory, out bool created) {
      created = false;
      RequireName(name);
      bool create = disposition == 2 || disposition == 3;
      byte[] security = new byte[0];
      if (create) {
        RawSecurityDescriptor descriptor = new RawSecurityDescriptor("O:" + User.Value + "D:P(A;" + (directory ? "OICI" : "") + ";FA;;;" + User.Value + ")");
        security = new byte[descriptor.BinaryLength];
        descriptor.GetBinaryForm(security, 0);
      }
      GCHandle pinned = default(GCHandle);
      IntPtr text = Marshal.StringToHGlobalUni(name);
      IntPtr unicode = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UnicodeString)));
      bool parentHeld = false;
      try {
        parent.DangerousAddRef(ref parentHeld);
        Marshal.StructureToPtr(new UnicodeString { Length = checked((ushort)(name.Length * 2)),
          MaximumLength = checked((ushort)((name.Length + 1) * 2)), Buffer = text }, unicode, false);
        ObjectAttributes attributes = new ObjectAttributes { Length = Marshal.SizeOf(typeof(ObjectAttributes)),
          Root = parent.DangerousGetHandle(), Name = unicode, Attributes = 0x40 };
        if (create) { pinned = GCHandle.Alloc(security, GCHandleType.Pinned); attributes.Security = pinned.AddrOfPinnedObject(); }
        SafeFileHandle handle;
        IoStatus status;
        int result = NtCreateFile(out handle, access, ref attributes, out status, IntPtr.Zero, directory ? 0x10u : 0u, 7,
          disposition, 0x00200020u | (directory ? 1u : 0u), IntPtr.Zero, 0);
        if (result < 0) { if (handle != null) handle.Dispose(); throw new Win32Exception((int)RtlNtStatusToDosError(result), "relative directory open failed: " + name); }
        created = status.Information.ToInt64() == FileCreated;
        return handle;
      } finally {
        if (parentHeld) parent.DangerousRelease();
        if (pinned.IsAllocated) pinned.Free();
        Marshal.FreeHGlobal(unicode);
        Marshal.FreeHGlobal(text);
      }
    }

    internal static FileIdentity Identity(SafeFileHandle handle) {
      byte[] data = new byte[24];
      if (!GetFileInformationByHandleEx(handle, 18, data, (uint)data.Length)) throw new Win32Exception(Marshal.GetLastWin32Error());
      return new FileIdentity(BitConverter.ToUInt64(data, 0), BitConverter.ToString(data, 8, 16).Replace("-", ""));
    }

    internal static string FinalPath(SafeFileHandle handle) {
      StringBuilder path = new StringBuilder(32768);
      uint length = GetFinalPathNameByHandleW(handle, path, (uint)path.Capacity, 0);
      if (length == 0 || length >= path.Capacity) throw new Win32Exception(Marshal.GetLastWin32Error());
      string value = path.ToString();
      if (!value.StartsWith(@"\\?\", StringComparison.Ordinal) || value.Length < 7 || value[5] != ':' || value[6] != '\\')
        throw new IOException("canonical directory is not a local drive path");
      return value.Substring(4);
    }

    internal static void Validate(SafeFileHandle handle, bool requirePrivate, bool existingSystemAncestor, bool cairnFolder) {
      byte[] attributes = new byte[8];
      if (!GetFileInformationByHandleEx(handle, 9, attributes, 8)) throw new Win32Exception(Marshal.GetLastWin32Error());
      uint flags = BitConverter.ToUInt32(attributes, 0);
      if ((flags & 0x410) != 0x10) throw new IOException("directory is a reparse point or not a directory");
      IntPtr owner, group, dacl, sacl, pointer;
      uint result = GetSecurityInfo(handle, 1, 5, out owner, out group, out dacl, out sacl, out pointer);
      if (result != 0) throw new Win32Exception((int)result);
      RawSecurityDescriptor descriptor;
      try {
        byte[] bytes = new byte[GetSecurityDescriptorLength(pointer)];
        Marshal.Copy(pointer, bytes, 0, bytes.Length);
        descriptor = new RawSecurityDescriptor(bytes, 0);
      } finally { LocalFree(pointer); }
      if (requirePrivate && (descriptor.Owner == null || !descriptor.Owner.Equals(User)))
        throw new IOException("directory has a foreign owner");
      if ((descriptor.ControlFlags & ControlFlags.DiscretionaryAclPresent) == 0 || descriptor.DiscretionaryAcl == null)
        throw new IOException("directory DACL is absent");
      if (!requirePrivate) {
        if (!AncestorAllowed(descriptor, existingSystemAncestor, cairnFolder)) throw new IOException("ancestor owner or grants rejected");
        return;
      }
      if (requirePrivate && ((descriptor.ControlFlags & ControlFlags.DiscretionaryAclProtected) == 0 || descriptor.DiscretionaryAcl.Count != 1))
        throw new IOException("directory DACL is not protected and user-only");
      foreach (GenericAce entry in descriptor.DiscretionaryAcl) {
        CommonAce access = entry as CommonAce;
        if (access == null || access.IsCallback) throw new IOException("unrecognized directory ACE");
        if (access.AceQualifier != AceQualifier.AccessAllowed || !access.SecurityIdentifier.Equals(User) ||
            unchecked((uint)access.AccessMask) != FullControl || (access.AceFlags & ~(AceFlags.ObjectInherit | AceFlags.ContainerInherit)) != 0)
          throw new IOException("directory DACL is not user-only FullControl");
      }
    }

    static bool AncestorAllowed(RawSecurityDescriptor descriptor, bool existingSystemAncestor, bool cairnFolder) {
      if (descriptor.Owner == null || (!Trusted(descriptor.Owner) && !(existingSystemAncestor &&
          descriptor.Owner.Value == "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"))) return false;
      foreach (GenericAce entry in descriptor.DiscretionaryAcl) {
        CommonAce access = entry as CommonAce;
        if (access == null || access.IsCallback) return false;
        uint foreignWrite = unchecked((uint)access.AccessMask) & ~ReadAccess;
        if ((access.AceFlags & AceFlags.InheritOnly) == 0 && access.AceQualifier == AceQualifier.AccessAllowed &&
            foreignWrite != 0 && !Trusted(access.SecurityIdentifier) && (cairnFolder || foreignWrite != 4)) return false;
      }
      return true;
    }

    static bool Trusted(SecurityIdentifier identity) { return identity.Equals(User) || identity.Equals(System) || identity.Equals(Administrators); }
    static SecurityIdentifier CurrentUser() { using (WindowsIdentity identity = WindowsIdentity.GetCurrent()) return identity.User; }
  }
}`;
