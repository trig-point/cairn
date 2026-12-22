#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, watch } from "node:fs";
import { appendFile, copyFile, lstat, mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep, win32 } from "node:path";
import { isWindowsReadinessCode, windowsDesktopCodes, windowsEditionLabel, windowsSecurityCodes, type WindowsDesktopCode, type WindowsSecurityCode } from "../../../ci/windows-install-evidence.mts";
import { setTimeout as wait } from "node:timers/promises";
import { HOST_INSTALL_SERVICE_PREFIX, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { resolveConfigFilePath, resolveFleetStatePath, type CairnConfigInput } from "@cairn/contract/config";
import { parseRevocationDocument } from "@cairn/contract/fleet-revocation";
import { readReceipt, receiptPath } from "@cairn/contract/install-receipt";
import { CHECK_STAGES, cairnKeyPaths, changedOwnedFiles, collectFailures, existingPaths, plantOwnedFiles, runUninstallChecks, scheduledTaskInventory, unnamedKeys, WINDOWS_RUNNING_SOURCE, windowsRunning, windowsScheduledTasks, type Planted } from "./install-inventory.mts";
import { installBootstrapArguments, privateBootstrap, restoreBalancerSignIns, runInstalledBrowserJourney, saveBalancerSignIns, EVIDENCE, missingEvidence, recordStage, writeRunEvidence, keepMachineCheck, MACHINE_CHECK_CEILING_MS, MACHINE_CHECK_STAGES, type RunEvidence } from "./install-macos.mts";
import { captureTargets, failureReceipt, keepFailureCapture, saveCapture } from "./install-failure-evidence.mts";
import { browserAgents, bundleStatus, encryptInstallScreen, publishBrowserScreens, readInstallScreenKey } from "../../../ci/install-screens.mts";
import { adoptMode, pairRevokeConfirmed, windowsPairEvidence } from "../../../ci/installed-product.mts";
import { admissionRetained, readRevokeEvidence, unavailableRevokeEvidence, type AdmissionIdentity } from "./install-revoke-evidence.mts";
import { browserFailureEvidence, confirmedInstallCommit, herdrCapture, keepServiceLogs, keepSetupCommandLogs, keepUninstallCommandLog, prepareRunAnswers, requireSetupCommandLog } from "./install-run-files.mts";
import { HANG_CEILING_MS, installStartMarker, launchInstaller, type InstallerLaunch } from "./processes.mts";
import { harnessRoot, isEntry } from "./driver-entry.mts";
import { isSafeAccessCode } from "./install-helper-diagnostic.mts";
import { configureInstalledFixtureOperator, proveSwapRecovery, recoverSwapAtStageEntry, withStageRecovery } from "./install-sidecar-swap.mts";
import { approveMember, hostJoinAddress, memberHandoffKey } from "./install-member.mts";
import { PAIRED_MEMBER_APPROVAL_MS, PAIR_JOBS, PAIR_STEPS, pairReadiness, pairReadinessDeadline, readPairStep, requirePairDeadline, waitForPairStep } from "./install-pair.mts";
import { AccessFailure, checkInstalledAccessCredentials, hasInstalledAccess, installedOutputDirectory, clearReplicaAccessPolicies, prepareInstalledAccess, privateDirectory, probeInstalledAccess, probeInstalledAccessHealth, protectWindowsProof, readInstalledAccessAnswers, recoverInstalledAccess, safeAccessError } from "./install-access.mts";
import { deployedSignInEnabled, inspectJourneyOutput, signInHistoryDirectory, signInPublicationSecrets } from "./journey-sign-in-evidence.mts";
import { readSignInEvidenceHistory } from "./journey-sign-in.mts";
import { createInterface } from "node:readline";
import { pointAgentsAtStandIn, STAND_IN_TOKEN, standInFailures, startStandIn } from "./stand-in-model.mts";
import type { Browser } from "playwright";
import { captureCommandOutput, fetchPublished, publishedBuild, publishedCli } from "./install-download.mts";
import { createNightlyRepository, deleteNightlyRepository, githubKeys, nightlyRepository, previousAnswers, previousKeysRemoved, previousReleaseMode, previousRepositoryOwner, requireLegacyTasks, savePreviousReceipt, validatePreviousArchive, type PreviousInstall } from "./install-previous-release.mts";
import { machineReady, reportNotTested } from "./install-preflight.mts";
import { archiveWindowsCorpusState, windowsAttemptDirectory, windowsEvidenceStaging, windowsHarnessDirectory, windowsProductState } from "./install-windows-attempt.mts";
import { captureSignInCommand, journeySignInStatus, type SignInOutput } from "./journey-sign-in-status.mts";
import { isInstallMachine, parseReceiptJson, writeReceiptFile, type InstallMachine, type ReadyCheck, type StageResult } from "./install-stage-receipts.mts";

import type { WindowsIdentity } from "./install-inputs.mts";
import type { WindowsInputs as Inputs } from "./install-inputs.mts";
type SavedFile = { path: string; copy: string; sha256: string; modifiedMs?: number };
type State = { run: string; runner: string; account: string; planted: Planted; keysBefore: string[]; signIns: SavedFile[];
  archives: Awaited<ReturnType<typeof saveBalancerSignIns>>; saved: boolean; started: boolean; inputs: Inputs;
  outcomes: Record<string, string>; productStateInitiallyAbsent: boolean; bootstrapLog?: string; bootstrapDirectory?: string; runAnswersFile?: string;
  uninstallLog?: string; uninstallCode?: number; uninstallStoppedMs?: number; bootstrapSource?: string; previous?: PreviousInstall;
  filesInstall?: { build: string; cli?: string }; installedTasks?: string[]; adoptionAdmission?: AdmissionIdentity;
  windowRoots?: WindowRoot[]; windowCounts?: Record<string, { count: number; unattributed: number }> } & RunEvidence;
export const WINDOWS_INSTALL_CEILING_MS = 3_600_000;
// The slowest passing cloud product uninstall took 576 s (CAI-4510).
export const WINDOWS_UNINSTALL_CEILING_MS = 900_000;
const home = homedir();
const legacyStatePath = join(home, ".local", "state", "cairn-nightly-windows", "state.json");
const attempt = () => `${required("GITHUB_RUN_ID")}-${required("GITHUB_RUN_ATTEMPT")}`;
const attemptStorageName = (run = attempt()) => previousReleaseMode() ? `${run}-previous-release` : run;
const evidenceDirectory = (name: string) => join(required("RUNNER_TEMP"), `${name}-${attemptStorageName()}`);
const runDirectory = () => windowsHarnessDirectory(home, attemptStorageName());
// Run-scoped, so a rerun attempt finds a swap that a killed earlier attempt left behind.
const swapOptions = () => ({ configPath: join(home, ".config", "cairn", "config.json"), environment: { ...process.env, HOME: home }, stateDirectory: join(home, ".local", "state", "cairn-nightly-windows", `sidecar-swap-${required("GITHUB_RUN_ID")}`) });
const statePath = () => join(runDirectory(), "state.json");
const filesInstallDirectory = (directory: string) => join(directory, "files-install-candidate");
const filesInstallLog = "files-install.log";
let windowWatch: Awaited<ReturnType<typeof startWindowsWindowWatch>> | undefined;
export function windowsSignInPaths(accountHome: string, env = process.env): string[] {
  const gh = env.GH_CONFIG_DIR || (env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, "gh") : env.APPDATA ? join(env.APPDATA, "GitHub CLI") : join(accountHome, ".config/gh"));
  return [join(gh, "hosts.yml"), join(accountHome, ".cloudflared/cert.pem")];
}

function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(`Infrastructure skip: missing ${name}`);
  return value;
}
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const hash = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");

async function commandWithOutput(program: string, args: string[], env = process.env, ceiling = HANG_CEILING_MS): Promise<{ code: number; stdout: string; output: string }> {
  return new Promise((resolveResult, reject) => {
    const child = spawn(program, args, { env, stdio: ["ignore", "pipe", "pipe"], signal: AbortSignal.timeout(ceiling), windowsHide: true });
    const captured = captureCommandOutput(child.stdout, child.stderr);
    child.once("error", error => reject(Object.assign(error, { privateOutput: captured().output })));
    child.once("close", (code, signal) => {
      if (code !== 0 || signal !== null) reject(Object.assign(new Error(`${program} exited ${code}; output withheld to protect sign-ins`), { privateOutput: captured().output }));
      else resolveResult({ code, ...captured() });
    });
  });
}
async function command(program: string, args: string[], env?: NodeJS.ProcessEnv, ceiling?: number): Promise<string> {
  return (await commandWithOutput(program, args, env, ceiling)).output.trim();
}
const powershellArgs = (source: string) => ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'; ${source}`];
const powershell = (source: string, ceiling = HANG_CEILING_MS) => command("powershell.exe", powershellArgs(source), process.env, ceiling);

export { parseWindowsReplicaInputs } from "./install-inputs.mts";
import { parseWindowsReplicaInputs } from "./install-inputs.mts";

export function verifyWindowsSession(value: unknown, expected: WindowsIdentity, role: "host" | "member" = "member"): void {
  const probe = value as Partial<WindowsIdentity> & { desktop?: boolean; desktopOwnerSids?: unknown; elevated?: boolean; homePresent?: boolean } | null;
  const matches = probe && typeof probe === "object" && Object.values({
    account: typeof probe.account === "string" && probe.account.toLowerCase() === expected.account.toLowerCase(),
    computer: typeof probe.computer === "string" && probe.computer.toLowerCase() === expected.computer.toLowerCase(),
    session: Number.isInteger(probe.session) && Number(probe.session) > 0 && probe.session === expected.session,
    runnerId: probe.runnerId === expected.runnerId, accountSid: probe.accountSid === expected.accountSid,
    desktop: probe.desktop === true, elevated: probe.elevated === false, homePresent: probe.homePresent === false,
    shellOwner: role === "member" || (Array.isArray(probe.desktopOwnerSids) && probe.desktopOwnerSids.includes(probe.accountSid)),
  }).every(Boolean);
  if (!matches) throw new Error("desktop-session");
}

function desktopRefusal(value: unknown): WindowsDesktopCode {
  const probe = value as { session?: number; desktop?: boolean; desktopOwnerSids?: unknown; accountSid?: string } | null;
  if (probe?.session === 0) return windowsDesktopCodes.sessionZero;
  if (probe?.desktop === false) return windowsDesktopCodes.noShell;
  if (probe?.desktop === true && Array.isArray(probe.desktopOwnerSids) && probe.desktopOwnerSids.length
    && typeof probe.accountSid === "string" && !probe.desktopOwnerSids.includes(probe.accountSid)) return windowsDesktopCodes.wrongOwner;
  return windowsDesktopCodes.queryFailed;
}

async function session(inputs: Inputs): Promise<void> {
  const runnerRecord = join(dirname(dirname(required("RUNNER_WORKSPACE"))), ".runner");
  const source = `$identity=[Security.Principal.WindowsIdentity]::GetCurrent(); $principal=New-Object Security.Principal.WindowsPrincipal($identity); `
    + `$current=Get-Process -Id $PID; if ($current.SessionId -eq 0) { '{"session":0}'; return }; `
    + `$desktop=@(Get-CimInstance Win32_Process -Filter "name='explorer.exe'" | Where-Object { $_.SessionId -eq $current.SessionId }); `
    + `$owners=@($desktop | ForEach-Object { Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid } | ForEach-Object { if ($_.ReturnValue -ne 0 -or -not $_.Sid) { throw 'Owner query failed' }; $_.Sid }); `
    + `$runner=Get-Content -Raw -LiteralPath ${quote(runnerRecord)} | ConvertFrom-Json; `
    + `@{ account=$identity.Name; accountSid=$identity.User.Value; session=$current.SessionId; desktop=($desktop.Count -gt 0); desktopOwnerSids=$owners; elevated=$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); `
    + `homePresent=(Test-Path Env:HOME); runnerId=$runner.agentId; computer=$env:COMPUTERNAME } | ConvertTo-Json -Compress`;
  let probe: unknown;
  try {
    probe = JSON.parse(await powershell(source));
    verifyWindowsSession(probe, inputs, "host");
  } catch { throw new Error(desktopRefusal(probe)); }
}

async function persist(state: State, flush = false): Promise<void> {
  const temporary = `${statePath()}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(state, null, 2), { flag: "wx", mode: 0o600, flush });
  await rename(temporary, statePath());
}

const running = async () => windowsRunning(await powershell(WINDOWS_RUNNING_SOURCE), required("LOCALAPPDATA"));
const keyPaths = (node: string) => cairnKeyPaths(join(home, ".local", "state"), home, node);
const ownedRun = (state: Pick<State, "run">, accountHome = home) => windowsAttemptDirectory(accountHome, attemptStorageName(state.run));
export function requireCleanWindowsInventory(present: string[]): void {
  if (present.length > 0) throw new Error(`Infrastructure skip: existing Cairn install; nothing changed.\n${present.join("\n")}`);
}
async function stateForRun(): Promise<State> {
  const state = JSON.parse(await readFile(statePath(), "utf8")) as State;
  if (state.run !== attempt() || state.runner !== required("RUNNER_NAME")) {
    throw new Error("Windows cleanup requires this run's installing runner");
  }
  await session(state.inputs);
  return state;
}

async function cleanInventory(): Promise<boolean> {
  if ((await existingPaths([legacyStatePath])).length > 0) throw new Error("Infrastructure skip: previous Windows cleanup evidence remains");
  const owned = ownedRun({ run: attempt() });
  if ((await existingPaths([owned])).length > 0) throw new Error("Infrastructure skip: this Windows attempt already has state");
  const productStateInitiallyAbsent = (await existingPaths([windowsProductState(home)])).length === 0;
  if (process.env.CAIRN_WINDOWS_CLOUD_ATTEMPT === "true" && !productStateInitiallyAbsent) {
    throw new Error("Infrastructure skip: previous Windows product state remains");
  }
  const present = [...await running(), ...await existingPaths([join(required("LOCALAPPDATA"), "Cairn", "bin", "cairn.cmd"), join(home, ".config", "cairn", "config.json")])];
  requireCleanWindowsInventory(present);
  return productStateInitiallyAbsent;
}

async function inventory(): Promise<State> {
  const inputs = parseWindowsReplicaInputs(JSON.parse(await readFile(required("CAIRN_WINDOWS_REPLICA_INPUT"), "utf8")));
  await session(inputs);
  const productStateInitiallyAbsent = await cleanInventory();
  const run = attempt(), owned = ownedRun({ run });
  const answers = JSON.parse(await readFile(inputs.answersFile, "utf8")) as { answers: { nodeId: string } };
  const keysBefore = await existingPaths(keyPaths(answers.answers.nodeId));
  await pointAgentsAtStandIn(home, () => powershell(`${quote(STAND_IN_TOKEN)} | & codex login --with-api-key; if ($LASTEXITCODE -ne 0) { throw 'Codex login failed' }`).then(() => true, () => false));
  const planted = await plantOwnedFiles(home, attemptStorageName(run), await powershell("[Environment]::GetFolderPath('MyDocuments') + '\\WindowsPowerShell\\Microsoft.PowerShell_profile.ps1'"), keysBefore);
  await appendFile(required("GITHUB_STEP_SUMMARY"), `Planted before install: ${[planted.profile.path, ...planted.files.map(file => file.path)].join("; ")}\n`);
  await privateDirectory(owned);
  await privateDirectory(runDirectory());
  const state: State = { run: attempt(), runner: required("RUNNER_NAME"), account: inputs.account,
    planted, keysBefore, inputs, archives: [], signIns: [], saved: false, started: false, outcomes: {}, productStateInitiallyAbsent };
  await persist(state);
  await appendFile(required("GITHUB_OUTPUT"), `ready=true\ninstall-attempt=${required("GITHUB_RUN_ATTEMPT")}\n`);
  return state;
}

async function save(state: State): Promise<void> {
  await requireWindowsClaudeSignIn();
  for (const path of windowsSignInPaths(home)) {
    if (!existsSync(path)) continue;
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Sign-in is not a regular file: ${path}`);
    const copy = join(runDirectory(), `signin-${state.signIns.length}`);
    await copyFile(path, copy);
    const sha256 = hash(await readFile(path));
    if (hash(await readFile(copy)) !== sha256) throw new Error(`Sign-in save differs: ${path}`);
    state.signIns.push({ path, copy, sha256, modifiedMs: info.mtimeMs });
    await persist(state);
  }
  state.archives = await saveWindowsBalancerSignIns(state.inputs.answersFile, runDirectory());
  state.saved = true;
}

export async function saveWindowsBalancerSignIns(answersFile: string, privateDirectory: string, run = command): Promise<State["archives"]> {
  const document = JSON.parse(await readFile(answersFile, "utf8")) as { answers: { gatewayKinds: unknown } };
  const kinds = document.answers.gatewayKinds;
  // Hosts without a gateway do not require Docker.
  if (Array.isArray(kinds) && kinds.length === 0) {
    console.log("Balancer sign-in backup skipped: no gateway selected.");
    return [];
  }
  return saveBalancerSignIns(privateDirectory, run);
}

export async function prepareWindowsRunAccess(state: Pick<State, "run" | "previous" | "runAnswersFile" | "inputs">, accountHome = home, privateDirectory = windowsHarnessDirectory(accountHome, attemptStorageName(state.run))): Promise<void> {
  const owned = ownedRun(state, accountHome);
  const destination = join(privateDirectory, `answers-${state.run}.json`);
  const answersFile = state.previous ? await previousAnswers(state.inputs.answersFile, owned, destination, state.previous) : await prepareRunAnswers(state.inputs.answersFile, owned, destination);
  state.runAnswersFile = answersFile;
  state.inputs.answersFile = await prepareInstalledAccess(owned, "windows", state.run, answersFile, state.inputs.cloudflareTokenFile);
}

type WindowsStageWriter = (result: Extract<StageResult, { outcome: "passed" | "failed" }>) => Promise<void>;

class WindowsReceiptFailure extends Error {}

const hyperVImage = /^home-hyperv:[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;
const hyperVInstance = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;

function windowsReceiptMachine(machine: unknown): InstallMachine | undefined {
  const { CAIRN_INSTALL_BUILD: build, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt } = process.env;
  return isInstallMachine(machine) && Object.keys(machine).length === 6 && machine.platform === "windows"
    && machine.run === run && machine.attempt === attempt && machine.build === build
    && (/^ami-[0-9a-f]+$/u.test(machine.image) && /^i-[0-9a-f]+$/u.test(machine.instance)
      || hyperVImage.test(machine.image) && hyperVInstance.test(machine.instance)) ? machine : undefined;
}

function windowsReceiptSelection() {
  const selection = process.env.CAIRN_WINDOWS_RECEIPT_MACHINE;
  if (!selection) return undefined;
  const machine = windowsReceiptMachine(parseReceiptJson(selection));
  if (!machine) throw new WindowsReceiptFailure("WINDOWS_RECEIPT_IDENTITY");
  return { machine, directory: evidenceDirectory("cairn-install-stage-receipts") };
}

async function initializeWindowsReceipts(): Promise<void> {
  const { CAIRN_WINDOWS_GUEST_CHECKPOINT: checkpoint, CAIRN_WINDOWS_GUEST_INSTANCE: instance,
    CAIRN_WINDOWS_GUEST_RESET_ATTEMPT: restoredAttempt, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: runAttempt, CAIRN_INSTALL_BUILD: build } = process.env;
  const machine = windowsReceiptSelection()?.machine ?? (run && runAttempt && restoredAttempt === attempt()
    ? windowsReceiptMachine({ platform: "windows", run, attempt: runAttempt, build, image: `home-hyperv:${checkpoint ?? ""}`, instance })
    : undefined);
  if (!machine) throw new WindowsReceiptFailure("WINDOWS_RECEIPT_IDENTITY");
  await writeReceiptFile(evidenceDirectory("cairn-install-stage-receipts"), "machine.json", machine);
  await appendFile(required("GITHUB_OUTPUT"), `machine=${JSON.stringify(machine)}\n`);
}

function windowsStageWriter(): WindowsStageWriter | undefined {
  const selection = windowsReceiptSelection();
  return selection && (stage => writeReceiptFile(selection.directory, `${stage.stage}.json`, { ...selection.machine, ...stage }));
}

const waitForReceipt = (signal: AbortSignal) => wait(1_000, undefined, { signal }).catch((cause: unknown) => {
  if (!signal.aborted) throw cause;
});

export async function recordWindowsBootstrap(path: string, build: string, launch: (onStarted: () => void) => Promise<unknown>,
  readLog: () => Promise<string>, record: WindowsStageWriter, waitForRead = waitForReceipt): Promise<string[]> {
  const before = await readReceipt(path);
  if (before?.torn || before?.unreadable.length) throw new WindowsReceiptFailure("WINDOWS_OWNERSHIP_UNREADABLE");
  const fresh = (receipt: typeof before) => receipt?.runs.filter(run => !before?.runs.some(prior => prior.writer === run.writer && prior.run === run.run)) ?? [];
  let started = false;
  const finished = new AbortController();
  const launched = launch(() => { started = true; }).then(() => undefined, (cause: unknown) => ({ cause })).finally(() => finished.abort());
  let installed = false;
  while (!installed) {
    const settled = finished.signal.aborted;
    if (started) {
      const bootstrap = fresh(await readReceipt(path).catch(() => undefined)).filter(run => run.writer === "bootstrap");
      const log = bootstrap.length === 1 && bootstrap[0]!.ended ? await readLog().catch(() => undefined) : undefined;
      if (log !== undefined && confirmedInstallCommit(log, build)) {
        await record({ stage: "install", outcome: "passed" });
        installed = true;
        break;
      }
    }
    if (settled) break;
    await waitForRead(finished.signal);
  }
  const failure = await launched;
  if (!started) throw new WindowsReceiptFailure("WINDOWS_BOOTSTRAP_NOT_STARTED", failure);
  if (!installed) {
    await record({ stage: "install", outcome: "failed" });
    throw new WindowsReceiptFailure("WINDOWS_BOOTSTRAP_INCOMPLETE", failure);
  }
  const after = await readReceipt(path).catch(() => undefined);
  if (!after || after.torn || after.unreadable.length > 0) {
    await record({ stage: "setup", outcome: "failed" });
    throw new WindowsReceiptFailure("WINDOWS_SETUP_OWNERSHIP_UNREADABLE", failure);
  }
  const setup = fresh(after).filter(run => run.writer === "setup");
  const completed = setup.length === 1 && setup[0]!.ended && failure === undefined;
  await record({ stage: "setup", outcome: completed ? "passed" : "failed" });
  if (!completed) throw new WindowsReceiptFailure("WINDOWS_SETUP_INCOMPLETE", failure);
  return after.entries.flatMap(entry => entry.kind === "windows-task" && entry.run === setup[0]!.run ? [entry.taskName] : []);
}

async function prepareWindowsInstallAnswers(state: State): Promise<void> {
  const owned = ownedRun(state);
  if (state.runAnswersFile === undefined) {
    if ((await existingPaths([join(owned, "authoring"), join(owned, "corpus.db"), join(home, "cairn"), join(home, ".local/state/cairn/corpus/repo")])).length > 0) {
      throw new Error("Disposable corpus paths are not clean");
    }
    if (previousReleaseMode()) {
      await validatePreviousArchive(command);
      state.previous = { head: publishedBuild().build, repository: await createNightlyRepository(previousRepositoryOwner(), required("GITHUB_RUN_ID"), "windows", command) };
      await persist(state);
      await savePreviousReceipt(runDirectory(), state.previous);
    }
    await prepareWindowsRunAccess(state);
  }
  if (!hasInstalledAccess(owned) || state.inputs.answersFile !== join(owned, "access", "answers.json")) throw new AccessFailure("ACCESS_RECORD");
}

async function install(state: State, record?: WindowsStageWriter): Promise<void> {
  if (!state.saved) throw new Error("Windows install requires saved sign-ins");
  const verifySetup = record !== undefined || process.env.CAIRN_WINDOWS_REQUIRED_HEALTH === "true";
  const selection = installBootstrapArguments(), sha = selection[1]!;
  if (!/^[a-f0-9]{40}$/u.test(sha)) throw new Error("Nightly commit must be a full SHA");
  await prepareWindowsInstallAnswers(state);
  const bootstrapSource = await fetchPublished("bootstrap", publishedBuild(), runDirectory());
  state.bootstrapSource = bootstrapSource;
  const deadline = process.env.CAIRN_PAIRED_INSTALL === "true" ? pairReadinessDeadline() : undefined;
  if (deadline !== undefined) {
    if (await waitForPairStep(PAIR_JOBS.member, PAIR_STEPS.memberHeld, deadline) !== "ready") throw new Error("Mac member did not confirm the paired release");
    requirePairDeadline(deadline);
  }
  const launch = (onStarted?: () => void) => launchWindowsBootstrap(deadline === undefined ? undefined : { deadline },
    "cmd.exe", ["/d", "/c", "install.cmd", ...selection, "--answers", state.inputs.answersFile, "--cloudflare-token-file", state.inputs.cloudflareTokenFile],
    runDirectory(), bootstrapSource, verifySetup ? undefined : required("GITHUB_STEP_SUMMARY"), {
      recordLog: path => { state.bootstrapLog = path; },
      protectedOutput: true,
      onStarted: pid => {
        onStarted?.();
        windowWatch?.register(pid, "install");
      },
      marker: windowsInstallMarker(state),
    });
  if (verifySetup) {
    const path = receiptPath(process.env, "win32");
    if (!path) throw new WindowsReceiptFailure("WINDOWS_OWNERSHIP_UNREADABLE");
    state.installedTasks = await recordWindowsBootstrap(path, sha, launch, () => readFile(state.bootstrapLog!, "utf8"), record ?? (() => Promise.resolve()));
  } else if (!(await launch()).includes(`Cairn commit: ${sha}`)) throw new Error("Windows installer did not confirm the nightly commit");
  if (process.env.CAIRN_PRODUCT_BROWSER_FAILURE) {
    const launcher = quote(join(required("LOCALAPPDATA"), "Cairn", "bin", "cairn.cmd"));
    const version = await runInstalledCairn(launcher, "--version", HANG_CEILING_MS);
    if (version.code !== 0 || version.output.trim() !== `cairn ${sha}`) throw new Error("Windows launcher build differs");
  }
  if (state.previous) {
    state.previous.tasks = await windowsScheduledTasks(command);
    state.previous.keys = await githubKeys(state.previous.repository.repository, command, `${previousRepositoryOwner()}/setup-test-`);
    await savePreviousReceipt(runDirectory(), state.previous);
    requireLegacyTasks(state.previous.tasks, "windows");
    if (state.previous.keys.length === 0) throw new Error("previous-release-keys: old setup recorded no deploy keys");
  }
  await persist(state);
}

const windowsInstallMarker = (state: State) => installStartMarker(state, "started", updated => persist(updated, true));

type PairedBootstrap = { deadline: number; readHold?: typeof readPairStep };

export function launchWindowsBootstrap(pair: PairedBootstrap | undefined, ...[program, args, directory, cwd, summary, options]: Parameters<typeof privateBootstrap>): Promise<string> {
  if (pair === undefined) return privateBootstrap(program, args, directory, cwd, summary, options);
  return privateBootstrap(program, args, directory, cwd, summary, {
    ...options,
    prepareGuard: async () => {
      requirePairDeadline(pair.deadline);
      const hold = await (pair.readHold ?? readPairStep)(PAIR_JOBS.member, PAIR_STEPS.memberHeld, pair.deadline);
      return () => {
        if (hold !== "ready") throw new Error("Mac member lost the paired hold before bootstrap");
        requirePairDeadline(pair.deadline);
      };
    },
  });
}

type FilesInstallProof = {
  config: { daemon?: { nodeId?: unknown }; modelRelay?: unknown } | null;
  parts: { version?: unknown; parts?: { install?: { build?: unknown } } } | null;
  record: { version?: unknown; releaseRoot?: unknown; services?: Record<string, {
    adopted?: unknown; target?: { kind?: unknown; taskName?: unknown }; recorded?: unknown;
  }> } | null;
  corpus: { version?: unknown; phase?: unknown; completed?: unknown; writeLockInitialized?: unknown;
    root?: unknown; nodeId?: unknown; device?: unknown; inode?: unknown } | null;
  corpusFolder: { device: string; inode: string } | undefined;
  runningTasks: string[];
};

export function verifyWindowsFilesInstall(proof: FilesInstallProof, expected: { build: string; releaseRoot: string; nodeId: string; corpusRoot: string }): void {
  const { config, parts, record, corpus, corpusFolder, runningTasks } = proof;
  if (parts?.version !== 1 || parts.parts?.install?.build !== expected.build || Object.keys(parts.parts).length !== 1) {
    throw new Error("Setup did not record only install for the candidate build");
  }
  if (config?.daemon?.nodeId !== expected.nodeId || record?.version !== 1 || typeof record.releaseRoot !== "string"
    || win32.normalize(record.releaseRoot).toLowerCase() !== win32.normalize(expected.releaseRoot).toLowerCase()) {
    throw new Error("Installed configuration or ownership record does not match the candidate");
  }
  if (corpusFolder === undefined || corpus?.version !== 3 || corpus.phase !== "complete" || corpus.completed !== true
    || corpus.writeLockInitialized !== true || typeof corpus.root !== "string" || win32.normalize(corpus.root).toLowerCase() !== win32.normalize(expected.corpusRoot).toLowerCase() || corpus.nodeId !== expected.nodeId
    || corpus.device !== corpusFolder.device || corpus.inode !== corpusFolder.inode) throw new Error("Installed corpus does not belong to this attempt");
  const names = ["sidecar", "herdr", "connector", ...(config.modelRelay === undefined ? [] : ["relay"])];
  for (const name of names) {
    const task = `${HOST_INSTALL_SERVICE_PREFIX}${name}`, saved = record.services?.[task];
    if (saved?.adopted !== false || saved.target?.kind !== "windows-task" || saved.target.taskName !== task
      || !Array.isArray(saved.recorded) || saved.recorded.length === 0) throw new Error(`Missing owned service: ${task}`);
    if (!runningTasks.some(value => value.toLowerCase() === `\\${task}`)) throw new Error(`Local service is not running: ${task}`);
  }
}

export async function launchWindowsFilesInstall(program: string, args: string[], logPath: string, marker: NonNullable<InstallerLaunch["marker"]>): Promise<void> {
  const log = await open(logPath, "wx", 0o600);
  const result = await launchInstaller(program, args, process.cwd(), process.env, log.fd, { marker, timeoutMs: WINDOWS_INSTALL_CEILING_MS })
    .then(code => ({ code }), (error: unknown) => ({ error }));
  await log.close().catch((error: unknown) => {
    if ("code" in result && result.code === 0) throw error;
    console.error("Files install log could not be closed");
  });
  if ("error" in result) throw result.error;
  if (result.code !== 0) throw new Error(`cairn setup install exited ${result.code}`);
}

async function installFilesAndServices(state: State): Promise<void> {
  if (process.env.CAIRN_WINDOWS_CLOUD_ATTEMPT !== "true" || !state.productStateInitiallyAbsent || !state.saved || state.started) {
    throw new Error("Files and services requires a clean Cloudzy profile with saved sign-ins");
  }
  const selected = publishedBuild(), directory = filesInstallDirectory(runDirectory());
  state.filesInstall = { build: selected.build };
  await persist(state);
  await privateDirectory(directory);
  const cli = await timed("Verify Windows install candidate", () => publishedCli(selected, directory, commandWithOutput));
  const owned = ownedRun(state), answersPath = join(runDirectory(), `answers-${state.run}.json`);
  state.runAnswersFile = await prepareRunAnswers(state.inputs.answersFile, owned, answersPath);
  await protectWindowsProof(answersPath, false);
  const { answers: { nodeId } } = JSON.parse(await readFile(answersPath, "utf8")) as { answers: { nodeId: string } };
  const paths = resolveHostInstallPaths({ ...process.env, HOME: home }, nodeId);
  state.filesInstall.cli = cli;
  await timed("Run cairn setup install", () => launchWindowsFilesInstall(process.execPath,
    [cli, "setup", "install", "--answers", answersPath], join(runDirectory(), filesInstallLog), windowsInstallMarker(state)));
  const expected = { build: selected.build, releaseRoot: resolve(dirname(cli), "../../.."), nodeId, corpusRoot: join(owned, "authoring") };
  const folder = await lstat(expected.corpusRoot, { bigint: true });
  verifyWindowsFilesInstall({
    config: JSON.parse(await readFile(paths.configPath, "utf8")) as FilesInstallProof["config"],
    parts: JSON.parse(await readFile(join(paths.cairnState, "setup-parts.json"), "utf8")) as FilesInstallProof["parts"],
    record: JSON.parse(await readFile(paths.recordPath, "utf8")) as FilesInstallProof["record"],
    corpus: JSON.parse(await readFile(paths.corpusBootstrapPath, "utf8")) as FilesInstallProof["corpus"],
    corpusFolder: folder.isDirectory() ? { device: String(folder.dev), inode: String(folder.ino) } : undefined,
    runningTasks: await windowsScheduledTasks(command, true),
  }, expected);
}

export async function requireWindowsClaudeSignIn(execute: () => Promise<SignInOutput> =
  () => captureSignInCommand("cmd.exe", ["/d", "/c", "claude", "auth", "status", "--json"], process.env)): Promise<void> {
  try {
    if (journeySignInStatus("claude", await execute()).status !== "signed-in") throw new Error("Signed out");
  } catch { throw new Error("Claude sign-in unconfirmed; saved credentials kept"); }
}

export async function refreshWindowsSavedSignIns(savedFiles: SavedFile[]): Promise<void> {
  const errors = await collectFailures(savedFiles.map(saved => async () => {
    const info = await lstat(saved.path);
    if (!info.isFile() || info.isSymbolicLink() || info.size === 0) throw new Error(`Sign-in is not a non-empty regular file: ${saved.path}`);
    const staged = `${saved.copy}.${randomUUID()}.tmp`;
    try {
      await copyFile(saved.path, staged);
      const sha256 = hash(await readFile(staged));
      if (hash(await readFile(saved.path)) !== sha256) throw new Error(`Sign-in save differs: ${saved.path}`);
      await rename(staged, saved.copy);
      saved.sha256 = sha256;
      saved.modifiedMs = info.mtimeMs;
    } finally { await rm(staged, { force: true }); }
  }));
  if (errors.length > 0) throw new AggregateError(errors, errors.map(error => error instanceof Error ? error.message : String(error)).join("; "));
}

export async function verifyWindowsSavedBytes(savedFiles: SavedFile[]): Promise<void> {
  for (const saved of savedFiles) {
    if (hash(await readFile(saved.copy)) !== saved.sha256 || hash(await readFile(saved.path)) !== saved.sha256) throw new Error(`Uninstall changed a saved sign-in: ${saved.path}`);
  }
}

export async function disposeWindowsRun(state: Pick<State, "outcomes" | "signIns" | "archives" | "bootstrapDirectory" | "runAnswersFile" | "filesInstall">, privateDirectory: string): Promise<void> {
  if (!windowsRunCompleted(state.outcomes)) throw new Error("Windows run is incomplete; private evidence retained");
  const paths = [...state.signIns.map(saved => saved.copy), ...state.archives.flatMap(archive => [join(privateDirectory, `${archive.volume}.tar`), join(privateDirectory, `${archive.volume}.readback.tar`)])];
  if (state.runAnswersFile) paths.push(state.runAnswersFile);
  if (state.bootstrapDirectory) paths.push(state.bootstrapDirectory, `${state.bootstrapDirectory}.zip`);
  if (state.filesInstall) paths.push(filesInstallDirectory(privateDirectory));
  for (const path of paths) {
    if (!resolve(path).startsWith(`${resolve(privateDirectory)}${sep}`)) continue;
    await rm(path, { recursive: true, force: true });
  }
}

export async function restoreWindowsSavedSignIns(savedFiles: SavedFile[]): Promise<void> {
  const errors = await collectFailures(savedFiles.map(saved => async () => {
    if (existsSync(saved.path) && (await lstat(saved.path)).mtimeMs > (saved.modifiedMs ?? (await lstat(saved.copy)).mtimeMs)) return;
    if (hash(await readFile(saved.copy)) !== saved.sha256) throw new Error(`Saved sign-in changed: ${saved.path}`);
    await mkdir(dirname(saved.path), { recursive: true });
    await copyFile(saved.copy, saved.path);
    if (hash(await readFile(saved.path)) !== saved.sha256) throw new Error(`Restored sign-in differs: ${saved.path}`);
  }));
  if (errors.length > 0) throw new AggregateError(errors, errors.map(error => error instanceof Error ? error.message : String(error)).join("; "));
}

async function restore(state: State, onlyIfEmpty = false): Promise<void> {
  const errors = await collectFailures([() => restoreWindowsSavedSignIns(state.signIns)]);
  try { await restoreBalancerSignIns(runDirectory(), state.archives, command, onlyIfEmpty); } catch (error) { errors.push(error); }
  if (errors.length > 0) throw new AggregateError(errors, "Windows sign-in restore failed");
}

/** A cloud machine has no guest reset, so this attempt's leftover state moves aside; another attempt's state stays for a person to inspect. */
export async function releaseCloudRun(path: string, run: string): Promise<string> {
  if (!existsSync(path)) return "Cloud run state: none left";
  const saved = JSON.parse(await readFile(path, "utf8")) as { run?: string };
  if (saved.run !== run) throw new Error(`Cloud run state belongs to run ${String(saved.run)}; left in place`);
  const target = join(dirname(path), `failed-${run}.json`);
  await rename(path, target);
  return `Cloud run state moved to failed-${run}.json`;
}

export function windowsRunCompleted(outcomes: Record<string, string>): boolean {
  return ["uninstall", "verify", "restore"].every(name => outcomes[name] === "success");
}

export function requireWindowsUninstallConfirmation(result: { code: number; output: string }): void {
  if (result.code !== 0 || !["Cairn uninstall completed.", "Nothing to remove.", "Nothing else to remove; remove the items above by hand."].some(line => result.output.split(/\r?\n/u).includes(line))) throw new Error("Uninstall did not confirm completion");
}

export function waitForWindowsRemoval(parent: string, paths: string[], signal = AbortSignal.timeout(HANG_CEILING_MS)): Promise<void> {
  return new Promise((settle, fail) => {
    const watcher = watch(parent, { recursive: true }, check);
    const finish = (error?: Error) => { watcher.close(); signal.removeEventListener("abort", aborted); if (error) fail(error); else settle(); };
    function check() { if (paths.every(path => !existsSync(path))) finish(); }
    function aborted() { const remaining = paths.filter(existsSync); finish(remaining.length > 0 ? new Error(`Windows after-exit cleanup incomplete: ${remaining.join("; ")}`) : undefined); }
    watcher.once("error", finish);
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted(); else check();
  });
}

async function verify(state: State): Promise<void> {
  const summary = required("GITHUB_STEP_SUMMARY");
  const errors: unknown[] = [];
  if (state.started) {
    // Lets uninstall's after-exit cleaner finish before nothing-running looks; a folder it leaves is allowed.
    const archiveCorpus = process.env.CAIRN_WINDOWS_CLOUD_ATTEMPT === "true";
    await waitForWindowsRemoval(required("LOCALAPPDATA"), [join(required("LOCALAPPDATA"), "Cairn", "tools"), join(required("LOCALAPPDATA"), "Cairn", "bin")])
      .catch(async (error: unknown) => {
        if (archiveCorpus) errors.push(error);
        else await appendFile(summary, `${error instanceof Error ? error.message : String(error)}\n`);
      });
    const nodeId = async () => (JSON.parse(await readFile(state.inputs.answersFile, "utf8")) as { answers: { nodeId: string } }).answers.nodeId;
    const record = windowsStageWriter();
    errors.push(...await collectFailures([() => verifyWindowsSavedBytes(state.signIns), () => runUninstallChecks({
      "nothing-running": async () => {
        const remaining = await running();
        if (state.previous) state.previous.remainingRunning = remaining;
        return remaining;
      },
      "keys-removed": async () => {
        const output = state.uninstallLog ? await readFile(state.uninstallLog, "utf8") : "";
        return [...unnamedKeys(await existingPaths(keyPaths(await nodeId())), state.keysBefore, output), ...(state.previous ? await previousKeysRemoved(state.previous, command, output) : [])];
      },
      "owned-files-unchanged": () => changedOwnedFiles(state.planted),
    }, state.outcomes, record && ((stage, passed) => record({ stage, outcome: passed ? "passed" : "failed" })))]));
    if (errors.length === 0 && archiveCorpus) {
      const { BACKUP_GITHUB_SSH_HOST } = await import("@cairn/contract/config");
      const previousRemote = state.previous ? `git@${BACKUP_GITHUB_SSH_HOST}:${state.previous.repository.repository}.git` : undefined;
      const archive = await archiveWindowsCorpusState(home, attemptStorageName(state.run), await nodeId(), state.productStateInitiallyAbsent, { previousRemote });
      if (archive) {
        await appendFile(summary, "Windows corpus state preserved in this attempt's private archive.\n");
        if (archive.unrecordedEntries > 0) {
          await appendFile(summary, `Unrecorded Windows state entries preserved: ${archive.unrecordedEntries}.\n`);
        }
      }
    }
  }
  if (state.previous) {
    await savePreviousReceipt(runDirectory(), state.previous, state.outcomes);
  }
  if (errors.length > 0) throw new AggregateError(errors, errors.map(error => error instanceof Error ? error.message : String(error)).join("; "));
}

async function timed<Result>(label: string, operation: () => Promise<Result>): Promise<Result> {
  const started = Date.now();
  let exit = 1;
  try { const result = await operation(); exit = 0; return result; }
  finally { console.log(`[timing] ${new Date(started).toISOString()} exit=${exit} ms=${Date.now() - started} ${label}`); }
}

async function reinstall(state: State): Promise<void> {
  const owned = ownedRun(state);
  if (hasInstalledAccess(owned)) await timed("reinstall access recovery", () => recoverInstalledAccess(owned, "windows", state.run, state.inputs.cloudflareTokenFile));
  const path = join(home, ".config", "cairn", "config.json"), before = await readFile(path);
  const tasks = await timed("reinstall scheduled tasks before", () => windowsScheduledTasks(command));
  if (tasks.length === 0) throw new Error("Windows install has no scheduled task");
  delete state.bootstrapLog;
  await timed("reinstall install", () => install(state));
  if (state.bootstrapLog === undefined) throw new Error("Windows reinstall log is missing");
  if (!before.equals(await readFile(path))) throw new Error("Windows reinstall changed the config");
  const after = await timed("reinstall scheduled tasks after", () => windowsScheduledTasks(command));
  if (after.join() !== tasks.join()) throw new Error(`Windows reinstall changed scheduled tasks: ${tasks.join(", ")} became ${after.join(", ")}`);
}

async function publishMemberJoin(state: State): Promise<void> {
  if (!state.bootstrapLog) throw new Error("Windows install log is missing");
  const address = hostJoinAddress(await readFile(state.bootstrapLog, "utf8"));
  const folder = join(required("RUNNER_TEMP"), `cairn-pair-${state.run}`);
  await mkdir(folder, { mode: 0o700 });
  await writeFile(join(folder, "join-address.txt"), address, { flag: "wx", mode: 0o600 });
}

async function decidePair(): Promise<void> {
  const hostReady = process.env.CAIRN_HOST_READY === "true", control = process.env.CAIRN_PAIR_CONTROL;
  const deadline = pairReadinessDeadline();
  const member = hostReady && control !== "host"
    ? await waitForPairStep(PAIR_JOBS.member, PAIR_STEPS.memberReady, deadline) : "pending";
  const refusal = pairReadiness(hostReady, member, control);
  if (refusal !== undefined) return reportNotTested("Windows / Mac install pair", refusal);
  await appendFile(required("GITHUB_OUTPUT"), "ready=true\n");
}

async function recordJointOutcome(): Promise<void> {
  const approved = process.env.CAIRN_MEMBER_APPROVED === "true";
  const member = approved && await waitForPairStep(PAIR_JOBS.member, PAIR_STEPS.memberInstalled, Date.now() + PAIRED_MEMBER_APPROVAL_MS);
  const reason = !approved ? "Mac member approval unconfirmed" : member !== "ready" ? "Mac member installation unconfirmed"
    : process.env.CAIRN_PAIR_CONTROL === "after-install" ? "Joint outcome failed (forced)" : undefined;
  await appendFile(required("GITHUB_STEP_SUMMARY"), `Joint install and journey outcome: ${reason ?? "passed"}\n`);
  if (reason) throw new Error(reason);
}

/** The XDG_CONFIG_HOME Cairn's connector gives its herdr, read from the installed config's state feed pipe URL. */
export function installedHerdrConfigHome(stateFeedUrl: string): string {
  const pipe = decodeURIComponent(new URL(stateFeedUrl).pathname).replace(/^\/+\.\/pipe\//u, "");
  const herdrDirectory = win32.dirname(win32.normalize(pipe));
  if (!win32.isAbsolute(pipe) || win32.basename(herdrDirectory) !== "herdr") throw new Error(`installed herdr socket is not in a herdr folder: ${pipe}`);
  return win32.dirname(herdrDirectory);
}

/** herdr's server_not_running line, if a capture has one: such a capture holds no screen and is not saved. */
export const herdrCaptureProblem = (capture: string): string | undefined => /[^\n]*server_not_running[^\n]*/u.exec(capture)?.[0];

/** On a journey failure, saves the installed herdr's panes to a private file, or says why it could not. */
async function captureWindowsHerdr(run: string): Promise<void> {
  const capture = join(runDirectory(), `herdr-${run}-${randomUUID().slice(0, 8)}.log`);
  try {
    const installed = JSON.parse(await readFile(join(home, ".config/cairn/config.json"), "utf8")) as { daemon: { stateFeedUrl: string } };
    const text = await herdrCapture(join(required("LOCALAPPDATA"), "Cairn", "tools"), { ...process.env, XDG_CONFIG_HOME: installedHerdrConfigHome(installed.daemon.stateFeedUrl) });
    const problem = herdrCaptureProblem(text);
    if (problem !== undefined) throw new Error(`herdr has no server at the installed socket: ${problem}`);
    await writeFile(capture, text, { flag: "wx", mode: 0o600 });
    console.log(`Herdr capture: ${capture}`);
  } catch (captureError) { console.log(`Herdr capture failed: ${captureError instanceof Error ? captureError.message : "unknown error"}`); }
}

export async function runWindowsInstalledJourney(nodeId: string, spawnDirectory: string, workspace: string, execute = command): Promise<void> {
  if (!nodeId?.trim()) throw new Error("The setup answers have no node ID");
  await mkdir(spawnDirectory, { recursive: true, mode: 0o700 });
  const env = { ...process.env, CAIRN_INSTALLED_JOURNEY: "1", CAIRN_INSTALLED_STAND_IN: "1", CAIRN_REPLICA_NODE: nodeId,
    CAIRN_REPLICA_SPAWN_DIRECTORY: spawnDirectory, CAIRN_REPLICA_CONFIG: join(home, ".config", "cairn", "config.json") };
  let output: string;
  try { output = await execute(process.execPath, [join(workspace, "packages/journeys/node_modules/@playwright/test/cli.js"), "test",
    "--config", join(workspace, "packages/journeys/playwright.config.ts"), "--workers=1"], env, WINDOWS_INSTALL_CEILING_MS); }
  catch (error) {
    const log = join(spawnDirectory, `journey-${randomUUID()}.log`);
    const output = (error as { privateOutput?: string }).privateOutput;
    if (output !== undefined) await writeFile(log, output, { flag: "wx", mode: 0o600 });
    throw new Error(output === undefined ? "Installed journey failed; private output unavailable" : `Installed journey failed; private output: ${log}`, { cause: error });
  }
  const log = join(spawnDirectory, `journey-${randomUUID()}.log`);
  await writeFile(log, output, { flag: "wx", mode: 0o600 });
  for (const kind of ["claude", "codex"]) {
    if (!output.includes(`INSTALLED journey=installed-spawn node=${nodeId} agent=${kind} brief=submitted stopped=confirmed`)) {
      throw new Error(`Installed spawn journey did not confirm the ${kind} lane; private output: ${log}`);
    }
  }
}

function windowsInstalledLauncher(localAppData: string, missing?: Error): string {
  const launcher = join(localAppData, "Cairn", "bin", "cairn.cmd");
  if (!existsSync(launcher)) {
    throw missing ?? new Error(`Installed Cairn launcher is missing: ${launcher}`);
  }
  return launcher;
}

export async function checkWindowsInstalledCairn(localAppData: string): Promise<{ code: number; output: string }> {
  return runInstalledCairn(quote(windowsInstalledLauncher(localAppData)), "setup check --machine-only", MACHINE_CHECK_CEILING_MS);
}

export async function verifyWindowsHealth(build: string, expected: readonly string[] | undefined,
  version: () => Promise<{ code: number; output: string }>, running: () => Promise<string[]>, probe: () => Promise<void>): Promise<void> {
  const result = await version();
  const observed = /^cairn ([0-9a-f]{40})$/u.exec(result.output.trim())?.[1];
  if (result.code !== 0 || observed !== build) {
    throw new WindowsReceiptFailure("WINDOWS_HEALTH_BUILD", { cause: { selected: build, observed: observed ?? "unreadable" } });
  }
  if (!expected?.length) throw new WindowsReceiptFailure("WINDOWS_HEALTH_SERVICE_LIST");
  const tasks = new Set((await running()).map(name => name.toLowerCase()));
  if (expected.some(name => !tasks.has(`\\${name.toLowerCase()}`))) throw new WindowsReceiptFailure("WINDOWS_HEALTH_SERVICE");
  await probe();
}

async function windowsHealth(state: State): Promise<void> {
  await recordWindowsHealth(windowsStageWriter(), confirmed => verifyWindowsHealth(required("CAIRN_INSTALL_BUILD"), state.installedTasks, async () => {
    const launcher = windowsInstalledLauncher(required("LOCALAPPDATA"), new WindowsReceiptFailure("WINDOWS_HEALTH_LAUNCHER"));
    return runInstalledCairn(quote(launcher), "--version", HANG_CEILING_MS);
  }, () => windowsScheduledTasks(command, true), async () => {
    await configureInstalledFixtureOperator(swapOptions(), state.inputs.answersFile);
    await probeInstalledAccessHealth(ownedRun(state), "windows", state.run, state.inputs.cloudflareTokenFile, join(home, ".config/cairn/config.json"), confirmed);
  }));
}

function windowsHealthAccessCode(error: unknown): string | undefined {
  return error instanceof AccessFailure && isSafeAccessCode(error.code) ? error.code : undefined;
}

export async function recordWindowsHealth(record: WindowsStageWriter | undefined, check: (confirmed: () => Promise<void>) => Promise<void>): Promise<void> {
  let confirmed = false;
  try {
    await check(async () => { await record?.({ stage: "health", outcome: "passed" }); confirmed = true; });
  } catch (error) {
    const errorCode = windowsHealthAccessCode(error);
    if (!confirmed) await record?.({ stage: "health", outcome: "failed", ...(errorCode ? { errorCode } : {}) });
    if (error instanceof WindowsReceiptFailure && error.message === "WINDOWS_HEALTH_BUILD") console.error(JSON.stringify(error.cause));
    throw error;
  }
}

async function windowsUninstallEntry(newBuild: boolean, candidateCli: string | undefined): Promise<string> {
  const launcher = join(required("LOCALAPPDATA"), "Cairn", "bin", "cairn.cmd");
  return candidateCli === undefined && !newBuild && existsSync(launcher) ? quote(launcher)
    : `${quote(process.execPath)} ${quote(candidateCli ?? await publishedCli(publishedBuild(), runDirectory(), commandWithOutput))}`;
}

async function runInstalledCairn(entry: string, argumentsText: string, ceiling: number): Promise<{ code: number; output: string }> {
  // Each line is written as it arrives, so a ceiling hit still has the output printed so far.
  return installedCairnResult(await powershell(`$ErrorActionPreference='Continue'; & ${entry} ${argumentsText} 2>&1 | ForEach-Object { [Console]::Out.WriteLine([string]$_) }; $code=$LASTEXITCODE; $ErrorActionPreference='Stop'; [Console]::Out.WriteLine('${EXIT_LINE}' + $code)`, ceiling));
}

const EXIT_LINE = "Harness exit code: ";
export function installedCairnResult(text: string): { code: number; output: string } {
  const exit = /^([\s\S]*\n)?Harness exit code: (-?\d+)\s*$/u.exec(text);
  if (exit === null) throw new Error("Installed Cairn exit code missing from its output");
  return { code: Number(exit[2]), output: exit[1] ?? "" };
}

/** A ceiling hit keeps what the product printed before it was stopped; any other failure is rethrown. */
export function stoppedAtCeiling(error: unknown, ceiling: number): { output: string; stoppedMs: number } {
  const output = (error as { privateOutput?: unknown }).privateOutput;
  if ((error as Error).name !== "AbortError" || typeof output !== "string") throw error;
  return { output: `${output.trimEnd()}\n${STOPPED_LINE}${ceiling} ms ceiling\n`, stoppedMs: ceiling };
}
const STOPPED_LINE = "Harness: product uninstall stopped at its ";

async function uninstall(state: State): Promise<void> {
  if (!state.started) return;
  const record = windowsStageWriter();
  try { await runProductUninstall(state); }
  catch (error) {
    await record?.({ stage: "product-uninstall", outcome: "failed" }).catch(() => console.error("Uninstall receipt unavailable"));
    throw error;
  }
  await record?.({ stage: "product-uninstall", outcome: "passed" });
}

async function runProductUninstall(state: State): Promise<void> {
  for (const line of await keepServiceLogs(join(home, ".local", "state", "cairn", "logs"), name => join(runDirectory(), `${state.run}-${name}`))) console.log(line);
  const errors = await collectFailures([() => refreshWindowsSavedSignIns(state.signIns)]);
  const owned = ownedRun(state);
  if (hasInstalledAccess(owned)) errors.push(...await collectFailures([() => recoverInstalledAccess(owned, "windows", state.run, state.inputs.cloudflareTokenFile)]));
  errors.push(...await collectFailures([async () => {
    await persist(state);
    // Resolved first, so a download timeout is not read as the uninstall stopping.
    const entry = await windowsUninstallEntry(state.previous !== undefined, state.filesInstall?.cli);
    const result = await runInstalledCairn(entry, "uninstall --yes", WINDOWS_UNINSTALL_CEILING_MS)
      .catch((error: unknown) => stoppedAtCeiling(error, WINDOWS_UNINSTALL_CEILING_MS));
    if ("stoppedMs" in result) state.uninstallStoppedMs = result.stoppedMs; else state.uninstallCode = result.code;
    let uninstalled = "failure";
    try {
      if ("stoppedMs" in result) throw new Error(`Product uninstall stopped at its ${result.stoppedMs} ms ceiling`);
      requireWindowsUninstallConfirmation(result);
      uninstalled = "success";
    } catch (error) { errors.push(error); }
    state.uninstallLog = join(runDirectory(), `uninstall-${state.run}.log`);
    await writeFile(state.uninstallLog, result.output, { flag: "wx", mode: 0o600 });
    state.outcomes["product-uninstall"] = uninstalled;
    await persist(state);
    await appendFile(required("GITHUB_STEP_SUMMARY"), `Product uninstall: ${uninstalled}\n`);
  }]));
  if (errors.length > 0) throw new AggregateError(errors, errors.map(error => error instanceof Error ? error.message : String(error)).join("; "));
}

const standInLog = (runDirectory: string, run: string, stage: string) => join(runDirectory, `stand-in-${run}-${stage}.log`);
const panesLog = (runDirectory: string, run: string) => join(runDirectory, `panes-browser-${run}.log`);

export function windowsBrowserEvidence(state: Pick<State, "run" | "outcomes"> | undefined, runDirectory: string, accountHome: string, herdrConfigHome: string): Record<string, string> {
  const failed = state?.outcomes.browser === "failure";
  if (!failed) return {};
  return { ...browserFailureEvidence(true, join(accountHome, ".local", "state", "cairn", "logs"), herdrConfigHome), "stand-in-browser.log": standInLog(runDirectory, state.run, "browser") };
}

const failureDirectory = (run: string) => join(windowsHarnessDirectory(home, attemptStorageName(run)), "failure-captures");
const installedTools = () => join(required("LOCALAPPDATA"), "Cairn", "tools");

/** The installed herdr's config home, or a path naming why it is unknown, so the missing log's collection error carries the reason. */
const evidenceHerdrConfigHome = () => readFile(join(home, ".config/cairn/config.json"), "utf8")
  .then(text => installedHerdrConfigHome((JSON.parse(text) as { daemon: { stateFeedUrl: string } }).daemon.stateFeedUrl))
  .catch((error: unknown) => join(runDirectory(), `herdr-config-home-unknown-${(error as NodeJS.ErrnoException).code ?? "unparsed"}`));

/** A passing stage started both agents, so the stand-in must have received a request from each; a setup stage starts none and leaves it unused. */
async function withStandIn(stage: string, state: State, operation: () => Promise<void>, setupOnly = false): Promise<void> {
  const counts = join(runDirectory(), `stand-in-counts-${state.run}-${stage}.json`), log = standInLog(runDirectory(), state.run, stage);
  const standIn = await startStandIn(process.execPath, log, counts);
  let seen: Record<string, number> | undefined;
  try {
    if (!standIn.healthy) throw new Error("STAND_IN_UNAVAILABLE");
    await operation();
  } finally {
    // Reported rather than thrown, so the stage's own error is the one that surfaces; unread counts still fail below.
    const reported = (what: string) => (error: unknown) => { console.error(`${stage} stand-in ${what} failed: ${error instanceof Error ? error.message : String(error)}`); return undefined; };
    seen = await standIn.stop().catch(reported("stop"));
    const replies = await readFile(log, "utf8").then(text => text.split(/\r?\n/u).filter(line => line.startsWith("STAND_IN_REPLY ")), reported("log read"));
    await appendFile(required("GITHUB_STEP_SUMMARY"), `${stage} stand-in requests: ${JSON.stringify(seen ?? "unreadable")}; replies served: ${replies?.length ?? "unreadable"}\n`).catch(reported("summary"));
    for (const line of replies ?? []) console.log(line);
  }
  const agents: ("claude" | "codex")[] = ["claude", "codex"];
  const failures = standInFailures(standIn.healthy, seen, setupOnly ? [] : agents, {}, setupOnly ? agents : []);
  if (failures.length > 0) throw new Error(failures.join("; "));
}

async function run(stage: string, state: State): Promise<void> {
  if (stage === "save") await save(state);
  else if (stage === "clear-access") await clearReplicaAccessPolicies("windows", state.inputs.answersFile, state.inputs.cloudflareTokenFile);
  else if (stage === "install") await withStandIn(stage, state, () => install(state, windowsStageWriter()), true);
  else if (stage === "signins") await restore(state);
  else if (stage === "restore") {
    const errors = await collectFailures([
      () => restore(state, true),
      async () => {
        if (!state.previous) {
          if (!previousReleaseMode()) return;
          const repository = nightlyRepository(previousRepositoryOwner(), required("GITHUB_RUN_ID"), "windows");
          const failure = `Run repository deletion unconfirmed: ${repository}; no saved creation identity`;
          await appendFile(required("GITHUB_STEP_SUMMARY"), `${failure}\n`);
          throw new Error(failure);
        }
        await deleteNightlyRepository(state.previous.repository, previousRepositoryOwner(), required("GITHUB_RUN_ID"), "windows", command, required("GITHUB_STEP_SUMMARY"));
      },
    ]);
    if (errors.length > 0) throw new AggregateError(errors, "Windows restore or repository cleanup failed");
  }
  else if (stage === "reinstall") await withStandIn(stage, state, () => reinstall(state), true);
  else if (MACHINE_CHECK_STAGES.includes(stage)) {
    try {
      await withStandIn(stage, state, async () => {
        const result = await checkWindowsInstalledCairn(required("LOCALAPPDATA"));
        await keepMachineCheck(stage, result, join(runDirectory(), `${stage}-${state.run}.log`));
      });
    } catch (error) { await captureWindowsHerdr(state.run); throw error; }
  }
  else if (stage === "journey") {
    Object.assign(process.env, { CAIRN_FAILURE_CAPTURE_DIRECTORY: failureDirectory(state.run),
      CAIRN_INSTALLED_HERDR_TOOLS: installedTools(), CAIRN_INSTALLED_HERDR_CONFIG_HOME: await evidenceHerdrConfigHome() });
    process.env.CAIRN_INSTALLED_PRIVATE_OUTPUT = await installedOutputDirectory(ownedRun(state), "cli-output");
    const answers = JSON.parse(await readFile(state.inputs.answersFile, "utf8")) as { answers: { nodeId: string } };
    await requireWindowsClaudeSignIn();
    try { await withStandIn(stage, state, () => runWindowsInstalledJourney(answers.answers.nodeId, join(runDirectory(), `lanes-${state.run}`), harnessRoot)); }
    catch (error) {
      await captureWindowsHerdr(state.run);
      throw error;
    }
    await appendFile(required("GITHUB_STEP_SUMMARY"), "Installed CLI: both briefs submitted; stopped confirmed.\n");
  } else if (stage === "access") await probeInstalledAccess(ownedRun(state), "windows", state.run, state.inputs.cloudflareTokenFile, join(home, ".config/cairn/config.json"), harnessRoot, required("GITHUB_STEP_SUMMARY"), failureDirectory(state.run));
  else if (stage === "approve-member") await approveWindowsMember(state);
  else if (stage === "browser") {
    Object.assign(process.env, { CAIRN_FAILURE_CAPTURE_DIRECTORY: failureDirectory(state.run), CAIRN_INSTALLED_HERDR_TOOLS: join(required("LOCALAPPDATA"), "Cairn", "tools"), CAIRN_INSTALLED_HERDR_CONFIG_HOME: await evidenceHerdrConfigHome(), CAIRN_INSTALLED_PANES_LOG: panesLog(runDirectory(), state.run) });
    await proveSwapRecovery(swapOptions());
    await appendFile(required("GITHUB_STEP_SUMMARY"), "Sidecar swap: forced kill recovered; service, config and ingress restored.\n");
    await withStandIn(stage, state, () => runInstalledBrowserJourney(ownedRun(state), "windows", join(home, ".config/cairn/config.json"), state.inputs.answersFile, join(runDirectory(), `lanes-${state.run}`), harnessRoot, swapOptions(), pid => windowWatch?.register(pid, "browser")));
  }
  else if (stage === "uninstall") await uninstall(state);
  else if (stage === "verify") await verify(state);
  else throw new Error(`Unknown Windows install stage: ${stage}`);
}

const windowsSteps = ["inventory", "save", "clear-access", "install", "member-join", "signins", "machine-check", "journey", "access", "browser", "reinstall", "machine-check-reinstall", "approve-member", "product-uninstall", "uninstall", "verify", ...CHECK_STAGES, "restore"];
const directInstallStages = {
  filesInstall: "files-install",
  health: "health",
};
export const windowsStepRows = (outcomes: Record<string, string>): string => windowsSteps.map(name => `| ${name} | ${outcomes[name] ?? "not run"} |`).join("\n");

export function windowsFilesInstallResult(outcomes: Record<string, string>, build?: string): string {
  const outcome = outcomes["files-install"] ?? "not tested";
  return `Windows files and services: ${outcome}${outcome === "success" && build ? ` (${build})` : ""}\n`;
}

export function skipPreviousWindowsStep(stage: string, outcomes: Record<string, string>, env = process.env): boolean {
  if (!previousReleaseMode(env) || !["signins", "machine-check", "journey", "access", "browser", "reinstall", "machine-check-reinstall"].includes(stage)) return false;
  outcomes[stage] = "not run";
  return true;
}

async function summarize(state: State): Promise<void> {
  const observed = Object.values(state.windowCounts ?? {});
  const windowSummary = observed.length === 0 ? "Visible child windows: not observed" : `Visible child windows: ${observed.reduce((sum, value) => sum + value.count, 0)}; unattributed: ${observed.reduce((sum, value) => sum + value.unattributed, 0)}; observed stages: ${observed.length}/3`;
  const report = `\n| Windows install step | Result |\n| --- | --- |\n${windowsStepRows(state.outcomes)}\n${windowSummary}\n`
    + (process.env.CAIRN_WINDOWS_FILES_INSTALL === "true" ? windowsFilesInstallResult(state.outcomes, state.filesInstall?.build) : "");
  await appendFile(required("GITHUB_STEP_SUMMARY"), deployedSignInEnabled() ? inspectJourneyOutput([Buffer.from(report)], await evidenceSecrets()) : report);
  if (state.previous) {
    const staging = evidenceDirectory("cairn-uninstall-evidence-staging");
    await mkdir(staging, { recursive: true });
    await savePreviousReceipt(staging, state.previous, state.outcomes);
    const { publish } = await import("./install-macos-host-guest.mts");
    const withheld = await publish(staging, evidenceDirectory("cairn-uninstall-evidence"), await evidenceSecrets());
    if (withheld === undefined || withheld.length > 0) throw new Error("previous-release evidence could not be published");
  }
  if (!windowsRunCompleted(state.outcomes)) return;
  if (state.outcomes["files-install"] !== undefined && state.outcomes["check-signins"] !== "success") return;
  const owned = ownedRun(state);
  if (hasInstalledAccess(owned)) await rm(join(owned, "access"), { recursive: true });
  await disposeWindowsRun(state, runDirectory());
  await rename(statePath(), join(runDirectory(), `completed-${state.run}.json`));
}

/** Values that must not appear in the bundle; a missing file holds nothing to leak, an unreadable one refuses the bundle. */
async function evidenceSecrets(): Promise<string[]> {
  try {
    const inputs = parseWindowsReplicaInputs(JSON.parse(await readFile(required("CAIRN_WINDOWS_REPLICA_INPUT"), "utf8")));
    const legacy = [(await readFile(inputs.cloudflareTokenFile, "utf8")).trim(), (JSON.parse(await readFile(required("CAIRN_REPLICA_ACCESS_FILE"), "utf8")) as { clientSecret?: string }).clientSecret ?? "", ...await windowsAccountEvidenceSecrets()];
    return await signInPublicationSecrets(legacy, deployedSignInEnabled() ? () => readSignInEvidenceHistory(signInHistoryDirectory(runDirectory())) : undefined);
  } catch { return [""]; }
}

export async function windowsAccountEvidenceSecrets(): Promise<string[]> {
  const optional = (path: string) => readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? undefined : null);
  const values: (string | undefined)[] = [];
  const [hostsPath, certificatePath] = windowsSignInPaths(home);
  const hosts = await optional(hostsPath!);
  values.push(...(hosts === null ? [""] : [...(hosts ?? "").matchAll(/oauth_token:\s*(\S+)/gu)].map(match => match[1])));
  const certificate = await optional(certificatePath!);
  if (certificate !== undefined) {
    const pem = certificate?.trim() ?? "";
    values.push(pem);
    for (const block of pem.matchAll(/^-----BEGIN ([A-Z0-9 ]+)-----\r?\n([\s\S]*?)\r?\n-----END \1-----\r?$/gmu)) {
      const body = block[2]!.trim();
      values.push(body, body.replace(/\s+/gu, ""));
    }
  }
  const config = await optional(join(home, ".config", "cairn", "config.json"));
  try { values.push(config === undefined ? undefined : (JSON.parse(config ?? "") as { sidecar?: { authToken?: string } }).sidecar?.authToken); } catch { values.push(""); }
  return values.filter((value): value is string => value !== undefined);
}

/** This attempt's run state; undefined when the file is absent, unreadable or another attempt's. */
async function currentRunState(): Promise<State | undefined> {
  const saved = await readFile(statePath(), "utf8").then(text => JSON.parse(text) as State).catch(() => undefined);
  return saved?.run === attempt() ? saved : undefined;
}

const UNINSTALL_RESULT = "uninstall-result.json", UNINSTALL_OUTPUT = "uninstall-output.log", REVOKE_EVIDENCE = "sidecar-revoke.jsonl";
const revokeCapturePath = () => join(required("RUNNER_TEMP"), `cairn-revoke-capture-${attempt()}.jsonl`);

async function windowsAdmissionRegistry(profile: string): Promise<string> {
  const environment = { ...process.env, HOME: profile };
  const config = JSON.parse(await readFile(resolveConfigFilePath(environment), "utf8")) as CairnConfigInput;
  const state = resolveFleetStatePath(config.sidecar.fleet?.statePath, environment);
  return readFile(state, "utf8");
}

async function approveWindowsMember(state: State): Promise<void> {
  const approved = await approveMember({
    launcher: join(required("LOCALAPPDATA"), "Cairn", "bin", "cairn.cmd"),
    handoff: join(required("RUNNER_TEMP"), `cairn-member-handoff-${state.run}`, `cairn-member-${state.run}.enc`),
    run: state.run,
    evidence: join(required("RUNNER_TEMP"), `cairn-member-approval-evidence-${state.run}`, "terminal.log"),
    summary: required("GITHUB_STEP_SUMMARY"), machineName: required("CAIRN_MEMBER_MACHINE"),
  });
  if (adoptMode(process.env.CAIRN_MEMBER_ADOPT) === undefined) return;
  const { admitted } = parseRevocationDocument(await windowsAdmissionRegistry(home));
  const original = admitted.find(credential => credential.nodeId === approved.nodeId && credential.secretHash === approved.secretHash);
  if (original === undefined) throw new Error("Original adoption admission could not be confirmed");
  state.adoptionAdmission = { ...approved, credentialGeneration: original.credentialGeneration };
}

/**
 * Writes the member revoke excerpt from the live sidecar log before uninstall can remove it. The source is read only when
 * `state` is this attempt's started install; otherwise the capture records that no current attempt was found.
 */
export async function captureRevokeEvidence(state: Pick<State, "started" | "adoptionAdmission"> | undefined, profile: string, member: string | undefined, destination: string): Promise<void> {
  const text = state?.started === true ? await readRevokeEvidence(profile, member) : unavailableRevokeEvidence("no-current-attempt");
  await writeFile(destination, text, { mode: 0o600 });
  if (process.env.CAIRN_PRODUCT_PAIR === "windows-host" && process.env.CAIRN_PAIR_APPROVAL === "success") {
    const adopting = adoptMode(process.env.CAIRN_MEMBER_ADOPT);
    const confirmed = adopting === undefined ? pairRevokeConfirmed(text)
      : state?.started === true && member !== undefined && await windowsAdmissionRegistry(profile)
        .then(registry => admissionRetained(registry, member, state.adoptionAdmission)).catch(() => false);
    const evidence = windowsPairEvidence(confirmed ? adopting === undefined ? "passed" : `retained-${adopting}` : "failed");
    if (!evidence) throw new Error("Member admission receipt has no current run");
    await appendFile(required("GITHUB_OUTPUT"), `member-revoke=${JSON.stringify(evidence)}\n`);
    if (!confirmed) throw new Error(adopting === undefined ? "Member revoke unconfirmed" : "Retained admission unconfirmed");
  }
}

/**
 * Publishes the product uninstall's exit and output, plus the revoke capture when `revokeCapture` names one, through the
 * secret check; returns the job line and what left the bundle incomplete. A capture that was never written is published as
 * not-captured rather than missing. `begun` says a run state file exists, so a state that could not be read is a lost result
 * rather than an install that never started.
 */
export async function collectUninstallEvidence(state: Pick<State, "run" | "started" | "outcomes" | "uninstallCode" | "uninstallStoppedMs" | "uninstallLog" | "stageTimes"> | undefined,
  begun: boolean, staging: string, upload: string, secrets: string[], artifact: string, revokeCapture?: string): Promise<{ line: string; problems: string[] }> {
  const expectResult = state === undefined ? begun : state.started;
  const stopped = state?.uninstallStoppedMs === undefined ? undefined : `stopped at ${state.uninstallStoppedMs} ms ceiling`;
  const exit = !expectResult ? "not run" : state?.uninstallCode ?? stopped ?? "not captured";
  const uninstallTimes = Object.fromEntries(Object.entries(state?.stageTimes ?? {}).filter(([stage]) => stage === "uninstall" || stage === "verify"));
  await writeRunEvidence(staging, state && { stageTimes: uninstallTimes }, {
    [UNINSTALL_RESULT]: () => Promise.resolve(`${JSON.stringify({ run: state?.run ?? (begun ? "state file present but unreadable or another attempt's" : "no run state for this attempt"), artifact, productExit: exit,
      productUninstall: state?.outcomes["product-uninstall"] ?? (expectResult ? "not recorded" : "not run"),
      verification: state?.outcomes.verify ?? "not run" }, null, 2)}\n`),
    ...(revokeCapture === undefined ? {} : { [REVOKE_EVIDENCE]: () => readFile(revokeCapture, "utf8").catch((error: unknown) =>
      unavailableRevokeEvidence((error as NodeJS.ErrnoException).code === "ENOENT" ? "not-captured" : "capture-unreadable")) }),
    ...(expectResult ? {
      [UNINSTALL_OUTPUT]: () => state?.uninstallLog === undefined ? Promise.reject(new Error("not captured")) : readFile(state.uninstallLog, "utf8"),
      "uninstall-commands.jsonl": async () => {
        if (state?.uninstallLog === undefined) throw new Error("uninstall-commands.jsonl: uninstall output not captured");
        const output = await readFile(state.uninstallLog, "utf8");
        // The product names its command log only on exit, so a stopped uninstall records its last output line instead.
        if (state.uninstallStoppedMs !== undefined) return `${JSON.stringify({ source: "harness", stoppedAtCeilingMs: state.uninstallStoppedMs,
          lastOutputLine: output.split(/\r?\n/u).filter(line => line.trim() !== "" && !line.startsWith(STOPPED_LINE)).at(-1) ?? null })}\n`;
        await keepUninstallCommandLog(output, join(staging, "uninstall-commands.jsonl"));
        return readFile(join(staging, "uninstall-commands.jsonl"), "utf8");
      },
    } : {}),
  });
  const { publish } = await import("./install-macos-host-guest.mts");
  const withheld = await publish(staging, upload, secrets);
  const names = (await readdir(upload).catch(() => [] as string[])).sort();
  const expected = [UNINSTALL_RESULT, EVIDENCE.stepTimes, EVIDENCE.errors, ...(revokeCapture === undefined ? [] : [REVOKE_EVIDENCE]), ...(expectResult ? [UNINSTALL_OUTPUT, "uninstall-commands.jsonl"] : [])];
  const problems = withheld === undefined ? ["the secret check could not run, so nothing was published"] : [
    ...(exit === "not captured" ? ["the product uninstall exit was not captured"] : []),
    ...withheld.map(name => `${name} was withheld: it contains a secret value`),
    ...expected.filter(name => !names.includes(name) && !withheld.includes(name)).map(name => `${name} is missing`)];
  return { line: `Product uninstall exit: ${exit}; evidence artifact ${artifact}: ${names.join(", ") || "empty"}`, problems };
}

/** Includes verification even when the product uninstall itself succeeded. */
async function uninstallEvidence(): Promise<void> {
  const artifact = `windows-uninstall-evidence-${attemptStorageName()}`;
  const { line, problems } = await collectUninstallEvidence(await currentRunState(), existsSync(statePath()), evidenceDirectory("cairn-uninstall-evidence-staging"), evidenceDirectory("cairn-uninstall-evidence"), await evidenceSecrets(), artifact, revokeCapturePath());
  // The sidecar token is read from the config uninstall removes, so a clean uninstall leaves it out of the secret check.
  const report = existsSync(join(home, ".config", "cairn", "config.json")) ? line : `${line}; sidecar token not checked: no Cairn config present`;
  const checked = deployedSignInEnabled() ? inspectJourneyOutput([Buffer.from(report)], await evidenceSecrets()) : report;
  console.log(checked);
  await appendFile(required("GITHUB_STEP_SUMMARY"), `${checked}\n`);
  if (problems.length > 0) throw new Error(`Uninstall evidence incomplete: ${problems.join("; ")}`);
}

async function setupCommandEvidence(state: Pick<State, "started" | "previous"> | undefined, directory: string): Promise<string[]> {
  if (!state?.started || state.previous) return [];
  try {
    console.log(`Setup command log: ${await requireSetupCommandLog(join(directory, "setup-commands.jsonl"))} rows`);
    return [];
  } catch (error) { return [error instanceof Error ? error.message : "setup-commands.jsonl: check failed"]; }
}

export function setupCommandLogEvidence(receipts: string[], directory: string): Record<string, () => Promise<string>> {
  return {
    "install-receipt.jsonl": () => readFile(receipts[0]!, "utf8"),
    "setup-commands.jsonl": async () => {
      await keepSetupCommandLogs(receipts, join(directory, "setup-commands.jsonl"));
      return readFile(join(directory, "setup-commands.jsonl"), "utf8");
    },
  };
}

/** The install job's last harness step, pass or fail: the next job uninstalls, which removes the logs and services read here. */
async function evidence(): Promise<void> {
  const staging = windowsEvidenceStaging(required("RUNNER_TEMP"), attemptStorageName()), upload = evidenceDirectory("cairn-guest-evidence");
  const state = await currentRunState();
  const pilotLog = state?.filesInstall && state.started ? { [filesInstallLog]: join(runDirectory(), filesInstallLog) } : {};
  // A killed stage never persists its log path; the guest starts clean, so a single unclaimed bootstrap log is that stage's.
  const logs = (await readdir(runDirectory()).catch(() => [] as string[])).filter(name => /^bootstrap-.*\.log$/u.test(name)).map(name => join(runDirectory(), name));
  for (const stage of state === undefined ? [] : ["install", "reinstall"] as const) {
    const unclaimed = logs.filter(path => !Object.values(state!.bootstrapLogs ?? {}).includes(path));
    if (state!.bootstrapLogs?.[stage] === undefined && unclaimed.length === 1) (state!.bootstrapLogs ??= {})[stage] = unclaimed[0]!;
  }
  await writeRunEvidence(staging, state, {
    [EVIDENCE.services]: async () => {
      const found = JSON.parse(await powershell("$tasks=@(Get-ScheduledTask | ForEach-Object { $info=$_ | Get-ScheduledTaskInfo -ErrorAction SilentlyContinue; @{path=$_.TaskPath;name=$_.TaskName;state=[string]$_.State;lastRun=[string]$info.LastRunTime;lastResult=$info.LastTaskResult;nextRun=[string]$info.NextRunTime} }); "
        + "$services=@(Get-Service | Where-Object { $_.Name -match 'cairn' -or $_.DisplayName -match 'cairn' } | ForEach-Object { @{name=$_.Name;status=[string]$_.Status;start=[string]$_.StartType} }); ConvertTo-Json -InputObject @{tasks=$tasks;services=$services} -Depth 4")) as { tasks: { path: string; name: string }[]; services: unknown[] };
      const cairn = new Set(scheduledTaskInventory(JSON.stringify(found.tasks.map(task => ({ path: task.path, name: task.name })))));
      return `${JSON.stringify({ tasks: found.tasks.filter(task => cairn.has(`${task.path}${task.name}`)), services: found.services }, null, 2)}\n`;
    },
    [EVIDENCE.defender]: () => readFile(join(staging, EVIDENCE.defender), "utf8"),
    [EVIDENCE.processes]: () => powershell("Get-CimInstance Win32_Process | Sort-Object ProcessId | Format-Table ProcessId,ParentProcessId,SessionId,CreationDate,Name -AutoSize | Out-String -Width 220"),
    ...(state?.started && !state.previous ? setupCommandLogEvidence([join(required("LOCALAPPDATA"), "Cairn", "install-receipt.jsonl")], staging) : {}),
  }, { ...windowsBrowserEvidence(state, runDirectory(), home, await evidenceHerdrConfigHome()), ...pilotLog });
  const browserRan = state?.outcomes.browser === "success" || state?.outcomes.browser === "failure";
  const captures = state && {
    directory: failureDirectory(state.run),
    required: browserRan || Object.values(state.outcomes).includes("failure"),
  };
  await publishWindowsInstallEvidence(staging, upload, required("GITHUB_OUTPUT"), await evidenceSecrets(), state, Object.keys(pilotLog), captures,
    state && browserRan ? panesLog(runDirectory(), state.run) : undefined);
}

const captureName = /^[a-z0-9-]+-\d{4}(?:-\d{2}){2}t\d{2}(?:-\d{2}){2}-\d{3}z-[a-f0-9-]{36}-(?:(?:desktop|page)\.png|panes\.txt|trust\.json|cpu\.txt)$/u;
const captureTarget = /^(?:(?:desktop|page)\.png|panes\.txt|trust\.json|cpu\.txt)$/u;

function captureDelivery(receipt: string, browserRan: boolean) {
  const browserLabels = browserAgents.map(kind => `browser-${kind}-spawn`);
  const labels = new Set([...windowsSteps, ...Object.values(directInstallStages), ...browserLabels, "readiness", "cli-spawn", "access-browser"]);
  const finalDesktops = new Set(browserRan ? browserLabels : []);
  const names = new Set<string>();
  const problems: string[] = [];
  if (!receipt.trim()) throw new Error("Empty capture receipt");
  const rows = receipt.trim().split(/\r?\n/u).map(line => {
    const row = JSON.parse(line) as { label?: unknown; timestamp?: unknown; results?: { status?: unknown; file?: unknown; target?: unknown }[] };
    const label = row?.label, timestamp = row?.timestamp;
    if (typeof label !== "string" || !labels.has(label) || typeof timestamp !== "string"
      || new Date(timestamp).toISOString() !== timestamp || !Array.isArray(row.results)) throw new Error("Invalid capture receipt row");
    const prefix = `${label}-${timestamp.toLowerCase().replace(/[:.]/gu, "-")}-`;
    const results = row.results.map(result => {
      const target = result?.target, status = result?.status, file = result?.file;
      if (typeof target !== "string" || !captureTarget.test(target)) throw new Error("Invalid capture receipt target");
      if (target === "desktop.png" && browserLabels.includes(label)) {
        finalDesktops.delete(label);
        if (status === "missing") problems.push(`Missing capture: ${label} desktop.png`);
      }
      if (status === "missing") return { target, status };
      if (status !== "saved" || typeof file !== "string" || !captureName.test(file) || !file.startsWith(prefix) || !file.endsWith(`-${target}`)) {
        throw new Error("Invalid capture receipt result");
      }
      names.add(file);
      return { target, status, file };
    });
    return JSON.stringify({ label, timestamp, results });
  });
  for (const label of finalDesktops) problems.push(`Missing capture: ${label} desktop.png`);
  return { names, problems, metadata: rows.join("\n") + "\n" };
}

async function publishSavedCaptures(names: Set<string>, source: string, upload: string): Promise<string[]> {
  const problems: string[] = [];
  let key: Buffer | undefined;
  for (const name of names) {
    const file = join(source, name), destination = join(upload, `${name}.enc`);
    await rm(destination, { force: true });
    const bytes = await lstat(file).then(info => info.isFile() ? readFile(file) : undefined).catch(() => undefined);
    if (!bytes?.length) {
      problems.push(`Missing capture: ${name}`);
      continue;
    }
    try {
      key ??= await readInstallScreenKey();
      await writeFile(destination, encryptInstallScreen(bytes, key), { flag: "wx", mode: 0o600 });
    } catch {
      await rm(destination, { force: true });
      problems.push(`Could not encrypt or write capture: ${name}`);
    }
  }
  return problems;
}

export async function publishWindowsInstallEvidence(staging: string, upload: string, output: string, secrets: string[],
  state?: Pick<State, "filesInstall" | "started" | "stageTimes" | "previous">, pilotLogs: string[] = [], captures?: { directory: string; required: boolean }, paneCapture?: string): Promise<void> {
  const { publish } = await import("./install-macos-host-guest.mts");
  const stagedReceipt = join(staging, failureReceipt);
  await rm(stagedReceipt, { force: true });
  await rm(join(upload, failureReceipt), { force: true });
  let delivery: ReturnType<typeof captureDelivery> | undefined;
  const captureProblems: string[] = [];
  if (captures) {
    try {
      const source = join(captures.directory, failureReceipt);
      if (!(await lstat(source)).isFile()) throw new Error("Capture receipt is not a regular file");
      const text = await readFile(source, "utf8");
      try { delivery = captureDelivery(text, paneCapture !== undefined); }
      catch { captureProblems.push(`Invalid capture receipt: ${failureReceipt}`); }
      if (delivery) await writeFile(stagedReceipt, delivery.metadata, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (captures.required || (error as NodeJS.ErrnoException).code !== "ENOENT") {
        captureProblems.push(`Missing or unreadable capture receipt: ${failureReceipt}`);
      }
    }
  }
  const paneProblems = await publishBrowserScreens(upload, paneCapture);
  const withheld = await publish(staging, upload, secrets, { requireReadableStaging: true });
  if (withheld === undefined) throw new Error("Install evidence incomplete: the secret check could not run");
  if (captures && delivery && !withheld.includes(failureReceipt)) {
    captureProblems.push(...delivery.problems, ...await publishSavedCaptures(delivery.names, captures.directory, upload));
  }
  const commandLogProblems = await setupCommandEvidence(state, upload);
  const names = await readdir(upload).catch((): string[] => []);
  const logProblems = [...pilotLogs, EVIDENCE.defender, EVIDENCE.services, EVIDENCE.processes].filter(name => !names.includes(name)).map(name => `${name} is missing`);
  const problems = [...commandLogProblems, ...logProblems, ...paneProblems, ...captureProblems, ...withheld.map(name => `${name} was withheld: it contains a secret value`),
    ...missingEvidence(names, state?.filesInstall === undefined && (state?.started === true || state?.stageTimes?.install !== undefined))];
  if (names.length > 0) {
    await writeFile(join(upload, "bundle-status.txt"), inspectJourneyOutput([Buffer.from(bundleStatus(problems))], secrets), { flag: "wx", mode: 0o600 });
    await appendFile(output, "upload_ready=true\n");
  }
  if (problems.length > 0) throw new Error(`Install evidence incomplete: ${problems.join("; ")}`);
  console.log(`Install evidence ready: ${(await readdir(upload)).sort().join(", ")}`);
}

function requireWindowsPaths(): void {
  const problems: string[] = [];
  if (process.env.HOME !== undefined) problems.push("Windows install requires HOME absent in the runner session");
  for (const [name, expected] of [["XDG_CONFIG_HOME", join(home, ".config")], ["XDG_STATE_HOME", join(home, ".local", "state")]]) {
    if (process.env[name!] && resolve(process.env[name!]!) !== expected) problems.push(`Windows replica requires the default ${name}`);
  }
  if (problems.length) throw new Error(problems.join("; "));
}

async function recordWindowsReadiness(
  checks: readonly { name: ReadyCheck; run: () => Promise<void> }[],
  selection?: { machine: InstallMachine; directory: string },
): Promise<void> {
  let result: StageResult = { stage: "machine-ready", outcome: "passed" };
  try {
    for (const { name, run } of checks) {
      try { await timed(name, run); }
      catch (error) {
        const errorCode = error instanceof Error && isWindowsReadinessCode(name, error.message) ? error.message : undefined;
        result = { stage: "machine-ready", outcome: "blocked", check: name, ...(errorCode ? { errorCode } : {}) };
        if (name === "security-state") process.exitCode = 1;
        throw new Error(errorCode ? `${name}, ${errorCode}` : name);
      }
    }
  } finally {
    if (selection) await writeReceiptFile(selection.directory, "machine-ready.json", { ...selection.machine, ...result });
  }
}

async function recordWindowsEdition(): Promise<void> {
  const args = powershellArgs(
    "$os=Get-CimInstance Win32_OperatingSystem; "
    + "if ($os.ProductType -in 2,3) { [Console]::Out.Write([string]$os.ProductType) } "
    + "elseif ($os.ProductType -eq 1 -and $os.Caption -match '\\bWindows (10|11)\\b') { [Console]::Out.Write($Matches[1]) }",
  );
  const observation = (await commandWithOutput("powershell.exe", args).catch(() => undefined))?.output;
  if (windowsEditionLabel(observation)) await appendFile(required("GITHUB_OUTPUT"), `windows-edition=${attempt()}:${observation}\n`);
}

type WindowsImageRecord = { id?: unknown; defender?: { realTimeProtectionEnabled?: unknown } };
type DefenderStatus = { RealTimeProtectionEnabled?: unknown; AntivirusSignatureVersion?: unknown };

function imageProtection(image: string, imageRecord: string): boolean | undefined {
  const record = parseReceiptJson(imageRecord) as WindowsImageRecord | undefined;
  const protection = record?.defender?.realTimeProtectionEnabled;
  return record?.id === image && typeof protection === "boolean" ? protection : undefined;
}

async function readDefenderStatus(): Promise<DefenderStatus | undefined> {
  const output = await powershell(
    "Get-MpComputerStatus | Select-Object RealTimeProtectionEnabled, AntivirusSignatureVersion | ConvertTo-Json -Compress",
  ).catch(() => "");
  return parseReceiptJson(output) as DefenderStatus | undefined;
}

async function refuseWindowsSecurity(code: WindowsSecurityCode, actionsSummary: string | undefined): Promise<never> {
  const summary = actionsSummary ?? required("GITHUB_STEP_SUMMARY");
  const rebuild = code === windowsSecurityCodes.baselineMissing ? "" : "image needs rebuild\n";
  const pairedCode = summary === process.env.GITHUB_STEP_SUMMARY ? "" : `${code}\n`;
  if (rebuild || pairedCode) await appendFile(summary, rebuild + pairedCode);
  throw new Error(code);
}

async function checkWindowsSecurityState(receiptImage: string | undefined, actionsSummary: string | undefined): Promise<void> {
  const { CAIRN_WINDOWS_READINESS_MACHINE: identity, CAIRN_WINDOWS_IMAGE_RECORD: imageRecord = "" } = process.env;
  const image = receiptImage ?? (identity ? windowsReceiptMachine(parseReceiptJson(identity))?.image : undefined);
  const expected = image === undefined ? undefined : imageProtection(image, imageRecord);
  const baselineRequired = Boolean(imageRecord) || (image === undefined ? Boolean(identity) : !hyperVImage.test(image));
  if (expected === undefined && baselineRequired) {
    return refuseWindowsSecurity(windowsSecurityCodes.baselineMissing, actionsSummary);
  }
  const status = await readDefenderStatus();
  const protection = status?.RealTimeProtectionEnabled;
  const definitions = status?.AntivirusSignatureVersion;
  if (typeof protection !== "boolean" || typeof definitions !== "string" || !/^\d{1,10}(?:\.\d{1,10}){3}$/u.test(definitions)) {
    return refuseWindowsSecurity(windowsSecurityCodes.stateUnreadable, actionsSummary);
  }
  if (expected !== undefined && protection !== expected) return refuseWindowsSecurity(windowsSecurityCodes.protectionDrift, actionsSummary);
  const directory = windowsEvidenceStaging(required("RUNNER_TEMP"), attemptStorageName());
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, EVIDENCE.defender), `Real-time protection: ${protection}\nDefinitions: ${definitions}\n`);
}

async function windowsPreflight(actionsSummary: string | undefined): Promise<void> {
  await timed("windows-edition", recordWindowsEdition);
  const selection = windowsReceiptSelection();
  let inputs: Inputs;
  await recordWindowsReadiness([
    { name: "guest-preparation", run: async () => {
      inputs = parseWindowsReplicaInputs(JSON.parse(await readFile(required("CAIRN_WINDOWS_REPLICA_INPUT"), "utf8")));
    } },
    { name: "desktop-session", run: () => session(inputs) },
    { name: "guest-preparation", run: async () => {
      requireWindowsPaths();
      const { document, destination } = await readInstalledAccessAnswers(inputs.answersFile, "windows");
      if (adoptMode(process.env.CAIRN_MEMBER_ADOPT) !== undefined) requireAdoptionGatewayFixture(document.answers, destination);
      await checkInstalledAccessCredentials("windows", inputs.cloudflareTokenFile);
      await cleanInventory();
      if (process.env.CAIRN_PAIRED_INSTALL === "true") memberHandoffKey();
    } },
    { name: "security-state", run: () => checkWindowsSecurityState(selection?.machine.image, actionsSummary) },
  ], selection);
}

export function requireAdoptionGatewayFixture(answers: unknown, destination: { modelGatewayMachine?: unknown }): void {
  const { nodeId, gatewayKinds } = answers as { nodeId?: unknown; gatewayKinds?: unknown };
  if (typeof nodeId !== "string" || nodeId.length === 0 || destination.modelGatewayMachine !== nodeId
    || !Array.isArray(gatewayKinds) || gatewayKinds.length === 0 || !gatewayKinds.every(kind => kind === "claude" || kind === "codex")) {
    throw new Error("Mac member adoption needs a Windows model gateway");
  }
}

function requireInstallingAttempt(): void {
  const installingAttempt = process.env.CAIRN_WINDOWS_INSTALL_ATTEMPT;
  if (installingAttempt && installingAttempt !== required("GITHUB_RUN_ATTEMPT")) {
    throw new Error("Windows teardown belongs to an earlier attempt. Rerun all jobs after checking the installing runner.");
  }
}

async function stageState(stage: string): Promise<State | undefined> {
  if (stage === "inventory") return inventory();
  if (existsSync(statePath())) return stateForRun();
  if (process.env.CAIRN_WINDOWS_INSTALL_ATTEMPT) throw new Error("Windows teardown state is missing for the installing attempt");
  if (!["uninstall", "verify", "restore", "summary"].includes(stage)) throw new Error("Infrastructure skip: Windows install did not begin");
  await appendFile(required("GITHUB_STEP_SUMMARY"), `${stage}: not run; Windows install did not begin.\n`);
  return undefined;
}

async function confirmCleanupSignIns(): Promise<void> {
  await requireWindowsClaudeSignIn();
  if (process.env.CAIRN_WINDOWS_FILES_INSTALL === "true") {
    const state = await stateForRun();
    state.outcomes["check-signins"] = "success";
    await persist(state);
  }
  await appendFile(required("GITHUB_OUTPUT"), "ready=true\n");
}

async function reportWindowsReadiness(stage: "preflight" | "resume-preflight", actionsSummary: string | undefined): Promise<void> {
  const ready = await machineReady("Windows host", async () => {
    if (process.platform !== "win32") throw new Error("Windows desktop runner required");
    if (stage === "preflight") return windowsPreflight(actionsSummary);
    requireWindowsPaths();
    requireInstallingAttempt();
    await stateForRun();
  });
  if (ready) await appendFile(required("GITHUB_OUTPUT"), "ready=true\n");
}

async function main(): Promise<void> {
  const actionsSummary = process.env.GITHUB_STEP_SUMMARY;
  if (process.env.CAIRN_PRODUCT_PAIR === "windows-host") process.env.GITHUB_STEP_SUMMARY = join(required("RUNNER_TEMP"), `pair-summary-${randomUUID()}.log`);
  const stage = process.argv[2], started = Date.now();
  if (!stage) throw new Error("Windows install stage is required");
  switch (stage) {
    case "pair-decision": return decidePair();
    case "pair-release": return requirePairDeadline(pairReadinessDeadline());
    case "pair-outcome": return recordJointOutcome();
  }
  if (stage === "preflight" || stage === "resume-preflight") return reportWindowsReadiness(stage, actionsSummary);
  if (process.platform !== "win32") throw new Error("Windows install requires the Windows desktop runner");
  if (stage === "receipt-selection") return initializeWindowsReceipts();
  requireWindowsPaths();
  requireInstallingAttempt();
  if (stage === "evidence") { await evidence(); return; }
  if (stage === "uninstall-evidence") { await uninstallEvidence(); return; }
  if (stage === "revoke-evidence") { await captureRevokeEvidence(await currentRunState(), home, process.env.CAIRN_MEMBER_MACHINE, revokeCapturePath()); return; }
  if (stage === "release-cloud") {
    await appendFile(required("GITHUB_STEP_SUMMARY"), `${await releaseCloudRun(statePath(), attempt())}\n`);
    return;
  }
  if (stage === "check-signins") { await confirmCleanupSignIns(); return; }
  if (stage === "install-started") {
    const state = await stateForRun();
    await appendFile(required("GITHUB_OUTPUT"), `started=${state.started}\n`);
    return;
  }
  const state = await stageState(stage);
  if (state === undefined) return;
  if (stage === "summary") { await summarize(state); return; }
  const currentState = state;
  if (skipPreviousWindowsStep(stage, state.outcomes)) {
    await persist(state);
    await appendFile(required("GITHUB_STEP_SUMMARY"), `${stage}: not run in previous-release mode.\n`);
    return;
  }
  let failure: { error: unknown } | undefined;
  try {
    if (stage === "browser" || stage === directInstallStages.filesInstall) {
      state.outcomes[stage] = "failure";
      await persist(state);
    }
    if (["install", "browser", "reinstall"].includes(stage)) windowWatch = await startWindowsWindowWatch(state.windowRoots ?? []);
    const errors = await collectFailures([
      () => withStageRecovery(stage, () => recoverSwapAtStageEntry(stage, swapOptions().stateDirectory, swapOptions), async () => {
        if (stage === "member-join") await publishMemberJoin(currentState);
        else if (stage === directInstallStages.filesInstall) await withStandIn(stage, currentState, () => installFilesAndServices(currentState), true);
        else if (stage === directInstallStages.health) await windowsHealth(currentState);
        else if (stage !== "inventory") await run(stage, currentState);
      }),
      async () => { if (["reinstall", "journey", "access", "browser"].includes(stage)) await timed(`${stage} sign-in refresh`, () => refreshWindowsSavedSignIns(currentState.signIns)); },
      async () => {
        if (!windowWatch) return;
        const observation = await windowWatch.stop();
        windowWatch = undefined;
        currentState.windowRoots = observation.roots;
        const report = windowsWindowReport(observation, process.env.CAIRN_WINDOWS_WINDOW_ENFORCE === "1");
        (currentState.windowCounts ??= {})[stage] = { count: report.count, unattributed: report.unattributed };
        await writeFile(join(runDirectory(), `windows-${state.run}-${stage}.json`), JSON.stringify(observation, null, 2), { flag: "wx", mode: 0o600 });
        console.log(report.log);
        await appendFile(required("GITHUB_STEP_SUMMARY"), `\n${stage}: ${report.log.split("\n").at(-1)}\n`);
        if (report.failure) throw new Error(report.failure);
      },
    ]);
    if (errors.length > 0) throw new AggregateError(errors, errors.map(error => error instanceof AccessFailure ? safeAccessError(error) : error instanceof Error ? error.message : String(error)).join("; "));
    state.outcomes[stage] = "success";
  } catch (error) {
    state.outcomes[stage] = "failure";
    failure = { error };
    await keepFailureCapture(stage, async () => {
      const lanes = [join(runDirectory(), `lanes-${state.run}`, `nightly-${process.env.GITHUB_RUN_ID}-${stage === "browser" ? "web-" : ""}claude`)];
      await saveCapture(failureDirectory(state.run), stage, captureTargets(lanes, await evidenceHerdrConfigHome(), process.env.LOCALAPPDATA ? installedTools() : undefined).failure);
    });
  }
  recordStage(state, stage, started, failure);
  await persist(state).catch((error: unknown) => {
    if (!failure) throw error;
    console.error("Stage result could not be saved");
  });
  if (failure) throw failure.error;
}

export type WindowProcess = { pid: number; started: string; name?: string };
export type WindowRoot = WindowProcess & { kind: "install" | "browser" };
export type WindowRecord = { handle: string; title: string; pid: number; chain: WindowProcess[]; complete: boolean; unresolvedPid?: number };
export type WindowObservation = { roots: WindowRoot[]; windows: WindowRecord[]; missingRoots: number };

export function windowsWindowReport(observation: WindowObservation, enforce = false): { count: number; unattributed: number; log: string; failure?: string } {
  let count = 0, unattributed = observation.missingRoots;
  const lines = observation.windows.map(window => {
    const matches = observation.roots.filter(root => window.chain.some(parent => parent.pid === root.pid && parent.started === root.started));
    const excluded = matches.some(root => root.kind === "browser");
    const owned = !excluded && matches.some(root => root.kind === "install");
    if (owned) count++;
    else if (!excluded && !window.complete) unattributed++;
    return JSON.stringify({ ...window, attribution: excluded ? "browser" : owned ? "install" : window.complete ? "other" : "unattributed" });
  });
  const log = [...lines, `Visible child windows: ${count}; unattributed: ${unattributed}; enforcement: ${enforce ? "on" : "off"}`].join("\n");
  const unanchored = !observation.roots.some(root => root.kind === "install") || observation.missingRoots > 0;
  const failure = !enforce ? undefined : count > 0 ? `Visible child window check failed: ${log}` : unanchored ? `Visible child window check could not identify an install root: ${log}` : undefined;
  return { count, unattributed, log, ...(failure ? { failure } : {}) };
}

export async function reportWindowsBrowserRoot(browser: Browser): Promise<void> {
  if (process.platform !== "win32" || process.env.CAIRN_WINDOWS_WINDOW_WATCH !== "1") return;
  const session = await browser.newBrowserCDPSession();
  try {
    const { processInfo } = await session.send("SystemInfo.getProcessInfo");
    const root = processInfo.find(info => info.type === "browser");
    if (!root || !Number.isSafeInteger(root.id) || root.id <= 0) throw new Error("Journey browser root is unavailable");
    console.log(`CAIRN_WINDOW_BROWSER_ROOT ${root.id}`);
  } finally { await session.detach(); }
}

// EVENT_OBJECT_SHOW preserves flashes that a periodic EnumWindows scan misses.
export const WINDOWS_WINDOW_WATCH_SOURCE = String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public class CairnWindowWatch {
  public class Identity { public int pid; public string started; public string name; }
  public class Observation { public string handle; public string title; public int pid; public Identity[] chain; public bool complete; public int unresolvedPid; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct ProcessEntry {
    public uint size, usage, processId; public UIntPtr heap; public uint moduleId, threads, parentId; public int priority; public uint flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string executable;
  }
  [StructLayout(LayoutKind.Sequential)] struct Message { public IntPtr window; public uint message; public UIntPtr word; public IntPtr parameter; public uint time; public int pointX, pointY; public uint privateData; }
  delegate void HookCallback(IntPtr hook, uint eventId, IntPtr window, int objectId, int childId, uint thread, uint time);
  [DllImport("user32.dll", SetLastError=true)] static extern IntPtr SetWinEventHook(uint first, uint last, IntPtr module, HookCallback callback, uint process, uint thread, uint flags);
  [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int maximum);
  [DllImport("user32.dll")] static extern bool PeekMessage(out Message message, IntPtr window, uint first, uint last, uint remove);
  [DllImport("user32.dll")] static extern bool TranslateMessage(ref Message message);
  [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref Message message);
  [DllImport("user32.dll")] static extern uint MsgWaitForMultipleObjectsEx(uint count, IntPtr handles, uint milliseconds, uint wake, uint flags);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint process);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern bool Process32First(IntPtr snapshot, ref ProcessEntry entry);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry entry);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  static HookCallback callback = Shown;
  static GCHandle callbackHandle;
  static IntPtr hook;
  public static ConcurrentQueue<Observation> records = new ConcurrentQueue<Observation>();
  public static ConcurrentQueue<string> commands = new ConcurrentQueue<string>();
  public static volatile string failure;
  public static Identity Identify(int processId) {
    using (Process process = Process.GetProcessById(processId)) {
      return new Identity { pid=processId, started=process.StartTime.ToUniversalTime().Ticks.ToString(), name=process.ProcessName };
    }
  }
  static void Shown(IntPtr eventHook, uint eventId, IntPtr window, int objectId, int childId, uint thread, uint time) {
    if (window == IntPtr.Zero || objectId != 0 || childId != 0) return;
    IntPtr ancestor=GetAncestor(window, 2);
    if (ancestor != IntPtr.Zero && ancestor != window) return;
    try {
      uint processId; GetWindowThreadProcessId(window, out processId);
      var title = new StringBuilder(1024); GetWindowText(window, title, title.Capacity);
      var parents = new Dictionary<int,int>();
      IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
      if (snapshot == new IntPtr(-1)) throw new InvalidOperationException("Process snapshot failed");
      try {
        var entry = new ProcessEntry(); entry.size = (uint)Marshal.SizeOf(typeof(ProcessEntry));
        if (!Process32First(snapshot, ref entry)) throw new InvalidOperationException("Process snapshot empty");
        do { parents[(int)entry.processId] = (int)entry.parentId; } while (Process32Next(snapshot, ref entry));
      } finally { CloseHandle(snapshot); }
      var chain = new List<Identity>(); var seen = new HashSet<int>(); int current = (int)processId;
      bool complete = false;
      while (current > 0 && seen.Add(current)) {
        Identity identity;
        try { identity = Identify(current); } catch { break; }
        if (chain.Count > 0 && long.Parse(identity.started) > long.Parse(chain[chain.Count-1].started)) break;
        chain.Add(identity);
        int parent; if (!parents.TryGetValue(current, out parent)) break;
        if (parent == 0) { complete=true; break; }
        current=parent;
      }
      records.Enqueue(new Observation { handle=window.ToInt64().ToString(), title=title.ToString(), pid=(int)processId, chain=chain.ToArray(), complete=complete, unresolvedPid=complete ? 0 : current });
    } catch (Exception error) { failure=error.Message; }
  }
  public static void Start() {
    callbackHandle=GCHandle.Alloc(callback);
    hook=SetWinEventHook(0x8002, 0x8002, IntPtr.Zero, callback, 0, 0, 0);
    if (hook == IntPtr.Zero) { callbackHandle.Free(); throw new InvalidOperationException("SetWinEventHook failed"); }
    // Console input blocks even through ReadLineAsync; the hook thread must keep pumping.
    var input = new Thread(ReadCommands); input.IsBackground=true; input.Start();
  }
  static void ReadCommands() {
    try {
      while (true) {
        string command=Console.ReadLine(); commands.Enqueue(command ?? "closed");
        if (command == null || command == "stop") return;
      }
    } catch (Exception error) { failure=error.Message; }
  }
  public static void Pump() {
    Message message;
    while (PeekMessage(out message, IntPtr.Zero, 0, 0, 1)) { TranslateMessage(ref message); DispatchMessage(ref message); }
    if (failure != null) throw new InvalidOperationException(failure);
  }
  public static void Wait() { MsgWaitForMultipleObjectsEx(0, IntPtr.Zero, 50, 0x04FF, 4); }
  public static void Stop() {
    Pump();
    if (!UnhookWinEvent(hook)) throw new InvalidOperationException("UnhookWinEvent failed");
    callbackHandle.Free();
  }
}
'@
[CairnWindowWatch]::Start()
try {
  @{type='ready'} | ConvertTo-Json -Compress
  $stopping=$false
  while (-not $stopping) {
    [CairnWindowWatch]::Pump()
    $record=$null
    while ([CairnWindowWatch]::records.TryDequeue([ref]$record)) { @{type='window';value=$record} | ConvertTo-Json -Depth 8 -Compress }
    $command=$null
    if ([CairnWindowWatch]::commands.TryDequeue([ref]$command)) {
      if ($command -eq 'stop') { $stopping=$true }
      elseif ($command -eq 'closed') { throw 'Watcher control pipe closed' }
      else {
        $parts=$command.Split('|')
        try { $identity=[CairnWindowWatch]::Identify([int]$parts[1]); @{type='root';value=@{pid=$identity.pid;started=$identity.started;kind=$parts[0]}} | ConvertTo-Json -Compress }
        catch { @{type='missing-root';pid=[int]$parts[1]} | ConvertTo-Json -Compress }
      }
    } else { [CairnWindowWatch]::Wait() }
  }
} finally { [CairnWindowWatch]::Stop() }
$record=$null
while ([CairnWindowWatch]::records.TryDequeue([ref]$record)) { @{type='window';value=$record} | ConvertTo-Json -Depth 8 -Compress }
@{type='stopped'} | ConvertTo-Json -Compress
`;

export async function startWindowsWindowWatch(roots: WindowRoot[]) {
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(WINDOWS_WINDOW_WATCH_SOURCE, "utf16le").toString("base64")],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const observation: WindowObservation = { roots: [...roots], windows: [], missingRoots: 0 };
  let ready = false, stopped = false, diagnostic = "";
  let readyResolve!: () => void, readyReject!: (error: Error) => void;
  const readiness = new Promise<void>((resolveReady, rejectReady) => { readyResolve = resolveReady; readyReject = rejectReady; });
  let failure: Error | undefined;
  const fail = (error: Error) => { failure ??= error; readyReject(error); child.kill(); };
  const ceiling = setTimeout(() => fail(new Error("Window watcher did not become ready")), HANG_CEILING_MS);
  child.stderr.on("data", chunk => { diagnostic += String(chunk); });
  child.stdin.on("error", fail);
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    try {
      const message = JSON.parse(line) as { type: string; value: WindowRecord & WindowRoot };
      if (message.type === "ready" && !ready) { ready = true; clearTimeout(ceiling); readyResolve(); }
      else if (message.type === "window") observation.windows.push(message.value);
      else if (message.type === "root") observation.roots.push(message.value);
      else if (message.type === "missing-root") observation.missingRoots++;
      else if (message.type === "stopped") stopped = true;
      else throw new Error("Invalid window watcher response");
    } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
  });
  const finished = new Promise<void>((resolveFinished, rejectFinished) => {
    child.once("error", fail);
    child.once("close", code => {
      clearTimeout(ceiling); lines.close();
      const error = failure ?? (code !== 0 || !ready || !stopped ? new Error(`Window watcher incomplete (exit ${code}): ${diagnostic}`) : undefined);
      if (error) { readyReject(error); rejectFinished(error); } else resolveFinished();
    });
  });
  void finished.catch(() => {});
  await readiness;
  return {
    register: (pid: number, kind: WindowRoot["kind"]) => { child.stdin.write(`${kind}|${pid}\n`); },
    stop: async () => {
      const shutdown = setTimeout(() => fail(new Error("Window watcher did not stop")), HANG_CEILING_MS);
      child.stdin.end("stop\n");
      try { await finished; return observation; } finally { clearTimeout(shutdown); }
    },
  };
}

export function windowsFailureDetail(stage: string | undefined, error: unknown, receipts: boolean): string {
  if (stage === directInstallStages.health || receipts && stage && ["receipt-selection", "install"].includes(stage)) {
    const first: unknown = error instanceof AggregateError ? error.errors[0] : error;
    if (first instanceof WindowsReceiptFailure) return first.message;
    return (stage === directInstallStages.health ? windowsHealthAccessCode(first) : undefined) ?? `WINDOWS_${stage.replace("-", "_").toUpperCase()}_FAILED`;
  }
  return error instanceof AccessFailure ? safeAccessError(error) : error instanceof Error ? error.message : String(error);
}

if (isEntry(import.meta.url, "install-windows")) {
  const started = process.hrtime.bigint();
  try { await main(); }
  catch (error) {
    const stage = process.argv[2];
    const detail = windowsFailureDetail(stage, error, Boolean(process.env.CAIRN_WINDOWS_RECEIPT_MACHINE) || process.env.CAIRN_WINDOWS_REQUIRED_HEALTH === "true");
    const message = !detail.startsWith("harness blocked:") && ["preflight", "inventory", "save"].includes(process.argv[2]!) ? `harness blocked: Windows ${process.argv[2]}: ${detail}` : detail;
    console.error(message); process.exitCode = 1;
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
  } finally {
    const emitter = process.env.CAIRN_TELEMETRY_HELPER;
    if (emitter) {
      try { await command(process.execPath, [emitter, "component-run", "--component-kind", "helper", "--component-name", "install-windows.mts", "--duration-ms",
        String((process.hrtime.bigint() - started) / 1_000_000n), "--exit-code", String(process.exitCode ?? 0)], process.env, 2000); }
      catch { console.error("Windows install telemetry emission failed"); }
    } else console.error("Windows install telemetry helper unavailable");
  }
}
