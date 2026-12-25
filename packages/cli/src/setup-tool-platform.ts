import { withPowerShellScript } from "@cairn/host-service";
import { constants } from "node:fs";
import { access, lstat, open, readFile, realpath, rm, truncate } from "node:fs/promises";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { forgetReceiptEntries } from "@cairn/contract/install-receipt";
import { posix, win32 } from "node:path";
import { checkInstallReceipt, receiptSite, recordInstallWrite, type ReceiptSite } from "./install-receipt-writes.ts";
import { TOOL_ENVIRONMENT_BROADCAST_SOURCE } from "./setup-tool-registry.ts";
import { runToolProcess } from "./setup-tool-process.ts";
import { bindInstallProgress } from "./install-progress.ts";
import { SetupToolAnnouncementFailure, SetupToolConflict, SetupToolUnrecorded, type SetupToolContext, type TakeBack } from "./setup-tool-spec.ts";
import { quotePowerShell } from "@cairn/host-service";

export { quotePowerShell, shellCommandLine } from "@cairn/host-service";

/** Setup's receipt; it is named by the environment and platform alone. */
export const setupSite = (context: SetupToolContext): ReceiptSite => receiptSite(context.environment, context.platform, "setup");

export function toolPaths(context: Pick<SetupToolContext, "platform" | "environment">): Readonly<{ home: string; tools: string; bin: string; join: typeof posix.join }> {
  const paths = context.platform === "win32" ? win32 : posix;
  const home = context.environment[context.platform === "win32" ? "USERPROFILE" : "HOME"];
  const local = context.environment.LOCALAPPDATA;
  if (home === undefined || !paths.isAbsolute(home)) throw new Error("Home directory missing");
  if (context.platform === "win32" && (local === undefined || !win32.isAbsolute(local))) throw new Error("LOCALAPPDATA missing");
  const root = context.platform === "win32" ? win32.join(local!, "Cairn") : posix.join(home, ".local", "share", "cairn");
  return { home, tools: paths.join(root, "tools"), bin: context.platform === "win32" ? paths.join(root, "bin") : paths.join(home, ".local", "bin"), join: (...segments) => paths.join(...segments) };
}

export async function runToolProgram(context: SetupToolContext, program: string, argumentsList: readonly string[], environment = context.environment, options: Parameters<typeof runToolProcess>[4] = {}): Promise<string> {
  return runToolProcess(context, program, argumentsList, environment, options);
}

export function runToolPowerShell(context: SetupToolContext, source: string, options: Parameters<typeof runToolProcess>[4] = {}): Promise<string> {
  const root = context.environment.SystemRoot ?? context.environment.SYSTEMROOT;
  if (root === undefined || !win32.isAbsolute(root)) throw new Error("SystemRoot missing");
  return withPowerShellScript(`$ErrorActionPreference='Stop'; $global:ProgressPreference='SilentlyContinue'; ${source}`, (argumentList) => runToolProgram(context, win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), argumentList, context.environment, options));
}

async function writableProfileTarget(profile: string): Promise<string> {
  let target = profile;
  if ((await lstat(profile)).isSymbolicLink()) {
    try { target = await realpath(profile); }
    catch { throw new SetupToolConflict("Repair the profile symlink before setup"); }
  }
  const metadata = await lstat(target);
  if (!metadata.isFile() || metadata.uid !== process.getuid?.()) throw new SetupToolConflict("Use a profile file owned by this user");
  await access(target, constants.R_OK | constants.W_OK);
  return target;
}

export function toolShell(context: SetupToolContext): string {
  const shell = context.environment.SHELL ?? "/bin/zsh";
  if (!posix.isAbsolute(shell) || !["zsh", "bash"].includes(posix.basename(shell))) throw new SetupToolConflict("Use zsh or bash for setup");
  return shell;
}

export async function toolShellProfile(context: SetupToolContext): Promise<string> {
  const { home } = toolPaths(context);
  const shell = toolShell(context);
  const directory = posix.basename(shell) === "zsh" ? context.environment.ZDOTDIR || home : home;
  if (!posix.isAbsolute(directory)) throw new SetupToolConflict("ZDOTDIR must be absolute");
  const names = posix.basename(shell) === "bash" ? [".bash_profile", ".bash_login", ".profile"] : [".zprofile"];
  for (const name of names) {
    const profile = posix.join(directory, name);
    try {
      return await writableProfileTarget(profile);
    } catch (error) {
      if (hasCode(error, "EACCES")) throw new SetupToolConflict("Profile is not writable");
      if (!hasCode(error, "ENOENT")) throw error;
    }
  }
  try { await access(directory, constants.W_OK | constants.X_OK); }
  catch (error) {
    if (hasCode(error, "ENOENT") || hasCode(error, "EACCES")) throw new SetupToolConflict("Profile folder is not writable");
    throw error;
  }
  return posix.join(directory, names[0]!);
}

function toolPathLine(directory: string): string {
  return `export PATH='${directory.replaceAll("'", "'\\''")}':"$PATH"`;
}

export async function toolDirectoryExposed(context: SetupToolContext, directory: string): Promise<boolean> {
  const profile = await toolShellProfile(context);
  try { return (await readFile(profile, "utf8")).split("\n").includes(toolPathLine(directory)); }
  catch (error) { if (hasCode(error, "ENOENT")) return false; throw error; }
}

export async function exposeToolDirectory(context: SetupToolContext, directory: string): Promise<TakeBack | undefined> {
  if (context.platform === "win32") {
    // The segment is recorded only when this run added it, so one the person already had stays at uninstall. The record
    // follows the change, so the receipt is checked before it, and an answer that is neither added nor present fails.
    await checkInstallReceipt(setupSite(context));
    switch ((await runToolPowerShell(context, `$directory=${quotePowerShell(directory)}; $key=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment'); try { $value=$key.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $entries=@($value -split ';' | Where-Object { $_ }); if ($entries -notcontains $directory) { $updated=if ([string]::IsNullOrEmpty($value)) { $directory } else { $directory+';'+$value }; $key.SetValue('Path',$updated,[Microsoft.Win32.RegistryValueKind]::ExpandString); 'added' } else { 'present' } } finally { $key.Dispose() }`)).trim()) {
      case "added":
        await recordInstallWrite(setupSite(context), { kind: "path-segment", segment: directory }, "shared")
          .catch((error: unknown) => { throw new SetupToolUnrecorded(`Added ${directory} to the user Path but could not record it; remove it from Path by hand`, { cause: error }); });
        break;
      case "present": break;
      default: throw new Error(`Could not tell whether ${directory} was added to the user Path; check Path in Environment Variables.`);
    }
    try { await runToolPowerShell(context, TOOL_ENVIRONMENT_BROADCAST_SOURCE); }
    catch (error) { throw new SetupToolAnnouncementFailure(error); }
    // Nothing to take back for Herdr: once the entry is there, Herdr's lookup puts this folder first.
    return undefined;
  }
  if (/[\r\n]/u.test(directory)) throw new Error("Tool path contains a newline");
  const profile = await toolShellProfile(context);
  // Opening may create the profile, so the receipt is checked before anything is written.
  await checkInstallReceipt(setupSite(context));
  const created = await lstat(profile).then(() => false, (error: unknown) => { if (hasCode(error, "ENOENT")) return true; throw error; });
  const handle = await open(profile, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.uid !== process.getuid?.()) throw new SetupToolConflict("Use a profile file owned by this user");
    const text = await handle.readFile("utf8");
    const line = toolPathLine(directory);
    if (!text.split("\n").includes(line)) {
      await recordInstallWrite(setupSite(context), { kind: "line", path: profile, text: line }, "shared");
      // Only the line is recorded, so a separator is added only where the file lacks a final newline; the line
      // still ends in one so a later `echo >>` cannot join onto it. CAI-3853.
      const added = text.length === 0 || text.endsWith("\n") ? `${line}\n` : `\n${line}\n`;
      await handle.writeFile(added);
      return () => takeBackProfileLine(context, profile, line, added, created);
    }
    return undefined;
  } finally { await handle.close(); }
}

async function takeBackProfileLine(context: SetupToolContext, profile: string, line: string, added: string, created: boolean): Promise<void> {
  try {
    // Bytes, not text: the rest of the profile need not be UTF-8.
    const current = await readFile(profile);
    const at = current.length - Buffer.byteLength(added);
    // Only the end is cut, so the profile is never rewritten; anything written after the line leaves it to the person.
    if (at < 0 || !current.subarray(at).equals(Buffer.from(added))) throw new Error(`${profile} changed after the line was added`);
    if (created && at === 0) await rm(profile);
    else await truncate(profile, at);
  } catch (cause) { throw new SetupToolConflict(`Setup could not take its PATH line back from ${profile}; remove it by hand`, { cause }); }
  const site = setupSite(context);
  // The line is gone by now, and uninstall skips an entry whose line is missing, so this failure does not stop setup.
  const failure = await forgetReceiptEntries(site.environment, site.platform, (entry) => entry.kind === "line" && entry.path === profile && entry.text === line,
    (path, text) => writeConfigFileAtomically(path, text, { replaceExisting: true })).then(() => undefined, (error: unknown) => error);
  if (failure !== undefined) (context.progress ?? bindInstallProgress()).write(`cairn: the install receipt could not be updated: ${failure instanceof Error ? failure.message : "unknown error"}\n`);
}

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && (("code" in error && error.code === code) || (error.cause !== error && hasCode(error.cause, code)));
}
