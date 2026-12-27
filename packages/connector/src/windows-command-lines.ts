import { runScript } from "@cairn/host-service";

/** Codex, and what runs it through an npm shim: every other command line stays unread. */
const CODEX_PROGRAMS = ["codex.exe", "node.exe", "cmd.exe", "powershell.exe", "pwsh.exe"];

const reportedUnreadable = new Set<number>();

/** Once per process: the sweep asks again after every pause. */
function reportUnreadable(program: string, pid: unknown, onDiagnostic: (message: string) => void): void {
  if (typeof pid !== "number" || reportedUnreadable.has(pid)) return;
  reportedUnreadable.add(pid);
  onDiagnostic(`${program} process ${pid}: command line not readable (elevated or another user)`);
}

/** Their command lines, or undefined where they cannot be read. They can hold keys, so only match them. */
export async function readWindowsCommandLines(
  timeoutMs: number, maxBufferBytes: number, signal: AbortSignal, onDiagnostic: (message: string) => void = () => undefined,
): Promise<readonly string[] | undefined> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const filter = CODEX_PROGRAMS.map((name) => `Name='${name}'`).join(" OR ");
  const outcome = await runScript(undefined, "read-codex-command-lines",
    `$rows = @(Get-CimInstance Win32_Process -Filter "${filter}" -ErrorAction Stop | Select-Object @{n='name';e={$_.Name}}, @{n='pid';e={$_.ProcessId}}, @{n='line';e={$_.CommandLine}})
Emit @{ status = 'done'; rows = (ConvertTo-Json -InputObject $rows -Compress) }`,
    undefined, [], AbortSignal.any([signal, timeout]));
  if (timeout.aborted || signal.aborted || "failure" in outcome) return undefined;
  const { rows } = outcome.answer;
  return typeof rows === "string" ? parseWindowsCommandLines(rows, maxBufferBytes, onDiagnostic) : undefined;
}

/** Every agy but the caller's own children, which are its readers and not agents. */
export async function readWindowsAgyCommandLines(
  timeoutMs: number, maxBufferBytes: number, signal: AbortSignal, onDiagnostic: (message: string) => void = () => undefined,
): Promise<readonly string[] | undefined> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const outcome = await runScript(undefined, "read-agy-command-lines",
    `$rows = @(Get-CimInstance Win32_Process -Filter "Name='agy.exe' AND ParentProcessId<>${process.pid}" -ErrorAction Stop | Select-Object @{n='name';e={$_.Name}}, @{n='pid';e={$_.ProcessId}}, @{n='line';e={$_.CommandLine}})
Emit @{ status = 'done'; rows = (ConvertTo-Json -InputObject $rows -Compress) }`,
    undefined, [], AbortSignal.any([signal, timeout]));
  if (timeout.aborted || signal.aborted || "failure" in outcome) return undefined;
  const { rows } = outcome.answer;
  return typeof rows === "string" ? parseWindowsCommandLines(rows, maxBufferBytes, onDiagnostic, "agy") : undefined;
}

export function parseWindowsCommandLines(
  text: string, maxBufferBytes: number, onDiagnostic: (message: string) => void, program: "Codex" | "agy" = "Codex",
): readonly string[] | undefined {
  if (Buffer.byteLength(text) > maxBufferBytes) return undefined;
  let rows: unknown;
  try {
    rows = JSON.parse(text);
  } catch (error) {
    // The parser's message quotes the text, so only its name is kept.
    onDiagnostic(`Windows command lines were not JSON: ${(error as Error).name}`);
    return undefined;
  }
  if (!Array.isArray(rows)) return undefined;
  const lines: string[] = [];
  for (const row of rows as readonly ({ name?: unknown; pid?: unknown; line?: unknown } | null)[]) {
    if (typeof row?.line === "string" && row.line !== "") lines.push(row.line);
    // Another user's or an elevated Codex shows no command line, so whether it runs the session was not read.
    else if (typeof row?.name !== "string" || row.name.toLowerCase() === `${program.toLowerCase()}.exe`) {
      reportUnreadable(program, row?.pid, onDiagnostic);
      return undefined;
    }
  }
  return lines;
}
