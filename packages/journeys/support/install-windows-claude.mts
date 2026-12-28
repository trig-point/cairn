import { spawn } from "node:child_process";
import { appendFile, rename, rm } from "node:fs/promises";
import { join, win32 } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { captureCommandOutput } from "./install-download.mts";
import { safeDiagnosticLine } from "./install-helper-diagnostic.mts";
import { existingPaths } from "./install-inventory.mts";
import { bootstrapEnvironment } from "./install-macos.mts";
import { stopProcessTree } from "./journey-sign-in-status.mts";
import { pointAgentsAtStandIn, type SaveCodexKey } from "./stand-in-model.mts";

const INSTALL_CEILING_MS = 10 * 60_000;
/** The command Claude Code's setup page recommends for Windows. It names no version, so a run meets the one a new person gets that day. */
const CLAUDE_INSTALL = "irm https://claude.ai/install.ps1 | iex";
/** The installer leaves PATH to the person. First place, because a guest's image may hold an older copy in another folder.
 *  The registry keeps entries such as %USERPROFILE% as they are. Clearing an unset variable tells open programs of the change. */
const PATH_FIRST = `$bin=Join-Path $env:USERPROFILE '.local\\bin'; $key=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment'); `
  + `try { $user=$key.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); `
  + `$others=@($user -split ';' | Where-Object { $_ -and [Environment]::ExpandEnvironmentVariables($_) -ne $bin }); `
  + `$key.SetValue('Path',((@($bin)+$others) -join ';'),[Microsoft.Win32.RegistryValueKind]::ExpandString) } finally { $key.Dispose() }; `
  + `[Environment]::SetEnvironmentVariable('CAIRN_PATH_CHANGED',$null,'User')`;
/** Windows builds a new shell's PATH from the machine's entries, then the user's. */
const NEW_SHELL = `$env:Path=[Environment]::GetEnvironmentVariable('Path','Machine')+';'+[Environment]::GetEnvironmentVariable('Path','User'); `
  + `$path=@(Get-Command claude -CommandType Application)[0].Source; $version=(& $path --version | Out-String).Trim(); `
  + `if ($LASTEXITCODE -ne 0) { throw "$path --version exited $LASTEXITCODE" }; @{ path=$path; version=$version } | ConvertTo-Json -Compress`;

export type GuestCommand = (source: string) => Promise<{ code: number | null; stdout: string; output: string; timedOut?: boolean }>;

/** The installer is public code, so it gets none of the run's tokens. At the ceiling everything it started ends too. */
const guestPowerShell: GuestCommand = source => new Promise((settle, reject) => {
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'; ${source}`],
    { env: bootstrapEnvironment(["--downloads"]), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const captured = captureCommandOutput(child.stdout, child.stderr);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stopProcessTree(child);
    child.stdout.destroy();
    child.stderr.destroy();
  }, INSTALL_CEILING_MS);
  child.once("error", error => { clearTimeout(timer); reject(error); });
  child.once("close", code => { clearTimeout(timer); settle({ code: timedOut ? null : code, ...captured(), timedOut }); });
});

/** What is at the path afterwards must come from this run, so the old copy waits beside it and returns when the install fails. */
async function replaceClaude(current: string, install: () => Promise<unknown>): Promise<void> {
  const aside = `${current}.before-install`, there = async (path: string) => (await existingPaths([path])).length > 0;
  const reason = (error: NodeJS.ErrnoException) => error.code ?? error.message;
  const moved = await there(current);
  if (moved) await rename(current, aside).catch((error: Error) => { throw new Error(`The old Claude Code can't be moved aside: ${current}, ${reason(error)}`, { cause: error }); });
  try {
    await install();
    if (!await there(current)) throw new Error(`The installer left no Claude Code at ${current}`);
  } catch (error) {
    if (moved) await rename(aside, current).catch((cause: Error) => { throw new AggregateError([error, cause], `${(error as Error).message}; the old Claude Code is still at ${aside}, ${reason(cause)}`); });
    throw error;
  }
  if (moved) await rm(aside).catch((error: Error) => { console.log(`The old Claude Code is still at ${aside}: ${reason(error)}`); });
}

async function installClaudeCode(home: string, pathFile: string, run: GuestCommand): Promise<void> {
  const step = async (name: string, source: string) => {
    const { code, stdout, output, timedOut } = await run(source).catch((error: Error) => { throw new Error(`${name} failed in the guest: ${error.message}`, { cause: error }); });
    if (code === 0) return stdout.trim();
    // The installer reports progress first and its error last.
    const reason = stripVTControlCharacters(output).split(/\r?\n/u).map(line => safeDiagnosticLine(line, [])).filter(Boolean).join(" ").slice(-600);
    throw new Error(`${name} failed in the guest: ${timedOut ? "timed out" : `exit ${code}`}${reason ? `, ${reason}` : ""}`);
  };
  await replaceClaude(join(home, ".local", "bin", "claude.exe"), () => step("Claude Code install", CLAUDE_INSTALL));
  await step("Claude Code PATH entry", PATH_FIRST);
  const found = JSON.parse(await step("Claude Code in a new shell", NEW_SHELL)) as { path: string; version: string };
  const directory = win32.join(home, ".local", "bin"), installed = win32.join(directory, "claude.exe");
  console.log(`Claude Code in a new shell: ${found.path}, ${found.version}`);
  if (found.path.toLowerCase() !== installed.toLowerCase()) throw new Error(`A new shell finds ${found.path} before the installed ${installed}`);
  // The runner started before the PATH changed, so its later steps need the folder too.
  await appendFile(pathFile, `${directory}\n`);
}

/** Gives a Windows guest the agents it chose. The stand-in comes last, because the installer may write Claude's own settings. */
export async function prepareWindowsGuestAgents(guest: { home: string; agents: readonly string[]; pathFile: string }, saveCodexKey: SaveCodexKey, run = guestPowerShell): Promise<void> {
  if (guest.agents.includes("claude")) await installClaudeCode(guest.home, guest.pathFile, run);
  await pointAgentsAtStandIn(guest.home, saveCodexKey);
}
