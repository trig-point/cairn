import { rm } from "node:fs/promises";
import { quote, runScript } from "@cairn/host-service";

const QUERY = `Add-CairnType -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using FileTime = System.Runtime.InteropServices.ComTypes.FILETIME;
public static class CairnFileHolders {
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
  public static string[] Find(string path) {
    uint session, needed, count = 64, reasons = 0;
    Check(RmStartSession(out session, 0, new System.Text.StringBuilder(33)));
    try {
      Check(RmRegisterResources(session, 1, new[] { path }, 0, IntPtr.Zero, 0, IntPtr.Zero));
      var processes = new Info[count];
      Check(RmGetList(session, out needed, ref count, processes, ref reasons));
      var found = new List<string>();
      for (int index = 0; index < count; index++) {
        long started = ((long)processes[index].Started.dwHighDateTime << 32) | (uint)processes[index].Started.dwLowDateTime;
        found.Add(processes[index].Name + " (PID " + processes[index].Id + ", started " + DateTime.FromFileTimeUtc(started).ToString("o") + ")");
      }
      return found.ToArray();
    } finally { RmEndSession(session); }
  }
}
'@
`;

async function holdersOf(path: string): Promise<string> {
  const outcome = await runScript(undefined, "name file holders", `${QUERY}Emit @{ holders = @([CairnFileHolders]::Find(${quote(path)})) }`);
  if ("failure" in outcome) return `holder question failed: ${outcome.failure.message}`;
  const holders = outcome.answer.holders as string[];
  return holders.length === 0 ? "no holder found" : `held by ${holders.join(", ")}`;
}

/** Removes a case's scratch folder. EBUSY names the program that holds the file, then fails the case as before. */
export async function removeScratch(root: string, remove = rm, ask = holdersOf): Promise<void> {
  try {
    await remove(root, { recursive: true, force: true });
  } catch (error) {
    const { code, path = root } = error as NodeJS.ErrnoException;
    if (code !== "EBUSY") throw error;
    const answer = await ask(path).catch((failure: unknown) => `holder question failed: ${String(failure)}`);
    process.stderr.write(`EBUSY on ${path}: ${answer.replace(/[\r\n]+/gu, " ")}\n`);
    throw error;
  }
}
