#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { resolveCommandLaunch } from "./command-launch.mts";
import { readNightlyEntries, readTouchedNightlyFiles } from "./ci-nightly-selection.mts";
import { readPackages, type WorkspacePackage } from "./ci-package-selection.mts";
import { isMainModule } from "./main-module.mts";
import { excludeSourceListTests, readTestTimeout } from "./source-list-tests.mts";

export type Launch = { command: string; args: string[]; directory: string; files: string[]; added: boolean };
type PackageScripts = Record<string, string | undefined>;
// Amortize Vite startup while checking the step budget between small groups.
export const ADDED_WEB_GROUP_SIZE = 4;
export const LEFT_FOR_BUNDLE_TIME = "left for the bundle (step time limit)";

export function readQuickStepBudget(
  source = readFileSync(new URL("../ci/targets.json", import.meta.url), "utf8"),
): { limitMs: number; reserveMs: number } {
  const targets = JSON.parse(source) as { prMinutes?: Record<string, unknown>; setupMinutes?: Record<string, unknown> };
  const targetMinutes = targets.prMinutes?.["quick-tests"];
  const setupMinutes = targets.setupMinutes?.["quick-tests"];
  if (typeof targetMinutes !== "number" || typeof setupMinutes !== "number"
    || !Number.isSafeInteger(targetMinutes) || !Number.isSafeInteger(setupMinutes)
    || setupMinutes < 0 || setupMinutes >= targetMinutes) {
    throw new Error("ci/targets.json needs valid quick-tests timing targets");
  }
  const limitMs = (targetMinutes - setupMinutes) * 60_000;
  const reserveMs = readTestTimeout(source, "hangCeilingMs");
  if (reserveMs >= limitMs) throw new Error("quick-tests step limit must exceed hangCeilingMs");
  return { limitMs, reserveMs };
}

export function parseQuickFiles(value: string | undefined): { touched: string[]; added: string[] } {
  if (value === undefined || value === "") return { touched: [], added: [] };
  const parsed: unknown = JSON.parse(value);
  if (Array.isArray(parsed) && parsed.every(file => typeof file === "string")) {
    return { touched: parsed, added: [] };
  }
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && "touched" in parsed && "added" in parsed) {
    const { touched, added } = parsed as { touched: unknown; added: unknown };
    if (Array.isArray(touched) && touched.every(file => typeof file === "string")
      && Array.isArray(added) && added.every(file => typeof file === "string")) {
      return { touched, added };
    }
  }
  throw new Error("CI_QUICK_FILES must be a JSON array of paths or { touched, added }");
}

// Read the node runner's existing switches, including per-package Node and test runner options.
function nodeLaunch(file: string, directory: string, scripts: PackageScripts, added: boolean): Launch | undefined {
  const commands = directory === "packages/journeys" ? Object.values(scripts) : [scripts["test:direct"]];
  for (const command of commands.flatMap(script => script?.split(" && ") ?? [])) {
    const runner = /^node (\S+\/run-package-tests\.mts) (.+?) (?=\S*\.test\.mts)/u.exec(command.replaceAll('"', ""));
    if (!runner) continue;
    if (directory === "packages/journeys" && !command.split(" ").includes(file)) continue;
    return { command: process.execPath, args: [runner[1]!, ...runner[2]!.split(" "), file], directory, files: [`${directory}/${file}`], added };
  }
  return undefined;
}

export function planQuickTests(files: string[], packages: WorkspacePackage[], scriptsFor: (directory: string) => PackageScripts,
  nightly: readonly string[] = [], added: readonly string[] = [],
): { launches: Launch[]; deferred: Map<string, string> } {
  const deferred = new Map<string, string>(nightly.map(file => [file, "Windows touched nightly-only tests"]));
  const touchedFiles = [...new Set(files)];
  const touchedSet = new Set(touchedFiles);
  const addedFiles = [...new Set(added)].filter(file => !touchedSet.has(file));
  const planGroup = (groupFiles: string[], isAdded: boolean): Launch[] => {
    // Route already ran source-list tests, so quick CI leaves them out rather than running them twice.
    const candidates = groupFiles.filter(file => !deferred.has(file));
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
    return [...byPackage].flatMap(([owner, paths]) => {
      const { directory } = owner;
      const local = paths.map(path => path.slice(directory.length + 1));
      if (directory === "apps/web") {
        if (!isAdded) return [{ command: "pnpm", args: ["run", "test:direct", ...local], directory, files: paths, added: false }];
        const launches: Launch[] = [];
        for (let offset = 0; offset < paths.length; offset += ADDED_WEB_GROUP_SIZE) {
          launches.push({
            command: "pnpm",
            args: ["run", "test:direct", ...local.slice(offset, offset + ADDED_WEB_GROUP_SIZE)],
            directory,
            files: paths.slice(offset, offset + ADDED_WEB_GROUP_SIZE),
            added: true,
          });
        }
        return launches;
      }
      const scripts = scriptsFor(directory);
      return local.flatMap(file => {
        if (file.endsWith(".test.mts")) {
          const launch = nodeLaunch(file, directory, scripts, isAdded);
          if (launch) return [launch];
        } else {
          const vitest = scripts["test:direct"]?.split(" && ").filter(command => command.startsWith("vitest run"));
          const configs = vitest?.map(command => command.split(" ").slice(2)) ?? [];
          const args = configs.find(options => options[0] === "--config" && file.startsWith(options[1]!.split("/")[0] + "/"))
            ?? configs.find(options => options.length === 0);
          if (args) return [{ command: "pnpm", args: ["exec", "vitest", "run", ...args, file], directory, files: [`${directory}/${file}`], added: isAdded }];
        }
        deferred.set(`${directory}/${file}`, directory === "packages/journeys"
          ? "web-tests (PR Playwright journeys) or nightly journeys"
          : `full bundle package tests for ${owner.name}`);
        return [];
      });
    });
  };
  return { launches: [...planGroup(touchedFiles, false), ...planGroup(addedFiles, true)], deferred };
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

export function runQuickPlan(options: {
  commands: readonly string[][];
  launches: readonly Launch[];
  deferred: Map<string, string>;
  limitMs: number;
  reserveMs: number;
  now?: () => number;
  runCommand: (command: string, args: string[], cwd: string) => void;
  root?: string;
}): void {
  const now = options.now ?? (() => performance.now());
  const root = options.root ?? process.cwd();
  const deadline = now() + options.limitMs;
  for (const args of options.commands) options.runCommand("pnpm", args, root);
  for (const launch of options.launches) {
    if (launch.added && deadline - now() <= options.reserveMs) {
      for (const file of launch.files) options.deferred.set(file, LEFT_FOR_BUNDLE_TIME);
      continue;
    }
    options.runCommand(launch.command, launch.args, resolve(root, launch.directory));
  }
}

export function formatQuickSummary(files: readonly string[], deferred: ReadonlyMap<string, string>, platform: string): string {
  const planned = [...new Set([...files, ...deferred.keys()])];
  if (planned.length === 0) return "No touched package test files.";
  return ["Quick package tests", ...planned.map(file =>
    `- ${file}: ${deferred.get(file) ?? "quick tests on " + platform}`)].join("\n");
}

function main(): void {
  const { CI_QUICK_FILES, CI_QUICK_NIGHTLY, CI_SELECTION } = process.env;
  if (!CI_QUICK_FILES || !CI_QUICK_NIGHTLY) throw new Error("Missing quick or nightly test file selection");
  const { touched, added } = parseQuickFiles(CI_QUICK_FILES);
  const allFiles = [...new Set([...touched, ...added])];
  const nightly = new Set(readNightlyEntries().map(({ file }) => file));
  const touchedNightly = readTouchedNightlyFiles(CI_QUICK_NIGHTLY);
  if (touchedNightly.some(file => !nightly.has(file))) throw new Error("Quick CI reported an unlisted nightly-only test");
  const workspace = readPackages(process.cwd());
  const { launches, deferred } = planQuickTests(touched, workspace, directory => {
    const manifest = JSON.parse(readFileSync(resolve(directory, "package.json"), "utf8")) as { scripts: PackageScripts };
    return manifest.scripts;
  }, [...new Set([...touchedNightly, ...allFiles.filter(file => nightly.has(file))])], added);
  if (!CI_SELECTION) throw new Error("Missing quick typecheck package selection");
  const selection = JSON.parse(CI_SELECTION) as { packages: string[] };
  if (!Array.isArray(selection.packages) || selection.packages.some(name => !workspace.some(entry => entry.name === name))) throw new Error("Invalid quick typecheck package selection");
  const commands = planQuickCommands(selection.packages, launches, workspace);
  const { limitMs, reserveMs } = readQuickStepBudget();
  let failed = false;
  try {
    runQuickPlan({ commands, launches, deferred, limitMs, reserveMs, runCommand: run });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    const summary = failed
      ? (deferred.size === 0 ? "" : ["Left for the bundle", ...[...deferred].map(([file, reason]) => `- ${file}: ${reason}`)].join("\n"))
      : formatQuickSummary(allFiles, deferred, process.platform);
    if (summary !== "") {
      process.stdout.write(`${summary}\n`);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    }
  }
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try { main(); }
  catch (error) { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; }
  finally { await emitHelperRun("quick-tests.mts", started, Number(process.exitCode ?? 0), process.env); }
}
