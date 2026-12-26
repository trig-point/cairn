import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { consoleModeReader } from "@cairn/host-service";

import { foregroundShellName } from "./environment-probe.ts";

export type PromptState = "prompt" | "busy" | "unknown";
type Run = (file: string, args: readonly string[]) => Promise<string>;

const execute = promisify(execFile);
const readConsoleMode = consoleModeReader();
/** Measured on Windows PowerShell 5.1 with PSReadLine: only at its prompt. cmd and Git Bash show one mode always. */
const POWERSHELL_PROMPT_MODE = 0x1e4;
const run: Run = async (file, args) => (await execute(file, [...args], { timeout: 2_000, windowsHide: true })).stdout;

/** Every other shell, number or failure says nothing about the prompt. */
async function windowsPrompt(processInfo: unknown, readMode: typeof readConsoleMode,
  onDiagnostic?: (message: string, error?: unknown) => void): Promise<PromptState> {
  const shell = foregroundShellName(processInfo)?.toLowerCase().replace(/\.exe$/u, "");
  if (shell !== "powershell") return "unknown";
  try {
    return await readMode((processInfo as { shell_pid: number }).shell_pid) === POWERSHELL_PROMPT_MODE ? "prompt" : "unknown";
  } catch (error) {
    onDiagnostic?.("a pane shell's console mode could not be read", error);
    return "unknown";
  }
}

/**
 * Whether the pane's shell stands at its own prompt: zsh or bash itself is in front of its terminal, and its line
 * editor has turned canonical input and echo off. Neither alone says it, and a question a shell asks in its own
 * line editor can pass too. A builtin, a sourced script, a prompt
 * hook and `read` leave canonical on.
 */
export async function shellPrompt(processInfo: unknown, platform: NodeJS.Platform, ask: Run = run,
  onDiagnostic?: (message: string, error?: unknown) => void, readMode = readConsoleMode): Promise<PromptState> {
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
