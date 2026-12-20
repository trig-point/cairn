#!/usr/bin/env node
import { ESLint } from "eslint";
import typescriptEslint from "typescript-eslint";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { changedPaths, readPackages, selectPackages, IGNORED_ROOT_DATA_FILES, type WorkspacePackage } from "./ci-package-selection.mts";
import { completeGuardScan } from "./guard-catches.mts";
import { isMainModule } from "./main-module.mts";

export function lintSelection(paths: string[] | null, packages: WorkspacePackage[]) {
  const full = paths === null || paths.some((path) =>
    path === "eslint.config.mjs" || path === "pnpm-lock.yaml" || path.startsWith("eslint-rules/")
    || ((path.startsWith("scripts/") || path.startsWith("ci/")) && !IGNORED_ROOT_DATA_FILES.includes(path)) || path.startsWith(".github/workflows/")
    || /(?:^|\/)tsconfig[^/]*\.json$/u.test(path) || path.endsWith("package.json"));
  if (full) return { full: true, files: ["."], directories: ["."] };
  const selection = selectPackages(paths, packages);
  if (selection.mode === "full") return { full: true, files: ["."], directories: ["."] };
  const directories = packages.filter((entry) => selection.packages.includes(entry.name)).map((entry) => entry.directory);
  if (directories.length > 0) directories.push("scripts", ".githooks", "test-support");
  return { full: false, files: paths, directories };
}

const pluginRules = (typescriptEslint.plugin as unknown as { rules: Record<string, { meta: { docs?: { requiresTypeChecking?: boolean } } }> }).rules;

export function lintEngine(mode: "typed" | "full", cwd = process.cwd(), ignores: string[] = []) {
  if (mode === "full") return new ESLint({ cwd, ...(ignores.length > 0 ? { overrideConfig: { ignores } } : {}) });
  // Affected mode parses changed files twice; under CI=true, single-run mode gives the second
  // parse of a `project`-configured file (stories) a throwaway program with no tsconfig.
  process.env.TSESTREE_SINGLE_RUN = "false";
  const typedRules = Object.entries(pluginRules)
    .filter(([, rule]) => rule.meta.docs?.requiresTypeChecking)
    .map(([name]) => `@typescript-eslint/${name}`);
  return new ESLint({
    cwd,
    ruleFilter: ({ ruleId, severity }) => (typedRules.includes(ruleId) && severity === 2) || ruleId === "cairn/web-node-import-closure",
    overrideConfig: { linterOptions: { reportUnusedDisableDirectives: "off" } },
  });
}

// A unit is what one child process lints. All packages in one process ran out of memory at 4 and 6 GB heaps.
// One package at a time peaked at 3.6 GB under a 4 GB heap; the largest child (apps/web) peaked at
// 5.27 GB under the 8 GB heap setting.
export type LintUnit = { typed: string[]; full: string[]; ignores: string[] };
type UnitResults = { typed: ESLint.LintResult[]; full: ESLint.LintResult[] };

export function lintUnits(selection: ReturnType<typeof lintSelection>, packages: WorkspacePackage[], root = process.cwd()): LintUnit[] {
  const packageDirectories = packages.map((entry) => entry.directory).sort();
  if (selection.full) {
    // The group ignores exactly the package directories, so a directory outside any package cannot go unlinted.
    return [...packageDirectories.map((directory) => ({ typed: [], full: [directory], ignores: [] })),
      { typed: [], full: ["."], ignores: packageDirectories.map((directory) => `${directory}/**`) }];
  }
  const files = selection.files.filter((path) => existsSync(resolve(root, path)) && /\.(?:[cm]?[jt]sx?)$/u.test(path));
  const directories = selection.directories.filter((path) => existsSync(resolve(root, path)));
  const units = packageDirectories.filter((directory) => directories.includes(directory)).map((directory) => ({
    typed: [directory], full: files.filter((path) => path.startsWith(`${directory}/`)), ignores: [],
  }));
  const extra = {
    typed: directories.filter((directory) => !packageDirectories.includes(directory)),
    full: files.filter((path) => !units.some((unit) => path.startsWith(`${unit.typed[0]}/`))),
    ignores: [],
  };
  return extra.typed.length > 0 || extra.full.length > 0 ? [...units, extra] : units;
}

export async function lintUnit(unit: LintUnit, root: string): Promise<UnitResults> {
  const typed = unit.typed.length > 0 ? await lintEngine("typed", root).lintFiles(unit.typed) : [];
  const full = unit.full.length > 0 ? await lintEngine("full", root, unit.ignores).lintFiles(unit.full) : [];
  return { typed, full };
}

export function runLintUnits(units: LintUnit[], root: string): UnitResults {
  const directory = mkdtempSync(join(tmpdir(), "cairn-ci-lint-units-"));
  const merged: UnitResults = { typed: [], full: [] };
  try {
    for (const [index, unit] of units.entries()) {
      const output = join(directory, `${index}.json`);
      const child = spawnSync(process.execPath, [...process.execArgv, resolve(root, "scripts/ci-lint.mts"), "--unit", JSON.stringify(unit), output], { cwd: root, stdio: "inherit", windowsHide: true });
      if (child.error) throw child.error;
      if (child.status !== 0) throw new Error(`ESLint child failed for ${JSON.stringify([...unit.typed, ...unit.full])}: ${child.status ?? child.signal}`);
      const results = JSON.parse(readFileSync(output, "utf8")) as UnitResults;
      merged.typed.push(...results.typed);
      merged.full.push(...results.full);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
  return merged;
}

export async function runLint(selection: ReturnType<typeof lintSelection>, root = process.cwd()): Promise<number> {
  process.stdout.write(`ESLint mode: ${selection.full ? "full" : "affected"}\n${JSON.stringify(selection)}\n`);
  const units = runLintUnits(lintUnits(selection, readPackages(root), root), root);
  if (selection.full && units.full.length === 0) throw new Error("ESLint returned no report for full pass");
  const results = [...units.typed, ...units.full];
  const warningResults = selection.full ? undefined : units.full;
  const reportResults = [...new Map(results.map((result) => [result.filePath, result])).values()];
  if (selection.full && reportResults.length > 0 && reportResults.every(result => result.fatalErrorCount === 0)) completeGuardScan("lint");
  const formatter = await new ESLint({ cwd: root }).loadFormatter("stylish");
  const errorResults = reportResults.filter((result) => result.errorCount > 0 || result.fatalErrorCount > 0).map((result) => ({
    ...result,
    messages: result.messages.filter((message) => message.severity === 2),
    warningCount: 0,
    fixableWarningCount: 0,
  }));
  process.stdout.write(await formatter.format(errorResults));
  if (errorResults.length > 0) return 1;
  if (selection.full || warningResults?.length) {
    const directory = mkdtempSync(join(tmpdir(), "cairn-ci-lint-"));
    try {
      const report = join(directory, "results.json");
      writeFileSync(report, JSON.stringify(warningResults ?? reportResults));
      const baseline = spawnSync(process.execPath, [resolve(root, "scripts/check-eslint-baseline.mts"), "--report", report, ...(selection.full ? [] : ["--affected"])], { cwd: root, stdio: "inherit", windowsHide: true });
      if (baseline.error) throw baseline.error;
      if (baseline.status !== 0) throw new Error(`ESLint baseline failed: ${baseline.status ?? baseline.signal}`);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }
  return 0;
}
async function unitMain() {
  const [spec, output] = process.argv.slice(3);
  if (spec === undefined || output === undefined) throw new Error("Usage: ci-lint.mts --unit <unit json> <output path>");
  writeFileSync(output, JSON.stringify(await lintUnit(JSON.parse(spec) as LintUnit, process.cwd())));
}
async function main() {
  if (process.argv[2] === "--unit") return unitMain();
  const root = process.cwd();
  const selection = lintSelection(process.argv.includes("--full") ? null : changedPaths(root, process.env.GITHUB_EVENT_NAME), readPackages(root));
  process.exitCode = await runLint(selection, root);
}
if (isMainModule(process.argv[1], import.meta.url)) {
  main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
}
