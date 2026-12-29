#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { resolveMemberInstallPaths } from "@cairn/contract/install-config";
import { CHECK_STAGES, cairnKeyPaths, changedOwnedFiles, existingPaths, plantOwnedFiles, runUninstallChecks, unnamedKeys, WINDOWS_RUNNING_SOURCE, windowsRunning, windowsScheduledTasks, type Planted } from "./install-inventory.mts";
import { gitHubLoginProblems, requireNoGitHubLogin } from "./no-github-login.mts";
import { bootstrapEnvironment, installBootstrapArguments } from "./install-macos.mts";
import { HOST_APPROVAL_CEILING_MS, MEMBER_APPROVAL_CEILING_MS, hostJoinAddress, memberAnswers, memberHandoffKey, memberJoinDestination, memberSetupOutcome, requireHostRevoke, requireJoinName, requireUnchangedMemberIdentity, retryMemberSetup, sealMemberAdmitLine } from "./install-member.mts";
import { MAC_HOST_PAIR, pairReadinessDeadline, requirePairDeadline, waitForPairStep } from "./install-pair.mts";
import { captureOnFailure, captureTargets } from "./install-failure-evidence.mts";
import { installedHerdrConfigHome, requireWindowsUninstallConfirmation, verifyWindowsSession, waitForWindowsRemoval, windowsAccountEvidenceSecrets, windowsSignInPaths, WINDOWS_UNINSTALL_CEILING_MS } from "./install-windows.mts";
import { inspectInstalledOutput } from "./install-access.mts";
import { safeDiagnosticLine } from "./install-helper-diagnostic.mts";
import { deployedSignInEnabled, signInHistoryDirectory, signInPublicationSecrets } from "./journey-sign-in-evidence.mts";
import { readSignInEvidenceHistory } from "./journey-sign-in.mts";
import { fetchPublished, publishedBuild } from "./install-download.mts";
import { HANG_CEILING_MS } from "./processes.mts";
import { isEntry } from "./driver-entry.mts";
import { STAND_IN_TOKEN } from "./stand-in-model.mts";
import { prepareWindowsGuestAgents } from "./install-windows-agents.mts";
import { machineReady, machineSkipReported, reportNotTested } from "./install-preflight.mts";
import { isWindowsMemberError, readWindowsPairEvidence, windowsPairEvidence } from "../../../ci/installed-product.mts";
import { readReceiptFile, writeInstallJson } from "./install-stage-receipts.mts";

import type { WindowsMemberInputs } from "./install-inputs.mts";

const home = homedir();
const stateRoot = join(home, ".local", "state", "cairn-nightly-windows-member");
const byteOrderMark = new RegExp(`^${String.fromCharCode(0xfeff)}`, "u");
const joinArtifact = () => `macos-guest-join-${required("GITHUB_RUN_ATTEMPT")}`;
const JOIN_POLL_MS = 15_000;
const MEMBER_START_ALLOWANCE_MS = 25 * 60_000;
const BOOTSTRAP_ERROR_LINES = 8;
const BOOTSTRAP_ERROR_LINE_LENGTH = 300;
/** An admitted member's rerun waits for no approval. */
export const WINDOWS_MEMBER_REINSTALL_CEILING_MS = 20 * 60_000;
/**
 * Outlasts the worker's install, reinstall and uninstall, so the job never ends while the worker still needs the host. The six
 * hang-bounded steps: the profile read, two task snapshots, the leftover-install read, the removal wait and verify's process read.
 */
export const WINDOWS_MEMBER_FINISH_CEILING_MS = MEMBER_APPROVAL_CEILING_MS + WINDOWS_MEMBER_REINSTALL_CEILING_MS + WINDOWS_UNINSTALL_CEILING_MS + 6 * HANG_CEILING_MS;
const runAttempt = () => `${required("GITHUB_RUN_ID")}-${required("GITHUB_RUN_ATTEMPT")}`;
const runDirectory = () => join(stateRoot, runAttempt());
const controlDirectory = () => join(required("RUNNER_TEMP"), `cairn-windows-member-${runAttempt()}`);
const handoffFile = () => join(controlDirectory(), `cairn-member-${runAttempt()}.enc`);
const completionFile = () => join(controlDirectory(), "exit-code");
const memberSummary = () => join(controlDirectory(), "summary.md");
const errorReceipt = "member-error.json";

async function present(path: string): Promise<boolean> {
  return stat(path).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
}

function required(variable: string): string {
  const value = process.env[variable];
  if (!value?.trim()) throw new Error(`Infrastructure skip: missing ${variable}`);
  return value;
}

export { parseWindowsMemberInputs } from "./install-inputs.mts";
import { parseWindowsMemberInputs } from "./install-inputs.mts";

/** An unreadable listing throws, so a broken API call fails at once instead of waiting out the ceiling as "not yet". */
export function joinArtifactReady(listing: unknown, attempt: string): boolean {
  const artifacts = (listing as { artifacts?: unknown } | null)?.artifacts;
  if (!Array.isArray(artifacts) || artifacts.some(entry => typeof (entry as { name?: unknown } | null)?.name !== "string")) throw new Error("Unreadable artifact listing");
  return artifacts.some(entry => (entry as { name: string; expired?: unknown }).name === `macos-guest-join-${attempt}` && (entry as { expired?: unknown }).expired === false);
}

type JoinWait = {
  attempt: string;
  deadline: number;
  readArtifacts: () => Promise<unknown>;
  readJobs: () => Promise<unknown>;
  warn: (message: string) => void;
  now: () => number;
  pause: (milliseconds: number) => Promise<unknown>;
};

const MAC_HOST_NOT_TESTED = "mac-host-not-tested";

function macHostResult(listing: unknown, attempt: string): string | null {
  const jobs = (listing as { jobs?: unknown } | null)?.jobs;
  if (!Array.isArray(jobs)) throw new Error("Unreadable job listing");
  const hosts = (jobs as Array<{ name?: unknown; run_attempt?: unknown; status?: unknown; conclusion?: unknown; steps?: unknown } | null>)
    .filter(job => job?.name === "Mac host guest install" && job.run_attempt === Number(attempt));
  const host = hosts[0];
  if (hosts.length === 1 && host) {
    if (host.status === "completed" && typeof host.conclusion === "string" &&
      /^(?:success|failure|neutral|cancelled|skipped|timed_out|action_required|stale|startup_failure)$/u.test(host.conclusion)) {
      return machineSkipReported(host.steps) ? MAC_HOST_NOT_TESTED : host.conclusion;
    }
    if (host.conclusion === null && typeof host.status === "string" &&
      /^(?:queued|in_progress|waiting|pending|requested)$/u.test(host.status)) return null;
  }
  throw new Error("Unreadable Mac host job status");
}

class MacHostNotTested extends Error {}

export async function waitForJoinArtifact({ attempt, deadline, readArtifacts, readJobs, warn, now, pause }: JoinWait): Promise<void> {
  let warned = false;
  while (!joinArtifactReady(await readArtifacts(), attempt)) {
    let result: string | null = null;
    try {
      result = macHostResult(await readJobs(), attempt);
    } catch {
      if (!warned) warn("Still waiting for the join line (Mac host job status unavailable).");
      warned = true;
    }
    if (result !== null) {
      // The upload may have finished between the artifact and job reads.
      if (joinArtifactReady(await readArtifacts(), attempt)) return;
      if (result === MAC_HOST_NOT_TESTED) throw new MacHostNotTested("Mac host guest was not tested");
      throw new Error(`Mac host guest install finished with result ${result} without publishing a join line`);
    }
    if (now() >= deadline) throw new Error("JOIN_ARTIFACT_MISSING: the Mac host guest published no join address within the approval ceiling");
    await pause(JOIN_POLL_MS);
  }
}

/** The artifact is scoped to this attempt so a rerun cannot reuse a destroyed host's address. */
async function waitForJoin(directory: string, deadline: number): Promise<void> {
  const repository = required("GITHUB_REPOSITORY"), run = required("GITHUB_RUN_ID");
  const endpoint = `repos/${repository}/actions/runs/${run}`;
  await waitForJoinArtifact({
    attempt: required("GITHUB_RUN_ATTEMPT"), deadline, now: Date.now, pause: wait, warn: console.warn,
    readArtifacts: async () => JSON.parse(await checked("gh", ["api", `${endpoint}/artifacts?name=${joinArtifact()}`])) as unknown,
    readJobs: async () => JSON.parse(await checked("gh", ["api", `${endpoint}/jobs?per_page=100`], JOIN_POLL_MS)) as unknown,
  });
  await checked("gh", ["run", "download", run, "--repo", repository, "--name", joinArtifact(), "--dir", join(directory, "join")]);
}

export function memberCommandEnvironment(program: string, environment = process.env): NodeJS.ProcessEnv {
  return bootstrapEnvironment(program === "gh" ? [] : ["--downloads"], environment);
}

function command(program: string, args: string[], ceiling = HANG_CEILING_MS, input?: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolveResult, reject) => {
    const child = spawn(program, args, { env: memberCommandEnvironment(program), stdio: "pipe", signal: AbortSignal.timeout(ceiling), windowsHide: true });
    child.stdin.end(input);
    const output: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => output.push(chunk));
    child.once("error", reject);
    child.once("close", code => resolveResult({ code, output: Buffer.concat(output).toString("utf8") }));
  });
}
async function checked(program: string, args: string[], ceiling?: number): Promise<string> {
  const result = await command(program, args, ceiling);
  if (result.code !== 0) throw new Error(`${program} exited ${result.code}`);
  return result.output;
}
const csv = (line: string) => [...line.matchAll(/"([^"]*)"/gu)].map(match => match[1]!);

/** Checks the identity the host harness checks, read with tasklist and whoami instead of a PowerShell start. */
async function requireDesktopSession(input: WindowsMemberInputs): Promise<void> {
  const own = csv((await checked("tasklist.exe", ["/fo", "csv", "/nh", "/fi", `PID eq ${process.pid}`])).trim().split(/\r?\n/u)[0] ?? "");
  const session = Number(own[3]);
  const explorer = await checked("tasklist.exe", ["/fo", "csv", "/nh", "/fi", "IMAGENAME eq explorer.exe", "/fi", `SESSION eq ${session}`]);
  const [account, accountSid] = csv((await checked("whoami.exe", ["/user", "/fo", "csv", "/nh"])).trim());
  const groups = await checked("whoami.exe", ["/groups", "/fo", "csv", "/nh"]);
  const runner = JSON.parse((await readFile(join(dirname(dirname(required("RUNNER_WORKSPACE"))), ".runner"), "utf8")).replace(byteOrderMark, "")) as { agentId?: number };
  const probe = { account, accountSid, session, desktop: explorer.toLowerCase().includes("\"explorer.exe\""), elevated: /S-1-16-(?:12288|16384)/u.test(groups),
    homePresent: process.env.HOME !== undefined, runnerId: runner.agentId, computer: process.env.COMPUTERNAME };
  await appendFile(required("GITHUB_STEP_SUMMARY"), `Windows member session: ${JSON.stringify({ ...probe, accountSid: undefined })}\n`);
  verifyWindowsSession(probe, input);
}

const running = async () => windowsRunning(await checked("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_RUNNING_SOURCE]), required("LOCALAPPDATA"), undefined, home);
export function memberKeyPaths(node: string, environment = process.env, profileHome = home): string[] {
  return [...cairnKeyPaths(join(profileHome, ".local/state"), profileHome, node), resolveMemberInstallPaths({ ...environment, HOME: profileHome }, node).credentialPath];
}

export async function writeWindowsMemberHandoff(
  { launcher, admitFile, handoff, key, run }: { launcher: string; admitFile: string; handoff: string; key: Buffer; run: string },
  probe = async (args: string[]) => (await command("cmd.exe", ["/d", "/c", ...args], 30_000)).code,
): Promise<boolean> {
  if (await probe([launcher, "setup", "--print-admit-line", "--save-admit-line"]) !== 0) return false;
  const line = await readFile(admitFile, "utf8").finally(() => rm(admitFile, { force: true }));
  const temporary = `${handoff}.partial`;
  await writeFile(temporary, sealMemberAdmitLine(line, key, run), { flag: "wx", mode: 0o600 });
  await rename(temporary, handoff);
  return true;
}

async function publishHandoff(nodeId: string, key: Buffer, signal: AbortSignal): Promise<void> {
  const launcher = join(required("LOCALAPPDATA"), "Cairn/bin/cairn.cmd");
  const admitFile = join(dirname(resolveMemberInstallPaths({ ...process.env, HOME: home }, nodeId).credentialPath), "admit-line.txt");
  while (!signal.aborted) {
    if (await present(launcher) && await writeWindowsMemberHandoff({ launcher, admitFile, handoff: handoffFile(), key, run: runAttempt() })) return;
    await wait(5000, undefined, { signal }).catch((error: unknown) => { if (!signal.aborted) throw error; });
  }
}

type Rerun = () => Promise<{ code: number | null; text: string }>;

export async function runWindowsMemberBootstrap(run: Rerun, sha: string, secrets = memberEvidenceSecrets): ReturnType<Rerun> {
  const initial = await run();
  const confirmed = initial.text.includes(`Cairn commit: ${sha}`);
  if (initial.code !== 0 && !(confirmed && memberSetupOutcome(initial.code ?? 1, initial.text) === "pending")) {
    const exit = `Windows member installer exited ${initial.code ?? "without an exit code"}`;
    const tail = initial.text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean).slice(-BOOTSTRAP_ERROR_LINES);
    if (tail.length === 0) throw new Error(exit);
    const needles = await secrets().catch(() => undefined);
    if (!needles?.length || needles.some(secret => !secret.trim())) throw new Error(`${exit}; output withheld`);
    const safe = tail.map(line => {
      const diagnostic = safeDiagnosticLine(line, needles);
      return diagnostic ? redactLongTokens(diagnostic).slice(0, BOOTSTRAP_ERROR_LINE_LENGTH) : "[withheld]";
    });
    throw new Error(`${exit}:\n${safe.join("\n")}`);
  }
  if (!confirmed) throw new Error("Windows member installer did not confirm the published commit");
  return initial;
}

async function install(input: WindowsMemberInputs, directory: string, summary: string, address: string, deadline: number, key: Buffer): Promise<Rerun> {
  const selection = installBootstrapArguments(), sha = selection[1]!;
  const answersFile = join(directory, "member-answers.json");
  await writeFile(answersFile, JSON.stringify({ answers: memberAnswers(await memberJoinDestination(address), input.agents, input.nodeId), confirmed: true }), { flag: "wx", mode: 0o600 });
  const source = await fetchPublished("bootstrap", publishedBuild(), directory);
  const output = async (program: string, args: string[], timeoutMs = Math.max(1, deadline - Date.now())) => {
    const result = await command(program, args, timeoutMs);
    await appendFile(join(directory, "install.log"), result.output, { mode: 0o600 });
    return { code: result.code, text: result.output };
  };
  const joinArguments = ["--join", address, "--answers", answersFile];
  const bootstrap = ["/d", "/c", join(source, "install.cmd"), ...selection, ...joinArguments];
  const stop = new AbortController();
  const setup = async () => {
    const initial = await runWindowsMemberBootstrap(() => output("cmd.exe", bootstrap), sha);
    const launcher = join(required("LOCALAPPDATA"), "Cairn/bin/cairn.cmd");
    return retryMemberSetup(initial, deadline, timeoutMs => output("cmd.exe", ["/d", "/c", launcher, "setup", "--answers", answersFile], timeoutMs));
  };
  const [setupResult, handoffResult] = await Promise.allSettled([
    setup().finally(() => stop.abort()), publishHandoff(input.nodeId, key, stop.signal),
  ]);
  if (handoffResult.status === "rejected") throw handoffResult.reason;
  if (setupResult.status === "rejected") throw setupResult.reason;
  const result = setupResult.value;
  if (memberSetupOutcome(result.code ?? 1, result.text) !== "admitted") throw new Error("Windows member admission was not confirmed");
  await appendFile(summary, `Windows member ${input.nodeId} admitted by the host.\n`);
  return () => output("cmd.exe", bootstrap, WINDOWS_MEMBER_REINSTALL_CEILING_MS);
}

type MemberSnapshot = { config: Buffer; credential: Buffer; tasks: string[] };

export function verifyWindowsMemberReinstall(before: MemberSnapshot, after: MemberSnapshot, nodeId: string): void {
  requireUnchangedMemberIdentity(before, after, nodeId, "Windows");
  // One service registered under two folders is still a duplicate.
  const names = after.tasks.map(task => task.slice(task.lastIndexOf("\\") + 1));
  if (after.tasks.length === 0 || new Set(names).size !== names.length || JSON.stringify(before.tasks) !== JSON.stringify(after.tasks)) {
    throw new Error(`Windows member reinstall changed scheduled tasks: ${before.tasks.join(", ")} became ${after.tasks.join(", ")}`);
  }
}

async function memberSnapshot(nodeId: string): Promise<MemberSnapshot> {
  const paths = resolveMemberInstallPaths({ ...process.env, HOME: home }, nodeId);
  return { config: await readFile(paths.configPath), credential: await readFile(paths.credentialPath), tasks: await windowsScheduledTasks((program, args) => checked(program, args)) };
}

async function reinstall(input: WindowsMemberInputs, summary: string, rerun: Rerun): Promise<void> {
  const before = await memberSnapshot(input.nodeId);
  const result = await rerun();
  if (memberSetupOutcome(result.code ?? 1, result.text) !== "admitted") throw new Error("Windows member bootstrap rerun did not reuse its admission");
  verifyWindowsMemberReinstall(before, await memberSnapshot(input.nodeId), input.nodeId);
  await appendFile(summary, `Windows member ${input.nodeId} reinstalled with unchanged config and scheduled tasks.\n`);
}

/** Cleanup runs after success and after any failure that left this run's install behind. */
export async function memberLifecycle(work: () => Promise<void>, leftInstall: () => Promise<boolean>, cleanup: () => Promise<void>): Promise<void> {
  try { await work(); }
  catch (error) {
    // An unreadable inventory still attempts cleanup, which reports its own failure.
    if (!await leftInstall().catch(() => true)) throw error;
    try { await cleanup(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "Windows member install and cleanup failed"); }
    throw error;
  }
  await cleanup();
}

/** Verify runs even after a failed uninstall, so a partial install's leftovers are still checked. */
export function memberCleanup(uninstall: () => Promise<void>, verify: () => Promise<void>): Promise<void> {
  return runEach([uninstall, verify], "Windows member uninstall and verify failed");
}

/** The leftover checks run even when the folders never go, so verify reports everything a failed uninstall left. */
export function memberVerify(removal: () => Promise<void>, checks: () => Promise<void>): Promise<void> {
  return runEach([removal, checks], "Windows member removal wait and leftover checks failed");
}

async function runEach(steps: Array<() => Promise<void>>, message: string): Promise<void> {
  const errors: unknown[] = [];
  for (const step of steps) {
    try { await step(); } catch (error) { errors.push(error); }
  }
  if (errors.length > 1) throw new AggregateError(errors, message);
  if (errors.length === 1) throw errors[0];
}

/**
 * Setup writes the member record before it waits for admission, so an unadmitted member may still hold one. Only an admitted
 * member is checked for the host's revoke receipt.
 */
export function memberUninstallReceipt(output: string, nodeId: string, admitted: boolean): string {
  if (!admitted) return `Windows member ${nodeId} uninstalled before host admission.\n`;
  requireHostRevoke(output, nodeId);
  return `Windows member ${nodeId} revoked through the host.\n`;
}

async function uninstall(input: WindowsMemberInputs, directory: string, summary: string, admitted: boolean): Promise<void> {
  const localAppData = required("LOCALAPPDATA"), launcher = join(localAppData, "Cairn/bin/cairn.cmd");
  if (!admitted && !await present(launcher)) {
    // The bootstrap stopped before writing its launcher, so only its tools and bin folders can be left.
    for (const folder of ["Cairn/tools", "Cairn/bin"]) await rm(join(localAppData, folder), { recursive: true, force: true });
    await writeFile(join(directory, "uninstall.log"), "", { flag: "wx", mode: 0o600 });
    await appendFile(summary, memberUninstallReceipt("", input.nodeId, false));
    return;
  }
  const result = await command("cmd.exe", ["/d", "/c", launcher, "uninstall", "--yes"], WINDOWS_UNINSTALL_CEILING_MS);
  await writeFile(join(directory, "uninstall.log"), result.output, { flag: "wx", mode: 0o600 });
  requireWindowsUninstallConfirmation({ code: result.code ?? 1, output: result.output });
  await appendFile(summary, memberUninstallReceipt(result.output, input.nodeId, admitted));
}

async function verify(input: WindowsMemberInputs, directory: string, planted: Planted, keysBefore: string[], outcomes: Record<string, string>): Promise<void> {
  const localAppData = required("LOCALAPPDATA");
  const leftovers = () => memberVerify(() => waitForWindowsRemoval(localAppData, [join(localAppData, "Cairn/tools"), join(localAppData, "Cairn/bin")]), () => runUninstallChecks({
    "nothing-running": running,
    "keys-removed": async () => {
      const output = await readFile(join(directory, "uninstall.log"), "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") throw new Error("Windows member uninstall output is missing", { cause: error });
        throw error;
      });
      return unnamedKeys(await existingPaths(memberKeyPaths(input.nodeId)), keysBefore, output);
    },
    "owned-files-unchanged": () => changedOwnedFiles(planted),
  }, outcomes));
  await runEach([leftovers, () => requireNoGitHubLogin("at the end", windowsSignInPaths(home)[0]!)], "Windows member leftover and GitHub login checks failed");
}

async function memberInputs(): Promise<WindowsMemberInputs> {
  return parseWindowsMemberInputs(JSON.parse((await readFile(required("CAIRN_WINDOWS_MEMBER_INPUT"), "utf8")).replace(byteOrderMark, "")));
}

const existingInstall = async () => [...await running(),
  ...await existingPaths([join(required("LOCALAPPDATA"), "Cairn/tools"), join(required("LOCALAPPDATA"), "Cairn/bin/cairn.cmd"), join(home, ".config/cairn/config.json")])];

async function memberPreflight(): Promise<void> {
  if (process.platform !== "win32") throw new Error("Windows member requires the Windows member guest runner");
  if (process.env.HOME !== undefined) throw new Error("Windows member requires HOME absent in the runner session");
  const input = await memberInputs();
  await requireDesktopSession(input);
  requireJoinName(hostname(), input.nodeId);
  if (await present(controlDirectory())) throw new Error("Windows member attempt already has a work directory");
  const leftovers = await existingInstall();
  if (leftovers.length > 0) throw new Error(`Existing Cairn install: ${leftovers.join(", ")}`);
  // Meant: a failed agent install reads "not tested", because nothing of Cairn has run yet. Without its member the pair can't pass.
  await prepareWindowsGuestAgents({ home, localAppData: required("LOCALAPPDATA"), agents: input.agents, pathFile: required("GITHUB_PATH") }, codex => command(codex, ["login", "--with-api-key"], HANG_CEILING_MS, STAND_IN_TOKEN).then(result => result.code === 0, () => false));
}

async function runMember(key: Buffer): Promise<void> {
  const input = await memberInputs();
  const summary = required("GITHUB_STEP_SUMMARY");
  const directory = runDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const keysBefore = await existingPaths(memberKeyPaths(input.nodeId));
  const profile = (await checked("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[Environment]::GetFolderPath('MyDocuments') + '\\WindowsPowerShell\\Microsoft.PowerShell_profile.ps1'"])).trim();
  const planted = await plantOwnedFiles(home, `${required("GITHUB_RUN_ID")}-${required("GITHUB_RUN_ATTEMPT")}`, profile, keysBefore);
  await writeFile(join(directory, "before.json"), JSON.stringify({ planted, keysBefore }), { flag: "wx", mode: 0o600 });
  const outcomes = Object.create(null) as Record<string, string>;
  const phase = (label: string, work: () => Promise<void>) => async () => {
    const capture = async (file: string) => {
      const config = JSON.parse(await readFile(join(home, ".config/cairn/config.json"), "utf8")) as { daemon: { stateFeedUrl: string } };
      await captureTargets([], installedHerdrConfigHome(config.daemon.stateFeedUrl), join(required("LOCALAPPDATA"), "Cairn/tools")).failure["panes.txt"]!(file);
    };
    const targets = captureTargets([join(home, ".cairn/setup-check")]).failure;
    try {
      await captureOnFailure(work, join(directory, "failure-captures"), label, { ...targets, "panes.txt": capture });
      outcomes[label] = "success";
    } catch (error) { outcomes[label] = "failure"; throw error; }
  };
  let address = "";
  try {
    await phase("join-wait", async () => {
      const line = await readFile(join(controlDirectory(), "join", "join-address.txt"), "utf8");
      address = hostJoinAddress(`On each member, run the install script with --join ${line.trim()}`);
    })();
    const deadline = Date.now() + MEMBER_APPROVAL_CEILING_MS;
    let rerun: Rerun | undefined;
    await memberLifecycle(async () => {
      await phase("install", async () => { rerun = await install(input, directory, summary, address, deadline, key); })();
      if (process.env.CAIRN_PRODUCT_PAIR !== "true") await phase("reinstall", () => reinstall(input, summary, rerun!))();
    }, async () => (await existingInstall()).length > 0, () => memberCleanup(
      phase("uninstall", () => uninstall(input, directory, summary, rerun !== undefined)),
      phase("verify", () => verify(input, directory, planted, keysBefore, outcomes))));
  } finally {
    await appendFile(summary, `\n| Windows member step | Result |\n| --- | --- |\n${["join-wait", "install", "reinstall", "uninstall", "verify", ...CHECK_STAGES].map(label => `| ${label} | ${outcomes[label] ?? "not run"} |`).join("\n")}\nPrivate evidence on the member guest: ${directory}\n`);
  }
  console.log(process.env.CAIRN_PRODUCT_PAIR === "true" ? "Windows member admission and revoke passed" : `MEMBER windows ${input.machineName} admitted and reinstalled; host revoke confirmed; uninstall checks passed`);
}

async function waitForMemberFile(phase: string, ready: () => Promise<boolean>, ceiling: number): Promise<void> {
  const started = Date.now();
  while (!await ready()) {
    const elapsed = Date.now() - started;
    if (elapsed >= ceiling) throw new Error(`Timed out waiting for ${phase}`);
    console.log(`Waiting for ${phase} (${Math.floor(elapsed / 1000)}s)`);
    await wait(JOIN_POLL_MS);
  }
}

async function finishMember(): Promise<void> {
  await rm(handoffFile(), { force: true });
  await waitForMemberFile("Windows member completion", () => present(completionFile()), WINDOWS_MEMBER_FINISH_CEILING_MS);
  const code = await readFile(completionFile(), "utf8");
  if (process.env.CAIRN_PRODUCT_PAIR !== "true") {
    const bytes = await readFile(memberSummary());
    inspectInstalledOutput([bytes], await memberEvidenceSecrets());
    await appendFile(required("GITHUB_STEP_SUMMARY"), bytes);
  }
  if (code !== "0" && process.env.CAIRN_PRODUCT_PAIR === "true") {
    const evidence = readWindowsPairEvidence(await readReceiptFile(join(controlDirectory(), errorReceipt)), isWindowsMemberError);
    if (evidence) await appendFile(required("GITHUB_OUTPUT"), `member-error=${JSON.stringify(evidence)}\n`);
  }
  // The worker has no output of its own; its start check ran in the preflight step.
  const logins = gitHubLoginProblems((await readFile(memberSummary(), "utf8")).split(/\r?\n/u), code === "0" ? ["at the end"] : []);
  if (code !== "0") throw new Error(["Windows member install or cleanup failed. See the member summary.", ...logins].join(" "));
  if (logins.length > 0) throw new Error(logins.join("; "));
  console.log("Windows member admission, host revoke and uninstall checks passed");
}

function redactLongTokens(message: string): string {
  return message.replace(/[A-Za-z0-9+/_=-]{32,}/gu, "[REDACTED]");
}

function memberEvidenceSecrets(): Promise<string[]> {
  const history = deployedSignInEnabled() ? () => readSignInEvidenceHistory(signInHistoryDirectory(runDirectory())) : undefined;
  return windowsAccountEvidenceSecrets().then(legacy => signInPublicationSecrets([required("GH_TOKEN"), ...legacy], history));
}

export async function requireWindowsMemberHandoff(handoff: string, summary: string, log: (message: string) => void = console.error,
  secrets = deployedSignInEnabled() ? memberEvidenceSecrets : undefined): Promise<void> {
  if (await present(handoff)) return;
  const bytes = await readFile(summary).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return Buffer.alloc(0);
  });
  const text = bytes.length && secrets ? inspectInstalledOutput([bytes], await secrets()) : bytes.toString("utf8");
  if (text.trim()) {
    log(redactLongTokens(text).trimEnd().split(/\r?\n/u).map(line => `Windows member: ${line}`).join("\n"));
  }
  throw new Error("The Windows member finished without publishing an admit line");
}

async function waitForHostRelease(): Promise<void> {
  if (await waitForPairStep(MAC_HOST_PAIR.jobs.host, MAC_HOST_PAIR.steps.decision, pairReadinessDeadline()) !== "ready") {
    return reportNotTested("Windows member", "Mac host did not release the paired installers");
  }
  await appendFile(required("GITHUB_OUTPUT"), "ready=true\n");
}

async function startMember(): Promise<void> {
  const key = memberHandoffKey();
  if (process.platform !== "win32") throw new Error("Windows member requires the Windows member guest runner");
  const output = required("GITHUB_OUTPUT");
  await mkdir(controlDirectory(), { mode: 0o700 });
  try { await waitForJoin(controlDirectory(), Date.now() + HOST_APPROVAL_CEILING_MS); }
  catch (error) {
    if (!(error instanceof MacHostNotTested)) throw error;
    await reportNotTested("Windows member", error.message);
    return;
  }
  // The worker owns setup through uninstall while the runner uploads its handoff.
  const child = spawn(process.execPath, [process.argv[1]!, "worker"], {
    detached: true, stdio: "ignore",
    env: { ...process.env, GITHUB_STEP_SUMMARY: memberSummary(), CAIRN_INSTALL_HANDOFF_KEY: key.toString("hex") }, windowsHide: true,
  });
  await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  child.unref();
  await appendFile(output, "worker_started=true\n");
  await waitForMemberFile("the sealed Windows member admit line", async () => await present(handoffFile()) || await present(completionFile()),
    MEMBER_APPROVAL_CEILING_MS + MEMBER_START_ALLOWANCE_MS);
  await requireWindowsMemberHandoff(handoffFile(), memberSummary());
}

/** The summary is the worker's only error record, so every nested cause is kept. */
export function workerFailureText(error: unknown): string {
  const causes = (cause: unknown): unknown[] => cause instanceof AggregateError ? [cause, ...(cause.errors as unknown[]).flatMap(causes)] : [cause];
  return redactLongTokens(causes(error).map(cause => cause instanceof Error ? cause.message : String(cause)).join("\n"));
}

export function windowsMemberFailure(error: unknown, env = process.env) {
  let first = error;
  while (first instanceof AggregateError) first = (first.errors as unknown[])[0];
  return first instanceof Error && isWindowsMemberError(first.message) ? windowsPairEvidence(first.message, env) : undefined;
}

async function memberWorker(): Promise<void> {
  let code = "1";
  try {
    await runMember(memberHandoffKey());
    code = "0";
  } catch (error) {
    await appendFile(memberSummary(), `${workerFailureText(error)}\n`);
    if (process.env.CAIRN_PRODUCT_PAIR === "true") {
      const evidence = windowsMemberFailure(error);
      if (evidence) await writeInstallJson(controlDirectory(), errorReceipt, evidence, { createOnly: true });
    }
  } finally {
    const temporary = `${completionFile()}.partial`;
    await writeFile(temporary, code, { flag: "wx", mode: 0o600 });
    await rename(temporary, completionFile());
  }
  if (code !== "0") process.exitCode = 1;
}

if (isEntry(import.meta.url, "install-windows-member")) {
  const started = process.hrtime.bigint();
  try {
    const stage = process.argv[2];
    if (stage === "preflight") {
      // Outside the readiness check: that one turns every error into "not tested", and a login must be red.
      await requireNoGitHubLogin("at the start", windowsSignInPaths(home)[0]!);
      if (await machineReady("Windows member", memberPreflight)) await appendFile(required("GITHUB_OUTPUT"), "ready=true\n");
    }
    else if (stage === "wait-release") await waitForHostRelease();
    else if (stage === "acknowledge-release") requirePairDeadline(pairReadinessDeadline());
    else if (stage === "start") await startMember();
    else if (stage === "finish") await finishMember();
    else if (stage === "worker") await memberWorker();
    else throw new Error("Expected preflight, wait-release, acknowledge-release, start, finish or worker");
  }
  catch (error) {
    const message = redactLongTokens(error instanceof Error ? error.message : String(error));
    console.error(message); process.exitCode = 1;
    if (process.env.GITHUB_STEP_SUMMARY && process.env.CAIRN_PRODUCT_PAIR !== "true") await appendFile(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
  } finally {
    const emitter = process.env.CAIRN_TELEMETRY_HELPER;
    if (emitter) {
      const result = await command(process.execPath, [emitter, "component-run", "--component-kind", "helper", "--component-name", "install-windows-member.mts",
        "--duration-ms", String((process.hrtime.bigint() - started) / 1_000_000n), "--exit-code", String(process.exitCode ?? 0)]).catch(() => undefined);
      if (result?.code !== 0) console.error("Windows member telemetry emission failed");
    } else console.error("Windows member telemetry helper unavailable");
  }
}
