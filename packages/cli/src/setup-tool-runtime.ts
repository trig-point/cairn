import { randomUUID } from "node:crypto";
import { windowsPathRefreshSource } from "@cairn/host-service";
import { posix, win32 } from "node:path";
import { lstat } from "node:fs/promises";
import { installToolFiles, preflightToolInstall } from "./setup-tool-install.ts";
import { quotePowerShell, runToolPowerShell, runToolProgram, toolDirectoryExposed, toolPaths, toolShell } from "./setup-tool-platform.ts";
import { HERDR_DIRECTORY, SetupToolConflict, type SetupTool, type SetupToolContext, type SetupToolRuntime } from "./setup-tool-spec.ts";
import type { OutsideCommandSink } from "./outside-command.ts";

function readHerdrExposure(lines: readonly string[], prefix: string): boolean {
  const matches = lines.filter((line) => line.startsWith(prefix));
  const value = matches[0]?.slice(prefix.length);
  if (matches.length !== 1 || (value !== "0" && value !== "1")) throw new Error("Herdr Path exposure unconfirmed");
  return value === "1";
}

async function resolveTool(context: SetupToolContext, tool: SetupTool, onHerdrExposure?: (exposed: boolean) => void): Promise<string | undefined> {
  const nonce = randomUUID();
  const reportExposure = context.platform === "win32" && tool === "herdr" ? onHerdrExposure : undefined;
  const exposurePrefix = `${nonce}-exposed:`;
  const exposureOutput = reportExposure === undefined ? "" : `Write-Output ('${exposurePrefix}' + [int][bool]$cairnExposedHerdr); `;
  const output = context.platform === "win32"
    ? await runToolPowerShell(context, `${windowsPathRefreshSource(tool === "herdr")} ${exposureOutput}$env:PATHEXT='.COM;.EXE;.BAT;.CMD'; try { $command=Get-Command ${tool} -CommandType Application -ErrorAction Stop; Write-Output ('${nonce}:'+$command[0].Source) } catch [System.Management.Automation.CommandNotFoundException] { Write-Output '${nonce}:absent' }`)
    : await runToolProgram(context, toolShell(context), ["-l", "-i", "-c", `resolved=$(command -v "$1"); printf '\\n${nonce}:%s\\n' "\${resolved:-absent}"`, "cairn-setup", tool], { ...context.environment, ZDOTDIR: context.environment.ZDOTDIR || undefined, PROCESS_LAUNCHED_BY_Q: "1" }, { stderr: "bytes" });
  const lines = output.split(/\r?\n/u);
  const matches = lines.filter((line) => line.startsWith(`${nonce}:`));
  if (matches.length !== 1) throw new Error("Tool lookup unconfirmed");
  if (reportExposure !== undefined) reportExposure(readHerdrExposure(lines, exposurePrefix));
  const path = matches[0]!.slice(nonce.length + 1);
  if (path === "absent") return undefined;
  const paths = context.platform === "win32" ? win32 : posix;
  if (!paths.isAbsolute(path)) throw new Error("Tool path is not absolute");
  if (context.platform === "win32" && tool === "herdr") {
    try { if (!(await lstat(win32.join(win32.dirname(path), "conpty"))).isDirectory()) throw new SetupToolConflict("herdr conpty files are missing"); }
    catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") throw new SetupToolConflict("herdr conpty files are missing"); throw error; }
  }
  return path;
}

/** Locate the managed file without running it during a PATH conflict check. */
async function installedHerdr(context: SetupToolContext): Promise<string | undefined> {
  const { tools, join } = toolPaths(context);
  const program = join(tools, HERDR_DIRECTORY, context.platform === "win32" ? "herdr.exe" : "herdr");
  try { return (await lstat(program)).isFile() ? program : undefined; }
  catch (error) { if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return undefined; throw error; }
}

export function createSetupToolRuntime(context: SetupToolContext, commandLog?: OutsideCommandSink): SetupToolRuntime {
  context = { ...context, commandLog };
  return {
    resolve: (tool, onHerdrExposure) => resolveTool(context, tool, onHerdrExposure),
    version: (path) => context.platform === "win32" && /\.(?:cmd|bat)$/iu.test(path)
      ? runToolPowerShell(context, `& ${quotePowerShell(path)} --version; if ($LASTEXITCODE -ne 0) { throw 'Tool version failed' }`, { stderr: "bytes" })
      : runToolProgram(context, path, ["--version"], context.environment, { stderr: "bytes" }),
    install: (tool) => installToolFiles(context, tool),
    installedHerdr: () => installedHerdr(context),
    ...(context.platform === "darwin" ? { herdrDirectoryExposed: (directory: string) => toolDirectoryExposed(context, directory) } : {}),
    preflight: (tool) => preflightToolInstall(context, tool),
  };
}
