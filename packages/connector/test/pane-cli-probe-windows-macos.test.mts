import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { nativeLaunchTarget, shellArguments } from "../src/managed-pane-launch.ts";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { buildPaneCliProbe, classifyPaneCliShell, paneCliCopyIdentity, readPaneCliProbe, type PaneCliReading } from "../src/pane-cli-probe.ts";
import { systemGitRunner } from "../src/corpus/publication-collector.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
// The product reports a path's long spelling; a Windows runner's temp folder is an 8.3 short spelling.
const scratchBase = process.platform === "win32" ? realpathSync.native(tmpdir()) : tmpdir();

function observed(reading: PaneCliReading | undefined) {
  if (reading?.kind !== "file") return reading;
  return { path: reading.path, cwd: reading.cwd, cliHome: reading.cliHome,
    found: reading.version.kind === "version" ? reading.version.value : reading.version.kind };
}

function shellOnPath(name: string, extra: string[] = []): string | undefined {
  return [...extra, ...(process.env.PATH ?? "").split(delimiter).map(dir => join(dir, name))].find(path => existsSync(path));
}

async function fixture(context: TestContext) {
  const root = await mkdtemp(join(scratchBase, "cairn probe (user's) "));
  context.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin (user's)");
  const cwd = join(root, "cwd (user's)");
  await Promise.all([mkdir(bin), mkdir(cwd)]);
  return { bin, cwd, root, output: join(root, "reading") };
}

for (const name of ["sh", "bash", "zsh"]) {
  const exe = process.platform === "win32"
    ? shellOnPath(name + ".exe", [join(process.env.ProgramFiles ?? "", "Git", "usr", "bin", name + ".exe")])
    : shellOnPath(name);
  void test("POSIX pane CLI probe in " + name, {
    skip: exe === undefined ? name + " is absent" : false, timeout: CONNECTOR_TEST_HANG_CEILING_MS,
  }, async context => {
    assert.ok(exe);
    const { bin, cwd, root, output } = await fixture(context);
    const cli = join(bin, "codex");
    await writeFile(cli, "#!/bin/sh\nprintf '%s\\n' 'codex-cli 0.175.0'\n");
    await chmod(cli, 0o755);
    const posixPath = (path: string) => process.platform === "win32" ? path.replaceAll("\\", "/").replace(/^([A-Z]):/iu, (_, drive: string) => "/" + drive.toLowerCase()) : path;
    const env = { ...process.env, PATH: posixPath(bin) + ":/usr/bin:/bin", CODEX_HOME: posixPath(join(cwd, "cli home")) };
    // Git's shells share one /tmp, the TEMP of the first one alive, so another test's shell can change how this folder is spelled.
    const ask = async (script: string, temp = scratchBase) => {
      const mount = process.platform === "win32" ? "cygpath -m /tmp\n" : "";
      const result = await systemGitRunner({ ...env, TEMP: temp, TMP: temp }, exe)(cwd, ["-c", mount + script], context.signal);
      assert.ok(result.ok, result.ok ? undefined : result.detail);
      const lines = result.stdout.toString().trim().split("\n");
      return { last: lines.at(-1)!, full: (path: string) => mount === "" ? path : path.replace(/^\/tmp(?=\/)/u, () => posixPath(realpathSync.native(lines[0]!))) };
    };
    const run = async (prefix: string, executable?: string, temp?: string) => {
      const options = { version: true, ...(executable === undefined ? {} : { executable: posixPath(executable) }) };
      const probe = buildPaneCliProbe("posix", "codex", posixPath(output), options)!.text;
      const { full } = await ask(prefix + "\n" + probe, temp);
      const reading = observed(readPaneCliProbe("posix", "codex", await readFile(output, "utf8")));
      return reading !== undefined && "path" in reading ? { ...reading, path: full(reading.path), cwd: full(reading.cwd) } : reading;
    };
    const answer = await ask("pwd -P");
    const where = answer.full(answer.last);
    const reading = await run("");
    const shadow = await run("if [ -n \"$BASH_VERSION\" ]; then shopt -s expand_aliases; fi\nalias codex='echo codex-cli 9.9.9'");
    const functionShadow = await run("codex() { printf '%s\\n' 'codex-cli 9.9.9'; }");
    assert.deepEqual([reading, shadow, functionShadow], [
      { path: posixPath(cli), cwd: where, cliHome: env.CODEX_HOME, found: "0.175.0" },
      { kind: "non-file" }, { kind: "non-file" },
    ]);
    const target = join(root, "launcher target");
    await writeFile(target, "#!/bin/sh\nprintf '%s\\n' 'codex-cli 0.176.0'\n");
    await chmod(target, 0o755);
    // With another TEMP this shell spells the folder in full, where the first one says /tmp.
    assert.deepEqual(await run("", target, bin), { path: posixPath(cli), cwd: where,
      cliHome: env.CODEX_HOME, found: "0.176.0" });
    const relative = await run("PATH=../" + shellArguments(["bin (user's)"]) + ':"$PATH"');
    assert.deepEqual(relative, { path: where.replace(/\/[^/]+$/u, "/bin (user's)/codex"),
      cwd: where, cliHome: env.CODEX_HOME, found: "0.175.0" });
    const refreshed = await run('PATH=".:$PATH"; hash codex; cp ' + shellArguments([posixPath(cli)]) + ' ./codex');
    assert.equal(refreshed !== undefined && "path" in refreshed ? refreshed.path : undefined, where + "/codex");
  });
}

for (const name of ["powershell.exe", "pwsh.exe", "cmd.exe"]) {
  const cmd = name === "cmd.exe";
  const system = join(process.env.SystemRoot ?? "C:/Windows", "System32");
  const exe = process.platform === "win32" ? shellOnPath(name, [
    cmd ? join(system, name) : join(system, "WindowsPowerShell/v1.0", name),
    join(process.env.ProgramFiles ?? "", "PowerShell/7", name),
  ]) : undefined;
  void test("Windows pane CLI probe in " + name, {
    skip: exe === undefined ? name + " is absent" : false, timeout: CONNECTOR_TEST_HANG_CEILING_MS,
  }, async context => {
    assert.ok(exe);
    const { bin, cwd, root, output } = await fixture(context);
    const cli = join(bin, cmd ? "codex.cmd" : "codex.ps1");
    await writeFile(cli, cmd ? "@echo codex-cli 0.175.0\r\n" : "'codex-cli 0.175.0'\r\n");
    const family = cmd ? "cmd" : "ps";
    const probe = buildPaneCliProbe(family, "codex", output, { version: true });
    assert.ok(probe);
    const driver = join(root, "driver.cmd");
    if (probe.script !== undefined) {
      await writeFile(probe.script.path, probe.script.body);
      await writeFile(driver, "@echo off\r\n" + probe.text + "\r\n");
    }
    const run = async (env: NodeJS.ProcessEnv = {}, policy = "Bypass", prefix = "") => {
      const shell = systemGitRunner({ ...process.env, PATH: bin + delimiter + process.env.PATH, CODEX_HOME: join(root, "cli home"),
        PATHEXT: ".CMD;.BAT;.EXE", NoDefaultCurrentDirectoryInExePath: undefined, ...env }, exe);
      const result = await shell(cwd, cmd
        ? ["/d", "/c", "call", driver]
        : ["-NoProfile", "-ExecutionPolicy", policy, "-EncodedCommand", Buffer.from(prefix + probe.text, "utf16le").toString("base64")], context.signal);
      assert.ok(result.ok, result.ok ? undefined : result.detail);
      const frame = await readFile(output, cmd ? "utf16le" : "utf8");
      return observed(readPaneCliProbe(family, "codex", frame,
        cmd && existsSync(output + ".stdout") ? await readFile(output + ".stdout", "utf8") : undefined));
    };
    const expected = { path: cli, cwd, cliHome: join(root, "cli home"), found: "0.175.0" };
    assert.deepEqual(await run(), expected);
    if (cmd) {
      const batch = join(bin, "codex.bat");
      const cwdCopy = join(cwd, "codex.cmd");
      await writeFile(join(cwd, "codex"), "@echo codex-cli 9.9.9\r\n");
      await writeFile(batch, "@echo codex-cli 0.176.0\r\n");
      assert.deepEqual(await run({ PATHEXT: ".;.BAT;.CMD;.EXE" }), { ...expected, path: batch, found: "0.176.0" });
      await copyFile(cli, cwdCopy);
      assert.deepEqual(await run(), { ...expected, path: cwdCopy });
      assert.deepEqual(await run({ NoDefaultCurrentDirectoryInExePath: "1" }), expected);
    } else {
      assert.deepEqual(await run({}, "Restricted"), { ...expected, found: "unreadable" });
      assert.deepEqual(await run({}, "Bypass", "Set-Alias codex Write-Output; "), { kind: "non-file" });
    }
  });
}

void test("pane shell families recognize only the launch shells", () => {
  assert.deepEqual([
    classifyPaneCliShell("linux", "-/bin/bash"), classifyPaneCliShell("darwin", "-zsh"), classifyPaneCliShell("linux", "sh"),
    classifyPaneCliShell("win32", "pwsh.exe"), classifyPaneCliShell("win32", "cmd.exe"),
    classifyPaneCliShell("win32", "bash.exe"), classifyPaneCliShell("linux", "fish"),
  ], ["posix", "posix", "posix", "ps", "cmd", undefined, undefined]);
});

void test("one Windows npm folder is one CLI copy", { skip: process.platform !== "win32" ? "Windows filesystem required" : false }, async context => {
  const { bin, cwd } = await fixture(context);
  const wrappers = [join(bin, "claude.ps1"), join(bin, "claude.cmd"), join(bin, "claude")];
  const other = join(cwd, "claude.cmd");
  const copies = await Promise.all([...wrappers, other].map(async path => {
    await writeFile(path, "2.0.50 (Claude Code)");
    return paneCliCopyIdentity("cmd", path);
  }));
  assert.equal(new Set(copies.slice(0, 3)).size, 1);
  assert.equal(new Set(copies).size, 2);
});

void test("both Windows npm Codex wrappers resolve the same native executable", {
  skip: process.platform !== "win32" || !["x64", "arm64"].includes(process.arch), timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const { bin } = await fixture(context);
  const scope = join(bin, "node_modules", "@openai");
  const entry = join(scope, "codex", "bin", "codex.js");
  const platformPackage = join(scope, "codex-win32-" + process.arch);
  const machine = process.arch === "arm64" ? "aarch64" : "x86_64";
  const binary = join(platformPackage, "vendor", machine + "-pc-windows-msvc", "bin", "codex.exe");
  await mkdir(dirname(entry), { recursive: true });
  await mkdir(dirname(binary), { recursive: true });
  await writeFile(entry, "#!/usr/bin/env node\n");
  await writeFile(join(platformPackage, "package.json"), "{}");
  await copyFile(join(process.env.SystemRoot ?? "C:/Windows", "System32", "cmd.exe"), binary);
  const wrappers = [
    ["codex.cmd", [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      "",
      "IF EXIST \"%dp0%\\node.exe\" (",
      "  SET \"_prog=%dp0%\\node.exe\"",
      ") ELSE (",
      "  SET \"_prog=node\"",
      "  SET PATHEXT=%PATHEXT:;.JS;=;%",
      ")",
      "",
      "endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js\" %*",
      "",
    ].join("\r\n")],
    ["codex.ps1", [
      "#!/usr/bin/env pwsh",
      "$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent",
      "",
      "$exe=\"\"",
      "if ($PSVersionTable.PSVersion -lt \"6.0\" -or $IsWindows) {",
      "  # Fix case when both the Windows and Linux builds of Node",
      "  # are installed in the same directory",
      "  $exe=\".exe\"",
      "}",
      "$ret=0",
      "if (Test-Path \"$basedir/node$exe\") {",
      "  # Support pipeline input",
      "  if ($MyInvocation.ExpectingInput) {",
      "    $input | & \"$basedir/node$exe\"  \"$basedir/node_modules/@openai/codex/bin/codex.js\" $args",
      "  } else {",
      "    & \"$basedir/node$exe\"  \"$basedir/node_modules/@openai/codex/bin/codex.js\" $args",
      "  }",
      "  $ret=$LASTEXITCODE",
      "} else {",
      "  # Support pipeline input",
      "  if ($MyInvocation.ExpectingInput) {",
      "    $input | & \"node$exe\"  \"$basedir/node_modules/@openai/codex/bin/codex.js\" $args",
      "  } else {",
      "    & \"node$exe\"  \"$basedir/node_modules/@openai/codex/bin/codex.js\" $args",
      "  }",
      "  $ret=$LASTEXITCODE",
      "}",
      "exit $ret",
      "",
    ].join("\r\n")],
  ] as const;
  const expected = { kind: "native", executable: binary };
  const targets = [];
  for (const [name, shim] of wrappers) {
    const path = join(bin, name);
    await writeFile(path, shim);
    targets.push(await nativeLaunchTarget(path, true));
    await writeFile(path, shim + "\nexit 1\n");
    assert.notDeepEqual(await nativeLaunchTarget(path, true), expected);
  }
  assert.deepEqual(targets, [expected, expected]);
});
