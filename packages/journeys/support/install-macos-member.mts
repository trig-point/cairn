#!/usr/bin/env node
import { adoptMode, recordPairFixture, recordMacPairOutcome, type AdoptMode } from "../../../ci/installed-product.mts";
import { appendFile, lstat, mkdir, mkdtemp, open, readFile, rm, writeFile, type FileHandle } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { MEMBER_INSTALL_SERVICE_PREFIX, resolveMemberInstallPaths } from "@cairn/contract/install-config";
import { parseMachineCredential } from "@cairn/contract/fleet";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gitHubLoginProblems, LOGIN_CHECKS, requireNoGitHubLogin } from "./no-github-login.mts";
import { cairnKeyPaths, changedOwnedFiles, collectFailures, existingPaths, keychainLabels, launchdInventory, macRunning, plantOwnedFiles, runUninstallChecks, unnamedKeys, type Planted } from "./install-inventory.mts";
import { atomicJson, checked, destroy, packHarness, execute, guestAgents, guestConfig, guestPath, guestReport, guestSignInHistory, identity, inGuest, memberConfig, names, privateFile, privateIn, readGuest, required,
  stopGuestTask, prepareMacRunner, macGuestReadiness, tart, tartList, tool, launchFailed, launchPhase, launchReceipt, launchTerminalTask, waitForMacGuest, GUEST_START_MS, type GuestConfig, type GuestReport } from "./install-macos-host-guest.mts";
import { redactStageError } from "./install-download.mts";
import { installBootstrapArguments } from "./install-macos.mts";
import { previousReleaseMode } from "./install-previous-release.mts";
import { safeDiagnosticLine } from "./install-helper-diagnostic.mts";
import { confirmedInstallCommit, keepUninstallCommandLog } from "./install-run-files.mts";
import { harnessRoot, isEntry } from "./driver-entry.mts";
import { fetchPublished, publishedBuild, type PublishedBuild } from "./install-download.mts";
import { hostJoinAddress, memberAnswers, memberHandoffKey, memberJoinDestination, memberSetupOutcome, requireHostRevoke, requireJoinName, requireUnchangedMemberIdentity, retryMemberSetup, sealMemberAdmitLine } from "./install-member.mts";
import { PAIRED_MEMBER_APPROVAL_MS, PAIR_CLEANUP_MS, PAIR_HOST_INSTALL_MS, PAIR_JOBS, PAIR_REINSTALL_MS, PAIR_STEPS, pairReadinessDeadline, readPairStep, requirePairDeadline, waitForPairStep } from "./install-pair.mts";
import { STAND_IN_TOKEN } from "./stand-in-model.mts";
import { machineReady, reportNotTested } from "./install-preflight.mts";
import { adoptedUninstallProblems, adoptLegacyMember, expectedLeftover, type AdoptedMember } from "./install-macos-adopt.mts";
import { deployedSignInEnabled, inspectJourneyOutput, signInPublicationSecrets } from "./journey-sign-in-evidence.mts";

type Identity = ReturnType<typeof identity>;
type MemberTask = Identity & { config: GuestConfig; nodeId: string; installBy: number; bootstrap: string[]; selected: PublishedBuild; productPair?: boolean; adopt?: AdoptMode };
type MemberReport = GuestReport & { uninstallFailure?: string; gitHubLogins?: string[] };
type UninstallCheck = "CLI exit" | "receipt check" | "stage exception";

const STAGES = ["inventory", "install", "reinstall", "uninstall", "verify"];
// Adoption takes the reinstall slot: the guest turns its member into the legacy shape and adopts it back.
const ADOPT_STAGES = ["inventory", "install", "adopt", "uninstall", "verify"];
const EVIDENCE = ["report.json", "stages.log", "wrapper.log", "install.log", "reinstall.log", "uninstall.log", "connector.log", "uninstall-commands.jsonl",
  "adopt-hint.log", "adopt.log", "adopt-rerun.log", "setup-rerun.log", "adopt-other.log"];
const UNINSTALL_ERROR_LIMIT = 200;
const UNINSTALL_FAILURE_PREFIX = "Mac member uninstall failed (";
const PRIVATE_DIAGNOSTIC = /[{}]|\bcairn\s+admit\b|--join\b|\.[a-f0-9]{64}\b|handoff|admit[-_ ]?line|join[-_ ]?(?:payload|line|address)|account(?:s|[-_ ]?(?:id|sid|name|login|owner))?(?![a-z])|user[-_ ]?name/iu;
const script = fileURLToPath(import.meta.url);
const jobFolder = (config: GuestConfig, id: Identity) => join(config.stateDirectory, `${config.namePrefix}${id.run}-${id.attempt}`);

export { memberConfig };

/** The published build the host guest installs; the member has no previous-release form. */
export function memberBootstrap(environment = process.env): string[] {
  if (previousReleaseMode(environment)) throw new Error("The member installs only a published build");
  return installBootstrapArguments(environment);
}

export function firstMemberUninstallError(stdout: string, stderr: string, credentialReadable: boolean): string {
  const registry = /^Registry (?:unconfirmed|refused)(?=:)/mu.exec(stdout)?.[0];
  if (!credentialReadable) return registry ?? "[details withheld]";
  const lines = stderr.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  const stderrError = lines.find(line => !/^cairn: (?:(?:Discovering|Preparing|Previewing|Removing|Planning|Checking|Undoing) |.+(?:: done| \(\d+s\))$)/u.test(line));
  return stderrError ?? /^(?:Host|Local) refusal:[^(\r\n]+/mu.exec(stdout)?.[0]?.trimEnd() ?? registry ??
    /^(?:Cairn uninstall (?:incomplete:|stopped\b|finished with problems)|Nothing removed\.|Install record .+: (?:missing|invalid);|invalid (?:config|publisher config)\b|Could not delete\b).*$/mu.exec(stdout)?.[0] ?? "";
}

export function memberUninstallFailureSummary(check: UninstallCheck, exitCode: number | null | undefined, errorOutput: string, secrets: readonly string[]): string {
  const firstLine = errorOutput.trimStart().split(/[\r\n\u2028\u2029]/u, 1)[0]!.trimEnd();
  const safe = PRIVATE_DIAGNOSTIC.test(firstLine)
    ? undefined
    : safeDiagnosticLine(firstLine.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s]+/giu, "[URL removed]")
      .replace(/\/Users\/[^/]+(?=\/|$)|[a-z]:\\Users\\[^\\]+(?=\\|$)/giu, "[home removed]"), secrets)
      ?.replace(/[A-Za-z0-9+/_=-]{32,}/gu, "[redacted]");
  return `${UNINSTALL_FAILURE_PREFIX}${check}, exit code ${exitCode ?? "unavailable"}): ${safe?.slice(0, UNINSTALL_ERROR_LIMIT) ?? (firstLine ? "[withheld]" : "No error line")}`;
}

async function waitForRelease(): Promise<void> {
  const deadline = pairReadinessDeadline();
  if (await waitForPairStep(PAIR_JOBS.host, PAIR_STEPS.decision, deadline) !== "ready") {
    return reportNotTested("Mac member guest", "Windows host did not release the paired installers");
  }
  await appendFile(required("GITHUB_OUTPUT"), "ready=true\n");
}

async function runLeg(config: GuestConfig, id: Identity): Promise<void> {
  if (await waitForPairStep(PAIR_JOBS.approval, PAIR_STEPS.join, pairReadinessDeadline() + PAIR_HOST_INSTALL_MS) !== "ready") {
    throw new Error("Admitted Windows host did not publish a join address");
  }
  const key = memberHandoffKey();
  const nodeId = required("CAIRN_MEMBER_MACHINE"), repository = required("GITHUB_REPOSITORY");
  const work = (name: string) => join(config.workDirectory, name);
  const directory = await mkdtemp(join(required("RUNNER_TEMP"), "cairn-pair-join-"));
  try {
    await checked("gh", ["run", "download", id.run, "--repo", repository, "--name", `windows-pair-join-${id.run}-${id.attempt}`, "--dir", directory], { timeoutMs: 60_000 });
    const address = hostJoinAddress(`On each member, run the install script with --join ${await readFile(join(directory, "join-address.txt"), "utf8")}`);
    const answers = memberAnswers(await memberJoinDestination(address), guestAgents(config), nodeId);
    // Checked before the guest installs anything, so a host without a gateway costs minutes, not a conversion.
    if (adoptMode(process.env.CAIRN_MEMBER_ADOPT) !== undefined && typeof answers.destination.modelGatewayMachine !== "string") {
      throw new Error("The paired host offers no model gateway to adopt into");
    }
    await privateIn(config, work("answers.json"), JSON.stringify({ answers, confirmed: true }));
    await sendGuestGate(config, "install", { address, approvalBy: Date.now() + PAIRED_MEMBER_APPROVAL_MS });
  } finally { await rm(directory, { recursive: true, force: true }); }
  const launcher = join(config.home, ".local/bin/cairn");
  const admitFile = join(dirname(resolveMemberInstallPaths({ HOME: config.home }, nodeId).credentialPath), "admit-line.txt");
  const handoffDeadline = Date.now() + PAIRED_MEMBER_APPROVAL_MS;
  const started = Date.now();
  while (Date.now() < handoffDeadline) {
    if (await readPairStep(PAIR_JOBS.approval, PAIR_STEPS.memberApproved, handoffDeadline) === "refused") throw new Error("Windows host stopped member approval");
    const line = await inGuest(config,
      'export PATH="$3"; if "$1" setup --print-admit-line --save-admit-line >/dev/null 2>&1; then /bin/cat "$2" && /bin/rm -f "$2"; fi',
      [launcher, admitFile, guestPath(config, process.env.PATH)], 30_000);
    if (line) {
      await writeFile(join(required("RUNNER_TEMP"), `cairn-member-${id.run}-${id.attempt}.enc`),
        sealMemberAdmitLine(line, key, `${id.run}-${id.attempt}`), { flag: "wx", mode: 0o600 });
      await appendFile(required("GITHUB_OUTPUT"), "ready=true\n");
      return;
    }
    const report = await readMemberReport(config, id);
    if (report?.finished || report?.stages.install === 1 || report?.stages.inventory === 1) throw new Error("Member guest stopped before producing its admit line");
    console.log(`Waiting for member admit line (${Math.floor((Date.now() - started) / 1000)}s)`);
    await wait(5000);
  }
  throw new Error("The member did not produce an admit line before the deadline");
}

async function sendGuestGate(config: GuestConfig, gate: "install" | "finish", value: unknown): Promise<void> {
  const path = join(config.workDirectory, `${gate}.json`);
  await privateIn(config, `${path}.partial`, JSON.stringify(value));
  await inGuest(config, '/bin/mv -f -- "$1" "$2"', [`${path}.partial`, path], 15_000);
}

async function readMemberReport(config: GuestConfig, id: Identity): Promise<MemberReport | undefined> {
  const bytes = await readGuest(config, join(config.workDirectory, "report.json"), 15_000);
  return bytes === undefined ? undefined : guestReport(bytes.toString(), id);
}

async function requireMemberInstall(config: GuestConfig, id: Identity): Promise<void> {
  const started = Date.now(), deadline = await memberApprovalDeadline(config);
  if (await waitForPairStep(PAIR_JOBS.approval, PAIR_STEPS.memberApproved, deadline) !== "ready") throw new Error("Windows host did not approve the member");
  while (Date.now() < deadline) {
    const report = await readMemberReport(config, id);
    if (report?.stages.install === 0) return;
    if (report?.finished || report?.stages.install === 1) break;
    console.log(`Waiting for the Mac member install (${Math.floor((Date.now() - started) / 1000)}s)`);
    await wait(5000);
  }
  throw new Error("Mac member install did not confirm admission");
}

async function memberApprovalDeadline(config: GuestConfig): Promise<number> {
  const gate = JSON.parse((await readGuest(config, join(config.workDirectory, "install.json"), 15_000))?.toString() ?? "null") as { approvalBy?: number } | null;
  if (typeof gate?.approvalBy !== "number") throw new Error("Mac member install receipt missing");
  return gate.approvalBy;
}

async function launchMemberGuest(task: MemberTask, folder: string): Promise<void> {
  const { config } = task, { base, guest } = names(config), work = (name: string) => join(config.workDirectory, name);
  await mkdir(config.stateDirectory, { recursive: true, mode: 0o700 });
  await mkdir(folder, { mode: 0o700 });
  await launchPhase(folder, "start");
  await tart(config, ["clone", config.image, base], 900_000);
  await launchPhase(folder, "clone");
  await tool(config, ["reset", base, guest]);
  await launchPhase(folder, "reset");
  const bootLog = /\blog=(\S+)/u.exec(await tool(config, ["boot", guest]))?.[1];
  if (!bootLog) throw new Error("Boot returned no VNC log");
  await launchPhase(folder, "boot");
  await writeFile(join(folder, "booted"), "", { mode: 0o600 });
  await inGuest(config, '/bin/mkdir -p -m 700 "$1" && /bin/chmod 700 "$1"', [config.workDirectory]);
  const archive = join(folder, "workspace.tar.gz");
  await packHarness(archive);
  // No sign-in is carried: the published build needs no GitHub token, and the stand-in model is the only agent path.
  for (const [target, contents] of [[work("workspace.tar.gz"), await readFile(archive)],
    [work("task.json"), JSON.stringify(task)]] as const) await privateIn(config, target, contents);
  await rm(archive);
  await launchPhase(folder, "inputs staged");
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const signIn = deployedSignInEnabled() ? "CAIRN_DEPLOYED_JOURNEY_SIGN_IN=1 " : "";
  const line = `clear; cd ${quote(config.workDirectory)} && /bin/mkdir -p -m 700 workspace && { /usr/bin/tar -xzf workspace.tar.gz -C workspace && ${signIn}${quote(config.node)} workspace/${relative(harnessRoot, script)} guest task.json; } > wrapper.log 2>&1; /bin/echo $? > exit-code`;
  const startBy = Date.now() + GUEST_START_MS;
  await launchTerminalTask(config, bootLog, line, folder, startBy);
  await launchPhase(folder, "typed over VNC");
  await waitForMacGuest(config, startBy);
  await launchPhase(folder, "task started");
}

/** Green only when every stage passed and both checks for a GitHub login said no. */
export function memberLegPassed(report: MemberReport, stages: readonly string[], reinstall: boolean): boolean {
  const logins = gitHubLoginProblems(report.gitHubLogins ?? []);
  return report.finished && logins.length === 0 && Object.keys(report.stages).every(name => stages.includes(name))
    && stages.every(name => name === "reinstall" && !reinstall || report.stages[name] === 0);
}

async function finishLeg(config: GuestConfig, id: Identity): Promise<void> {
  const work = (name: string) => join(config.workDirectory, name);
  if (await readGuest(config, work("install.json"), 15_000) === undefined) return;
  const reinstall = process.env.CAIRN_MEMBER_REINSTALL === "true", adopting = adoptMode(process.env.CAIRN_MEMBER_ADOPT) !== undefined;
  await sendGuestGate(config, "finish", { reinstall });
  const started = Date.now(), deadline = started + PAIR_CLEANUP_MS + (reinstall || adopting ? PAIRED_MEMBER_APPROVAL_MS : 0);
  while (await readGuest(config, work("exit-code"), 15_000) === undefined) {
    if (Date.now() >= deadline) throw new Error("Mac member cleanup deadline passed");
    console.log(`Waiting for Mac member cleanup (${Math.floor((Date.now() - started) / 1000)}s)`);
    await wait(5000);
  }
  const bytes = await readGuest(config, work("report.json")) ?? Buffer.from("{}");
  const text = deployedSignInEnabled()
    ? inspectJourneyOutput([bytes], await signInPublicationSecrets([], () => guestSignInHistory(config, id, 120_000)))
    : bytes.toString("utf8");
  const report: MemberReport = guestReport(text, id);
  const productPair = process.env.CAIRN_PRODUCT_PAIR === "windows-host";
  if (!productPair || adopting) await reportMemberExit(report);
  const stages = adopting ? ADOPT_STAGES : STAGES;
  const passed = memberLegPassed(report, stages, reinstall) && (!productPair || report.image === config.image && process.env.CAIRN_PAIR_ADMISSION === "success");
  if (productPair && report.finished) {
    await recordMacPairOutcome(required("CAIRN_PAIR_MACHINE"), "member", report, passed);
  }
  if (!passed) throw new Error(productPair ? "Mac member stages failed" : `Member guest stages failed: ${JSON.stringify(report.stages)}`);
  console.log("Mac member uninstall checks passed");
}

async function reportMemberExit(report: MemberReport): Promise<void> {
  if (report.stages.uninstall === 1) {
    const summary = report.uninstallFailure;
    console.error(typeof summary === "string" && summary.startsWith(UNINSTALL_FAILURE_PREFIX) && !/[\r\n\u2028\u2029]/u.test(summary)
      ? summary : "Mac member uninstall failure details unavailable");
  }
  await appendFile(required("GITHUB_STEP_SUMMARY"), `\n| macOS member step | Exit |\n| --- | --- |\n${Object.entries(report.stages).map(([name, code]) => `| ${name} | ${code} |`).join("\n")}\n`);
}

async function teardown(config: GuestConfig, id: Identity): Promise<void> {
  const started = Date.now(), folder = jobFolder(config, id), failures: string[] = [];
  const evidenceBy = started + 2 * 60_000;
  console.log(`Member launch receipt: ${await launchReceipt(folder).catch(() => undefined) ?? "none recorded"}`);
  if (process.env.CAIRN_PRODUCT_PAIR !== "windows-host" && !await lstat(folder).then(() => true, () => false)) return;
  try {
    const row = (await tartList(config, 15_000)).find(entry => entry.Name === names(config).guest);
    const ours = await lstat(join(folder, "booted")).then(() => true, () => false);
    if (row && ours && !row.Running) failures.push("The member guest stopped before teardown; its evidence is unavailable");
    if (row?.Running && ours) {
      await keepMemberEvidence(config, folder, failures, evidenceBy);
    }
  } catch (error) { failures.push(`Export interrupted: ${error instanceof Error ? error.message : "unknown error"}`); }
  finally {
    const count = failures.length;
    await destroy(config, folder, failures, started + 14 * 60_000);
    const { base, guest } = names(config);
    const leftovers = await tartList(config, 15_000).catch(() => undefined);
    if (!leftovers || leftovers.some(row => row.Name === base || row.Name === guest)) failures.push("Mac member guest deletion unconfirmed");
    else {
      if (process.env.CAIRN_PRODUCT_PAIR === "windows-host" && failures.length === count) await appendFile(required("GITHUB_OUTPUT"), "fixture_clean=true\n");
      console.log("Run-owned Mac member guest and clone removed");
    }
    for (const item of failures) console.log(`::error::${item}`);
    if (failures.length > 0) process.exitCode = 1;
  }
}

async function keepMemberEvidence(config: GuestConfig, folder: string, failures: string[], deadline: number): Promise<void> {
  if (!await stopMemberTask(config, deadline).catch(() => false)) failures.push("The member guest task could not be confirmed stopped; evidence is incomplete");
  // Setup output can hold the member's tokens, so evidence stays private on the runner beside the run folder, never uploaded.
  for (const name of EVIDENCE) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) { failures.push("Mac member evidence deadline passed"); break; }
    const bytes = await readGuest(config, join(config.workDirectory, name), Math.min(15_000, remaining))
      .catch(() => { failures.push(`Evidence unreadable: ${name}`); return undefined; });
    if (bytes) await writeFile(`${folder}.${name}`, bytes, { flag: "wx", mode: 0o600 });
  }
  console.log(`Member evidence kept on the runner as ${basename(folder)}.*`);
}

export async function stopMemberTask(config: GuestConfig, deadline: number, { read = readGuest, stop = stopGuestTask } = {}): Promise<boolean> {
  const receipt = (name: string) => read(config, join(config.workDirectory, name), Math.max(1, Math.min(15_000, deadline - Date.now())));
  if (await receipt("started.json") === undefined && await receipt("install.json") === undefined) return true;
  return stop(config, deadline);
}

async function memberGate(folder: string, name: "install" | "finish", deadline: number, signal?: AbortSignal): Promise<unknown> {
  while (Date.now() < deadline) {
    const text = await readFile(join(folder, `${name}.json`), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (text !== undefined) return JSON.parse(text);
    await wait(5000, undefined, { signal });
  }
  throw new Error(`Mac member ${name} gate deadline passed`);
}

export async function installUntilCleanup(observeCleanup: (signal: AbortSignal) => Promise<unknown>, install: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const controller = new AbortController();
  const observed = observeCleanup(controller.signal).then(
    () => controller.abort(new Error("Mac member install stopped for cleanup")),
    (error: unknown) => controller.abort(error),
  );
  try { await install(controller.signal); }
  finally { controller.abort(); await observed; }
}

export async function finishPairedMember(installed: boolean, release: () => Promise<boolean>,
  reinstall: () => Promise<unknown>, cleanup: () => Promise<void>): Promise<void> {
  try {
    const reinstallAllowed = await release();
    if (installed && reinstallAllowed) await reinstall();
  } catch (error) {
    try { await cleanup(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "Mac member lifecycle and cleanup failed"); }
    throw error;
  }
  await cleanup();
}

export function verifyMemberReinstall(before: { config: Buffer; credential: Buffer; services: string[] },
  after: typeof before, nodeId: string): void {
  requireUnchangedMemberIdentity(before, after, nodeId, "Mac");
  if (JSON.stringify(before.services) !== JSON.stringify(after.services)
    || after.services.filter(label => label === `${MEMBER_INSTALL_SERVICE_PREFIX}connector`).length !== 1) {
    throw new Error("Mac member reinstall changed the launchd services");
  }
}

async function memberStages(task: MemberTask, address: string, approvalBy: number, folder: string, report: MemberReport, log: FileHandle): Promise<void> {
  const config = task.config, launcher = join(config.home, ".local/bin/cairn"), answers = join(folder, "answers.json");
  const { configPath, credentialPath: credential, logDirectory } = resolveMemberInstallPaths({ ...process.env, HOME: config.home }, task.nodeId);
  const keys = async () => [...await existingPaths([...cairnKeyPaths(join(config.home, ".local/state"), config.home, task.nodeId), credential]), ...keychainLabels(await checked("/usr/bin/security", ["dump-keychain"]))];
  const saveOutput = async (name: string, program: string, args: string[], result: Awaited<ReturnType<typeof execute>>) => {
    await appendFile(join(folder, `${name}.log`), `$ ${basename(program)} ${args[0] ?? ""}\n${result.stdout}${result.stderr}`, { mode: 0o600 });
  };
  const run = (program: string, args: string[], timeoutMs = PAIR_CLEANUP_MS / 2) =>
    execute(program, args, { timeoutMs, signal: AbortSignal.timeout(timeoutMs) });
  const output = async (name: string, program: string, args: string[], timeoutMs: number, signal = AbortSignal.timeout(timeoutMs)) => {
    const result = await execute(program, args, { timeoutMs, signal });
    await saveOutput(name, program, args, result);
    return { code: result.code, text: `${result.stdout}${result.stderr}` };
  };
  let uninstallCheck: UninstallCheck = "stage exception", uninstallExit: number | null | undefined, uninstallError = "";
  const diagnosticSecrets = [config.home, basename(config.home), task.nodeId, address, address.toLowerCase(), STAND_IN_TOKEN,
    process.env.USER ?? "", process.env.LOGNAME ?? "", process.env.USERNAME ?? ""];
  const stage = async (name: string, work: () => Promise<void>) => {
    try { await work(); report.stages[name] = 0; }
    catch (error) {
      report.stages[name] = 1;
      const message = error instanceof Error ? error.message : "Operation failed";
      if (name === "uninstall") report.uninstallFailure = memberUninstallFailureSummary(uninstallCheck, uninstallExit,
        uninstallCheck === "CLI exit" ? uninstallError : message, diagnosticSecrets);
      await log.write(`${name}: ${message}\n`);
    }
    await atomicJson(join(folder, "report.json"), report);
    return report.stages[name] === 0;
  };
  const noGitHubLogin = (moment: typeof LOGIN_CHECKS[number]) => requireNoGitHubLogin(moment, join(config.home, ".config/gh/hosts.yml"), { say: line => { (report.gitHubLogins ??= []).push(line); } });
  let planted: Planted | undefined, keysBefore: string[] = [], uninstalled = "", installArgs: string[] | undefined, adopted: AdoptedMember | undefined;
  if (!await stage("inventory", async () => {
    const running = await macRunning(config.home, checked);
    if (running.length > 0 || await lstat(launcher).then(() => true, () => false)) throw new Error("The member base already holds a Cairn install");
    requireJoinName(hostname(), task.nodeId);
    await noGitHubLogin("at the start");
    keysBefore = await keys();
    planted = await plantOwnedFiles(config.home, `${task.run}-${task.attempt}`, join(config.home, ".zprofile"));
  })) return;
  const installed = await stage("install", () => installUntilCleanup(release => memberGate(folder, "finish", approvalBy + PAIR_REINSTALL_MS, release), async signal => {
    const bundle = await fetchPublished("bootstrap", task.selected, folder,
      (input, init) => fetch(input, { ...init, signal: AbortSignal.any([signal, init?.signal ?? signal]) }));
    signal.throwIfAborted();
    if (Date.now() >= approvalBy) throw new Error("Mac member install missed its approval deadline");
    const bootstrapScript = join(bundle, "install.sh");
    const joinArguments = ["--join", address, "--answers", answers];
    installArgs = [bootstrapScript, ...task.bootstrap, ...joinArguments];
    const initial = await output("install", "/bin/sh", installArgs, Math.max(1, approvalBy - Date.now()), signal);
    const result = await retryMemberSetup(initial, approvalBy, timeoutMs => output("install", launcher, ["setup", "--answers", answers], timeoutMs, signal),
      { now: Date.now, wait: milliseconds => wait(milliseconds, undefined, { signal }) });
    if (task.productPair && !confirmedInstallCommit(initial.text, task.selected.build)) throw new Error("Member build unconfirmed");
    const outcome = memberSetupOutcome(result.code ?? 1, result.text);
    if (outcome !== "admitted") throw new Error(outcome === "pending" ? "The host did not approve the member within the ceiling" : `Member setup stopped (exit ${result.code})`);
  }));
  const snapshot = async () => ({ config: await readFile(configPath), credential: await readFile(credential),
    services: launchdInventory(await checked("/bin/launchctl", ["list"])) });
  await finishPairedMember(installed, async () => {
    const gate = await memberGate(folder, "finish", approvalBy + PAIR_REINSTALL_MS + 5 * 60_000) as { reinstall?: unknown } | null;
    if (typeof gate?.reinstall !== "boolean") throw new Error("Mac member finish gate is invalid");
    return task.adopt !== undefined || gate.reinstall;
  }, () => task.adopt !== undefined ? stage("adopt", async () => {
    adopted = await adoptLegacyMember(config.home, task.nodeId, answers, task.adopt!, (name, args) => output(name, launcher, args, PAIRED_MEMBER_APPROVAL_MS));
  }) : stage("reinstall", async () => {
    const before = await snapshot();
    const result = await output("reinstall", "/bin/sh", installArgs!, PAIRED_MEMBER_APPROVAL_MS);
    if (memberSetupOutcome(result.code ?? 1, result.text) !== "admitted") throw new Error("Mac member bootstrap rerun did not reuse its admission");
    verifyMemberReinstall(before, await snapshot(), task.nodeId);
  }), async () => {
    if (installArgs !== undefined && !(installed && task.adopt !== undefined && adopted === undefined)) await stage("uninstall", async () => {
      if (!await lstat(launcher).then(() => true, () => false)) { if (report.stages.install === 0) throw new Error("The installed launcher is missing"); return; }
      const machine = await readFile(credential, "utf8").then(text => parseMachineCredential(JSON.parse(text))).catch(() => undefined);
      if (machine !== undefined) diagnosticSecrets.push(machine.secret, machine.nodeId);
      if (machine === undefined) await log.write("Uninstall evidence withheld: member credential unreadable for redaction\n");
      const needles = machine === undefined ? [] : [machine.secret, STAND_IN_TOKEN].flatMap(secret => [
        secret, encodeURIComponent(secret), Buffer.from(secret).toString("base64"), Buffer.from(secret).toString("base64url"),
      ]);
      const redact = (text: string) => needles.reduce((safe, secret) => redactStageError(safe, secret), text);
      // The open handle keeps the last log lines readable after uninstall removes the path.
      const connectorLog = machine === undefined ? undefined : await open(join(logDirectory, "connector.log"), "r").catch(() => undefined);
      if (machine !== undefined && connectorLog === undefined) await log.write("Connector log unavailable before uninstall\n");
      try {
        const args = ["uninstall", "--yes"];
        const result = await run(launcher, args);
        uninstallExit = result.exitCode;
        uninstalled = `${result.stdout}${result.stderr}`;
        await saveOutput("uninstall", launcher, args, result);
        if (machine !== undefined) {
          await keepUninstallCommandLog(result.stdout, join(folder, "uninstall-commands.jsonl"), redact)
            .catch(() => log.write("Uninstall command log unavailable\n"));
        }
        if (result.exitCode !== 0) {
          uninstallCheck = "CLI exit";
          uninstallError = firstMemberUninstallError(result.stdout, result.stderr, machine !== undefined);
          throw new Error(`Member uninstall failed (exit ${result.exitCode ?? "unavailable"})`);
        }
        uninstallCheck = "receipt check";
        if (adopted !== undefined) {
          const problems = await adoptedUninstallProblems(adopted, uninstalled, task.nodeId);
          if (problems.length > 0) throw new Error(problems.join("; "));
        } else if (installed) requireHostRevoke(uninstalled, task.nodeId);
        else if (!uninstalled.split(/\r?\n/u).includes(`Registry revoked: ${task.nodeId}`)) {
          report.stages.registry = 1;
          await log.write("Host registry cleanup unconfirmed after partial member install\n");
        }
        uninstallCheck = "stage exception";
      } finally {
        if (connectorLog !== undefined) {
          try { await writeFile(join(folder, "connector.log"), redact(await connectorLog.readFile("utf8")), { mode: 0o600 }); }
          catch { await log.write("Connector log could not be saved\n"); }
          finally { await connectorLog.close(); }
        }
      }
    });
    await stage("verify", async () => {
      const failures = await collectFailures([() => noGitHubLogin("at the end"), () => runUninstallChecks({
      "nothing-running": async () => (await macRunning(config.home, checked)).filter(line => !expectedLeftover(adopted, line)),
      "keys-removed": async () => unnamedKeys(await keys(), keysBefore, uninstalled),
      "owned-files-unchanged": () => changedOwnedFiles(planted!),
    }, {})]);
      if (failures.length > 0) throw new AggregateError(failures, failures.map(failure => failure instanceof Error ? failure.message : String(failure)).join("; "));
    });
  });
}

async function guestTask(taskPath: string): Promise<void> {
  const task = JSON.parse(await readFile(taskPath, "utf8")) as MemberTask;
  const config = task.config, folder = dirname(resolve(taskPath));
  await atomicJson(join(folder, "started.json"), { pid: process.pid });
  const report: MemberReport = { run: task.run, attempt: task.attempt, sha: task.sha, image: config.image, desktop: false, stages: {}, finished: false };
  const log = await open(join(folder, "stages.log"), "a", 0o600);
  try {
    process.env.PATH = guestPath(config, process.env.PATH);
    const ready = await macGuestReadiness(config, folder, log.fd, async () => {
      requireJoinName(hostname(), task.nodeId);
      const { configPath, credentialPath, recordPath } = resolveMemberInstallPaths({ ...process.env, HOME: config.home }, task.nodeId);
      if ((await existingPaths([configPath, credentialPath, recordPath])).length > 0) throw new Error("Existing Cairn member state");
    }, "Mac member guest");
    if (!ready) return;
    report.desktop = true;
    await atomicJson(join(folder, "report.json"), report);
    const gate = await memberGate(folder, "install", task.installBy) as { address?: unknown; approvalBy?: number } | null;
    if (typeof gate?.address !== "string" || !Number.isSafeInteger(gate.approvalBy) || gate.approvalBy! <= Date.now()) throw new Error("Mac member install gate is invalid or expired");
    await memberStages(task, gate.address, gate.approvalBy!, folder, report, log);
  } catch (error) {
    report.stages.infrastructure = 1;
    await log.write(`Member task failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
  } finally {
    await log.close();
    report.finished = true;
    await atomicJson(join(folder, "report.json"), report);
  }
}

const loadConfig = async (variable: string, parse = memberConfig) => parse(JSON.parse((await privateFile(required(variable))).toString()));

if (isEntry(import.meta.url, "install-macos-member")) {
  const began = process.hrtime.bigint();
  try {
    if (process.argv[2] === "guest") await guestTask(process.argv[3]!);
    else if (process.argv[2] === "sweep") await prepareMacRunner("Mac member guest", () => loadConfig("CAIRN_MACOS_GUEST_CONFIG"),
      () => loadConfig("CAIRN_MACOS_OTHER_GUEST_CONFIG", guestConfig), () => {
        if (Date.now() >= pairReadinessDeadline()) throw new Error("Mac member runner arrived after the readiness deadline");
        required("CAIRN_MEMBER_MACHINE");
        memberHandoffKey();
        return Promise.resolve();
      });
    else {
      if (process.platform !== "darwin") throw new Error("The Mac member controller requires macOS");
      const id = identity(), base = await loadConfig("CAIRN_MACOS_GUEST_CONFIG");
      // Adoption needs both agent CLIs; only this run overrides the shared guest setting.
      const config = { ...base, workDirectory: join(base.workDirectory, `${id.run}-${id.attempt}`),
        ...(adoptMode(process.env.CAIRN_MEMBER_ADOPT) === undefined ? {} : { agent: "both" as const }) };
      if (process.argv[2] === "prepare") {
        const folder = jobFolder(config, id), installBy = pairReadinessDeadline() + PAIR_HOST_INSTALL_MS + 2 * 60_000;
        const ready = await machineReady("Mac member guest", async () => {
          if (Date.now() >= pairReadinessDeadline()) throw new Error("Mac member runner missed the readiness deadline");
          const adopt = adoptMode(process.env.CAIRN_MEMBER_ADOPT);
          const task: MemberTask = { ...id, config, installBy, nodeId: required("CAIRN_MEMBER_MACHINE"), bootstrap: memberBootstrap(), selected: publishedBuild(), productPair: process.env.CAIRN_PRODUCT_PAIR === "windows-host", ...(adopt === undefined ? {} : { adopt }) };
          try { await launchMemberGuest(task, folder); }
          catch (error) { await launchFailed(folder, error); throw error; }
        });
        if (ready) {
          await appendFile(required("GITHUB_OUTPUT"), "held=true\n");
          if (process.env.CAIRN_PRODUCT_PAIR === "windows-host") await recordPairFixture(config.image, names(config).guest);
        }
        if (ready && process.env.CAIRN_PAIR_CONTROL === "member") await reportNotTested("Mac member guest", "readiness refused (forced)");
        else if (ready) await appendFile(required("GITHUB_OUTPUT"), "ready=true\n");
      } else if (process.argv[2] === "wait-release") await waitForRelease();
      else if (process.argv[2] === "acknowledge-release") requirePairDeadline(pairReadinessDeadline());
      else if (process.argv[2] === "run") await runLeg(config, id);
      else if (process.argv[2] === "confirm-install") await requireMemberInstall(config, id);
      else if (process.argv[2] === "wait-reinstall") {
        const deadline = await memberApprovalDeadline(config) + PAIR_REINSTALL_MS;
        const joint = await waitForPairStep(PAIR_JOBS.approval, PAIR_STEPS.joint, deadline);
        if (joint !== "ready" || await waitForPairStep(PAIR_JOBS.approval, PAIR_STEPS.hostReinstalled, deadline) !== "ready") {
          throw new Error("Paired Windows host reinstall unconfirmed");
        }
        await appendFile(required("GITHUB_OUTPUT"), "reinstall=true\n");
      }
      else if (process.argv[2] === "finish") await finishLeg(config, id);
      else if (process.argv[2] === "teardown") await teardown(config, id);
      else throw new Error("Unknown Mac member driver stage");
    }
  } catch (error) {
    for (const cause of error instanceof AggregateError ? error.errors : [error]) console.error(cause instanceof Error ? cause.message : "Mac member step failed");
    process.exitCode = 1;
  }
  const emitter = process.env.CAIRN_TELEMETRY_HELPER;
  if (emitter) {
    try { await execute(process.execPath, [emitter, "component-run", "--component-kind", "helper", "--component-name", basename(script), "--duration-ms", String((process.hrtime.bigint() - began) / 1_000_000n), "--exit-code", String(process.exitCode ?? 0)], { timeoutMs: 2000 }); }
    catch { console.error("Telemetry emission failed"); }
  }
}
