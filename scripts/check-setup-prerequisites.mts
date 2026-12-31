#!/usr/bin/env node
import { createAgentCliResolver, runResolvedAgentCli, withWindowsAgentPath } from "../packages/host-service/src/agent-cli-lookup.ts";
import { createDockerBackendSelector } from "../packages/host-service/src/docker-backend.ts";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { askSetupSelection } from "../packages/cli/src/setup-selection.ts";
import { claudeVersionRefusalLine } from "../packages/contract/src/managed-cli.ts";
import { missingPrerequisites, requirePrerequisites } from "../packages/cli/src/setup-prerequisites.ts";

const platform = process.platform;
const windowsRoot = process.env.SystemRoot ?? "C:\\Windows";
const invoke = (command: string, args: readonly string[], environment = process.env, timeout = 30_000) =>
  spawnSync(command, [...args], { env: environment, encoding: "utf8", timeout, windowsHide: true });
const resolveAgentCli = createAgentCliResolver(platform, { windows: (program, args, environment) => {
  const executable = platform === "win32" ? join(windowsRoot, "System32", "WindowsPowerShell", "v1.0", program) : program;
  const result = invoke(executable, args, environment);
  if (result.error !== undefined) throw result.error;
  return Promise.resolve({ exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr });
} }, process.env, process.argv.includes("--check") ? "provided-path" : "login");
const tool = async (name: string, args: string[]) => {
  if (name !== "claude" && name !== "codex") return invoke(name, args);
  const lookup = await resolveAgentCli(name);
  if (!lookup.found) return { status: lookup.absent ? 127 : 1, stdout: "" };
  return runResolvedAgentCli(lookup, args, platform, (command, argv, environment) => Promise.resolve(invoke(command, argv, environment)));
};

const started = process.hrtime.bigint();
try {
if (process.argv.includes("--check")) {
  const replies = ["", "prereq-proof", "yes", "no", "no"];
  const selection = await askSetupSelection(question => { console.log(`QUESTION ${question}`); return Promise.resolve(replies.shift()!); }, "proof", new AbortController().signal);
  try {
    const run = (command: string, args: readonly string[], environment = process.env, timeout?: number) => {
      console.log(`CHECK ${command} ${args.join(" ")}`);
      const result = invoke(command, args, environment, timeout);
      return Promise.resolve({ code: result.status ?? 1, output: result.stdout ?? "", missing: result.status === 127 || (result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" });
    };
    requirePrerequisites(await missingPrerequisites({ claudeRefusal: claudeVersionRefusalLine, selectDockerBackend: createDockerBackendSelector, platform, selection: { agents: selection.agents, gateway: false },
      resolveAgentCli, run,
      runAgent: (lookup, args, timeout) => runResolvedAgentCli(lookup, args, platform, (command, argv, environment) => run(command, argv, environment, timeout)),
      visualCppPresent: () => existsSync(join(windowsRoot, "System32", "vcruntime140.dll")),
    }));
  } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
} else {
  for (const name of ["git", "gh", "claude", "codex"]) {
    const version = await tool(name, ["--version"]);
    const login = name === "git" ? undefined : await tool(name, name === "codex" ? ["login", "status"] : ["auth", "status"]);
    console.log(`BASELINE ${name} present=${version.status === 0} direct-cli-sign-in-at-rest-before-restore=${login === undefined ? "n/a" : login.status === 0} version=${version.stdout?.trim().split(/\r?\n/u)[0] ?? "unavailable"}`);
  }
  console.log("Gateway containers and key: checked separately by setup after restore");
  const directory = mkdtempSync(join(tmpdir(), "cairn-prerequisites-"));
  try {
    const bin = join(directory, "bin"); mkdirSync(bin);
    if (process.platform === "darwin") for (const name of ["git", "xcode-select"]) symlinkSync(`/usr/bin/${name}`, join(bin, name));
    const shell = join(directory, "login-shell");
    if (process.platform !== "win32") writeFileSync(shell, '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n', { mode: 0o700 });
    const environment = platform === "win32" ? withWindowsAgentPath(process.env, bin) : { ...process.env, PATH: bin, SHELL: shell };
    const result = invoke(process.execPath, [fileURLToPath(import.meta.url), "--check"], environment);
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    console.log(output);
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.equal(output.split("Install these prerequisites, then rerun:").length, 2);
    for (const name of process.platform === "win32" ? ["Git", "Claude Code"] : ["Claude Code"]) assert.ok(output.includes(`  - ${name}:`), name);
    assert.ok(output.includes("  - Claude Code: missing."), "Claude is absent from the isolated PATH");
    assert.equal(output.includes("  - GitHub CLI:"), false, "GitHub CLI");
    if (process.platform === "darwin") for (const name of ["Git", "Xcode Command Line Tools"]) assert.equal(output.includes(`  - ${name}:`), false, name);
    assert.match(output, /QUESTION Where will you use Cairn\? \(1\. Only on this computer, 2\. With a web address\)/u);
    assert.doesNotMatch(output, /QUESTION (?:Host or member|Which model gateways)/u);
    assert.ok(output.indexOf("QUESTION Use Gemini here?") < output.indexOf("CHECK "));
    assert.equal(output.split("\n").filter(line => line.startsWith("CHECK ")).some(line => /winget|--install|install\.(?:ps1|sh)/u.test(line)), false);
    console.log("PASS: one list, nonzero exit, questions first, no installer launches");
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

} catch (error) { process.exitCode = 1; throw error; }
finally { await emitHelperRun("check-setup-prerequisites.mts", started, Number(process.exitCode ?? 0), process.env); }
