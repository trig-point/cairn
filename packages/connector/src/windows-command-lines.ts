import { runScript } from "@cairn/host-service";

/** Codex, and what runs it through an npm shim: every other command line stays unread. */
const CODEX_PROGRAMS = ["codex.exe", "node.exe", "cmd.exe", "powershell.exe", "pwsh.exe"];

/** Their command lines, or undefined where they cannot be read. They can hold keys, so only match them. */
export async function readWindowsCommandLines(
  timeoutMs: number, maxBufferBytes: number, signal: AbortSignal,
): Promise<readonly string[] | undefined> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const filter = CODEX_PROGRAMS.map((name) => `Name='${name}'`).join(" OR ");
  const outcome = await runScript(undefined, "read-codex-command-lines",
    `$lines = @(Get-CimInstance Win32_Process -Filter "${filter}" -ErrorAction Stop | ForEach-Object { $_.CommandLine } | Where-Object { $_ })
Emit @{ status = 'done'; lines = (ConvertTo-Json -InputObject $lines -Compress) }`,
    undefined, [], AbortSignal.any([signal, timeout]));
  if (timeout.aborted || signal.aborted || "failure" in outcome) return undefined;
  const { lines } = outcome.answer;
  if (typeof lines !== "string" || Buffer.byteLength(lines) > maxBufferBytes) return undefined;
  const parsed: unknown = JSON.parse(lines);
  return Array.isArray(parsed) && parsed.every((line): line is string => typeof line === "string") ? parsed : undefined;
}
