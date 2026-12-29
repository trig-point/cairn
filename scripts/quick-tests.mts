#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { resolveCommandLaunch } from "./command-launch.mts";
import { readNightlyEntries, readTouchedNightlyFiles } from "./ci-nightly-selection.mts";
import { readPackages, type WorkspacePackage } from "./ci-package-selection.mts";
import { isMainModule } from "./main-module.mts";

type Launch = { command: string; args: string[]; directory: string };
type PackageScripts = Record<string, string | undefined>;

// Read the node runner's existing switches, including per-package Node and test runner options.
function nodeLaunch(file: string, directory: string, scripts: PackageScripts): Launch | undefined {
  const commands = directory === "packages/journeys" ? Object.values(scripts) : [scripts["test:direct"]];
  for (const command of commands.flatMap(script => script?.split(" && ") ?? [])) {
    const runner = /^node (\S+\/run-package-tests\.mts) (.+?) (?=\S*\.test\.mts)/u.exec(command.replaceAll('"', ""));
    if (!runner) continue;
    if (directory === "packages/journeys" && !command.split(" ").includes(file)) continue;
    return { command: process.execPath, args: [runner[1]!, ...runner[2]!.split(" "), file], directory };
  }
  return undefined;
}

export function quickTestLaunches(files: string[], packages: WorkspacePackage[], scriptsFor: (directory: string) => PackageScripts): Launch[] {
  const byPackage = Map.groupBy(files, file => {
    const owner = packages.find(({ directory }) => file.startsWith(directory + "/"));
    if (!owner || file.split("/").includes("..") || !/^[\w./ -]+\.test\.[cm]?[jt]sx?$/u.test(file)) throw new Error(`Invalid quick test path: ${file}`);
    return owner;
  });
  return [...byPackage].flatMap(([owner, paths]) => {
    const { directory } = owner;
    const local = paths.map(path => path.slice(directory.length + 1));
    if (directory === "apps/web") return [{ command: "pnpm", args: ["run", "test:direct", ...local], directory }];
    const scripts = scriptsFor(directory);
    return local.map(file => {
      if (file.endsWith(".test.mts")) {
        const launch = nodeLaunch(file, directory, scripts);
        if (launch) return launch;
      } else {
        const vitest = scripts["test:direct"]?.split(" && ").filter(command => command.startsWith("vitest run"));
        const configs = vitest?.map(command => command.split(" ").slice(2)) ?? [];
        const args = configs.find(options => options[0] === "--config" && file.startsWith(options[1]!.split("/")[0] + "/"))
          ?? configs.find(options => options.length === 0);
        if (args) return { command: "pnpm", args: ["exec", "vitest", "run", ...args, file], directory };
      }
      throw new Error(`No package test runner for ${directory}/${file}`);
    });
  });
}

function run(command: string, args: string[], cwd: string): void {
  const launch = resolveCommandLaunch(command, args);
  const result = spawnSync(launch.command, launch.args, { cwd, shell: launch.shell, stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed in ${cwd}: ${result.signal ?? result.status}`);
}

function main(): void {
  const { CI_QUICK_FILES, CI_SELECTION } = process.env;
  if (!CI_QUICK_FILES) throw new Error("Missing quick test file selection");
  const files = readTouchedNightlyFiles(CI_QUICK_FILES);
  const nightly = new Set(readNightlyEntries().map(({ file }) => file));
  if (files.some(file => nightly.has(file))) throw new Error("Nightly-only files must run in the full Windows job");
  const workspace = readPackages(process.cwd());
  const launches = quickTestLaunches(files, workspace, directory => {
    const manifest = JSON.parse(readFileSync(resolve(directory, "package.json"), "utf8")) as { scripts: PackageScripts };
    return manifest.scripts;
  });
  if (!CI_SELECTION) throw new Error("Missing quick typecheck package selection");
  const selection = JSON.parse(CI_SELECTION) as { packages: string[] };
  if (!Array.isArray(selection.packages) || selection.packages.some(name => !workspace.some(entry => entry.name === name))) throw new Error("Invalid quick typecheck package selection");
  if (selection.packages.length > 0) run("pnpm", ["turbo", "run", "typecheck", ...selection.packages.map(name => `--filter=${name}`)], process.cwd());
  const testPackages = new Set(launches.map(({ directory }) => workspace.find(entry => entry.directory === directory)!.name));
  if (testPackages.size > 0) run("pnpm", ["turbo", "run", "build", ...[...testPackages].map(name => `--filter=${name}${name === "@cairn/web" ? "^" : ""}...`)], process.cwd());
  const plan = files.length === 0 ? "No touched package test files." : [`Touched package tests on ${process.platform}`, ...files.map(file => `- ${file}`)].join("\n");
  process.stdout.write(`${plan}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${plan}\n`);
  for (const { command, args, directory } of launches) run(command, args, resolve(directory));
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try { main(); }
  catch (error) { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; }
  finally { await emitHelperRun("quick-tests.mts", started, Number(process.exitCode ?? 0), process.env); }
}
