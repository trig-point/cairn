#!/usr/bin/env node
import { ESLint, type Linter, type Rule } from "eslint";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import typescriptEslint from "typescript-eslint";
import { isMainModule } from "./main-module.mts";

/** The two modules that own PowerShell. Every other start goes through them, and they are exempt from the count. */
const SHARED_MODULES = ["packages/host-service/src/windows-powershell.ts", "packages/host-service/src/native-file.ts"];
const ALLOWANCES = "scripts/powershell-choke-point-allowances.json";

type Entry = { reason: string; count?: number; value?: string[]; result?: string[]; arguments?: "launch" | "data" };
export type Allowances = {
  guarded: Record<string, Entry>;
  internal: Record<string, Entry>;
  barrels: Record<string, string>;
  files: Record<string, Entry>;
};
export type Collected = {
  file: string;
  sites: { what: string; where: string }[];
  carriers: { key: string; material: boolean; value: string[]; result: string[]; launches?: string; stores: boolean }[];
  pins: { key: string; origin: string }[];
};
const loadModule = createRequire(import.meta.url);
const { default: rule, collected } = loadModule("../eslint-rules/powershell-choke-point.mjs") as { default: Rule.RuleModule; collected: Collected[] };

const isTest = (path: string): boolean => /\.test\.|\.testing\.|(?:^|\/)test\//u.test(path);
const sourceFile = /\.(?:[cm]?[jt]s|tsx)$/u;

function walk(root: string, directory: string, deep: boolean): string[] {
  if (!existsSync(join(root, directory))) return [];
  return readdirSync(join(root, directory)).flatMap((name) => {
    const path = `${directory}/${name}`;
    if (name === "node_modules" || name === "dist") return [];
    if (statSync(join(root, path)).isDirectory()) return deep ? walk(root, path, true) : [];
    return sourceFile.test(name) && !isTest(path) ? [path] : [];
  });
}

/** Non-test source under packages/x/src and the scripts root. */
function scopeFiles(root: string): string[] {
  const packages = readdirSync(join(root, "packages")).flatMap((name) => walk(root, `packages/${name}/src`, true));
  const scripts = walk(root, "scripts", false).filter((path) => path.endsWith(".mts"));
  return [...packages, ...scripts].sort();
}

/** Each `@cairn/...` specifier the packages export, mapped from its built file back to its source file. */
function packageSources(root: string): Record<string, string> {
  const sources = Object.create(null) as Record<string, string>;
  for (const name of readdirSync(join(root, "packages"))) {
    const manifestPath = join(root, "packages", name, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { name: string; exports?: Record<string, { import?: string } | string> };
    for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
      const built = typeof target === "string" ? target : target.import;
      if (built === undefined) continue;
      const stem = `packages/${name}/${built.replace(/^\.\/dist\//u, "src/").replace(/\.js$/u, "")}`;
      const found = [".ts", ".mts", ".tsx"].map((extension) => stem + extension).find((path) => existsSync(join(root, path)));
      if (found !== undefined) sources[subpath === "." ? manifest.name : `${manifest.name}${subpath.slice(1)}`] = found;
    }
  }
  return sources;
}

async function lint(root: string, allowances: Allowances, files: string[]): Promise<{ results: ESLint.LintResult[]; reports: Collected[] }> {
  const options = { shared: SHARED_MODULES, ...allowances, packages: packageSources(root) };
  const config: Linter.Config[] = [{
    files: ["**/*.{ts,mts,cts,tsx,js,mjs,cjs}"],
    languageOptions: { parser: typescriptEslint.parser, sourceType: "module" },
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: "off" },
    plugins: { cairn: { rules: { "powershell-choke-point": rule } } },
    rules: { "cairn/powershell-choke-point": ["error", options] },
  }];
  collected.length = 0;
  const eslint = new ESLint({ cwd: root, overrideConfigFile: true, overrideConfig: config, errorOnUnmatchedPattern: true });
  const results = await eslint.lintFiles(files);
  return { results, reports: [...collected] };
}

/** Problems the runner owns: an empty scan, a file ESLint skipped, and an allowance naming a file outside the scan. */
export function scanProblems(root: string, allowances: Allowances, files: string[], results: ESLint.LintResult[]): string[] {
  if (files.length === 0) return ["the scan found no files"];
  const problems: string[] = [];
  const linted = new Map(results.map((result) => [relative(root, result.filePath).split("\\").join("/"), result]));
  for (const file of files) {
    const result = linted.get(file);
    if (result === undefined) problems.push(`${file} was not linted`);
    else if (result.messages.some((message) => message.ruleId === null && /ignored/iu.test(message.message))) problems.push(`${file} is ignored`);
  }
  const scanned = new Set(files);
  const named = [...Object.keys(allowances.files), ...[...Object.keys(allowances.guarded), ...Object.keys(allowances.internal), ...Object.entries(allowances.barrels).flat()].map(fileOf)];
  for (const file of new Set(named)) if (!scanned.has(file)) problems.push(`${ALLOWANCES} names ${file}, which is not in the scan`);
  for (const key of Object.keys(allowances.internal)) if (allowances.guarded[key] !== undefined) problems.push(`${key} is both guarded and internal`);
  return problems;
}

const fileOf = (key: string): string => key.slice(0, key.indexOf("#"));
const sorted = <T,>(record: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(record).sort(([left], [right]) => left.localeCompare(right)));

function siteReason(sites: Collected["sites"]): string {
  const counts = new Map<string, number>();
  for (const site of sites) counts.set(`${site.what} in ${site.where}`, (counts.get(`${site.what} in ${site.where}`) ?? 0) + 1);
  return [...counts].sort(([left], [right]) => left.localeCompare(right)).map(([label, count]) => (count === 1 ? label : `${label} (${count})`)).join("; ");
}

function classifyCarrier(carrier: Collected["carriers"][number], next: Allowances): void {
  const name = carrier.key.slice(carrier.key.indexOf("#") + 1);
  if (!carrier.material && carrier.launches === undefined && !carrier.stores) {
    next.internal[carrier.key] = { reason: `${name} starts PowerShell inside and hands callers data only` };
    return;
  }
  const why = [carrier.material ? "hands out a PowerShell value" : "", carrier.launches === undefined ? "" : `a parameter ${carrier.launches}`, carrier.stores ? "stores a PowerShell value callers can reach" : ""];
  next.guarded[carrier.key] = { value: carrier.value, result: carrier.result, arguments: carrier.launches === undefined ? "data" : "launch", reason: `${name}: ${why.filter(Boolean).join("; ")}` };
}

function keepReasons(original: Allowances, next: Allowances): void {
  for (const category of ["guarded", "internal", "files"] as const) {
    for (const [key, entry] of Object.entries(next[category])) {
      const previous = original[category][key];
      if (previous !== undefined && JSON.stringify({ ...entry, reason: "" }) === JSON.stringify({ ...previous, reason: "" })) entry.reason = previous.reason;
    }
  }
}

/** The allowance file the analyzer implies, keeping the hand-written shared-module entries. */
function derive(allowances: Allowances, reports: Collected[], original = allowances, conflicts = new Set<string>()): Allowances {
  const shared = (key: string): boolean => SHARED_MODULES.includes(fileOf(key));
  const kept = (record: Record<string, Entry>): Record<string, Entry> => Object.fromEntries(Object.entries(record).filter(([key]) => shared(key)));
  const next: Allowances = { guarded: kept(allowances.guarded), internal: kept(allowances.internal), barrels: {}, files: {} };
  for (const report of reports) {
    if (report.sites.length > 0 && !SHARED_MODULES.includes(report.file)) next.files[report.file] = { count: report.sites.length, reason: siteReason(report.sites) };
    for (const pin of report.pins) if (pin.origin !== undefined) next.barrels[pin.key] = pin.origin;
    for (const carrier of report.carriers) {
      if (shared(carrier.key)) continue;
      const previous = original.guarded[carrier.key];
      if (previous !== undefined && !carrier.material && carrier.launches === undefined && !carrier.stores) {
        next.guarded[carrier.key] = previous;
        conflicts.add(carrier.key);
      } else classifyCarrier(carrier, next);
    }
  }
  keepReasons(original, next);
  return { guarded: sorted(next.guarded), internal: sorted(next.internal), barrels: sorted(next.barrels), files: sorted(next.files) };
}

export async function check(root: string, write: boolean): Promise<{ problems: string[]; output: string }> {
  const path = join(root, ALLOWANCES);
  let allowances = JSON.parse(readFileSync(path, "utf8")) as Allowances;
  const files = scopeFiles(root);
  if (write) {
    allowances = await generateAllowances(allowances, async (entries) => (await lint(root, entries, files)).reports,
      (key) => console.error(`powershell choke point: ${key}: proof says internal, file says guarded. Review classification.`));
    writeFileSync(path, `${JSON.stringify(allowances, null, 2)}\n`);
  }
  const { results } = await lint(root, allowances, files);
  const problems = scanProblems(root, allowances, files, results);
  const formatter = await new ESLint().loadFormatter("stylish");
  const output = await formatter.format(results.filter((result) => result.errorCount > 0));
  if (results.some((result) => result.errorCount > 0)) problems.push("the PowerShell choke-point rule reported errors");
  return { problems, output };
}

export async function generateAllowances(seed: Allowances, scan: (entries: Allowances) => Collected[] | Promise<Collected[]>, onConflict?: (key: string) => void): Promise<Allowances> {
  let allowances = derive(seed, []);
  const conflicts = new Set<string>();
  for (let previous = "", pass = 0; JSON.stringify(allowances) !== previous; pass += 1) {
    if (pass === 50) throw new Error("the allowance file did not settle after 50 passes");
    previous = JSON.stringify(allowances);
    conflicts.clear();
    allowances = derive(allowances, await scan(allowances), seed, conflicts);
  }
  for (const key of conflicts) onConflict?.(key);
  return allowances;
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const { problems, output } = await check(root, process.argv.includes("--write"));
  if (output.trim() !== "") console.error(output);
  for (const problem of problems) console.error(`powershell choke point: ${problem}`);
  if (problems.length > 0) process.exit(1);
  console.log(`powershell choke point: ${scopeFiles(root).length} files scanned, every PowerShell use is allowed`);
}
