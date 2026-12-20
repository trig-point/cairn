#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { isMainModule } from "./main-module.mts";

export type NightlyEntry = { file: string; prCheck: string; ticket?: string; platform?: "win32" };
export function parseNightlyEntries(value: unknown): NightlyEntry[] {
  if (!Array.isArray(value)) throw new Error("nightly-only.json must be an array");
  const seen = new Set<string>();
  return value.map((entry: unknown) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid nightly-only entry");
    const { file, prCheck, ticket, platform } = entry as Record<string, unknown>;
    if (Object.keys(entry).some((key) => !["file", "prCheck", "ticket", "platform"].includes(key)) || typeof file !== "string"
      || !/^(?:scripts|packages)\/(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+\.test\.mts$/u.test(file)
      || file.startsWith("packages/core/")
      || ("ticket" in entry && (typeof ticket !== "string" || !/^CAI-\d+$/u.test(ticket))) || ("platform" in entry && platform !== "win32")
      || file.split("/").some((part) => part === ".." || part === ".")
      || typeof prCheck !== "string" || prCheck.trim().length === 0 || seen.has(file)) {
      throw new Error("Invalid or duplicate nightly-only entry");
    }
    seen.add(file);
    return { file, prCheck, ...(typeof ticket === "string" ? { ticket } : {}), ...(platform === "win32" ? { platform } : {}) };
  });
}
export function readNightlyEntries(): NightlyEntry[] {
  return parseNightlyEntries(JSON.parse(readFileSync(new URL("../ci/nightly-only.json", import.meta.url), "utf8")));
}
/** A PR keeps a nightly-only file it touched; `touched` comes from `touchedNightlyFiles` in the route job. */
export function selectTestFiles(files: string[], entries: NightlyEntry[], mode: string | undefined, platform: string = process.platform,
  touched: readonly string[] = readTouchedNightlyFiles(process.env.CAIRN_TOUCHED_NIGHTLY_TESTS)): string[] {
  if (mode !== undefined && mode !== "pr" && mode !== "nightly") throw new Error(`Unknown test selection mode: ${mode}`);
  const nightlyFiles = new Set(entries.filter((entry) => (entry.platform ?? platform) === platform && !touched.includes(entry.file)).map((entry) => entry.file));
  return mode === "pr" ? files.filter((file) => !nightlyFiles.has(file)) : files;
}

export function selectTouchedNightlyEntries(entries: readonly NightlyEntry[], touched: readonly string[], platform: string): NightlyEntry[] {
  const candidates = new Map(entries.filter(entry => entry.file.startsWith("packages/") && (entry.platform ?? platform) === platform)
    .map(entry => [entry.file, entry]));
  return [...new Set(touched)].map(file => {
    const entry = candidates.get(file);
    if (entry === undefined) throw new Error(`Touched nightly-only file is not listed for ${platform}: ${file}`);
    return entry;
  });
}

export function readTouchedNightlyFiles(value: string | undefined): string[] {
  if (value === undefined || value === "") return [];
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed) || !parsed.every((file) => typeof file === "string")) throw new Error("CAIRN_TOUCHED_NIGHTLY_TESTS must be a JSON array of paths");
  return parsed;
}

export type ImportScanner = (text: string) => string[];

/** TypeScript's import scanner, loaded only when asked; the route job has no workspace install, so it names its own copy. */
export async function loadImportScanner(modulePath: string | undefined = process.env.CAIRN_SELECTOR_TYPESCRIPT): Promise<ImportScanner> {
  const specifier = modulePath === undefined || modulePath === "" ? "typescript" : pathToFileURL(modulePath).href;
  const { default: typescript } = await import(specifier) as { default: typeof import("typescript") };
  return (text) => typescript.preProcessFile(text, true, true).importedFiles.map(({ fileName }) => fileName);
}

/**
 * Directly covered source: a file the test imports by a relative specifier that resolves into its own
 * package's `src/` directory. Imports through a package name or a support file do not count.
 */
export function directlyCoveredSources(testFile: string, text: string, scanImports: ImportScanner): string[] {
  const packageSource = `${testFile.split("/").slice(0, 2).join("/")}/src/`;
  return scanImports(text)
    .filter((specifier) => specifier.startsWith("./") || specifier.startsWith("../"))
    .map((specifier) => posix.normalize(posix.join(posix.dirname(testFile), specifier)))
    .filter((path) => path.startsWith(packageSource));
}

/** Nightly-only files a diff touches through the test itself or its directly covered source; an unreadable (null) diff touches every entry. */
export function touchedNightlyFiles(paths: readonly string[] | null, entries: NightlyEntry[], readText: (file: string) => string, scanImports: ImportScanner): string[] {
  if (paths === null) return entries.map(({ file }) => file);
  if (paths.length === 0) return [];
  const changed = new Set(paths);
  return entries.filter(({ file }) => changed.has(file) || directlyCoveredSources(file, readText(file), scanImports).some((source) => changed.has(source)))
    .map(({ file }) => file);
}
export const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

export function nightlyPackageLaunches(entries: readonly NightlyEntry[], concurrency = "--test-concurrency=1") {
  const groups = new Map<string, string[]>();
  for (const { file } of entries) {
    const absolute = resolve(repositoryRoot, file);
    if (!statSync(absolute, { throwIfNoEntry: false })?.isFile()) throw new Error(`Nightly-only test file is missing: ${file}`);
    const directory = file.split("/").slice(0, 2).join("/");
    const files = groups.get(directory) ?? [];
    files.push(absolute);
    groups.set(directory, files);
  }
  return new Map([...groups].map(([directory, files]) => {
    const cwd = resolve(repositoryRoot, directory);
    const { name } = JSON.parse(readFileSync(resolve(cwd, "package.json"), "utf8")) as { name: string };
    return [name, {
      cwd, command: process.execPath, shell: false,
      args: [resolve(repositoryRoot, "scripts/run-package-tests.mts"),
        "--import", pathToFileURL(resolve(repositoryRoot, "scripts/test-process-guard.mts")).href, "--experimental-test-module-mocks",
        "--test", concurrency, "--test-reporter=spec", "--test-reporter-destination=stdout",
        `--test-reporter=${pathToFileURL(resolve(repositoryRoot, "scripts/test-file-progress.mts")).href}`, "--test-reporter-destination=stdout", ...files],
      env: { ...process.env, CAIRN_TEST_SELECTION: "nightly", npm_package_name: name },
    }];
  }));
}

export function touchedNightlyPackageLaunches(value: string | undefined) {
  return nightlyPackageLaunches(selectTouchedNightlyEntries(readNightlyEntries(), readTouchedNightlyFiles(value), process.platform));
}

function main(): void {
  const entries = readNightlyEntries();
  for (const entry of entries) {
    readFileSync(resolve(repositoryRoot, entry.file));
    process.stdout.write(`${entry.file}\n`);
  }
  if (entries.length === 0) process.stdout.write("No tests reserved for nightly.\n");
  if (process.argv.includes("--run")) {
    const selected = entries.filter(({ file, platform }) => file.startsWith("packages/") && (platform ?? process.platform) === process.platform);
    const concurrency = process.argv.find(argument => argument.startsWith("--test-concurrency="));
    for (const [name, launch] of nightlyPackageLaunches(selected, concurrency)) {
      process.stdout.write(`::group::${name} test\n`);
      const result = spawnSync(launch.command, launch.args, { cwd: launch.cwd, stdio: "inherit", env: launch.env, windowsHide: true });
      if (result.error) throw result.error; if (result.signal) throw new Error(`Nightly tests terminated by ${result.signal}`);
      process.stdout.write("::endgroup::\n"); if (result.status !== 0) process.exitCode = result.status ?? 1;
    }
  }
}
if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try { main(); } catch (error) { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; }
  await emitHelperRun("ci-nightly-selection.mts", started, Number(process.exitCode ?? 0), process.env);
}
