#!/usr/bin/env node
import { ESLint } from "eslint";
import typescriptEslint from "typescript-eslint";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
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
  if (directories.length > 0) directories.push("scripts", "test-support");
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
    ruleFilter: ({ ruleId, severity }) => (typedRules.includes(ruleId) && severity === 2) || ruleId === "cairn/web-node-import-closure" || ruleId === "cairn/no-rounded-ino",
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

// Two, never three: the largest child and two of the next size together leave too little of a 16 GB machine.
const CHILDREN_AT_ONCE = 2;

const unitName = (unit: LintUnit) => (unit.typed.length > 0 ? unit.typed : unit.full).join(" ");

function sourceBytes(path: string, skipped: ReadonlySet<string>): number {
  if (skipped.has(path) || !existsSync(path)) return 0;
  const entry = statSync(path);
  if (!entry.isDirectory()) return /\.(?:[cm]?[jt]sx?)$/u.test(path) ? entry.size : 0;
  return readdirSync(path).filter((name) => name !== "node_modules" && name !== "dist" && !name.startsWith("."))
    .reduce((total, name) => total + sourceBytes(join(path, name), skipped), 0);
}

/** Largest first, so the longest child does not start last and run alone. */
function startOrder(units: LintUnit[], root: string): number[] {
  const bytes = units.map((unit) => {
    const skipped = new Set(unit.ignores.map((pattern) => resolve(root, pattern.replace(/\/\*\*$/u, ""))));
    return [...new Set([...unit.typed, ...unit.full])].reduce((total, path) => total + sourceBytes(resolve(root, path), skipped), 0);
  });
  return units.map((_unit, index) => index).sort((left, right) => bytes[right]! - bytes[left]!);
}

export async function runLintUnits(units: LintUnit[], root: string): Promise<UnitResults> {
  const directory = mkdtempSync(join(tmpdir(), "cairn-ci-lint-units-"));
  const results: UnitResults[] = [];
  const printed = units.map(() => [] as [NodeJS.WriteStream, Buffer][]);
  const running = new Set<ChildProcess>();
  const waiting = startOrder(units, root);
  let failure: Error | undefined;
  const fail = (error: Error) => {
    failure ??= error;
    for (const child of running) child.kill("SIGKILL");
  };
  const runUnit = async (index: number) => {
    const unit = units[index]!, output = join(directory, `${index}.json`);
    const child = spawn(process.execPath, [...process.execArgv, resolve(root, "scripts/ci-lint.mts"), "--unit", JSON.stringify(unit), output], { cwd: root, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    running.add(child);
    // Said at once: a child that hangs would otherwise not be named in the log.
    process.stdout.write(`unit ${unitName(unit)}: started\n`);
    child.stdout.on("data", (chunk: Buffer) => printed[index]!.push([process.stdout, chunk]));
    child.stderr.on("data", (chunk: Buffer) => printed[index]!.push([process.stderr, chunk]));
    try {
      const ended = await new Promise<number | string | null>((done, broken) => {
        child.on("error", broken);
        child.on("close", (code, signal) => done(code ?? signal));
      });
      if (ended !== 0) throw new Error(`ESLint child failed for ${unitName(unit)}: ${ended}`);
      try { results[index] = JSON.parse(readFileSync(output, "utf8")) as UnitResults; }
      catch (cause) { throw new Error(`ESLint child wrote no result for ${unitName(unit)}`, { cause }); }
    } finally { running.delete(child); }
  };
  const worker = async () => {
    for (let index = waiting.shift(); index !== undefined && failure === undefined; index = waiting.shift()) {
      await runUnit(index).catch((error: unknown) => fail(error as Error));
    }
  };
  try { await Promise.all(Array.from({ length: CHILDREN_AT_ONCE }, worker)); }
  finally {
    for (const [stream, chunk] of printed.flat()) stream.write(chunk);
    rmSync(directory, { recursive: true, force: true });
  }
  if (failure !== undefined) throw failure;
  return { typed: results.flatMap((result) => result.typed), full: results.flatMap((result) => result.full) };
}

export async function runLint(selection: ReturnType<typeof lintSelection>, root = process.cwd()): Promise<number> {
  process.stdout.write(`ESLint mode: ${selection.full ? "full" : "affected"}\n${JSON.stringify(selection)}\n`);
  const units = await runLintUnits(lintUnits(selection, readPackages(root), root), root);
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
  const unit = JSON.parse(spec) as LintUnit, started = performance.now();
  writeFileSync(output, JSON.stringify(await lintUnit(unit, process.cwd())));
  process.stdout.write(`unit ${unitName(unit)}: peak ${Math.round(process.resourceUsage().maxRSS / 1024)} MB, ${Math.round((performance.now() - started) / 1000)} s\n`);
}
async function main() {
  if (process.argv[2] === "--unit") return unitMain();
  const root = process.cwd();
  const selection = lintSelection(process.argv.includes("--full") ? null : changedPaths(root, process.env.GITHUB_EVENT_NAME, process.env.CI_DIFF_BASE), readPackages(root));
  process.exitCode = await runLint(selection, root);
}
if (isMainModule(process.argv[1], import.meta.url)) {
  main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
}
