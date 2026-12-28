import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { readConsoleMode } from "@cairn/host-service";

import { foregroundShellName } from "./environment-probe.ts";

/** "left" is a PowerShell prompt whose terminal is still set up for an agent that was ended. */
export type PromptState = "prompt" | "left" | "busy" | "unknown" | "unread";
type Run = (file: string, args: readonly string[]) => Promise<string>;

const execute = promisify(execFile);
// Measured on Windows PowerShell 5.1 and pwsh 7.7.1. cmd and Git Bash show one mode in every state, so say nothing.
const POWERSHELL_PROMPT_MODE = 0x1e4;
/** A running command or startup file, Read-Host, Claude, and any prompt without PSReadLine. */
const POWERSHELL_BUSY_MODES: readonly number[] = [0x1f7, 0x1e7, 0x208];
// Measured at the prompt after Claude (0x200, then 0x204 once something ran) and agy (0x280) were ended by process ID.
const POWERSHELL_LEFT_MODES: readonly number[] = [0x200, 0x204, 0x280];
const escapes = ["?1000l", "?1002l", "?1003l", "?1006l", "?1049l", "?2004l", "?2031l", "=0u"].map(mode => `$([char]27)[${mode}`).join("");
export const TERMINAL_NOT_RESET = "Could not reset the pane's terminal.";
// What those agents leave on: PowerShell reads Herdr's paste markers and encoded keys as text until all of it is off.
export const LEFT_TERMINAL_RESET_LINE = "$cairn = Add-Type -PassThru -Namespace Cairn -Name Tty -MemberDefinition "
  + `'[DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int n); [DllImport("kernel32.dll")] public static extern bool SetConsoleMode(IntPtr h, uint m);'; `
  + `$null = $cairn::SetConsoleMode($cairn::GetStdHandle(-10), 0x1f7); [Console]::Write("${escapes}")`;
const run: Run = async (file, args) => (await execute(file, [...args], { timeout: 2_000, windowsHide: true })).stdout;

/** Another shell or a number nobody measured says nothing about the prompt; "unread" is a reading that failed. */
async function windowsPrompt(processInfo: unknown, readMode: typeof readConsoleMode | undefined,
  onDiagnostic?: (message: string, error?: unknown) => void): Promise<PromptState> {
  const shell = foregroundShellName(processInfo)?.toLowerCase().replace(/\.exe$/u, "");
  if (shell !== "powershell" && shell !== "pwsh") return "unknown";
  try {
    const pid = (processInfo as { shell_pid: number }).shell_pid;
    // Called by name, so that the PowerShell choke point sees one use and no value handed on.
    const mode = readMode === undefined ? await readConsoleMode(pid) : await readMode(pid);
    if (mode === POWERSHELL_PROMPT_MODE) return "prompt";
    if (mode !== undefined) {
      if (POWERSHELL_LEFT_MODES.includes(mode)) return "left";
      if (POWERSHELL_BUSY_MODES.includes(mode)) return "busy";
      onDiagnostic?.(`a pane shell stands in a console mode nobody measured: 0x${mode.toString(16)}`);
      return "unknown";
    }
    onDiagnostic?.("a pane shell's console mode could not be read");
  } catch (error) {
    onDiagnostic?.("a pane shell's console mode could not be read", error);
  }
  return "unread";
}

/**
 * Whether the pane's shell stands at its own prompt: zsh or bash itself is in front of its terminal, and its line
 * editor has turned canonical input and echo off. Neither alone says it, and a question a shell asks in its own
 * line editor can pass too. A builtin, a sourced script, a prompt
 * hook and `read` leave canonical on.
 */
export async function shellPrompt(processInfo: unknown, platform: NodeJS.Platform, ask: Run = run,
  onDiagnostic?: (message: string, error?: unknown) => void, readMode?: typeof readConsoleMode): Promise<PromptState> {
  if (platform === "win32") return await windowsPrompt(processInfo, readMode, onDiagnostic);
  if (platform !== "darwin" && platform !== "linux") return "unknown";
  const info = (typeof processInfo === "object" && processInfo !== null ? processInfo : {}) as Record<string, unknown>;
  const pid = info.shell_pid;
  if (typeof pid !== "number" || typeof info.foreground_process_group_id !== "number") return "unknown";
  if (info.foreground_process_group_id !== pid) return "busy";
  // Only these two are known to turn canonical input off at a prompt and nowhere a line could run.
  const shell = foregroundShellName(info)?.replace(/^-/u, "").split("/").pop();
  if (shell !== "zsh" && shell !== "bash") return "unknown";
  try {
    const tty = (await ask("/bin/ps", ["-o", "tty=", "-p", String(pid)])).trim();
    if (!/^(?:ttys?\d+|pts\/\d+)$/u.test(tty)) return "unknown";
    const flags = (await ask("/bin/stty", ["-a", platform === "darwin" ? "-f" : "-F", `/dev/${tty}`])).split(/[\s;]+/u);
    if (!flags.includes("icanon") && !flags.includes("-icanon")) return "unknown";
    return flags.includes("-icanon") && flags.includes("-echo") ? "prompt" : "busy";
  } catch (error) {
    onDiagnostic?.("a pane shell's prompt could not be read", error);
    // A terminal that did not answer may answer the next time.
    return "busy";
  }
}
