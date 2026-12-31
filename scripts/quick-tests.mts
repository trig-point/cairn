#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { resolveCommandLaunch } from "./command-launch.mts";
import { readNightlyEntries, readTouchedNightlyFiles } from "./ci-nightly-selection.mts";
import { readPackages, type WorkspacePackage } from "./ci-package-selection.mts";
import { isMainModule } from "./main-module.mts";
import { excludeSourceListTests } from "./source-list-tests.mts";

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

export function planQuickTests(files: string[], packages: WorkspacePackage[], scriptsFor: (directory: string) => PackageScripts,
  nightly: readonly string[] = [],
): { launches: Launch[]; deferred: Map<string, string> } {
  const deferred = new Map<string, string>(nightly.map(file => [file, "Windows touched nightly-only tests"]));
  // Route already ran source-list tests, so quick CI leaves them out rather than running them twice.
  const candidates = files.filter(file => !deferred.has(file));
  const runnable = excludeSourceListTests(candidates, "pr");
  const runningHere = new Set(runnable);
  for (const file of candidates) {
    if (!runningHere.has(file)) deferred.set(file, "source list tests in route");
  }
  const byPackage = Map.groupBy(runnable, file => {
    const owner = packages.find(({ directory }) => file.startsWith(directory + "/"));
    if (!owner || file.split("/").includes("..") || !/^[\w./ -]+\.test\.[cm]?[jt]sx?$/u.test(file)) throw new Error(`Invalid quick test path: ${file}`);
    return owner;
  });
  const launches = [...byPackage].flatMap(([owner, paths]) => {
    const { directory } = owner;
    const local = paths.map(path => path.slice(directory.length + 1));
    if (directory === "apps/web") return [{ command: "pnpm", args: ["run", "test:direct", ...local], directory }];
    const scripts = scriptsFor(directory);
    return local.flatMap(file => {
      if (file.endsWith(".test.mts")) {
        const launch = nodeLaunch(file, directory, scripts);
        if (launch) return [launch];
      } else {
        const vitest = scripts["test:direct"]?.split(" && ").filter(command => command.startsWith("vitest run"));
        const configs = vitest?.map(command => command.split(" ").slice(2)) ?? [];
        const args = configs.find(options => options[0] === "--config" && file.startsWith(options[1]!.split("/")[0] + "/"))
          ?? configs.find(options => options.length === 0);
        if (args) return [{ command: "pnpm", args: ["exec", "vitest", "run", ...args, file], directory }];
      }
      deferred.set(`${directory}/${file}`, directory === "packages/journeys"
        ? "web-tests (PR Playwright journeys) or nightly journeys"
        : `full bundle package tests for ${owner.name}`);
      return [];
    });
  });
  return { launches, deferred };
}

export function planQuickCommands(
  selectedPackages: string[], launches: readonly Pick<Launch, "directory">[], workspace: WorkspacePackage[],
): string[][] {
  const testPackages = launches.map(({ directory }) => workspace.find(entry => entry.directory === directory)!.name);
  const buildPackages = [...new Set([...selectedPackages, ...testPackages])];
  const commands: string[][] = [];
  if (buildPackages.length > 0) {
    commands.push(["turbo", "run", "build", ...buildPackages.map(name => `--filter=${name}${name === "@cairn/web" ? "^" : ""}...`)]);
  }
  if (selectedPackages.length > 0) {
    commands.push(["turbo", "run", "typecheck", ...selectedPackages.map(name => `--filter=${name}`)]);
  }
  return commands;
}

function run(command: string, args: string[], cwd: string): void {
  const launch = resolveCommandLaunch(command, args);
  const result = spawnSync(launch.command, launch.args, { cwd, shell: launch.shell, stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed in ${cwd}: ${result.signal ?? result.status}`);
}

function main(): void {
  const { CI_QUICK_FILES, CI_QUICK_NIGHTLY, CI_SELECTION } = process.env;
  if (!CI_QUICK_FILES || !CI_QUICK_NIGHTLY) throw new Error("Missing quick or nightly test file selection");
  const files = readTouchedNightlyFiles(CI_QUICK_FILES);
  const nightly = new Set(readNightlyEntries().map(({ file }) => file));
  const touchedNightly = readTouchedNightlyFiles(CI_QUICK_NIGHTLY);
  if (touchedNightly.some(file => !nightly.has(file))) throw new Error("Quick CI reported an unlisted nightly-only test");
  const workspace = readPackages(process.cwd());
  const { launches, deferred } = planQuickTests(files, workspace, directory => {
    const manifest = JSON.parse(readFileSync(resolve(directory, "package.json"), "utf8")) as { scripts: PackageScripts };
    return manifest.scripts;
  }, [...new Set([...touchedNightly, ...files.filter(file => nightly.has(file))])]);
  if (!CI_SELECTION) throw new Error("Missing quick typecheck package selection");
  const selection = JSON.parse(CI_SELECTION) as { packages: string[] };
  if (!Array.isArray(selection.packages) || selection.packages.some(name => !workspace.some(entry => entry.name === name))) throw new Error("Invalid quick typecheck package selection");
  const planned = [...new Set([...files, ...deferred.keys()])];
  const plan = planned.length === 0 ? "No touched package test files." : ["Touched package tests", ...planned.map(file =>
    `- ${file}: ${deferred.get(file) ?? "quick tests on " + process.platform}`)].join("\n");
  process.stdout.write(`${plan}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${plan}\n`);
  for (const args of planQuickCommands(selection.packages, launches, workspace)) run("pnpm", args, process.cwd());
  for (const { command, args, directory } of launches) run(command, args, resolve(directory));
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try { main(); }
  catch (error) { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; }
  finally { await emitHelperRun("quick-tests.mts", started, Number(process.exitCode ?? 0), process.env); }
}
