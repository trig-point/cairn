#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, chmod, lstat, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { resolveModelSettingsPaths, resolveCorpusRelaySocketPath, resolveSpawnRelaySocketPath, resolveSelfRevokeSocketPath } from "@cairn/contract/config";
import { readReceipt, receiptPath } from "@cairn/contract/install-receipt";
import { readRevokeEvidence } from "./install-revoke-evidence.mts";
import { isInstallMachine, parseReceiptJson, writeReceiptFile, type StageResult } from "./install-stage-receipts.mts";
import { INSTALL_NOT_STARTED, isSafeAccessCode } from "./install-helper-diagnostic.mts";
import { installErrorSummary, type BootstrapFailure } from "./install-macos-error-line.mts";
import { InstallerDidNotStart, installStartMarker, launchInstaller, type InstallerLaunch } from "./processes.mts";
import { pairRevokeConfirmed, ProductAgentCheckError, recordProductBrowser, recordProductStep } from "../../../ci/installed-product.mts";
import { requireProductAgents } from "../../../ci/installed-product-agents.mts";
import { record } from "../../../ci/outside-read.mts";
import { LEFTOVER_UNRESOLVED, LEFTOVER_UNRESOLVED_EXIT, CAPTURE_STAGES, recoverCaptureDns } from "./install-macos-capture.mts";
import { GITHUB_TOKEN_VARIABLES, requireNoGitHubLogin } from "./no-github-login.mts";
import { CHECK_STAGES, cairnKeyPaths, changedOwnedFiles, collectFailures, existingPaths, keychainInventory, keychainLabels, launchdInventory, macInventoryProbes, macRunning, plantOwnedFiles, runUninstallChecks, unnamedKeys, type Planted } from "./install-inventory.mts";
import { AccessApi, type AccessRecord, AccessFailure, browserCaseResults, hasInstalledAccess, installedBrowserCommand, installedOutputDirectory, journeyWords, laneRowLines, clearReplicaAccessPolicies, prepareInstalledAccess, probeInstalledAccess, probeInstalledAccessHealth, recoverInstalledAccess, safeAccessError } from "./install-access.mts";
import { browserFailureEvidence, confirmedInstallCommit, journeyLogName, machineCheckLogName, prepareRunAnswers } from "./install-run-files.mts";
import { DAY_KEY_FILE, dayFile, dayOutcome, oneComputerAccount } from "./one-computer.mts";
import { claudeStatePath } from "./stand-in-model.mts";
import { commandEnd, redactStageError, fetchPublished, publishedBuild, publishedCli } from "./install-download.mts";
import { harnessRoot, isEntry } from "./driver-entry.mts";
import { proveCorpusRestore, RESTORE_CEILING_MS } from "./install-corpus-restore.mts";
import { proveSwapRecovery, recoverSwapAtStageEntry, withStageRecovery, withSwappedSidecar, type SwapOptions } from "./install-sidecar-swap.mts";
import { PRELOAD_SOURCE, RED_CONTROL_LINE, fixtureIdentity, preloadEnvironment, startFixtureProxy, type FixtureProxy } from "./install-fixture-identity.mts";
import { pathToFileURL } from "node:url";
import type { approveMember } from "./install-member.mts";
import { previousReleaseMode, savePreviousReceipt, uninstallEntry, type PreviousInstall } from "./install-previous-release.mts";

import type { MacInputs as Inputs } from "./install-inputs.mts";
type Archive = { volume: string; files: string[]; sha256: string; bytes: number; image: string };
type SignIns = { files: Record<string, string>; keys: string[] };
type State = { run: string; runner: string; home: string; uid: number; planted?: Planted; keysBefore: string[]; signInsBefore?: SignIns; inputs: Inputs; archives: Archive[]; nodeId: string; bootstrapLog?: string; signInsSaved: boolean; installStarted: boolean; uninstallLog?: string; previous?: PreviousInstall; outcomes: Record<string, string> } & RunEvidence;
const home = homedir();
const stateDirectory = join(home, ".local", "state", "cairn-nightly-macos");
const statePath = join(stateDirectory, "state.json");
const UNINSTALL_DONE = ["Cairn uninstall completed.", "Nothing to remove.", "Nothing else to remove; remove the items above by hand."];

function required(name: string, environment = process.env): string {
  const value = environment[name];
  if (!value?.trim()) throw new Error(`Infrastructure skip: missing ${name}`);
  return value;
}

export function macStageReceipts() {
  const { CAIRN_INSTALL_RECEIPT_DIR: directory, CAIRN_INSTALL_RECEIPT_MACHINE: selection } = process.env;
  if (!directory || !selection) return undefined;
  const machine = parseReceiptJson(selection);
  if (!isInstallMachine(machine) || machine.platform !== "macos") throw new Error("Invalid Mac install receipt identity");
  return (stage: StageResult) => writeReceiptFile(directory, `${stage.stage}.json`, { ...machine, ...stage });
}

const guestRun = () => process.env.CAIRN_MACOS_GUEST === "1";
export const installedAgents = (): ("claude" | "codex")[] => process.env.CAIRN_INSTALLED_AGENT === undefined ? ["claude", "codex"] : [process.env.CAIRN_INSTALLED_AGENT as "claude" | "codex"];

async function command(program: string, args: string[], input?: string, cwd?: string, timeout = 3_600_000): Promise<{ code: number; stdout: string; output: string }> {
  const child = spawn(program, args, { cwd, stdio: ["pipe", "pipe", "pipe"], signal: AbortSignal.timeout(timeout), windowsHide: true });
  const ended = commandEnd(child);
  child.stdin.end(input);
  const { code, signal, stdout, output } = await ended;
  if (code === null || signal !== null) throw new Error(`${program} did not finish`);
  return { code, stdout, output };
}

async function checked(program: string, args: string[], input?: string, cwd?: string): Promise<string> {
  const result = await command(program, args, input, cwd);
  if (result.code !== 0) throw new Error(`${program} exited ${result.code}; output withheld to protect sign-ins`);
  return result.output;
}

/** Only `[timing]` lines are read; every other bootstrap log line can carry private output. */
function timingRows(log: string) {
  return log.split(/\r?\n/u).flatMap(line => {
    const match = /^\[timing\] (\S+) exit=(\S+) ms=(\d+) (.+)$/u.exec(line);
    return match === null ? [] : [{ started: match[1]!, exit: match[2]!, milliseconds: Number(match[3]), label: match[4]!.replaceAll("|", "\\|") }];
  });
}

/** The setup rows as plain job-log lines, because GitHub has no API for step summaries. */
function setupTableLines(log: string): string[] {
  return timingRows(log).filter(row => row.label.startsWith("setup ")).map(row => `[setup-table] ${row.label} exit=${row.exit} ms=${row.milliseconds}`);
}

function bootstrapTimingTable(log: string, elapsedMs: number): string {
  const parsed = timingRows(log).sort((left, right) => right.milliseconds - left.milliseconds);
  const seconds = (milliseconds: number) => (milliseconds / 1000).toFixed(1);
  const table = (heading: string, rows: typeof parsed, total: string, summed = rows) => `\n| ${heading} | Exit | Seconds | Started (UTC) |\n| --- | --- | --- | --- |\n${rows.map(row => `| ${row.label} | ${row.exit} | ${seconds(row.milliseconds)} | ${row.started} |\n`).join("")}| ${total} | | ${seconds(summed.reduce((sum, row) => sum + row.milliseconds, 0))} | |\n`;
  const [steps, rows] = [parsed.filter(row => row.label.startsWith("setup ")), parsed.filter(row => !row.label.startsWith("setup "))]; // Setup's own row already holds its steps' time.
  const wholeSteps = steps.filter(row => !row.label.includes(": ")); // A "setup <step>: <phase>" row is already inside its step's row.
  return `${table("Command or stage", rows, `Total of ${rows.length} rows`)}\nBootstrap process: ${seconds(elapsedMs)} s\n${steps.length === 0 ? "" : table("Setup step", steps, `Total of ${wholeSteps.length} setup steps`, wholeSteps)}`;
}

export function installBootstrapArguments(environment = process.env, previous?: PreviousInstall): string[] {
  if (previousReleaseMode(environment) && !previous) throw new Error("Previous release is not chosen");
  const build = previous?.release.commit ?? environment.CAIRN_INSTALL_BUILD, downloads = environment.CAIRN_INSTALL_DOWNLOADS;
  if (!build || !/^[a-f0-9]{40}$/u.test(build)) throw new Error("Published install build is missing or invalid");
  if (!downloads) throw new Error("Public install downloads URL is missing");
  return ["--ref", build, "--downloads", downloads];
}

export function bootstrapEnvironment(args: readonly string[], environment = process.env): NodeJS.ProcessEnv {
  const child = { ...environment };
  if (args.includes("--downloads")) {
    for (const name of Object.keys(child)) {
      if ([...GITHUB_TOKEN_VARIABLES, "CAIRN_BOOTSTRAP_TOKEN"].includes(name.toUpperCase())) delete child[name];
    }
  }
  return child;
}

type BootstrapOptions = InstallerLaunch & { recordLog?: (path: string) => void; recordExit?: (code: number | null) => void; protectedOutput?: boolean };

export async function privateBootstrap(program: string, args: string[], directory: string, cwd: string, summary: string | undefined,
  options: BootstrapOptions = {}): Promise<string> {
  const path = join(directory, `bootstrap-${randomUUID()}.log`);
  options.recordLog?.(path);
  const output = await open(path, "wx", 0o600);
  const started = Date.now();
  // Everything this step did before the bootstrap started, from its own process start, so the table covers the whole step.
  const harness = `[timing] ${new Date(performance.timeOrigin).toISOString()} exit=0 ms=${Math.round(started - performance.timeOrigin)} harness before bootstrap`;
  const result = await launchInstaller(program, args, cwd, bootstrapEnvironment(args), output.fd, options)
    .then(code => ({ code }), (error: unknown) => ({ error }));
  const code = "code" in result ? result.code : null;
  const message = `Bootstrap output: ${path}; exit code: ${code}`;
  const outcome = "code" in result ? message : result.error instanceof InstallerDidNotStart ? "Installer did not start." : "";
  try {
    await output.close();
    if (summary !== undefined) {
      const bootstrapLog = await readFile(path, "utf8");
      const timing = bootstrapTimingTable(`${harness}\n${bootstrapLog}`, Date.now() - started);
      await appendFile(summary, outcome ? `${timing}${outcome}\n` : timing);
      for (const line of setupTableLines(bootstrapLog)) console.log(line);
      if ("code" in result) console.log(message);
    }
  } catch (error) {
    if (code === 0) throw error;
    console.error("Bootstrap log or summary could not be finalized");
  }
  if ("error" in result) throw result.error;
  options.recordExit?.(code);
  if (code === 3) {
    if (options.protectedOutput) throw new AccessFailure("ACCESS_INSTALL_FAILED");
    const instruction = (await readFile(path, "utf8")).split(/\r?\n/u).filter(line => /^[a-z][a-z0-9-]*: /u.test(line)).at(-1);
    throw new Error(`${message}; ${instruction?.replace(/[A-Za-z0-9+/_=-]{32,}/gu, "[REDACTED]") ?? "Setup instruction missing"}`);
  }
  if (code !== 0) throw new Error(message);
  return readFile(path, "utf8");
}

export const EVIDENCE = { setupLog: "install-bootstrap.log", reinstallLog: "reinstall-bootstrap.log", stepTimes: "step-times.md", services: "services.txt", processes: "processes.txt", errors: "collection-errors.txt", defender: "defender.txt" } as const;
export type StageTime = { started: string; ms: number; exit: number; cause?: string };
export type RunEvidence = { stageTimes?: Record<string, StageTime>; bootstrapLogs?: Record<string, string> };

/** Problems that make a bundle unusable; any other missing file is named in the bundle's own error list. */
export function missingEvidence(names: readonly string[], installStarted: boolean): string[] {
  if (names.length === 0) return ["the evidence bundle is empty"];
  return [EVIDENCE.stepTimes, EVIDENCE.errors, ...(installStarted ? [EVIDENCE.setupLog] : [])].filter(name => !names.includes(name)).map(name => `${name} is missing`);
}

/** Harness stages, then each log's `[timing]` rows in run order; a non-zero row carries the lines it printed. Only the stage that stopped the run is called failed. */
function stepTimesReport(stages: Record<string, StageTime>, logs: { name: string; text: string }[]): string {
  const seconds = (milliseconds: number) => (milliseconds / 1000).toFixed(1);
  const parts = ["# Step times\n\n| Harness step | Exit | Seconds | Started (UTC) |\n| --- | --- | --- | --- |\n",
    ...Object.entries(stages).map(([name, time]) => `| ${name} | ${time.exit} | ${seconds(time.ms)} | ${time.started} |\n`),
    ...Object.entries(stages).filter(([, time]) => time.cause !== undefined).map(([name, time]) => `\nHarness step ${name} failed: ${time.cause}\n`)];
  for (const log of logs) {
    const lines = log.text.split(/\r?\n/u), rows = lines.flatMap((line, index) => timingRows(line).map(row => ({ ...row, index, line })));
    parts.push(`\n## ${log.name}\n\nRows from setup are setup's own steps (\`cairn setup\` run by the bootstrap); rows from bootstrap are the commands the bootstrap ran.\n\n| Command or setup step | From | Exit | Seconds | Started (UTC) |\n| --- | --- | --- | --- | --- |\n`,
      ...rows.map(row => `| ${row.label} | ${row.label.startsWith("setup ") ? "setup" : "bootstrap"} | ${row.exit} | ${seconds(row.milliseconds)} | ${row.started} |\n`));
    rows.forEach((row, position) => {
      if (row.exit === "0") return;
      let first = position; // Setup prints a step's cause before that step's own ": read-back" row.
      while (first > 0 && rows[first - 1]!.label.startsWith(`${row.label}: `)) first--;
      const before = lines.slice((rows[first - 1]?.index ?? -1) + 1, row.index).slice(-40), after = lines.slice(row.index + 1, rows[position + 1]?.index ?? lines.length).slice(0, 10);
      parts.push(`\n### Non-zero exit: ${row.label} (exit ${row.exit}, ${seconds(row.milliseconds)} s)\n\n\`\`\`text\n${[...before, row.line, ...after].join("\n")}\n\`\`\`\n`);
    });
  }
  return parts.join("");
}

/** Writes the run's evidence files and copies `files` (bundle name to path) byte for byte; one that cannot be collected is named in collection-errors.txt instead of failing the step. */
export async function writeRunEvidence(folder: string, run: RunEvidence | undefined, probes: Record<string, () => Promise<string>>, files: Record<string, string> = {}): Promise<void> {
  const errors: string[] = [], logs: { name: string; text: string }[] = [];
  const reason = (error: unknown) => (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : "unknown error");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  if (run === undefined) errors.push("run state: unreadable or absent, so no log or stage time was recorded");
  for (const [stage, name] of [["install", EVIDENCE.setupLog], ["reinstall", EVIDENCE.reinstallLog]] as const) {
    const path = run?.bootstrapLogs?.[stage];
    if (path === undefined) { if (run?.stageTimes?.[stage] !== undefined) errors.push(`${name}: the ${stage} stage recorded no bootstrap log`); continue; }
    try { const text = await readFile(path, "utf8"); await writeFile(join(folder, name), text, { mode: 0o600 }); logs.push({ name, text }); }
    catch (error) { errors.push(`${name}: ${reason(error)} at ${path}`); }
  }
  await writeFile(join(folder, EVIDENCE.stepTimes), stepTimesReport(run?.stageTimes ?? {}, logs), { mode: 0o600 });
  for (const [name, probe] of Object.entries(probes)) {
    try { await writeFile(join(folder, name), await probe(), { mode: 0o600 }); } catch (error) { errors.push(`${name}: ${reason(error)}`); }
  }
  for (const [name, path] of Object.entries(files)) {
    try { await writeFile(join(folder, name), await readFile(path), { mode: 0o600 }); } catch (error) { errors.push(`${name}: ${reason(error)} at ${path}`); }
  }
  await writeFile(join(folder, EVIDENCE.errors), errors.length === 0 ? "none\n" : `${errors.join("\n")}\n`, { mode: 0o600 });
}

/** Records a stage's time and, for the install stages, which bootstrap log it wrote, since reinstall replaces bootstrapLog. */
export function recordStage(state: { stageTimes?: Record<string, StageTime>; bootstrapLogs?: Record<string, string>; bootstrapLog?: string }, stage: string, started: number, failure?: { error: unknown }): void {
  const cause = failure === undefined ? undefined : failure.error instanceof AccessFailure ? safeAccessError(failure.error) : failure.error instanceof Error ? failure.error.message : String(failure.error);
  (state.stageTimes ??= {})[stage] = { started: new Date(started).toISOString(), ms: Date.now() - started, exit: failure === undefined ? 0 : 1, ...(cause === undefined ? {} : { cause: cause.slice(0, 2000) }) };
  const log = state.bootstrapLog; // A reinstall that failed before its bootstrap still holds the install's path.
  if (log !== undefined && (stage === "install" || (stage === "reinstall" && log !== state.bootstrapLogs?.install))) (state.bootstrapLogs ??= {})[stage] = log;
}

export function replicaRunDirectory(accountHome: string, run: string): string { return join(accountHome, ".local/state/cairn-nightly-macos", `r${BigInt(run.split("-")[0]!).toString(36)}-${run.split("-")[1]}`); }

export function checkReplicaSocketPaths(directory: string): void {
  const sockets = ["config/herdr/herdr-client.sock", "state/herdr/herdr-client.sock", "config/herdr/herdr.sock", "state/herdr/herdr.sock",
    "state/cairn/corpus-relay.sock", "state/cairn/spawn-relay.sock", "state/cairn/self-revoke.sock"];
  const connector = join(directory, "state/cairn/connector");
  const paths = [...sockets.map(path => join(directory, path)), resolveModelSettingsPaths(connector, { HOME: directory }, "darwin").resetSocketPath,
    resolveCorpusRelaySocketPath(connector, "darwin"), resolveSpawnRelaySocketPath(connector, "darwin"), resolveSelfRevokeSocketPath(connector, "darwin")];
  const longest = paths.sort((left, right) => Buffer.byteLength(right) - Buffer.byteLength(left))[0]!;
  const bytes = Buffer.byteLength(longest);
  if (bytes >= 104) throw new Error(`macOS socket path is ${bytes} bytes (limit: less than 104 including space for NUL): ${longest}. Use a shorter run directory`);
}

function runDirectory(state: State): string { return replicaRunDirectory(home, state.run); }

async function runInputs(state: State): Promise<void> {
  const directory = runDirectory(state);
  await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
  await mkdir(directory, { mode: 0o700 });
  if (previousReleaseMode()) {
    state.previous = JSON.parse(required("CAIRN_PREVIOUS_INSTALL")) as PreviousInstall;
    await privateJson(statePath, state);
    await savePreviousReceipt(stateDirectory, state.previous);
  }
  const answersFile = await prepareRunAnswers(state.inputs.answersFile, directory);
  state.inputs = { ...state.inputs, answersFile: await prepareInstalledAccess(stateDirectory, "macos", state.run, answersFile, state.inputs.cloudflareTokenFile!, process.env.CAIRN_MAC_CAPTURE === "1" ? recoverCaptureDns : undefined) };
  await privateJson(statePath, state);
}

export async function clearReplicaState(directory: string, archives: Archive[]): Promise<void> {
  if (hasInstalledAccess(directory)) await rm(join(directory, "access"), { recursive: true });
  // Private bootstrap logs survive cleanup for diagnosis on the installing runner.
  for (const name of ["state.json", ...archives.flatMap(archive => [`${archive.volume}.tar`, `${archive.volume}.readback.tar`])]) await rm(join(directory, name), { force: true });
}

async function privateJson(path: string, value: unknown, flush = false): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx", flush });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch((cause: unknown) => {
      throw new AggregateError([error, cause], "State write and temporary file cleanup failed");
    });
    throw error;
  }
}

export { parseReplicaInputs } from "./install-inputs.mts";
import { parseReplicaInputs } from "./install-inputs.mts";

async function privateInput(path: string, name: string): Promise<void> {
  let info;
  try { info = await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`Infrastructure skip: missing ${name} (${path})`); throw error; }
  if (!isAbsolute(path) || !info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 || info.uid !== userInfo().uid) throw new Error(`${name} must be a private runner-owned file`);
}

async function readInputs(): Promise<Inputs> {
  const path = required("CAIRN_REPLICA_INPUT");
  await privateInput(path, "CAIRN_MACOS_REPLICA_INPUT");
  const input = parseReplicaInputs(JSON.parse(await readFile(path, "utf8")));
  input.cloudflareTokenFile ??= required("NIGHTLY_M1_CLOUDFLARE_TOKEN_FILE");
  await privateInput(input.answersFile, "NIGHTLY_M1_SETUP_ANSWERS");
  await privateInput(input.cloudflareTokenFile, "NIGHTLY_M1_CLOUDFLARE_TOKEN_FILE");
  return input;
}

const gitHubHostsFile = () => join(process.env.GH_CONFIG_DIR ?? join(home, ".config", "gh"), "hosts.yml");

async function signIns(): Promise<SignIns> {
  const files = await existingPaths([".codex/auth.json", ".cloudflared/cert.pem"].map(path => join(home, path)));
  return { files: Object.fromEntries(files.map(path => [relative(home, path), "present"])), keys: keychainInventory(await checked("/usr/bin/security", ["dump-keychain"]), /Claude Code-credentials/iu) };
}

async function loadState(): Promise<State> {
  const state = JSON.parse(await readFile(statePath, "utf8")) as State;
  const run = `${required("GITHUB_RUN_ID")}-${required("GITHUB_RUN_ATTEMPT")}`;
  if (state.run !== run || state.runner !== required("RUNNER_NAME") || state.home !== home || state.uid !== userInfo().uid) throw new Error("Replica cleanup must run on the installing runner and account");
  return state;
}

export async function macInstallStarted(): Promise<boolean> {
  try { return (await loadState()).installStarted === true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function runMacCleanupStages(started: () => Promise<boolean>, run: (stage: string) => Promise<void>): Promise<unknown[]> {
  let installStarted = false;
  return collectFailures([
    async () => { installStarted = await started(); },
    async () => { if (installStarted) await run("uninstall"); },
    async () => { if (installStarted) await run("verify"); },
    () => run("restore"),
    () => run("summary"),
  ]);
}

export async function clearStaleReplicaState(directory: string, currentRun: string, api: () => Promise<AccessApi>, report: (message: string) => Promise<void>): Promise<void> {
  const state = JSON.parse(await readFile(join(directory, "state.json"), "utf8")) as State | null;
  if (state === null || typeof state !== "object" || Array.isArray(state) || typeof state.run !== "string" || !/^[1-9][0-9]*-[1-9][0-9]*$/u.test(state.run)
    || !Array.isArray(state.archives) || !state.archives.every(archive => archive !== null && typeof archive === "object" && ["teamclaude-data", "codex-lb-data"].includes(archive.volume))) throw new Error("Malformed stale replica record");
  if (state.run === currentRun) throw new Error("Infrastructure skip: incomplete replica cleanup");
  if (state.home !== home || state.uid !== userInfo().uid || state.runner !== required("RUNNER_NAME")) throw new Error("Stale replica record does not belong to this runner and account");
  if (state.archives.length > 0 && state.outcomes?.restore !== "success") throw new Error(`Stale sign-in archive needs restore: ${state.archives.map(archive => archive.volume).join(", ")}`);
  if (hasInstalledAccess(directory)) {
    const record = JSON.parse(await readFile(join(directory, "access", "intent.json"), "utf8")) as AccessRecord;
    if (record.run !== state.run || record.replica !== "macos" || !/^[a-f0-9]{32}$/u.test(record.accountId) || !Array.isArray(record.hosts) || record.hosts.length === 0 || !record.hosts.every(host => typeof host === "string" && host.length > 0)) throw new Error("Unreadable stale Access record");
    const appId = record.app?.id;
    if (appId !== undefined && typeof appId !== "string") throw new Error("Unreadable stale Access app ID");
    const apps = await (await api()).list(`/accounts/${record.accountId}/access/apps`);
    const remaining = apps.find(app => app.id === appId || record.hosts.includes(String(app.domain)));
    if (remaining !== undefined) throw new Error(`Stale Access app remains: ${String(remaining.id)} ${String(remaining.domain)}`);
    await report(`Checked stale Access app: ${appId ?? record.hosts.join(", ")}; gone`);
  }
  await clearReplicaState(directory, state.archives);
  await report(`Cleared stale replica state: ${state.run}`);
}

async function inventory(): Promise<void> {
  if ((process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME !== join(home, ".config")) || (process.env.XDG_STATE_HOME && process.env.XDG_STATE_HOME !== join(home, ".local", "state"))) throw new Error("Infrastructure skip: replica requires the default user config and state paths");
  const inputs = await readInputs();
  const state: State = { run: `${required("GITHUB_RUN_ID")}-${required("GITHUB_RUN_ATTEMPT")}`, runner: required("RUNNER_NAME"), home, uid: userInfo().uid,
    nodeId: "", keysBefore: [], inputs, archives: [], signInsSaved: false, installStarted: false, outcomes: { inventory: "failure" } };
  checkReplicaSocketPaths(runDirectory(state));
  const answers = JSON.parse(await readFile(inputs.answersFile, "utf8")) as { answers: { nodeId: string } };
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(answers.answers.nodeId)) throw new Error("The setup answers have no valid node ID");
  state.nodeId = answers.answers.nodeId;
  await mkdir(dirname(stateDirectory), { recursive: true });
  if (existsSync(statePath)) await clearStaleReplicaState(stateDirectory, state.run,
    async () => new AccessApi((await readFile(inputs.cloudflareTokenFile!, "utf8")).trim()),
    async message => { console.log(message); await appendFile(required("GITHUB_STEP_SUMMARY"), `${message}\n`); });
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  await chmod(stateDirectory, 0o700);
  const present = [...await macRunning(home, checked), ...await existingPaths([join(home, ".local/bin/cairn")])];
  if (present.length > 0) {
    await appendFile(required("GITHUB_STEP_SUMMARY"), `Infrastructure skip: Cairn is already present.\n\n${present.join("\n")}\n`);
    throw new Error("Infrastructure skip: existing Cairn install; nothing will be uninstalled");
  }
  if (guestRun()) await clearReplicaAccessPolicies("macos", inputs.answersFile, inputs.cloudflareTokenFile!);
  state.keysBefore = [...await existingPaths(cairnKeyPaths(join(runDirectory(state), "state"), home, answers.answers.nodeId)), ...keychainLabels(await checked("/usr/bin/security", ["dump-keychain"]))];
  await requireNoGitHubLogin("at the start", gitHubHostsFile());
  state.signInsBefore = await signIns();
  state.planted = await plantOwnedFiles(home, basename(runDirectory(state)), join(home, ".zprofile"), state.keysBefore.filter(isAbsolute));
  await appendFile(required("GITHUB_STEP_SUMMARY"), `Planted before install: ${[state.planted.profile.path, ...state.planted.files.map(file => file.path)].join("; ")}\nSign-ins that must survive: Claude Code keychain item, Codex auth.json, cloudflared cert.\n`);
  await privateJson(statePath, state);
}

/** The guest's answers select no gateway, so it has no balancer sign-ins and no Docker. */
export async function balancerSkipped(answersFile: string): Promise<boolean> {
  if (!guestRun()) return false;
  const kinds = (JSON.parse(await readFile(answersFile, "utf8")) as { answers: { gatewayKinds?: unknown } }).answers.gatewayKinds;
  if (!Array.isArray(kinds)) throw new Error("The setup answers have no gateway kinds");
  return kinds.length === 0;
}

type Runner = (program: string, args: string[]) => Promise<string>;
export async function saveBalancerSignIns(directory: string, run: Runner): Promise<Archive[]> {
  const volumes = (await run("docker", ["volume", "ls", "--format", "{{.Name}}"])).trim().split(/\r?\n/u);
  const archives: Archive[] = [];
  for (const [volume, files] of [["teamclaude-data", ["teamclaude.json"]], ["codex-lb-data", ["store.db", "encryption.key"]]] as [string, string[]][]) {
    if (!volumes.includes(volume)) continue;
    const image = "busybox:1.37.0";
    const archivePath = join(directory, `${volume}.tar`);
    await run("docker", ["run", "--rm", "--network", "none", "--mount", `type=volume,src=${volume},dst=/source,readonly`, "--mount", `type=bind,src=${directory},dst=/backup`, "--entrypoint", "tar", image, "-cf", `/backup/${volume}.tar`, "-C", "/source", ...files]);
    await chmod(archivePath, 0o600);
    const contents = await readFile(archivePath);
    if (contents.length === 0) throw new Error("Balancer sign-in archive is empty");
    const names = (await run("docker", ["run", "--rm", "--network", "none", "--mount", `type=bind,src=${directory},dst=/backup,readonly`, "--entrypoint", "tar", image, "-tf", `/backup/${volume}.tar`])).trim().split(/\r?\n/u).sort();
    if (JSON.stringify(names) !== JSON.stringify([...files].sort())) throw new Error("Balancer sign-in archive has unexpected files");
    archives.push({ volume, files, image, sha256: createHash("sha256").update(contents).digest("hex"), bytes: contents.length });
    console.log(`Saved balancer sign-ins: ${files.length} files, ${contents.length} bytes`);
  }
  if (archives.length === 0) console.log("no balancer sign-ins to save");
  return archives;
}

export async function restoreBalancerSignIns(directory: string, archives: Archive[], run: Runner, onlyIfEmpty = false): Promise<void> {
  const errors: unknown[] = [];
  for (const archive of archives) {
    try {
    const volumes = onlyIfEmpty ? (await run("docker", ["volume", "ls", "--format", "{{.Name}}"])).trim().split(/\r?\n/u) : [];
    if (volumes.includes(archive.volume)) {
      const entries = await run("docker", ["run", "--rm", "--network", "none", "--mount", `type=volume,src=${archive.volume},dst=/source,readonly`, "--entrypoint", "ls", archive.image, "-A", "/source"]);
      if (entries.trim() !== "") continue;
    }
    const contents = await readFile(join(directory, `${archive.volume}.tar`));
    if (createHash("sha256").update(contents).digest("hex") !== archive.sha256) throw new Error("Balancer sign-in archive changed");
    const containers = (await run("docker", ["ps", "-q", "--filter", `volume=${archive.volume}`])).trim().split(/\r?\n/u).filter(Boolean);
    try {
      if (containers.length > 0) await run("docker", ["stop", ...containers]);
      await run("docker", ["volume", "create", archive.volume]);
      const mounts = ["--mount", `type=volume,src=${archive.volume},dst=/source`, "--mount", `type=bind,src=${directory},dst=/backup`];
      await run("docker", ["run", "--rm", "--network", "none", ...mounts, "--entrypoint", "tar", archive.image, "-xf", `/backup/${archive.volume}.tar`, "-C", "/source"]);
      await run("docker", ["run", "--rm", "--network", "none", ...mounts, "--entrypoint", "tar", archive.image, "-cf", `/backup/${archive.volume}.readback.tar`, "-C", "/source", ...archive.files]);
      const readback = join(directory, `${archive.volume}.readback.tar`);
      if (createHash("sha256").update(await readFile(readback)).digest("hex") !== archive.sha256) throw new Error("Balancer sign-in restore differs");
      await rm(readback);
    } finally { if (containers.length > 0) await run("docker", ["start", ...containers]); }
    console.log(`Restored balancer sign-ins: ${archive.files.length} files, ${archive.bytes} bytes`);
    } catch (error) { errors.push(error); }
  }
  if (errors.length > 0) throw new AggregateError(errors, errors.map(error => error instanceof Error ? error.message : String(error)).join("; "));
}

async function checkBalancerSignIns(state: State): Promise<void> {
  for (const archive of state.archives) {
    if (archive.volume === "teamclaude-data") await checked("docker", ["exec", "--user", "1000:1000", "teamclaude", "test", "-f", "/data/teamclaude.json"]);
    else {
      const presence = await checked("docker", ["exec", "codex-lb", "python3", "-c", 'import sqlite3; database=sqlite3.connect("file:/var/lib/codex-lb/store.db?mode=ro",uri=True); print(database.execute("select exists(select 1 from accounts)").fetchone()[0])']);
      if (presence.trim() !== "1") throw new Error("codex-lb sign-in was not restored");
    }
  }
}

async function installRuns() {
  try {
    const receipt = await readReceipt(receiptPath({ HOME: home }, "darwin")!);
    return receipt === undefined ? [] : !receipt.torn && receipt.unreadable.length === 0 ? receipt.runs : undefined;
  } catch { return undefined; }
}

const macFailureCode = (error: unknown, stage?: string) => stage === "install" && error instanceof InstallerDidNotStart ? INSTALL_NOT_STARTED
  : error instanceof AccessFailure && isSafeAccessCode(error.code) ? error.code : undefined;
function failedMacStage(stage: "install" | "setup" | "health", error: unknown) {
  const errorCode = macFailureCode(error, stage);
  return { stage, outcome: "failed" as const, ...(errorCode === undefined ? {} : { errorCode }) };
}

export async function recordInstallStages(
  record: NonNullable<ReturnType<typeof macStageReceipts>>,
  before: Awaited<ReturnType<typeof installRuns>>,
  logPath: string | undefined,
  sha: string,
  failure: { error: unknown } | undefined,
  readRuns = installRuns,
): Promise<void> {
  const after = await readRuns();
  const fresh = before && after ? after.filter(entry => !before.some(prior => prior.writer === entry.writer && prior.run === entry.run)) : [];
  const log = logPath ? await readFile(logPath, "utf8").catch(() => "") : "";
  const setup = fresh.filter(entry => entry.writer === "setup");
  const reachedSetup = setup.length === 1 || timingRows(log).some(row => row.label.endsWith(" --disable-warning=ExperimentalWarning") && row.exit !== "0");
  const installed = failure === undefined || (reachedSetup && fresh.some(entry => entry.writer === "bootstrap" && entry.ended) && confirmedInstallCommit(log, sha));
  if (!installed) { await record(failedMacStage("install", failure?.error)); return; }
  await record({ stage: "install", outcome: "passed" });
  const setupFinished = setup.length === 1 && setup[0]?.ended === true;
  await record(!failure && setupFinished ? { stage: "setup", outcome: "passed" } : failedMacStage("setup", failure?.error));
  if (!failure && !setupFinished) throw new Error("Fresh setup completion receipt is missing");
}

/** Always records the exit code; the error keeps its class and message. */
export async function attachBootstrapFailure(error: unknown, exit: number, path: string, tokenFile: string, scriptFile: string): Promise<void> {
  const bootstrap: BootstrapFailure = { exit };
  try {
    bootstrap.read = { log: await readFile(path, "utf8"), secrets: [(await readFile(tokenFile, "utf8")).trim()], script: await readFile(scriptFile, "utf8") };
  } catch { console.error("Install error line unavailable"); }
  Object.assign(error as object, { bootstrap });
}

async function install(state: State, record?: ReturnType<typeof macStageReceipts>): Promise<void> {
  if (!state.signInsSaved || state.planted === undefined) throw new Error("Install requires a clean start and saved sign-ins");
  if (!state.installStarted) await runInputs(state);
  const selection = installBootstrapArguments(process.env, state.previous), sha = selection[1]!;
  if (!/^[a-f0-9]{40}$/u.test(sha)) throw new Error("The nightly commit must be a full SHA");
  if (!hasInstalledAccess(stateDirectory) || state.inputs.answersFile !== join(stateDirectory, "access", "answers.json")) throw new AccessFailure("ACCESS_RECORD");
  const args = ["install.sh", ...selection, "--answers", state.inputs.answersFile, "--cloudflare-token-file", state.inputs.cloudflareTokenFile!];
  const bundle = await fetchPublished("bootstrap", publishedBuild(), stateDirectory);
  const before = record ? await installRuns() : undefined;
  let failure: { error: unknown } | undefined;
  let exit: number | null = null, log: string | undefined;
  try {
    const output = await privateBootstrap("/bin/sh", args, stateDirectory, bundle, record ? undefined : required("GITHUB_STEP_SUMMARY"), {
      recordLog: path => { state.bootstrapLog = log = path; },
      recordExit: code => { exit = code; },
      protectedOutput: true,
      marker: installStartMarker(state, "installStarted", updated => privateJson(statePath, updated, true)),
    });
    if (!confirmedInstallCommit(output, sha)) throw new Error("The installer did not confirm the nightly commit");
  } catch (error) {
    failure = { error };
    if (record && exit && log !== undefined) await attachBootstrapFailure(error, exit, log, state.inputs.cloudflareTokenFile!, join(bundle, "install.sh"));
  }
  const receiptFailures = record ? await collectFailures([() => recordInstallStages(record, before, state.bootstrapLog, sha, failure)]) : [];
  if (failure) {
    if (receiptFailures.length > 0) console.error("Install stage receipt unavailable");
    throw failure.error;
  }
  if (receiptFailures.length > 0) throw receiptFailures[0];
  await verifyBootstrapLauncher(sha);
}

async function verifyBootstrapLauncher(sha: string): Promise<void> {
  const product = process.env.CAIRN_PRODUCT_BROWSER_FAILURE;
  if (process.env.CAIRN_MAC_CAPTURE !== "1" && !product) return;
  const installed = await command(join(home, ".local/bin/cairn"), ["--version"], undefined, undefined, 60_000);
  if (installed.code !== 0 || installed.stdout.trim() !== `cairn ${sha}`) {
    throw new Error(product ? "Mac product launcher build differs" : "Mac capture launcher build differs");
  }
}

async function reinstall(state: State): Promise<void> {
  const config = join(required("XDG_CONFIG_HOME"), "cairn", "config.json");
  if (hasInstalledAccess(stateDirectory)) await recoverInstalledAccess(stateDirectory, "macos", state.run, state.inputs.cloudflareTokenFile!);
  const before = await readFile(config);
  const jobs = launchdInventory(await checked("/bin/launchctl", ["list"]));
  if (jobs.length === 0) throw new Error("The first install has no loaded Cairn jobs");
  await install(state);
  if (!before.equals(await readFile(config))) throw new Error("Reinstall changed the saved config");
  const after = launchdInventory(await checked("/bin/launchctl", ["list"]));
  if (after.join() !== jobs.join()) throw new Error(`Reinstall changed launchd jobs: ${jobs.join(", ")} became ${after.join(", ")}`);
}

/** Set above the probe's 540 s limit so the probe reports its own timeout first. */
export const MACHINE_CHECK_CEILING_MS = 900_000;
export const MACHINE_CHECK_STAGES = ["machine-check", "machine-check-reinstall"];

const INSTALL_START_STAGES = ["inventory", "save", "install"];
const PRODUCT_CHECK_STAGES = ["signins", "machine-check", "journey", "access", "browser"];
const REINSTALL_STAGES = ["signins", "reinstall", "machine-check-reinstall"];

export async function requireMacPairRevoke(run: string, member: string | undefined): Promise<void> {
  const evidence = await readRevokeEvidence(replicaRunDirectory(home, run), member, "state/cairn/logs/sidecar.log");
  if (!pairRevokeConfirmed(evidence)) throw new Error("Member revoke unconfirmed");
}

export function macHostInstallStages({ capture, previousRelease, recorded, product, pair, reinstall, oneComputer }: {
  capture: boolean; previousRelease: boolean; recorded: boolean; product?: boolean; pair?: boolean; reinstall?: boolean; oneComputer?: boolean;
}): readonly string[] {
  if (capture) return CAPTURE_STAGES;
  if (previousRelease || pair) return INSTALL_START_STAGES;
  if (product) return [...INSTALL_START_STAGES, ...PRODUCT_CHECK_STAGES, ...(oneComputer ? ["one-computer"] : [])];
  return [...INSTALL_START_STAGES, ...(recorded ? ["health"] : []), ...(reinstall ? REINSTALL_STAGES : [])];
}

export function macHostStagesPassed(report: { finished: boolean; previousRelease?: boolean; stages: Record<string, number> }, env = process.env): boolean {
  if (!report.finished || report.stages["cleanup-complete"] !== 0 || Object.values(report.stages).some(code => code !== 0)) return false;
  if (previousReleaseMode(env)) return report.previousRelease === true && ["install", "uninstall", "verify"].every(stage => report.stages[stage] === 0);
  return env.CAIRN_INSTALL_REINSTALL !== "true" || REINSTALL_STAGES.every(stage => report.stages[stage] === 0);
}

/**
 * Judges one `cairn setup check --machine-only` run. Its full output, plus the
 * saved check file on failure, goes to a private log; the stage log gets setup's own lines without the JSON report.
 */
export async function keepMachineCheck(stage: string, result: { code: number; output: string }, privateLog: string): Promise<void> {
  const saved = /^Check output: (.+)$/mu.exec(result.output)?.[1]?.trim();
  const kept = result.code === 0 || saved === undefined ? "" : await readFile(saved, "utf8").catch((error: unknown) => `Check output unreadable: ${error instanceof Error ? error.message : String(error)}\n`);
  await mkdir(dirname(privateLog), { recursive: true, mode: 0o700 });
  await appendFile(privateLog, `${stage} exit ${result.code}\n${result.output}\n${kept}`, { mode: 0o600 });
  for (const line of result.output.split(/\r?\n/u)) if (line.trim() !== "" && !line.startsWith("{")) console.log(line);
  const exitDiagnostic = `${stage} exited ${result.code}; private output: ${privateLog}`;
  // The CLI can succeed after checking only the agents it found.
  if (stage === "machine-check" && process.env.CAIRN_PRODUCT_BROWSER_FAILURE && (result.code === 0 || saved)) {
    try {
      await requireProductAgents(saved, installedAgents());
    } catch (error) {
      if (result.code === 0) throw error;
      const cause = { cause: error };
      if (error instanceof ProductAgentCheckError) {
        throw new ProductAgentCheckError(error.code, `${exitDiagnostic} (${error.code})`, cause);
      }
      throw new Error(exitDiagnostic, cause);
    }
  }
  if (result.code !== 0) throw new Error(exitDiagnostic);
}

async function namedClaudeQuestion(stage: string, output: string, failure: unknown): Promise<boolean> {
  const saved = /^Check output: (.+)$/mu.exec(output)?.[1]?.trim();
  if (!saved) return false;
  let report: unknown;
  try { report = JSON.parse(await readFile(saved, "utf8")); }
  catch (error) { throw new AggregateError([failure, error], `${stage} check output unreadable`); }
  const verification = record(report) ? report.verification : undefined;
  const plane = record(verification) ? verification.plane : undefined;
  const question = record(plane) ? plane.failure : undefined;
  const results = record(plane) && Array.isArray(plane.results) ? plane.results : [];
  const failed = results.filter(row => record(row) && row.ok === false);
  return record(question) && question.kind === "claude" && question.code === "claude-auto-default"
    && failed.length === 1 && record(failed[0]) && failed[0].machine === question.machine
    && failed[0].kind === "claude" && failed[0].code === question.code && failed[0].cleanup === "gone";
}

export async function oneComputerMachineCheck(stage: string, privateLog: string, homeDirectory: string,
  guest: boolean, account: string | undefined, check: () => Promise<{ code: number; output: string }>): Promise<string | undefined> {
  const eligible = stage === "machine-check" && guest && account === "claude";
  const first = await check();
  try {
    await keepMachineCheck(stage, first, privateLog);
    return eligible ? "not asked" : undefined;
  } catch (failure) {
    if (!eligible || first.code === 0 || !await namedClaudeQuestion(stage, first.output, failure)) throw failure;
  }
  const statePath = claudeStatePath(homeDirectory);
  let state: unknown;
  try { state = JSON.parse(await readFile(statePath, "utf8")); }
  catch (error) { throw new Error(`${stage}: cannot read Claude state ${statePath}`, { cause: error }); }
  if (!record(state)) throw new Error(`${stage}: Claude state ${statePath} is not an object`);
  // This marker represents a simulated earlier answer and keeps Manual mode in place.
  await writeFile(statePath, `${JSON.stringify({ ...state, hasSeenAutoDefaultNudge: true }, null, 2)}\n`);
  try { await keepMachineCheck(stage, await check(), privateLog); }
  catch (error) {
    const message = `${stage}: question asked and named, retry failed`;
    if (error instanceof Error) { error.message = `${message}: ${error.message}`; throw error; }
    throw new Error(message, { cause: error });
  }
  const settingsPath = join(homeDirectory, ".claude", "settings.json");
  let settings: unknown;
  try { settings = JSON.parse(await readFile(settingsPath, "utf8")); }
  catch (error) { throw new Error(`${stage}: cannot read Claude settings ${settingsPath}`, { cause: error }); }
  const permissions = record(settings) ? settings.permissions : undefined;
  if (!record(permissions) || permissions.defaultMode !== "default") throw new Error(`${stage}: Claude permission mode is not Manual`);
  return "asked and named";
}

/** Keeps the CLI journey's checked output in a private log and its own words in the error, which the run's evidence shows; the browser runner's generic code would name the wrong check. */
export async function journeyFailure(error: unknown, log: string, secrets: readonly string[]): Promise<Error> {
  const output = (error as { privateOutput?: unknown }).privateOutput;
  if (typeof output === "string") { await mkdir(dirname(log), { recursive: true, mode: 0o700 }); await writeFile(log, output, { flag: "wx", mode: 0o600 }); }
  return error instanceof AccessFailure && error.code !== "ACCESS_BROWSER_FAILED" ? error : new Error(typeof output === "string" ? `JOURNEY_FAILED; private output kept\n${journeyWords(output, secrets)}` : "JOURNEY_FAILED; private output unavailable");
}

async function journey(state: State): Promise<void> {
  console.log(`Codex installed: ${(await command("/bin/zsh", ["-lc", "codex --version"], undefined, undefined, 30_000).catch(() => undefined))?.output.trim() || "unknown"}`);
  const answers = JSON.parse(await readFile(state.inputs.answersFile, "utf8")) as { answers: { nodeId: string } };
  if (!answers.answers.nodeId) throw new Error("The setup answers have no node ID");
  Object.assign(process.env, { CAIRN_INSTALLED_JOURNEY: "1", CAIRN_INSTALLED_STAND_IN: guestRun() ? "1" : "0",
    CAIRN_REPLICA_NODE: answers.answers.nodeId, CAIRN_REPLICA_SPAWN_DIRECTORY: state.inputs.spawnDirectory,
    CAIRN_REPLICA_CONFIG: join(required("XDG_CONFIG_HOME"), "cairn", "config.json"), CAIRN_INSTALLED_PRIVATE_OUTPUT: await installedOutputDirectory(stateDirectory, "cli-output") });
  const config = JSON.parse(await readFile(process.env.CAIRN_REPLICA_CONFIG!, "utf8")) as { sidecar: { authToken: string } };
  const log = join(state.inputs.spawnDirectory, journeyLogName(required("GITHUB_RUN_ID"), required("GITHUB_RUN_ATTEMPT")));
  const output = await installedBrowserCommand(process.execPath, ["node_modules/@playwright/test/cli.js", "test", "--workers=1", "--grep", "installed spawn:"], join(harnessRoot, "packages", "journeys"), [config.sidecar.authToken])
    .catch(async (error: unknown) => { throw await journeyFailure(error, log, [config.sidecar.authToken]); });
  for (const kind of installedAgents()) {
    if (!output.includes(`INSTALLED journey=installed-spawn node=${answers.answers.nodeId} agent=${kind} brief=submitted stopped=confirmed`)) throw new Error(`Installed spawn journey did not confirm the ${kind} lane`);
  }
  await appendFile(required("GITHUB_STEP_SUMMARY"), `Installed CLI: ${installedAgents().join(" and ")} briefs submitted; stopped confirmed.\n`);
  console.log("Installed spawn: brief submitted; agent stopped");
}

const INSTALLED_BROWSER_CEILING_MS = 9 * 60_000;

/**
 * The browser journey runs against a swapped-in copy of the installed sidecar that trusts a per-run fixture Access key,
 * reached through a loopback proxy; the real tunnel and service-token Access check stay in the access stage.
 */
export async function runInstalledBrowserJourney(directory: string, replica: "macos" | "windows", configFile: string, answersFile: string, spawnDirectory: string, workspace: string, swap: SwapOptions, onBrowserRoot?: (pid: number) => void): Promise<void> {
  const answers = JSON.parse(await readFile(answersFile, "utf8")) as { answers: { nodeId: string } };
  const nodeId = answers.answers.nodeId;
  if (!nodeId) throw new Error("The setup answers have no node ID");
  await mkdir(spawnDirectory, { recursive: true, mode: 0o700 });
  const { sidecar } = JSON.parse(await readFile(configFile, "utf8")) as { sidecar: { authToken?: string; allowedOrigins: string[]; access?: { teamDomain?: string; audienceTag?: string } } };
  const token = sidecar.authToken;
  if (!token || !sidecar.allowedOrigins[0]) throw new Error("Installed sidecar has no passphrase or allowed origin");
  const identity = fixtureIdentity(sidecar.access?.teamDomain ?? "", sidecar.access?.audienceTag ?? "", (INSTALLED_BROWSER_CEILING_MS + 20 * 60_000) / 1000);
  let proxy: FixtureProxy | undefined;
  await runBrowserCases(work => withSwappedSidecar(swap, async folder => {
    const preload = join(folder, "fixture-preload.mjs");
    await writeFile(preload, PRELOAD_SOURCE, { mode: 0o600 });
    return { nodeArguments: ["--import", pathToFileURL(preload).href], environment: preloadEnvironment(identity), secrets: [identity.assertion] };
  }, async swapped => {
    await swapped.recordLanes(installedAgents().map(kind => `nightly-${required("GITHUB_RUN_ID")}-web-${kind}`));
    const response = await fetch(`http://127.0.0.1:${swapped.port}/healthz`, { signal: AbortSignal.timeout(30_000) });
    const health = await response.json() as { status?: string; accessVerification?: string };
    if (response.status !== 200 || health.status !== "ok" || health.accessVerification !== "on") {
      throw new Error(`Swapped sidecar health failed (HTTP ${response.status})`);
    }
    proxy = await startFixtureProxy({ upstreamPort: swapped.port, allowedOrigin: sidecar.allowedOrigins[0]!, assertion: identity.assertion });
    try {
      const environment = { ...process.env, CAIRN_INSTALLED_JOURNEY: "1", CAIRN_INSTALLED_BROWSER: "1", CAIRN_REPLICA_CONFIG: configFile, CAIRN_REPLICA_NODE: nodeId,
        CAIRN_REPLICA_SPAWN_DIRECTORY: spawnDirectory, CAIRN_INSTALLED_PRIVATE_OUTPUT: await installedOutputDirectory(directory, "browser-output"),
        CAIRN_FIXTURE_SIDECAR_URL: `http://127.0.0.1:${swapped.port}`, CAIRN_FIXTURE_PROXY_URL: proxy.url, CAIRN_FIXTURE_PROXY_COOKIE: `${proxy.cookie.name}=${proxy.cookie.value}`,
        CAIRN_FIXTURE_ASSERTION: identity.assertion, CAIRN_FIXTURE_EMAIL: identity.email,
        ...(replica === "windows" && onBrowserRoot ? { CAIRN_WINDOWS_WINDOW_WATCH: "1" } : {}) };
      const secrets = [token, identity.assertion, proxy.cookie.value];
      return await work(() => installedBrowserCommand(process.execPath, ["node_modules/@playwright/test/cli.js", "test", "--workers=1", "--grep", "installed browser:"],
        join(workspace, "packages", "journeys"), secrets, environment, onBrowserRoot, INSTALLED_BROWSER_CEILING_MS));
    } finally { await proxy.close(); }
  }, () => proxy === undefined ? [] : [Number(new URL(proxy.url).port)]), async output => {
    for (const line of laneRowLines(output, [token, identity.assertion])) console.log(line);
    if (!output.split(/\r?\n/u).includes(RED_CONTROL_LINE)) throw new Error("Installed browser journey did not show the passphrase-only refusal");
    await appendFile(required("GITHUB_STEP_SUMMARY"), "Installed browser (fixture operator): passphrase-only start refused.\n");
  }, replica === "macos" && process.env.CAIRN_PRODUCT_BROWSER_FAILURE ? recordProductBrowser : undefined);
}

type BrowserSwap = <Value>(work: (command: () => Promise<string>) => Promise<Value>) => Promise<Value>;
export async function runBrowserCases(swap: BrowserSwap, verify?: (output: string) => Promise<void>, record?: typeof recordProductBrowser): Promise<string> {
  let results: ReadonlyMap<string, string> | undefined, browserFailure: Error | undefined, verified = false;
  try {
    const output = await swap(async command => {
      const { output, failure } = await command().then(text => ({ output: text, failure: undefined }),
        (error: unknown) => ({ output: (error as { privateOutput?: string }).privateOutput ?? "", failure: error instanceof Error ? error : new Error(String(error)) }));
      if (!record) await reportBrowserCases(output, failure);
      else {
        results = browserCaseResults(output, installedAgents());
        browserFailure = failure;
        await summarizeBrowserCases(results, failure);
      }
      return output;
    });
    await verify?.(output);
    verified = true;
    if (results) requireBrowserCases(results, browserFailure);
    return output;
  } finally {
    if (results) await record?.(results, !verified);
  }
}

/** Writes one summary line per agent, then fails the stage if the run failed or any agent did not pass. */
export async function reportBrowserCases(output: string, failure: Error | undefined): Promise<void> {
  const results = browserCaseResults(output, installedAgents());
  await summarizeBrowserCases(results, failure);
  requireBrowserCases(results, failure);
}

async function summarizeBrowserCases(results: ReadonlyMap<string, string>, failure: Error | undefined): Promise<void> {
  try { await appendFile(required("GITHUB_STEP_SUMMARY"), [...results].map(([kind, result]) => `Installed browser ${kind}: ${result}\n`).join("")); }
  catch (error) {
    if (failure === undefined) throw error;
    console.error(`Installed browser summary not written: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function requireBrowserCases(results: ReadonlyMap<string, string>, failure: Error | undefined): void {
  if (failure !== undefined) throw failure;
  const failed = [...results].filter(([, result]) => result !== "passed");
  if (failed.length > 0) throw new Error(`Installed browser journey did not pass: ${failed.map(([kind, result]) => `${kind} ${result}`).join("; ")}`);
}

export async function recordMacUninstall(
  run: () => Promise<{ code: number; output: string }>,
  installedLauncher: boolean,
  record?: ReturnType<typeof macStageReceipts>,
): Promise<{ result: Awaited<ReturnType<typeof run>>; removed: boolean }> {
  let result: Awaited<ReturnType<typeof run>>;
  try { result = await run(); }
  catch (error) {
    await record?.({ stage: "product-uninstall", outcome: "failed" }).catch(() => console.error("Uninstall receipt unavailable"));
    throw error;
  }
  const removed = installedLauncher && result.code === 0 && result.output.split(/\r?\n/u).includes("Cairn uninstall completed.");
  await record?.({ stage: "product-uninstall", outcome: removed ? "passed" : "failed" });
  return { result, removed };
}

async function uninstall(state: State): Promise<void> {
  if (!state.installStarted) return;
  const summary = required("GITHUB_STEP_SUMMARY");
  const errors: unknown[] = [];
  if (hasInstalledAccess(stateDirectory)) await recoverInstalledAccess(stateDirectory, "macos", state.run, state.inputs.cloudflareTokenFile!).catch((error: unknown) => { errors.push(error); });
  const launcher = join(home, ".local", "bin", "cairn");
  const argumentsList = ["uninstall", "--yes", "--remove-agent-clis"];
  const record = macStageReceipts();
  state.outcomes["product-uninstall"] = "failure";
  const entry = uninstallEntry(state.previous, launcher);
  const { result, removed } = await recordMacUninstall(async () => "launcher" in entry ? command(entry.launcher, argumentsList)
    : command(process.execPath, [await publishedCli(entry.candidate, stateDirectory, command), ...argumentsList]), "launcher" in entry, record);
  state.outcomes["product-uninstall"] = (record ? removed : result.code === 0) ? "success" : "failure";
  await appendFile(summary, `Product uninstall: ${state.outcomes["product-uninstall"]}\n`);
  state.uninstallLog = join(stateDirectory, `uninstall-${state.run}.log`);
  await writeFile(state.uninstallLog, result.output, { flag: "wx", mode: 0o600 });
  await privateJson(statePath, state);
  if (result.code !== 0 || !UNINSTALL_DONE.some(line => result.output.includes(line))) errors.push(new Error("Uninstall did not confirm completion"));
  if (errors.length > 0) throw new AggregateError(errors, errors.map(error => error instanceof Error ? error.message : String(error)).join("; "));
}

export function verifyExcludedSignIns(before: SignIns, after: SignIns): void {
  const missing = Object.keys(before.files).filter(path => !Object.hasOwn(after.files, path));
  const label = (key: string) => key.slice(0, key.lastIndexOf(":"));
  const missingKeys = before.keys.filter(key => !after.keys.some(current => label(current) === label(key)));
  if (missingKeys.length > 0) throw new Error(`Missing excluded keychain sign-in: ${missingKeys.join("; ")}`);
  if (missing.length > 0) throw new Error(`Missing excluded sign-in file: ${missing.join("; ")}`);
}

async function verify(state: State): Promise<void> {
  const errors = await collectFailures([() => requireNoGitHubLogin("at the end", gitHubHostsFile())]);
  if (!state.installStarted) {
    if (errors.length > 0) throw errors[0];
    return;
  }
  const record = macStageReceipts();
  await runUninstallChecks({
    "nothing-running": async () => {
      const remaining = await macRunning(home, checked);
      if (state.previous) state.previous.remainingRunning = remaining;
      return remaining;
    },
    "keys-removed": async () => {
      if (!state.nodeId) throw new Error("Pre-install node record is missing");
      const output = state.uninstallLog === undefined ? "" : await readFile(state.uninstallLog, "utf8");
      return [...unnamedKeys([...await existingPaths(cairnKeyPaths(required("XDG_STATE_HOME"), home, state.nodeId)), ...keychainLabels(await checked("/usr/bin/security", ["dump-keychain"]))], state.keysBefore, output)];
    },
    "owned-files-unchanged": () => {
      if (!state.planted) throw new Error("Pre-install file record is missing");
      return changedOwnedFiles(state.planted);
    },
  }, state.outcomes, record && ((stage, passed) => record({ stage, outcome: passed ? "passed" : "failed" }))).catch((error: unknown) => { errors.push(error); });
  try {
    if (!state.signInsBefore) throw new Error("Pre-install sign-in record is missing");
    verifyExcludedSignIns(state.signInsBefore, await signIns());
  } catch (error) { errors.push(error); }
  if (state.previous) {
    await savePreviousReceipt(stateDirectory, state.previous, state.outcomes);
  }
  if (errors.length > 0) throw new AggregateError(errors, errors.map(error => error instanceof Error ? error.message : String(error)).join("; "));
}

async function publishMemberJoin(state: State): Promise<void> {
  const { hostJoinAddress } = await import("./install-member.mts");
  if (!state.bootstrapLog) throw new Error("Host setup output is missing");
  const target = required("CAIRN_MEMBER_JOIN_FILE"), temporary = `${target}.partial`;
  await writeFile(temporary, hostJoinAddress(await readFile(state.bootstrapLog, "utf8")), { flag: "wx", mode: 0o600 });
  await rename(temporary, target);
}

export async function approveMacMember(run: string, profileHome: string, environment = process.env,
  approve?: (input: Parameters<typeof approveMember>[0]) => Promise<unknown>): Promise<void> {
  const terminalApprove = approve ?? (await import("./install-member.mts")).approveMember;
  const keyFile = required("CAIRN_MEMBER_HANDOFF_KEY_FILE", environment);
  const key = await readFile(keyFile);
  await rm(keyFile);
  await terminalApprove({
    launcher: join(profileHome, ".local", "bin", "cairn"), handoff: required("CAIRN_MEMBER_HANDOFF_FILE", environment),
    evidence: required("CAIRN_MEMBER_APPROVAL_LOG", environment), run, key,
    machineName: required("CAIRN_MEMBER_MACHINE", environment), summary: required("GITHUB_STEP_SUMMARY", environment),
  });
}

async function reportRestore(line: string): Promise<void> {
  console.log(line);
  await appendFile(required("GITHUB_STEP_SUMMARY"), `${line}\n`);
}

async function reinstallAndRestoreSignIns(state: State): Promise<void> {
  await reinstall(state);
  await proveCorpusRestore({ drivers: harnessRoot, configPath: join(required("XDG_CONFIG_HOME"), "cairn/config.json"), environment: process.env,
    restore: folder => command(join(home, ".local", "bin", "cairn"), ["corpus", "restore", folder], undefined, undefined, RESTORE_CEILING_MS),
    setup: () => reinstall(state), report: reportRestore });
  if (await balancerSkipped(state.inputs.answersFile)) return;
  await restoreBalancerSignIns(stateDirectory, state.archives, checked, true);
  await checkBalancerSignIns(state);
  state.archives = await saveBalancerSignIns(stateDirectory, checked);
}

async function checkMacHealth(state: State, confirmed: () => Promise<void>): Promise<void> {
  const launcher = join(home, ".local/bin/cairn"), build = publishedBuild().build;
  if (!existsSync(launcher)) throw new Error("Installed Cairn launcher is missing");
  const version = await command(launcher, ["--version"], undefined, undefined, 60_000);
  const observed = /^cairn ([0-9a-f]{40})$/u.exec(version.stdout.trim())?.[1] ?? "unreadable";
  if (version.code !== 0 || observed !== build) throw new Error(`Installed build: ${observed}. Selected build: ${build}`);
  const receipt = await readReceipt(receiptPath({ HOME: home }, "darwin")!);
  const services = receipt?.entries.filter(entry => entry.kind === "launchd");
  if (!receipt || receipt.torn || receipt.unreadable.length > 0 || !services?.length) throw new Error("Installed service receipt is missing or unreadable");
  for (const { label } of services) {
    const service = await command("/bin/launchctl", ["print", `gui/${state.uid}/${label}`], undefined, undefined, 60_000);
    if (service.code !== 0 || !/^\s*state = running\s*$/mu.test(service.stdout)) throw new Error(`Installed service is not running: ${label}`);
  }
  await probeInstalledAccessHealth(stateDirectory, "macos", state.run, state.inputs.cloudflareTokenFile!, join(required("XDG_CONFIG_HOME"), "cairn/config.json"), confirmed);
}

async function runInstallStage(state: State): Promise<void> {
  const record = macStageReceipts();
  try { await install(state, record); }
  catch (error) {
    if (state.bootstrapLog === undefined) await record?.(failedMacStage("install", error)).catch(() => console.error("Install stage receipt unavailable"));
    throw error;
  }
}

async function runHealthStage(state: State): Promise<void> {
  const record = macStageReceipts();
  let confirmed = false;
  try {
    await checkMacHealth(state, async () => {
      await record?.({ stage: "health", outcome: "passed" });
      confirmed = true;
    });
  }
  catch (error) {
    if (!confirmed) await record?.(failedMacStage("health", error)).catch(() => console.error("Health stage receipt unavailable"));
    throw error;
  }
}

async function recordSkippedBalancerStage(stage: string, state: State): Promise<void> {
  if (stage === "save") state.signInsSaved = true;
  await appendFile(required("GITHUB_STEP_SUMMARY"), `${stage}: skipped: no gateway selected\n`);
}

async function oneComputerStage(state: State): Promise<string> {
  const { runOneComputerDay } = await import("./one-computer-day.mts");
  const { parts, failure } = await runOneComputerDay({ record: found => privateJson(join(dirname(required("GITHUB_STEP_SUMMARY")), dayFile), found), keyFile: join(dirname(required("CAIRN_REPLICA_INPUT")), DAY_KEY_FILE),
    configFile: join(required("XDG_CONFIG_HOME"), "cairn/config.json"), answersFile: state.inputs.answersFile, spawnDirectory: state.inputs.spawnDirectory, swap: swapOptions() });
  if (failure !== undefined) throw failure;
  return dayOutcome(parts);
}

async function run(stage: string, state: State): Promise<string | undefined> {
  if (["save", "signins", "restore"].includes(stage) && await balancerSkipped(state.inputs.answersFile)) {
    await recordSkippedBalancerStage(stage, state);
    return "skipped: no gateway selected";
  }
  if (stage === "save") { state.archives = await saveBalancerSignIns(stateDirectory, checked); state.signInsSaved = true; }
  else if (stage === "install") await runInstallStage(state);
  else if (stage === "signins") { await restoreBalancerSignIns(stateDirectory, state.archives, checked); await checkBalancerSignIns(state); }
  else if (MACHINE_CHECK_STAGES.includes(stage)) {
    return oneComputerMachineCheck(stage, join(state.inputs.spawnDirectory, machineCheckLogName(required("GITHUB_RUN_ID"), required("GITHUB_RUN_ATTEMPT"))),
      home, guestRun(), oneComputerAccount(), () => command(join(home, ".local", "bin", "cairn"), ["setup", "check", "--machine-only"], undefined, undefined, MACHINE_CHECK_CEILING_MS));
  }
  else if (stage === "journey") await journey(state);
  else if (stage === "health") await runHealthStage(state);
  else if (stage === "access") await probeInstalledAccess(stateDirectory, "macos", state.run, state.inputs.cloudflareTokenFile!, join(required("XDG_CONFIG_HOME"), "cairn/config.json"), harnessRoot, required("GITHUB_STEP_SUMMARY"));
  else if (stage === "browser") {
    Object.assign(process.env, { CAIRN_INSTALLED_HERDR_TOOLS: join(home, ".local", "share", "cairn", "tools"), CAIRN_INSTALLED_HERDR_CONFIG_HOME: required("XDG_CONFIG_HOME"), CAIRN_INSTALLED_PANES_LOG: panesLog(state) });
    await proveSwapRecovery(swapOptions());
    await appendFile(required("GITHUB_STEP_SUMMARY"), "Sidecar swap: forced kill recovered; service, config and ingress restored.\n");
    await runInstalledBrowserJourney(stateDirectory, "macos", join(required("XDG_CONFIG_HOME"), "cairn/config.json"), state.inputs.answersFile, state.inputs.spawnDirectory, harnessRoot, swapOptions());
  }
  else if (stage === "one-computer") return oneComputerStage(state);
  else if (stage === "member-join") await publishMemberJoin(state);
  else if (stage === "member-approve") await approveMacMember(state.run, home);
  else if (stage === "reinstall") await reinstallAndRestoreSignIns(state);
  else if (stage === "uninstall") await uninstall(state);
  else if (stage === "verify") await verify(state);
  else if (stage === "restore") { if (state.installStarted) await restoreBalancerSignIns(stateDirectory, state.archives, checked, true); }
  else throw new Error(`Unknown install stage: ${stage}`);
  return undefined;
}

/** Taken in the guest after the install stages and before uninstall, which removes the services and logs. */
async function macEvidence(folder: string | undefined): Promise<void> {
  if (!folder) throw new Error("An evidence folder is required");
  const state = existsSync(statePath) ? await loadState().catch(() => undefined) : undefined;
  const probes = macInventoryProbes((program, args) => command(program, args, undefined, undefined, 60_000), process.env.CAIRN_MAC_CAPTURE === "1");
  await writeRunEvidence(folder, state, {
    [EVIDENCE.services]: probes.services,
    [EVIDENCE.processes]: probes.processes,
  }, state === undefined ? {} : browserFailureEvidence(state.outcomes.browser === "failure", join(runDirectory(state), "state", "cairn", "logs"), join(runDirectory(state), "config")));
}

const panesLog = (state: State) => join(runDirectory(state), "panes-browser.log");
// Scoped like XDG_CONFIG_HOME, so a later run never meets a swap record a killed run left behind.
const swapDirectory = () => replicaRunDirectory(home, `${required("GITHUB_RUN_ID")}-${required("GITHUB_RUN_ATTEMPT")}`);
const swapOptions = () => ({ configPath: join(required("XDG_CONFIG_HOME"), "cairn/config.json"), environment: process.env, stateDirectory: swapDirectory() });

async function writeCaptureStage(stage: string, outcome: string | undefined): Promise<void> {
  const result = outcome === "success" ? { status: "passed" } :
    outcome === "skipped: no gateway selected" ? { status: "not-applicable", gatewayKinds: [] } : undefined;
  if (result === undefined) throw new Error("Mac capture stage has no result");
  await privateJson(join(dirname(required("GITHUB_STEP_SUMMARY")), `capture-${stage}.json`), result);
}

/** A normal run has no row for the one-computer stage. */
const macStepRows = (outcomes: Record<string, string>): string => ["inventory", "save", "install", "signins", "machine-check", "journey", "access", "browser", "one-computer", "reinstall", "machine-check-reinstall", "product-uninstall", "uninstall", "verify", ...CHECK_STAGES, "restore"]
  .filter(name => name !== "one-computer" || outcomes[name]).map(name => `| ${name} | ${outcomes[name] ?? "not run"} |`).join("\n");

async function main(): Promise<void> {
  if (process.platform !== "darwin" || userInfo().uid === 0) throw new Error("The install journey requires the macOS test user");
  const stage = process.argv[2], started = Date.now();
  if (stage === undefined) throw new Error("An install stage is required");
  if (stage === "inventory") {
    await inventory();
  }
  if (!existsSync(statePath) && ["uninstall", "verify", "restore", "summary"].includes(stage)) {
    await appendFile(required("GITHUB_STEP_SUMMARY"), `${stage}: not run; no installation began.\n`);
    return;
  }
  if (stage === "evidence") { await macEvidence(process.argv[3]); return; }
  const state = await loadState();
  if (stage !== "inventory") Object.assign(process.env, { XDG_STATE_HOME: join(runDirectory(state), "state"), XDG_CONFIG_HOME: join(runDirectory(state), "config"), GH_CONFIG_DIR: process.env.GH_CONFIG_DIR ?? join(home, ".config", "gh") });
  if (stage === "summary") {
    await appendFile(required("GITHUB_STEP_SUMMARY"), `\n| macOS install step | Result |\n| --- | --- |\n${macStepRows(state.outcomes)}\n`);
    if (state.bootstrapLog) await appendFile(required("GITHUB_STEP_SUMMARY"), "Private bootstrap output retained on the runner.\n");
    if (["uninstall", "verify", "restore"].every(name => state.outcomes[name] === "success")) await clearReplicaState(stateDirectory, state.archives);
    return;
  }
  let failure: { error: unknown } | undefined;
  try {
    if (stage === "browser") {
      state.outcomes.browser = "failure";
      await privateJson(statePath, state);
    }
    state.outcomes[stage] = (stage === "inventory" ? undefined : await withStageRecovery(stage, () => recoverSwapAtStageEntry(stage, swapDirectory(), swapOptions), () => run(stage, state))) ?? "success";
  } catch (error) {
    state.outcomes[stage] = "failure";
    failure = { error };
  }
  recordStage(state, stage, started, failure);
  const errors = await collectFailures([() => privateJson(statePath, state), () => recordProductStep(stage, failure !== undefined, failure?.error)]);
  if (failure) {
    if (errors.length > 0) console.error("Stage result could not be saved");
    throw failure.error;
  }
  if (errors.length > 0) throw errors[0];
  if (process.env.CAIRN_MAC_CAPTURE === "1") await writeCaptureStage(stage, state.outcomes[stage]);
  console.log(`macOS install step ${stage}: ${state.outcomes[stage]}`);
}

if (isEntry(import.meta.url, "install-macos")) {
  const started = process.hrtime.bigint();
  try { await main(); }
  catch (error) {
    let token: string | undefined;
    try { token = (JSON.parse(await readFile(join(process.env.XDG_CONFIG_HOME ?? join(home, ".config"), "cairn", "config.json"), "utf8")) as { sidecar?: { authToken?: string } }).sidecar?.authToken; }
    catch { token = undefined; }
    const receiptStage = process.env.CAIRN_INSTALL_RECEIPT_DIR && ["install", "health", "uninstall", "verify"].includes(process.argv[2] ?? "");
    const message = receiptStage ? macFailureCode(error, process.argv[2]) ?? "detail unavailable"
      : error instanceof AccessFailure ? safeAccessError(error) : redactStageError(error instanceof Error ? error.message : String(error), token);
    console.error(message); process.exitCode = message === LEFTOVER_UNRESOLVED ? LEFTOVER_UNRESOLVED_EXIT : 1;
    if (process.env.GITHUB_STEP_SUMMARY) {
      const line = receiptStage && ["install", "health"].includes(process.argv[2]!)
        ? installErrorSummary(process.argv[2]!, error, token ? [token] : [], { log: EVIDENCE.setupLog, attempt: process.env.GITHUB_RUN_ATTEMPT ?? "1" }) : "";
      await appendFile(process.env.GITHUB_STEP_SUMMARY, `${message}\n${line}`);
    }
  }
  const emitter = process.env.CAIRN_TELEMETRY_HELPER;
  if (existsSync(join(home, ".config", "cairn", "grafana-cloud.env"))) {
    if (emitter === undefined) console.error("Telemetry helper unavailable");
    else {
      try { await command(process.execPath, [emitter, "component-run", "--component-kind", "helper", "--component-name", "install-macos.mts", "--duration-ms", String((process.hrtime.bigint() - started) / 1_000_000n), "--exit-code", String(process.exitCode ?? 0)], undefined, undefined, 2_000); }
      catch { console.error("Telemetry emission failed"); }
    }
  }
}
