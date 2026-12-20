import { spawn } from "node:child_process";
import { runOutsideCommand } from "./outside-command.ts";
import { uninstallCommandContext } from "./uninstall-command.ts";
import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { pathIdentity } from "./path-identity.ts";

/**
 * The bootstrap folders a Windows uninstall cannot delete while it runs from them: `tools` holds the running Node,
 * `launchers` are the owned files in `bin`, and `bin` and `root` go only once empty.
 */
export type AfterExitRemoval = Readonly<{ tools: string; bin: string; root: string; launchers: readonly string[] }>;
/** A process the script waits for. The uninstall's Node requires a verified exit. */
export type AwaitedProcess = Readonly<{ pid: number; image: string }>;
/** Starts the script after this process; only the CLI entry passes the real one, tests pass a fake. */
export type AfterExitStart = (script: string) => Promise<void>;
/** The image the owned `.cmd` launcher runs under. */
export const LAUNCHER_IMAGE = "cmd.exe";

// Node's poll bound blocks cleanup; an interactive launcher can stay open after its 30-poll wait.
const NODE_POLLS = 600;
const LAUNCHER_POLLS = 30;
const REMOVAL_TRIES = 60;

// Detached cmd can give find a console input buffer instead of its pipe; the Node probe reads no input.
const WAIT_FOR_EXIT = [
  "const pid=Number(process.argv[1]);let polls=Number(process.argv[2]);",
  "if(!Number.isInteger(pid)||pid<=0||pid>2147483647||!Number.isInteger(polls)||polls<1)process.exit(1);",
  "const poll=()=>{try{if(process.kill(pid,0)!==true)process.exit(1);}catch(error){process.exit(error?.code==='ESRCH'?0:1);}",
  "if(--polls===0)process.exit(1);setTimeout(poll,1000);};poll();",
].join("");

function quote(path: string): string {
  if (!win32.isAbsolute(path) || /["\r\n]/u.test(path)) throw new Error(`${path} cannot be quoted in a cmd script`);
  return `"${path.replaceAll("%", "%%")}"`;
}

/** The launcher's cmd.exe ID, when the owned `.cmd` launcher started this uninstall (it names itself in CAIRN_LAUNCHER). */
export function launcherParent(environment: Readonly<{ CAIRN_LAUNCHER?: string }>, launchers: readonly string[], parent: number): number | undefined {
  const named = environment.CAIRN_LAUNCHER;
  if (named === undefined) return undefined;
  const identity = pathIdentity(named, win32);
  return identity.endsWith(".cmd") && launchers.some(launcher => pathIdentity(launcher, win32) === identity) ? parent : undefined;
}

/** A cmd script that waits for `processes` to exit, then removes only the four targets and itself; a still-running Node removes nothing. */
export function afterExitScript(removal: AfterExitRemoval, processes: readonly AwaitedProcess[]): string {
  const [node, ...launcher] = processes;
  if (node === undefined) throw new Error("no process to wait for");
  const tools = quote(removal.tools);
  const toolsFolder = quote(`${removal.tools}\\`);
  const launchers = removal.launchers.map(quote);
  return [
    "@echo off", "setlocal DisableDelayedExpansion",
    `call :wait ${String(node.pid)} ${node.image} ${String(NODE_POLLS)} || goto end`,
    ...launcher.map(({ pid, image }) => `call :wait ${String(pid)} ${image} ${String(LAUNCHER_POLLS)}`),
    "set tries=0",
    ":remove",
    ...launchers.length > 0 ? [`del /f /q ${launchers.join(" ")} 2>nul`] : [],
    `if exist ${toolsFolder} rmdir /s /q ${tools} 2>nul`,
    `if not exist ${toolsFolder} ${launchers.map((path) => `if not exist ${path} `).join("")}goto done`,
    "set /a tries+=1",
    `if %tries% lss ${String(REMOVAL_TRIES)} (start "" /b /wait ping -n 2 127.0.0.1 >nul & goto remove)`,
    ":done",
    `rmdir ${quote(removal.bin)} 2>nul`,
    `rmdir ${quote(removal.root)} 2>nul`,
    ":end",
    '(goto) 2>nul & del "%~f0"',
    ":wait",
    `start "" /b /wait ${quote(process.execPath)} --eval "${WAIT_FOR_EXIT}" %1 %3`,
    "exit /b %errorlevel%",
    "",
  ].join("\r\n");
}

/**
 * A detached script host gives cmd a hidden console that its children inherit. Non-detached children die with Node's
 * libuv job (src/win/process.c, uv__init_global_job_handle: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE).
 */
export function startAfterExit(environment: Readonly<{ SystemRoot?: string }>): AfterExitStart {
  return async (script) => {
    const systemRoot = environment.SystemRoot;
    if (systemRoot === undefined || !win32.isAbsolute(systemRoot)) throw new Error("SystemRoot is not an absolute folder");
    const folder = tmpdir();
    const name = `cairn-uninstall-${randomUUID()}.cmd`;
    const cmd = win32.join(systemRoot, "System32", "cmd.exe");
    const host = win32.join(systemRoot, "System32", "wscript.exe");
    // NoDefaultCurrentDirectoryInExePath hides a bare name from cmd; `.\` avoids the search, and unlike an absolute
    // path it carries no % or non-ASCII characters into cmd or the ANSI-decoded JScript (CAI-4502).
    const command = JSON.stringify(`"${cmd}" /d /c .\\${name}`);
    const hidden = `@if (@CodeSection == @Batch) @then\r\n${script}@end\r\nnew ActiveXObject("WScript.Shell").Run(${command},0,false);\r\nnew ActiveXObject("Scripting.FileSystemObject").GetStandardStream(1).WriteLine("cairn-after-exit-started");\r\n`;
    await writeFile(join(folder, name), hidden, { flag: "wx" });
    try {
      await runOutsideCommand(uninstallCommandContext(), { tool: "wscript.exe", arguments: ["//B", "//E:JScript", name], kind: "local" }, (signal, record) => new Promise<void>((settle, fail) => {
        let output = "";
        let exited = false;
        let finished = false;
        let stderr = "";
        let exitCode: number | null = null;
        let cancelled: Error | undefined;
        const child = spawn(host, ["//B", "//E:JScript", name], { cwd: folder, stdio: ["ignore", "pipe", "pipe"], detached: true, windowsHide: true });
        const complete = (error?: Error) => {
          if (finished || error === undefined && (!exited || output !== "cairn-after-exit-started\r\n")) return;
          finished = true;
          signal.removeEventListener("abort", abort);
          record({ exitCode, stderr });
          child.stdout?.destroy(); child.stderr?.destroy(); child.unref();
          if (error === undefined) settle(); else fail(error);
        };
        const abort = () => {
          cancelled = new Error("Windows cleanup handoff cancelled", { cause: signal.reason });
          if (!child.kill("SIGKILL")) complete(new Error("Cannot stop Windows cleanup handoff", { cause: cancelled }));
        };
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4096); });
        child.stdout?.on("data", (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(0, 1024); complete(); });
        child.once("error", complete);
        child.once("exit", (code, signal) => {
          exitCode = code;
          if (cancelled !== undefined) complete(cancelled);
          else if (code !== 0 || signal !== null) complete(new Error("Windows Script Host could not start cleanup"));
          else { exited = true; complete(); }
        });
        child.once("close", () => complete(new Error("Windows Script Host could not start cleanup")));
      }));
    } catch (error) {
      await rm(join(folder, name), { force: true });
      throw error;
    }
  };
}
