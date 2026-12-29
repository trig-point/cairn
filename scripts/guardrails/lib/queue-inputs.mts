import { globSync, readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { preProcessFile } from "typescript";
import { parse } from "yaml";
import { MERGE_QUEUE_SETTINGS_PATH, parseMergeQueueSettings, readPackages } from "../../ci-package-selection.mts";

const workflowPaths = [".github/workflows/ci.yml", ".github/workflows/guardrails.yml"];
const prOnlyGuards = new Set(["scripts/guardrails/keel-log.mts", "scripts/guardrails/pr-tests-lines.mts", "scripts/guardrails/sibling-tests.mts"]);
const codePath = /\.[cm]?[jt]sx?$/u;
const testPath = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const runtimeGuardFiles = [".gitleaks.toml", ".dependency-cruiser.cross-package.cjs", "eslint.config.mjs", "knip.json",
  "tsconfig.strict.json", "tsconfig.depcruise.json", "tsconfig.json", "scripts/config-guard-allowlist.json",
  "scripts/config-guard-baseline.json", "scripts/dependency-cruiser-baseline.json", "scripts/eslint-baseline.json",
  "scripts/knip-baseline.json", "scripts/no-swallowed-error-allowances.json", "scripts/test-shape-allowances.json",
  "scripts/windows-hide-allowances.json"];
const runtimeSupportGlobs = ["apps/web/test/support/**/*.{mts,ts}", "test-support/**/*.{mts,ts}"];
const repositoryPath = (path: string) => path !== ".." && !path.startsWith("../") && !path.includes("/node_modules/") && !path.startsWith("node_modules/");

type Manifest = { scripts?: Record<string, string> };
function manifestScripts(root: string, directory: string): Record<string, string> {
  return (JSON.parse(readFileSync(resolve(root, directory, "package.json"), "utf8")) as Manifest).scripts ?? {};
}

type PackageCommands = { directory: string; scripts: Record<string, string> };
function collectCommands(files: Set<string>, packages: Map<string, PackageCommands>) {
  const commands = new Set<string>();
  const visit = (run: string, directory: string, activePackage: string): void => {
    const key = `${directory}:${run}`;
    if (commands.has(key)) return;
    commands.add(key);
    for (const [, commandPath] of run.matchAll(/(?:^|[\s="'(;])((?:\.\.?\/|[\w.-]+\/)+[\w.-]+\.[cm]?[jt]sx?)(?=$|[\s"';)])/gu)) {
      const path = posix.join(directory, commandPath!.replace(/^(?:\.guardrails-base\/|\.\.\/\.queue-main\/)/u, ""));
      if (repositoryPath(path) && !testPath.test(path)) files.add(path);
    }
    for (const [, filter, task] of run.matchAll(/\bpnpm\s+(?:--filter[=\s]+(@cairn\/[\w-]+)\s+)?(?:run\s+)?([\w:-]+)/gu)) {
      const packageName = filter ?? activePackage;
      const pkg = packages.get(packageName);
      if (!pkg) continue;
      for (const name of [task!, `${task}:direct`]) {
        const script = pkg.scripts[name];
        if (script) visit(script, pkg.directory, packageName);
      }
    }
  };
  return visit;
}

function workflowRuns(source: string): string[] {
  const workflow = parse(source) as { jobs: Record<string, { steps?: { run?: string }[] }> };
  return Object.values(workflow.jobs).flatMap(job => job.steps ?? []).flatMap(({ run }) => run ? [run] : []);
}

function commandInputs(root: string, workflows: string[]): Set<string> {
  const packages = new Map([["", { directory: "", scripts: manifestScripts(root, "") }]]);
  for (const { name, directory } of readPackages(root)) packages.set(name, { directory, scripts: manifestScripts(root, directory) });
  const files = new Set(runtimeGuardFiles);
  const visit = collectCommands(files, packages);
  for (const run of workflows.flatMap(workflowRuns)) visit(run, "", "");
  // The guard runner discovers these scripts at runtime.
  for (const path of globSync("scripts/guardrails/*.mts", { cwd: root })) {
    if (!testPath.test(path)) files.add(path.replaceAll("\\", "/"));
  }
  for (const [name, pkg] of packages) {
    for (const task of ["test", "test:direct"]) if (pkg.scripts[task]) visit(pkg.scripts[task], pkg.directory, name);
    if (pkg.directory) for (const input of packageSettings(root, pkg.directory)) files.add(input);
  }
  return files;
}

function packageSettings(root: string, directory: string): string[] {
  return ["package.json", "turbo.json", "tsconfig.json", "vitest.config.ts", "playwright.config.ts"]
    .map(config => posix.join(directory, config)).filter(path => readInput(root, path) !== undefined);
}

function readInput(root: string, path: string): string | undefined {
  try { return readFileSync(resolve(root, path), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function judgeImports(root: string, path: string, source: string): string[] {
  return preProcessFile(source, true, true).importedFiles.flatMap(({ fileName }) => {
    if (!fileName.startsWith(".")) return [];
    const target = posix.join(posix.dirname(path), fileName);
    // Package build and smoke scripts enter the product they verify at this boundary.
    const product = target.startsWith("apps/web/src/") ||
      /^packages\/[^/]+\/src\//u.test(target) && /^packages\/[^/]+\/(?:scripts|test)\//u.test(path);
    if (!repositoryPath(target) || testPath.test(target) || product) return [];
    const found = [target, target.replace(/\.js$/u, ".ts"), target.replace(/\.mjs$/u, ".mts")].find(candidate => readInput(root, candidate) !== undefined);
    return found ? [found] : [];
  });
}

export function queueJudgeInputs(root: string, workflows = workflowPaths.map(path => readFileSync(resolve(root, path), "utf8"))): string[] {
  const settings = parseMergeQueueSettings(readFileSync(resolve(root, MERGE_QUEUE_SETTINGS_PATH), "utf8"));
  const files = commandInputs(root, workflows);
  for (const path of settings.mergeAlone) if (codePath.test(path)) files.add(path);
  for (const path of globSync(runtimeSupportGlobs, { cwd: root })) if (!testPath.test(path)) files.add(path.replaceAll("\\", "/"));
  for (const path of files) {
    if (!codePath.test(path) || prOnlyGuards.has(path)) continue;
    const source = readInput(root, path);
    if (source !== undefined) for (const dependency of judgeImports(root, path, source)) files.add(dependency);
  }
  return [...files].filter(path => readInput(root, path) !== undefined).sort();
}

export function checkQueueJudgeInputs(paths: readonly string[], settings: string): void {
  const { mergeAlone } = parseMergeQueueSettings(settings);
  const missing = paths.filter(path => !mergeAlone.some(prefix => path.startsWith(prefix)));
  if (missing.length > 0) throw new Error(`CI inputs missing from mergeAlone:\n${missing.join("\n")}`);
}
