#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { typeTerminalTask, waitForDesktop } from "./install-macos-terminal.mts";
import { captureTargets, failureReceipt, keepFailureCapture, saveCapture } from "./install-failure-evidence.mts";
import { browserFailureEvidence, chooseAgentsWithoutGateway, journeyLogName, keepServiceLogs, keepSetupCommandLogs, keepUninstallCommandLog, machineCheckLogName, requireSetupCommandLog } from "./install-run-files.mts";
import { bundled, driverPath, harnessRoot, isEntry } from "./driver-entry.mts";
import { MAC_CODEX_AUTH_FILE, MAC_MAX_BUNDLES, requireMacGuestDesktop } from "./install-guests.mts";
import { gitHubLoginProblems, LOGIN_CHECKS } from "./no-github-login.mts";
import { driverInputChecks, machineNotTested, machineReady, machineSkipReported, reportNotTested } from "./install-preflight.mts";
import { MAC_HOST_PAIR, pairReadiness, pairReadinessDeadline, requirePairDeadline, waitForPairStep } from "./install-pair.mts";
import { DAY_KEY_FILE, dayFile, oneComputerAccount, takeDayKey, takenDayKeys, otherAccount, parseParts, recordSystem, removeCodex, removeGitHubSignIn, requireAccountSteps, type Account } from "./one-computer.mts";
import { pointAgentsAtStandIn, STAND_IN_TOKEN, standInFailures, startStandIn, type StandIn } from "./stand-in-model.mts";
import { deployedSignInEnabled, inspectJourneyOutput, parseSignInEvidenceBatch, signInHistoryDirectory, signInPublicationSecrets } from "./journey-sign-in-evidence.mts";
import { choosePreviousInstall, previousReceipt, previousReleaseMode, type PreviousInstall } from "./install-previous-release.mts";
import { bootstrapKeys, buildPlace, publicKeys } from "../../../scripts/archive-names.mts";
import { publishedBuild } from "./install-download.mts";
import { installStages, parseReceiptJson, type InstallMachine, type ReadyCheck } from "./install-stage-receipts.mts";
import { prepareInstallReceipts, readControllerMachine, recordMacReadiness, requestInstallAction, runReceiptAction, scanMacReceiptRows, withInstallReceiptDirectory } from "../../../ci/install-stage-artifacts.mts";
import { productStages, recordMacHostMemberError, recordMacHostPairOutcome, writeMacProductReceiptBundle } from "../../../ci/installed-product.mts";
import { browserAgents, bundleStatus, isStagedPane, panePath, publishMacScreens } from "../../../ci/install-screens.mts";
import { CAPTURE_STAGES, captureNodeId, captureResults, finishCapture, privateCaptureImageDirectory, requireLocalCaptureCommand,
  LEFTOVER_UNRESOLVED, LEFTOVER_UNRESOLVED_EXIT, TUNNEL_UNCONFIRMED, TUNNEL_UNCONFIRMED_EXIT } from "./install-macos-capture.mts";

type Command = string[];
export type GuestConfig = { root: string; image: string; namePrefix: string; home: string; workDirectory: string; stateDirectory: string;
  agent: "claude" | "codex" | "both"; node: string; gh: string; codex: string; claude: string; store?: string; vncModule: string; uvx: string; path: string; provision: Command[] };
type LocalCaptureConfig = GuestConfig & { localCapture?: true };
type Identity = { run: string; attempt: string; sha: string };
const evidenceSuffix = () => oneComputerAccount() ? "-one-computer-macos" : previousReleaseMode() ? "-macos-previous-release" : process.env.CAIRN_INSTALL_REINSTALL === "true" ? "-macos-reinstall"
  : process.env.CAIRN_PRODUCT_BROWSER_FAILURE ? process.env.CAIRN_PAIR_STARTED ? "-mac-pair" : "-macos" : "";
const guestEvidenceDirectory = (temp: string, name: string, id: Identity) => join(temp, `${name}-${id.run}-${id.attempt}${evidenceSuffix()}`);
const macGuestReceiptDirectory = (work: string) => join(work, "install-stage-receipts");
export type GuestReport = Identity & { image: string; desktop: boolean; stages: Record<string, number>; finished: boolean; previousRelease?: boolean; memberFailure?: string };
type Task = Identity & { config: GuestConfig; memberMachine?: string; environment: Record<string, string> };
type Result = { code: number; exitCode: number | null; stdout: string; stderr: string };

const MEMBER_PREFIX = "cairn-member-";
const MEMBER_BASE = `${MEMBER_PREFIX}base`;
const PROTECTED_NAMES = [MEMBER_PREFIX];
const AGENT_STAGES = ["machine-check", "journey", "machine-check-reinstall"], SETUP_STAGES = ["install", "reinstall"];
// The installed browser journey (9 min) plus 4 min for the sidecar swap proof.
const HOST_BROWSER_CEILING_MS = 16 * 60_000;
const MEMBER_CHAIN_CEILING_MS = 290 * 60_000;
const MEMBER_HANDOFF = "member-approval.enc";
const MEMBER_HANDOFF_KEY = "member-approval.key";
const MEMBER_APPROVAL_LOG = "member-approval.log";
const script = fileURLToPath(import.meta.url);

/** Packs what a guest runs: the whole driver artifact, or from source the checkout files the drivers import. */
export async function packHarness(archive: string): Promise<void> {
  const contents = bundled ? ["."] : ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json", "packages", "apps", "scripts", "ci", "node_modules"];
  await checked("/usr/bin/tar", ["-czf", archive, "--exclude=.git", "--exclude=.turbo", "--exclude=reports", "-C", harnessRoot, ...contents], { timeoutMs: 600_000 });
}

const guestDriver = (task: Task, name: string) => join(task.environment.GITHUB_WORKSPACE!, relative(harnessRoot, driverPath(name)));

export function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(`Missing ${name}`);
  return value;
}

export function guestConfig(value: unknown, protectedNames = PROTECTED_NAMES): GuestConfig {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Guest configuration is missing");
  const config = value as GuestConfig;
  for (const key of ["root", "home", "workDirectory", "stateDirectory", "node", "gh", "codex", "claude", "vncModule", "uvx"] as const) {
    if (typeof config[key] !== "string" || !isAbsolute(config[key]) || resolve(config[key]) !== config[key]) throw new Error(`Invalid guest setting: ${key}`);
  }
  if (config.store !== undefined && (typeof config.store !== "string" || !isAbsolute(config.store) || resolve(config.store) !== config.store)) throw new Error("Invalid guest setting: store");
  if (typeof config.image !== "string" || !config.image.trim()) throw new Error("Guest image is missing");
  if (typeof config.namePrefix !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{6,90}-$/u.test(config.namePrefix)) throw new Error("Guest name prefix is missing or invalid");
  for (const name of [...protectedNames, config.image]) if (name.startsWith(config.namePrefix) || config.namePrefix.startsWith(name)) throw new Error(`Guest name prefix overlaps ${name}`);
  config.agent ??= "codex";
  if (!["codex", "claude", "both"].includes(config.agent)) throw new Error("Invalid guest agent");
  const work = relative(config.home, config.workDirectory);
  if (!work || work.startsWith("..") || isAbsolute(work) || ["desktop", "documents", "downloads"].includes(work.split("/")[0]!.toLowerCase())) throw new Error("Guest work folder must be in the home folder, outside protected folders");
  if (!Array.isArray(config.provision) || !config.provision.every(entry => Array.isArray(entry) && entry.length > 0 && entry.every(part => typeof part === "string" && part.length > 0))) throw new Error("Guest provisioning commands are invalid");
  if (typeof config.path !== "string" || !config.path.split(":").every(folder => isAbsolute(folder) && resolve(folder) === folder)) throw new Error("Invalid guest setting: path");
  return config;
}

export function memberConfig(value: unknown): GuestConfig {
  const config = guestConfig(value, []);
  if (!config.namePrefix.startsWith(MEMBER_PREFIX)) throw new Error(`Member guest names must start with ${MEMBER_PREFIX}`);
  return config;
}

function guestInventory(inventory: unknown): { Name: string; Running: boolean }[] {
  if (!Array.isArray(inventory) || !inventory.every((row: unknown): row is { Name: string; Running: boolean } => row !== null && typeof row === "object"
    && "Name" in row && typeof row.Name === "string" && "Running" in row && typeof row.Running === "boolean")) throw new Error("Tart inventory is unreadable");
  return inventory;
}

export function sweepTargets(prefix: string, inventory: unknown, folders: string[], images: readonly string[] = []): { guests: { Name: string; Running: boolean }[]; folders: string[] } {
  const guests = guestInventory(inventory).filter(row => row.Name.startsWith(prefix) && row.Name !== MEMBER_BASE && !images.includes(row.Name));
  const folder = new RegExp(`^${prefix.replace(/[.]/gu, "\\.")}[1-9][0-9]*-[1-9][0-9]*$`, "u");
  return { guests, folders: folders.filter(name => folder.test(name)) };
}

/** Which exported items must exist, given guest progress; the rest are recorded as present or absent. */
export function requiredEvidence(report: GuestReport | undefined): string[] {
  if (report === undefined) return [];
  const items = ["report.json", "summary.md"];
  if (report.previousRelease) items.push(previousReceipt);
  if (report.stages.inventory !== undefined) items.push("step-times.md", "collection-errors.txt");
  if (report.stages.install === 0) items.push("install-receipt.jsonl");
  if (report.stages.reinstall === 0) items.push("reinstall-receipt.jsonl");
  if (report.stages.install !== undefined) items.push("before-uninstall-receipt.jsonl", "install-bootstrap.log");
  if (report.stages.install === 0 && !report.previousRelease) items.push("setup-commands.jsonl");
  if (report.stages.uninstall !== undefined && report.stages.install !== undefined) items.push("uninstall-commands.jsonl");
  if (report.stages["member-approval"] === 0) items.push(MEMBER_APPROVAL_LOG);
  return items;
}

const browserStageFailed = (report: GuestReport | undefined) => report?.stages.browser !== undefined && report.stages.browser !== 0;

export function guestReport(text: string, expected: Identity): GuestReport {
  const report = JSON.parse(text) as GuestReport;
  if (report?.run !== expected.run || report.attempt !== expected.attempt || report.sha !== expected.sha || typeof report.finished !== "boolean" || typeof report.desktop !== "boolean"
    || report.stages === null || typeof report.stages !== "object" || !Object.values(report.stages).every(code => Number.isInteger(code))) throw new Error("Guest report identity or contents differ");
  return report;
}

export async function execute(program: string, args: string[], options: { input?: Buffer | string | undefined; env?: NodeJS.ProcessEnv; timeoutMs?: number; output?: number; signal?: AbortSignal } = {}): Promise<Result> {
  return new Promise((resolveRun, reject) => {
    const signal = AbortSignal.any([AbortSignal.timeout(options.timeoutMs ?? 3_600_000), ...(options.signal ? [options.signal] : [])]);
    const child = spawn(program, args, { env: options.env ?? process.env, stdio: ["pipe", options.output ?? "pipe", options.output ?? "pipe"], signal: options.signal === undefined ? signal : undefined, detached: options.signal !== undefined, windowsHide: true });
    const stop = () => {
      if (!child.pid) return;
      try { if (options.signal && process.platform !== "win32") process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") reject(error instanceof Error ? error : new Error(String(error))); }
    };
    if (options.signal !== undefined) {
      signal.addEventListener("abort", stop, { once: true });
      child.once("spawn", () => { if (signal.aborted) stop(); });
    }
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.stdin?.on("error", () => {});
    child.once("error", reject);
    child.once("close", code => {
      signal.removeEventListener("abort", stop);
      if (signal.aborted) reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)));
      else resolveRun({ code: code ?? 1, exitCode: code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() });
    });
    child.stdin?.end(options.input);
  });
}

export async function checked(program: string, args: string[], options: Parameters<typeof execute>[2] = {}): Promise<string> {
  const result = await execute(program, args, options);
  if (result.code !== 0) throw new Error(`${basename(program)} ${args[0] ?? ""} failed (${result.code}${/\(HTTP 404\)/u.test(result.stderr) ? ", HTTP 404" : ""}); output withheld`);
  return result.stdout;
}

export async function atomicJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await rename(temporary, path);
}

export async function privateFile(path: string): Promise<Buffer> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== userInfo().uid || (info.mode & 0o077) !== 0) throw new Error(`${basename(path)} must be a private runner-owned file`);
  return readFile(path);
}

type Launch = { phases: { phase: string; at: string }[]; error?: string; failedAt?: string; unreadable?: string };
const launchFile = (folder: string) => join(folder, "launch.json");
const launchLine = (launch: Launch, at: Date) => `at ${at.toISOString()} (+${Math.round((at.getTime() - Date.parse(launch.phases[0]?.at ?? at.toISOString())) / 1000)} s)`;
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.name : "unknown");
// Phases written by this process; a failed write keeps its phase here so the next write carries it.
const launches = new Map<string, Launch>();

/** Never throws: a missing record starts empty, and one that exists but cannot be read is marked so nothing overwrites it. */
async function readLaunch(folder: string): Promise<Launch> {
  const known = launches.get(folder);
  if (known) return known;
  let launch: Launch;
  try {
    const parsed = JSON.parse(await readFile(launchFile(folder), "utf8")) as Launch;
    launch = Array.isArray(parsed?.phases) ? parsed : { phases: [], unreadable: "no phase list" };
  } catch (error) { launch = errorCode(error) === "ENOENT" ? { phases: [] } : { phases: [], unreadable: errorCode(error) }; }
  launches.set(folder, launch);
  return launch;
}

async function writeLaunch(folder: string, launch: Launch, what: string): Promise<void> {
  if (launch.unreadable) { console.log("Missing record: launch.json unreadable, left as is"); return; }
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await atomicJson(launchFile(folder), launch);
  } catch { console.log(`Missing record: ${what}`); }
}

/** The controller's launch work runs in one silent job step, so each completed phase is logged with its time and kept in the run folder for teardown. */
export async function launchPhase(folder: string, phase: string, now = () => new Date()): Promise<void> {
  const launch = await readLaunch(folder), at = now();
  launch.phases.push({ phase, at: at.toISOString() });
  console.log(`Launch phase ${phase} ${launchLine(launch, at)}`);
  await writeLaunch(folder, launch, "launch phase");
}

/** Records why the run step stopped, creating the run folder if the failure came before it; never replaces the error being recorded. */
export async function launchFailed(folder: string, error: unknown, now = () => new Date()): Promise<void> {
  const launch = await readLaunch(folder), at = now();
  Object.assign(launch, { error: error instanceof Error ? error.message : String(error), failedAt: at.toISOString() });
  console.log(`Launch failed after ${launch.phases.at(-1)?.phase ?? "no phase"} ${launchLine(launch, at)}`);
  await writeLaunch(folder, launch, "launch failure");
}

/** The receipt teardown uploads: how far launch got, the error, and the names of the private captures that stay on the controller. */
export async function launchReceipt(folder: string): Promise<string | undefined> {
  launches.delete(folder);
  const launch = await readLaunch(folder);
  if (launch.phases.length === 0 && launch.error === undefined && launch.unreadable === undefined) return undefined;
  const last = launch.phases.at(-1), captures = `${folder}.boot-desktop`;
  let listing: { files: string[] | null; error?: string };
  try { listing = { files: (await readdir(captures)).sort() }; }
  catch (error) { listing = errorCode(error) === "ENOENT" ? { files: [] } : { files: null, error: errorCode(error) }; }
  return JSON.stringify({ lastPhase: last?.phase ?? null, lastPhaseAt: last?.at ?? null, error: launch.error ?? null, failedAt: launch.failedAt ?? null, phases: launch.phases.map(entry => entry.phase),
    ...(launch.unreadable ? { recordError: `launch.json unreadable: ${launch.unreadable}` } : {}), privateCaptures: { folder: captures, ...listing } }, null, 1);
}

/** Puts the receipt in the evidence staging folder; a failure is logged and never interrupts teardown. */
export async function stageLaunchReceipt(folder: string, staging: string): Promise<void> {
  try {
    const receipt = await launchReceipt(folder);
    if (receipt === undefined) { console.log("Missing record: launch receipt"); return; }
    await mkdir(staging, { recursive: true, mode: 0o700 });
    await writeFile(join(staging, "launch-receipt.json"), receipt, { mode: 0o600 });
  } catch { console.log("Missing record: launch receipt not staged"); }
}

export const guestAgents = (config: GuestConfig): ("claude" | "codex")[] => config.agent === "both" ? ["claude", "codex"] : [config.agent];
/** The run's own account overrides the machine's configuration. */
export function chooseGuestAgent(config: Pick<GuestConfig, "agent">, environment = process.env): void {
  if (environment.CAIRN_PRODUCT_BROWSER_FAILURE) config.agent = "both";
  if (requireAccountSteps("macos", environment) === "claude") config.agent = "claude";
}
/** Which agents the guest has, plus the run's one account and its test repository. */
export const guestAgentEnvironment = (config: Pick<GuestConfig, "agent">, environment = process.env): Record<string, string> => ({
  ...(config.agent === "both" ? {} : { CAIRN_INSTALLED_AGENT: config.agent }), CAIRN_ONE_COMPUTER_ACCOUNT: oneComputerAccount(environment) ?? "",
  ...Object.fromEntries(["CAIRN_ONE_COMPUTER_REPOSITORY", "CAIRN_ONE_COMPUTER_REPOSITORY_ID"].flatMap(name => environment[name] ? [[name, environment[name]]] : [])) });
export const names = (config: GuestConfig) => ({ base: `${config.namePrefix}base`, guest: `${config.namePrefix}run` });
const tartEnv = (config: GuestConfig) => ({ ...process.env, CAIRN_TART_ROOT: config.root, TART_HOME: join(config.root, "tart-home"), TMPDIR: join(config.root, "runtime-tmp"),
  TART_NO_AUTO_PRUNE: "1", CAIRN_MAC_GUEST_WORKDIR: config.workDirectory });
async function imageEnvironment(config: LocalCaptureConfig, driver: "tart" | "guest-tool", args: string[]) {
  if (config.localCapture) await requireLocalCaptureCommand(config, driver, args);
  return tartEnv(config);
}
export const tart = async (config: GuestConfig, args: string[], timeoutMs = 300_000, input?: Buffer | string) =>
  checked(join(config.root, "distribution/tart.app/Contents/MacOS/tart"), args, { env: await imageEnvironment(config, "tart", args), timeoutMs, input });
/** install-guests prints only STOP, GATE and status lines, so its stdout is safe to show when it refuses. */
export async function tool(config: GuestConfig, args: string[], timeoutMs = 600_000): Promise<string> {
  const result = await execute(process.execPath, [driverPath("install-guests"), "mac", ...args], { env: await imageEnvironment(config, "guest-tool", args), timeoutMs });
  if (result.code !== 0) { console.log(result.stdout); throw new Error(`install-guests ${args[0]} failed (${result.code})`); }
  return result.stdout;
}
export const inGuest = (config: GuestConfig, shell: string, args: string[] = [], timeoutMs = 120_000, input?: Buffer | string) =>
  tart(config, ["exec", ...(input === undefined ? [] : ["-i"]), names(config).guest, "/bin/zsh", "-c", shell, "zsh", ...args], timeoutMs, input);
const work = (config: GuestConfig, name: string) => join(config.workDirectory, name);
const receiptFile = (config: GuestConfig) => join(config.home, ".local/share/cairn/install-receipt.jsonl");

export async function tartList(config: GuestConfig, timeoutMs?: number): Promise<{ Name: string; Running: boolean }[]> {
  return guestInventory(JSON.parse(await tart(config, ["list", "--format", "json"], timeoutMs)));
}

/** Writes owner-only and checks mode and bytes, because the harness refuses group-readable inputs. */
export async function privateIn(config: GuestConfig, target: string, contents: Buffer | string): Promise<void> {
  const shell = 'umask 077 && /bin/mkdir -p -m 700 "$(/usr/bin/dirname "$1")" && /bin/cat > "$1" && /bin/chmod 600 "$1" && /usr/bin/stat -f %Lp "$1" && /usr/bin/shasum -a 256 "$1"';
  const [mode, sum] = (await inGuest(config, shell, [target], 600_000, contents)).trim().split("\n");
  if (mode !== "600" || sum?.split(/\s+/u)[0] !== createHash("sha256").update(contents).digest("hex")) throw new Error(`Guest file did not arrive private and intact: ${basename(target)}`);
}

export async function readGuest(config: GuestConfig, path: string, timeoutMs = 120_000): Promise<Buffer | undefined> {
  const text = await inGuest(config, 'if [ -f "$1" ]; then /usr/bin/base64 -i "$1"; else /bin/echo ABSENT; fi', [path], timeoutMs);
  return text.trim() === "ABSENT" ? undefined : Buffer.from(text.replace(/\s+/gu, ""), "base64");
}

export async function guestSignInHistory(config: GuestConfig, id: Identity, timeoutMs: number): Promise<string[]> {
  const { replicaRunDirectory } = await import("./install-macos.mts");
  const directory = signInHistoryDirectory(replicaRunDirectory(config.home, `${id.run}-${id.attempt}`));
  const output = await inGuest(config, `set -eu -o pipefail
    expected="$(/usr/bin/id -u)"
    [ ! -L "$1" ] && [ -d "$1" ] && [ "$(/usr/bin/stat -f '%u:%Lp' "$1")" = "\${expected}:700" ] || exit 1
    for batch in "$1"/*(DN); do
      [ ! -L "$batch" ] && [ -f "$batch" ] && [ "$(/usr/bin/stat -f '%u:%Lp:%l' "$batch")" = "\${expected}:600:1" ] || exit 1
      [ "$(/usr/bin/stat -f '%z' "$batch")" -le 65536 ] || exit 1
      /bin/echo "\${batch:t}"
      /usr/bin/base64 -i "$batch" | /usr/bin/tr -d '\\r\\n'
      /bin/echo
    done`, [directory], timeoutMs);
  const lines = output.trim().split(/\r?\n/u);
  if (lines.length % 2 !== 0) throw new Error("JOURNEY_SIGN_IN_EVIDENCE_REFUSED");
  return lines.flatMap((line, index) => {
    if (index % 2 !== 0) return [];
    if (!/^[a-f\d-]{36}\.json$/u.test(line)) throw new Error("JOURNEY_SIGN_IN_EVIDENCE_REFUSED");
    return parseSignInEvidenceBatch(Buffer.from(lines[index + 1]!, "base64"));
  });
}

export function identity(): Identity {
  const value = { run: required("GITHUB_RUN_ID"), attempt: required("GITHUB_RUN_ATTEMPT"), sha: required("GITHUB_SHA") };
  if (!/^[1-9][0-9]*$/u.test(value.run) || !/^[1-9][0-9]*$/u.test(value.attempt) || !/^[a-f0-9]{40}$/u.test(value.sha)) throw new Error("Invalid nightly identity");
  return value;
}
const serviceLogName = (run: string, attempt: string, name: string) => `${run}-${attempt}-${name}`;
const jobFolder = (config: GuestConfig, id: Identity) => join(config.stateDirectory, `${config.namePrefix}${id.run}-${id.attempt}`);
class RefusedFolder extends Error {}
/** Run folder names and filesystem ownership must agree before anything is removed. */
export async function removeRunFolder(folder: string, prefix: string): Promise<void> {
  const info = await lstat(folder).catch(error => { throw new RefusedFolder(`Refused: ${basename(folder)} is unreadable`, { cause: error }); });
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== userInfo().uid) throw new RefusedFolder(`Refused: ${basename(folder)} is not a runner-owned folder`);
  if (sweepTargets(prefix, [], [basename(folder)]).folders.length !== 1) throw new RefusedFolder(`Refused: ${basename(folder)} run identity differs`);
  await rm(folder, { recursive: true, force: true });
}

async function sweepFolder(folder: string, prefix: string): Promise<void> {
  try { await removeRunFolder(folder, prefix); }
  catch (error) {
    if (!(error instanceof RefusedFolder)) throw error;
    console.log(`::warning::Earlier run folder kept: ${error.message}`);
    return;
  }
  console.log(`Removed earlier run folder ${basename(folder)}`);
}

async function sweepLeg(config: GuestConfig, images: readonly string[], failures: unknown[]): Promise<void> {
  let folders: string[] = [];
  try { folders = await readdir(config.stateDirectory); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const targets = sweepTargets(config.namePrefix, JSON.parse(await tart(config, ["list", "--format", "json"])), folders, images);
  for (const row of targets.guests) {
    try {
      if (row.Running) await tart(config, ["stop", "--timeout", "120", row.Name], 180_000);
      await tart(config, ["delete", row.Name]);
      console.log(`Deleted earlier guest ${row.Name}`);
    } catch (error) { failures.push(error); }
  }
  for (const name of targets.folders) await sweepFolder(join(config.stateDirectory, name), config.namePrefix);
}

/** Names only: the login files that earlier runs copied from are still saved until they are deleted by name. */
export async function savedLoginLine(config: GuestConfig): Promise<string> {
  const found = await Promise.all(["gh-hosts.yml", "gh-hosts.yml.previous", MAC_CODEX_AUTH_FILE].map(async name => {
    if (config.store === undefined) return `${name} unknown (no store in the settings)`;
    try {
      await lstat(config.store);
      return await lstat(join(config.store, names(config).guest, name)).then(() => `${name} there`, (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return `${name} not there`; throw error; });
    } catch (error) { return `${name} unknown (${(error as NodeJS.ErrnoException).code ?? "no code"})`; }
  }));
  return `Saved logins for ${names(config).guest}: ${found.join(", ")}`;
}

export async function sweep(config: GuestConfig, otherConfig?: GuestConfig): Promise<void> {
  const failures: unknown[] = [];
  for (const each of otherConfig ? [config, otherConfig] : [config]) console.log(await savedLoginLine(each));
  const images = otherConfig ? [config.image, otherConfig.image] : [config.image];
  // Both jobs hold replica-machines for their full run, so the other job's guests are leftovers.
  await sweepLeg(config, images, failures);
  if (otherConfig) await sweepLeg(otherConfig, images, failures);
  const vms = join(config.root, "tart-home", "vms");
  let bundles = 0;
  for (const bundle of (await readdir(vms)).filter(name => !name.startsWith("."))) if ((JSON.parse(await readFile(join(vms, bundle, "config.json"), "utf8")) as { os?: unknown }).os === "darwin") bundles++;
  if (bundles + 2 > MAC_MAX_BUNDLES) failures.push(new Error(`macOS bundle limit: ${bundles} present, two more needed, ${MAC_MAX_BUNDLES} allowed`));
  if (failures.length > 0) throw new AggregateError(failures, "Guest sweep incomplete");
  console.log("Guest sweep complete");
}

export async function prepareMacRunner(machine: string, load: () => Promise<GuestConfig>, loadOther: () => Promise<GuestConfig>, verify?: () => Promise<void>): Promise<void> {
  const ready = await machineReady(machine, async () => {
    if (process.platform !== "darwin") throw new Error("macOS runner required");
    const config = await load();
    const other = await loadOther().catch((error: unknown) => {
      console.log(`Other guest config unavailable: ${error instanceof Error ? error.message : "unreadable"}`);
      return undefined;
    });
    const inventory = await tartList(config, 30_000);
    if (!inventory.some(entry => entry.Name === config.image && !entry.Running)) throw new Error("Stopped Tart base image required");
    await verify?.();
    await sweep(config, other);
  });
  if (ready) await appendFile(required("GITHUB_OUTPUT"), "ready=true\n");
}

/** The command Claude Code's setup page recommends. It names no version, so a run meets the one a new person gets that day. */
const CLAUDE_INSTALL = "set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash";

/** Gives a guest its agents. Its image and configuration may hold older ones than a new person gets, or than Cairn starts agents with. */
export async function prepareGuestAgents(config: Pick<GuestConfig, "home" | "agent" | "codex" | "gh" | "provision">, output: number, left: () => number, run: typeof execute = execute,
  search?: Parameters<typeof removeCodex>[2], platform = process.platform): Promise<void> {
  const step = async (name: string, program: string, args: string[], options: Parameters<typeof execute>[2] = { output }) => {
    const failure = await run(program, args, { ...options, timeoutMs: left() }).then(({ code }) => code === 0 ? undefined : `exit ${code}`,
      (error: Error) => error.cause instanceof Error && error.cause.name === "TimeoutError" ? "timed out" : error.message);
    if (failure !== undefined) throw new Error(`${name} failed in the guest: ${failure}`);
  };
  await mkdir(join(config.home, ".codex"), { recursive: true, mode: 0o700 });
  // Named by program only: a configured argument may hold a secret.
  for (const [index, command] of config.provision.entries()) await step(`Provisioning command ${index + 1} (${basename(command[0]!)})`, command[0]!, command.slice(1));
  if (config.agent !== "codex") {
    await step("Claude Code install", "/bin/bash", ["-c", CLAUDE_INSTALL]);
    await step("Login shell check", "/bin/zsh", ["-lc", 'printf "Claude Code in the login shell: %s, %s\\n" "$(command -v claude)" "$(claude --version)"']);
  }
  if (oneComputerAccount() === "claude") {
    await removeCodex(config.home, (program, args) => step("Codex removal", program, args), search, platform);
    await removeGitHubSignIn(config.home, (program, args, probe) => run(program === "gh" ? config.gh : program, args, { ...probe, timeoutMs: left() }), platform);
    await pointAgentsAtStandIn(config.home, "no-codex", true);
    return;
  }
  // Loaded here because the sweep runs this file before any workspace package is built.
  const { managedCodexInstall } = await import("./managed-codex.mts");
  const install = managedCodexInstall(dirname(dirname(config.codex)));
  await step(`npm install ${install.at(-1)!}`, "npm", install);
  await pointAgentsAtStandIn(config.home, () => step("Codex sign-in", config.codex, ["login", "--with-api-key"], { input: `${STAND_IN_TOKEN}\n` }).then(() => true));
  await step("Login shell check", "/bin/zsh", ["-lc", 'printf "Codex in the login shell: %s, %s\\n" "$(command -v codex)" "$(codex --version)"']);
}

async function requireGuestDesktop(config: GuestConfig): Promise<void> {
  if (process.platform !== "darwin") throw new Error("macOS guest required");
  await requireMacGuestDesktop(config.home, (program, args) => execute(program, [...args]));
}

export async function macGuestReadiness(config: GuestConfig, folder: string, output: number, before: () => Promise<void>, machine: string,
  failedCheck?: () => ReadyCheck, { desktop = requireGuestDesktop, run = execute } = {}): Promise<boolean> {
  // A minute before the controller stops waiting, so a hung step can still be reported.
  const endBy = Date.now() + GUEST_PROVISION_MS - 60_000;
  const ready = await machineReady(machine, async () => {
    await desktop(config);
    await before();
    await prepareGuestAgents(config, output, () => Math.max(1, endBy - Date.now()), run);
    const { existingPaths, macRunning } = await import("./install-inventory.mts");
    const leftovers = [...await macRunning(config.home, checked), ...await existingPaths([join(config.home, ".local/bin/cairn")])];
    if (leftovers.length > 0) throw new Error(`Existing Cairn install: ${leftovers.join(", ")}`);
  }, async (_machine, reason) => {
    await atomicJson(join(folder, "ready.json"), { ready: false, reason, check: failedCheck?.() });
  });
  if (ready) await atomicJson(join(folder, "ready.json"), { ready: true });
  return ready;
}

export async function waitForMacGuest(config: GuestConfig, startBy: number, started?: () => void): Promise<void> {
  if (!await waitFor(config, work(config, "started.json"), startBy)) throw new Error("Guest Terminal did not start the task");
  started?.();
  const path = work(config, "ready.json");
  if (!await waitFor(config, path, Date.now() + GUEST_PROVISION_MS)) throw new Error("Guest provisioning did not confirm readiness");
  const value = JSON.parse((await readGuest(config, path))?.toString() ?? "null") as { ready?: unknown; reason?: unknown; check?: unknown } | null;
  if (value?.ready === true) return;
  if (value?.ready === false && typeof value.reason === "string" && value.reason.trim()) throw new Error(value.reason, { cause: value.check });
  throw new Error("Guest readiness receipt unreadable");
}

async function typeInTerminal(config: GuestConfig, bootLog: string, keys: string): Promise<void> {
  const endpoint = new URL(/vnc:\/\/\S+/u.exec(await readFile(bootLog, "utf8"))?.[0] ?? "invalid:");
  if (endpoint.hostname !== "127.0.0.1" || !endpoint.port || !endpoint.password) throw new Error("Guest VNC endpoint is missing or not loopback");
  await checked(config.uvx, ["--from", "vncdotool", "vncdo", "--server", `${endpoint.hostname}::${endpoint.port}`, "--password", decodeURIComponent(endpoint.password), "--delay", "60", "--timeout", "120", "-"], { input: keys, timeoutMs: 300_000 });
}

/** How long a guest has, once booted, to finish its desktop and start the typed task. */
export const GUEST_START_MS = 360_000;
const GUEST_PROVISION_MS = 15 * 60_000;
const GUEST_POLL_MS = 5000;

/** Waits for the guest desktop to finish starting, bounded by the task start deadline, then opens and types the task. */
export async function launchTerminalTask(config: GuestConfig, bootLog: string, line: string, folder: string, startBy: number): Promise<void> {
  const { keyScript } = await import(pathToFileURL(config.vncModule).href) as { keyScript: (this: void, value: string) => string };
  const runGuest = (shell: string, args?: string[]) => inGuest(config, shell, args, 15_000);
  await waitForDesktop({ runGuest, pause: () => wait(GUEST_POLL_MS) }, startBy);
  await launchPhase(folder, "desktop ready");
  await typeTerminalTask({
    runGuest,
    typeLine: command => typeInTerminal(config, bootLog, keyScript(command)),
    sendKeys: keys => typeInTerminal(config, bootLog, keys),
    report: message => appendFile(required("GITHUB_STEP_SUMMARY"), message + "\n"),
  }, config.workDirectory, line, folder + ".boot-desktop", startBy);
}

async function waitFor(config: GuestConfig, path: string, deadline: number, progress?: string): Promise<boolean> {
  const began = Date.now();
  let next = began;
  while (Date.now() < deadline) {
    if (await readGuest(config, path) !== undefined) return true;
    if (progress && Date.now() >= next) {
      console.log(`${progress} (${Math.floor((Date.now() - began) / 1000)} s)`);
      next = Date.now() + 30_000;
    }
    await wait(GUEST_POLL_MS);
  }
  return false;
}

const RUN_ACCOUNT = "one-computer-account";
async function runLeg(config: GuestConfig, id: Identity): Promise<void> {
  const memberMachine = previousReleaseMode() ? undefined : process.env.CAIRN_MEMBER_MACHINE;
  const handoffKey = memberMachine ? process.send
    ? Buffer.from((await requestInstallAction({ kind: "handoff-key" }))!, "hex")
    : (await import("./install-member.mts")).memberHandoffKey() : undefined;
  delete process.env.CAIRN_INSTALL_HANDOFF_KEY;
  const folder = jobFolder(config, id), staging = guestEvidenceDirectory(required("RUNNER_TEMP"), "cairn-guest-staging", id);
  await mkdir(config.stateDirectory, { recursive: true, mode: 0o700 });
  await mkdir(folder, { mode: 0o700 });
  await mkdir(staging, { recursive: true, mode: 0o700 });
  await writeFile(join(folder, RUN_ACCOUNT), oneComputerAccount() ?? "", { mode: 0o600 });
  await launchPhase(folder, "start");
  const previous = previousReleaseMode() ? await choosePreviousInstall(publishedBuild()) : undefined;
  const receipts = previous ? undefined : await prepareInstallReceipts(required("RUNNER_TEMP"), required("GITHUB_OUTPUT"), {
    platform: "macos", run: id.run, attempt: id.attempt, image: config.image, instance: randomUUID(), build: publishedBuild().build,
  });
  await withMacReceipts(config, id, receipts?.directory, async () => {
    if (!await machineReady("Mac host guest", async () => {
      if (process.env.CAIRN_PAIR_STARTED) {
        if (process.send) await requestInstallAction({ kind: "member-hold" });
        else await requireMemberHold();
      }
      await launchHostGuest(config, id, folder, { previous, memberMachine, handoffKey }, receipts);
    })) return;
    await appendFile(required("GITHUB_OUTPUT"), "ready=true\n");
    console.log("Guest Terminal task started");
    if (!previous && memberMachine) return;
    await finishGuest(config, id, Date.now() + 120 * 60_000);
  });
}

/** A member that refused or went away after its readiness check stops the host before its guest installs. */
async function requireMemberHold(): Promise<void> {
  const deadline = pairReadinessDeadline();
  if (await waitForPairStep(MAC_HOST_PAIR.jobs.member, MAC_HOST_PAIR.steps.memberHeld, deadline) !== "ready") {
    throw new Error("Windows member did not confirm the paired release");
  }
  requirePairDeadline(deadline);
}

async function decidePair(): Promise<void> {
  const hostReady = process.env.CAIRN_HOST_READY === "true";
  const member = hostReady ? await waitForPairStep(MAC_HOST_PAIR.jobs.member, MAC_HOST_PAIR.steps.memberReady, pairReadinessDeadline()) : "pending";
  const refusal = pairReadiness(hostReady, member, undefined, MAC_HOST_PAIR.names);
  if (refusal !== undefined) return reportNotTested("Mac host / Windows member install pair", refusal);
  await appendFile(required("GITHUB_OUTPUT"), "ready=true\n");
}

type HostLaunch = { previous?: PreviousInstall | undefined; memberMachine?: string | undefined; handoffKey?: Buffer | undefined; capture?: string };

async function launchHostGuest(config: GuestConfig, id: Identity, folder: string, options: HostLaunch, receipts?: { machine: InstallMachine; directory: string }) {
  if (!receipts) return startHostGuest(config, id, folder, options);
  await recordMacReadiness(receipts.directory, receipts.machine, phase => startHostGuest(config, id, folder, options, receipts.machine, phase));
}
/** The run's secrets go into private files of the guest, never into the task's environment. */
async function carryKeys(config: GuestConfig, handoffKey: Buffer | undefined): Promise<void> {
  if (handoffKey) await privateIn(config, work(config, MEMBER_HANDOFF_KEY), handoffKey);
  const dayKey = takeDayKey();
  if (dayKey && oneComputerAccount()) await privateIn(config, work(config, DAY_KEY_FILE), dayKey);
}
async function startHostGuest(config: GuestConfig, id: Identity, folder: string, { previous, memberMachine, handoffKey, capture }: HostLaunch,
  machine?: InstallMachine, phase: (check: ReadyCheck) => void = () => {}): Promise<void> {
  const { base, guest } = names(config);
  await tart(config, ["clone", config.image, base], 900_000);
  await launchPhase(folder, "clone");
  await tool(config, ["reset", base, guest], 900_000);
  phase("guest-boot");
  if (capture) await privateBundle(config, guest);
  await launchPhase(folder, "reset");
  const boot = await tool(config, ["boot", guest]);
  const bootLog = /\blog=(\S+)/u.exec(boot)?.[1];
  if (!bootLog) throw new Error("Boot returned no VNC log");
  if (capture) {
    const pid = /\bpid=([1-9][0-9]*)\b/u.exec(boot)?.[1];
    if (!pid) throw new Error("Mac capture boot returned no PID");
    await atomicJson(join(folder, "capture-boot.json"), { pid, log: bootLog });
    await inGuest(config, "/usr/bin/sudo -n -l /sbin/shutdown -h now");
  }
  phase("guest-preparation");
  await launchPhase(folder, "boot");
  await inGuest(config, '/bin/mkdir -p -m 700 "$1" && /bin/chmod 700 "$1"', [config.workDirectory]);
  await writeFile(join(folder, "carried"), "", { mode: 0o600 });
  const inputs = JSON.parse((await privateFile(required("CAIRN_REPLICA_INPUT"))).toString()) as { answersFile: string; cloudflareTokenFile?: string };
  const answers = JSON.parse((await privateFile(inputs.answersFile)).toString()) as { answers: { nodeId: string; agents: string[]; gatewayKinds: string[]; destination: { hostNodeId: string; modelGatewayMachine: unknown }; cloudflare?: { relayHostname?: string } } };
  chooseAgentsWithoutGateway(answers.answers, guestAgents(config));
  if (capture) answers.answers.destination.hostNodeId = answers.answers.nodeId = captureNodeId(capture);
  const access = join(config.home, ".config/cairn-replica-access/access.json");
  const archive = join(folder, "workspace.tar.gz");
  await packHarness(archive);
  const task: Task = { ...id, config, ...(memberMachine ? { memberMachine } : {}), environment: { GITHUB_RUN_ID: id.run, GITHUB_RUN_ATTEMPT: id.attempt, GITHUB_SHA: id.sha, RUNNER_NAME: guest, GITHUB_WORKSPACE: work(config, "workspace"),
    GITHUB_STEP_SUMMARY: work(config, "summary.md"), CAIRN_TEST_SELECTION: "nightly", CAIRN_REPLICA_INPUT: work(config, "inputs.json"), CAIRN_REPLICA_ACCESS_FILE: access,
    CAIRN_REPLICA_ACCESS_TOKEN_ID: process.env.CAIRN_REPLICA_ACCESS_ID ?? required("CAIRN_REPLICA_ACCESS_TOKEN_ID"),
    CAIRN_INSTALL_MODE: previous ? "previous-release" : "current",
    ...(machine ? { CAIRN_INSTALL_RECEIPT_MACHINE: JSON.stringify(machine), CAIRN_INSTALL_RECEIPT_DIR: macGuestReceiptDirectory(config.workDirectory) } : {}),
    ...(process.env.CAIRN_PRODUCT_BROWSER_FAILURE ? { CAIRN_PRODUCT_BROWSER_FAILURE: process.env.CAIRN_PRODUCT_BROWSER_FAILURE } : {}),
    ...(capture ? { CAIRN_MAC_CAPTURE: "1", CAIRN_MAC_CAPTURE_ID: capture } : {}),
    ...(process.env.CAIRN_INSTALL_REINSTALL === "true" ? { CAIRN_INSTALL_REINSTALL: "true" } : {}),
    ...(deployedSignInEnabled() ? { CAIRN_DEPLOYED_JOURNEY_SIGN_IN: "1" } : {}),
    CAIRN_INSTALL_BUILD: required("CAIRN_INSTALL_BUILD"), CAIRN_INSTALL_DOWNLOADS: required("CAIRN_INSTALL_DOWNLOADS"),
    ...(previous ? { CAIRN_PREVIOUS_INSTALL: JSON.stringify(previous) } : {}),
    CAIRN_MACOS_GUEST: "1", ...guestAgentEnvironment(config) } };
  for (const [target, contents] of [[work(config, "workspace.tar.gz"), await readFile(archive)],
    [work(config, "answers.json"), JSON.stringify(answers)], [work(config, "cloudflare-token"), await privateFile(inputs.cloudflareTokenFile ?? process.env.CAIRN_CLOUDFLARE_FILE ?? required("NIGHTLY_M1_CLOUDFLARE_TOKEN_FILE"))],
    [access, await privateFile(required("CAIRN_REPLICA_ACCESS_FILE"))], [work(config, "task.json"), JSON.stringify(task)],
    [work(config, "inputs.json"), JSON.stringify({ answersFile: work(config, "answers.json"), cloudflareTokenFile: work(config, "cloudflare-token"), spawnDirectory: work(config, "spawn"), agent: config.agent === "both" ? undefined : config.agent })]] as const) {
    await privateIn(config, target, contents);
  }
  await carryKeys(config, handoffKey);
  await rm(archive);
  await launchPhase(folder, "inputs staged");
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const line = `${capture ? "umask 077; unset HISTFILE; SHELL_SESSION_HISTORY=0; " : ""}clear; cd ${quote(config.workDirectory)} && /bin/mkdir -p -m 700 workspace spawn && { /usr/bin/tar -xzf workspace.tar.gz -C workspace && ${quote(config.node)} workspace/${relative(harnessRoot, script)} guest task.json; } > wrapper.log 2>&1; /bin/echo $? > exit-code${capture ? "; exit" : ""}`;
  const startBy = Date.now() + GUEST_START_MS;
  phase("desktop-session");
  await launchTerminalTask(config, bootLog, line, folder, startBy);
  await launchPhase(folder, "typed over VNC");
  await waitForMacGuest(config, startBy, () => phase("guest-preparation"));
  await launchPhase(folder, "task started");
}

async function privateBundle(config: GuestConfig, guest: string) {
  const bundle = join(await privateCaptureImageDirectory(config.root), guest);
  const files = [".", "config.json", "disk.img", "nvram.bin"];
  const snapshot = async () => Promise.all(files.map(async name => {
    const info = await lstat(join(bundle, name), { bigint: true });
    if (!(name === "." ? info.isDirectory() : info.isFile()) || info.uid !== BigInt(userInfo().uid) ||
        (name !== "." && info.nlink !== 1n)) throw new Error("Mac capture requires a runner-owned Tart bundle");
    return info;
  }));
  await snapshot();
  await checked("/bin/chmod", ["-RN", bundle]);
  await checked("/bin/chmod", ["-R", "go-rwx", bundle]);
  return (await snapshot()).map((info, index) => {
    if ((info.mode & 0o077n) !== 0n) throw new Error("Tart candidate is not owner-only");
    return { file: files[index], device: String(info.dev), inode: String(info.ino),
      bytes: String(info.size), modifiedNs: String(info.mtimeNs) };
  });
}

const cleanGuestStop = "guest has stopped the virtual machine";
export async function shutDownCapture(config: GuestConfig, guest: string, folder: string) {
  const boot = JSON.parse((await privateFile(join(folder, "capture-boot.json"))).toString()) as { pid?: unknown; log?: unknown };
  const { pid, log } = boot;
  if (typeof pid !== "string" || !/^[1-9][0-9]*$/u.test(pid) || typeof log !== "string" ||
      dirname(log) !== join(config.root, "runs") || !basename(log).startsWith(`${guest}-`) ||
      !log.endsWith(".log") || await realpath(log) !== log) throw new Error("Mac capture boot evidence is unsafe");
  const info = await lstat(log);
  if (!info.isFile() || info.uid !== userInfo().uid || info.nlink !== 1 || (info.mode & 0o077) !== 0) throw new Error("Mac capture boot log is not private");
  const processState = () => execute("/bin/ps", ["-p", pid, "-o", "pid="], { timeoutMs: 5000 });
  const before = await processState();
  if (before.exitCode !== 0 || before.stdout.trim() !== pid || before.stderr !== "" ||
      !(await tartList(config, 30_000)).some(item => item.Name === guest && item.Running)) {
    throw new Error("Mac capture guest stopped before shutdown");
  }
  await inGuest(config, "/usr/bin/sudo -n /sbin/shutdown -h now");
  const started = Date.now(), shutdownBy = started + 180_000;
  for (;;) {
    const current = (await tartList(config, 30_000)).find(item => item.Name === guest);
    const { exitCode, stdout, stderr } = await processState();
    if (current === undefined || (exitCode !== 0 && exitCode !== 1) || stderr !== "" ||
        (exitCode === 0 ? stdout.trim() !== pid : stdout !== "")) throw new Error("Mac capture shutdown state is unreadable");
    if (!current.Running && exitCode === 1) break;
    if (Date.now() >= shutdownBy) throw new Error("Mac candidate did not shut down");
    console.log(`Waiting for macOS shutdown (${Math.floor((Date.now() - started) / 1000)} s)`);
    await wait(GUEST_POLL_MS);
  }
  const file = await open(log, "r");
  try {
    const after = await file.stat();
    const length = after.size - info.size;
    if (after.dev !== info.dev || after.ino !== info.ino || length <= 0 || length > 1024 * 1024) throw new Error("Mac capture shutdown log is missing or changed");
    const bytes = Buffer.alloc(length);
    const { bytesRead } = await file.read(bytes, 0, length, info.size);
    const lines = bytes.toString().split("\n");
    if (bytesRead !== length || lines.filter(line => line === cleanGuestStop).length !== 1 ||
        lines.some(line => line.includes("due to error") || line === "Stopping VM..." || line === "Requesting guest OS to stop...")) {
      throw new Error("Mac capture lacks a clean Tart guest stop");
    }
    return { method: "tart-guest-stop", pid, logOffset: info.size, logSha256: createHash("sha256").update(bytes).digest("hex") };
  } finally { await file.close(); }
}

async function removeCaptureDesktop(folder: string) {
  const path = `${folder}.boot-desktop`;
  const info = await lstat(path).catch(error => { if (errorCode(error) !== "ENOENT") throw error; });
  if (info === undefined) return;
  if (!info.isDirectory() || info.uid !== userInfo().uid || (info.mode & 0o077) !== 0 || await realpath(path) !== path) {
    throw new Error("Mac capture desktop folder ownership is unclear");
  }
  const files = await readdir(path);
  for (const name of files) {
    if (name !== "terminal.png" && name !== "terminal-windows.txt") throw new Error("Unexpected files in Mac capture desktop folder");
    const entry = await lstat(join(path, name));
    if (!entry.isFile() || entry.uid !== info.uid || entry.nlink !== 1) throw new Error("Mac capture desktop file ownership is unclear");
  }
  for (const name of files) await unlink(join(path, name));
  await rmdir(path);
}

async function captureHost(): Promise<void> {
  if (process.platform !== "darwin") throw new Error("The Mac guest controller requires macOS");
  if (oneComputerAccount()) throw new Error("A Mac capture can't run with CAIRN_ONE_COMPUTER_ACCOUNT");
  const config: LocalCaptureConfig = { ...await loadConfig("CAIRN_MACOS_GUEST_CONFIG"), localCapture: true };
  const id = identity();
  const { build, downloads } = publishedBuild();
  await driverInputChecks("macos")[0]!.run();
  await privateFile(required("CAIRN_REPLICA_ACCESS_FILE"));
  required("CAIRN_REPLICA_ACCESS_TOKEN_ID");
  if (!(await tartList(config)).some(item => item.Name === config.image && !item.Running)) throw new Error("Stopped Tart base image required");
  const other: LocalCaptureConfig = { ...await loadConfig("CAIRN_MACOS_OTHER_GUEST_CONFIG", memberConfig), localCapture: true };
  await sweep(config, other);
  const folder = jobFolder(config, id), staging = join(folder, "evidence"), capture = randomUUID();
  const { guest, base } = names(config);
  await mkdir(config.stateDirectory, { recursive: true, mode: 0o700 });
  let created = false, marked = false;
  try {
    if (await lstat(`${folder}.boot-desktop`).then(() => true, error => { if (errorCode(error) === "ENOENT") return false; throw error; })) {
      throw new Error("Mac capture desktop folder already exists");
    }
    await mkdir(folder, { mode: 0o700 });
    created = true;
    await writeFile(join(folder, "capture-owned"), capture, { mode: 0o600, flag: "wx" });
    marked = true;
    await checked("/bin/chmod", ["-N", folder]);
    await launchPhase(folder, "start");
    await launchHostGuest(config, id, folder, { capture });
    const finished = await waitFor(config, work(config, "exit-code"), Date.now() + 120 * 60_000, "Waiting for Mac capture stages");
    const code = finished ? (await readGuest(config, work(config, "exit-code")))?.toString().trim() : undefined;
    if (code === String(LEFTOVER_UNRESOLVED_EXIT)) throw new Error(LEFTOVER_UNRESOLVED);
    if (code === String(TUNNEL_UNCONFIRMED_EXIT)) throw new Error(TUNNEL_UNCONFIRMED);
    if (code !== "0") throw new Error("Mac capture wrapper did not exit zero");
    const report = await readGuest(config, work(config, "report.json")).then(bytes => guestReport(bytes?.toString() ?? "{}", id))
      .catch(() => { throw new Error("Mac capture guest report is unreadable or mismatched"); });
    const marker = await readGuest(config, work(config, "capture-complete.json"));
    const expected = { ...id, build, capture };
    if (!report.finished || !report.desktop || report.image !== config.image ||
        Object.keys(report.stages).length !== CAPTURE_STAGES.length || !CAPTURE_STAGES.every(stage => report.stages[stage] === 0) ||
        !marker?.equals(Buffer.from(JSON.stringify(expected)))) throw new Error("Mac capture completion evidence is missing or mismatched");
    await mkdir(staging, { mode: 0o700 });
    const { EVIDENCE, replicaRunDirectory } = await import("./install-macos.mts");
    for (const item of ["report.json", "summary.md", "wrapper.log", "stages.log", "capture-complete.json",
      ...CAPTURE_STAGES.map(stage => `capture-${stage}.json`), "install-receipt.jsonl", `spawn/${machineCheckLogName(id.run, id.attempt)}`,
      ...[EVIDENCE.setupLog, EVIDENCE.stepTimes, EVIDENCE.services, EVIDENCE.processes, EVIDENCE.errors, "setup-commands.jsonl"].map(file => `evidence/${file}`)]) {
      const content = await readGuest(config, work(config, item));
      if (content === undefined || (content.length === 0 && item !== "wrapper.log")) throw new Error(`Missing private capture evidence: ${item}`);
      await writeFile(join(staging, basename(item)), content, { mode: 0o600, flag: "wx" });
    }
    if ((await privateFile(join(staging, EVIDENCE.errors))).toString().trim() !== "none") throw new Error("Mac capture evidence collection failed");
    const results = await captureResults(staging);
    const directory = replicaRunDirectory(config.home, `${id.run}-${id.attempt}`);
    const baseline = join(directory, "capture-baseline.json");
    const saved = await readGuest(config, baseline);
    const savedBaseline = JSON.parse(saved?.toString() ?? "null") as Record<string, unknown> | null;
    const digests = savedBaseline?.agentConfigSha256;
    const deletedTunnelId = savedBaseline?.deletedTunnelId;
    if (!saved || !savedBaseline || Object.keys(savedBaseline).length !== 8 ||
        typeof deletedTunnelId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(deletedTunnelId) ||
        Object.entries({ version: 1, ...expected }).some(([key, value]) => savedBaseline[key] !== value) ||
        !Array.isArray(digests) || digests.length !== 3 || digests.some(value => typeof value !== "string" || !/^[a-f\d]{64}$/u.test(value))) {
      throw new Error("Mac capture baseline is missing or mismatched");
    }
    const place = buildPlace(downloads, build);
    const shutdown = await shutDownCapture(config, guest, folder);
    await tart(config, ["delete", base]);
    await atomicJson(join(folder, "capture-receipt.json"), { version: 1, ...expected, candidate: guest, sourceImage: config.image,
      bundle: await privateBundle(config, guest), baseline, shutdown, deletedTunnelId, baselineSha256: createHash("sha256").update(saved).digest("hex"),
      artifacts: { downloads, runtime: publicKeys(build, place), bootstrap: bootstrapKeys(build, place) }, results });
    await appendFile(required("GITHUB_STEP_SUMMARY"), `Mac candidate stopped. Build: ${build}.\n` +
      CAPTURE_STAGES.map(stage => `${stage}: ${results[stage].status}${results[stage].status === "not-applicable" ? " (gatewayKinds=[])" : ""}\n`).join(""));
  } catch (error) {
    const failures: string[] = [];
    if (marked) await discardCapture(config, folder, failures);
    else if (created) await removeRunFolder(folder, config.namePrefix).catch(() => failures.push("Partial capture folder cleanup failed"));
    throw new AggregateError([error, ...failures.map(message => new Error(message))], "Mac capture failed");
  }
}

async function discardCapture(config: GuestConfig, folder: string, failures: string[]) {
  await removeCaptureDesktop(folder).catch(() => failures.push("Capture desktop cleanup failed"));
  const local: LocalCaptureConfig = { ...config, localCapture: true };
  await destroy(local, folder, failures, Date.now() + 600_000, true);
}

export async function cleanupCapture(config: GuestConfig, id: Identity): Promise<void> {
  const folder = jobFolder(config, id);
  try { await privateFile(join(folder, "capture-owned")); }
  catch (error) { if (errorCode(error) === "ENOENT") return; throw error; }
  const failures: string[] = [];
  await discardCapture(config, folder, failures);
  if (failures.length) throw new AggregateError(failures.map(message => new Error(message)), "Mac capture cleanup failed");
}

export function requireHostCleanup(report: GuestReport | undefined): void {
  if (!report?.finished || report.stages["cleanup-complete"] !== 0) throw new Error("Host cleanup proof is missing");
}

export async function finishGuest(config: GuestConfig, id: Identity, deadline = Date.now() + 15 * 60_000): Promise<void> {
  if (await readGuest(config, work(config, "started.json")) === undefined) throw new Error("The guest task never started; host cleanup is unconfirmed");
  if (!await waitFor(config, work(config, "exit-code"), deadline)) throw new Error("The guest task did not exit before the cleanup deadline");
  const report = guestReport((await readGuest(config, work(config, "report.json")))?.toString() ?? "{}", id);
  const passed = (await import("./install-macos.mts")).macHostStagesPassed(report);
  await recordMacHostPairOutcome(report, passed);
  if (oneComputerAccount()) await recordSystem("macos", stage => report.stages[stage] === undefined ? undefined : report.stages[stage] === 0 ? "passed" : "failed",
    parseParts(parseReceiptJson((await readGuest(config, work(config, dayFile)))?.toString() ?? "")));
  requireHostCleanup(report);
  const result = (stage: string) => report.stages[stage] === undefined ? "not run" : report.stages[stage] === 0 ? "passed" : "failed";
  const rows = ["browser", "member-join", "member-approval", "member-finished", "uninstall", "verify"].map(stage => `| ${stage} | ${result(stage)} |`).join("\n");
  await appendFile(required("GITHUB_STEP_SUMMARY"), `\n| Mac host stage | Result |\n| --- | --- |\n${rows}\n`);
  await appendFile(required("GITHUB_OUTPUT"), `outcome=${passed ? "passed" : "failed"}\n`);
  if (!passed) throw new Error(`Guest stages failed: ${JSON.stringify(report.stages)}`);
  console.log(previousReleaseMode() ? "Previous-release install and new-build uninstall passed" : "Mac guest checks passed");
}

export async function exportJoin(config: GuestConfig, id: Identity, directory: string, {
  read = readGuest, finish = finishGuest, now = Date.now, pause = (delay: number) => wait(delay),
} = {}): Promise<void> {
  const { hostJoinAddress, HOST_APPROVAL_CEILING_MS } = await import("./install-member.mts");
  const deadline = now() + HOST_APPROVAL_CEILING_MS;
  const address = work(config, "join-address.txt");
  let joinBytes = await read(config, address);
  while (joinBytes === undefined) {
    const bytes = await read(config, work(config, "report.json"));
    const report = bytes && guestReport(bytes.toString(), id);
    const memberJoin = report?.stages["member-join"];
    if (report?.finished || (memberJoin !== undefined && memberJoin !== 0) || await read(config, work(config, "exit-code")) !== undefined) {
      joinBytes = await read(config, address);
      if (joinBytes !== undefined) break;
      await finish(config, id);
      throw new Error("The Mac host guest finished without a join address");
    }
    if (now() >= deadline) throw new Error("The Mac host guest published no join address");
    await pause(5000);
    joinBytes = await read(config, address);
  }
  const line = joinBytes.toString().trim();
  hostJoinAddress(`On each member, run the install script with --join ${line}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, "join-address.txt"), line, { mode: 0o600 });
}

export function memberJobFinished(value: unknown, name = "windows-member / windows-member"): { conclusion: string } | undefined {
  if (!Array.isArray(value) || value.length === 0) throw new Error("Unreadable member job listing");
  const jobs = value.flatMap((page: unknown) => {
    if (page === null || typeof page !== "object" || !("jobs" in page) || !Array.isArray(page.jobs)) throw new Error("Unreadable member job listing");
    return page.jobs as { name?: unknown; status?: unknown; conclusion?: unknown; steps?: unknown }[];
  });
  if (jobs.some(job => job === null || typeof job !== "object" || typeof job.name !== "string" || typeof job.status !== "string")) throw new Error("Unreadable member job listing");
  const members = jobs.filter(job => job.name === name);
  if (members.length > 1) throw new Error("Duplicate Windows member jobs");
  const member = members[0];
  if (member?.status !== "completed") return undefined;
  if (typeof member.conclusion !== "string" || !member.conclusion) throw new Error("Member job has no conclusion");
  return { conclusion: machineSkipReported(member.steps) ? "not-tested" : member.conclusion };
}

export async function memberBeforeHostCleanup(poll: () => Promise<{ conclusion: string } | undefined>, next: () => Promise<void>, finish: (result: { conclusion: string }) => Promise<void>): Promise<void> {
  while (true) {
    const result = await poll();
    if (result) { await finish(result); return; }
    await next();
  }
}

async function readMemberJob(id: Identity, request?: typeof checked): Promise<{ conclusion: string } | undefined> {
  if (!request && process.send) {
    const result = await requestInstallAction({ kind: "member-job" });
    return result === undefined ? undefined : JSON.parse(result) as { conclusion: string };
  }
  return memberJobFinished(JSON.parse(await (request ?? checked)("gh", ["api", "--paginate", "--slurp", `repos/${required("GITHUB_REPOSITORY")}/actions/runs/${id.run}/attempts/${id.attempt}/jobs?per_page=100`], { timeoutMs: 15_000 })));
}

async function readMemberHandoff(id: Identity, request = checked): Promise<Buffer | undefined> {
  const run = `${id.run}-${id.attempt}`, repository = required("GITHUB_REPOSITORY");
  const name = `windows-member-approval-${run}`;
  const listing = JSON.parse(await request("gh", ["api", `repos/${repository}/actions/runs/${id.run}/artifacts?name=${name}`], { timeoutMs: 30_000 })) as { artifacts?: { name: string; expired: boolean }[] };
  if (!Array.isArray(listing.artifacts)) throw new Error("Unreadable Windows member handoff listing");
  if (listing.artifacts.length === 0) return undefined;
  if (listing.artifacts.length !== 1 || listing.artifacts[0]?.name !== name || listing.artifacts[0].expired !== false) throw new Error("Windows member handoff is ambiguous or expired");
  const directory = await mkdtemp(join(required("RUNNER_TEMP"), "cairn-member-handoff-"));
  try {
    await request("gh", ["run", "download", id.run, "--repo", repository, "--name", name, "--dir", directory], { timeoutMs: 60_000 });
    return await readFile(join(directory, `cairn-member-${run}.enc`));
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function stageMemberHandoff(config: GuestConfig, id: Identity): Promise<boolean> {
  const sealed = process.send ? await requestInstallAction({ kind: "member-handoff" }) : (await readMemberHandoff(id))?.toString("base64");
  if (sealed === undefined) return false;
  const target = work(config, MEMBER_HANDOFF), temporary = `${target}.partial`;
  await privateIn(config, temporary, Buffer.from(sealed, "base64"));
  await inGuest(config, '/bin/mv -f -- "$1" "$2"', [temporary, target]);
  return true;
}

async function finishMember(config: GuestConfig, id: Identity): Promise<void> {
  const started = Date.now(), deadline = started + MEMBER_CHAIN_CEILING_MS;
  let staged = false, warned = false;
  await memberBeforeHostCleanup(async () => {
    try { return await readMemberJob(id); }
    catch (error) {
      console.log(`::warning::Member completion unreadable: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }, async () => {
    if (Date.now() >= deadline) throw new Error("The Windows member job did not finish; the host guest must be retained");
    if (!staged) {
      try { staged = await stageMemberHandoff(config, id); }
      catch (error) {
        if (!warned) console.log(`::warning::Windows member handoff unavailable: ${error instanceof Error ? error.message : "unknown error"}`);
        warned = true;
      }
      if (!staged) console.log(`Waiting for the sealed Windows member admit line (${Math.floor((Date.now() - started) / 1000)}s)`);
    }
    await wait(15_000);
  }, async finished => {
    const target = work(config, "member-finished.json"), temporary = `${target}.partial`;
    await privateIn(config, temporary, JSON.stringify(finished));
    await inGuest(config, '/bin/mv -f -- "$1" "$2"', [temporary, target]);
    await finishGuest(config, id);
  });
}

/** Stops the guest task's process group so evidence and sign-ins are read from a quiet guest. */
export async function stopGuestTask(config: GuestConfig, deadline = Infinity): Promise<boolean> {
  const within = (ceiling: number) => Math.max(1, Math.min(ceiling, deadline - Date.now()));
  if (await readGuest(config, work(config, "exit-code"), within(120_000)) !== undefined) return true;
  const started = await readGuest(config, work(config, "started.json"), within(120_000));
  if (started === undefined) return false;
  const pid = (JSON.parse(started.toString()) as { pid?: unknown }).pid;
  if (!Number.isSafeInteger(pid)) return false;
  const shell = 'group=$(/bin/ps -o pgid= -p "$1" | /usr/bin/tr -d " "); [ -z "$group" ] && exit 0; /bin/kill -TERM -- "-$group"; for second in $(/usr/bin/seq 60); do /bin/ps -g "$group" -o pid= >/dev/null || exit 0; /bin/sleep 1; done; /bin/kill -KILL -- "-$group"; /bin/sleep 2; ! /bin/ps -g "$group" -o pid= >/dev/null';
  try { await inGuest(config, shell, [String(pid)], within(90_000)); return true; } catch { return false; }
}

const listing = 'const fs=require("node:fs"),path=require("node:path"),home=process.argv[1],rows=[];const visit=entry=>{let info;try{info=fs.lstatSync(entry)}catch(error){if(error.code==="ENOENT"){rows.push({path:path.relative(home,entry),kind:"absent"});return}throw error}rows.push({path:path.relative(home,entry),bytes:info.size,kind:info.isSymbolicLink()?"link":info.isDirectory()?"directory":info.isFile()?"file":info.isSocket()?"socket":"other"});if(info.isDirectory()&&!info.isSymbolicLink())for(const child of fs.readdirSync(entry).sort())visit(path.join(entry,child))};for(const root of process.argv.slice(2))visit(root);console.log(JSON.stringify(rows,null,1))';

export function shouldExportFailureCaptures(report: Pick<GuestReport, "finished" | "stages"> | undefined, names: readonly string[]): boolean {
  return names.length > 0 || !report?.finished || Object.values(report.stages).some(code => code !== 0);
}

async function exportEvidence(config: GuestConfig, id: Identity, runDirectory: string, staging: string, secrets: Map<string, string>, until: number, missing: string[], failures: string[], evidence: typeof import("./install-macos.mts").EVIDENCE): Promise<GuestReport | undefined> {
  const remaining = () => Math.max(1000, Math.min(120_000, until - Date.now()));
  const step = async (name: string, work: () => Promise<void>) => {
    if (Date.now() >= until) { missing.push(`${name} (abandoned for destroy)`); return; }
    try { await work(); } catch { missing.push(name); }
  };
  let report: GuestReport | undefined;
  await step("report.json", async () => { const bytes = await readGuest(config, work(config, "report.json"), remaining()); if (!bytes) { missing.push("report.json"); return; } report = guestReport(bytes.toString(), id); await writeFile(join(staging, "report.json"), bytes, { mode: 0o600 }); });
  for (const [name, source] of [["summary.md", work(config, "summary.md")], ["wrapper.log", work(config, "wrapper.log")], ["stages.log", work(config, "stages.log")], [previousReceipt, work(config, previousReceipt)],
    [MEMBER_APPROVAL_LOG, work(config, MEMBER_APPROVAL_LOG)],
    ...["install", "reinstall", "before-uninstall"].map(stage => [`${stage}-receipt.jsonl`, work(config, `${stage}-receipt.jsonl`)]),
    ["current-receipt.jsonl", receiptFile(config)], ["zprofile-before", work(config, "zprofile-before")], ["zprofile-after-install", work(config, "zprofile-after-install")],
    ["zprofile-after", join(config.home, ".zprofile")], ["stand-in.log", work(config, "stand-in.log")], ["stand-in-counts.json", work(config, "stand-in-counts.json")]] as const) {
    await step(name, async () => {
      const bytes = await readGuest(config, source, remaining()) ?? (name === previousReceipt && previousReleaseMode() ? await readGuest(config, join(config.home, ".local/state/cairn-nightly-macos", previousReceipt), remaining()) : undefined);
      await writeFile(join(staging, bytes ? name : `${name}.absent`), bytes ?? "", { mode: 0o600 });
      if (name === "summary.md") failures.push(...gitHubLoginProblems((bytes ?? "").toString().split("\n"), LOGIN_CHECKS.filter(moment => report?.stages[moment === "at the start" ? "inventory" : "verify"] === 0)));
    });
  }
  await step("run evidence", async () => { // The raw logs too: a hung install stops the guest task before it writes the named copies.
    const raw = (await inGuest(config, '/bin/ls "$1" 2>/dev/null | /usr/bin/grep "^bootstrap-.*\\.log$" || true', [join(config.home, ".local/state/cairn-nightly-macos")], remaining())).split("\n").filter(Boolean).map(name => [basename(name), join(config.home, ".local/state/cairn-nightly-macos", basename(name))]);
    for (const [name, source] of [...[...Object.values(evidence), "setup-commands.jsonl", "uninstall-commands.jsonl"].map(name => [name, work(config, join("evidence", name))]), ...raw]) { const bytes = await readGuest(config, source!, remaining()); if (bytes) await writeFile(join(staging, name!), bytes, { mode: 0o600 }); }
    // A browser hang outlives the run step, so the guest never copies these into its evidence folder; read them where they were written.
    const originals = browserFailureEvidence(browserStageFailed(report), join(runDirectory, "state/cairn/logs"), join(runDirectory, "config"));
    for (const [name, source] of Object.entries(originals)) { const bytes = await readGuest(config, work(config, join("evidence", name)), remaining()) ?? await readGuest(config, source, remaining()); if (bytes) await writeFile(join(staging, name), bytes, { mode: 0o600 }); }
  });
  if (report?.stages.install === 0 && !report.previousRelease) await step("setup-commands.jsonl", async () => {
    console.log(`Setup command log: ${await requireSetupCommandLog(join(staging, "setup-commands.jsonl"))} rows`);
  });
  // Private like the Windows journey log: kept on the host beside the run folder, never staged for upload.
  const retainedEvidence = `${jobFolder(config, id)}${evidenceSuffix()}`;
  for (const [label, names] of [["journey log", ["journey.log"]], ["machine check log", ["machine-check.log"]], ["service logs", ["connector.log", "sidecar.log"]]] as const) await step(label, async () => {
    for (const name of names) {
      const source = name === "journey.log" ? journeyLogName(id.run, id.attempt) : name === "machine-check.log" ? machineCheckLogName(id.run, id.attempt) : serviceLogName(id.run, id.attempt, name);
      const bytes = await readGuest(config, work(config, join("spawn", source)), remaining());
      if (bytes) await writeFile(`${retainedEvidence}.${name}`, bytes, { flag: "wx", mode: 0o600 });
    }
  });
  await step("state listing", async () => { await writeFile(join(staging, "state-after-cleanup.json"), await tart(config, ["exec", names(config).guest, config.node, "-e", listing, config.home, join(config.home, ".local/state/cairn"), join(runDirectory, "state/cairn")], remaining()), { mode: 0o600 }); });
  await step("sidecar token", async () => {
    const saved = await readGuest(config, work(config, "sidecar-token"), remaining()) ?? await readGuest(config, join(runDirectory, "config/cairn/config.json"), remaining());
    const token = saved === undefined ? undefined : saved.toString().startsWith("{") ? (JSON.parse(saved.toString()) as { sidecar?: { authToken?: string } }).sidecar?.authToken : saved.toString().trim();
    const started = await readGuest(config, work(config, "started.json"), remaining()) !== undefined;
    const noConfig = token === undefined && await readGuest(config, work(config, "sidecar-token.absent"), remaining()) !== undefined;
    if (noConfig) await writeFile(join(staging, "sidecar-token.absent"), "", { mode: 0o600 });
    secrets.set("sidecar token", sidecarSecret(token, started, noConfig, report));
  });
  const present = await readdir(staging);
  const side = (name: string) => present.includes(name) ? join(staging, name) : "/dev/null";
  const diff = await execute("/usr/bin/diff", ["-u", side("zprofile-before"), side("zprofile-after")]);
  if (diff.code > 1) missing.push("zprofile diff"); else await writeFile(join(staging, "zprofile.diff"), diff.stdout || "No difference.\n", { mode: 0o600 });
  for (const name of requiredEvidence(report)) if (!present.includes(name)) missing.push(name);
  // The text secret check cannot inspect a desktop image, so raw captures stay private.
  await step("failure captures", async () => {
    const folder = work(config, "failure-captures"), retained = `${retainedEvidence}.failure-captures`;
    const names = (await inGuest(config, 'if [ -d "$1" ]; then /bin/ls -1 "$1"; fi', [folder], remaining())).trim().split("\n")
      .filter(name => name === failureReceipt || /^[a-z0-9-]+-(?:desktop\.png|page\.png|panes\.txt|trust\.json|cpu\.txt)$/u.test(name));
    if (!shouldExportFailureCaptures(report, names)) return;
    if (!names.includes(failureReceipt)) missing.push(failureReceipt);
    if (!names.length) return;
    await mkdir(retained, { mode: 0o700 });
    names.sort((left, right) => Number(right === failureReceipt) - Number(left === failureReceipt));
    for (const name of names) {
      await step(name, async () => {
        const bytes = await readGuest(config, join(folder, name), remaining());
        if (!bytes?.length) { missing.push(name); return; }
        await writeFile(join(retained, name), bytes, { mode: 0o600 });
        if (name === failureReceipt) await writeFile(join(staging, name), bytes, { mode: 0o600 });
      });
    }
    await appendFile(required("GITHUB_STEP_SUMMARY"), `Private macOS failure captures: ${retained}\n`);
  });
  return report;
}

async function requireTeardownProof(config: GuestConfig, id: Identity): Promise<void> {
  if (!await readMemberJob(id)) throw new Error("Windows member completion is unconfirmed");
  if (await readGuest(config, work(config, "exit-code")) === undefined) throw new Error("The host task exit is unconfirmed");
  const bytes = await readGuest(config, work(config, "report.json"));
  requireHostCleanup(bytes === undefined ? undefined : guestReport(bytes.toString(), id));
}

export async function finishMemberBeforeTeardown(
  config: GuestConfig, id: Identity, failures: string[],
  member = { requested: !previousReleaseMode() && Boolean(process.env.CAIRN_MEMBER_MACHINE), uploadOutcome: process.env.CAIRN_MEMBER_JOIN_UPLOAD_OUTCOME },
  finish = finishMember,
): Promise<void> {
  if (!member.requested) return;
  if (member.uploadOutcome !== "success") return console.log("Skipping Windows member wait: no join line was uploaded.");
  try { await finish(config, id); }
  catch (error) {
    await requireTeardownProof(config, id).catch((proofError: unknown) => {
      throw new Error(`Host guest retained: ${proofError instanceof Error ? proofError.message : "host cleanup is unconfirmed"}`, { cause: error });
    });
    failures.push(error instanceof Error ? error.message : String(error));
  }
}

async function teardownHostGuest(config: GuestConfig, folder: string, failures: string[], started: number): Promise<void> {
  const count = failures.length;
  await destroy(config, folder, failures, started + DESTROY_WITHIN_MS);
  if ((process.env.CAIRN_PRODUCT_BROWSER_FAILURE || process.env.CAIRN_INSTALL_REINSTALL === "true") && failures.length === count)
    await appendFile(required("GITHUB_OUTPUT"), "fixture_clean=true\n");
}

async function readMacGuestReceiptRows(config: GuestConfig, id: Identity, stages: readonly string[]) {
  if (!await lstat(join(jobFolder(config, id), "carried")).then(() => true, () => false)) return [];
  return scanMacReceiptRows((command, args) => inGuest(config, command, args, 15_000), macGuestReceiptDirectory(config.workDirectory), stages);
}

async function withMacReceipts(config: GuestConfig, id: Identity, directory: string | undefined, operation: (flush: () => Promise<void>) => Promise<void>) {
  if (process.env.CAIRN_PRODUCT_BROWSER_FAILURE) return operation(async () => {
    const machine = directory && !process.env.CAIRN_PAIR_STARTED && await readControllerMachine(directory, { ...id, platform: "macos" });
    if (!directory || !machine) return;
    const rows = await readMacGuestReceiptRows(config, id, productStages).catch(() => { console.error("::warning::Mac product stage receipts unavailable"); return []; });
    await writeMacProductReceiptBundle(directory, machine, rows, required("GITHUB_OUTPUT"));
  });
  await withInstallReceiptDirectory(directory, { ...id, platform: "macos" },
    () => readMacGuestReceiptRows(config, id, installStages.filter(stage => stage !== "machine-ready")),
    (root, machine, rows) => requestInstallAction({ kind: "receipts", directory: root, machine, rows }), operation);
}

function runInstallController(command: string, otherGuestConfig: string | undefined): Promise<void> {
  if (command === "pair-decision") return decidePair();
  const githubCommand: typeof checked = (program, args, options) => checked(program, args, {
    ...options, env: { PATH: process.env.PATH, HOME: process.env.HOME, GH_TOKEN: process.env.GH_TOKEN },
  });
  return runReceiptAction(otherGuestConfig ? [script, command, otherGuestConfig] : [script, command], async (name, file, root) => {
    const { DefaultArtifactClient } = await import("@actions/artifact");
    return new DefaultArtifactClient().uploadArtifact(name, [file], root, { retentionDays: 7 });
  }, {
    "handoff-key": async () => (await import("./install-member.mts")).memberHandoffKey().toString("hex"),
    "member-hold": requireMemberHold,
    "member-job": async () => JSON.stringify(await readMemberJob(identity(), githubCommand)),
    "member-handoff": async () => (await readMemberHandoff(identity(), githubCommand))?.toString("base64"),
  });
}

async function macReceiptProducerCompleted(config: GuestConfig, id: Identity): Promise<boolean> {
  const directory = process.env.CAIRN_INSTALL_CONTROLLER_RECEIPTS;
  const machine = directory ? await readControllerMachine(directory, { ...id, platform: "macos" }) : undefined;
  if (!machine) return false;
  const carried = await lstat(join(jobFolder(config, id), "carried")).then(() => true, () => false);
  if (!carried || (await readGuest(config, work(config, "exit-code"), 15_000))?.toString().trim() !== "0") return false;
  const report = guestReport((await readGuest(config, work(config, "report.json"), 15_000))?.toString() ?? "{}", id);
  return report.finished && report.image === machine.image && report.stages["cleanup-complete"] === 0 && report.stages.infrastructure === undefined;
}

export async function teardown(config: GuestConfig, id: Identity, flush: () => Promise<void>): Promise<void> {
  const failures: string[] = [], missing: string[] = [], secrets = new Map<string, string>();
  const folder = jobFolder(config, id);
  if (process.env.CAIRN_GUEST_NOT_TESTED === "true") {
    try { await flush(); }
    finally {
      console.log(`Launch receipt: ${await launchReceipt(folder).catch(() => undefined) ?? "none recorded"}`);
      const started = Date.now();
      await teardownHostGuest(config, folder, failures, started);
    }
    if (failures.length > 0) throw new Error(failures.join("\n"));
    return;
  }
  if (process.env.RUNNER_TEMP?.trim()) await stageLaunchReceipt(folder, guestEvidenceDirectory(process.env.RUNNER_TEMP, "cairn-guest-staging", id));
  // A retained guest skips publication, so the receipt goes to the job log instead of being lost.
  await finishMemberBeforeTeardown(config, id, failures).catch(async (error: unknown) => {
    console.log(`Launch receipt: ${await launchReceipt(folder).catch(() => undefined) ?? "none recorded"}`);
    await flush();
    throw error;
  });
  let completed = false;
  const started = Date.now(), destroyAt = started + 9 * 60_000;
  try {
    const inputs = JSON.parse((await privateFile(required("CAIRN_REPLICA_INPUT"))).toString()) as { cloudflareTokenFile?: string };
    secrets.set("cloudflare", (await privateFile(inputs.cloudflareTokenFile ?? process.env.CAIRN_CLOUDFLARE_FILE ?? required("NIGHTLY_M1_CLOUDFLARE_TOKEN_FILE"))).toString().trim());
    secrets.set("access", (JSON.parse((await privateFile(required("CAIRN_REPLICA_ACCESS_FILE"))).toString()) as { clientSecret?: string }).clientSecret ?? "");
  } catch { failures.push("Host secret values unreadable; evidence will not be published"); }
  let report: GuestReport | undefined, temp: string | undefined, signInTokens: string[] | undefined;
  try {
    temp = required("RUNNER_TEMP");
    ({ report, signInTokens } = await exportTeardownEvidence(config, id, temp, secrets, destroyAt, missing, failures).catch(error => { temp = undefined; throw error; }));
    if (report && process.env.CAIRN_MEMBER_JOIN_UPLOAD_OUTCOME !== "success") await recordMacHostPairOutcome(report, false);
  } catch (error) { failures.push(`Export interrupted: ${error instanceof Error ? error.message : "unknown error"}`); }
  finally {
    const receiptStarted = Date.now();
    try {
      completed = await macReceiptProducerCompleted(config, id).catch(() => { console.log("Mac install receipt completion unavailable"); return false; });
      await flush();
    } finally {
      const receiptElapsed = Date.now() - receiptStarted;
      await teardownHostGuest(config, folder, failures, started + receiptElapsed);
    }
  }
  const sidecar = secrets.get("sidecar token"), values = [secrets.get("cloudflare") ?? "", secrets.get("access") ?? "", ...takenDayKeys(), ...(sidecar === "absent" ? [] : [sidecar ?? ""])];
  await publishEvidence(temp, id, report, values, missing, failures, deployedSignInEnabled() ? () => Promise.resolve(signInTokens ?? []) : undefined);
  if (completed) await appendFile(required("GITHUB_OUTPUT"), `receipt_completed=${id.run}-${id.attempt}\n`);
  if (missing.length > 0) failures.push(`Evidence missing: ${missing.join(", ")}`);
  for (const item of failures) console.log(`::error::${item}`);
  if (failures.length > 0) process.exitCode = 1;
}

async function exportTeardownEvidence(config: GuestConfig, id: Identity, temp: string, secrets: Map<string, string>, destroyAt: number, missing: string[], failures: string[]) {
  const { guest } = names(config);
  const staging = guestEvidenceDirectory(temp, "cairn-guest-staging", id);
  await mkdir(staging, { recursive: true, mode: 0o700 });
  const row = (await tartList(config).catch(() => { failures.push("Guest inventory unavailable"); return []; })).find(entry => entry.Name === guest);
  const ours = await lstat(join(jobFolder(config, id), "carried")).then(() => true, () => false);
  if (row && ours && !row.Running) failures.push("The guest stopped before teardown; its evidence is unavailable");
  const exported = row?.Running && ours ? await exportQuiet(config, id, staging, secrets, destroyAt, missing, failures) : { report: undefined, signInTokens: undefined };
  const dayFailed = exported.report?.stages["one-computer"] !== undefined && exported.report.stages["one-computer"] !== 0;
  const browserFailed = browserStageFailed(exported.report);
  const runDirectory = dayFailed || browserFailed ? (await import("./install-macos.mts")).replicaRunDirectory(config.home, `${id.run}-${id.attempt}`) : undefined;
  const browserBase = browserFailed && runDirectory ? join(runDirectory, "panes-browser.log") : undefined;
  const dayCandidate = dayFailed && runDirectory ? join(runDirectory, "panes-one-computer.log") : undefined;
  const chosen = (await readFile(join(jobFolder(config, id), RUN_ACCOUNT), "utf8").catch((error: unknown) => { if (errorCode(error) === "ENOENT") return oneComputerAccount(); throw error; })) || undefined;
  const problem = otherAccount(chosen as Account | undefined, "Mac teardown");
  if (problem !== undefined) failures.push(problem);
  const budget = () => Math.max(1, Math.min(120_000, destroyAt - Date.now()));
  const day = dayFailed ? parseParts(parseReceiptJson((await readGuest(config, work(config, dayFile), budget()))?.toString() ?? "")) : undefined;
  const started = day?.some(part => part.part === "agent started on the page" && part.outcome === "passed") === true;
  const agentFailed = started && day?.some(part => ["file changed and committed", "pull request opened"].includes(part.part) && part.outcome === "failed") === true;
  const dayBase = dayCandidate && (agentFailed || await readGuest(config, panePath(dayCandidate, "claude"), budget()) !== undefined) ? dayCandidate : undefined;
  const problems = await publishMacScreens(guestEvidenceDirectory(temp, "cairn-guest-evidence", id), browserBase, dayBase, chosen === "claude" ? ["claude"] : browserAgents,
    path => Date.now() < destroyAt ? readGuest(config, path, budget()) : Promise.resolve(undefined),
    path => inGuest(config, '/bin/rm -f "$1"', [path], budget()));
  if (problems.length) await writeFile(join(staging, "bundle-status.txt"), bundleStatus(problems), { mode: 0o600 });
  return exported;
}

async function publishEvidence(temp: string | undefined, id: Identity, report: GuestReport | undefined, values: string[], missing: string[], failures: string[], history?: () => Promise<readonly string[]>): Promise<void> {
  if (temp === undefined) return;
  const staging = guestEvidenceDirectory(temp, "cairn-guest-staging", id), upload = guestEvidenceDirectory(temp, "cairn-guest-evidence", id);
  const withheld = await publish(staging, upload, values, { history });
  if (withheld === undefined) failures.push("Evidence not published: a required secret value was unavailable or the check could not run");
  else {
    if ((await readdir(upload).catch(() => [])).length > 0) await appendFile(required("GITHUB_OUTPUT"), "upload_ready=true\n");
    for (const name of withheld) console.log(`::warning::Withheld ${name}: it contains a secret value`);
    missing.push(...requiredEvidence(report).filter(name => withheld.includes(name)));
  }
}

async function exportQuiet(config: GuestConfig, id: Identity, staging: string, secrets: Map<string, string>, destroyAt: number, missing: string[], failures: string[]) {
  const stopped = await stopGuestTask(config).catch(() => false);
  if (!stopped) failures.push("The guest task could not be confirmed stopped; evidence is incomplete");
  const remaining = Math.min(120_000, destroyAt - Date.now());
  const signInTokens = stopped && deployedSignInEnabled() && remaining > 0
    ? await guestSignInHistory(config, id, remaining).catch(() => undefined) : undefined;
  try {
    const harness = await import("./install-macos.mts");
    const report = await exportEvidence(config, id, harness.replicaRunDirectory(config.home, `${id.run}-${id.attempt}`), staging, secrets, destroyAt, missing, failures, harness.EVIDENCE);
    return { report, signInTokens };
  } catch { missing.push("guest evidence"); return { report: undefined, signInTokens }; }
}

const DESTROY_WITHIN_MS = 13 * 60_000;
class DeadlinePassed extends Error {}

/** The guest Terminal's login PATH omits the folder provisioning installs the agents into, so the configured path goes first. */
export function guestPath(config: Pick<GuestConfig, "path">, current: string | undefined): string {
  return current ? `${config.path}:${current}` : config.path;
}

/** Install prints the sidecar token, so an unread one refuses publication unless the guest task never started, never reached install, or recorded that no config existed. */
export function sidecarSecret(token: string | undefined, started: boolean, noConfig: boolean, report: GuestReport | undefined): string {
  return token ?? (!started || noConfig || (report !== undefined && report.stages.install === undefined) ? "absent" : "");
}

/** Clones release the M1's scarce slots before run files are removed. */
export async function destroy(config: GuestConfig, folder: string, failures: string[], deadline: number, retry = false): Promise<void> {
  const within = (ceiling: number) => { const left = deadline - Date.now(); if (left <= 0) throw new DeadlinePassed(); return Math.min(ceiling, left); };
  const attempt = async <Value,>(action: () => Promise<Value>, failure: string): Promise<Value | undefined> => {
    try { return await action(); } catch (error) { if (error instanceof DeadlinePassed) throw error; failures.push(failure); return undefined; }
  };
  const pending = [names(config).guest, names(config).base, basename(folder)];
  try {
    for (const name of [names(config).guest, names(config).base]) {
      const current = (await attempt(() => tartList(config, within(60_000)), `Guest ${name} was not deleted`))?.find(entry => entry.Name === name);
      if (current?.Running) await attempt(() => tart(config, ["stop", "--timeout", "120", name], within(180_000)), `Guest ${name} did not stop`);
      if (current) await attempt(() => tart(config, ["delete", name], within(120_000)), `Guest ${name} was not deleted`);
      pending.shift();
    }
    if ((!retry || failures.length === 0) && await lstat(folder).then(() => true, () => false)) {
      try { within(60_000); await removeRunFolder(folder, config.namePrefix); }
      catch (error) {
        if (error instanceof DeadlinePassed) throw error;
        failures.push(error instanceof Error ? error.message : "Run folder cleanup failed");
      }
    }
  } catch (error) {
    if (!(error instanceof DeadlinePassed)) throw error;
    failures.push(`Teardown deadline passed; the next sweep removes: ${pending.join(", ")}`);
  }
}

/** Publishes the bytes checked in memory, including the copy sent to the job summary. */
export async function publish(staging: string, upload: string, legacy: string[], options: { requireReadableStaging?: boolean; history?: (() => Promise<readonly string[]>) | undefined } = {}): Promise<string[] | undefined> {
  const secrets = await signInPublicationSecrets(legacy, options.history).catch(() => undefined);
  if (!secrets?.length || secrets.some(secret => !secret.trim())) return undefined;
  const entries = await readdir(staging, { withFileTypes: true }).catch((error: unknown) => {
    if (options.requireReadableStaging) throw error;
    return [];
  });
  if (entries.length === 0) return [];
  const withheld: string[] = [];
  await mkdir(upload, { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    const { name } = entry;
    let bytes: Buffer;
    try {
      if (isStagedPane(name) || !entry.isFile() || !/^(?:(?:[a-z\d_.-]+\.(?:log|txt|md|json|jsonl|diff)|zprofile-(?:before|after|after-install))(?:\.absent)?|sidecar-token\.absent)$/iu.test(name)) throw new Error("Unsupported evidence");
      inspectJourneyOutput([Buffer.from(name)], secrets);
      bytes = await readFile(join(staging, name));
      if (name.endsWith(".absent") && bytes.length !== 0) throw new Error("Invalid absence marker");
      inspectJourneyOutput([bytes], secrets);
    } catch {
      try { inspectJourneyOutput([Buffer.from(name)], secrets); withheld.push(/^[a-z\d_.-]+$/iu.test(name) ? name : "[filename withheld]"); }
      catch { withheld.push("[filename withheld]"); }
      continue;
    }
    const checked = join(staging, `checked-${randomUUID()}`);
    await writeFile(checked, bytes, { flag: "wx", mode: 0o600 });
    await rename(checked, join(upload, name));
    await rm(join(staging, name));
    if (name === "summary.md") await appendFile(required("GITHUB_STEP_SUMMARY"), bytes);
  }
  return withheld;
}

/** A passing agent stage started each agent, so the stand-in received its requests; a setup stage that ran must have received none. */
async function finishStandIn(standIn: StandIn | undefined, report: GuestReport, folder: string, agents: ("claude" | "codex")[], counts: Map<string, Record<string, number> | undefined>): Promise<void> {
  if (standIn === undefined) return; await standIn.stop();
  const failures = [...AGENT_STAGES, ...SETUP_STAGES].filter(name => report.stages[name] !== undefined).flatMap(name => standInFailures(standIn.healthy, counts.get(`${name} end`),
    AGENT_STAGES.includes(name) && report.stages[name] === 0 ? agents : [], counts.get(`${name} start`), SETUP_STAGES.includes(name) ? agents : []).map(line => `${name} ${line}`));
  if (failures.length === 0) return;
  await appendFile(join(folder, "stages.log"), failures.map(line => `${line}\n`).join(""));
  report.stages["stand-in"] = 1;
  await atomicJson(join(folder, "report.json"), report);
}

async function keepSidecarToken(runDirectory: string, folder: string): Promise<void> {
  try {
    const token = (JSON.parse(await readFile(join(runDirectory, "config/cairn/config.json"), "utf8")) as { sidecar?: { authToken?: string } }).sidecar?.authToken;
    if (token) await writeFile(join(folder, "sidecar-token"), token, { mode: 0o600 });
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") await writeFile(join(folder, "sidecar-token.absent"), "", { mode: 0o600 }); }
}

async function keepGuestCommandLogs(task: Task, folder: string, report: GuestReport, phase: "setup" | "uninstall"): Promise<void> {
  try {
    if (phase === "setup") {
      if (previousReleaseMode()) return;
      const receipts = ["install", ...(report.stages.reinstall === undefined ? [] : ["reinstall"])].map(stage => join(folder, `${stage}-receipt.jsonl`));
      await keepSetupCommandLogs(receipts, join(folder, "evidence", "setup-commands.jsonl"));
    } else {
      const output = join(task.config.home, ".local/state/cairn-nightly-macos", `uninstall-${task.run}-${task.attempt}.log`);
      await keepUninstallCommandLog(await readFile(output, "utf8"), join(folder, "evidence", "uninstall-commands.jsonl"));
    }
  } catch (error) {
    await appendFile(join(folder, "stages.log"), `${phase === "setup" ? "setup" : "uninstall"}-commands.jsonl: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

async function captureFailedGuestStage(task: Task, name: string): Promise<void> {
  const { replicaRunDirectory } = await import("./install-macos.mts");
  const runDirectory = replicaRunDirectory(task.config.home, `${task.run}-${task.attempt}`);
  const lanes = guestAgents(task.config).includes("claude") ? [work(task.config, join("spawn", `nightly-${task.run}-claude`))] : [];
  await saveCapture(work(task.config, "failure-captures"), name, captureTargets(lanes, join(runDirectory, "config"), join(task.config.home, ".local/share/cairn/tools"), join(runDirectory, "state")).failure);
}

async function memberStage(folder: string, report: GuestReport, name: string, action: () => Promise<void>): Promise<void> {
  try { await action(); report.stages[name] = 0; }
  catch (error) {
    const message = error instanceof Error ? error.message : "failed";
    if (error instanceof MemberNotTested) {
      if (name === "member-approval") await appendFile(required("GITHUB_STEP_SUMMARY"), `${machineNotTested("Mac host member approval", message)}\n`);
    } else {
      recordMacHostMemberError(report, name, message);
      await appendFile(join(folder, "stages.log"), `${name}: ${message}\n`);
    }
  }
  await atomicJson(join(folder, "report.json"), report);
}
async function publishJoin(task: Task, folder: string, report: GuestReport): Promise<void> {
  if (previousReleaseMode() || !task.memberMachine) return;
  await memberStage(folder, report, "member-join", async () => {
    const result = await execute(process.execPath, [guestDriver(task, "install-macos"), "member-join"], {
      env: { ...process.env, CAIRN_MEMBER_JOIN_FILE: join(folder, "join-address.txt") }, timeoutMs: 300_000,
    });
    if (result.code !== 0) throw new Error("The installed Mac host did not export its join address");
  });
}

async function memberFinished(folder: string, signal?: AbortSignal): Promise<{ conclusion: string }> {
  while (true) {
    signal?.throwIfAborted();
    const contents = await readFile(join(folder, "member-finished.json"), "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
    if (contents !== undefined) {
      const finished = JSON.parse(contents) as { conclusion?: unknown };
      if (typeof finished?.conclusion !== "string" || !finished.conclusion) throw new Error("The Windows member result is unreadable");
      return { conclusion: finished.conclusion };
    }
    await wait(5000, undefined, { signal });
  }
}

class MemberNotTested extends Error {}

export async function approveWhileMemberRuns(approve: (signal: AbortSignal) => Promise<void>, finished: (signal: AbortSignal) => Promise<{ conclusion: string }>): Promise<void> {
  const controller = new AbortController();
  const approval = approve(controller.signal), completion = finished(controller.signal);
  try {
    await Promise.race([approval, completion.then(result => {
      if (result.conclusion === "not-tested") throw new MemberNotTested("Windows member was not tested");
      throw new Error(`Windows member finished before approval: ${result.conclusion}`);
    })]);
  } finally { controller.abort(); await Promise.allSettled([approval, completion]); }
}

export async function recordHostStage(stages: Record<string, number>, name: string, run: () => Promise<number>, persist: () => Promise<void>): Promise<void> {
  stages[name] = 1;
  await persist();
  stages[name] = await run();
  await persist();
}

const hostStagePrerequisites = new Map<string, readonly string[]>([
  ["inventory", []], ["save", []], ["install", []],
  ["signins", ["install"]], ["access", ["install"]], ["health", ["install"]],
  ["machine-check", ["signins"]], ["journey", ["signins"]], ["reinstall", ["signins"]],
  ["browser", ["signins", "access"]], ["machine-check-reinstall", ["reinstall"]],
  ["one-computer", ["signins", "access"]], ["member-approval", ["member-join"]],
]);

export function hostPhaseAllowed(stages: Record<string, number>, phase: string): boolean {
  return hostStagePrerequisites.get(phase)?.every(prerequisite => stages[prerequisite] === 0) ?? false;
}

async function hostMemberStages(task: Task, folder: string, report: GuestReport): Promise<void> {
  await memberStage(folder, report, "member-approval", () => approveWhileMemberRuns(async signal => {
    if (!task.memberMachine) throw new Error("The Windows member machine is missing");
    const handoff = join(folder, MEMBER_HANDOFF);
    const started = Date.now();
    let nextProgress = started;
    // The controller watches the member job, including time spent queued before Windows starts.
    while (!await lstat(handoff).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return false; throw error; })) {
      const now = Date.now();
      if (now >= nextProgress) {
        console.log(`Guest waiting for the sealed Windows member admit line (${Math.floor((now - started) / 1000)}s)`);
        nextProgress = now + 15_000;
      }
      await wait(GUEST_POLL_MS, undefined, { signal });
    }
    signal.throwIfAborted();
    await checked(process.execPath, [guestDriver(task, "install-macos"), "member-approve"], {
      env: { ...process.env, CAIRN_MEMBER_MACHINE: task.memberMachine, CAIRN_MEMBER_HANDOFF_FILE: handoff,
        CAIRN_MEMBER_HANDOFF_KEY_FILE: join(folder, MEMBER_HANDOFF_KEY), CAIRN_MEMBER_APPROVAL_LOG: join(folder, MEMBER_APPROVAL_LOG) },
      timeoutMs: 360_000, signal,
    });
  }, signal => memberFinished(folder, signal)));
}

/** Publishes the join once, after every install stage (reinstall restarts the sidecar), even when a later stage throws. */
export async function installStagesThenJoin(stages: Record<string, number>, names: readonly string[], runStage: (name: string) => Promise<"stop" | undefined>, publish: () => Promise<void>): Promise<void> {
  try { for (const name of names) if (await runStage(name) === "stop") break; }
  finally { if (stages.install === 0) await publish(); }
}

export async function hostStagesWithMemberCleanup(stages: Record<string, number>, install: () => Promise<void>, approve: () => Promise<void>, cleanup: () => Promise<void>): Promise<void> {
  const { collectFailures } = await import("./install-inventory.mts");
  const failures = await collectFailures([install, async () => {
    if (hostPhaseAllowed(stages, "member-approval")) await approve();
  }, cleanup]);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 0) throw new AggregateError(failures, "Host stages failed", { cause: failures[0] });
}

async function finishInstallStage(task: Task, folder: string, report: GuestReport, name: string, keep: (source: string, name: string) => Promise<void>): Promise<void> {
  const config = task.config;
  if (name === "install") {
    await keep(join(config.home, ".zprofile"), "zprofile-after-install");
    const hooks = await lstat(join(config.home, ".codex/hooks.json")).then(() => "yes", () => "no");
    await appendFile(join(folder, "stages.log"), `Codex hooks.json: ${hooks}\n`);
  }
  if (name === "install" || name === "reinstall") await keep(receiptFile(config), `${name}-receipt.jsonl`);
}

async function recordMemberCompletion(task: Task, folder: string, report: GuestReport): Promise<void> {
  if (previousReleaseMode() || !task.memberMachine || report.stages["member-join"] !== 0) return;
  await memberStage(folder, report, "member-finished", async () => {
    const { conclusion } = await memberFinished(folder);
    if (conclusion === "not-tested") throw new MemberNotTested("Windows member was not tested");
    if (conclusion !== "success") throw new Error(`Windows member finished with ${conclusion}`);
    if (task.environment.CAIRN_PRODUCT_BROWSER_FAILURE) await (await import("./install-macos.mts")).requireMacPairRevoke(`${task.run}-${task.attempt}`, task.memberMachine);
  });
}

async function cleanupHostStages(task: Task, folder: string, report: GuestReport, log: number, stage: (name: string) => Promise<void>, keep: (source: string, name: string) => Promise<void>): Promise<void> {
  if (report.stages.inventory === undefined) {
    await recordMemberCompletion(task, folder, report);
    report.stages["cleanup-complete"] = 0; await atomicJson(join(folder, "report.json"), report); return;
  }
  const { macInstallStarted, replicaRunDirectory, runMacCleanupStages } = await import("./install-macos.mts");
  const { collectFailures } = await import("./install-inventory.mts");
  const failures = await collectFailures([() => recordMemberCompletion(task, folder, report), async () => {
    await execute(process.execPath, [guestDriver(task, "install-macos"), "evidence", join(folder, "evidence")], { output: log, timeoutMs: 300_000 }).catch(async () => appendFile(join(folder, "stages.log"), "Evidence collection did not finish\n"));
    await keep(receiptFile(task.config), "before-uninstall-receipt.jsonl");
    await keepGuestCommandLogs(task, folder, report, "setup");
    const kept = await keepServiceLogs(join(replicaRunDirectory(task.config.home, `${task.run}-${task.attempt}`), "state/cairn/logs"), name => join(task.config.workDirectory, "spawn", serviceLogName(task.run, task.attempt, name)));
    await appendFile(join(folder, "stages.log"), kept.map(line => `${line}\n`).join(""));
    await keepSidecarToken(replicaRunDirectory(task.config.home, `${task.run}-${task.attempt}`), folder);
  }]);
  failures.push(...await runMacCleanupStages(macInstallStarted, async name => {
    await stage(name);
    if (name === "uninstall") await keepGuestCommandLogs(task, folder, report, "uninstall");
    if (name === "verify" && previousReleaseMode()) await keep(join(task.config.home, ".local/state/cairn-nightly-macos", previousReceipt), previousReceipt);
  }));
  report.stages["cleanup-complete"] = 0;
  await atomicJson(join(folder, "report.json"), report);
  if (failures.length > 0) throw new AggregateError(failures, "Host cleanup stages failed");
}

export async function recordGuestStage(stages: Record<string, number>, name: string, work: () => Promise<number>,
  capture: () => Promise<void>, persist: () => Promise<void>): Promise<void> {
  try { await recordHostStage(stages, name, work, persist); }
  finally { if (stages[name] !== 0) await keepFailureCapture(name, capture); }
}

async function runStages(task: Task, folder: string, report: GuestReport, log: number): Promise<void> {
  const config = task.config, harness = guestDriver(task, "install-macos");
  const keep = async (source: string, name: string) => { try { await writeFile(join(folder, name), await readFile(source), { mode: 0o600 }); } catch { /* absence is recorded at export */ } };
  const stage = (name: string, refused = false) => recordGuestStage(report.stages, name,
    async () => refused ? 1 : (await execute(process.execPath, [harness, name], {
      output: log,
      // A hung browser can leave children running while the guest stays up for approval.
      ...(name === "browser" ? { signal: AbortSignal.timeout(HOST_BROWSER_CEILING_MS) } : {}),
    }).catch(async (error: unknown) => {
      if (name !== "browser" || !(error instanceof Error) || error.name !== "TimeoutError") throw error;
      await appendFile(join(folder, "stages.log"), "Browser start timed out\n");
      return { code: 1 };
    })).code,
    () => captureFailedGuestStage(task, name), () => atomicJson(join(folder, "report.json"), report));
  const profile = join(config.home, ".zprofile"), stageCounts = new Map<string, Record<string, number> | undefined>();
  let standIn: StandIn | undefined;
  const { CAIRN_MAC_CAPTURE_ID: capture, CAIRN_INSTALL_RECEIPT_DIR: receiptDirectory, CAIRN_PRODUCT_BROWSER_FAILURE: product, CAIRN_INSTALL_REINSTALL: reinstall } = task.environment;
  const install = async () => { try { await installStagesThenJoin(report.stages,
    (await import("./install-macos.mts")).macHostInstallStages({ capture: Boolean(capture), previousRelease: !capture && previousReleaseMode(), recorded: Boolean(receiptDirectory), product: Boolean(product), pair: Boolean(product && task.memberMachine), oneComputer: Boolean(oneComputerAccount()), reinstall: reinstall === "true" }), async name => {
    if (!hostPhaseAllowed(report.stages, name)) return undefined;
    if (name === "inventory") await keep(profile, "zprofile-before");
    if (name === "install") standIn = await startStandIn(process.execPath, join(folder, "stand-in.log"), join(folder, "stand-in-counts.json"));
    stageCounts.set(`${name} start`, await standIn?.counts());
    await stage(name, standIn?.healthy === false && name !== "health" && !(receiptDirectory && name === "access"));
    stageCounts.set(`${name} end`, await standIn?.counts());
    await finishInstallStage(task, folder, report, name, keep);
    return ["inventory", "save", "install", "health"].includes(name) && report.stages[name] !== 0 ? "stop" : undefined;
  }, () => capture ? Promise.resolve() : publishJoin(task, folder, report)); } finally { await finishStandIn(standIn, report, folder, guestAgents(config), stageCounts); } };
  if (capture) {
    await install();
    if (Object.keys(report.stages).length !== CAPTURE_STAGES.length || !CAPTURE_STAGES.every(name => report.stages[name] === 0)) throw new Error("Mac capture stages failed");
    await captureResults(folder);
    await checked(process.execPath, [harness, "evidence", join(folder, "evidence")], { output: log, timeoutMs: 300_000 });
    await keepSetupCommandLogs([join(folder, "install-receipt.jsonl")], join(folder, "evidence", "setup-commands.jsonl"));
    const expected = { run: task.run, attempt: task.attempt, sha: task.sha, build: publishedBuild().build, capture };
    const { replicaRunDirectory } = await import("./install-macos.mts");
    await finishCapture(config.home, folder, replicaRunDirectory(config.home, task.run + "-" + task.attempt), expected, execute);
    await atomicJson(join(folder, "capture-complete.json"), expected);
  } else {
    await hostStagesWithMemberCleanup(report.stages, install, () => hostMemberStages(task, folder, report), () => cleanupHostStages(task, folder, report, log, stage, keep));
  }
}

async function guestTask(taskPath: string): Promise<void> {
  const task = JSON.parse(await readFile(taskPath, "utf8")) as Task;
  const config = task.config, folder = dirname(resolve(taskPath));
  await atomicJson(join(folder, "started.json"), { pid: process.pid });
  const report: GuestReport = { run: task.run, attempt: task.attempt, sha: task.sha, image: config.image, desktop: false, stages: {}, finished: false, previousRelease: task.environment.CAIRN_INSTALL_MODE === "previous-release" };
  const log = await open(join(folder, "stages.log"), "a", 0o600);
  try {
    Object.assign(process.env, task.environment, { PATH: guestPath(config, process.env.PATH),
      CAIRN_FAILURE_CAPTURE_DIRECTORY: work(config, "failure-captures") });
    delete process.env.CAIRN_MEMBER_MACHINE;
    if (!task.environment.CAIRN_INSTALL_RECEIPT_DIR) delete process.env.CAIRN_INSTALL_RECEIPT_DIR;
    await writeFile(task.environment.GITHUB_STEP_SUMMARY!, "", { mode: 0o600 });
    let check: "desktop-session" | "guest-preparation" = "desktop-session";
    const ready = await macGuestReadiness(config, folder, log.fd, () => {
      check = "guest-preparation";
      return Promise.resolve();
    }, "Mac host guest", () => check);
    if (!ready) {
      if (task.environment.CAIRN_MAC_CAPTURE_ID) throw new Error("Mac capture guest was not ready");
      report.stages["cleanup-complete"] = 0;
      return;
    }
    report.desktop = true;
    const version = (program: string, args: string[]) => execute(program, args, { timeoutMs: 60_000 }).then(result => result.stdout.trim() || `unknown (exit ${result.code})`, () => "unknown (did not run)");
    await log.write(`Codex installed: ${await version(config.codex, ["--version"])}; latest published: ${await version("npm", ["view", "@openai/codex", "version"])}\n`);
    await runStages(task, folder, report, log.fd);
  } catch (error) {
    report.stages.infrastructure = 1;
    if (task.environment.CAIRN_MAC_CAPTURE_ID) {
      process.exitCode = report.stages.install === LEFTOVER_UNRESOLVED_EXIT ? LEFTOVER_UNRESOLVED_EXIT
        : error instanceof Error && error.message === TUNNEL_UNCONFIRMED ? TUNNEL_UNCONFIRMED_EXIT : 1;
    }
    await log.write(`Guest task failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
  }
  finally {
    await log.close();
    report.finished = true;
    await atomicJson(join(folder, "report.json"), report);
  }
}

const loadConfig = async (variable: string, parse = guestConfig, path = required(variable)) => parse(JSON.parse((await privateFile(path)).toString()));

if (isEntry(import.meta.url, "install-macos-host-guest") && process.argv[2] === "publish-receipts") {
  try { await runInstallController(process.argv[3]!, process.argv[4]); }
  catch (error) { console.error(error instanceof Error ? error.message : "Mac Install controller failed"); process.exit(1); }
  process.exit(0);
} else if (isEntry(import.meta.url, "install-macos-host-guest")) {
  takeDayKey();
  const began = process.hrtime.bigint();
  try {
    if (process.argv[2] === "guest") await guestTask(process.argv[3]!);
    else if (process.argv[2] === "capture") await captureHost();
    else if (process.argv[2] === "sweep") await prepareMacRunner("Mac host guest", () => loadConfig("CAIRN_MACOS_GUEST_CONFIG"),
      () => loadConfig("CAIRN_MACOS_OTHER_GUEST_CONFIG", memberConfig, process.argv[3] || undefined), async () => {
        await driverInputChecks("macos")[0]!.run();
        await privateFile(required("CAIRN_REPLICA_ACCESS_FILE"));
        if (!process.env.CAIRN_REPLICA_ACCESS_ID) required("CAIRN_REPLICA_ACCESS_TOKEN_ID");
      });
    else if (process.argv[2] === "pair-decision") await decidePair();
    else if (process.argv[2] === "pair-release") requirePairDeadline(pairReadinessDeadline());
    else {
      if (process.platform !== "darwin") throw new Error("The Mac guest controller requires macOS");
      const config = await loadConfig("CAIRN_MACOS_GUEST_CONFIG");
      if (process.argv[2] === "run") {
        chooseGuestAgent(config);
        const id = identity();
        await runLeg(config, id).catch(async (error: unknown) => { await launchFailed(jobFolder(config, id), error); throw error; });
      }
      else if (process.argv[2] === "export-join" || process.argv[2] === "teardown") {
        const id = identity(), directory = process.env.CAIRN_INSTALL_CONTROLLER_RECEIPTS;
        await withMacReceipts(config, id, directory, flush => process.argv[2] === "teardown"
          ? teardown(config, id, flush)
          : exportJoin(config, id, join(required("RUNNER_TEMP"), "cairn-member-join")));
      }
      else if (process.argv[2] === "capture-cleanup") await cleanupCapture(config, identity());
      else throw new Error("Unknown Mac host guest command");
    }
  } catch (error) {
    const messages = error instanceof AggregateError ? error.errors.map(cause => cause instanceof Error ? cause.message : "Unknown failure") : [error instanceof Error ? error.message : "Mac guest step failed"];
    for (const message of messages) console.error(message);
    process.exitCode = 1;
  }
  if (process.connected) process.disconnect?.();
  const emitter = process.env.CAIRN_TELEMETRY_HELPER;
  if (emitter) {
    try { await execute(process.execPath, [emitter, "component-run", "--component-kind", "helper", "--component-name", basename(script), "--duration-ms", String((process.hrtime.bigint() - began) / 1_000_000n), "--exit-code", String(process.exitCode ?? 0)], { timeoutMs: 2000 }); }
    catch { console.error("Telemetry emission failed"); }
  }
}
