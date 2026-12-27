#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, globSync, readFileSync, statSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join, posix } from "node:path";
import ts from "typescript";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { packageJob, readPackages } from "./ci-package-selection.mts";
import { REST_TEST_SHARDS } from "./ci-test-selection.mts";
import { notMeasuredReasons, rewriteLcov } from "./coverage-reports.mts";
import { isMainModule } from "./main-module.mts";

const { browserSourceRoots } = JSON.parse(readFileSync(new URL("./web-boundary-inventory.json", import.meta.url), "utf8")) as { browserSourceRoots: string[] };
const browserPackageRoots = browserSourceRoots.filter((root) => root.startsWith("packages/"));

type LineRange = { start: number; count: number };
type Coverage = Map<string, Map<number, boolean>>;
type LoadSource = (path: string) => string;

export function changedLineRanges(diff: string): Map<string, LineRange[]> {
  const changes = new Map<string, LineRange[]>();
  if (diff === "") return changes;
  const separator = diff.indexOf("\0\0");
  if (separator < 0) throw new Error("Git diff is missing its raw path list");
  const raw = diff.slice(0, separator).split("\0");
  const patches = readPatchRanges(diff.slice(separator + 2));
  let patchIndex = 0;
  for (let index = 0; index < raw.length;) {
    const header = raw[index++]?.split(" ");
    const status = header?.at(-1);
    if (!status || !/^(?:[AM]|R\d+)$/u.test(status)) throw new Error("Unexpected Git diff status");
    if (status.startsWith("R")) index++;
    const path = raw[index++];
    const ranges = patches[patchIndex++];
    if (!path || ranges === undefined) throw new Error("Git diff paths and patches do not match");
    if (!header?.[1]?.startsWith("100")) continue;
    if (ranges.length > 0) changes.set(path, ranges);
  }
  if (patchIndex !== patches.length) throw new Error("Git diff paths and patches do not match");
  return changes;
}

function readPatchRanges(patch: string): LineRange[][] {
  const patches: LineRange[][] = [];
  for (const rawLine of patch.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith("diff --git ")) patches.push([]);
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/u.exec(line);
    if (!header) continue;
    const count = Number(header[2] ?? 1);
    if (count > 0) patches.at(-1)?.push({ start: Number(header[1]), count });
  }
  return patches;
}

export function addLcov(coverage: Coverage, source: string, directory: string, loadSource?: LoadSource): void {
  let pending: Map<number, boolean> | undefined;
  let path: string | undefined;
  const parsed: Coverage = new Map();
  for (const row of source.split(/\r?\n/u)) {
    if (row.startsWith("SF:")) {
      if (pending) throw new Error("Unterminated LCOV record");
      path = row.slice(3);
      if (!isCanonicalSource(path, directory)) throw new Error("Noncanonical LCOV source path");
      pending = new Map();
    } else if (row.startsWith("DA:")) {
      if (!pending) throw new Error("LCOV line data has no source path");
      const [line, hit] = lineCoverage(row);
      pending.set(line, pending.get(line) === true || hit);
    } else if (row === "end_of_record") {
      finishRecord(parsed, path, pending, loadSource);
      pending = undefined;
    } else if (row !== "" && !/^(?:TN|FN|FNDA|FNF|FNH|BRDA|BRF|BRH|LF|LH):/u.test(row)) {
      throw new Error("Invalid LCOV record field");
    }
  }
  if (pending || ![...parsed.values()].some((lines) => lines.size)) throw new Error("LCOV has no complete line coverage report");
  for (const [file, lines] of parsed) mergeRecord(coverage, file, lines);
}

function finishRecord(coverage: Coverage, path: string | undefined, lines: Map<number, boolean> | undefined, loadSource?: LoadSource): void {
  if (!path || !lines) throw new Error("LCOV record has no source path");
  if (loadSource) {
    const lastLine = ts.createSourceFile(path, loadSource(path), ts.ScriptTarget.Latest).getLineStarts().length;
    if ([...lines.keys()].some((line) => line > lastLine)) throw new Error(`LCOV line number outside ${path}`);
  }
  mergeRecord(coverage, path, lines);
}

function isCanonicalSource(path: string, directory: string): boolean {
  return path.startsWith(`${directory}/`) && posix.normalize(path) === path && !path.includes("\\");
}

function lineCoverage(row: string): [number, boolean] {
  const [, number, hits] = /^DA:([1-9]\d*),(\d+)(?:,[^,]+)?$/u.exec(row) ?? [];
  const line = Number(number), count = Number(hits);
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(count)) throw new Error("Invalid LCOV line data");
  return [line, count > 0];
}

function mergeRecord(coverage: Coverage, path: string, lines: Map<number, boolean>): void {
  const existing = coverage.get(path);
  if (!existing) { coverage.set(path, lines); return; }
  for (const [number, hit] of lines) existing.set(number, existing.get(number) === true || hit);
}

function hasRuntimeCode(path: string, source: string): boolean {
  if (/\.d\.[cm]?ts$/u.test(path)) return false;
  let code = source;
  try {
    if (!/\.[cm]?jsx?$/u.test(path)) code = stripTypeScriptTypes(source, { mode: "strip" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") return true;
    throw new Error(`${path}: cannot determine whether source has runtime code: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const file = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, false);
  return file.statements.some((statement) => !isEmptyModuleMarker(statement));
}

function isEmptyModuleMarker(statement: ts.Statement): boolean {
  if (ts.isExportDeclaration(statement)) {
    const clause = statement.exportClause;
    return !statement.moduleSpecifier && !!clause && ts.isNamedExports(clause) && clause.elements.length === 0;
  }
  if (ts.isImportDeclaration(statement)) {
    const clause = statement.importClause;
    const bindings = clause?.namedBindings;
    return !statement.moduleSpecifier && !clause?.name && !!bindings && ts.isNamedImports(bindings) && bindings.elements.length === 0;
  }
  return false;
}

function packageDirectory(path: string): string | undefined {
  if (!/\.[cm]?[jt]sx?$/u.test(path) || /\.test\.[^/]+$/u.test(path)) return undefined;
  return /^(packages\/[^/]+)\/src\//u.exec(path)?.[1];
}

function uncoveredRangesFor(ranges: LineRange[], source: string[], record: Map<number, boolean> | undefined) {
  let coverable = 0, covered = 0;
  const uncovered: LineRange[] = [];
  for (const { start, count } of ranges) {
    for (let line = start; line < start + count; line++) {
      if (!source[line - 1]?.trim()) continue;
      const hit = record?.get(line);
      if (record && hit === undefined) continue;
      coverable++;
      if (hit === true) { covered++; continue; }
      const previous = uncovered.at(-1);
      if (previous && previous.start + previous.count === line) previous.count++;
      else uncovered.push({ start: line, count: 1 });
    }
  }
  return { coverable, covered, uncovered };
}

export function measureChangedCoverage(changes: Map<string, LineRange[]>, coverage: Coverage, loadSource: LoadSource, unmeasured: ReadonlyMap<string, string> = new Map()) {
  let coverable = 0, covered = 0, webLines = 0;
  const uncovered: { path: string; ranges: LineRange[]; missing: boolean }[] = [];
  const skipped = new Map([...unmeasured].map(([directory, reason]) => [directory, { directory, reason, lines: 0 }]));
  for (const [path, ranges] of changes) {
    const inBrowserPackage = browserPackageRoots.some((root) => path.startsWith(`${root}/`));
    if (inBrowserPackage && /\.stories\.tsx?$/u.test(path)) continue;
    // Node cannot run a component file, so it counts with the web lines; a package .ts file is measured below.
    if (path.startsWith("apps/web/src/") || (inBrowserPackage && path.endsWith(".tsx"))) {
      webLines += ranges.reduce((total, range) => total + range.count, 0);
      continue;
    }
    const directory = packageDirectory(path);
    if (!directory) continue;
    const skip = skipped.get(directory);
    if (skip) {
      skip.lines += ranges.reduce((total, range) => total + range.count, 0);
      continue;
    }
    const record = coverage.get(path);
    const source = loadSource(path);
    if (!record && !hasRuntimeCode(path, source)) continue;
    const file = uncoveredRangesFor(ranges, source.split("\n"), record);
    coverable += file.coverable;
    covered += file.covered;
    if (file.uncovered.length > 0) uncovered.push({ path, ranges: file.uncovered, missing: !record });
  }
  return { coverable, covered, webLines, uncovered, ...(skipped.size > 0 && { notMeasured: [...skipped.values()] }) };
}

function runnerCommand(kind: string, message: string, path?: string, range?: LineRange): string {
  const escape = (value: string) => value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  const properties = path && range ? ` file=${escape(path).replaceAll(",", "%2C").replaceAll(":", "%3A")},line=${range.start},endLine=${range.start + range.count - 1}` : "";
  return `::${kind}${properties}::${escape(message)}`;
}

function summaryText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replace(/[\r\n]/gu, " ");
}

function fileSummary(path: string, ranges: LineRange[]): string {
  const names = ranges.slice(0, 20).map(({ start, count }) => count === 1 ? String(start) : `${start}-${start + count - 1}`);
  return `- <code>${summaryText(path.slice(0, 320))}</code> ${names.join(", ")}${ranges.length > names.length ? ", …" : ""}`;
}

function notMeasuredSummary(packages: { directory: string; reason: string; lines: number }[] = []): string[] {
  if (packages.length === 0) return [];
  return ["", "### Not measured", "", ...packages.map(({ directory, reason, lines }) =>
    `- <code>${summaryText(directory)}</code> not measured (${lines} added or modified lines): ${summaryText(reason.slice(0, 500))}`)];
}

export function report(result: ReturnType<typeof measureChangedCoverage>, failures: string[]): void {
  const config = JSON.parse(readFileSync("ci/coverage.json", "utf8")) as { floorPercent: number; minimumCoverableLines: number };
  const percent = result.coverable ? `${(100 * result.covered / result.coverable).toFixed(1)}%` : "N/A";
  console.log(runnerCommand("notice", `Changed-line coverage: ${percent} (${result.covered}/${result.coverable})`));
  const summary = ["## Changed-line coverage", "", `**${percent}** (${result.covered}/${result.coverable} coverable lines)`,
    "", `Future coverage floor: ${config.floorPercent}%. Report only below ${config.minimumCoverableLines} coverable changed lines.`,
    "", `Web: Not measured until CAI-4414 (${result.webLines} added or modified lines).`];
  summary.push(...notMeasuredSummary(result.notMeasured));
  let annotations = 0;
  for (const missing of [true, false]) {
    const files = result.uncovered.filter((file) => file.missing === missing);
    if (files.length === 0) continue;
    const label = missing ? "No coverage record" : "Uncovered lines";
    summary.push("", `### ${label}`, "");
    for (const { path, ranges } of files.slice(0, 50)) {
      summary.push(fileSummary(path, ranges));
      for (const range of ranges.slice(0, Math.max(0, 10 - annotations))) {
        console.log(runnerCommand("warning", label, path, range));
        annotations++;
      }
    }
    if (files.length > 50) summary.push(`- ${files.length - 50} more files`);
  }
  if (failures.length) {
    summary.push("", "### Coverage input errors", "", ...failures.slice(0, 20).map((failure) => `- <code>${summaryText(failure.slice(0, 500))}</code>`));
    if (failures.length > 20) summary.push(`- ${failures.length - 20} more input errors`);
    for (const failure of failures.slice(0, 20)) console.log(runnerCommand("error", failure.slice(0, 500)));
    process.exitCode = 1;
  }
  const output = `${summary.join("\n")}\n`;
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, output);
  process.stdout.write(output);
}

function git(arguments_: string[]): string {
  return execFileSync("git", arguments_, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true });
}

export function readCoverage(directory: string, job: string, packagePath: string, coverage: Coverage, failures: string[], unmeasured = new Map<string, string>()): void {
  const present = statSync(directory, { throwIfNoEntry: false })?.isDirectory();
  const reports = present ? globSync(`coverage-build-test-${job}-*/${packagePath}/**/*.lcov`, { cwd: directory }) : [];
  const markers = present ? globSync(`coverage-build-test-${job}-*`, { cwd: directory })
    .flatMap((artifact) => notMeasuredReasons(join(directory, artifact), packagePath).map((reason) => ({ artifact, reason }))) : [];
  const found = [...reports.map((path) => path.split(/[\\/]/u)[0]!), ...markers.map((marker) => marker.artifact)];
  if (found.length === 0) failures.push(`${packagePath}: missing checked LCOV artifact`);
  // One artifact per job or shard: two that differ only in attempt would count one run's lines twice.
  const artifacts = new Set(found);
  if (new Set([...artifacts].map((name) => name.replace(/-\d+$/u, ""))).size < artifacts.size) return void failures.push(`${packagePath}: ambiguous checked LCOV artifacts`);
  const shards = Array.from({ length: REST_TEST_SHARDS }, (_, index) => globSync(`coverage-build-test-${job}-shard${index + 1}-*`, { cwd: directory }).length);
  if (found.length > 0 && shards.some((count) => count > 0) && shards.includes(0)) failures.push(`${packagePath}: a test shard has no checked LCOV artifact`);
  if (markers.length > 0) return void unmeasured.set(packagePath, [...new Set(markers.map((marker) => marker.reason))].join("; "));
  let measured = 0;
  for (const path of reports) {
    try {
      const source = readFileSync(join(directory, path), "utf8");
      const { text, records, lines } = rewriteLcov(source, packagePath, true);
      if (text !== source) throw new Error("Noncanonical LCOV source path");
      if (/-shard\d+-/u.test(path) && records === 0 && lines === 0) continue;
      measured++;
      addLcov(coverage, source, packagePath, (file) => readFileSync(file, "utf8"));
    } catch (error) { failures.push(`${path}: ${error instanceof Error ? error.message : String(error)}`); measured++; }
  }
  if (reports.length > 0 && measured === 0) failures.push(`${packagePath}: no shard's LCOV report holds any line`);
}

function main(): void {
  const { GITHUB_SHA: merge, PR_HEAD_SHA: head, COVERAGE_ARTIFACTS: artifacts, CI_SELECTIONS: selected } = process.env;
  if (!merge || !head || !/^[a-f0-9]{40}$/u.test(merge) || !/^[a-f0-9]{40}$/u.test(head) || !artifacts || !selected) throw new Error("Missing coverage CI inputs");
  const parents = git(["show", "-s", "--format=%P", merge]).trim().split(" ");
  if (parents.length !== 2 || parents[1] !== head || git(["rev-parse", "HEAD"]).trim() !== merge) throw new Error("Coverage checkout is not the PR merge commit");
  const changes = changedLineRanges(git(["diff", "--raw", "-z", "-p", "-U0", "-M", "--no-color", "--no-ext-diff", "--no-textconv", "--diff-filter=AMR", parents[0]!, merge]));
  const packages = readPackages(process.cwd());
  const required = new Set(
    (JSON.parse(selected) as { packages: string[] }[]).flatMap(({ packages }) => packages)
      .filter((name) => name !== "@cairn/web" && name !== "@cairn/journeys"),
  );
  const failures: string[] = [];
  for (const path of changes.keys()) {
    const directory = packageDirectory(path);
    if (!directory) continue;
    const owner = packages.find((entry) => entry.directory === directory);
    if (owner) required.add(owner.name);
    else failures.push(`${directory}: no workspace package owns the changed source`);
  }
  const coverage: Coverage = new Map();
  const unmeasured = new Map<string, string>();
  for (const name of required) {
    const entry = packages.find((candidate) => candidate.name === name);
    if (!entry) throw new Error(`Unknown coverage package: ${name}`);
    readCoverage(artifacts, packageJob(name), entry.directory, coverage, failures, unmeasured);
  }
  const result = measureChangedCoverage(changes, coverage, (path) => readFileSync(path, "utf8"), unmeasured);
  console.log(`Checked LCOV artifacts for ${required.size} packages. Found ${failures.length} input errors.`);
  report(result, failures);
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try { main(); }
  catch (error) {
    console.log(runnerCommand("error", error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
  await emitHelperRun("changed-line-coverage.mts", started, Number(process.exitCode ?? 0), process.env);
}
