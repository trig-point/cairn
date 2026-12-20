import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { quote, startWindowsScriptProcess, WINDOWS_ADD_TYPE_PRELUDE } from "@cairn/host-service";
import { closeServer, readLocalLine } from "./local-socket.ts";

const pipePrefix = "\\\\.\\pipe\\";
const transportSource = String.raw`
using System;
using System.ComponentModel;
using System.IO;
using System.IO.Pipes;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

public static class CairnPrivatePipe {
  [StructLayout(LayoutKind.Sequential)]
  struct Attributes { public int Length; public IntPtr Descriptor; public int Inherit; }

  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafePipeHandle CreateNamedPipe(string name, uint open, uint mode, uint instances,
      uint output, uint input, uint timeout, ref Attributes attributes);

  static NamedPipeServerStream Create(string name, PipeSecurity security, bool first) {
    var descriptor = security.GetSecurityDescriptorBinaryForm();
    var memory = Marshal.AllocHGlobal(descriptor.Length);
    try {
      Marshal.Copy(descriptor, 0, memory, descriptor.Length);
      var attributes = new Attributes { Length = Marshal.SizeOf(typeof(Attributes)), Descriptor = memory };
      var handle = CreateNamedPipe(@"\\.\pipe\" + name, 0x40000003u | (first ? 0x80000u : 0u),
          8, 255, 65536, 65536, 0, ref attributes);
      if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
      return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle);
    } finally { Marshal.FreeHGlobal(memory); }
  }

  public static void Listen(string name, int port) {
    var proof = Console.ReadLine();
    if (String.IsNullOrEmpty(proof)) throw new IOException();
    Task.Run(() => { Console.ReadLine(); Environment.Exit(0); });
    var user = WindowsIdentity.GetCurrent().User;
    var security = new PipeSecurity();
    security.SetAccessRuleProtection(true, false);
    security.AddAccessRule(new PipeAccessRule(user, PipeAccessRights.FullControl, AccessControlType.Allow));
    var waiting = Create(name, security, true);
    var actual = waiting.GetAccessControl();
    var rules = actual.GetAccessRules(true, true, typeof(SecurityIdentifier));
    if (!actual.AreAccessRulesProtected || rules.Count != 1 || !rules[0].IdentityReference.Equals(user) ||
        ((PipeAccessRule)rules[0]).AccessControlType != AccessControlType.Allow ||
        (((PipeAccessRule)rules[0]).PipeAccessRights & PipeAccessRights.ReadWrite) != PipeAccessRights.ReadWrite) {
      Console.WriteLine("pipe-acl-refused");
      waiting.Dispose();
      return;
    }
    Console.WriteLine("current-user-only");
    while (true) {
      var client = waiting;
      try { client.WaitForConnection(); }
      catch (IOException error) {
        int code = error.HResult & 65535;
        if (code != 232 && code != 109) throw;
        waiting = Create(name, security, false);
        client.Dispose();
        continue;
      }
      waiting = Create(name, security, false);
      Task.Run(() => CopyConnection(client, port, proof));
    }
  }

  static async Task CopyConnection(NamedPipeServerStream pipe, int port, string proof) {
    using (pipe) try {
      using (var backend = new TcpClient()) {
        await backend.ConnectAsync("127.0.0.1", port);
        var stream = backend.GetStream();
        var greeting = System.Text.Encoding.ASCII.GetBytes(proof + "\n");
        await stream.WriteAsync(greeting, 0, greeting.Length);
        var ack = new byte[1];
        if (await stream.ReadAsync(ack, 0, 1) != 1 || ack[0] != 10) return;
        await await Task.WhenAny(pipe.CopyToAsync(stream), stream.CopyToAsync(pipe));
      }
    } catch (IOException) { } catch (SocketException) { }
  }
}
`;

export async function startWindowsPrivatePipe(socketPath: string, accept: (socket: Socket) => void, onFailure?: () => void) {
  const localPath = socketPath.replaceAll("/", "\\");
  const name = localPath.slice(pipePrefix.length);
  if (!localPath.startsWith(pipePrefix) || !/^[a-z0-9._-]+$/iu.test(name)) throw new Error("Invalid local pipe name");
  // Only the private pipe worker receives the loopback proof.
  const proof = randomBytes(32).toString("hex");
  const sockets = new Set<Socket>();
  const backend = createServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
    void (async () => {
      const received = Buffer.from(await readLocalLine(socket, proof.length + 1, AbortSignal.timeout(2_000)));
      const expected = Buffer.from(proof);
      if (received.length !== expected.length || !timingSafeEqual(received, expected)) { socket.destroy(); return; }
      socket.write("\n");
      accept(socket);
    })().catch(() => socket.destroy());
  });
  await once(backend.listen(0, "127.0.0.1"), "listening");
  const address = backend.address();
  if (address === null || typeof address === "string") throw new Error("Private pipe backend unavailable");
  let stopWorker: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    const closed = closeServer(backend);
    for (const socket of sockets) socket.destroy();
    await Promise.all([closed, stopWorker?.()]);
  })();
  try {
    const worker = startWindowsScriptProcess(`$ErrorActionPreference = 'Stop'
${WINDOWS_ADD_TYPE_PRELUDE}
Add-CairnType -TypeDefinition @'
${transportSource}
'@
[CairnPrivatePipe]::Listen(${quote(name)}, ${address.port})
`);
    const exited = new Promise<void>(resolve => {
      worker.once("close", () => resolve());
      worker.once("error", () => resolve());
    });
    worker.stdin.on("error", () => undefined);
    worker.stderr.resume();
    stopWorker = async () => { worker.stdin.end(); worker.kill(); await exited; };
    const lines = createInterface({ input: worker.stdout });
    try {
      const ready = once(lines, "line", { signal: AbortSignal.timeout(15_000) });
      worker.stdin.write(proof + "\n");
      const [reading] = await Promise.race([ready, exited.then(() => { throw new Error("Private pipe worker exited"); })]) as [unknown];
      if (reading !== "current-user-only") throw new Error("Private pipe ACL unavailable");
    } finally { lines.close(); }
    void exited.then(() => {
      if (closing !== undefined) return;
      void close().catch(() => undefined);
      onFailure?.();
    });
    return { close };
  } catch (error) {
    await close();
    throw error;
  }
}
