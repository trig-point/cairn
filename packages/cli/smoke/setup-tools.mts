#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { installToolFiles } from "../src/setup-tool-install.ts";
import { runToolPowerShell, toolPaths } from "../src/setup-tool-platform.ts";
import { createSetupToolRuntime } from "../src/setup-tool-runtime.ts";
import { checkSetupTool, installSetupTool } from "../src/setup-tools.ts";
import { snapshotUserPath, restoreUserPath } from "./setup-tool-path.ts";
import { HERDR_DIRECTORY, type SetupTool, type SetupToolContext } from "../src/setup-tool-spec.ts";
import { checkWindowsInstallerToken } from "../src/windows-host-principal.ts";
import { windowsChildVariables } from "@cairn/host-service/windows-child-environment";


async function fingerprint(path: string): Promise<string> {
  try { const metadata = await lstat(path); return metadata.isDirectory() ? `directory:${(await readdir(path)).sort().join(",")}` : createHash("sha256").update(await readFile(path)).digest("hex"); }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return "absent"; throw error; }
}

const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-setup-tools-smoke-")));
const home = join(root, "home");
await mkdir(home);
const environment: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local"), APPDATA: join(home, "AppData", "Roaming"), ZDOTDIR: home, SHELL: "/bin/zsh", PATH: process.platform === "win32" ? process.env.PATH : "/usr/bin:/bin:/usr/sbin:/sbin", ...windowsChildVariables(process.env), OS: process.env.OS, PATHEXT: process.env.PATHEXT, ComSpec: process.env.ComSpec, PROCESSOR_ARCHITECTURE: process.env.PROCESSOR_ARCHITECTURE, PROCESSOR_ARCHITEW6432: process.env.PROCESSOR_ARCHITEW6432, TEMP: root, TMP: root };
await mkdir(environment.LOCALAPPDATA!, { recursive: true });
await mkdir(environment.APPDATA!, { recursive: true });
const context: SetupToolContext = { platform: process.platform, architecture: process.arch, environment, signal: new AbortController().signal };
const realHome = homedir();
const watched = [join(realHome, ".local", "bin"), join(realHome, ".local", "share", "cairn"), join(realHome, "AppData", "Local", "Cairn"), join(realHome, ".zprofile"), join(realHome, ".bash_profile")];
const before = await Promise.all(watched.map(fingerprint));
const originalPath = process.platform === "win32" ? await snapshotUserPath(context) : undefined;
console.log(JSON.stringify({ phase: "before", platform: process.platform, architecture: process.arch, watched, fingerprints: before }));
try {
  if (process.platform === "win32") {
    const refusal = await checkWindowsInstallerToken();
    assert.equal(refusal, undefined, refusal);
    const userPowerShell = await runToolPowerShell({ ...context, environment: process.env }, "[Console]::Write($env:PATHEXT)");
    console.log(JSON.stringify({ phase: "windows-environment", limitedTaskPathext: process.env.PATHEXT, userPowerShellPathext: userPowerShell }));
    assert.ok(process.env.PATHEXT?.includes(".EXE"));
    assert.ok(userPowerShell.includes(".EXE"));
  }
  const tools: SetupTool[] = ["herdr", "cloudflared"];
  const runtime = createSetupToolRuntime(context);
  for (const tool of tools) {
    const initial = await checkSetupTool(tool, context);
    await installToolFiles(context, tool);
    const executable = join(toolPaths(context).tools, tool === "herdr" ? HERDR_DIRECTORY : tool, `${tool}${process.platform === "win32" ? ".exe" : ""}`);
    assert.equal((await checkSetupTool(tool, context, { ...runtime, resolve: () => Promise.resolve(executable) })).state, "done-and-ours");
    const first = await installSetupTool(tool, context);
    assert.equal(first.state, "done-and-ours", `${tool}: ${first.reason}`);
    if (process.platform === "win32") {
      const withoutPathext = await checkSetupTool(tool, { ...context, environment: { ...environment, PATHEXT: undefined } });
      assert.equal(withoutPathext.state, "done-and-ours");
      assert.equal(withoutPathext.path, first.path);
      console.log(JSON.stringify({ phase: "missing-pathext", tool, state: withoutPathext.state }));
    }
    if (!first.path?.startsWith(home)) {
      assert.equal(initial.state, "done-and-ours");
      assert.equal(first.path, initial.path);
    }
    console.log(JSON.stringify({ phase: "installed", tool, version: (await runtime.version(executable)).trim(), resolvedInScratch: first.path?.startsWith(home) }));
    const rerun = await installSetupTool(tool, context, { ...runtime, install: () => assert.fail("rerun must not install") });
    assert.equal(rerun.state, "done-and-ours");
    console.log(JSON.stringify({ phase: "rerun", tool, state: rerun.state, installCalls: 0 }));
  }
  console.log(JSON.stringify({ phase: "tools", directory: toolPaths(context).tools, entries: await readdir(toolPaths(context).tools) }));
} finally {
  if (originalPath !== undefined) {
    await restoreUserPath({ ...context, signal: new AbortController().signal }, originalPath);
    assert.deepEqual(await snapshotUserPath({ ...context, signal: new AbortController().signal }), originalPath);
  }
  await rm(root, { recursive: true, force: true });
  const after = await Promise.all(watched.map(fingerprint));
  console.log(JSON.stringify({ phase: "after", fingerprints: after, scratchRemoved: await fingerprint(root) === "absent", userPathRestored: originalPath !== undefined }));
  assert.deepEqual(after, before);
}
