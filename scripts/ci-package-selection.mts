#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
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

type MergeQueueSettings = { quickPullRequests: boolean; mergeTogether: string[] };
const PROTECTED_QUEUE_PATHS = [".github/workflows/ci.yml", ".mergify.yml", MERGE_QUEUE_SETTINGS_PATH, "package.json"];

export function parseMergeQueueSettings(source: string): MergeQueueSettings {
  const settings: unknown = JSON.parse(source);
  if (typeof settings !== "object" || settings === null || !("quickPullRequests" in settings) || typeof settings.quickPullRequests !== "boolean"
    || !("mergeTogether" in settings) || !Array.isArray(settings.mergeTogether) || settings.mergeTogether.length === 0
    || !settings.mergeTogether.every((pattern: unknown): pattern is string => typeof pattern === "string" && pattern.length > 0)) {
    throw new Error("Merge queue settings require quickPullRequests and nonempty mergeTogether patterns");
  }
  for (const pattern of settings.mergeTogether) {
    const matcher = new RegExp("^(?:" + pattern + ")");
    if (PROTECTED_QUEUE_PATHS.some(path => matcher.test(path))) {
      throw new Error("A mergeTogether pattern matches a protected queue path: " + pattern);
    }
  }
  return { quickPullRequests: settings.quickPullRequests, mergeTogether: settings.mergeTogether };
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

export async function checkChangedKeels(paths: readonly string[], read: (path: string) => string | undefined): Promise<void> {
  const plans = paths.filter((path) => /^openspec\/changes\/(?!archive\/)[^/]+\/tasks\.md$/u.test(path));
  if (plans.length === 0) return;
  const { readKeel } = await import("../packages/contract/src/keel.ts");
  for (const path of plans) {
    const document = read(path);
    if (document === undefined) continue;
    const result = readKeel(document, null);
    if (result.status !== "read") {
      throw new Error(`${path}: keel ${result.status === "rejected" ? `${result.reason}: ${result.detail}` : result.status}`);
    }
  }
}

export async function checkCiKeels(root: string, environment = process.env): Promise<void> {
  const event = ciEvent(environment);
  if (event.eventName !== "pull_request" && !isQueuePush(event)) return;
  const base = ciBase(root, event);
  const paths = base === undefined ? null : changedPaths(root, undefined, base);
  if (paths === null) throw new Error("Cannot read the CI diff for keel checks");
  await checkChangedKeels(paths, (path) => {
    const file = resolve(root, path);
    if (statSync(file, { throwIfNoEntry: false }) === undefined) return undefined;
    return readFileSync(file, "utf8");
  });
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

export function touchedQuickFiles(paths: string[], entries: NightlyEntry[], packages: WorkspacePackage[], exists: (path: string) => boolean) {
  const nightly = new Set(entries.map(({ file }) => file));
  return paths.filter(path => /\.test\.(?:[cm]?[jt]s|[jt]sx)$/u.test(path)
    && packages.some(({ directory }) => path.startsWith(`${directory}/`)) && !nightly.has(path) && exists(path));
}

export async function routedSelection(root: string, environment = process.env): Promise<Record<string, string>> {
  const event = ciEvent(environment);
  const base = ciBase(root, event);
  const paths = changedPaths(root, undefined, base);
  const settings = () => {
    const { quickPullRequests } = parseMergeQueueSettings(readFileSync(resolve(root, MERGE_QUEUE_SETTINGS_PATH), "utf8"));
    if (!base) throw new Error("Cannot read the quick CI policy without a comparison base");
    return JSON.stringify({ ...parseMergeQueueSettings(readQueueSettingsAt(root, base)), quickPullRequests });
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
  const files = touchedQuickFiles(paths!, entries, packages, path => statSync(resolve(root, path), { throwIfNoEntry: false })?.isFile() === true);
  const deferredReason = (selected: string | undefined, reason?: string) => selected === "true" ? LEFT_FOR_QUEUE : reason || "not-affected";
  return {
    ...outputs, quick_selection: JSON.stringify(selection), quick_files: JSON.stringify(files),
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
