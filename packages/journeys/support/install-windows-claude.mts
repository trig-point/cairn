import { appendFile } from "node:fs/promises";
import { win32 } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { safeDiagnosticLine } from "./install-helper-diagnostic.mts";
import { pointAgentsAtStandIn, type SaveCodexKey } from "./stand-in-model.mts";

const INSTALL_CEILING_MS = 10 * 60_000;
/** The command Claude Code's setup page recommends for Windows. It names no version, so a run meets the one a new person gets that day. */
const CLAUDE_INSTALL = "irm https://claude.ai/install.ps1 | iex";
/** The installer leaves PATH to the person. First place, because a guest's image may hold an older copy in another folder. */
const PATH_FIRST = `$bin=Join-Path $env:USERPROFILE '.local\\bin'; $user=[Environment]::GetEnvironmentVariable('Path','User'); `
  + `[Environment]::SetEnvironmentVariable('Path',((@($bin)+@($user -split ';' | Where-Object { $_ -and $_ -ne $bin })) -join ';'),'User')`;
/** Windows builds a new shell's PATH from the machine's entries, then the user's. */
const NEW_SHELL = `$env:Path=[Environment]::GetEnvironmentVariable('Path','Machine')+';'+[Environment]::GetEnvironmentVariable('Path','User'); `
  + `$path=@(Get-Command claude -CommandType Application)[0].Source; $version=(& $path --version | Out-String).Trim(); `
  + `if ($LASTEXITCODE -ne 0) { throw "$path --version exited $LASTEXITCODE" }; @{ path=$path; version=$version } | ConvertTo-Json -Compress`;

export type GuestCommand = (program: string, args: string[], ceiling: number) => Promise<{ code: number | null; output: string }>;

async function installClaudeCode(home: string, pathFile: string, run: GuestCommand): Promise<void> {
  const step = async (name: string, source: string) => {
    const { code, output } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'; ${source}`], INSTALL_CEILING_MS)
      .catch((error: Error) => { throw new Error(`${name} failed in the guest: ${error.name === "AbortError" ? "timed out" : error.message}`, { cause: error }); });
    if (code === 0) return output.trim();
    // The installer reports progress before its error, so one line alone could miss the reason.
    const reason = stripVTControlCharacters(output).split(/\r?\n/u).map(line => safeDiagnosticLine(line, [])).filter(Boolean).join(" ");
    throw new Error(`${name} failed in the guest: exit ${code}${reason ? `, ${reason.slice(0, 600)}` : ""}`);
  };
  await step("Claude Code install", CLAUDE_INSTALL);
  await step("Claude Code PATH entry", PATH_FIRST);
  const found = JSON.parse(await step("Claude Code in a new shell", NEW_SHELL)) as { path: string; version: string };
  const directory = win32.join(home, ".local", "bin"), installed = win32.join(directory, "claude.exe");
  console.log(`Claude Code in a new shell: ${found.path}, ${found.version}`);
  if (found.path.toLowerCase() !== installed.toLowerCase()) throw new Error(`A new shell finds ${found.path} before the installed ${installed}`);
  // The runner started before the PATH changed, so its later steps need the folder too.
  await appendFile(pathFile, `${directory}\n`);
}

/** Gives a Windows guest the agents it chose. The stand-in comes last, because the installer may write Claude's own settings. */
export async function prepareWindowsGuestAgents(guest: { home: string; agents: readonly string[]; pathFile: string }, run: GuestCommand, saveCodexKey: SaveCodexKey): Promise<void> {
  if (guest.agents.includes("claude")) await installClaudeCode(guest.home, guest.pathFile, run);
  await pointAgentsAtStandIn(guest.home, saveCodexKey);
}
