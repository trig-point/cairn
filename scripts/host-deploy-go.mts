#!/usr/bin/env node
/**
 * The M5 side of a Windows host deploy (CAI-5656): gates, records the update in the watchdog's state file, hands the go file to
 * scripts/host-deploy-runner.mts, polls for its receipt and unwinds. Only the runner rolls back; the watchdog only alerts.
 * Usage: host-deploy-go.mts --target <sha> --mode dry|run --node-id <id> --ssh-host <alias> --watchdog <machine file> --track cairn|herdr [--target-stage <name>]
 * Retry release publication: host-deploy-go.mts --publish-only <go-digest> --ssh-host <alias> --watchdog <machine file>
 * Adopt a held release: host-deploy-go.mts --adopt-held <go-digest> --ssh-host <alias> --watchdog <machine file>
 * The machine file is the one deploy-watchdog.mts runs with; it names the state file, and an update needs that watchdog alive.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { decodeUnixSocketPath } from "../packages/herdr-client/src/endpoint.ts";
import { ASCII_EMIT, encodedInvocation, readScriptResult } from "../packages/host-service/src/windows-powershell.ts";
import { BUILDS_TAG, NIGHTLY_TAG_PREFIX, REPOSITORY, archiveName } from "./archive-names.mts";
import { WORKFLOW_AUTHOR } from "./build-release-rules.mts";
import { dispatchReleasePages, publishDeployRelease, releasePagesOutcome, releasePublication } from "./deploy-release.mts";
import { readMachine, record, watchdogProblems } from "./deploy-watchdog-machine.mts";
import { isRunJournal, programRunProgress, type JournalDirection, type JournalEnd, type RunJournal } from "../packages/contract/src/run-journal.ts";
import { agentProblems, CLAIMS_DIR, combineRunnerHashes, FORWARD_JOURNAL_STEPS, JOURNAL_DEAD_AFTER_MS, JOURNAL_FILE, RUNS_DIR, STOPPED_SUFFIX, runnerBundleHash, runnerFiles, RUN_JOURNAL_FILENAME, RUN_JOB_FILENAME, RECOVERY_INTERVAL_MS, UPDATE_RUN_MS, BACKUP_TASK_PREFIX, EXIT_CODES, herdrFromLauncher, isDeployAccessVerification, JUDGE_WAIT_MS, matchesAccessVerification, parseAgents, parseGo, Refused, RESUME_TASK_NAME, RUN_TASK_MINUTES, SIGN_IN_MODE, signInModeProblem, STAGE, TASK_NAME, type Agent, type Go, type JudgeWait, type Track, type UpdateJournalStep } from "./host-deploy-runner.mts";
import { isMainModule as sharedIsMainModule } from "./main-module.mts";
import { KEEP_BUILDS } from "./release-builds.mts";
import { readSpawnEvidence, type SpawnEvidenceReading } from "./spawn-evidence.mts";

const STAGE_ROOT_WIN = (process.env.CAIRN_DEPLOY_STAGING_ROOT || "C:\\work").replace(/[\\/]+$/u, "");
const STAGE_ROOT_POSIX = STAGE_ROOT_WIN.replace(/\\/gu, "/");
const STAGE_ROOT_SFTP = STAGE_ROOT_POSIX.startsWith("/") ? STAGE_ROOT_POSIX : `/${STAGE_ROOT_POSIX}`;
const REQUIRED_CHECK = "ci-result";
const NIGHTLY_ACTIONS = `repos/${REPOSITORY}/actions`;
const WINDOWS_PIPE_PATH = /^[\\/]{2}[.?][\\/]pipe[\\/]/iu;
const CONHOST = "C:\\Windows\\System32\\conhost.exe";
const RUNNER_ACTION = /^--headless "([A-Za-z]:\\[^"]+\\node\.exe)" "[A-Za-z]:\\[^"]+\\\.local\\cairn-deploy-runner\\host-deploy-runner\.mts"$/u;
const MAX_SKEW_MS = 30_000;
const GO_VALID_MS = 10 * 60_000;
const START_WINDOW_MS = 90_000;
/** Without the runner's waits for a review judge; derived from the runner's deadline. */
export const POLL_DEADLINE_MS = UPDATE_RUN_MS + RECOVERY_INTERVAL_MS + START_WINDOW_MS + JOURNAL_DEAD_AFTER_MS;
/** Room for a host with some twenty staging folders; a run cut short is finished by the next update. */
const STAGE_CLEANUP_TIMEOUT_MS = 5 * 60_000;
const COMMAND_TIMEOUT_MS = 2 * 60_000;
/** For the download and the copy to the host: 222 MB at 0.4 MB/s takes over 9 minutes, and the build grows. */
const BUILD_TRANSFER_TIMEOUT_MS = 15 * 60_000;
const PUBLICATION_READ_ATTEMPTS = 3;
const PUBLICATION_READ_TIMEOUT_MS = 8_000;
const PUBLICATION_READ_INTERVAL_MS = 1_000;
const REVIEW_ROUND = /run-and-notify\.mts/u;
/** The facts read recognizes the old launcher so the deploy gate can report its migration. */
export const LAUNCHER_HERDR = ["'--herdr', '((?:[^']|'')*)'", "^\\$program = '((?:[^']|'')*)'\\r?$"];
export const LAUNCHER_SOCKET = ["'--socket-path', '((?:[^']|'')*)'", "^\\$env:HERDR_SOCKET_PATH = '((?:[^']|'')*)'\\r?$"];
const MID_PUSH = /\bgit(?:\s+-C\s+\S+)?\s+push\b|git-remote-https?\b|\bgh\s+pr\s+(?:create|merge)\b/u;

type Asset = { id: number; digest: string; size: number };
type AssetReading = { id?: unknown; name?: unknown; state?: unknown; digest?: unknown; size?: unknown; uploader?: { login?: unknown } };
class UnavailableArchive extends Error {}

function readAsset(asset: AssetReading | undefined, sha: string): Asset {
  if (asset?.state !== "uploaded") throw new UnavailableArchive(`build ${sha} has no uploaded archive`);
  const digest = typeof asset.digest === "string" ? /^sha256:([0-9a-f]{64})$/u.exec(asset.digest)?.[1] : undefined;
  if (digest === undefined || typeof asset.id !== "number" || typeof asset.size !== "number") {
    throw new Error(`build ${sha} has invalid archive metadata`);
  }
  return { id: asset.id, digest, size: asset.size };
}

type WatchdogDeploy = { release: string; previous: string; stage: string; previousStage: string; mode: string; startedAt?: string; goDigest?: string; senderFolder?: string; accessVerification?: Go["accessVerification"] };
export type WatchdogState = { expected: string; deploy: WatchdogDeploy | null };

export type GateFacts = {
  target: string; track: Track; checkConclusions: string[]; compareStatus: string; processes: string[]; agents: Agent[];
  skewMs: number; runnerSha256: string | null; repoRunnerSha256: string; runnerAction: { execute: string; arguments: string };
  runnerState: string; runnerLimit: string; resumeState: string; served: string | undefined; watchdog: WatchdogState; launcher: string;
  windows: WindowsReading; spawnEvidence: SpawnEvidenceReading; archiveSha256: string; accessVerification: unknown;
  recoveryRegistered?: boolean;
};

/** A workflow run needs a tag or a branch, so this puts a tag on the commit first. The tag also keeps the build from the clean-up. */
function nightlyCommand(target: string): string {
  const tag = `${NIGHTLY_TAG_PREFIX}${target}`;
  return `gh api --silent repos/${REPOSITORY}/git/ref/tags/${tag} || gh api --silent repos/${REPOSITORY}/git/refs -f ref=refs/tags/${tag} -f sha=${target}; ` +
    `gh workflow run nightly.yml --repo ${REPOSITORY} --ref ${tag} -f windows-only=true`;
}

type GitHubCommand = (args: string[]) => string;
type TagRef = { ref: string; object: { type: string; sha: string } };
const nightlyTags = (command: GitHubCommand): TagRef[] =>
  (JSON.parse(command(["api", "--paginate", "--slurp", `repos/${REPOSITORY}/git/matching-refs/tags/${NIGHTLY_TAG_PREFIX}`])) as TagRef[][]).flat();

/** Tags the target so the clean-up keeps its build during the update. Refuses a tag that names another commit. */
export function holdBuild(target: string, command: GitHubCommand): void {
  const ref = `refs/tags/${NIGHTLY_TAG_PREFIX}${target}`;
  const held = nightlyTags(command).find((tag) => tag.ref === ref);
  if (held === undefined) command(["api", "--silent", "--method", "POST", "-f", `ref=${ref}`, "-f", `sha=${target}`, `repos/${REPOSITORY}/git/refs`]);
  else if (held.object.type !== "commit" || held.object.sha !== target) throw new Error(`tag ${NIGHTLY_TAG_PREFIX}${target} names another commit. Delete the tag, then try again.`);
}

/**
 * Removes the nightly tags a finished deploy no longer needs; the target's build is now kept by its release tag. The tags on the
 * rollback commit and on commits newer than the target stay. A failure is printed: that tag stays, and the release is out already.
 */
export function releaseHeldBuilds(target: string, rollback: string, command: GitHubCommand): void {
  const attempt = (action: () => void): void => { try { action(); } catch (error) { console.error(`Nightly tag clean-up: ${errorMessage(error)}`); } };
  attempt(() => {
    for (const { ref, object } of nightlyTags(command)) attempt(() => {
      if (object.sha === rollback) return;
      const status = command(["api", "--jq", ".status", `repos/${REPOSITORY}/compare/${target}...${object.sha}`]).trim();
      if (status === "ahead") return;
      if (!["behind", "identical", "diverged"].includes(status)) throw new Error(`${ref} stays: GitHub gave no comparison with ${target}`);
      command(["api", "--silent", "--method", "DELETE", `repos/${REPOSITORY}/git/${ref}`]);
    });
  });
}

function windowsProblem(target: string, windows: WindowsReading): string | undefined {
  if (windows.kind === "job" && windows.status === "completed" && windows.conclusion === "success") return undefined;
  const defect = windows.kind === "missing" ? windows.error : windows.status === "completed"
    ? windows.conclusion ?? "windows job has no conclusion" : `windows job is ${windows.status}`;
  const status = windows.kind === "job" ? windows.status : windows.runStatus;
  const next = status === "queued" || status === "pending" || status === "in_progress"
    ? `Wait for ${windows.runUrl}`
    : nightlyCommand(target);
  return `windows is not green on ${target}: ${defect}. ${next}`;
}

function spawnEvidenceProblem({ spawnEvidence, target, archiveSha256 }: Pick<GateFacts, "spawnEvidence" | "target" | "archiveSha256">): string | undefined {
  if (spawnEvidence.kind !== "receipt") return spawnEvidence.error;
  const { receipt } = spawnEvidence;
  if (receipt.sha !== target) return "target SHA differs";
  if (receipt.installedBuildSha !== target) return "installed build SHA differs";
  if (receipt.archiveSha256 !== archiveSha256) return "archive digest differs";
  if (receipt.platform !== "win32") return "platform is not win32";
  try {
    if (!WINDOWS_PIPE_PATH.test(decodeUnixSocketPath(receipt.herdrEndpoint))) return "Herdr endpoint is not a Windows named pipe";
  } catch {
    return "Herdr endpoint is invalid";
  }
  if (receipt.outcome !== "passed") return "spawn smoke did not pass";
  if (receipt.startedAgentId === null) return "agent.start did not succeed";
  if (receipt.stoppedAgentId !== receipt.startedAgentId) return "agent stop was not confirmed";
  return undefined;
}

/** Review rounds and pushes on the M5; read again after staging, which can take minutes. */
function processProblems(processes: string[]): string[] {
  const problems: string[] = [];
  const rounds = processes.filter((command) => REVIEW_ROUND.test(command)).length;
  if (rounds > 0) problems.push(`${String(rounds)} review rounds are running`);
  const pushes = processes.filter((command) => MID_PUSH.test(command)).length;
  if (pushes > 0) problems.push(`${String(pushes)} pushes are running`);
  return problems;
}

/** The minutes of a task limit as Task Scheduler writes it, such as PT1H20M. No limit and an unreadable one are 0. */
function limitMinutes(limit: string): number {
  const [, days = "0", hours = "0", minutes = "0"] = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:\d+S)?)?$/u.exec(limit) ?? [];
  return (Number(days) * 24 + Number(hours)) * 60 + Number(minutes);
}

/** Every reason not to go. An empty list replaces the operator's agent question and "start the cutover now?". */
export function gateProblems(facts: GateFacts): string[] {
  const problems: string[] = [];
  const deploy = facts.watchdog.deploy;
  if (facts.checkConclusions.length === 0 || facts.checkConclusions.some((conclusion) => conclusion !== "success")) problems.push(`${REQUIRED_CHECK} is not green on ${facts.target}`);
  const windows = windowsProblem(facts.target, facts.windows);
  if (windows !== undefined) problems.push(windows);
  const evidence = spawnEvidenceProblem(facts);
  if (evidence !== undefined) problems.push(`no Windows spawn evidence on ${facts.target}: ${evidence}`);
  if (facts.compareStatus !== "ahead" && facts.compareStatus !== "identical") problems.push(`${facts.target} is not on main (${facts.compareStatus})`);
  problems.push(...processProblems(facts.processes));
  if (facts.track === "herdr") problems.push(...agentProblems(allowFrom(facts.agents), facts.agents));
  if (!(Math.abs(facts.skewMs) <= MAX_SKEW_MS)) problems.push(`host clock is ${String(Math.round(facts.skewMs / 1000))} s off`);
  if (facts.runnerSha256 !== facts.repoRunnerSha256) problems.push(`installed runner differs: check host-deploy-runner.mts and ${RUN_JOURNAL_FILENAME}. Run this checkout's file on the host: node scripts/host-deploy-runner.mts register`);
  if (facts.runnerAction.execute !== CONHOST || !RUNNER_ACTION.test(facts.runnerAction.arguments)) problems.push("runner task action is not the registered one");
  if (facts.runnerState !== "Ready") problems.push(`runner task is ${facts.runnerState}`);
  if (limitMinutes(facts.runnerLimit) < RUN_TASK_MINUTES) {
    problems.push(`runner task limit is ${facts.runnerLimit || "missing"}, less than ${String(RUN_TASK_MINUTES)} min; run this checkout's file on the host: node scripts/host-deploy-runner.mts register`);
  }
  // A runner file copied by hand has the right hash, but only `register` makes the task that ends a cut-off restore.
  problems.push(...recoveryRegistrationProblems(facts));
  if (deploy?.mode !== "live" || facts.watchdog.expected !== deploy.release) problems.push("watchdog record is not a live deploy");
  else if (facts.served !== deploy.release) problems.push(`served build is ${facts.served ?? "unreadable"}, not the watchdog's live release`);
  const signInProblem = signInModeProblem(deploy?.accessVerification, facts.accessVerification);
  if (signInProblem) problems.push(signInProblem);
  if (deploy?.release === facts.target) problems.push("target is already the live release");
  try { herdrFromLauncher(facts.launcher); } catch (error) { if (error instanceof Refused) problems.push(error.message); else throw error; }
  return problems;
}

function recoveryRegistrationProblems({ recoveryRegistered, resumeState }: GateFacts): string[] {
  if (recoveryRegistered === false) return ["Register the update runner to install its sign-in and minute triggers"];
  if (resumeState === "Running") return [`${RESUME_TASK_NAME} is Running`];
  const expected = recoveryRegistered ? "Disabled" : "Ready";
  return resumeState === expected ? [] : [`${RESUME_TASK_NAME} is ${resumeState || "missing"}; run the runner's register on the host`];
}

/** Only agents the host can resume (a session id) are named; the runner refuses any agent left out. */
function allowFrom(agents: Agent[]): Go["allow"] {
  return agents.flatMap((agent) => (agent.sessionId === undefined ? [] : [{ name: agent.name, pane: agent.pane, session_id: agent.sessionId }]));
}

type GoInput = {
  mode: Go["mode"]; track: Track; nodeId: string; now: number; target: string; targetStage: string; digest: string; watchdog: WatchdogState;
  rollbackArchiveSha256: string; agents: Agent[]; tasks: Record<string, string>; runnerSha256: string; accessVerification?: Go["accessVerification"];
};

/** The runner gates agents only on the herdr track, so the cairn track allows none. */
export function buildGo(input: GoInput): Go {
  const live = input.watchdog.deploy;
  if (live === null) throw new Error("watchdog has no live deploy to roll back to");
  return {
    mode: input.mode, nodeId: input.nodeId, issuedAt: new Date(input.now).toISOString(), notAfter: new Date(input.now + GO_VALID_MS).toISOString(),
    target: { sha: input.target, stage: input.targetStage, archiveSha256: input.digest },
    rollback: { sha: live.release, stage: basename(live.stage), archiveSha256: input.rollbackArchiveSha256 },
    allow: input.track === "herdr" ? allowFrom(input.agents) : [], expectedTasks: Object.keys(input.tasks).filter((name) => input.tasks[name] === "Running" && !name.startsWith(BACKUP_TASK_PREFIX)).sort(), runnerSha256: input.runnerSha256, track: input.track,
    ...(input.accessVerification === undefined ? {} : { accessVerification: input.accessVerification }),
  };
}

export type JournalReadingInput = {
  journal?: RunJournal | { unreadable: true; cause?: string } | null;
  journalMtime?: string | null;
  hostNow?: string | null;
  stoppedList?: boolean;
  resumeTaskState?: unknown;
  recoveryScheduled?: unknown;
};

export type JournalStatus =
  | { kind: "none" }
  | { kind: "unreadable"; cause: string }
  | { kind: "ended"; end: JournalEnd; reason: string | null }
  | { kind: "running"; direction: JournalDirection; step: string | null; reason: string | null }
  | { kind: "interrupted"; direction: JournalDirection; step: string | null; beforeStop: boolean; recoveryScheduled?: true }
  | { kind: "dead"; direction: JournalDirection; step: string | null; beforeStop: boolean };

/** Classifies a run journal using the host's own clock. Dead means no sign for two minutes and neither update task is Running. */
export function classifyJournal(reading: JournalReadingInput | undefined, taskState: unknown, resumeTaskState: unknown = reading?.resumeTaskState): JournalStatus {
  const raw = reading?.journal;
  if (raw === undefined || raw === null) return { kind: "none" };
  if (typeof raw === "object" && "unreadable" in raw && raw.unreadable === true) {
    return { kind: "unreadable", cause: typeof raw.cause === "string" ? raw.cause : "unreadable journal" };
  }
  if (!isRunJournal(raw)) return { kind: "unreadable", cause: "invalid run journal" };
  if (raw.end !== null) return { kind: "ended", end: raw.end, reason: raw.reason };
  const beforeStop = raw.direction === "forward"
    && !raw.steps.some((entry) => FORWARD_JOURNAL_STEPS.includes(entry.name as UpdateJournalStep) && entry.state !== "waiting")
    && reading?.stoppedList !== true;
  const hostNowMs = Date.parse(String(reading?.hostNow ?? ""));
  const mtimeMs = Date.parse(String(reading?.journalMtime ?? ""));
  const ageMs = Number.isFinite(hostNowMs) && Number.isFinite(mtimeMs) ? hostNowMs - mtimeMs : 0;
  const { step, reason } = programRunProgress(raw);
  const taskRunning = taskState === "Running" || resumeTaskState === "Running";
  if (!taskRunning && ageMs >= JOURNAL_DEAD_AFTER_MS && reading?.recoveryScheduled !== true) return { kind: "dead", direction: raw.direction, step, beforeStop };
  if (!taskRunning && isStopped(taskState)) return { kind: "interrupted", direction: raw.direction, step, beforeStop,
    ...(reading?.recoveryScheduled === true ? { recoveryScheduled: true } : {}) };
  return { kind: "running", direction: raw.direction, step, reason };
}

/** True when this digest's journal has ended, or a DONE receipt with stopped tasks settled it, or (legacy/dry) task is stopped. */
function isRunSettled(reading: Record<string, unknown> | undefined, digest?: string): boolean {
  if (reading === undefined) return false;
  const tasksStopped = isStopped(reading.taskState) && reading.resumeTaskState !== "Running";
  const receipt = record(reading.receipt);
  if (receipt?.outcome === "DONE" && tasksStopped) return true;
  if (reading.journal !== undefined && reading.journal !== null) {
    if (!isRunJournal(reading.journal)) return false;
    return reading.journal.end !== null && (digest === undefined || reading.journal.id === digest);
  }
  return tasksStopped;
}

/** ConvertTo-Json writes a missing receipt as null. */
type Poll = JournalReadingInput & { claimed: boolean; taskState: string; receipt: { outcome?: unknown; reason?: unknown } | null | undefined; wait?: JudgeWait | null };
/** How far a go got, in order. The M5 knows the steps up to published itself; the host's readings show the rest. */
export const STEPS = ["not-started", "staged", "placed", "armed", "published", "started", "claimed", "receipt"] as const;
export type Step = (typeof STEPS)[number];
/** What the retire's reading of the host says about the step reached; an unread host never confirms anything. */
export type Reading = "confirmed" | "contradicted" | "unread";
export type Plan = { watchdog: "untouched" | "restore" | "keep" | "live" | "alert-only"; exitCode: number };
type Progress = { reached: Step; outcome?: string; wait?: JudgeWait; journalStatus?: JournalStatus; unreadableCount?: number };

/** The time the runner has spent waiting for review judges. A running wait counts up to its latest end, so a host that is not read again stops counting there. */
export function judgeWaitMs(wait: JudgeWait | null | undefined, now: number): number {
  if (wait == null) return 0;
  const running = wait.since === undefined || wait.until === undefined ? 0 : Math.min(now, Date.parse(wait.until)) - Date.parse(wait.since);
  const total = wait.waitedMs + Math.max(0, running);
  return Number.isFinite(total) ? Math.min(total, JUDGE_WAIT_MS) : 0;
}

export function judgeWaitLine(wait: JudgeWait | undefined, now: number): string | undefined {
  if (wait?.since === undefined || wait.until === undefined) return undefined;
  const until = new Date(wait.until).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
  const minutes = Math.floor(judgeWaitMs(wait, now) / 60_000);
  return `Waiting for the review judge of round ${(wait.rounds ?? []).join(", ")}: ${String(minutes)} min so far, until ${until} ET at the latest`;
}
const RECEIPT_OUTCOMES = Object.keys(EXIT_CODES);
type HeldOutcome = "EXTERNAL-OUTAGE" | "ROLLBACK-UNSAFE";
const isHeldOutcome = (outcome: unknown): outcome is HeldOutcome => outcome === "EXTERNAL-OUTAGE" || outcome === "ROLLBACK-UNSAFE";

/** Task Scheduler also reports Queued and Unknown; only these two states show the runner is not running. */
const STOPPED_STATES: unknown[] = ["Ready", "Disabled"];
export const isStopped = (taskState: unknown): boolean => STOPPED_STATES.includes(taskState);

export function receiptOutcome(receipt: { outcome?: unknown }): string {
  return typeof receipt.outcome === "string" && RECEIPT_OUTCOMES.includes(receipt.outcome) ? receipt.outcome : "FAILED";
}

const later = (left: Step, right: Step): Step => (STEPS.indexOf(left) >= STEPS.indexOf(right) ? left : right);

/**
 * One poll reading: the host shows how far the runner got. The poll stops on a receipt, on a claim whose task
 * stopped, on a host that shows no runner after an unacknowledged publish or after a start, on a no-start past the
 * start window, and at the deadline, which waits for a review judge push back. A reading that never came decides nothing.
 */
function pollDoneFromClaim(status: JournalStatus, taskState: unknown, resumeTaskState: unknown, unreadableCount: number, recoveryScheduled: unknown): boolean {
  const taskRunning = taskState === "Running" || resumeTaskState === "Running";
  if (status.kind === "dead") return true;
  if (status.kind === "unreadable") return !taskRunning && recoveryScheduled !== true && unreadableCount >= 2;
  if (status.kind === "ended" || status.kind === "none") return !taskRunning && isStopped(taskState);
  return false;
}

function pollUnclaimed(reached: Step, taskState: unknown, sinceStartMs: number): { reached: Step; done: boolean } {
  if (taskState === "Running") return { reached: later(reached, "started"), done: false };
  const done = isStopped(taskState) && (reached === "armed" || reached === "started" || (reached === "published" && sinceStartMs >= START_WINDOW_MS));
  return { reached, done };
}

export function pollNext(progress: Progress, poll: Poll | undefined, sinceStartMs: number, sinceArmMs: number, now = Date.now()): { progress: Progress; done: boolean } {
  const wait = poll?.wait ?? progress.wait;
  let reached = progress.reached;
  let journalStatus = progress.journalStatus;
  let unreadableCount = progress.unreadableCount ?? 0;
  if (poll !== undefined) {
    if (poll.receipt != null) return { progress: { reached: "receipt", outcome: receiptOutcome(poll.receipt) }, done: true };
    const status = classifyJournal(poll, poll.taskState, poll.resumeTaskState);
    unreadableCount = status.kind === "unreadable" ? unreadableCount + 1 : 0;
    journalStatus = status.kind === "none" ? journalStatus : status;
    const claimed = poll.claimed || status.kind !== "none";
    const step = claimed ? { reached: later(reached, "claimed"), done: pollDoneFromClaim(status, poll.taskState, poll.resumeTaskState, unreadableCount, poll.recoveryScheduled) } : pollUnclaimed(reached, poll.taskState, sinceStartMs);
    reached = step.reached;
    if (step.done) return { progress: { reached, ...(journalStatus === undefined ? {} : { journalStatus }), ...(unreadableCount > 0 ? { unreadableCount } : {}) }, done: true };
  }
  return { progress: { reached, ...(wait === undefined ? {} : { wait }), ...(journalStatus === undefined ? {} : { journalStatus }), ...(unreadableCount > 0 ? { unreadableCount } : {}) },
    done: sinceArmMs - judgeWaitMs(wait, now) >= POLL_DEADLINE_MS };
}

type Retired = (JournalReadingInput & { claimed?: unknown; taskState?: unknown; receipt?: { outcome?: unknown } | null }) | undefined;

/** Confirmed means the host was read and shows the runner went no further than the step reached and is not running. */
export function classifyReading(step: Step, retired: Retired): Reading {
  if (retired === undefined) return "unread";
  const taskRunning = retired.taskState === "Running" || retired.resumeTaskState === "Running";
  if (step === "claimed" || step === "receipt") {
    const status = classifyJournal(retired, retired.taskState, retired.resumeTaskState);
    if (status.kind !== "none") {
      if (status.kind === "unreadable") return taskRunning || retired.recoveryScheduled === true ? "contradicted" : "confirmed";
      return status.kind === "ended" || status.kind === "dead" ? "confirmed" : "contradicted";
    }
    return !taskRunning && isStopped(retired.taskState) ? "confirmed" : "contradicted";
  }
  return retired.claimed === false && !taskRunning && isStopped(retired.taskState) ? "confirmed" : "contradicted";
}

/** The retire reads the receipt too: a host unread through the last polls may have finished, and its receipt is the result. */
export function unwindFrom(progress: Progress, retired: Retired): { step: Step; reading: Reading; outcome: string | undefined } {
  const settled: Progress = progress.reached !== "receipt" && retired?.receipt !== undefined && retired.receipt !== null ? { reached: "receipt", outcome: receiptOutcome(retired.receipt) } : progress;
  return { step: settled.reached, reading: classifyReading(settled.reached, retired), outcome: settled.outcome };
}

export type SenderFolderReading =
  | { ok: true; folder: string; beforeBytes: Buffer; before: WatchdogState }
  | { ok: false; reason: string };

export type HostSettlementReading = JournalReadingInput & {
  claimed?: boolean;
  taskState?: unknown;
  receipt?: { outcome?: unknown; [key: string]: unknown } | null;
  served?: unknown;
  health?: unknown;
  accessVerification?: unknown;
  unfinishedRestores?: unknown;
};

export type SettleUpdateInput = {
  phase: "takeover" | "unwind";
  mode: Go["mode"];
  step?: Step | undefined;
  m5Problems?: number | undefined;
  deploy: WatchdogDeploy;
  /** Receipt already seen during polling if the final retire read failed in unwind. */
  polledReceipt?: { outcome?: unknown; [key: string]: unknown } | null | undefined;
  host: { unread: true; error?: string; seconds?: number } | { unread: false; reading: HostSettlementReading };
  sender: SenderFolderReading;
  nowMs: number;
};

export type Settlement = {
  record: Plan["watchdog"];
  retireGo: boolean;
  sentence: string;
  exitCode: number;
  outcome?: string;
};

const shortDigest = (deploy: WatchdogDeploy): string => (deploy.goDigest ?? "unknown").slice(0, 12);
const updateSubject = (phase: "takeover" | "unwind", deploy: WatchdogDeploy): string =>
  `${phase === "takeover" ? "Earlier" : "This"} update ${shortDigest(deploy)}`;
const unchangedRecord = (phase: "takeover" | "unwind"): Plan["watchdog"] => (phase === "takeover" ? "untouched" : "keep");
const GO_EXPIRE_WINDOW_MS = GO_VALID_MS + MAX_SKEW_MS;

/** Maps a known receipt outcome to its watchdog record action and exit code; undefined means FAILED/unknown (check journal or hold). */
export function outcomeRecord(mode: Go["mode"], outcome: string | undefined, unread = false): Plan | undefined {
  if (isHeldOutcome(outcome)) return { watchdog: "alert-only", exitCode: 3 };
  if (outcome === "REFUSED") return { watchdog: "restore", exitCode: 2 };
  if (outcome === "ROLLED-BACK") return { watchdog: "restore", exitCode: 1 };
  if (mode === "run" && outcome === "RESUME-UNCONFIRMED") return { watchdog: "live", exitCode: EXIT_CODES[outcome] };
  if (outcome === (mode === "run" ? "DONE" : "DRY")) return { watchdog: mode === "run" ? "live" : "untouched", exitCode: unread ? 1 : 0 };
  return undefined;
}

function settleStayedOutcome(subject: string, phase: "takeover" | "unwind", deploy: WatchdogDeploy, reading: HostSettlementReading, prefix: string, exitOnLive: number): Settlement {
  const retireGo = phase === "takeover";
  const healthy = reading.health === "ok" && matchesAccessVerification(deploy.accessVerification, reading.accessVerification);
  if (healthy && reading.served === deploy.release) {
    return { record: "live", retireGo, exitCode: exitOnLive, sentence: `${subject} ${prefix} on the new release; record updated to live.` };
  }
  if (healthy && reading.served === deploy.previous) {
    return { record: "restore", retireGo, exitCode: 1, sentence: `${subject} ${prefix} on the previous release; previous record restored.` };
  }
  return { record: unchangedRecord(phase), retireGo: false, exitCode: 1, sentence: `${subject} ${prefix}, but host is not healthy on either release; follow docs/wiki/install/go-back.md.` };
}

function settleFromReceipt(
  subject: string,
  mode: Go["mode"],
  phase: "takeover" | "unwind",
  deploy: WatchdogDeploy,
  receiptObj: Record<string, unknown>,
  reading: HostSettlementReading | undefined,
  unread: boolean,
): Settlement {
  const outcome = receiptOutcome(receiptObj);
  const retireGo = phase === "takeover";
  const mapped = outcomeRecord(mode, outcome, unread);
  if (mapped !== undefined) {
    if (mapped.watchdog === "alert-only") {
      return { record: "alert-only", retireGo: false, exitCode: mapped.exitCode, outcome, sentence: `${subject} held (${outcome}); run --adopt-held ${deploy.goDigest ?? shortDigest(deploy)}.` };
    }
    if (mapped.watchdog === "restore") {
      return { record: "restore", retireGo, exitCode: mapped.exitCode, outcome, sentence: `${subject} ended ${outcome}; previous record restored.` };
    }
    if (mapped.watchdog === "live") {
      return { record: "live", retireGo, exitCode: mapped.exitCode, outcome, sentence: `${subject} ended ${outcome}; record updated to live.` };
    }
    return { record: "untouched", retireGo: false, exitCode: mapped.exitCode, outcome, sentence: `Dry run ended ${outcome}; watchdog record untouched.` };
  }
  if (reading !== undefined) {
    const jStatus = classifyJournal(reading, reading.taskState, reading.resumeTaskState);
    if (jStatus.kind === "ended" && jStatus.end === "went-back") {
      return { record: "restore", retireGo, exitCode: 1, outcome, sentence: `${subject} was closed as went-back; previous record restored.` };
    }
    if (jStatus.kind === "ended" && jStatus.end === "stayed") {
      return { ...settleStayedOutcome(subject, phase, deploy, reading, "was closed as stayed", 1), outcome };
    }
  }
  return { record: unchangedRecord(phase), retireGo: false, exitCode: 1, outcome, sentence: `${subject} ended ${outcome}; follow docs/wiki/install/go-back.md.` };
}

function settleUnarrived(subject: string, deploy: WatchdogDeploy, nowMs: number): Settlement {
  const startedAtMs = Date.parse(deploy.startedAt ?? "");
  if (!Number.isFinite(startedAtMs)) {
    return { record: "untouched", retireGo: false, exitCode: 1, sentence: `${subject} has no valid start time and never reached the host; follow docs/wiki/install/go-back.md.` };
  }
  const ageMs = nowMs - startedAtMs;
  if (ageMs < GO_EXPIRE_WINDOW_MS) {
    const agoMin = Math.max(0, Math.round(ageMs / 60_000));
    const until = new Date(startedAtMs + GO_EXPIRE_WINDOW_MS).toISOString();
    return { record: "untouched", retireGo: false, exitCode: 1, sentence: `${subject} was sent ${String(agoMin)} min ago and has not started; wait until ${until}.` };
  }
  return { record: "restore", retireGo: true, exitCode: 1, sentence: `${subject} never reached the host; previous record restored.` };
}

function settleEndedJournal(subject: string, phase: "takeover" | "unwind", deploy: WatchdogDeploy, reading: HostSettlementReading, end: JournalEnd): Settlement {
  const retireGo = phase === "takeover";
  if (end === "completed") return { record: "live", retireGo, exitCode: 0, sentence: `${subject} completed by its journal; record updated to live.` };
  if (end === "went-back" || end === "refused") {
    return { record: "restore", retireGo, exitCode: end === "refused" ? 2 : 1, sentence: `${subject} ended ${end} by its journal; previous record restored.` };
  }
  if (end === "stayed") return settleStayedOutcome(subject, phase, deploy, reading, "ended stayed", 0);
  return { record: unchangedRecord(phase), retireGo: false, exitCode: 1, sentence: `${subject} ended failed by its journal; follow docs/wiki/install/go-back.md.` };
}

function settleWithoutReceipt(subject: string, phase: "takeover" | "unwind", deploy: WatchdogDeploy, reading: HostSettlementReading, nowMs: number): Settlement {
  const taskRunning = reading.taskState === "Running" || reading.resumeTaskState === "Running";
  const jStatus = classifyJournal(reading, reading.taskState, reading.resumeTaskState);
  const unchanged = unchangedRecord(phase);
  const retireGo = phase === "takeover";
  if (taskRunning || jStatus.kind === "running" || jStatus.kind === "interrupted") {
    const where = jStatus.kind === "running" || jStatus.kind === "interrupted" ? jStatus.step ?? "an unknown step" : "an unknown step";
    return { record: unchanged, retireGo: false, exitCode: 1, sentence: `${subject} is still active at ${where}; wait for it to finish.` };
  }
  if (jStatus.kind === "unreadable") {
    return { record: unchanged, retireGo: false, exitCode: 1, sentence: `${subject} has an unreadable journal (${jStatus.cause}); follow docs/wiki/install/go-back.md.` };
  }
  if (jStatus.kind === "dead") {
    return jStatus.beforeStop
      ? { record: "restore", retireGo, exitCode: 1, sentence: `${subject} died before it stopped anything; nothing was changed and previous record restored.` }
      : { record: unchanged, retireGo: false, exitCode: 1, sentence: `${subject} died at ${jStatus.step ?? "an unknown step"}; automatic recovery did not finish; follow docs/wiki/install/go-back.md.` };
  }
  if (jStatus.kind === "ended") return settleEndedJournal(subject, phase, deploy, reading, jStatus.end);
  if (!isStopped(reading.taskState)) {
    return { record: unchanged, retireGo: false, exitCode: 1, sentence: `${subject} has unknown task state; wait for it to finish.` };
  }
  if (reading.claimed === true) {
    return reading.stoppedList === true
      ? { record: unchanged, retireGo: false, exitCode: 1, sentence: `${subject} died after stopping tasks without a journal; automatic recovery could not verify the run; follow docs/wiki/install/go-back.md.` }
      : { record: "restore", retireGo, exitCode: 1, sentence: `${subject} died before it stopped anything; nothing was changed and previous record restored.` };
  }
  return settleUnarrived(subject, deploy, nowMs);
}

const unreadAfterGoWarning = (): string =>
  `The host could not be read after the go: check that ${RUNNER_ROOT_LABEL}\\go.json is moved aside before the next run.`;

function settlePreClaim(step: Step, host: SettleUpdateInput["host"]): Settlement | undefined {
  if (step === "not-started") return { record: "untouched", retireGo: false, exitCode: 2, sentence: "This update did not start." };
  if (step === "staged" || step === "placed") return { record: "untouched", retireGo: false, exitCode: 1, sentence: "This update stopped before arming the watchdog." };
  if (step !== "armed" && step !== "started" && step !== "published") return undefined;
  if (host.unread) {
    return { record: "keep", retireGo: false, exitCode: 1, sentence: unreadAfterGoWarning() };
  }
  const reading = host.reading;
  const confirmed = reading.claimed === false && reading.taskState !== "Running" && reading.resumeTaskState !== "Running" && isStopped(reading.taskState);
  if (!confirmed) {
    return { record: "keep", retireGo: false, exitCode: 1, sentence: "The host did not confirm this update stopped before running; follow docs/wiki/install/go-back.md." };
  }
  return { record: "restore", retireGo: false, exitCode: step === "published" ? 2 : 1, sentence: "This update did not run on the host; previous record restored." };
}

function settleCore(input: SettleUpdateInput): Settlement {
  const id = shortDigest(input.deploy);
  const subject = updateSubject(input.phase, input.deploy);
  if (input.phase === "takeover" && input.mode === "dry") {
    return { record: "untouched", retireGo: false, exitCode: 1, sentence: "Dry run does not take over an earlier update." };
  }
  if (input.phase === "unwind" && input.step !== undefined) {
    const preClaim = settlePreClaim(input.step, input.host);
    if (preClaim !== undefined) return preClaim;
  }
  if (input.host.unread) {
    const polled = input.phase === "unwind" ? record(input.polledReceipt) : undefined;
    if (polled !== undefined) return settleFromReceipt(subject, input.mode, input.phase, input.deploy, polled, undefined, true);
    if (input.phase === "unwind") {
      return { record: "keep", retireGo: false, exitCode: 1, sentence: unreadAfterGoWarning() };
    }
    return { record: "untouched", retireGo: false, exitCode: 1, sentence: `Could not check earlier update ${id} (${String(input.host.seconds ?? 0)} s): ${input.host.error ?? "host unread"}.` };
  }
  const reading = input.host.reading;
  const receiptObj = record(reading.receipt) ?? (input.phase === "unwind" ? record(input.polledReceipt) : undefined);
  if (receiptObj !== undefined) {
    const taskRunning = reading.taskState === "Running" || reading.resumeTaskState === "Running";
    if (input.phase === "takeover" && taskRunning) {
      return { record: "untouched", retireGo: false, exitCode: 1, sentence: `${subject} has a receipt, but its task is still finishing.` };
    }
    return settleFromReceipt(subject, input.mode, input.phase, input.deploy, receiptObj, reading, false);
  }
  return settleWithoutReceipt(subject, input.phase, input.deploy, reading, input.nowMs);
}

/**
 * The ONE pure decision function for both taking over an earlier installing record and unwinding this sender's own run.
 * Enforces dry-mode isolation, blocks live/restore on unfinished restores, and requires the sender folder only for restore and hold.
 */
export function settleUpdate(input: SettleUpdateInput): Settlement {
  let result = settleCore(input);
  const needsUnreadWarning = input.phase === "unwind" && input.host.unread
    && input.step !== "not-started" && input.step !== "staged" && input.step !== "placed";
  const withUnreadNote = (sentence: string): string =>
    needsUnreadWarning && !sentence.includes(unreadAfterGoWarning()) ? `${sentence} ${unreadAfterGoWarning()}` : sentence;
  if (input.mode === "dry") {
    const exitCode = result.exitCode === 0 && (input.m5Problems ?? 0) > 0 ? 2 : result.exitCode;
    const baseSentence = input.phase === "takeover"
      ? result.sentence
      : result.outcome !== undefined
        ? `Dry run ended ${result.outcome}; watchdog record untouched.`
        : `Dry run stopped at ${input.step ?? "unwind"}; watchdog record untouched.`;
    return { ...result, record: "untouched", retireGo: false, exitCode, sentence: withUnreadNote(baseSentence) };
  }
  const subject = updateSubject(input.phase, input.deploy);
  const unchanged = unchangedRecord(input.phase);
  const hasUnfinishedRestores = !input.host.unread && typeof input.host.reading.unfinishedRestores === "number" && input.host.reading.unfinishedRestores > 0;
  if (hasUnfinishedRestores && (result.record === "restore" || result.record === "live")) {
    result = { record: unchanged, retireGo: false, exitCode: 1, sentence: `${subject} left an unfinished restore on the host; follow docs/wiki/install/go-back.md.` };
  }
  if ((result.record === "restore" || result.record === "alert-only") && !input.sender.ok) {
    result = { record: unchanged, retireGo: false, exitCode: 1, sentence: `Cannot settle ${subject.toLowerCase()}: ${input.sender.reason}. Restore or update the watchdog state file before the next run.` };
  }
  return { ...result, sentence: withUnreadNote(result.sentence) };
}

/** The runner's own go-file refusals, checked on a first build before anything is staged. */
function goProblems(go: Go, now: number): string[] {
  try { parseGo(Buffer.from(`${JSON.stringify(go, null, 2)}\n`), now); return []; } catch (error) { if (error instanceof Refused) return [error.message]; throw error; }
}

/**
 * A go file the runner would refuse stops a dry go too, since the runner could not even read it; any other M5
 * problem except an unread or changed sign-in mode stops only a run, so a dry run still exercises the runner's preflight.
 */
export function preflight(mode: Go["mode"], gate: string[], go: Go, now: number): { refuse: boolean; problems: string[] } {
  const refusals = goProblems(go, now);
  const problems = [...gate, ...refusals];
  return { refuse: refusals.length > 0 || gate.some((problem) => problem.startsWith(SIGN_IN_MODE)) || (mode === "run" && problems.length > 0), problems };
}

type CheckRun = { conclusion: unknown; started_at: unknown };
/** A rerun after a known flake replaces the earlier run, so only the newest run of the required check counts. */
function latestConclusion(reading: { check_runs: CheckRun[] }): string[] {
  const newest = [...reading.check_runs].sort((left, right) => String(right.started_at).localeCompare(String(left.started_at)))[0];
  return newest === undefined ? [] : [String(newest.conclusion)];
}

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
const literal = (value: string): string => `'${value.replaceAll("'", "''")}'`;
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/proxy|^GH_TOKEN$|^GITHUB_TOKEN$|^CAIRN_LOOP_ACTIVE$|^HERDR_/iu.test(name)));

const limitInWords = (ms: number): string => ms % 60_000 === 0 ? `${String(ms / 60_000)} min` : `${String(ms / 1000)} s`;

export function run(file: string, args: string[], input?: string, timeout = COMMAND_TIMEOUT_MS): string {
  const result = spawnSync(file, args, { input, encoding: "utf8", env: cleanEnv, maxBuffer: 64 * 1024 ** 2, timeout, windowsHide: true });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") throw new Error(`${file} was stopped after ${limitInWords(timeout)}`);
  if (result.status !== 0) throw new Error(`${file} ${args[0] ?? ""} exited ${String(result.status)}: ${(result.stderr || "").trim().slice(0, 300)}`);
  return result.stdout;
}

const gh = (path: string, accept = "application/vnd.github+json"): string => run("gh", ["api", "-H", `Accept: ${accept}`, path]);

type NightlyRun = {
  id: number; run_attempt: number; status: string; created_at: string; head_sha: string; event: string; display_title: string; html_url: string;
};
type NightlyAttempt = { runId: number; attempt: number; runUrl: string; runStatus: string };
type WindowsReading =
  | ({ kind: "job"; jobId: number; status: string; conclusion: string | null } & NightlyAttempt)
  | ({ kind: "missing"; error: string } & (NightlyAttempt | { runStatus?: undefined; runUrl?: undefined }));

const isId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function nightlyRun(value: unknown): NightlyRun {
  const run = record(value);
  const url = typeof run?.html_url === "string" ? URL.parse(run.html_url) : null;
  if (run === undefined || !isId(run.id) || !isId(run.run_attempt) || typeof run.status !== "string" ||
    typeof run.created_at !== "string" || !Number.isFinite(Date.parse(run.created_at)) || typeof run.head_sha !== "string" ||
    typeof run.event !== "string" || typeof run.display_title !== "string" || url?.protocol !== "https:") throw new Error("invalid nightly run");
  return { id: run.id, run_attempt: run.run_attempt, status: run.status, created_at: run.created_at,
    head_sha: run.head_sha, event: run.event, display_title: run.display_title, html_url: url.href };
}

function apiList(raw: string, key: "workflow_runs" | "jobs", label: string): unknown[] {
  let value: unknown;
  try { value = JSON.parse(raw) as unknown; } catch { throw new Error(`${label} is not JSON`); }
  const list = record(value)?.[key];
  if (!Array.isArray(list)) throw new Error(`invalid ${label}`);
  return list;
}

function windowsJob(raw: string, run: NightlyAttempt): WindowsReading {
  const jobs = apiList(raw, "jobs", "nightly job list").map((value) => {
    const job = record(value);
    if (job === undefined || typeof job.name !== "string") throw new Error("invalid nightly job");
    return job;
  }).filter((job) => job.name === "windows");
  const job = jobs[0];
  if (job === undefined) return { kind: "missing", ...run, error: `nightly run is ${run.runStatus} with no windows job` };
  if (jobs.length !== 1 || !isId(job.id) || typeof job.status !== "string" ||
    (typeof job.conclusion !== "string" && job.conclusion !== null)) throw new Error("invalid windows job");
  return { kind: "job", ...run, jobId: job.id, status: job.status, conclusion: job.conclusion };
}

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function readWindowsResult(target: string, api = gh): WindowsReading {
  let attempt: NightlyAttempt | undefined;
  try {
    const runs = apiList(api(`${NIGHTLY_ACTIONS}/workflows/nightly.yml/runs?head_sha=${target}&per_page=100`), "workflow_runs", "nightly run list")
      .map(nightlyRun)
      .filter((run) => run.head_sha === target &&
        ((run.event === "schedule" && run.display_title === "Nightly") ||
          (run.event === "workflow_dispatch" && run.display_title === "Nightly Windows only")))
      .sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at) || right.id - left.id);
    for (const run of runs) {
      const { id: runId, run_attempt: runAttempt, status: runStatus } = run;
      attempt = { runId, attempt: runAttempt, runUrl: run.html_url, runStatus };
      const reading = windowsJob(api(`${NIGHTLY_ACTIONS}/runs/${String(runId)}/attempts/${String(runAttempt)}/jobs?per_page=100`), attempt);
      if (reading.kind !== "job" || reading.status !== "completed" || reading.conclusion !== "skipped") return reading;
    }
    return { kind: "missing", error: "no eligible nightly run" };
  } catch (error) {
    const missing = { kind: "missing" as const, error: errorMessage(error) };
    return attempt === undefined ? missing : { ...missing, ...attempt };
  }
}

/** The build's archive in the shared pre-release, or undefined when it is not there. */
function findSharedAsset(target: string, api: typeof gh): AssetReading | undefined {
  let release: { id?: unknown };
  try { release = JSON.parse(api(`repos/${REPOSITORY}/releases/tags/${BUILDS_TAG}`)) as typeof release; }
  catch (error) {
    if (errorMessage(error).includes("(HTTP 404)")) return undefined;
    throw error;
  }
  for (let page = 1; ; page += 1) {
    const assets = JSON.parse(api(`repos/${REPOSITORY}/releases/${String(release.id)}/assets?per_page=100&page=${String(page)}`)) as AssetReading[];
    const found = assets.find((entry) => entry.name === archiveName(target) && entry.uploader?.login === WORKFLOW_AUTHOR);
    if (found !== undefined || assets.length < 100) return found;
  }
}

export function readTargetArchive(target: string, api = gh): { asset: Asset } | { problem: string } {
  try {
    return { asset: readAsset(findSharedAsset(target, api), target) };
  } catch (error) {
    const message = errorMessage(error);
    if (error instanceof UnavailableArchive || message.includes("(HTTP 404)")) {
      return { problem: `build ${target} has no published archive. Pick one of the newest ${String(KEEP_BUILDS)} builds.` };
    }
    return { problem: `Cannot verify build ${target}: ${message}` };
  }
}

export const CMD_LIMIT = 8191;
export class CommandLengthError extends Error {}

export function hostScriptWithHeader(script: string): string {
  return `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'\n${ASCII_EMIT}${script}`;
}

export function installedRunnerHash(facts: Record<string, unknown>, expected: { start: string; reader: string }): string | null {
  const actual = combineRunnerHashes(facts.runnerSha256, facts.journalSha256, facts.jobSha256);
  return actual !== null && actual === facts.versionHash && facts.startSha256 === expected.start && facts.readerSha256 === expected.reader ? actual : null;
}

/** Runs one script on the host and returns the one object it emits. cmd.exe on the host caps the line at 8,191 characters. */
export function hostJson(alias: string, operation: string, script: string, timeout = 120_000): Record<string, unknown> {
  const invocation = encodedInvocation(operation, hostScriptWithHeader(script));
  if ("failure" in invocation) throw new Error(invocation.failure.message);
  const command = `${invocation.executable} -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(invocation.script, "utf16le").toString("base64")}`;
  if (command.length > CMD_LIMIT) throw new CommandLengthError(`${operation}: the host command is ${String(command.length)} characters, over cmd.exe's 8,191`);
  const result = spawnSync("ssh", ["-T", "-oBatchMode=yes", "-oConnectTimeout=15", alias, command], { encoding: "utf8", env: cleanEnv, maxBuffer: 64 * 1024 ** 2, timeout, windowsHide: true });
  const outcome = readScriptResult(operation, { exitCode: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" });
  if ("failure" in outcome) throw new Error(`${outcome.failure.step}: ${outcome.failure.message}`);
  return { ...outcome.answer };
}

const RUNNER_ROOT = "$root=Join-Path $env:USERPROFILE '.local\\cairn-deploy-runner'";
const RUNNER_ROOT_LABEL = "%USERPROFILE%\\.local\\cairn-deploy-runner";
export const SERVED_BUILD = String.raw`$config=Get-Content -LiteralPath (Join-Path $env:USERPROFILE '.config\cairn\config.json') -Raw | ConvertFrom-Json
$port=$config.sidecar.port
$origin='http://127.0.0.1:'+$port
try { $served="$(Invoke-RestMethod -TimeoutSec 5 "$origin/source-sha.txt")".Trim() } catch { $served='unreadable: '+$_ }`;

const DEPLOY_HEALTH_REQUEST = 'Invoke-RestMethod -TimeoutSec 5 "$origin/healthz"';

/** The agent list is read only on the herdr track, the one track whose runner gates agents. */
export function factsScript(track: Track, targetStage: string, target: string, rollback: WatchdogDeploy): string {
  const agents = track === "herdr"
    ? String.raw`function Pick($patterns){ foreach($pattern in $patterns){ $found=[regex]::Match($launcher,$pattern,'Multiline'); if($found.Success){ return $found.Groups[1].Value.Replace("''","'") } }; '' }
$env:HERDR_SOCKET_PATH=Pick @(${LAUNCHER_SOCKET.map(literal).join(",")})
$agents=(& (Pick @(${LAUNCHER_HERDR.map(literal).join(",")})) agent list | Out-String)`
    : "$agents=''";
  return String.raw`${RUNNER_ROOT}
$runner=Get-ScheduledTask -TaskPath '\' -TaskName ${literal(TASK_NAME)}
$resume=Get-ScheduledTask -TaskPath '\' -TaskName ${literal(RESUME_TASK_NAME)} -ErrorAction SilentlyContinue
$registered=(@($runner.Triggers | Where-Object { $_.Enabled -and $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' }).Count -eq 1 -and @($resume.Triggers | Where-Object { $_.Enabled -and $_.Repetition.Interval -and [Xml.XmlConvert]::ToTimeSpan($_.Repetition.Interval).TotalMilliseconds -eq ${String(RECOVERY_INTERVAL_MS)} }).Count -eq 1)
$tasks=@{}; Get-ScheduledTask -TaskPath '\' -TaskName 'cairn.*' | ForEach-Object { $tasks[$_.TaskName]=$_.State.ToString() }
$launcher=[string](Get-Content -LiteralPath ((Get-ScheduledTask -TaskPath '\' -TaskName 'cairn.herdr').Actions[0].Arguments.Trim('"')) -Raw)
${agents}
${SERVED_BUILD}
try{$health=${DEPLOY_HEALTH_REQUEST}}catch{$health=if($detail=$_.ErrorDetails.Message){$detail|ConvertFrom-Json}}
function Hash($path){ if(Test-Path -LiteralPath $path -PathType Leaf){ "$((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash)".ToLower() } else { $null } }
$staged=Hash ${literal(`${STAGE_ROOT_WIN}\\${targetStage}\\cairn-${target}.tar.gz`)}
$rollback=Hash ${literal(`${STAGE_ROOT_WIN}\\${basename(rollback.stage)}\\cairn-${rollback.release}.tar.gz`)}
Emit ([pscustomobject]@{utc=[DateTime]::UtcNow.ToString('o');runnerSha256=Hash (Join-Path $root 'host-deploy-runner.mts');journalSha256=Hash (Join-Path $root ${literal(RUN_JOURNAL_FILENAME)});execute=$runner.Actions[0].Execute;arguments=$runner.Actions[0].Arguments;runnerState=$runner.State.ToString();runnerLimit=[string]$runner.Settings.ExecutionTimeLimit;resumeState=[string]$resume.State;recoveryRegistered=$registered;jobSha256=Hash (Join-Path $root ${literal(RUN_JOB_FILENAME)});tasks=$tasks;agents=$agents;launcher=$launcher;served=$served;accessVerification=$health.accessVerification;staged=$staged;rollback=$rollback})`;
}

export function runnerFactsScript(): string {
  return String.raw`${RUNNER_ROOT}
$versionHash=$null; $versionRoot=$root
try { $candidate=[string]((Get-Content -LiteralPath (Join-Path $root 'pointer.json') -Raw | ConvertFrom-Json).current.bundleHash)
  if($candidate -cmatch '^[0-9a-f]{64}$'){ $versionHash=$candidate; $versionRoot=Join-Path $root "versions\$candidate" }
} catch { $versionHash=$null }
function Hash($path){ if(Test-Path -LiteralPath $path -PathType Leaf){ "$((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash)".ToLower() } else { $null } }
Emit ([pscustomobject]@{versionHash=$versionHash;runnerSha256=Hash (Join-Path $versionRoot 'host-deploy-runner.mts');journalSha256=Hash (Join-Path $versionRoot ${literal(RUN_JOURNAL_FILENAME)});jobSha256=Hash (Join-Path $versionRoot ${literal(RUN_JOB_FILENAME)});startSha256=Hash (Join-Path $root 'host-deploy-runner.mts');readerSha256=Hash (Join-Path $root 'host-deploy-pointer.mts')})`;
}

/** One file for the host: `remote` is its sftp path and `final` the PowerShell expression for the same path. */
export type Upload = { local: string; remote: string; final: string; sha256: string };

/** sftp writes each file under a temp name, so a dropped transfer never leaves a partial file under its final name. */
export function uploadBatch(uploads: Upload[], folders: string[] = []): string {
  return `${[...folders.map((folder) => `-mkdir ${folder}`), ...uploads.map((upload) => `put ${upload.local} ${upload.remote}.${upload.sha256}.tmp`)].join("\n")}\n`;
}

/** Host side of uploadBatch: checks each temp file's hash and renames it into place, never over an existing file. */
function placeScript(uploads: Upload[]): string {
  return String.raw`function Place($final,$digest){ $temporary="$final.$digest.tmp"; if((Get-FileHash -LiteralPath $temporary -Algorithm SHA256).Hash.ToLower() -ne $digest){ Remove-Item -LiteralPath $temporary; throw "$final changed in transit" }; Move-Item -LiteralPath $temporary -Destination $final }
${uploads.map((upload) => `Place ${upload.final} ${literal(upload.sha256)}`).join("\n")}`;
}

/** The go file travels by sftp: inside an encoded command it passes cmd.exe's 8,191-character limit at about ten agents. */
function goUpload(local: string, digest: string): Upload {
  return { local, remote: ".local/cairn-deploy-runner/go.json", final: "(Join-Path $root 'go.json')", sha256: digest };
}

export function sendGo(alias: string, bytes: Buffer, digest: string, command = run): void {
  const scratch = mkdtempSync(join(tmpdir(), "cairn-host-deploy-"));
  try {
    const local = join(scratch, "go.json");
    writeFileSync(local, bytes, { flag: "wx", mode: 0o600 });
    command("sftp", ["-b", "-", "-oBatchMode=yes", alias], uploadBatch([goUpload(local, digest)]));
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

/** Places the sent go file and starts the task. */
function publishScript(digest: string): string {
  return String.raw`${RUNNER_ROOT}
${placeScript([goUpload("", digest)])}
Start-ScheduledTask -TaskPath '\' -TaskName ${literal(TASK_NAME)}
Emit ([pscustomobject]@{published=$true})`;
}

/**
 * Claim, then task state, then receipt: the runner claims while Running and writes its receipt before it exits,
 * so a claim with a stopped task and no receipt can only mean it died.
 */
export function pollScript(digest: string): string {
  return String.raw`${RUNNER_ROOT}
${hostReading(digest)}`;
}

/** Health as the runner reads it, and the restores that began and did not end. A read that fails is no answer. */
const ADOPTION_READS = String.raw`try { $health=${DEPLOY_HEALTH_REQUEST} } catch { $health=@{status='unreadable: '+$_} }
$p="$root\private"; $ur=@(Get-ChildItem -LiteralPath $p -Directory -EA Stop | Where-Object { @(Get-ChildItem -LiteralPath $_.FullName -Filter 'restore-plan.json' -EA Stop).Count }).Count`;

export const adoptionScript = (digest: string): string => `${RUNNER_ROOT}\n${SERVED_BUILD}\n${ADOPTION_READS}\n${hostReading(digest, ";served=$served;health=$health.status;accessVerification=$health.accessVerification;unfinishedRestores=$ur")}`;

function hostReading(digest: string, more = ""): string {
  const claimRel = literal(`${CLAIMS_DIR}\\${digest}`);
  const journalRel = literal(`${RUNS_DIR}\\${digest}\\${JOURNAL_FILE}`);
  const stoppedRel = literal(`${digest}${STOPPED_SUFFIX}`);
  const receiptFile = literal(`${digest}.json`);
  const stepsRel = literal(`receipts\\${digest}.steps.jsonl`);
  return String.raw`$p="$root\private"; $claimed=Test-Path -LiteralPath (Join-Path $root ${claimRel})
$state=(Get-ScheduledTask -TaskPath '\' -TaskName ${literal(TASK_NAME)}).State.ToString()
$rt=Get-ScheduledTask -TaskPath '\' -TaskName ${literal(RESUME_TASK_NAME)} -EA SilentlyContinue; $rs=$(if($rt){$rt.State.ToString()}else{''})
$receipt=$null; foreach($f in 'receipts','receipts-dry'){ $rp=Join-Path (Join-Path $root $f) ${receiptFile}; if(Test-Path -LiteralPath $rp){ $receipt=Get-Content -LiteralPath $rp -Encoding UTF8 -Raw | ConvertFrom-Json } }
$wait=$null; $sp=Join-Path $root ${stepsRel}; if(Test-Path -LiteralPath $sp){ $l=Get-Content -LiteralPath $sp -Encoding UTF8 | Where-Object { $_.Contains('"waitedMs"') } | Select-Object -Last 1; if($l){ $wait=$l | ConvertFrom-Json } }
$hn=[DateTime]::UtcNow.ToString('o'); $jp=Join-Path $p ${journalRel}; $j=$null; $jm=$null
if(Test-Path -LiteralPath $jp){ $jm=(Get-Item -LiteralPath $jp).LastWriteTimeUtc.ToString('o'); try { $j=Get-Content -LiteralPath $jp -Encoding UTF8 -Raw | ConvertFrom-Json } catch { $j=@{unreadable=$true;cause=$_.Exception.Message} } }
$sl=Test-Path -LiteralPath (Join-Path $p ${stoppedRel})
$scheduled=$rt -and $rt.Settings.Enabled -and @($rt.Triggers | Where-Object { $_.Enabled -and $_.Repetition.Interval }).Count -eq 1
Emit ([pscustomobject]@{claimed=$claimed;taskState=$state;resumeTaskState=$rs;recoveryScheduled=[bool]$scheduled;receipt=$receipt;wait=$wait;hostNow=$hn;journal=$j;journalMtime=$jm;stoppedList=$sl${more}})`;
}

/**
 * Removes the temp file first, so a publish still running on the host cannot place it later, then moves this go file
 * aside so a later start cannot pick it up, then reads the host as a poll does. A locked temp file stops the script.
 */
export function retireScript(digest: string): string {
  return String.raw`${RUNNER_ROOT}
$temporary=Join-Path $root ${literal(`go.json.${digest}.tmp`)}
if(Test-Path -LiteralPath $temporary){ Remove-Item -LiteralPath $temporary }
$go=Join-Path $root 'go.json'
if((Test-Path -LiteralPath $go) -and (Get-FileHash -LiteralPath $go -Algorithm SHA256).Hash.ToLower() -eq ${literal(digest)}){ Move-Item -LiteralPath $go -Destination (Join-Path $root ${literal(`go-${digest}.json`)}) }
${hostReading(digest)}`;
}

/** Links are skipped, and Directory.Delete does not follow one found inside a folder it deletes. */
export function stageCleanupScript(keep: string[], root = STAGE_ROOT_WIN): string {
  return String.raw`$keep=@(${keep.map(literal).join(",")})
$removed=0; $stayed=@()
foreach($folder in @(Get-ChildItem -LiteralPath ${literal(root)} -Directory -Force)){
  if($folder.Name -cnotmatch ${literal(STAGE.source)} -or $keep -contains $folder.Name -or ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)){ continue }
  try { [IO.Directory]::Delete($folder.FullName,$true); $removed++ } catch { $stayed+=[pscustomobject]@{name=$folder.Name;reason=$_.Exception.GetBaseException().Message} }
}
Emit ([pscustomobject]@{removed=$removed;stayed=@($stayed)})`;
}

type StageCleanup = { mode: Go["mode"]; outcome: string | undefined; liveRecord: string | undefined; statePath: string };
type HostRun = (script: string, timeout: number) => Record<string, unknown>;

/** Returns the line to show, or nothing when this run may not clean. Never throws: the update is already DONE. */
export function cleanOldStages(input: StageCleanup, runOnHost: HostRun, announce: (line: string) => void, save: (result: string) => void): string | undefined {
  const result = stageCleanupResult(input, runOnHost, announce);
  if (result === undefined) return undefined;
  try { save(result); } catch (error) { return `${result}\nThis result is not in the journal: ${errorMessage(error)}`; }
  return result;
}

function stageCleanupResult({ mode, outcome, liveRecord, statePath }: StageCleanup, runOnHost: HostRun, announce: (line: string) => void): string | undefined {
  if (mode !== "run" || outcome !== "DONE" || liveRecord === undefined) return undefined;
  try {
    // Another update may have been armed since; this record does not name its folder.
    if (readFileSync(statePath, "utf8") !== liveRecord) return "Kept all staging folders: the watchdog state changed";
    const { deploy } = JSON.parse(liveRecord) as WatchdogState;
    const keep = [deploy?.stage, deploy?.previousStage].map((path) => basename(String(path).replaceAll("\\", "/")));
    if (!keep.every((name) => STAGE.test(name))) return "Kept all staging folders: the live record does not name both stages to keep";
    announce(`Deleting old staging folders on the host (up to ${String(STAGE_CLEANUP_TIMEOUT_MS / 60_000)} minutes)`);
    const { removed, stayed } = runOnHost(stageCleanupScript(keep), STAGE_CLEANUP_TIMEOUT_MS) as { removed: number; stayed: { name: string; reason: string }[] };
    if (!Number.isInteger(removed) || !Array.isArray(stayed)) throw new Error("the host answer has no counts");
    if (removed === 0 && stayed.length === 0) return "No old staging folders to delete";
    const left = stayed.map(({ name, reason }) => `\n  ${name}: ${reason}`).join("");
    return `Old staging folders deleted: ${String(removed)}, not fully deleted: ${String(stayed.length)}${left}`;
  } catch (error) {
    return `Old staging folder cleanup not confirmed: ${errorMessage(error)}`;
  }
}

/** Appends one journal line and syncs it before the change it names is made. */
function journal(folder: string, entry: Record<string, unknown>): void {
  const path = join(folder, "journal.jsonl");
  appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600, flush: true });
}

function replaceFile(path: string, body: string | Buffer): void {
  const temporary = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(temporary, body, { flag: "wx", mode: 0o600 });
  renameSync(temporary, path);
}

type HeldDeploy = { outcome: HeldOutcome; target: string; digest: string; beforePath: string; restartRequired?: true };
type WatchdogPlanFiles = { statePath: string; originalState: Buffer; outcome: string | undefined; target: string; digest: string; folder: string; receipt?: unknown; accessVerification?: Go["accessVerification"] };
export const heldPath = (statePath: string): string => `${statePath}.held.json`;

export function applyWatchdogPlan(plan: Plan, files: WatchdogPlanFiles, liveRecord: () => string): string | undefined {
  const { statePath, originalState, outcome, target, digest, folder } = files;
  if (plan.watchdog === "restore") replaceFile(statePath, beforeWithAccessVerification(originalState, files.accessVerification));
  if (plan.watchdog === "alert-only") {
    if (!isHeldOutcome(outcome)) throw new Error("Missing held deploy outcome");
    const receipt = record(files.receipt);
    const restartRequired = outcome === "ROLLBACK-UNSAFE" && receipt?.outcome === outcome
      && record(receipt.rollbackFailure)?.step === "rollback-restore" && receipt.rollbackRestart === undefined;
    const hold: HeldDeploy = { outcome, target, digest, beforePath: join(folder, "watchdog-before.json"),
      ...(restartRequired ? { restartRequired: true } : {}) };
    try { replaceFile(heldPath(statePath), `${JSON.stringify(hold, null, 2)}\n`); }
    finally {
      // Also after a failed hold write: the target is served, so the watchdog must expect it.
      replaceFile(statePath, `${JSON.stringify({ expected: target, deploy: null, accessVerification: files.accessVerification }, null, 2)}\n`);
    }
  }
  if (plan.watchdog !== "live") return undefined;
  const live = liveRecord();
  replaceFile(statePath, live);
  return live;
}

function readHeldDeploy(statePath: string, expected: string): HeldDeploy | undefined {
  const path = heldPath(statePath);
  if (!existsSync(path)) return undefined;
  const hold: unknown = JSON.parse(readFileSync(path, "utf8"));
  const fields = record(hold);
  if (!fields || !isHeldOutcome(fields.outcome) || fields.target !== expected
    || typeof fields.digest !== "string" || !/^[a-f0-9]{64}$/u.test(fields.digest)
    || typeof fields.beforePath !== "string" || !isAbsolute(fields.beforePath) || basename(fields.beforePath) !== "watchdog-before.json") return undefined;
  return { outcome: fields.outcome, target: expected, digest: fields.digest, beforePath: fields.beforePath,
    ...(fields.restartRequired === true ? { restartRequired: true } : {}) };
}

function requireLiveDeploy(statePath: string, watchdog: WatchdogState): WatchdogDeploy {
  if (watchdog.deploy !== null) return watchdog.deploy;
  const hold = readHeldDeploy(statePath, watchdog.expected);
  if (hold === undefined) throw new Error("Watchdog has no live deploy");
  const recovery = hold.restartRequired
    ? `\nCairn may be half restored there. Do not start its tasks. Follow docs/wiki/install/go-back.md. Run --adopt-held ${hold.digest} only once the new release or the old one serves again.` : "";
  throw new Error(`Held deploy ${hold.digest} (${hold.outcome}). Watchdog backup: ${hold.beforePath}${recovery}`);
}

/** Whether a run still sends the archive. One the host holds with another hash is refused, never replaced. */
export function stagePlan(archive: { name: string; sha256: string; host: unknown }, mode: Go["mode"]): { problems: string[]; send: boolean } {
  const send = archive.host === null;
  const problems = send || archive.host === archive.sha256 ? [] : [`the host holds a different ${archive.name} under the target stage`];
  if (mode === "dry" && send) problems.push("target is not staged; a dry go stages nothing");
  return { problems, send };
}

export function copyToStage(alias: string, uploads: Upload[], folders: string[], command = run): void {
  const megabytes = uploads.reduce((total, upload) => total + statSync(upload.local).size, 0) / 1e6;
  console.error(`Copying ${megabytes.toFixed(1)} MB to the host (up to ${limitInWords(BUILD_TRANSFER_TIMEOUT_MS)})`);
  command("sftp", ["-b", "-", "-oBatchMode=yes", alias], uploadBatch(uploads, folders), BUILD_TRANSFER_TIMEOUT_MS);
}

/** Downloads and checks the archive, sends it under a temp name, then places it. */
function stage(alias: string, asset: Asset, target: string, targetStage: string): void {
  const scratch = mkdtempSync(join(tmpdir(), "cairn-host-deploy-"));
  try {
    const local = join(scratch, archiveName(target));
    const handle = openSync(local, "wx", 0o600);
    try {
      const download = spawnSync("gh", ["api", "-H", "Accept: application/octet-stream", `repos/${REPOSITORY}/releases/assets/${String(asset.id)}`], { stdio: ["ignore", handle, "pipe"], env: cleanEnv, timeout: BUILD_TRANSFER_TIMEOUT_MS, windowsHide: true });
      if (download.status !== 0) throw new Error("asset download failed");
    } finally { closeSync(handle); }
    if (sha256(readFileSync(local)) !== asset.digest) throw new Error("downloaded asset does not match the release digest");
    const uploads: Upload[] = [{ local, remote: `${STAGE_ROOT_SFTP}/${targetStage}/${archiveName(target)}`, final: literal(`${STAGE_ROOT_WIN}\\${targetStage}\\${archiveName(target)}`), sha256: asset.digest }];
    copyToStage(alias, uploads, [`${STAGE_ROOT_SFTP}/${targetStage}`]);
    hostJson(alias, "host-deploy-stage", `${placeScript(uploads)}\nEmit ([pscustomobject]@{staged=$true})`);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

function beforeWithAccessVerification(bytes: Buffer, accessVerification: Go["accessVerification"]): Buffer {
  if (accessVerification === undefined) return bytes;
  const before = JSON.parse(bytes.toString("utf8")) as WatchdogState;
  if (before.deploy === null || before.deploy.accessVerification !== undefined || !matchesAccessVerification(undefined, accessVerification)) return bytes;
  return Buffer.from(`${JSON.stringify({ ...before, deploy: { ...before.deploy, accessVerification } }, null, 2)}\n`);
}

/** The installing record names the go digest and sender run folder so late takeover and watchdog can find them. */
export function watchdogRecord(mode: "installing" | "live", target: string, targetStage: string, live: WatchdogDeploy, at: number, goDigest: string, senderFolder?: string, accessVerification?: Go["accessVerification"]): string {
  const deploy = { release: target, previous: live.release, stage: `${STAGE_ROOT_POSIX}/${targetStage}`, previousStage: live.stage, mode, goDigest, accessVerification,
    ...(mode === "installing" ? { startedAt: new Date(at).toISOString(), ...(senderFolder === undefined ? {} : { senderFolder }) } : {}) };
  return `${JSON.stringify({ expected: mode === "installing" ? live.release : target, deploy }, null, 2)}\n`;
}

/** Polls every 5 seconds from the step the M5 reached; an unreachable host counts as no reading until the deadline. */
async function pollUntilDone(alias: string, digest: string, armedAt: number, reached: Step): Promise<{ progress: Progress; poll: Poll | undefined }> {
  const startedAt = Date.now();
  let progress: Progress = { reached }, said: string | undefined;
  for (;;) {
    await new Promise((resolve) => { setTimeout(resolve, 5000); });
    let poll: Poll | undefined;
    try { poll = hostJson(alias, "host-deploy-poll", pollScript(digest)) as Poll; } catch { poll = undefined; }
    const next = pollNext(progress, poll, Date.now() - startedAt, Date.now() - armedAt);
    progress = next.progress;
    const line = judgeWaitLine(progress.wait, Date.now()) ?? journalStatusLine(progress.journalStatus);
    if (line !== undefined && line !== said) console.error(line);
    said = line;
    if (next.done) return { progress, poll };
  }
}

export function journalStatusLine(status: JournalStatus | undefined): string | undefined {
  if (status === undefined) return undefined;
  if (status.kind === "interrupted") {
    const where = status.beforeStop ? "before it stopped anything" : `at ${status.step ?? "an unknown step"}`;
    return `Update interrupted ${where}.${status.recoveryScheduled ? " Automatic recovery is scheduled." : ""}`;
  }
  if (status.kind === "running" && status.direction === "back") return `Update is going back (${status.step ?? "rolling back"})`;
  return undefined;
}

export function readArgs(args: string[]) {
  const { values } = parseArgs({ args, options: { track: { type: "string" }, target: { type: "string" }, mode: { type: "string" }, "node-id": { type: "string" }, "ssh-host": { type: "string" }, watchdog: { type: "string" }, "target-stage": { type: "string" } } });
  const { target, mode, track, watchdog: machinePath, "node-id": nodeId, "ssh-host": alias } = values;
  if (target === undefined || !/^[0-9a-f]{40}$/u.test(target) || (mode !== "dry" && mode !== "run") || (track !== "cairn" && track !== "herdr") || nodeId === undefined || alias === undefined || machinePath === undefined) {
    throw new Error("usage: host-deploy-go.mts --target <sha> --mode dry|run --node-id <id> --ssh-host <alias> --watchdog <machine file> --track cairn|herdr [--target-stage <name>]");
  }
  const goMode: Go["mode"] = mode;
  const goTrack: Track = track;
  return { target, mode: goMode, track: goTrack, nodeId, alias, machinePath, targetStage: values["target-stage"] };
}

function readDigestArgs(args: string[], command: "publish-only" | "adopt-held") {
  const { values } = parseArgs({ args, options: { [command]: { type: "string" }, "ssh-host": { type: "string" }, watchdog: { type: "string" } } });
  const { [command]: digest, "ssh-host": alias, watchdog: machinePath } = values;
  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/u.test(digest) || typeof alias !== "string" || !alias || alias.startsWith("-")
    || typeof machinePath !== "string" || !machinePath) throw new Error(`usage: host-deploy-go.mts --${command} <go-digest> --ssh-host <alias> --watchdog <machine file>`);
  return { digest, alias, machinePath };
}

export const readPublishOnlyArgs = (args: string[]) => readDigestArgs(args, "publish-only");

type PublicationReceipt = { digest?: unknown; mode?: unknown; outcome?: unknown; earlier?: { outcome?: unknown }; target?: { sha?: unknown; stage?: unknown }; rollback?: { sha?: unknown; stage?: unknown } };

export function adoptHeld(statePath: string, originalState: Buffer, digest: string, readHost: (operation?: string, script?: string) => Record<string, unknown>): void {
  const state = JSON.parse(originalState.toString("utf8")) as WatchdogState;
  const hold = state.deploy === null ? readHeldDeploy(statePath, state.expected) : undefined;
  if (hold?.digest !== digest) throw new Error("No matching held deployment");
  const goBytes = readFileSync(join(dirname(hold.beforePath), "go.json"));
  if (sha256(goBytes) !== digest) throw new Error("Held go file digest changed");
  // Adoption validates the recorded go without applying its original launch deadline.
  const go = parseGo(goBytes, Date.parse((JSON.parse(goBytes.toString("utf8")) as { issuedAt: string }).issuedAt));
  const before = JSON.parse(readFileSync(hold.beforePath, "utf8")) as WatchdogState;
  const previous = before.deploy;
  if (go.mode !== "run" || go.target.sha !== hold.target || previous?.mode !== "live" || previous.release !== go.rollback.sha
    || before.expected !== previous.release || basename(previous.stage) !== go.rollback.stage) throw new Error("Held deployment records do not match");
  const reading = readHost("host-deploy-adopt-readback", adoptionScript(digest));
  const healthy = reading.health === "ok" && matchesAccessVerification(go.accessVerification, reading.accessVerification);
  const receipt = reading.receipt as PublicationReceipt | undefined;
  // The old release came back since: by a person, or by the restore at sign-in, which keeps the held receipt in its own.
  const wentBack = reading.served === go.rollback.sha && reading.unfinishedRestores === 0;
  if (isRunJournal(reading.journal) && reading.journal.id === digest && reading.journal.end === null) {
    throw new Error(`Verify the release, then run close-journal ${digest} ${wentBack ? "went-back" : "stayed"} on the host before adopting.`);
  }
  const heldReceipt = wentBack && receipt?.outcome === "ROLLED-BACK" ? receipt.earlier : receipt;
  if (!wentBack && reading.served !== hold.target || !healthy || reading.claimed !== true || !isRunSettled(reading, digest)
    || receipt?.digest !== digest || receipt.mode !== "run" || heldReceipt?.outcome !== hold.outcome
    || receipt.target?.sha !== hold.target || receipt.target.stage !== go.target.stage
    || receipt.rollback?.sha !== go.rollback.sha || receipt.rollback.stage !== go.rollback.stage) throw new Error("Adoption requires a matching held receipt and a healthy served build, and the old one only without an unfinished restore");
  if (!readFileSync(statePath).equals(originalState) || readHeldDeploy(statePath, hold.target)?.digest !== digest) throw new Error("Watchdog hold changed during adoption");
  // Move the held update's go.json aside on the host before changing the watchdog record.
  readHost("host-deploy-adopt-retire", retireScript(digest));
  replaceFile(statePath, wentBack ? beforeWithAccessVerification(readFileSync(hold.beforePath), go.accessVerification)
    : watchdogRecord("live", hold.target, go.target.stage, previous, Date.now(), digest, undefined, go.accessVerification));
  rmSync(heldPath(statePath), { force: true });
}

function livePublicationReadback(live: WatchdogDeploy | null, expected: string, digest: string, reading: Record<string, unknown>): boolean {
  return live?.mode === "live" && live.goDigest === digest && expected === live.release && reading.served === live.release
    && reading.claimed === true && isRunSettled(reading, digest);
}

function receiptMatchesDeploy(receipt: PublicationReceipt | null | undefined, live: WatchdogDeploy, digest: string): boolean {
  return receipt?.mode === "run" && receipt.outcome === "DONE" && receipt.digest === digest
    && receipt.target?.sha === live.release && receipt.target.stage === basename(live.stage.replaceAll("\\", "/"))
    && receipt.rollback?.sha === live.previous && receipt.rollback.stage === basename(live.previousStage.replaceAll("\\", "/"));
}

function requirePublicationReceipt(watchdog: WatchdogState, digest: string, reading: Record<string, unknown>): WatchdogDeploy {
  const { deploy, expected } = watchdog;
  if (!deploy || !/^[a-f0-9]{40}$/u.test(deploy.release) || !/^[a-f0-9]{40}$/u.test(deploy.previous)
    || typeof deploy.stage !== "string" || typeof deploy.previousStage !== "string"
    || !livePublicationReadback(deploy, expected, digest, reading)
    || !receiptMatchesDeploy(reading.receipt as PublicationReceipt | null | undefined, deploy, digest)) {
    throw new Error("Publication requires the matching live deploy receipt and served build");
  }
  return deploy;
}

export function retryDeployPublication(watchdog: WatchdogState, digest: string, reading: Record<string, unknown>,
  publish: (target: string, rollback: string) => string): string {
  const deploy = requirePublicationReceipt(watchdog, digest, reading);
  return publish(deploy.release, deploy.previous);
}

export async function publishAfterReadback(watchdog: WatchdogState, digest: string, read: () => Record<string, unknown>,
  wait: () => Promise<void>, publish: (target: string, rollback: string) => string): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    let deploy: WatchdogDeploy;
    try { deploy = requirePublicationReceipt(watchdog, digest, read()); }
    catch (error) {
      if (attempt === PUBLICATION_READ_ATTEMPTS) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`${detail} after ${attempt} attempts`, { cause: error });
      }
      await wait();
      continue;
    }
    return publish(deploy.release, deploy.previous);
  }
}

function publishReleaseAndPages(target: string, rollback: string, record: (step: string, fields: Record<string, unknown>) => void): string {
  console.error("Publishing the GitHub release");
  const command = (args: string[], input?: string) => run("gh", args, input, args[0] === "release" ? BUILD_TRANSFER_TIMEOUT_MS : undefined);
  const tag = publishDeployRelease(target, rollback, command);
  record("github-release", { tag });
  const workflowRun = dispatchReleasePages(tag, command);
  record("release-pages", { tag, workflowRun });
  console.error("Waiting for release notes in workflow " + workflowRun);
  const watched = spawnSync("gh", ["run", "watch", workflowRun, "--repo", REPOSITORY], { stdio: ["ignore", 2, 2], env: cleanEnv, timeout: 20 * 60_000, windowsHide: true });
  if (watched.error) throw watched.error;
  // The watch only waits; a skipped run is judged from its conclusion and jobs.
  const outcome = releasePagesOutcome(workflowRun, run("gh", ["run", "view", workflowRun, "--repo", REPOSITORY, "--json", "conclusion,jobs"]));
  if (outcome === "off") console.error("Public downloads are off; no downloads page was published.");
  releaseHeldBuilds(target, rollback, command);
  return tag;
}

function publishOnly(digest: string, statePath: string, watchdog: WatchdogState,
  originalState: Buffer, reading: Record<string, unknown>): number {
  if (!readFileSync(statePath).equals(originalState)) throw new Error("Watchdog state changed during publication readback");
  const tag = retryDeployPublication(watchdog, digest, reading, (target, rollback) =>
    publishReleaseAndPages(target, rollback, (step, fields) => console.error(JSON.stringify({ step, digest, ...fields }))));
  console.log(JSON.stringify({ tag, digest }));
  return 0;
}

function readPublicationFacts(alias: string, watchdog: WatchdogState, digest: string, timeout?: number): Record<string, unknown> {
  if (watchdog.deploy?.mode !== "live" || watchdog.deploy.goDigest !== digest) {
    throw new Error("Publication requires the matching live deploy receipt and served build");
  }
  return hostJson(alias, "host-deploy-publication-readback", `${RUNNER_ROOT}\n${SERVED_BUILD}\n${hostReading(digest, ";served=$served")}`, timeout);
}

function deployArgs(args: string[]) {
  const options = readArgs(args);
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" }).replaceAll("-", "");
  return { ...options, targetStage: options.targetStage ?? `cairn-stage-${options.target.slice(0, 8)}-ci-${day}` };
}

/** Reads and parses `watchdog-before.json` from the sender run folder, verifying `go.json` matches `digest`. Never throws. */
export function readSenderFolder(senderFolder: string | undefined, digest: string): SenderFolderReading {
  if (senderFolder === undefined) return { ok: false, reason: "sender folder is missing from the installing record" };
  const goFile = join(senderFolder, "go.json"), beforeFile = join(senderFolder, "watchdog-before.json");
  if (!existsSync(goFile) || !existsSync(beforeFile)) {
    return { ok: false, reason: `sender folder ${senderFolder} is missing go.json or watchdog-before.json` };
  }
  try {
    if (sha256(readFileSync(goFile)) !== digest) return { ok: false, reason: `go.json in ${senderFolder} does not match ${digest}` };
    const beforeBytes = readFileSync(beforeFile);
    const parsed: unknown = JSON.parse(beforeBytes.toString("utf8"));
    const fields = record(parsed);
    if (fields === undefined || typeof fields.expected !== "string") {
      return { ok: false, reason: `watchdog-before.json in ${senderFolder} is not a watchdog state` };
    }
    return { ok: true, folder: senderFolder, beforeBytes, before: parsed as WatchdogState };
  } catch (error) {
    return { ok: false, reason: `cannot read sender folder ${senderFolder}: ${errorMessage(error)}` };
  }
}

function previousDeployFrom(sender: SenderFolderReading, deploy: WatchdogDeploy): WatchdogDeploy {
  if (sender.ok && sender.before.deploy !== null) return sender.before.deploy;
  return { release: deploy.previous, previous: deploy.previous, stage: deploy.previousStage, previousStage: deploy.previousStage, mode: "live" };
}

export type ApplySettlementContext = {
  statePath: string;
  deploy: WatchdogDeploy;
  digest: string;
  sender: SenderFolderReading;
  receipt?: unknown;
  retireGo?: () => void;
  announce?: (line: string) => void;
};

/**
 * The ONE place that carries out a settlement: moves the old go.json aside on the host first (when required),
 * then updates the watchdog record, then announces the sentence. A failed retire leaves the record untouched.
 */
export function applySettlement(decision: Settlement, ctx: ApplySettlementContext): { applied: boolean; liveRecord?: string | undefined; sentence: string } {
  const announce = ctx.announce ?? console.error;
  if (decision.retireGo) {
    try {
      if (ctx.retireGo === undefined) throw new Error("missing retire callback");
      ctx.retireGo();
    } catch (error) {
      if (error instanceof CommandLengthError) throw error;
      const line = `Could not move go.json aside for earlier update ${ctx.digest.slice(0, 12)}: ${errorMessage(error)}; watchdog record left untouched.`;
      announce(line);
      return { applied: false, sentence: line };
    }
  }
  let liveRecord: string | undefined;
  const plan: Plan = { watchdog: decision.record, exitCode: decision.exitCode };
  if (decision.record === "restore" || decision.record === "alert-only") {
    if (!ctx.sender.ok) {
      const line = `Cannot settle earlier update ${ctx.digest.slice(0, 12)}: ${ctx.sender.reason}. Restore or update ${ctx.statePath} before the next run.`;
      announce(line);
      return { applied: false, sentence: line };
    }
    applyWatchdogPlan(plan, {
      statePath: ctx.statePath, originalState: ctx.sender.beforeBytes, outcome: decision.outcome,
      target: ctx.deploy.release, digest: ctx.digest, folder: ctx.sender.folder, receipt: ctx.receipt, accessVerification: ctx.deploy.accessVerification,
    }, () => "");
  } else if (decision.record === "live") {
    liveRecord = applyWatchdogPlan(plan, {
      statePath: ctx.statePath, originalState: ctx.sender.ok ? ctx.sender.beforeBytes : Buffer.alloc(0),
      outcome: decision.outcome, target: ctx.deploy.release, digest: ctx.digest,
      folder: ctx.sender.ok ? ctx.sender.folder : "", receipt: ctx.receipt,
    }, () => watchdogRecord("live", ctx.deploy.release, basename(ctx.deploy.stage.replaceAll("\\", "/")), previousDeployFrom(ctx.sender, ctx.deploy), Date.now(), ctx.digest, undefined, ctx.deploy.accessVerification));
  }
  if (decision.sentence) announce(decision.sentence);
  return { applied: decision.record === "restore" || decision.record === "live" || decision.record === "alert-only", liveRecord, sentence: decision.sentence };
}

/** Checks an earlier installing record on the host, decides through settleUpdate, and carries it out through applySettlement. */
export function settleInstallingRecord(
  statePath: string,
  watchdogBytes: Buffer,
  mode: Go["mode"],
  runHost: (operation: string, script: string) => Record<string, unknown>,
  nowMs = Date.now(),
  announce: (line: string) => void = console.error,
): { watchdogBytes: Buffer; watchdog: WatchdogState; decision?: Settlement; applied: boolean } {
  const watchdog = JSON.parse(watchdogBytes.toString("utf8")) as WatchdogState;
  const deploy = watchdog.deploy;
  if (deploy?.mode !== "installing" || deploy.goDigest === undefined) return { watchdogBytes, watchdog, applied: false };
  const digest = deploy.goDigest;
  if (mode === "dry") {
    const decision = settleUpdate({ phase: "takeover", mode, deploy, host: { unread: true }, sender: { ok: false, reason: "dry run" }, nowMs });
    announce(decision.sentence);
    return { watchdogBytes, watchdog, decision, applied: false };
  }
  const began = Date.now();
  announce(`Checking earlier update ${digest.slice(0, 12)} on the host...`);
  let host: SettleUpdateInput["host"];
  try {
    const reading = runHost("host-deploy-late-receipt", adoptionScript(digest)) as HostSettlementReading;
    announce(`Checked earlier update ${digest.slice(0, 12)} (${String(Math.round((Date.now() - began) / 1000))} s)`);
    host = { unread: false, reading };
  } catch (error) {
    if (error instanceof CommandLengthError) throw error;
    host = { unread: true, error: errorMessage(error), seconds: Math.round((Date.now() - began) / 1000) };
  }
  const sender = readSenderFolder(deploy.senderFolder, digest);
  const decision = settleUpdate({ phase: "takeover", mode, deploy, host, sender, nowMs });
  const result = applySettlement(decision, {
    statePath, deploy, digest, sender, receipt: host.unread ? undefined : host.reading.receipt,
    retireGo: () => {
      const retireBegan = Date.now();
      announce(`Moving go.json aside for earlier update ${digest.slice(0, 12)}...`);
      runHost("host-deploy-late-retire", retireScript(digest));
      announce(`Moved go.json aside for earlier update ${digest.slice(0, 12)} (${String(Math.round((Date.now() - retireBegan) / 1000))} s)`);
    },
    announce,
  });
  if (!result.applied) return { watchdogBytes, watchdog, decision, applied: false };
  const updatedBytes = readFileSync(statePath);
  return { watchdogBytes: updatedBytes, watchdog: JSON.parse(updatedBytes.toString("utf8")) as WatchdogState, decision, applied: true };
}

export function readDeployRequest(args: string[], runHost?: (alias: string, operation: string, script: string) => Record<string, unknown>) {
  const request = args[0] === "--publish-only" ? readPublishOnlyArgs(args) : deployArgs(args);
  const statePath = readMachine(request.machinePath).stateFile;
  const current = readFileSync(statePath);
  const mode: Go["mode"] = "mode" in request ? request.mode : "run";
  const { watchdogBytes, watchdog } = runHost === undefined
    ? { watchdogBytes: current, watchdog: JSON.parse(current.toString("utf8")) as WatchdogState }
    : settleInstallingRecord(statePath, current, mode, (operation, script) => runHost(request.alias, operation, script));
  return { request, statePath, watchdogBytes, watchdog, live: requireLiveDeploy(statePath, watchdog) };
}

export function readDeployFacts(
  { target, asset, mode, track, folder, evidenceDirectory }: {
    target: string; asset: Asset; mode: Go["mode"]; track: Track; folder: string; evidenceDirectory?: string;
  },
  readHostFacts: () => Record<string, unknown>,
  api = gh,
) {
  const windows = readWindowsResult(target, api);
  const spawnEvidence = readSpawnEvidence(target, evidenceDirectory);
  const readings = { asset, windows, spawnEvidence: {
    path: spawnEvidence.path, verdict: spawnEvidenceProblem({ spawnEvidence, target, archiveSha256: asset.digest }) ?? "passed",
  } };
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  journal(folder, { step: "gate-readings", mode, track, target, ...readings });
  const before = Date.now();
  const facts = readHostFacts();
  const skewMs = Date.parse(String(facts.utc)) - (before + Date.now()) / 2;
  return { facts, skewMs, windows, spawnEvidence, readings };
}

function sendAndArm(folder: string, alias: string, goBytes: Buffer, digest: string, mode: Go["mode"],
  statePath: string, watchdogBytes: Buffer, armRecord: (at: number) => string): { earlyStep?: "staged" | "placed"; armedAt: number } {
  // The watchdog is armed only once the go file is on the host under its temp name, which nothing starts.
  journal(folder, { step: "send", digest });
  try { sendGo(alias, goBytes, digest); } catch (error) {
    journal(folder, { step: "send-failed", error: String(error) });
    return { earlyStep: "staged", armedAt: Date.now() };
  }
  const armedAt = Date.now();
  if (mode !== "run") return { armedAt };
  try {
    copyFileSync(statePath, join(folder, "watchdog-before.json"));
    journal(folder, { step: "arm", statePath, beforeSha256: sha256(watchdogBytes), goDigest: digest });
    replaceFile(statePath, armRecord(armedAt));
    return { armedAt };
  } catch (error) {
    journal(folder, { step: "arm-failed", error: String(error) });
    return { earlyStep: "placed", armedAt };
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args[0] === "--adopt-held") {
    const { digest, alias, machinePath } = readDigestArgs(args, "adopt-held");
    const statePath = readMachine(machinePath).stateFile;
    adoptHeld(statePath, readFileSync(statePath), digest, (operation, script) =>
      hostJson(alias, operation ?? "host-deploy-adopt-readback", script ?? adoptionScript(digest), PUBLICATION_READ_TIMEOUT_MS));
    console.log(JSON.stringify({ adopted: digest }));
    return 0;
  }
  const { request, statePath, watchdogBytes, watchdog, live } = readDeployRequest(args, (host, operation, script) =>
    hostJson(host, operation, script));
  if ("digest" in request) return publishOnly(request.digest, statePath, watchdog, watchdogBytes, readPublicationFacts(request.alias, watchdog, request.digest));
  const { target, mode, track, nodeId, alias, machinePath, targetStage } = request;
  const folder = join(homedir(), ".local", "state", "cairn", "host-deploy", `${new Date().toISOString().replaceAll(":", "")}-${target.slice(0, 8)}-${String(process.pid)}`);
  const writeGates = (fields: Record<string, unknown>): void => {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    journal(folder, { step: "gates", mode, track, target, ...fields });
  };
  const refuse = (found: string[]): number => {
    journal(folder, { step: "refused", by: "m5", problems: found });
    console.log(JSON.stringify({ outcome: "REFUSED", by: "m5", problems: found, journal: folder }));
    return settleUpdate({ phase: "unwind", mode, step: "not-started", m5Problems: found.length, deploy: { release: target, previous: live.release, stage: `${STAGE_ROOT_POSIX}/${targetStage}`, previousStage: live.stage, mode: "installing" }, host: { unread: true }, sender: { ok: true, folder, beforeBytes: watchdogBytes, before: watchdog }, nowMs: Date.now() }).exitCode;
  };
  const archive = readTargetArchive(target);
  if ("problem" in archive) {
    const problems = [archive.problem];
    writeGates({ problems });
    return refuse(problems);
  }
  const { asset } = archive;
  const script = factsScript(track, targetStage, target, live);
  const { facts, skewMs, windows, spawnEvidence, readings } = readDeployFacts({ target, asset, mode, track, folder },
    () => ({ ...hostJson(alias, "host-deploy-facts", script), ...hostJson(alias, "host-deploy-runner", runnerFactsScript()) }));
  const repoRunnerSha256 = runnerBundleHash();
  const startFiles = runnerFiles();
  const startFile = startFiles.find(({ name }) => name === "host-deploy-start.mts");
  const readerFile = startFiles.find(({ name }) => name === "host-deploy-pointer.mts");
  if (startFile === undefined || readerFile === undefined) throw new Error("Runner launcher files are missing");
  const expectedStart = { start: sha256(readFileSync(startFile.source)), reader: sha256(readFileSync(readerFile.source)) };
  const agents = track === "herdr" ? parseAgents(String(facts.agents)) : [];
  const { accessVerification } = facts;
  const gateFacts: GateFacts = {
    target, track, skewMs, agents, launcher: String(facts.launcher), served: typeof facts.served === "string" ? facts.served : undefined, watchdog, runnerState: String(facts.runnerState), runnerLimit: String(facts.runnerLimit), resumeState: String(facts.resumeState),
    checkConclusions: latestConclusion(JSON.parse(gh(`repos/${REPOSITORY}/commits/${target}/check-runs?check_name=${REQUIRED_CHECK}`)) as { check_runs: CheckRun[] }),
    compareStatus: String((JSON.parse(gh(`repos/${REPOSITORY}/compare/${target}...main`)) as { status: unknown }).status),
    processes: run("/bin/ps", ["-axo", "command="]).split("\n"),
    runnerSha256: installedRunnerHash(facts, expectedStart), recoveryRegistered: facts.recoveryRegistered === true, repoRunnerSha256, runnerAction: { execute: String(facts.execute), arguments: String(facts.arguments) },
    windows, spawnEvidence, archiveSha256: asset.digest, accessVerification,
  };
  const problems = [...gateProblems(gateFacts), ...watchdogProblems(machinePath, statePath, Date.now())];
  if (typeof facts.rollback !== "string") throw new Error("the rollback archive is missing on the host");
  const rollbackArchiveSha256 = facts.rollback;
  const toStage = stagePlan({ name: archiveName(target), sha256: asset.digest, host: facts.staged }, mode);
  problems.push(...toStage.problems);
  const gates = { ...readings, served: facts.served, staged: facts.staged, accessVerification };
  const makeGo = (now: number): Go => buildGo({ mode, track, nodeId, now, target, targetStage, digest: asset.digest, watchdog, rollbackArchiveSha256, agents,
    tasks: facts.tasks as Record<string, string>, runnerSha256: repoRunnerSha256, accessVerification: isDeployAccessVerification(accessVerification) ? accessVerification : undefined });
  const checkedAt = Date.now();
  const checked = preflight(mode, problems, makeGo(checkedAt), checkedAt);
  writeGates({ ...gates, problems: checked.problems });
  if (checked.refuse) return refuse(checked.problems);
  if (mode === "run") {
    try { holdBuild(target, (args) => run("gh", args)); } catch (error) { return refuse([errorMessage(error)]); }
  }
  if (mode === "run" && toStage.send) {
    journal(folder, { step: "stage", targetStage });
    stage(alias, asset, target, targetStage);
    const late = [...processProblems(run("/bin/ps", ["-axo", "command="]).split("\n")), ...watchdogProblems(machinePath, statePath, Date.now())];
    if (late.length > 0) return refuse(late);
  }
  // Built after staging, so its 10-minute window is not spent on the download; preflight already parsed one.
  const go = makeGo(Date.now());
  const goBytes = Buffer.from(`${JSON.stringify(go, null, 2)}\n`);
  const digest = sha256(goBytes);
  writeFileSync(join(folder, "go.json"), goBytes, { flag: "wx", mode: 0o600 });
  const record = (deployMode: "installing" | "live", at: number): string => watchdogRecord(deployMode, target, targetStage, live, at, digest, deployMode === "installing" ? folder : undefined, go.accessVerification);
  const deployInfo: WatchdogDeploy = { release: target, previous: live.release, stage: `${STAGE_ROOT_POSIX}/${targetStage}`, previousStage: live.stage, mode: "installing", goDigest: digest, senderFolder: folder, accessVerification: go.accessVerification };
  const senderInfo: SenderFolderReading = { ok: true, folder, beforeBytes: watchdogBytes, before: watchdog };
  const finish = async (step: Step, reading: Reading, outcome: string | undefined, receipt: unknown, retired: Retired): Promise<number> => {
    const decision = settleUpdate({
      phase: "unwind", mode, step, m5Problems: checked.problems.length, deploy: deployInfo,
      polledReceipt: receipt as { outcome?: unknown } | null | undefined,
      host: retired === undefined ? { unread: true } : { unread: false, reading: retired as HostSettlementReading },
      sender: senderInfo, nowMs: Date.now(),
    });
    const plan: Plan = { watchdog: decision.record, exitCode: decision.exitCode };
    journal(folder, { step: "unwind", reached: step, reading, outcome, plan, receipt, retired });
    const { liveRecord } = applySettlement(decision, { statePath, deploy: deployInfo, digest, sender: senderInfo, receipt, announce: console.error });
    const publication = await releasePublication(mode, plan.exitCode, outcome, () => {
      if (liveRecord === undefined) throw new Error("Publication requires the live watchdog record");
      const liveState = JSON.parse(liveRecord) as WatchdogState;
      console.error("Checking the live deploy before publication");
      return publishAfterReadback(liveState, digest, () => readPublicationFacts(alias, liveState, digest, PUBLICATION_READ_TIMEOUT_MS),
        () => delay(PUBLICATION_READ_INTERVAL_MS), (release, rollback) => {
          if (readFileSync(statePath, "utf8") !== liveRecord) throw new Error("Watchdog state changed during publication readback");
          return publishReleaseAndPages(release, rollback, (step, fields) => journal(folder, { step, ...fields }));
        });
    });
    if (publication) journal(folder, { step: "release-publication", ...publication });
    const cleanup = cleanOldStages({ mode, outcome, liveRecord, statePath },
      (cleanupScript, timeout) => hostJson(alias, "host-deploy-stage-cleanup", cleanupScript, timeout), console.error,
      (result) => journal(folder, { step: "stage-cleanup", result }));
    if (cleanup !== undefined) console.error(cleanup);
    console.log(JSON.stringify({ outcome: outcome ?? step, reading, m5Problems: checked.problems, receipt, watchdog: plan.watchdog, journal: folder, publication }));
    // Last, so the failed step is the line the operator is left looking at.
    if (publication && "error" in publication) {
      console.error(`Release publication failed: ${publication.error}. Retry with --publish-only ${digest}, the same --ssh-host and --watchdog.`);
    }
    return plan.exitCode;
  };
  const { earlyStep, armedAt } = sendAndArm(folder, alias, goBytes, digest, mode, statePath, watchdogBytes, (at) => record("installing", at));
  if (earlyStep !== undefined) return finish(earlyStep, "unread", undefined, undefined, undefined);
  journal(folder, { step: "publish", digest });
  let reached: Step = "armed";
  try {
    hostJson(alias, "host-deploy-publish", publishScript(digest));
    reached = "published";
  } catch (error) { journal(folder, { step: "publish-failed", error: String(error) }); }
  const { progress, poll } = await pollUntilDone(alias, digest, armedAt, reached);
  let retired: Retired;
  try { retired = hostJson(alias, "host-deploy-retire", retireScript(digest)); } catch (error) { journal(folder, { step: "retire-failed", error: String(error) }); }
  const settled = unwindFrom(progress, retired);
  return finish(settled.step, settled.reading, settled.outcome, retired?.receipt ?? poll?.receipt, retired);
}

/** Kept as an export because the tests import it; scripts/main-module.mts owns the check. */
export const isMainModule = (entryPath: string | undefined, moduleUrl: string): boolean => sharedIsMainModule(entryPath, moduleUrl);
if (isMainModule(process.argv[1], import.meta.url) && !existsSync("/bin/ps")) throw new Error("host-deploy-go runs on the M5");
if (isMainModule(process.argv[1], import.meta.url)) process.exitCode = await main();
