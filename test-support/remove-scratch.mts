import { rm } from "node:fs/promises";
import { quote, runScript } from "@cairn/host-service";

const QUERY = `Add-CairnType -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using FileTime = System.Runtime.InteropServices.ComTypes.FILETIME;
public static class CairnFileHolders {
  public class Holder { public string name; public int pid; public string started; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct Info {
    public int Id; public FileTime Started;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string Name;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string Service;
    public uint Type, Status, Session; public int Restartable;
  }
  [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] static extern int RmStartSession(out uint session, int flags, System.Text.StringBuilder key);
  [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] static extern int RmRegisterResources(uint session, uint files, string[] paths, uint apps, IntPtr identities, uint services, IntPtr names);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint session, out uint needed, ref uint count, [In, Out] Info[] processes, ref uint reasons);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint session);
  static void Check(int result) { if (result != 0) throw new Exception("Restart Manager error " + result); }
  public static Holder[] Find(string path) {
    uint session, needed, count = 64, reasons = 0;
    Check(RmStartSession(out session, 0, new System.Text.StringBuilder(33)));
    try {
      Check(RmRegisterResources(session, 1, new[] { path }, 0, IntPtr.Zero, 0, IntPtr.Zero));
      var processes = new Info[count];
      Check(RmGetList(session, out needed, ref count, processes, ref reasons));
      var found = new List<Holder>();
      for (int index = 0; index < count; index++) {
        long started = ((long)processes[index].Started.dwHighDateTime << 32) | (uint)processes[index].Started.dwLowDateTime;
        found.Add(new Holder { name = processes[index].Name, pid = processes[index].Id, started = DateTime.FromFileTimeUtc(started).ToString("o") });
      }
      return found.ToArray();
    } finally { RmEndSession(session); }
  }
}
'@
`;

type Holder = Readonly<{ name: string; pid: number; started: string }>;

async function holdersOf(path: string): Promise<readonly Holder[]> {
  const outcome = await runScript(undefined, "name file holders", `${QUERY}Emit @{ holders = @([CairnFileHolders]::Find(${quote(path)})) }`);
  if ("failure" in outcome) throw new Error(outcome.failure.message);
  return outcome.answer.holders as Holder[];
}

function describe(holders: readonly Holder[]): string {
  if (holders.length === 0) return "no holder found";
  return `held by ${holders.map(({ name, pid, started }) => `${name} (PID ${pid}, started ${started})`).join(", ")}`;
}

// A program running before this test process cannot be one the test started. Windows dates this process
// before timeOrigin, so by time alone its own PID would count as older: it is left out by name.
function allPredateThisTest(holders: readonly Holder[]): boolean {
  return holders.length > 0 && holders.every(({ pid, started }) => pid !== process.pid && Date.parse(started) < performance.timeOrigin);
}

/** Removes a case's scratch folder. EBUSY names the holders, and fails the case unless all of them predate this test process. */
export async function removeScratch(root: string, remove = rm, ask = holdersOf): Promise<void> {
  try {
    await remove(root, { recursive: true, force: true });
  } catch (error) {
    const { code, path = root } = error as NodeJS.ErrnoException;
    if (code !== "EBUSY") throw error;
    const report = (line: string) => process.stderr.write(`EBUSY on ${path}: ${line.replace(/[\r\n]+/gu, " ")}\n`);
    let holders: readonly Holder[];
    try {
      holders = await ask(path);
    } catch (failure) {
      report(`holder question failed: ${String(failure)}`);
      throw error;
    }
    report(describe(holders));
    if (!allPredateThisTest(holders)) throw error;
    process.stderr.write(`The folder stays: ${root}\n`);
  }
}
