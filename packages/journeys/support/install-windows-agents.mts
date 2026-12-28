import { spawn } from "node:child_process";
import { appendFile, rename, rm } from "node:fs/promises";
import { join, win32 } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { MANAGED_CODEX_VERSION } from "@cairn/contract/fleet";
import { captureCommandOutput } from "./install-download.mts";
import { safeDiagnosticLine } from "./install-helper-diagnostic.mts";
import { existingPaths } from "./install-inventory.mts";
import { managedCodexWindowsInstall } from "./managed-codex.mts";
import { stopProcessTree } from "./journey-sign-in-status.mts";
import { pointAgentsAtStandIn } from "./stand-in-model.mts";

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
const newShell = (command: string) => `$env:Path=[Environment]::GetEnvironmentVariable('Path','Machine')+';'+[Environment]::GetEnvironmentVariable('Path','User'); `
  + `$path=@(Get-Command ${command} -CommandType Application)[0].Source; $version=(& $path --version | Out-String).Trim(); `
  + `if ($LASTEXITCODE -ne 0) { throw "$path --version exited $LASTEXITCODE" }; @{ path=$path; version=$version } | ConvertTo-Json -Compress`;

export type GuestCommand = (source: string) => Promise<{ code: number | null; stdout: string; output: string; timedOut?: boolean }>;

/** What Windows itself and the two installers read. */
const INSTALLER_NAMES = new Set([
  "SystemRoot", "windir", "SystemDrive", "ComSpec", "PATH", "PATHEXT", "PSModulePath", "OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_ARCHITEW6432", "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "USERNAME", "USERDOMAIN", "COMPUTERNAME", "LOGONSERVER", "APPDATA",
  "LOCALAPPDATA", "ALLUSERSPROFILE", "PUBLIC", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles",
  "CommonProgramFiles(x86)", "CommonProgramW6432",
].map(name => name.toLowerCase()));
const installerEnvironment = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => INSTALLER_NAMES.has(name.toLowerCase())));

/** The installers are public code, so they get only the names above and none of the run's own. At the ceiling everything they started ends too. */
const guestPowerShell: GuestCommand = source => new Promise((settle, reject) => {
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'; ${source}`],
    { env: installerEnvironment(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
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

/** What is at the path afterwards must come from this run, so the old copy waits beside it and returns when the install fails.
 *  `old` is a file, a folder or a link; rename and rm act on a link itself, never on the folder behind it. */
async function replaceCopy(name: string, old: string, program: string, install: () => Promise<unknown>): Promise<void> {
  const aside = `${old}.before-install`, there = async (path: string) => (await existingPaths([path])).length > 0;
  const reason = (error: NodeJS.ErrnoException) => error.code ?? error.message;
  if (await there(aside)) throw new Error(`An earlier old ${name} is still at ${aside}`);
  const moved = await there(old);
  if (moved) await rename(old, aside).catch((error: Error) => { throw new Error(`The old ${name} can't be moved aside: ${old}, ${reason(error)}`, { cause: error }); });
  try {
    await install();
    if (!await there(program)) throw new Error(`The installer left no ${name} at ${program}`);
  } catch (error) {
    // The installer may have left a new folder or link there, and Windows moves nothing onto either.
    if (moved) await rm(old, { recursive: true, force: true }).then(() => rename(aside, old))
      .catch((cause: Error) => { throw new AggregateError([error, cause], `${(error as Error).message}; the old ${name} is still at ${aside}, ${reason(cause)}`); });
    throw error;
  }
  if (moved) await rm(aside, { recursive: true }).catch((error: Error) => { console.log(`The old ${name} is still at ${aside}: ${reason(error)}`); });
}

export type WindowsGuest = { home: string; localAppData: string; agents: readonly string[]; pathFile: string };

/** Returns where Codex is, when the guest chose it. */
async function installAgents({ home, localAppData, agents, pathFile }: WindowsGuest, run: GuestCommand): Promise<string | undefined> {
  const step = async (name: string, source: string) => {
    const { code, stdout, output, timedOut } = await run(source).catch((error: Error) => { throw new Error(`${name} failed in the guest: ${error.message}`, { cause: error }); });
    if (code === 0) return stdout.trim();
    // The installer reports progress first and its error last.
    const reason = stripVTControlCharacters(output).split(/\r?\n/u).map(line => safeDiagnosticLine(line, [])).filter(Boolean).join(" ").slice(-600);
    throw new Error(`${name} failed in the guest: ${timedOut ? "timed out" : `exit ${code}`}${reason ? `, ${reason}` : ""}`);
  };
  const versionInNewShell = async (name: string, installed: string) => {
    const answer = await step(`${name} in a new shell`, newShell(win32.basename(installed, ".exe")));
    let found: { path: string; version: string };
    try { found = JSON.parse(answer) as typeof found; } catch (error) { throw new Error(`${name} in a new shell gave no readable answer: ${safeDiagnosticLine(answer, [])?.slice(-200) ?? "nothing"}`, { cause: error }); }
    console.log(`${name} in a new shell: ${found.path}, ${found.version}`);
    if (found.path.toLowerCase() !== installed.toLowerCase()) throw new Error(`A new shell finds ${found.path} before the installed ${installed}`);
    // The runner started before the PATH changed, so its later steps need the folder too.
    await appendFile(pathFile, `${win32.dirname(installed)}\n`);
    return found;
  };
  if (agents.includes("claude")) {
    const program = join(home, ".local", "bin", "claude.exe");
    await replaceCopy("Claude Code", program, program, () => step("Claude Code install", CLAUDE_INSTALL));
    await step("Claude Code PATH entry", PATH_FIRST);
    await versionInNewShell("Claude Code", win32.join(home, ".local", "bin", "claude.exe"));
  }
  if (agents.includes("codex")) {
    // Without a person to ask, OpenAI's installer refuses to replace the folder that its older versions made.
    const folder = join(localAppData, "Programs", "OpenAI", "Codex", "bin");
    await replaceCopy("Codex", folder, join(folder, "codex.exe"), () => step(`Codex ${MANAGED_CODEX_VERSION} install`, managedCodexWindowsInstall()));
    const { path, version } = await versionInNewShell("Codex", win32.join(localAppData, "Programs", "OpenAI", "Codex", "bin", "codex.exe"));
    if (version !== `codex-cli ${MANAGED_CODEX_VERSION}`) throw new Error(`A new shell finds ${version}, not Codex ${MANAGED_CODEX_VERSION}`);
    return path;
  }
  return undefined;
}

/** Gives a Windows guest the agents it chose. The stand-in comes last, because an installer may write its agent's own settings. */
export async function prepareWindowsGuestAgents(guest: WindowsGuest, saveCodexKey: (codex: string) => Promise<boolean>, run = guestPowerShell): Promise<void> {
  const codex = await installAgents(guest, run);
  // By its path: this process still has the PATH from before the installs.
  await pointAgentsAtStandIn(guest.home, codex === undefined ? "no-codex" : () => saveCodexKey(codex));
}
