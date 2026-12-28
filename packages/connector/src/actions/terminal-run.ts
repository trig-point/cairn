import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";
import { TERMINAL_RUN_OUTPUT_BYTES, type TerminalRunReadActionResult } from "@cairn/contract/fleet";
import { quote, systemPowerShell } from "@cairn/host-service";
import { quoteForPosixShell } from "../environment-probe.ts";

/** The shells that have a measured line; any other is refused by name. */
export type TerminalRunShell = "powershell" | "zsh";

/** The foreground process's name as a shell name: no folder, no `.exe`, no login dash. */
export function shellNameOf(platform: NodeJS.Platform, processName: string): string {
  const base = platform === "win32" ? win32.basename(processName).replace(/\.exe$/iu, "") : posix.basename(processName).replace(/^-/u, "");
  return base.toLowerCase().replace(/[^a-z0-9._-]/gu, "").slice(0, 64) || "unknown";
}

const ZSH = "/bin/zsh";

/** Starts the shell a command is typed into, as Herdr starts it for a person who uses it. Undefined where it is missing. */
export function commandShell(platform: NodeJS.Platform, isInstalled: (path: string) => boolean = existsSync): readonly string[] | undefined {
  // The shared helper throws without SystemRoot, and that must not stop the connector.
  if (platform === "win32") return process.platform === "win32" && !process.env.SystemRoot ? undefined : [systemPowerShell()];
  if (!isInstalled(ZSH)) return undefined;
  return platform === "darwin" ? [ZSH, "-l"] : [ZSH];
}

export function terminalRunShellOf(platform: NodeJS.Platform, name: string): TerminalRunShell | undefined {
  if (platform === "win32") return name === "powershell" ? name : undefined;
  return name === "zsh" ? name : undefined;
}

// Each marker is built from two parts, so the echoed line never holds it, and the start marker comes
// before the folder step, so a folder that cannot be entered is the output.
export function terminalRunLine(shell: TerminalRunShell, folder: string, command: string, nonce: string): string {
  if (shell === "zsh") {
    // The outer subshell keeps errexit from ending the operator's shell, and the inner one lets the command's own apply.
    return `builtin printf '\\n%s:start:\\n' '${nonce}'; ( builtin setopt noerrexit noerrreturn; `
      + `( builtin cd -- ${quoteForPosixShell(folder)} || builtin exit 1; eval -- ${quoteForPosixShell(command)} ); `
      + `builtin printf '\\n%s:done:%s:\\n' '${nonce}' "$?" )`;
  }
  // $cairnOk is reset so that a command that leaves by `return` never takes over an earlier run's value.
  return `$global:LASTEXITCODE=0; $cairnOk=$null; "\`n${nonce}"+":start:"; try { Microsoft.PowerShell.Management\\Set-Location -LiteralPath ${quote(folder)} -ErrorAction Stop; `
    + `. ([scriptblock]::Create(${quote(command)} + "\`n\`n" + '$cairnOk=$?')); $cairnCode=if($LASTEXITCODE){$LASTEXITCODE}elseif($cairnOk){0}else{1} } `
    + `catch { "$_"; $cairnCode=1 }; "\`n${nonce}"+":done:"+$cairnCode+":"`;
}

function lastBytes(text: string, limit: number): string {
  const bytes = Buffer.from(text, "utf8");
  let from = Math.max(0, bytes.length - limit);
  // A continuation byte means the cut fell inside a character.
  while (from < bytes.length && (bytes.readUInt8(from) & 0xc0) === 0x80) from += 1;
  return bytes.subarray(from).toString("utf8");
}

export function readTerminalRun(text: string, nonce: string): TerminalRunReadActionResult {
  const rows = text.split(/\r?\n/u).map((row) => row.trimEnd());
  const marker = new RegExp(`^${nonce}:done:(-?\\d{1,10}):$`, "u");
  for (const [index, row] of rows.entries()) {
    const code = marker.exec(row)?.[1];
    if (code === undefined) continue;
    const exitCode = Number(code);
    if (exitCode !== (exitCode | 0)) continue;
    // Without a start marker it scrolled out of the read, so every row above is output.
    const output = rows.slice(rows.lastIndexOf(`${nonce}:start:`, index) + 1, index);
    // The done marker's own leading newline.
    if (output.at(-1) === "") output.pop();
    return { ended: true, exitCode, output: lastBytes(output.join("\n"), TERMINAL_RUN_OUTPUT_BYTES) };
  }
  return rows.includes(`${nonce}:start:`) ? { ended: false, startSeen: true } : { ended: false };
}
