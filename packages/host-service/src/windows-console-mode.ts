import { openScriptSession, type ScriptSession, type ScriptSessionDependencies } from "./windows-powershell.ts";

/** The first reading also starts the helper and compiles its type; a later one takes under 2 ms. */
export const CONSOLE_MODE_LIMIT_MS = 5_000;

// Attached only for the reading and never calls SetConsoleMode, so the pane stays as it was. Ctrl+C is ignored,
// so one typed in the pane while attached does not end the helper.
const BODY = `Add-CairnType -TypeDefinition @'
using System;
using System .Runtime .InteropServices;
public static class CairnConsoleMode {
  [DllImport("kernel32.dll")] static extern bool FreeConsole();
  [DllImport("kernel32.dll")] static extern bool AttachConsole(uint processId);
  [DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll")] static extern bool GetConsoleMode(IntPtr handle, out uint mode);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  public static long Read(uint processId) {
    FreeConsole();
    if (!AttachConsole(processId)) return -1;
    try {
      IntPtr input = CreateFileW("CONIN$", 0x80000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
      if (input == new IntPtr(-1)) return -1;
      try { uint mode; return GetConsoleMode(input, out mode) ? (long)mode : -1; }
      finally { CloseHandle(input); }
    } finally { FreeConsole(); }
  }
}
'@
[void][CairnConsoleMode]::SetConsoleCtrlHandler([IntPtr]::Zero, $true)
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $request = ConvertFrom-Json -InputObject $line
  $requestId = [int]$request.id
  Emit @{ mode = [CairnConsoleMode]::Read([uint32]$request.shell) }
}
`;

/**
 * Reads the input mode of another process's console through one long-lived helper; undefined where there is no
 * answer in time. A helper that failed or ran late is ended, which detaches it, and the next reading starts one.
 */
export function consoleModeReader(dependencies: ScriptSessionDependencies = {}) {
  let session: ScriptSession | undefined;
  return async (processId: number, signal = AbortSignal.timeout(CONSOLE_MODE_LIMIT_MS)): Promise<number | undefined> => {
    if (session === undefined || session.fault() !== undefined) {
      session = openScriptSession("console-mode", BODY, { background: (dispose) => { process.once("exit", dispose); }, ...dependencies });
    }
    const outcome = await session.request({ shell: processId }, signal);
    const mode = "failure" in outcome ? undefined : outcome.answer?.mode;
    return typeof mode === "number" && mode >= 0 ? mode : undefined;
  };
}
