#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, readdirSync, readFileSync, statSync } from "node:fs";
import { posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { loadImportScanner, readNightlyEntries, touchedNightlyFiles, type ImportScanner, type NightlyEntry } from "./ci-nightly-selection.mts";
import { isMainModule } from "./main-module.mts";
export const QUEUE_BRANCH_PREFIX = "mergify/merge-queue/";
export const QUEUE_REF_PREFIX = `refs/heads/${QUEUE_BRANCH_PREFIX}`;
export const MERGE_QUEUE_SETTINGS_PATH = "ci/merge-queue.json";
export const LEFT_FOR_QUEUE = "left-for-queue";
export type CiForm = "full" | "quick" | "queue";
export type CiEvent = { eventName?: string | undefined; ref?: string | undefined; headRef?: string | undefined };
export const isQueuePush = ({ eventName, ref }: CiEvent): boolean => eventName === "push" && !!ref?.startsWith(QUEUE_REF_PREFIX) && ref.length > QUEUE_REF_PREFIX.length;
export const isQueuePullRequest = ({ eventName, headRef }: CiEvent): boolean => eventName === "pull_request" && headRef?.startsWith(QUEUE_BRANCH_PREFIX) === true;

export function ciEvent(environment = process.env): CiEvent {
  return { eventName: environment.GITHUB_EVENT_NAME, ref: environment.GITHUB_REF, headRef: environment.GITHUB_HEAD_REF };
}

type MergeQueueSettings = { quickPullRequests: boolean; quickImportedTests: boolean; mergeTogether: string[] };
const PROTECTED_QUEUE_PATHS = [".github/workflows/ci.yml", ".mergify.yml", MERGE_QUEUE_SETTINGS_PATH, "package.json"];

export function parseMergeQueueSettings(source: string): MergeQueueSettings {
  const settings: unknown = JSON.parse(source);
  if (typeof settings !== "object" || settings === null || !("quickPullRequests" in settings) || typeof settings.quickPullRequests !== "boolean"
    || !("mergeTogether" in settings) || !Array.isArray(settings.mergeTogether) || settings.mergeTogether.length === 0
    || !settings.mergeTogether.every((pattern: unknown): pattern is string => typeof pattern === "string" && pattern.length > 0)) {
    throw new Error("Merge queue settings require quickPullRequests and nonempty mergeTogether patterns");
  }
  const hasImportedSetting = "quickImportedTests" in settings;
  const quickImportedTests = hasImportedSetting ? (settings as { quickImportedTests: unknown }).quickImportedTests : false;
  if (typeof quickImportedTests !== "boolean") {
    throw new Error("Merge queue settings require quickImportedTests to be a boolean");
  }
  for (const pattern of settings.mergeTogether) {
    const matcher = new RegExp("^(?:" + pattern + ")");
    if (PROTECTED_QUEUE_PATHS.some(path => matcher.test(path))) {
      throw new Error("A mergeTogether pattern matches a protected queue path: " + pattern);
    }
  }
  return { quickPullRequests: settings.quickPullRequests, quickImportedTests, mergeTogether: settings.mergeTogether };
}

export function canShareBundle(paths: string[], settings: MergeQueueSettings): boolean {
  const matcher = new RegExp("^(?:" + settings.mergeTogether.join("|") + ")");
  return paths.every(path => matcher.test(path));
}

export function selectCiForm(event: CiEvent, variable: string | undefined, paths: string[] | null, readSettings: () => string): CiForm {
  if (isQueuePush(event)) return "queue";
  if (event.eventName === "workflow_dispatch") return "full";
  if (event.eventName !== "pull_request" || isQueuePullRequest(event)) throw new Error("Unsupported CI event or queue pull request");
  if (variable !== "on" || paths === null || paths.length === 0) return "full";
  try {
    const settings = parseMergeQueueSettings(readSettings());
    return settings.quickPullRequests && canShareBundle(paths, settings) ? "quick" : "full";
  } catch (error) {
    const detail = error instanceof SyntaxError ? "invalid JSON or path pattern" : String(error);
    process.stderr.write(`Quick CI setting unavailable, using full CI: ${detail}\n`);
    return "full";
  }
}

function readQueueSettingsAt(root: string, base: string): string {
  if (!/^[0-9a-f]{40}$/u.test(base)) throw new Error("Queue CI needs a valid comparison SHA");
  const policy = spawnSync("git", ["show", `${base}:${MERGE_QUEUE_SETTINGS_PATH}`], { cwd: root, encoding: "utf8", windowsHide: true });
  if (policy.status !== 0) throw new Error("Cannot read the merge queue settings from the comparison base");
  return policy.stdout;
}

/** Read the policy from main because the changes under test may include the policy itself. */
export function assertQueueDiff(root: string, base: string | undefined, paths: string[] | null,
  readPolicy = (sha: string) => readQueueSettingsAt(root, sha),
): void {
  if (!base || !paths?.length) throw new Error("Queue CI needs a nonempty diff against main");
  if (!canShareBundle(paths, parseMergeQueueSettings(readPolicy(base)))) {
    throw new Error("Changes outside mergeTogether require a full PR run and a direct merge");
  }
}

export const IGNORED_ROOT_DATA_FILES = ["scripts/lane-allowlist.json"];
export type WorkspacePackage = { name: string; directory: string; dependencies: string[] };
export function selectPackages(paths: string[] | null, packages: WorkspacePackage[], push = false) {
  const all = packages.map((entry) => entry.name).sort();
  const full = () => ({ mode: "full", packages: all, reason: "" });
  if (push || paths === null || paths.length === 0) return full();
  const codePaths = paths.filter((path) => !(
    path.endsWith(".md") && !path.startsWith("packages/") && !path.startsWith("apps/")
    && !path.split("/").some((part) => part.includes("fixtures"))
  ));
  if (codePaths.length === 0) return { mode: "affected", packages: [], reason: "docs-only" };
  const selected = new Set<string>();
  for (const path of codePaths) {
    if (IGNORED_ROOT_DATA_FILES.includes(path)) continue;
    const owner = [...packages].sort((left, right) => right.directory.length - left.directory.length).find((entry) => path.startsWith(`${entry.directory}/`));
    if (!owner || path.includes("fixture") || path.split("/").some((part) => /(?:config|tsconfig|toolchain)/u.test(part)) || path.endsWith("package.json")) return full();
    selected.add(owner.name);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of packages) {
      if (!selected.has(entry.name) && entry.dependencies.some((dependency) => selected.has(dependency))) {
        selected.add(entry.name);
        changed = true;
      }
    }
  }
  return { mode: "affected", packages: [...selected].sort(), reason: "" };
}

/** `touchedNightly` lists nightly-only files the diff touched; every entry is win32, so any of them needs the Windows job. */
export function selectPlatforms(paths: string[] | null, touchedNightly: readonly string[] = []): { windows: boolean; macos: boolean } {
  if (paths === null) return { windows: true, macos: true };
  return {
    windows: touchedNightly.length > 0 || paths.some((path) => /^packages\/(?:host-service|sidecar|review-store)\//u.test(path)
      || /^packages\/(?:cli|connector|herdr-client|knowledge-model|mcp|movement)\/(?:src|test)\//u.test(path)
      || /^packages\/[^/]+\/(?:src|test)\/(?:.*\/)?[^/]*windows[^/]*$/u.test(path) || [".github/workflows/ci.yml", "scripts/ci-runner.mts", "scripts/run-package-tests.mts", "scripts/test-file-junit.mts", "scripts/test-process-guard.mts", "test-support/home-variables.mts", "test-support/remove-scratch.mts", "scripts/windows-hide-allowances.json", "ci/nightly-only.json", "packages/cli/test/member-legacy-snapshots.test.mts", "packages/corpus-core/eval/judge-seats.test.ts"].includes(path)),
    macos: paths.some((path) => /^packages\/(?!journeys\/)[^/]+\/(?:src|test)\/(?:.*\/)?[^/]*(?:macos|darwin|launchd)[^/]*$/u.test(path)
      || /^packages\/host-service\/(?:src|test)\//u.test(path)
      || /^packages\/cli\/src\/(?:install-host|host-install-[^/]+|host-state-snapshot|host-gateway-add-check|install-release-link)\.ts$/u.test(path)
      || /^packages\/cli\/test\/(?!install-host-(?:admission-)?windows\.test\.mts$)(?:install-host(?:-[^/]+)?|host-install-[^/]+)\.(?:test\.)?mts$/u.test(path)
      || ["packages/cli/test/host-state-snapshot.test.mts", "packages/cli/test/host-release-application.test.mts", "packages/cli/test/host-admission-completion.test.mts"].includes(path)
      || /^packages\/(?!journeys\/)[^/]+\/.*\.plist$/u.test(path) || [".github/workflows/ci.yml", "packages/critic-harness/test/seat-launcher.test.mts", "packages/critic-harness/test/judge-subscription-seat.test.mts", "packages/cli/test/corpus-launch-mux.test.mts"].includes(path)),
  };
}

export function readPackages(root: string): WorkspacePackage[] {
  return ["packages", "apps"].flatMap((parent) => readdirSync(resolve(root, parent), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const directory = `${parent}/${entry.name}`;
      let manifest: { name: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string>; optionalDependencies?: Record<string, string>; peerDependencies?: Record<string, string> };
      try { manifest = JSON.parse(readFileSync(resolve(root, directory, "package.json"), "utf8")) as typeof manifest; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
      if (typeof manifest.name !== "string") throw new Error(`Missing package name: ${directory}`);
      return [{ name: manifest.name, directory, dependencies: Object.keys({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies }) }];
    }));
}

export function ciBase(
  root: string, event: CiEvent,
  mergeBase: (reference: string, head: string) => string | undefined = (reference, head) => {
    const result = spawnSync("git", ["merge-base", reference, head], { cwd: root, encoding: "utf8", windowsHide: true });
    return result.status === 0 ? result.stdout.trim() : undefined;
  },
): string | undefined {
  const reference = isQueuePush(event) ? "origin/main" : event.eventName === "pull_request" ? "HEAD^1" : undefined;
  const base = reference === undefined ? undefined : mergeBase(reference, "HEAD");
  return base !== undefined && /^[0-9a-f]{40}$/u.test(base) ? base : undefined;
}

export function changedPaths(root: string, eventName: string | undefined, base?: string): string[] | null {
  const comparison = base ?? (eventName === "pull_request" ? "HEAD^1" : undefined);
  if (comparison === undefined || comparison === "" || (base !== undefined && !/^[0-9a-f]{40}$/u.test(base))) return null;
  const diff = spawnSync("git", ["diff", "--no-renames", "--name-only", "-z", comparison, "HEAD", "--"], { cwd: root, encoding: "utf8", windowsHide: true });
  return !diff.error && diff.status === 0 ? diff.stdout.split("\0").filter(Boolean) : null;
}

export function packageJob(name: string): string {
  return name === "@cairn/cli" ? "cli" : name === "@cairn/sidecar" ? "sidecar" : "rest";
}
export function selectionOutputs(paths: string[] | null, selection: ReturnType<typeof selectPackages>, touchedNightly: readonly string[] | "skipped" = []): Record<string, string> {
  const platforms = selectPlatforms(paths, touchedNightly === "skipped" ? [] : touchedNightly);
  const web = selection.packages.includes("@cairn/web") || paths?.some(path => path.startsWith("packages/journeys/")) === true;
  const build = selection.packages.length > 0;
  const shards = Object.fromEntries<string>(["cli", "sidecar", "rest"].flatMap((job) => {
    const owned = { ...selection, packages: selection.packages.filter((name) => packageJob(name) === job) };
    const entries: [string, string][] = [[`selection_${job}`, JSON.stringify(owned)]];
    if (job !== "rest") entries.push([`${job}_test`, String(owned.packages.length > 0)], [`${job}_reason`, owned.packages.length > 0 ? "" : selection.reason || "not-affected"]);
    return entries;
  }));
  return { ...shards, windows: String(platforms.windows), macos: String(platforms.macos), windows_reason: platforms.windows ? "" : "platform-not-touched", macos_reason: platforms.macos ? "" : "platform-not-touched", mode: selection.mode, packages: JSON.stringify(selection.packages), docs_only: String(selection.reason === "docs-only"), web_tests: String(web), build_test: String(build), build_reason: build ? "" : selection.reason || "not-affected", web_reason: web ? "" : selection.reason || "not-affected", checks_reason: selection.reason, nightly_touched: touchedNightly === "skipped" ? "skipped" : JSON.stringify(touchedNightly) };
}

/** Fast CI names its skip (it has no TypeScript); a push touches none; an unreadable PR diff fails, since Windows selects its packages on its own. */
export async function selectNightlyTouched(eventName: string | undefined, paths: string[] | null, entries: NightlyEntry[], readText: (file: string) => string,
  environment: NodeJS.ProcessEnv = process.env, loadScanner: () => Promise<ImportScanner> = loadImportScanner): Promise<string[] | "skipped"> {
  if (environment.CAIRN_NIGHTLY_SCAN === "skip") return "skipped";
  if (eventName !== "pull_request" || paths?.length === 0) return [];
  if (paths === null) throw new Error("Cannot read the PR's Git diff, so nightly-only tests cannot be selected");
  return touchedNightlyFiles(paths, entries, readText, await loadScanner());
}

const QUICK_TEST_FILE = /\.test\.(?:[cm]?[jt]s|[jt]sx)$/u;
const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const SKIPPED_PACKAGE_DIRECTORIES = new Set(["node_modules", "dist", ".turbo", "storybook-static", "__boundary_fixtures__", "smoke"]);
const EXTENSION_CANDIDATES = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

export type ValueImportScanner = (filePath: string, text: string) => string[];
export type QuickFileSelection = { touched: string[]; added: string[]; scannedPackages: number };

/** Loads the route job's TypeScript parser on demand so route works before workspace installation. */
export async function loadValueImportScanner(modulePath: string | undefined = process.env.CAIRN_SELECTOR_TYPESCRIPT): Promise<ValueImportScanner> {
  const specifier = modulePath === undefined || modulePath === "" ? "typescript" : pathToFileURL(modulePath).href;
  const { default: typescript } = await import(specifier) as { default: typeof import("typescript") };
  const scriptKindFor = (filePath: string) => filePath.endsWith(".tsx") ? typescript.ScriptKind.TSX
    : filePath.endsWith(".jsx") ? typescript.ScriptKind.JSX
    : /\.[cm]?js$/u.test(filePath) ? typescript.ScriptKind.JS : typescript.ScriptKind.TS;
  return (filePath, text) => {
    const sourceFile = typescript.createSourceFile(filePath, text, typescript.ScriptTarget.Latest, false, scriptKindFor(filePath));
    const specifiers: string[] = [];
    const visitStatement = (node: import("typescript").Statement): void => {
      if (typescript.isImportDeclaration(node)) {
        const clause = node.importClause;
        const hasValue = clause === undefined || (!clause.isTypeOnly && (
          clause.name !== undefined || clause.namedBindings === undefined
          || typescript.isNamespaceImport(clause.namedBindings)
          || clause.namedBindings.elements.length === 0
          || clause.namedBindings.elements.some(element => !element.isTypeOnly)
        ));
        if (hasValue && typescript.isStringLiteralLike(node.moduleSpecifier)) specifiers.push(node.moduleSpecifier.text);
      } else if (typescript.isExportDeclaration(node)) {
        const clause = node.exportClause;
        const hasValue = !node.isTypeOnly && (
          clause === undefined || typescript.isNamespaceExport(clause)
          || clause.elements.some(element => !element.isTypeOnly)
        );
        if (hasValue && node.moduleSpecifier !== undefined && typescript.isStringLiteralLike(node.moduleSpecifier)) {
          specifiers.push(node.moduleSpecifier.text);
        }
      } else if (typescript.isImportEqualsDeclaration(node)) {
        if (!node.isTypeOnly && typescript.isExternalModuleReference(node.moduleReference)
          && typescript.isStringLiteralLike(node.moduleReference.expression)) {
          specifiers.push(node.moduleReference.expression.text);
        }
      }
    };
    const visitCalls = (node: import("typescript").Node): void => {
      if (typescript.isTypeNode(node)) return;
      if (typescript.isCallExpression(node)) {
        const firstArgument = node.arguments[0];
        const isLoader = node.expression.kind === typescript.SyntaxKind.ImportKeyword
          || (typescript.isIdentifier(node.expression) && node.expression.text === "require");
        if (isLoader && firstArgument !== undefined && typescript.isStringLiteralLike(firstArgument)) {
          specifiers.push(firstArgument.text);
        }
      }
      typescript.forEachChild(node, visitCalls);
    };
    for (const statement of sourceFile.statements) visitStatement(statement);
    // Skip deep AST traversal when the file cannot hold a dynamic import() or require() call.
    if (/\b(?:import|require)\s*\(/u.test(text)) typescript.forEachChild(sourceFile, visitCalls);
    return specifiers;
  };
}

function listPackageCodeFiles(root: string, directory: string): string[] {
  const files: string[] = [];
  const walk = (relativeDirectory: string): void => {
    for (const entry of readdirSync(resolve(root, relativeDirectory), { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_PACKAGE_DIRECTORIES.has(entry.name)) walk(`${relativeDirectory}/${entry.name}`);
      } else if (entry.isFile() && CODE_FILE.test(entry.name)) {
        files.push(`${relativeDirectory}/${entry.name}`);
      }
    }
  };
  walk(directory);
  return files;
}

const JS_EXTENSION_MAP = new Map<string, readonly string[]>([
  [".mjs", [".mts", ".mjs"]],
  [".cjs", [".cts", ".cjs"]],
  [".jsx", [".tsx", ".jsx"]],
  [".js", [".ts", ".tsx", ".mts", ".js", ".jsx"]],
]);

function samePackageBase(importer: string, specifier: string, packageDirectory: string): string | undefined {
  const cleaned = specifier.split(/[?#]/u)[0] ?? specifier;
  if (cleaned === "." || cleaned === ".." || cleaned.startsWith("./") || cleaned.startsWith("../")) {
    return posix.normalize(posix.join(posix.dirname(importer), cleaned));
  }
  if (packageDirectory === "apps/web" && cleaned.startsWith("@/")) {
    return posix.normalize(`apps/web/src/${cleaned.slice(2)}`);
  }
  return undefined;
}

function resolveSamePackageSpecifier(importer: string, specifier: string, packageDirectory: string, knownFiles: ReadonlySet<string>): string | undefined {
  const joined = samePackageBase(importer, specifier, packageDirectory);
  if (joined === undefined || (joined !== packageDirectory && !joined.startsWith(`${packageDirectory}/`))) return undefined;
  if (knownFiles.has(joined)) return joined;
  const jsExtension = /\.[cm]?jsx?$/u.exec(joined)?.[0];
  if (jsExtension !== undefined) {
    const stem = joined.slice(0, -jsExtension.length);
    return JS_EXTENSION_MAP.get(jsExtension)?.map(extension => `${stem}${extension}`).find(candidate => knownFiles.has(candidate));
  }
  return EXTENSION_CANDIDATES.map(extension => `${joined}${extension}`).find(candidate => knownFiles.has(candidate))
    ?? EXTENSION_CANDIDATES.map(extension => `${joined}/index${extension}`).find(candidate => knownFiles.has(candidate));
}

export function touchedQuickFiles(paths: string[], entries: NightlyEntry[], packages: WorkspacePackage[], exists: (path: string) => boolean) {
  const nightly = new Set(entries.map(({ file }) => file));
  return paths.filter(path => QUICK_TEST_FILE.test(path)
    && packages.some(({ directory }) => path.startsWith(`${directory}/`)) && !nightly.has(path) && exists(path));
}

type ImportedSearchInput = { listFiles: (directory: string) => string[]; readText: (path: string) => string; scanValueImports: ValueImportScanner };

function changedSourcesByPackage(paths: string[], packages: WorkspacePackage[]): Map<string, string[]> {
  const byLongestDirectory = [...packages].sort((left, right) => right.directory.length - left.directory.length);
  const changedByPackage = new Map<string, string[]>();
  for (const path of paths) {
    if (QUICK_TEST_FILE.test(path) || !CODE_FILE.test(path)) continue;
    const owner = byLongestDirectory.find(({ directory }) => path.startsWith(`${directory}/`));
    if (owner === undefined) continue;
    if (path.slice(owner.directory.length + 1).split("/").some(segment => SKIPPED_PACKAGE_DIRECTORIES.has(segment))) continue;
    const changed = changedByPackage.get(owner.directory) ?? [];
    changed.push(path);
    changedByPackage.set(owner.directory, changed);
  }
  return changedByPackage;
}

function reachedFilesInPackage(directory: string, changedSources: string[], imported: ImportedSearchInput): Set<string> {
  const packageFiles = imported.listFiles(directory);
  const knownFiles = new Set([...packageFiles, ...changedSources]);
  const importersByTarget = new Map<string, string[]>();
  for (const file of packageFiles) {
    for (const specifier of imported.scanValueImports(file, imported.readText(file))) {
      const target = resolveSamePackageSpecifier(file, specifier, directory, knownFiles);
      if (target === undefined || target === file) continue;
      const importers = importersByTarget.get(target) ?? [];
      importers.push(file);
      importersByTarget.set(target, importers);
    }
  }
  const reached = new Set<string>(changedSources);
  const queue = [...changedSources];
  for (let index = 0; index < queue.length; index += 1) {
    for (const importer of importersByTarget.get(queue[index]!) ?? []) {
      if (reached.has(importer)) continue;
      reached.add(importer);
      queue.push(importer);
    }
  }
  return reached;
}

export function selectQuickFiles(
  paths: string[],
  entries: NightlyEntry[],
  packages: WorkspacePackage[],
  exists: (path: string) => boolean,
  imported?: ImportedSearchInput,
): QuickFileSelection {
  const touched = touchedQuickFiles(paths, entries, packages, exists);
  if (imported === undefined) return { touched, added: [], scannedPackages: 0 };
  const changedByPackage = changedSourcesByPackage(paths, packages);
  const nightly = new Set(entries.map(({ file }) => file));
  const touchedSet = new Set(touched);
  const added = new Set<string>();
  for (const [directory, changedSources] of changedByPackage) {
    for (const file of reachedFilesInPackage(directory, changedSources, imported)) {
      if (QUICK_TEST_FILE.test(file) && !touchedSet.has(file) && !nightly.has(file) && exists(file)) added.add(file);
    }
  }
  return { touched, added: [...added].sort(), scannedPackages: changedByPackage.size };
}

export async function routedSelection(root: string, environment = process.env): Promise<Record<string, string>> {
  const event = ciEvent(environment);
  const base = ciBase(root, event);
  const paths = changedPaths(root, undefined, base);
  let quickImportedTests = false;
  const settings = () => {
    const headSettings = parseMergeQueueSettings(readFileSync(resolve(root, MERGE_QUEUE_SETTINGS_PATH), "utf8"));
    quickImportedTests = headSettings.quickImportedTests;
    if (!base) throw new Error("Cannot read the quick CI policy without a comparison base");
    const baseSettings = parseMergeQueueSettings(readQueueSettingsAt(root, base));
    return JSON.stringify({ ...baseSettings, quickPullRequests: headSettings.quickPullRequests, quickImportedTests });
  };
  const form = selectCiForm(event, environment.MERGE_QUEUE, paths, settings);
  if (form === "queue") assertQueueDiff(root, base, paths);
  const compared = event.eventName === "pull_request" || form === "queue";
  const packages = readPackages(root);
  const entries = readNightlyEntries();
  const read = (file: string) => readFileSync(resolve(root, file), "utf8");
  const nightly = compared ? await selectNightlyTouched("pull_request", paths, entries, read, environment) : [];
  if (nightly === "skipped" && form === "queue") throw new Error("Queue CI requires the nightly-only test selection");
  const selection = selectPackages(paths, packages);
  const outputs: Record<string, string> = { ...selectionOutputs(paths, selection, nightly), form, base: base ?? "" };
  if (form !== "quick") return outputs;
  const fileExists = (path: string) => statSync(resolve(root, path), { throwIfNoEntry: false })?.isFile() === true;
  const searchStarted = performance.now();
  const quickFiles = selectQuickFiles(paths!, entries, packages, fileExists, quickImportedTests ? {
    listFiles: directory => listPackageCodeFiles(root, directory),
    readText: read,
    scanValueImports: await loadValueImportScanner(environment.CAIRN_SELECTOR_TYPESCRIPT),
  } : undefined);
  if (quickImportedTests) {
    const elapsedMs = Math.round(performance.now() - searchStarted);
    process.stderr.write(`Quick imported test search: ${quickFiles.added.length} added across ${quickFiles.scannedPackages} packages in ${elapsedMs}ms\n`);
  }
  const serializedFiles = quickFiles.added.length === 0 ? quickFiles.touched : { touched: quickFiles.touched, added: quickFiles.added };
  const deferredReason = (selected: string | undefined, reason?: string) => selected === "true" ? LEFT_FOR_QUEUE : reason || "not-affected";
  return {
    ...outputs, quick_selection: JSON.stringify(selection), quick_files: JSON.stringify(serializedFiles),
    cli_reason: deferredReason(outputs.cli_test, outputs.cli_reason),
    sidecar_reason: deferredReason(outputs.sidecar_test, outputs.sidecar_reason),
    build_reason: deferredReason(outputs.build_test, outputs.build_reason),
    web_reason: deferredReason(outputs.web_tests, outputs.web_reason),
    windows_reason: deferredReason(outputs.windows), macos_reason: deferredReason(outputs.macos),
    storybook_reason: LEFT_FOR_QUEUE, coverage_reason: LEFT_FOR_QUEUE,
  };
}

async function main() {
  const root = process.cwd();
  const legacySelection = async () => {
    const paths = changedPaths(root, process.env.GITHUB_EVENT_NAME);
    const selection = selectPackages(paths, readPackages(root), process.env.GITHUB_EVENT_NAME === "push");
    const touched = await selectNightlyTouched(process.env.GITHUB_EVENT_NAME, paths, readNightlyEntries(), (file) => readFileSync(resolve(root, file), "utf8"));
    return selectionOutputs(paths, selection, touched);
  };
  const outputs = await (process.argv.includes("--merge-queue") ? routedSelection(root) : legacySelection());
  const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value}`).join("\n") + "\n";
  process.stdout.write(lines);
  if (!process.env.GITHUB_OUTPUT) throw new Error("GITHUB_OUTPUT is required");
  appendFileSync(process.env.GITHUB_OUTPUT, lines);
}
if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try { await main(); }
  catch (error) { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; }
  finally { await emitHelperRun("ci-package-selection.mts", started, Number(process.exitCode ?? 0), process.env); }
}
