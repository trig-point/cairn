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

/**
 * Their command lines, or undefined where they cannot be read. They can hold keys, so only match them.
 * For agy the caller's own children are left out: they are its readers, not agents.
 */
async function readWindowsProcessLines(
  timeoutMs: number, maxBufferBytes: number, signal: AbortSignal, onDiagnostic: (message: string) => void = () => undefined,
  program: "Codex" | "agy" = "Codex",
): Promise<readonly ProcessLine[] | undefined> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const filter = program === "agy" ? `Name='agy.exe' AND ParentProcessId<>${process.pid}`
    : CODEX_PROGRAMS.map((name) => `Name='${name}'`).join(" OR ");
  const outcome = await runScript(undefined, program === "agy" ? "read-agy-command-lines" : "read-codex-command-lines",
    `$rows = @(Get-CimInstance Win32_Process -Filter "${filter}" -ErrorAction Stop | Select-Object @{n='name';e={$_.Name}}, @{n='pid';e={$_.ProcessId}}, @{n='line';e={$_.CommandLine}})
Emit @{ status = 'done'; rows = (ConvertTo-Json -InputObject $rows -Compress) }`,
    undefined, [], AbortSignal.any([signal, timeout]));
  if (timeout.aborted || signal.aborted || "failure" in outcome) return undefined;
  const { rows } = outcome.answer;
  return typeof rows === "string" ? parseWindowsProcessLines(rows, maxBufferBytes, onDiagnostic, program) : undefined;
}

export type ProcessLine = Readonly<{ pid: number; line: string }>;

/** The command lines alone, of every process of the program. */
export async function readWindowsCommandLines(
  ...read: Parameters<typeof readWindowsProcessLines>
): Promise<readonly string[] | undefined> {
  return (await readWindowsProcessLines(...read))?.map(({ line }) => line);
}

/** Every agy but the connector's own, with its process ID. */
export async function readWindowsAgyProcesses(timeoutMs: number, maxBufferBytes: number, signal: AbortSignal,
  onDiagnostic: (message: string) => void): Promise<readonly ProcessLine[] | undefined> {
  return await readWindowsProcessLines(timeoutMs, maxBufferBytes, signal, onDiagnostic, "agy");
}

export function parseWindowsCommandLines(
  text: string, maxBufferBytes: number, onDiagnostic: (message: string) => void, program: "Codex" | "agy" = "Codex",
): readonly string[] | undefined {
  return parseWindowsProcessLines(text, maxBufferBytes, onDiagnostic, program)?.map(({ line }) => line);
}

function parseWindowsProcessLines(
  text: string, maxBufferBytes: number, onDiagnostic: (message: string) => void, program: "Codex" | "agy",
): readonly ProcessLine[] | undefined {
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
  const lines: ProcessLine[] = [];
  for (const row of rows as readonly ({ name?: unknown; pid?: unknown; line?: unknown } | null)[]) {
    if (typeof row?.line === "string" && row.line !== "") lines.push({ pid: Number(row.pid), line: row.line });
    // Another user's or an elevated Codex shows no command line, so whether it runs the session was not read.
    else if (typeof row?.name !== "string" || row.name.toLowerCase() === `${program.toLowerCase()}.exe`) {
      reportUnreadable(program, row?.pid, onDiagnostic);
      return undefined;
    }
  }
  return lines;
}
