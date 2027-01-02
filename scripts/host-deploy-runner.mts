#!/usr/bin/env node
/**
 * The Windows host deploy runner (CAI-5655). Task Scheduler starts it by name as `Cairn-deploy-runner`, so the
 * only inputs are the go file the M5 published into the runner folder and the staged release. It and its journal module use
 * Node built-ins because it is installed outside every release and must survive a deploy or rollback.
 * Flow: read-only checks (REFUSED), the line after which a failure is FAILED, task stop, save of the host's state, install,
 * task start, receipt. The herdr track passes --restart-herdr and the cairn track checks that Herdr's process and panes
 * survive. A failure after the save puts the saved state back, starts the old release and writes
 * ROLLED-BACK; after a failed rollback it writes FAILED, and the watchdog only alerts. `register` installs and registers it,
 * with a second task that runs `resume` at sign-in and ends a restore that a restart of Windows cut off.
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, copyFileSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statfsSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { dirname, isAbsolute, join, sep, win32 } from "node:path";
import { backup as sqliteBackup, DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RUN_JOB_TYPE } from "./windows-run-job-type.mts";
import {
  isRunJournal, JOURNAL_REPLACE_DELAYS_MS, programRunProgress, readRunJournal, RUN_JOURNAL_FILENAME, saveRunJournal, showJournalAlive, writeRunJournalAtomically,
  type JournalEnd, type RunJournal,
} from "./run-journal.mts";

export { RUN_JOURNAL_FILENAME };
export const RUN_JOB_FILENAME = "windows-run-job-type.mts";
export const RUNNER_FILENAME = "host-deploy-runner.mts";

export const TASK_NAME = "Cairn-deploy-runner";
export const RESUME_TASK_NAME = "Cairn-deploy-resume";
/** A backup's task ends by itself, so an update neither stops it nor waits for it to run. Named in packages/host-service/src/backup-job.ts. */
export const BACKUP_TASK_PREFIX = "cairn.backup-";
/** The product owns these task prefixes; its time-limit check and uninstall plan would treat the runner as its own. */
export const PRODUCT_TASK_PREFIXES = ["cairn.", "cairn-corpus-sync-"];
const STAGE_ROOT = process.env.CAIRN_DEPLOY_STAGING_ROOT || "C:\\work";
const SYSTEM32 = "C:\\Windows\\System32";
const POWERSHELL = `${SYSTEM32}\\WindowsPowerShell\\v1.0\\powershell.exe`;
const CONHOST = `${SYSTEM32}\\conhost.exe`;
const GO_LIMIT_BYTES = 16_384;
const GO_VALIDITY_MS = 10 * 60_000;
const CLOCK_SKEW_MS = 30_000;
/** Without the time spent waiting for a review judge. The watchdog's window and the sender's poll derive from this. */
export const RUN_DEADLINE_MS = 14 * 60_000;
/** The same as judgeLeaseMilliseconds in packages/review-store/src/judge-owner.ts. */
const JUDGE_LEASE_MS = 3_600_000;
/** For all waits before the stop together: a little longer than one judge may take. */
export const JUDGE_WAIT_MS = JUDGE_LEASE_MS + 2 * 60_000;
export const ROLLBACK_JUDGE_WAIT_MS = 30_000;
export const JOURNAL_HEARTBEAT_MS = 30_000;
export const JOURNAL_DEAD_AFTER_MS = 2 * 60_000;
/** Room for the run and its longest wait, derived from the run deadline and judge wait. */
export const RECOVERY_INTERVAL_MS = 60_000;
// Match bootstrap-checkout's FIRST_ANSWER_CEILING_MS without importing it.
export const FIRST_ANSWER_CEILING_MS = 300_000;
export const CANARY_CEILING_MS = 60_000;
export const CANARY_ROLLBACK_RESERVE_MS = 180_000;
/** From the first stopped task to the end of the canary: about twice the slowest steps measured in real updates. */
export const SWITCH_MS = 300_000;
const CANARY_HERDR_READ_MS = 5_000;
const CANARY_RETRY_MS = 500;
/** A started host takes about 25 s until it serves, longer on a slow disk; a task counts as running long before. */
const SERVED_RETRY_MS = 1_000;
/** A task that is not Running by then never will be. */
const TASKS_RUNNING_MS = 60_000;
const LOOPBACK_READ_MS = 5_000;
/** The page is still served while it gets the message. */
const UPDATE_NOTICE_MS = 2_000;
const FACTS_READ_MS = 60_000;
const HERDR_JOB_READ_MS = 30_000;
const HERDR_LIST_MS = 20_000;
const TAR_LIST_MS = 120_000;
const TAR_EXTRACT_MS = 300_000;
const INSTALL_CHECK_MS = 180_000;
const TASK_EXPORT_MS = 30_000;
const RUNNING_TASKS_READ_MS = 30_000;
const STOP_TASKS_MS = 90_000;
const HOST_STATE_MS = 180_000;
const INSTALL_MS = 480_000;
const RESIDUAL_CHECK_MS = 30_000;
const START_TASKS_MS = 120_000;
const REVIEW_HISTORY_MS = 30_000;
export const HERDR_RESUME_CHECK_MS = 30_000;
export const HERDR_DRIFT_CHECK_MS = HERDR_JOB_READ_MS * 2 + HERDR_LIST_MS;
const PAGE_OFF_MS = 60_000;
export const FORWARD_RUN_MS = STOP_TASKS_MS * 2 + HOST_STATE_MS + INSTALL_MS + START_TASKS_MS + TASK_EXPORT_MS * 2 + FACTS_READ_MS;
export const CHECK_RUN_MS = REVIEW_HISTORY_MS + CANARY_CEILING_MS + HERDR_DRIFT_CHECK_MS;
const herdrCheckLimit = (herdrTrack: boolean): number => herdrTrack ? HERDR_RESUME_CHECK_MS : HERDR_DRIFT_CHECK_MS;
const checkRunLimit = (herdrTrack: boolean): number => REVIEW_HISTORY_MS + CANARY_CEILING_MS + herdrCheckLimit(herdrTrack);
const ROLLBACK_HERDR_MS = FACTS_READ_MS + HERDR_RESUME_CHECK_MS + (HERDR_JOB_READ_MS + HERDR_LIST_MS) * 4;
const ROLLBACK_PASS_MS = PAGE_OFF_MS + ROLLBACK_JUDGE_WAIT_MS + STOP_TASKS_MS * 2 + HOST_STATE_MS * 2 + START_TASKS_MS + ROLLBACK_HERDR_MS;
export const ROLLBACK_RUN_MS = ROLLBACK_PASS_MS * 2;
export const UPDATE_RUN_MS = RUN_DEADLINE_MS + FORWARD_RUN_MS + CHECK_RUN_MS + ROLLBACK_RUN_MS;
export const RUN_TASK_MINUTES = Math.ceil((UPDATE_RUN_MS + JUDGE_WAIT_MS + JOURNAL_DEAD_AFTER_MS * 2) / 60_000);
export const RESUME_TASK_MINUTES = Math.ceil((ROLLBACK_RUN_MS + JOURNAL_DEAD_AFTER_MS * 2) / 60_000);
export const CLAIMS_DIR = "claims";
export const RUNS_DIR = "runs";
export const JOURNAL_FILE = "journal.json";
export const STOPPED_SUFFIX = ".stopped.json";
const CANARY_KIND = "claude";
// Match the connector's LANE_CANARY_NAME and LANE_CANARY_FOLDER without importing the candidate.
const CANARY_NAME = "cairn-lane-canary";
const DISK_MARGIN_BYTES = 2 * 1024 ** 3;
const SYSTEM_SID = "S-1-5-18";

const SHA = /^[0-9a-f]{40}$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const LABEL = /^[A-Za-z0-9._:-]{1,64}$/u;
const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/u;
export const STAGE = /^cairn-stage-([0-9a-f]{8})-[A-Za-z0-9-]{1,32}$/u;
const PRODUCT_TASK = /^cairn\.[a-z0-9-]{1,32}$/u;
/** The managed Herdr under %LOCALAPPDATA%\Cairn\tools; a test keeps it equal to the product's MANAGED_HERDR_DIRECTORY. */
export const MANAGED_HERDR_DIRECTORY = "herdr-0.9.5";
const LITERAL = "'((?:[^']|'')*)'";
/** What `cairn host-state restore` prints when Herdr must restart; a test keeps it equal to the product's line. */
export const HERDR_WENT_BACK = "Herdr's task went back. Restart it.";

export class Refused extends Error {}
type Release = { sha: string; stage: string; archiveSha256: string };
export type Allowed = { name: string | null; pane: string; session_id: string };
export type Track = "cairn" | "herdr";
export type DeployAccessVerification = "on" | "local";
export function isDeployAccessVerification(value: unknown): value is DeployAccessVerification {
  return value === "on" || value === "local";
}
export function matchesAccessVerification(before: unknown, after: unknown): boolean {
  return isDeployAccessVerification(after) && after === (before === undefined ? "on" : before);
}
export const SIGN_IN_MODE = "Sign-in mode";
export const hasReadSignInMode = (value: unknown): value is DeployAccessVerification | "off" => isDeployAccessVerification(value) || value === "off";
export function signInModeProblem(before: unknown, after: unknown): string | undefined {
  if (!hasReadSignInMode(after)) return `${SIGN_IN_MODE} could not be read`;
  if (matchesAccessVerification(before, after)) return undefined;
  const recorded = before === undefined ? "on" : typeof before === "string" ? before : "unreadable";
  return `${SIGN_IN_MODE} mismatch (recorded ${recorded}, read ${after})`;
}
export type Go = {
  mode: "dry" | "run"; nodeId: string; issuedAt: string; notAfter: string; target: Release; rollback: Release;
  allow: Allowed[]; expectedTasks: string[]; runnerSha256: string; track: Track; accessVerification?: DeployAccessVerification | undefined;
};
export type Agent = { name: string | null; pane: string; sessionId: string | undefined; status: string; terminalId: string | undefined };
/** Cairn's Herdr process and its panes at one moment; `createdAt` is the process CreationDate in UTC. */
type PaneTerminal = { pane: string; terminalId: string };
export type HerdrSnapshot = { pid: number; createdAt: string; agents: Agent[]; panes?: PaneTerminal[] };
export type HerdrRead = HerdrSnapshot | { error: string };
export type HostFacts = {
  session: number; elevated: boolean; userSid: string; taskUserSid: string; ancestors: string[];
  tasks: Record<string, string>; installers: number; privateAcl: { protected: boolean; sids: string[] };
};
export type Paths = ReturnType<typeof runnerPaths>;

function runnerPaths(profile: string) {
  const root = win32.join(profile, ".local", "cairn-deploy-runner");
  const owned = win32.join(root, "private");
  return { profile, root, runner: win32.join(root, RUNNER_FILENAME), go: win32.join(root, "go.json"), claims: win32.join(root, "claims"), receipts: { run: win32.join(root, "receipts"), dry: win32.join(root, "receipts-dry") }, owned };
}

function object(value: unknown, keys: string[], where: string, optional: string[] = []): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Refused(`${where} must be an object`);
  const unknown = Object.keys(value).filter((key) => !keys.includes(key) && !optional.includes(key));
  const missing = keys.filter((key) => !Object.hasOwn(value, key));
  if (unknown.length + missing.length > 0) throw new Refused(`${where}: unknown keys [${unknown.join(",")}], missing keys [${missing.join(",")}]`);
  return value as Record<string, unknown>;
}

function text(value: unknown, pattern: RegExp, where: string): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new Refused(`${where} is malformed`);
  return value;
}

function list<T>(value: unknown, most: number, where: string, item: (entry: unknown, at: string) => T): T[] {
  if (!Array.isArray(value) || value.length > most) throw new Refused(`${where} must be a list of at most ${String(most)}`);
  return value.map((entry, index) => item(entry, `${where}[${String(index)}]`));
}

function release(value: unknown, where: string): Release {
  const fields = object(value, ["sha", "stage", "archiveSha256"], where);
  const sha = text(fields.sha, SHA, `${where}.sha`);
  const stage = text(fields.stage, STAGE, `${where}.stage`);
  if (STAGE.exec(stage)?.[1] !== sha.slice(0, 8)) throw new Refused(`${where}.stage does not name ${where}.sha`);
  return { sha, stage, archiveSha256: text(fields.archiveSha256, DIGEST, `${where}.archiveSha256`) };
}

/** Parses the go file strictly. Every problem is a refusal, and `track` has no default. */
export function parseGo(bytes: Buffer, now: number): Go {
  if (bytes.length > GO_LIMIT_BYTES) throw new Refused("go file is too large");
  let raw: unknown;
  try { raw = JSON.parse(bytes.toString("utf8")); } catch { throw new Refused("go file is not JSON"); }
  if (typeof raw === "object" && raw !== null && Object.hasOwn(raw, "herdr")) throw new Refused(`go.herdr is no longer read; the go file must name "track": "cairn" or "herdr"`);
  const fields = object(raw, ["mode", "nodeId", "issuedAt", "notAfter", "target", "rollback", "allow", "expectedTasks", "runnerSha256", "track"], "go", ["accessVerification"]);
  const { accessVerification } = fields;
  if (accessVerification !== undefined && !isDeployAccessVerification(accessVerification)) throw new Refused("go.accessVerification must be on or local");
  if (fields.track !== "cairn" && fields.track !== "herdr") throw new Refused("go.track must be cairn or herdr");
  if (fields.mode !== "dry" && fields.mode !== "run") throw new Refused("go.mode must be dry or run");
  const issuedAt = Date.parse(text(fields.issuedAt, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/u, "go.issuedAt"));
  const notAfter = Date.parse(text(fields.notAfter, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/u, "go.notAfter"));
  if (!(notAfter > issuedAt && notAfter - issuedAt <= GO_VALIDITY_MS)) throw new Refused("go validity window is wrong");
  if (now < issuedAt - CLOCK_SKEW_MS || now > notAfter) throw new Refused("go file is not valid now");
  const target = release(fields.target, "go.target");
  const pinned = release(fields.rollback, "go.rollback");
  if (target.stage === pinned.stage) throw new Refused("target stage is the rollback stage");
  const allow = list(fields.allow, 32, "go.allow", (entry, at) => {
    const agent = object(entry, ["name", "pane", "session_id"], at);
    return { name: agent.name === null ? null : text(agent.name, LABEL, `${at}.name`), pane: text(agent.pane, LABEL, `${at}.pane`), session_id: text(agent.session_id, SESSION_ID, `${at}.session_id`) };
  });
  const expectedTasks = readExpectedTasks(fields.expectedTasks);
  return {
    mode: fields.mode, nodeId: text(fields.nodeId, LABEL, "go.nodeId"), issuedAt: fields.issuedAt as string, notAfter: fields.notAfter as string, target,
    rollback: pinned, allow, expectedTasks, runnerSha256: text(fields.runnerSha256, DIGEST, "go.runnerSha256"), track: fields.track,
    ...(accessVerification === undefined ? {} : { accessVerification }),
  };
}

function readExpectedTasks(value: unknown): string[] {
  const tasks = list(value, 16, "go.expectedTasks", (entry, at) => text(entry, PRODUCT_TASK, at)).filter((name) => !name.startsWith(BACKUP_TASK_PREFIX));
  if (!tasks.includes("cairn.herdr")) throw new Refused("go.expectedTasks must include cairn.herdr");
  return tasks;
}

/** Process, token and task checks over facts read from Windows. Returns every problem, not only the first. */
export function hostProblems(go: Go, facts: HostFacts): string[] {
  const problems: string[] = [];
  if (!(facts.session > 0)) problems.push(`runner is in session ${String(facts.session)}, not a logged-on session`);
  if (facts.elevated) problems.push("runner token is elevated");
  if (facts.userSid !== facts.taskUserSid) problems.push("runner is not running as the task's user");
  // `ancestors` is nearest first. A pane agent's chain also reaches the task host's svchost further up, so only the direct parents count.
  if (facts.ancestors[0]?.toLowerCase() !== "conhost.exe" || facts.ancestors[1]?.toLowerCase() !== "svchost.exe") problems.push("runner was not started by Task Scheduler through conhost");
  if (facts.installers > 0) problems.push("an install is already running");
  for (const name of go.expectedTasks) if (facts.tasks[name] === undefined) problems.push(`task ${name} is missing`);
  if (facts.tasks["cairn.herdr"] !== "Running") problems.push("cairn.herdr is not Running");
  if (!facts.privateAcl.protected || facts.privateAcl.sids.some((sid) => sid !== facts.userSid && sid !== SYSTEM_SID)) problems.push("private folder is not owner-only");
  return problems;
}

/** Every agent on Cairn's Herdr must be in the go file, by name (null when unnamed), pane and session, and be idle or done. */
export function agentProblems(allow: Allowed[], agents: Agent[]): string[] {
  return agents.flatMap((agent) => {
    const named = allow.some((entry) => entry.name === agent.name && entry.pane === agent.pane && entry.session_id === agent.sessionId);
    if (!named) return [`agent ${agent.name ?? "unnamed"} on ${agent.pane} is not allowed`];
    return agent.status === "idle" || agent.status === "done" ? [] : [`agent ${agent.name ?? "unnamed"} on ${agent.pane} is ${agent.status}`];
  });
}

type AgentRow = { name?: unknown; pane_id?: unknown; agent_status?: unknown; agent_session?: { value?: unknown } | null; terminal_id?: unknown } | null;

/** Every row needs a pane id, not a name, and no pane id may repeat; an empty list is a valid reading. */
export function parseAgents(output: string): Agent[] {
  let listing: { result?: { agents?: unknown } } | null;
  try { listing = JSON.parse(output) as typeof listing; } catch { throw new Refused("Herdr agent list is not JSON"); }
  const rows = listing?.result?.agents;
  if (!Array.isArray(rows)) throw new Refused("Herdr agent list is unreadable");
  const panes = new Set<string>();
  return (rows as AgentRow[]).map((entry, index) => {
    if (typeof entry?.pane_id !== "string") throw new Refused(`Herdr agent row ${String(index)} has no pane id`);
    const name = entry.name ?? null;
    if (name !== null && typeof name !== "string") throw new Refused(`Herdr agent row ${String(index)} has an unreadable name`);
    if (panes.has(entry.pane_id)) throw new Refused(`Herdr agent list names pane ${entry.pane_id} twice`);
    panes.add(entry.pane_id);
    return {
      name, pane: entry.pane_id, status: String(entry.agent_status),
      sessionId: typeof entry.agent_session?.value === "string" ? entry.agent_session.value : undefined,
      terminalId: typeof entry.terminal_id === "string" ? entry.terminal_id : undefined,
    };
  });
}

/** Reads the direct launcher so the runner can identify Herdr itself. */
export function herdrFromLauncher(launcher: string): { herdr: string; socket: string; programArguments: string[] } {
  const value = (pattern: string, what: string): string | undefined => {
    const found = [...launcher.matchAll(new RegExp(pattern, "gmu"))].map((match) => match[1]!.replaceAll("''", "'"));
    if (found.length > 1) throw new Refused(`cairn.herdr launcher names ${what} more than once`);
    return found[0];
  };
  if (value(`'--herdr', ${LITERAL}`, "--herdr") !== undefined || value(`'--socket-path', ${LITERAL}`, "--socket-path") !== undefined) {
    throw new Refused("Legacy Herdr start guard. Close its lanes and stop Herdr before running cairn install --role host --restart-herdr.");
  }
  const herdr = value(`^\\$program = ${LITERAL}\r?$`, "$program");
  const socket = value(`^\\$env:HERDR_SOCKET_PATH = ${LITERAL}\r?$`, "HERDR_SOCKET_PATH");
  if (herdr === undefined || socket === undefined) throw new Refused("cairn.herdr launcher has no Herdr program or socket");
  if (!/\\herdr\.exe$/iu.test(herdr)) throw new Refused("cairn.herdr launcher does not run herdr.exe");
  const programArguments = launcherArguments(launcher);
  if (programArguments === undefined) throw new Refused("cairn.herdr launcher has no readable $programArguments line");
  return { herdr, socket, programArguments };
}

/** The `$programArguments` line as the product's quote() writes it, or undefined when it is missing, repeated or malformed. */
function launcherArguments(launcher: string): string[] | undefined {
  const lines = launcher.split(/\r?\n/u).filter((line) => line.startsWith("$programArguments = @("));
  if (lines.length !== 1 || !lines[0]!.endsWith(")")) return undefined;
  const body = lines[0]!.slice("$programArguments = @(".length, -1);
  const values = [...body.matchAll(new RegExp(LITERAL, "gu"))].map((match) => match[1]!.replaceAll("''", "'"));
  return `$programArguments = @(${values.map((value) => `'${value.replaceAll("'", "''")}'`).join(", ")})` === lines[0] ? values : undefined;
}

/** What the go file's track changes; everything else in a deploy is the same on both tracks. */
export type TrackPlan = { installFlags: string[]; agentGate: boolean; driftCheck: boolean };

export function trackPlan(go: Pick<Go, "track">): TrackPlan {
  const herdr = go.track === "herdr";
  return { installFlags: herdr ? ["--restart-herdr"] : [], agentGate: herdr, driftCheck: !herdr };
}

/** One job member as the identity script describes it. */
export type JobMember = { pid: number; parentPid: number; executablePath: string; commandLine: string; createdAt: string };

/**
 * Finds Cairn's Herdr among the job's members: listed in both job reads, described, and the only one running the
 * launcher's program with exactly its arguments. Zero or several matches, or a read that does not parse, refuse.
 */
export function herdrIdentity(reading: unknown, expected: { program: string; arguments: string[] }): { pid: number; createdAt: string } {
  const answer = reading as { job?: unknown; first?: unknown; second?: unknown; processes?: unknown } | null;
  if (answer?.job === "absent") throw new Refused("Herdr identity: the cairn.herdr job does not exist (0 members)");
  const ids = (value: unknown): value is number[] => Array.isArray(value) && value.every((entry) => Number.isSafeInteger(entry));
  if (answer?.job !== "present" || !ids(answer.first) || !ids(answer.second) || !Array.isArray(answer.processes)) throw new Refused("Herdr identity: the job read did not parse");
  const described = answer.processes as Partial<JobMember>[];
  if (!described.every((member) => Number.isSafeInteger(member.pid) && typeof member.executablePath === "string" && typeof member.commandLine === "string" && typeof member.createdAt === "string")) {
    throw new Refused("Herdr identity: a job member's description did not parse");
  }
  const second = new Set(answer.second);
  const members = [...new Set(answer.first.filter((pid) => second.has(pid)))];
  const byPid = new Map((described as JobMember[]).map((member) => [member.pid, member]));
  const undescribed = members.filter((pid) => !byPid.has(pid)).length;
  if (undescribed > 0) throw new Refused(`Herdr identity: the job read left ${String(undescribed)} of its ${String(members.length)} members undescribed`);
  const inJob = members.map((pid) => byPid.get(pid)!);
  // PowerShell writes a null ExecutablePath or CommandLine as "", which is unreadable, never a non-match.
  const unreadable = inJob.filter((member) => member.executablePath === "" || member.commandLine === "");
  const matches = inJob.filter((member) => !unreadable.includes(member) && samePath(member.executablePath, expected.program)
    && sameArguments(windowsArguments(member.commandLine).slice(1), expected.arguments));
  const seen = inJob.filter((member) => HERDR_NAME.test(member.executablePath)).length;
  const counts = `${String(seen)} herdr.exe seen, ${String(inJob.length)} in the job, ${String(unreadable.length)} with an unreadable path or command line`;
  if (unreadable.some((member) => couldBeHerdr(member, expected.program))) throw new Refused(`Herdr identity: a job member that could be the Herdr server is unreadable (${counts})`);
  if (matches.length !== 1) throw new Refused(`Herdr identity: ${String(matches.length)} job members run the launcher's Herdr with its arguments, not 1 (${counts})`);
  if (matches[0]!.createdAt.length === 0) throw new Refused("Herdr identity: the Herdr process has no CreationDate");
  return { pid: matches[0]!.pid, createdAt: matches[0]!.createdAt };
}

const HERDR_NAME = /(?:^|[\\/])herdr(?:\.exe)?$/iu;

/** An unreadable member is ruled out only when what can be read names another program. */
function couldBeHerdr(member: JobMember, program: string): boolean {
  if (member.executablePath !== "") return samePath(member.executablePath, program);
  const named = windowsArguments(member.commandLine)[0] ?? "";
  return member.commandLine === "" || samePath(named, program) || HERDR_NAME.test(named);
}

const samePath = (left: string, right: string): boolean => left.replaceAll("/", "\\").toUpperCase() === right.replaceAll("/", "\\").toUpperCase();
const sameArguments = (actual: string[], expected: string[]): boolean => actual.length === expected.length && actual.every((argument, index) => argument === expected[index]);

/**
 * Splits a command line as CommandLineToArgvW does. A copy of windowsCommandLineArguments in
 * packages/host-service/src/windows-job.ts, which a test keeps equal, since the runner imports only Node built-ins.
 */
export function windowsArguments(commandLine: string): string[] {
  if (commandLine === "") return [];
  const [first, afterFirst] = firstWord(commandLine);
  const parts = [first];
  let position = skipBlanks(commandLine, afterFirst);
  while (position < commandLine.length) {
    const [argument, after] = nextArgument(commandLine, position);
    parts.push(argument);
    position = skipBlanks(commandLine, after);
  }
  return parts;
}

function firstWord(commandLine: string): [string, number] {
  if (commandLine.startsWith('"')) {
    const closing = commandLine.indexOf('"', 1);
    return closing === -1 ? [commandLine.slice(1), commandLine.length] : [commandLine.slice(1, closing), closing + 1];
  }
  const end = commandLine.search(/[ \t]/u);
  return end === -1 ? [commandLine, commandLine.length] : [commandLine.slice(0, end), end];
}

const isBlank = (character: string | undefined): boolean => character === " " || character === "\t";

function skipBlanks(commandLine: string, start: number): number {
  let position = start;
  while (isBlank(commandLine[position])) position += 1;
  return position;
}

function nextArgument(commandLine: string, start: number): [string, number] {
  let argument = "";
  let quoted = false;
  let position = start;
  while (position < commandLine.length && (quoted || !isBlank(commandLine[position]))) {
    const backslashes = commandLine.slice(position).search(/[^\\]/u);
    const count = backslashes === -1 ? commandLine.length - position : backslashes;
    position += count;
    if (commandLine[position] !== '"') {
      argument += count > 0 ? "\\".repeat(count) : commandLine[position];
      if (count === 0) position += 1;
      continue;
    }
    argument += "\\".repeat(Math.floor(count / 2)) + (count % 2 === 1 ? '"' : "");
    if (count % 2 === 0) quoted = !quoted;
    position += 1;
  }
  return [argument, position];
}

/**
 * What changed in Herdr across the switch. A changed process, an unreadable after-read, or a pane that was there before
 * and is gone after fails; new panes, status changes and name or session changes are expected with no idle gate.
 */
export function herdrDrift(before: HerdrSnapshot, after: HerdrRead): { failures: string[]; changes: string[] } {
  if ("error" in after) return { failures: [`Herdr after the switch is unreadable: ${after.error}`], changes: [] };
  const failures: string[] = [];
  if (after.pid !== before.pid) failures.push(`Herdr PID changed ${String(before.pid)} -> ${String(after.pid)}`);
  else if (after.createdAt !== before.createdAt) failures.push(`Herdr CreationDate changed ${before.createdAt} -> ${after.createdAt}`);
  const changes: string[] = [];
  for (const pane of before.agents) {
    const now = after.agents.find((agent) => agent.pane === pane.pane && (pane.terminalId === undefined || agent.terminalId === pane.terminalId));
    if (now === undefined) { failures.push(`pane ${pane.pane} (${pane.name ?? "unnamed"}) is gone after the switch`); continue; }
    if (now.status !== pane.status) changes.push(`pane ${pane.pane} status ${pane.status} -> ${now.status}`);
    if (now.name !== pane.name) changes.push(`pane ${pane.pane} name ${pane.name ?? "unnamed"} -> ${now.name ?? "unnamed"}`);
    if (now.sessionId !== pane.sessionId) changes.push(`pane ${pane.pane} session ${pane.sessionId ?? "none"} -> ${now.sessionId ?? "none"}`);
  }
  for (const agent of after.agents) if (!before.agents.some((pane) => pane.pane === agent.pane)) changes.push(`new pane ${agent.pane} (${agent.name ?? "unnamed"})`);
  return { failures, changes };
}

/** Exits 3 and 4 come after install wrote the host, so they are failures past the line; a test keeps them equal to installCommandResult. */
export function installExitReason(code: number | null): string {
  if (code === 3) return "install exited 3 (installed, but notifications are unconfirmed)";
  if (code === 4) return "install exited 4 (installed, but corpus registration failed)";
  return `install exited ${String(code)}`;
}

/** The line install writes for a plan that would restart Herdr; tests keep it equal to HERDR_CONSENT_CODE and codedReason. */
export const INSTALL_REFUSAL = /^herdr-change-needs-herdr-track \(([a-z-]+)\): .*$/mu;
/** What `cairn install --role host` exits when a host input changed after `--check` or the comparison could not be completed; a test keeps it equal to HOST_STATE_CHANGED_EXIT_CODE. */
export const HOST_STATE_CHANGED_EXIT_CODE = 6;
// The standalone runner mirrors these CLI values. The runner test checks both copies.
export const HOST_STATE_RESTORE_WAIT_EXIT_CODE = 7;
export const HOST_STATE_RESTORE_READY = "Host-state restore can begin";
const LEGACY_RESTORE_USAGE = "cairn host-state restore <saved folder> [--replace-changed]";
const RESTORE_CHECK_USAGE = "cairn host-state check-restore <saved folder>";
/** The line install writes for exit 6 when inputs changed; a test keeps it equal to HOST_STATE_CHANGED_CODE. */
export const HOST_STATE_CHANGED_REFUSAL = /^host-state-changed \(([a-z0-9,-]+)\): .*$/mu;
/** The line install writes for exit 6 when the comparison itself failed; a test keeps it equal to HOST_STATE_UNVERIFIED_CODE. */
export const HOST_STATE_UNVERIFIED_REFUSAL = /^host-state-unverified: .*$/mu;
/** The single tagged line `--check` writes on piped stdout; a test keeps it equal to HOST_CHECK_PLAN_PREFIX. */
export const HOST_CHECK_PLAN_PREFIX = "[host-check-plan] ";
export const KEEP_RUNNING_ALLOWED = ["cairn.tunnel", "cairn.relay"] as const;

export function installRefusal(stderr: string): { code: string; cause: string; line: string } | undefined {
  const found = INSTALL_REFUSAL.exec(stderr);
  return found === null ? undefined : { code: "herdr-change-needs-herdr-track", cause: found[1]!, line: found[0].replace(/\r$/u, "") };
}

export function hostStateChangedRefusal(stderr: string): { code: "host-state-changed"; inputs: string[]; line: string } | undefined {
  const found = HOST_STATE_CHANGED_REFUSAL.exec(stderr);
  return found === null ? undefined : { code: "host-state-changed", inputs: found[1]!.split(",").filter(Boolean), line: found[0].replace(/\r$/u, "") };
}

export function hostStateUnverifiedRefusal(stderr: string): { code: "host-state-unverified"; line: string } | undefined {
  const found = HOST_STATE_UNVERIFIED_REFUSAL.exec(stderr);
  return found === null ? undefined : { code: "host-state-unverified", line: found[0].replace(/\r$/u, "") };
}

function readHostCheckPlan(stdout: string): { keepRunning: string[]; warning?: string } {
  const lines = stdout.split(/\r?\n/u).filter((line) => line.startsWith(HOST_CHECK_PLAN_PREFIX));
  if (lines.length === 0) return { keepRunning: [] };
  if (lines.length > 1) return { keepRunning: [], warning: "multiple host check plan lines" };
  let parsed: unknown;
  try { parsed = JSON.parse(lines[0]!.slice(HOST_CHECK_PLAN_PREFIX.length)); }
  catch (error) { return { keepRunning: [], warning: `unreadable host check plan: ${message(error)}` }; }
  if (!isRecord(parsed)) return { keepRunning: [], warning: "invalid host check plan shape" };
  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== "keepRunning" || !Array.isArray(parsed.keepRunning)) {
    return { keepRunning: [], warning: "invalid host check plan shape" };
  }
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const entry of parsed.keepRunning) {
    if (typeof entry !== "string" || !(KEEP_RUNNING_ALLOWED as readonly string[]).includes(entry) || seen.has(entry)) {
      return { keepRunning: [], warning: "host check plan names an unexpected or duplicate service" };
    }
    seen.add(entry);
    kept.push(entry);
  }
  return { keepRunning: kept };
}

/**
 * Only tunnel and relay named as unchanged by one readable plan line stay running.
 * Missing, doubled, extra-keyed or unexpected service names fall back to stopping everything.
 */
export function parseHostCheckPlan(stdout: string): string[] {
  return readHostCheckPlan(stdout).keepRunning;
}

/** The target's install must take the consent flag, or the herdr track could not restart Herdr and the cairn track could not be refused. */
export function consentProblem(help: { code: number | null; stdout: string }): string | undefined {
  return help.code === 0 && help.stdout.includes("--restart-herdr") ? undefined : "target installer does not take --restart-herdr";
}

const installCheckListed = (help: { stdout: string }): boolean =>
  help.stdout.split(/\r?\n/u).some(line => /^\s*cairn install --role host\b/u.test(line) && /(?:\s|\[)--check(?:\s|\]|$)/u.test(line));

const writeHostStateListed = (help: { stdout: string }): boolean =>
  help.stdout.split(/\r?\n/u).some(line => /^\s*cairn install --role host\b/u.test(line) && /(?:\s|\[)--write-host-state(?:\s|\]|=|$)/u.test(line));

function installCheckProblem(help: { stdout: string }, mode: Go["mode"], recoverable = false): string | undefined {
  if (recoverable && mode === "run" && !["--update-hold", "--from-update-hold"].every((flag) => help.stdout.includes(flag))) return "target needs both update hold flags";
  if (!installCheckListed(help)) return "target installer does not take --check";
  if (mode === "run" && !writeHostStateListed(help)) return "target installer does not take --write-host-state";
  return undefined;
}

/** The runner saves the host's state and puts it back with the target's own commands. */
export function storeCommandProblem(help: { code: number | null; stdout: string }, recoverable = false): string | undefined {
  if (recoverable && !/^\s*cairn host-state save .*\[--for-update\]/mu.test(help.stdout)) return "target cannot save state for update recovery";
  const listed = ["cairn host-state save <", "cairn host-state restore <"].every((line) => help.stdout.includes(line));
  if (help.code !== 0 || !listed) return "target cannot save and restore the host's state";
  const lines = help.stdout.split(/\r?\n/u).map(line => line.trim());
  const canaryHelp = lines.find(line => line.startsWith("cairn lane canary "));
  if (canaryHelp === undefined) return "target lacks lane canary";
  if (!/(?:\s|\[)--deadline-at(?=\s|=|\]|$)/u.test(canaryHelp)) return "target lacks canary deadline";
  return undefined;
}

/**
 * Archive entries must all sit under `cairn-<sha>/` and be files, folders or hard links to a file listed earlier
 * in the same archive (CI packs `packages/mcp/dist/server.mjs` that way). `names` is `tar -tf` (exact names) and
 * `verbose` is `tar -tvf` of the same archive, read line by line for each entry's type and link target.
 */
export function archiveProblems(names: string, verbose: string, sha: string): string[] {
  const prefix = `cairn-${sha}/`;
  const lines = (output: string): string[] => output.split(/\r?\n/u).filter((line) => line.length > 0);
  const listing = lines(verbose);
  const entries = lines(names);
  if (entries.length !== listing.length) return ["archive listings disagree"];
  const files = new Set<string>();
  return entries.flatMap((name, index) => {
    const kind = listing[index]?.[0];
    let target: string | undefined;
    if (kind === "h") {
      const marker = `${name} link to `;
      const at = listing[index]?.indexOf(marker) ?? -1;
      target = at < 0 ? undefined : listing[index]?.slice(at + marker.length);
    } else if (kind !== "-" && kind !== "d") return [`archive entry ${name} is a link or device`];
    if (!name.startsWith(prefix) || name.split("/").includes("..")) return [`archive entry ${name} is outside ${prefix}`];
    if (kind === "h" && (target === undefined || !files.has(target))) return [`archive entry ${name} is a link to ${target ?? "an unreadable target"}, not to a file listed before it`];
    if (kind === "-") files.add(name);
    return [];
  });
}

/** Reads the archive once and returns those bytes only if they hash to the pin, so later steps use what was checked. */
export function verifiedArchive(path: string, expected: string): Buffer {
  const bytes = readFileSync(path);
  if (sha256(bytes) !== expected) throw new Refused("target archive does not match the go file");
  return bytes;
}

/** A release folder that already exists could hold a planted tree beside an intact archive, so it refuses. */
export function freshReleaseFolder(path: string): string {
  if (existsSync(path)) throw new Refused(`target release folder already exists: ${path}`);
  return path;
}

/** The host install record, in the state folder the install and the store read use. */
export function installRecordFile(profile: string, stateHome: string | undefined): string {
  return win32.join(stateHome !== undefined && win32.isAbsolute(stateHome) ? stateHome : win32.join(profile, ".local", "state"), "cairn", "install-record.json");
}

/**
 * Whether `record` names the release folder in any string at any depth, as a whole path component under any spelling
 * of the releases path (a realpath, another drive letter). Over-reporting only refuses a deploy.
 */
function recordNames(record: unknown, release: string): boolean {
  const needle = win32.basename(win32.normalize(release).replace(/\\$/u, "")).toLowerCase();
  const names = (value: string): boolean => {
    const haystack = value.replaceAll("/", "\\").toLowerCase();
    for (let index = haystack.indexOf(needle); index !== -1; index = haystack.indexOf(needle, index + 1)) {
      if ((index === 0 || haystack[index - 1] === "\\") && !/[a-z0-9._-]/u.test(haystack[index + needle.length] ?? "")) return true;
    }
    return false;
  };
  const visit = (value: unknown): boolean => typeof value === "string" ? names(value)
    : typeof value === "object" && value !== null && Object.values(value).some(visit);
  return visit(record);
}

/**
 * Why the host may still run or roll back to an existing release folder: `current` names it, it is the go file's
 * rollback, or the host install record names it anywhere. A link with no record means the record was lost, not that
 * nothing names the folder. Undefined means nothing does, so it may be replaced.
 */
export function releaseInUse(releaseDir: string, inputs: Readonly<{ releases: string; rollbackSha: string; recordPath: string }>): string | undefined {
  const name = win32.basename(releaseDir).toLowerCase();
  if (name === `cairn-${inputs.rollbackSha}`) return "it is the rollback release";
  const current = join(inputs.releases, "current");
  const link = lstatSync(current, { throwIfNoEntry: false });
  if (link !== undefined && !link.isSymbolicLink()) return "releases\\current is not a link";
  if (link !== undefined && win32.basename(readlinkSync(current).replace(/[\\/]+$/u, "")).toLowerCase() === name) return "releases\\current names it";
  if (lstatSync(inputs.recordPath, { throwIfNoEntry: false }) === undefined) return link === undefined ? undefined : "the host install record is missing";
  let record: unknown;
  try { record = JSON.parse(readFileSync(inputs.recordPath, "utf8")); } catch { return "the host install record cannot be read"; }
  return recordNames(record, releaseDir) ? "the host install record names it" : undefined;
}

/** The releases folder members and the bootstrap install into; its ACLs come from `tools`, so nothing is moved in from the stage. */
export function releasesFolder(localAppData: string | undefined): string {
  if (localAppData === undefined || !win32.isAbsolute(localAppData)) throw new Refused("LOCALAPPDATA is not an absolute path");
  return win32.join(localAppData, "Cairn", "tools", "releases");
}

/**
 * How a release folder that already exists is handled: replaced when `inUse` names no reference, else refused.
 * `stageOnly` (a dry run) leaves the existing folder untouched and keeps the new tree in its own scratch folder.
 */
export type Replacement = Readonly<{ inUse: (releaseDir: string) => string | undefined; rename?: (from: string, to: string) => void; stageOnly?: boolean; freshScratch?: boolean }>;

/** The refusal for a release folder something still references; only the rollback release gets the roll-back hint. */
function inUseRefusal(target: string, reason: string): Refused {
  return new Refused(reason === "it is the rollback release" ? `target release folder is the rollback release; roll back to it instead: ${target}`
    : `target release folder is still referenced (${reason}), so it is not replaced: ${target}`);
}

/**
 * Extracts into a short scratch sibling whose leading dot can never match `cairn-<40 hex>`, keeping the deepest file
 * under MAX_PATH, then renames the release into place. A scratch folder that will not go away is a warning that
 * never hides the result: the release folder is this run's once the rename succeeds. Without `replacement`, an
 * existing release folder is refused. `staging` is set when the new tree stays in scratch, which the caller removes.
 */
export async function placeRelease(releases: string, sha: string, digest: string, extract: (into: string) => Promise<boolean>,
  remove: (folder: string) => string | undefined = removeUnpacked, replacement?: Replacement): Promise<{ releaseDir: string; warning: string | undefined; staging?: string }> {
  const target = join(releases, `cairn-${sha}`);
  const existing = replacement !== undefined && existsSync(target);
  const reason = existing ? replacement.inUse(target) : undefined;
  if (reason !== undefined) throw inUseRefusal(target, reason);
  const releaseDir = existing ? target : freshReleaseFolder(target);
  mkdirSync(releases, { recursive: true });
  const scratchName = join(releases, `.u-${digest.slice(0, 12)}`);
  const scratch = replacement?.freshScratch ? mkdtempSync(join(releases, ".u-")) : scratchName;
  const asides: string[] = [];
  if (!replacement?.freshScratch) {
    try { mkdirSync(scratch); } catch (error) { throw new Refused(`cannot create unpack folder ${scratch}: ${(error as Error).message}`); }
  }
  try {
    const unpacked = join(scratch, `cairn-${sha}`);
    if (!(await extract(scratch)) || !existsSync(unpacked) || lstatSync(unpacked).isSymbolicLink()) throw new Refused("archive unpack failed");
    if (existing && replacement.stageOnly === true) return { releaseDir: unpacked, warning: undefined, staging: scratch };
    if (!existing) renameSync(unpacked, releaseDir);
    else asides.push(swapRelease(unpacked, releaseDir, digest, replacement.rename ?? renameSync));
  } catch (error) {
    if (error instanceof UpdateChildBusy) throw error;
    const problem = remove(scratch);
    if (problem !== undefined && error instanceof Error) error.message = `${error.message}; ${problem}`;
    throw error;
  }
  const warnings = [scratch, ...asides].flatMap((folder) => remove(folder) ?? []);
  return { releaseDir, warning: warnings.length === 0 ? undefined : warnings.join("; ") };
}

/**
 * Moves an unreferenced release aside under a name unique to this run, so a leftover from a crashed run is never
 * reused or removed in its place, then moves the new release in. A failed move puts the old release back.
 */
function swapRelease(unpacked: string, releaseDir: string, digest: string, rename: (from: string, to: string) => void): string {
  const aside = join(win32.dirname(releaseDir), `.r-${digest.slice(0, 12)}-${randomBytes(6).toString("hex")}`);
  rename(releaseDir, aside);
  try { rename(unpacked, releaseDir); }
  catch (error) {
    try { rename(aside, releaseDir); }
    catch (restore) { throw new Refused(`could not move the new release in (${message(error)}), and the old one stays at ${aside}: ${message(restore)}`); }
    throw error;
  }
  return aside;
}

/** The rollback release: its folder under releases, or for the first deploy onto releases, the one in its stage. */
export function rollbackRelease(releases: string, stage: string, sha: string): string {
  const installed = join(releases, `cairn-${sha}`);
  const entry = lstatSync(installed, { throwIfNoEntry: false });
  if (entry === undefined) return join(stage, `cairn-${sha}`);
  if (!entry.isDirectory()) throw new Refused(`rollback release is not a real folder: ${installed}`);
  return installed;
}

export function combineRunnerHashes(runner: unknown, journal: unknown, job?: unknown): string | null {
  if (typeof runner !== "string" || typeof journal !== "string"
    || !/^[0-9a-f]{64}$/u.test(runner) || !/^[0-9a-f]{64}$/u.test(journal)) return null;
  if (job !== undefined && (typeof job !== "string" || !DIGEST.test(job))) return null;
  return sha256(Buffer.from(runner + journal + (job ?? ""), "ascii"));
}

export function runnerBundleHash(runner = fileURLToPath(import.meta.url), journal = runnerJournalSource()): string {
  return combineRunnerHashes(sha256(readFileSync(runner)), sha256(readFileSync(journal)), sha256(readFileSync(runnerJobSource())))!;
}

export function runnerJobSource(): string {
  const checkout = fileURLToPath(new URL("../packages/host-service/src/windows-run-job-type.ts", import.meta.url));
  return existsSync(checkout) ? checkout : fileURLToPath(new URL(RUN_JOB_FILENAME, import.meta.url));
}

export function runnerJournalSource(): string {
  const checkoutSource = fileURLToPath(new URL("../packages/contract/src/run-journal.ts", import.meta.url));
  return existsSync(checkoutSource) ? checkoutSource : fileURLToPath(new URL(RUN_JOURNAL_FILENAME, import.meta.url));
}

type PointerModule = typeof import("./host-deploy-pointer.mts");
const pointerCandidates = [
  fileURLToPath(new URL("./host-deploy-pointer.mts", import.meta.url)),
  ...(process.env.CAIRN_DEPLOY_START_ROOT === undefined ? [] : [join(process.env.CAIRN_DEPLOY_START_ROOT, "host-deploy-pointer.mts")]),
  fileURLToPath(new URL("../../host-deploy-pointer.mts", import.meta.url)),
];
const resolvedPointerPath = pointerCandidates.find((candidate) => existsSync(candidate));
const pointerModule: PointerModule | undefined = resolvedPointerPath === undefined ? undefined : await import(pathToFileURL(resolvedPointerPath).href) as PointerModule;

export function runnerFiles(): { name: string; source: string }[] {
  if (pointerModule === undefined) throw new Error("Runner pointer module is unavailable");
  const startRoot = process.env.CAIRN_DEPLOY_START_ROOT;
  const versionSource = (name: string): string =>
    name === RUN_JOURNAL_FILENAME ? runnerJournalSource() : name === RUN_JOB_FILENAME ? runnerJobSource() : name === RUNNER_FILENAME ? fileURLToPath(import.meta.url) : fileURLToPath(new URL(`./${name}`, import.meta.url));
  return [
    ...pointerModule.RUNNER_LAYOUT.version.map(({ name }) => ({ name, source: versionSource(name) })),
    ...pointerModule.RUNNER_LAYOUT.root.map(({ name, installed }) => {
      const beside = fileURLToPath(new URL(`./${name}`, import.meta.url));
      return { name, source: existsSync(beside) || startRoot === undefined ? beside : join(startRoot, installed) };
    }),
  ];
}

function recordRunnerSwitch(paths: Pick<Paths, "owned">, digest: string, releaseDir: string | undefined, receipt: Record<string, unknown>): void {
  if (releaseDir === undefined || pointerModule === undefined) return;
  try { pointerModule.recordPendingSwitch(paths.owned, digest, releaseDir, process.execPath); }
  catch (error) { receipt.runnerSwitchProblem = message(error); }
}

function recordOutcomeSwitch(paths: Pick<Paths, "owned">, digest: string, mode: "dry" | "run" | undefined, outcome: ReceiptOutcome, releaseDir: (() => string | undefined) | undefined, receipt: Record<string, unknown>): void {
  if (mode === "run" && opensHost(outcome)) recordRunnerSwitch(paths, digest, releaseDir?.() ?? releaseDirFromFacts(paths, digest), receipt);
}

function recordManualEndSwitch(paths: Pick<Paths, "owned">, digest: string, manual: boolean, end: JournalEnd, observed: Awaited<ReturnType<typeof loopbackRead>> | undefined, receipt: Record<string, unknown>): void {
  if (end === "went-back") { pointerModule?.clearPendingSwitchForDigest(paths.owned, digest); return; }
  if (!manual || end !== "stayed") return;
  const savedFacts = savedFactsForSwitch(paths, digest);
  const savedGo = isRecord(savedFacts?.go) ? savedFacts.go as Partial<Go> : undefined;
  const targetSha = savedGo?.target?.sha;
  if (typeof targetSha === "string" && SHA.test(targetSha) && observed?.health === "ok" && observed.served === targetSha
    && matchesAccessVerification(savedGo?.accessVerification, observed.accessVerification) && typeof savedFacts?.releaseDir === "string") {
    recordRunnerSwitch(paths, digest, savedFacts.releaseDir, receipt);
  }
}

const hasPendingSwitch = (paths: Pick<Paths, "owned">): boolean =>
  pointerModule !== undefined && existsSync(pointerModule.pendingSwitchPath(paths.owned));

const switchWakePlan = (paths: Pick<Paths, "owned">, waiting: boolean): { enable: boolean; handoff?: string } => {
  const switchWanted = !waiting && hasPendingSwitch(paths);
  return { enable: waiting || switchWanted, ...(switchWanted ? { handoff: "switch" } : {}) };
};

function savedFactsForSwitch(paths: Pick<Paths, "owned">, digest: string): Record<string, unknown> | undefined {
  try { return readOptionalJson(runFactsPath(paths, digest)); }
  catch (error) { console.error(`Could not read saved facts for ${digest}: ${message(error)}`); return undefined; }
}

const releaseDirFromFacts = (paths: Pick<Paths, "owned">, digest: string): string | undefined => {
  const releaseDir = savedFactsForSwitch(paths, digest)?.releaseDir;
  return typeof releaseDir === "string" && releaseDir.length > 0 ? releaseDir : undefined;
};

export function runnerSelfTestLine(digest: string): string {
  return `Runner self-test passed: ${digest}`;
}

export function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

/** The last `limit` bytes of `kept` followed by `chunk`. */
export function keepTail(kept: Buffer, chunk: Buffer, limit: number): Buffer {
  const joined = Buffer.concat([kept, chunk]);
  return joined.length <= limit ? joined : joined.subarray(joined.length - limit);
}

export type ChildResult = { code: number | null; stdout: string; timedOut: boolean; stderr?: string };
type ChildOptions = { env?: NodeJS.ProcessEnv; cwd?: string; log?: string; onTimeout?: () => Promise<void>; onUpdateResult?: (result: ChildResult) => void; acceptedExit?: number };
const STDERR_LIMIT_BYTES = 64 * 1024;

/**
 * Runs a child with argv, no shell and no console window. On timeout the whole tree is killed. The last
 * STDERR_LIMIT_BYTES of stderr are also kept apart from the log: install's progress lines come first and its refusal line last.
 */
function runChild(file: string, args: string[], timeoutMs: number, options: ChildOptions = {}): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr: Buffer = Buffer.alloc(0);
    let timedOut = false;
    child.stdout.on("data", (chunk: Buffer) => { if (options.log === undefined) stdout += chunk.toString("utf8"); else appendFileSync(options.log, chunk); });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = keepTail(stderr, chunk, STDERR_LIMIT_BYTES);
      if (options.log !== undefined) appendFileSync(options.log, chunk);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      if (options.onTimeout !== undefined) {
        void options.onTimeout().then(() => { child.kill(); }, (error: unknown) => { child.kill(); reject(new Error("Could not stop the timed-out child", { cause: error })); });
      } else if (child.pid !== undefined) spawnSync(`${SYSTEM32}\\taskkill.exe`, ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
    }, Math.max(timeoutMs, 1));
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, timedOut, stderr: stderr.toString("utf8") }); });
  });
}

export type Answer = { reply: ChildResult; problem: string | undefined };

/** Why an unpacked release gave no usable answer. */
export function answerProblem(name: string, { code, timedOut, stderr }: ChildResult, windowSeconds: number): string | undefined {
  if (timedOut) return `${name}: no answer within the ${String(windowSeconds)} s for all first answers`;
  if (code === 0) return undefined;
  const reason = childReason(stderr ?? "");
  return `${name}: exited ${String(code)}${reason && `: ${reason}`}`;
}

/** The start of what a child reports. With an encoded command, PowerShell writes its errors as CLIXML. */
export function childReason(stderr: string): string {
  const clixml = stderr.startsWith("#< CLIXML");
  const text = clixml ? [...stderr.matchAll(/<S S="Error">([^<]*)<\/S>/gu)].map(([, part]) => part!).join("")
    .replace(/_x([0-9A-F]{4})_/gu, (_escape, digits: string) => String.fromCharCode(Number.parseInt(digits, 16)))
    .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&")
    // Node prints the source line before the error itself.
    : /^\w*Error\b.*$/mu.exec(stderr)?.[0] ?? stderr;
  // PowerShell's place in the script follows in the system's language, and its next lines start with a plus.
  return (clixml ? text.split(/^[^\r\n]*:\d+[^\r\n]*:\d+\s*$|^\+ /mu)[0]! : text).replace(/\s+/gu, " ").trim().slice(0, 300);
}

/** For a read before anything has changed: one more try, with the first failure kept in the receipt. */
export async function readTwice<Result>(receipt: Record<string, unknown>, read: () => Promise<Result>): Promise<Result> {
  try { return await read(); }
  catch (error) {
    receipt.firstReadFailed = message(error);
    return read();
  }
}

function launchPowerShell(script: string, env: NodeJS.ProcessEnv, timeoutMs: number, options: ChildOptions = {}): Promise<ChildResult> {
  const encoded = Buffer.from(`$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'\n${script}`, "utf16le").toString("base64");
  return runChild(POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], timeoutMs, { ...options, env: { ...process.env, ...env } });
}

async function powershell(script: string, env: Record<string, string>, timeoutMs: number): Promise<Record<string, unknown>> {
  return powershellAnswer(await launchPowerShell(script, env, timeoutMs));
}

function powershellAnswer(result: ChildResult): Record<string, unknown> {
  if (result.code !== 0 || result.timedOut) {
    const reason = childReason(result.stderr ?? "");
    throw new Error(`PowerShell read exited ${String(result.code)}${result.timedOut ? " after its timeout" : ""}${reason && `: ${reason}`}`);
  }
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

// The boot identity snippet comes from packages/host-service/src/windows-powershell.ts (WINDOWS_BOOT_IDENTITY).
const FACTS_SCRIPT = String.raw`$all=@{}; Get-CimInstance Win32_Process | ForEach-Object { $all[[int]$_.ProcessId]=$_ }
$me=$all[[int]$env:CAIRN_RUNNER_PID]; $ancestors=@(); $cursor=$me
for($i=0;$i -lt 8 -and $cursor;$i++){ $cursor=$all[[int]$cursor.ParentProcessId]; if($cursor){ $ancestors+=$cursor.Name } }
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
$elevated=([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$runner=Get-ScheduledTask -TaskPath '\' -TaskName $env:CAIRN_RUNNER_TASK
$taskSid=(New-Object Security.Principal.NTAccount($runner.Principal.UserId)).Translate([Security.Principal.SecurityIdentifier]).Value
$tasks=@{}; Get-ScheduledTask -TaskPath '\' -TaskName 'cairn.*' | ForEach-Object { $tasks[$_.TaskName]=$_.State.ToString() }
$installers=@($all.Values | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'bin\.js"?\s+install\b' }).Count
$acl=Get-Acl -LiteralPath $env:CAIRN_RUNNER_PRIVATE
$sids=@($acl.Access | Where-Object { $_.AccessControlType -eq 'Allow' } | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value })
$launcher=(Get-ScheduledTask -TaskPath '\' -TaskName 'cairn.herdr').Actions[0].Arguments.Trim('"')
$bootIdentity=$null
try {
  $event=Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Microsoft-Windows-Kernel-General'; ID=12} -MaxEvents 1
  $timestamp=([xml]$event.ToXml()).Event.System.TimeCreated.SystemTime
  $bootIdentity='{0}/{1}' -f $event.RecordId,$timestamp
} catch { if($env:CAIRN_RUNNER_CHECK_JUDGE -eq 'true'){ throw } }
[pscustomobject]@{session=$me.SessionId;elevated=$elevated;userSid=$identity.User.Value;taskUserSid=$taskSid;ancestors=$ancestors;tasks=$tasks;installers=$installers;privateAcl=@{protected=$acl.AreAccessRulesProtected;sids=$sids};launcher=$launcher;bootIdentity=$bootIdentity} | ConvertTo-Json -Compress -Depth 4`;

// List and the list-describe-list read copy packages/host-service/src/windows-job.ts (CairnTaskJobProcesses.List and
// jobProcessesScript), each member's UTC CreationDate included, and a test keeps them equal. It only reads.
const HERDR_JOB_SCRIPT = String.raw`Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class CairnRunnerJobList {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length, IntPtr returned);
  public static IntPtr Open(string name) {
    IntPtr job = OpenJobObject(0x0004, false, name);
    if (job != IntPtr.Zero) return job;
    int code = Marshal.GetLastWin32Error();
    if (code == 2) return IntPtr.Zero;
    throw new Exception("open job " + name + " failed: " + new Win32Exception(code).Message + " (" + code + ")");
  }
  public static void Close(IntPtr job) { CloseHandle(job); }
  const int ProcessIdListClass = 3, MoreData = 234, CapacityLimit = 65536;
  public static long[] List(IntPtr job) {
    for (int capacity = 64; ; capacity *= 4) {
      int length = 8 + capacity * IntPtr.Size;
      IntPtr buffer = Marshal.AllocHGlobal(length);
      try {
        if (!QueryInformationJobObject(job, ProcessIdListClass, buffer, length, IntPtr.Zero)) {
          int code = Marshal.GetLastWin32Error();
          if (code == MoreData && capacity < CapacityLimit) continue;
          throw new Exception("list the processes of the job failed: " + new Win32Exception(code).Message + " (" + code + ")");
        }
        int assigned = Marshal.ReadInt32(buffer, 0), listed = Marshal.ReadInt32(buffer, 4);
        if (listed != assigned) {
          if (capacity < CapacityLimit) continue;
          throw new Exception("the job lists " + listed + " of its " + assigned + " processes");
        }
        long[] ids = new long[listed];
        for (int index = 0; index < listed; index++) ids[index] = Marshal.ReadIntPtr(buffer, 8 + index * IntPtr.Size).ToInt64();
        return ids;
      } finally { Marshal.FreeHGlobal(buffer); }
    }
  }
}
'@
$job = [CairnRunnerJobList]::Open('Global\cairn-task-cairn.herdr')
if ($job -eq [IntPtr]::Zero) { [pscustomobject]@{ job = 'absent' } | ConvertTo-Json -Compress; exit 0 }
try {
    $first = @([CairnRunnerJobList]::List($job))
    $described = @()
    if ($first.Count -gt 0) {
      $filter = ($first | ForEach-Object { "ProcessId = $_" }) -join ' OR '
      $described = @(Get-CimInstance -ClassName Win32_Process -Filter $filter | ForEach-Object { @{ pid = [long]$_.ProcessId; parentPid = [long]$_.ParentProcessId; executablePath = [string]$_.ExecutablePath; commandLine = [string]$_.CommandLine; createdAt = $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }) } })
    }
    $second = @([CairnRunnerJobList]::List($job))
} finally { [CairnRunnerJobList]::Close($job) }
[pscustomobject]@{ job = 'present'; first = $first; second = $second; processes = $described } | ConvertTo-Json -Compress -Depth 4`;

// Lower-cased on both sides: Windows paths compare without case, and a process may name the folder in another case.
const RELEASE_USERS_SCRIPT = String.raw`$release=$env:CAIRN_RUNNER_RELEASE.ToLowerInvariant()
[pscustomobject]@{count=@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains($release) }).Count} | ConvertTo-Json -Compress`;

const RESUME_FACTS_SCRIPT = String.raw`$all=@{}; Get-ScheduledTask -TaskPath '\' | ForEach-Object { $all[$_.TaskName]=$_.State.ToString() }
$tasks=@{}; foreach($name in @($all.Keys)){ if($name -like 'cairn.*'){ $tasks[$name]=$all[$name] } }
[pscustomobject]@{update=[string]$all[$env:CAIRN_RUNNER_TASK];tasks=$tasks} | ConvertTo-Json -Compress -Depth 3`;

const START_TASKS_SCRIPT = String.raw`$skipped=@()
foreach($name in ($env:CAIRN_RUNNER_START -split ',')){ $task=Get-ScheduledTask -TaskPath '\' -TaskName $name; if($task.State.ToString() -eq 'Running'){ $skipped+= $name } else { if(-not $task.Settings.Enabled){ Enable-ScheduledTask -TaskPath '\' -TaskName $name | Out-Null }; Start-ScheduledTask -TaskPath '\' -TaskName $name } }
[pscustomobject]@{skipped=$skipped} | ConvertTo-Json -Compress`;

const RUNNING_TASKS_SCRIPT = String.raw`$names=@(Get-ScheduledTask -TaskPath '\' | Where-Object { $_.TaskName -like 'cairn.*' -and $_.TaskName -notlike '${BACKUP_TASK_PREFIX}*' -and $_.TaskName -ne 'cairn.herdr' -and $_.State.ToString() -eq 'Running' } | ForEach-Object { $_.TaskName })
[pscustomobject]@{running=$names} | ConvertTo-Json -Compress`;

const TASK_STATES_SCRIPT = String.raw`$tasks=@{}; foreach($name in ($env:CAIRN_RUNNER_TASKS -split ',')){ $task=Get-ScheduledTask -TaskPath '\' -TaskName $name -ErrorAction SilentlyContinue; $tasks[$name]=if($task){ $task.State.ToString() } else { 'Gone' } }
[pscustomobject]@{tasks=$tasks} | ConvertTo-Json -Compress -Depth 3`;

// The task's state can say Ready while its process still owns the job.
const TASKS_STOP_SCRIPT = String.raw`Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class CairnRunnerTaskJob{[DllImport("kernel32.dll",SetLastError=true,CharSet=CharSet.Unicode)]static extern IntPtr OpenJobObject(uint access,bool inherit,string name);[DllImport("kernel32.dll")]static extern bool CloseHandle(IntPtr handle);public static bool Exists(string name){IntPtr job=OpenJobObject(4,false,name);if(job==IntPtr.Zero){return Marshal.GetLastWin32Error()!=2;}CloseHandle(job);return true;}}'
$saved=@($env:CAIRN_RUNNER_STOP -split ',' | Where-Object { $_ })
$names=$saved
$all=@{}; Get-ScheduledTask -TaskPath '\' | ForEach-Object { $all[$_.TaskName]=$_.State.ToString() }
$present=@($all.Keys)
if($env:CAIRN_RUNNER_STOP_RUNNING){ $names=@($names)+@($present | Where-Object { $_ -like 'cairn.*' -and $_ -notlike '${BACKUP_TASK_PREFIX}*' -and $_ -ne 'cairn.herdr' -and $names -notcontains $_ -and $all[$_] -eq 'Running' }) }
$stoppingAt=[DateTime]::UtcNow.ToString('o')
if($env:CAIRN_RUNNER_DISABLE){ foreach($name in $saved){ if($present -contains $name -and $name -ne 'cairn.herdr'){ Disable-ScheduledTask -TaskPath '\' -TaskName $name | Out-Null } } }
foreach($name in $names){ if($present -contains $name -and ($all[$name] -ne 'Disabled' -or [CairnRunnerTaskJob]::Exists("Global\cairn-task-$name"))){ Stop-ScheduledTask -TaskPath '\' -TaskName $name } }
$clock=[Diagnostics.Stopwatch]::StartNew()
do { Start-Sleep -Milliseconds 500; $tasks=@{}; foreach($name in $names){ $state=$(if($present -contains $name){ (Get-ScheduledTask -TaskPath '\' -TaskName $name).State.ToString() }else{'Gone'}); $tasks[$name]=$(if([CairnRunnerTaskJob]::Exists("Global\cairn-task-$name")){'Exiting'}else{$state}) } } while(@($tasks.Values | Where-Object { $_ -notin 'Ready','Disabled','Gone' }).Count -and $clock.ElapsedMilliseconds -lt 60000)
[pscustomobject]@{tasks=$tasks;stoppingAt=$stoppingAt} | ConvertTo-Json -Compress -Depth 3`;

const syncPauseBuffer = new Int32Array(new SharedArrayBuffer(4));
const syncPause = (milliseconds: number): void => { Atomics.wait(syncPauseBuffer, 0, 0, milliseconds); };

/** Runs `change` again with escalating pauses while another program holds the file for a moment. */
export function whileHeld<Result>(change: () => Result, pause: (milliseconds: number) => void = syncPause): Result {
  for (let attempt = 0; ; attempt += 1) {
    try { return change(); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const waitMs = JOURNAL_REPLACE_DELAYS_MS[attempt];
      if ((code !== "EPERM" && code !== "EBUSY") || waitMs === undefined) throw error;
      pause(waitMs);
    }
  }
}

/** Writes `path` only if it does not exist yet: a temp file is hard-linked into place, so nothing is ever replaced. */
export function writeOnce(path: string, body: string): boolean {
  const temporary = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(temporary, body, { flag: "wx", flush: true });
  try {
    whileHeld(() => { linkSync(temporary, path); });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally { unlinkSync(temporary); }
}

/** Whole under its name at every moment, for a reader at any time. */
function replaceFile(path: string, body: string | Buffer): void {
  const temporary = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(temporary, body, { flush: true });
  try { whileHeld(() => { renameSync(temporary, path); }); } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

async function loopbackRead(configPath: string, timeoutMs = LOOPBACK_READ_MS): Promise<{ served: string | undefined; health: string | undefined; held?: boolean; accessVerification?: unknown }> {
  const sidecar = readJson(configPath).sidecar as { bindHost?: unknown; port?: unknown };
  if (sidecar.bindHost !== "127.0.0.1" || !Number.isInteger(sidecar.port)) throw new Refused("sidecar is not on loopback");
  const origin = `http://127.0.0.1:${String(sidecar.port)}`;
  const served = await fetch(`${origin}/source-sha.txt`, { signal: AbortSignal.timeout(timeoutMs) }).then(async (reply) => (reply.status === 200 ? (await reply.text()).trim() : undefined), () => undefined);
  const status = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(timeoutMs) }).then(async (reply) => {
    const body = (await reply.json().catch(() => undefined)) as { status?: unknown; accessVerification?: unknown; updateHold?: unknown } | undefined;
    return {
      health: reply.status === 200 && body?.status === "ok" ? "ok" : `HTTP ${String(reply.status)}`,
      accessVerification: body?.accessVerification,
      ...(body?.updateHold === true ? { held: true } : {}),
    };
  }, () => undefined);
  return { served, health: status?.health, ...status };
}

type CheckProgress =
  | { kind: "startup" | "review" | "canary" | "herdr" }
  | { kind: "dispatched"; requestId: string; paneId?: string }
  | { kind: "canary failed"; external: boolean; reason: string }
  | { kind: "complete"; warning: string | null };

type Run = {
  go: Go; paths: Paths; digest: string; receipt: Record<string, unknown>;
  left: (ceiling: number) => number; step: (name: string, fields?: Record<string, unknown>) => void;
  updateFacts?: (patch: Record<string, unknown>) => void;
  flushJournal?: () => Promise<void>; markPastStop?: () => void; recoverable?: boolean | undefined; checkStarts?: () => void;
  keepRunning?: readonly string[] | undefined; hostStateFile?: string | undefined;
  preparationReplay?: { bootId: unknown };
  rollbackRecovery?: { bootId: unknown };
  installed?: { warning: string | null };
  replayInstall?: true;
  check?: CheckProgress;
};

function saveCheck(run: Run, check: CheckProgress): void {
  if (run.check === undefined) return;
  run.updateFacts?.({ check });
  run.check = check;
}
type Checked = {
  managedHerdr: string; configPath: string; archiveBytes: Buffer; readAgents: (left: Run["left"]) => Promise<string[]>;
  readHerdr?: (left: Run["left"], includePanes?: boolean) => Promise<HerdrSnapshot>;
  pauseForResume?: (milliseconds: number) => Promise<unknown>;
  readJudges?: () => LiveJudges | undefined;
  readReviewHistory?: (bin: string, releaseDir: string, left: Run["left"]) => Promise<ReviewHistoryChildResult>;
};
const stageOf = (release: Release): string => win32.join(STAGE_ROOT, release.stage);
const archiveOf = (release: Release): string => win32.join(stageOf(release), `cairn-${release.sha}.tar.gz`);

type ReviewConfig = { dataHostNodeId?: unknown; serveOnDataHost?: unknown; judgeWrites?: unknown; databasePath?: unknown };

export function reviewDatabase(config: ReviewConfig | undefined, nodeId: string, problems: string[]): string | undefined {
  if (config?.judgeWrites !== true) return undefined;
  if (config.serveOnDataHost !== true || config.dataHostNodeId !== nodeId) {
    problems.push("judge writes require the review data host");
    return undefined;
  }
  const databasePath = config.databasePath;
  if (typeof databasePath !== "string" || !/^[a-z]:[\\/]/iu.test(databasePath)) {
    problems.push("review history database path must be absolute and local");
    return undefined;
  }
  return databasePath;
}

/** The rounds whose claim still holds, and when the last of these claims ends. */
export type LiveJudges = { rounds: string[]; endsAt: number };

export function readLiveJudges(database: DatabaseSync, bootIdentity: string, elapsedMs: number, wallMs: number): LiveJudges | undefined {
  const hasOwners = database.prepare("SELECT 1 FROM main.sqlite_schema WHERE name = 'review_judge_claim_owner' AND type = 'table'").get();
  const ownerColumns = hasOwners === undefined ? "NULL AS boot_id, NULL AS expires_at_ms" : "owner.boot_id, owner.expires_at_ms";
  const owners = hasOwners === undefined ? "" : `LEFT JOIN main.review_judge_claim_owner AS owner
    ON owner.round_key = run.round_key AND owner.judge_run_id = run.judge_run_id`;
  // Match judgeLeaseAge and judgeClaimAge, including older claims without an owner row.
  const claims = database.prepare(`SELECT run.round_key, run.recorded_at, ${ownerColumns}
    FROM main.review_judge_run AS run ${owners} WHERE run.status = 'claimed' ORDER BY run.round_key`).all();
  const live: { round: string; leftMs: number }[] = [];
  for (const claim of claims) {
    const recordedAt = typeof claim.recorded_at === "string" ? Date.parse(claim.recorded_at) : NaN;
    if (typeof claim.round_key !== "string" || !Number.isFinite(recordedAt)) throw new Refused("invalid recorded judge claim");
    const unowned = claim.boot_id === null && claim.expires_at_ms === null;
    if (!unowned && (typeof claim.boot_id !== "string" || !Number.isSafeInteger(claim.expires_at_ms))) throw new Refused("invalid judge claim owner");
    if (!unowned && claim.boot_id !== bootIdentity) continue;
    const leftMs = unowned ? recordedAt + JUDGE_LEASE_MS - wallMs : Number(claim.expires_at_ms) - elapsedMs;
    if (leftMs >= 0) live.push({ round: claim.round_key, leftMs });
  }
  return live.length === 0 ? undefined : { rounds: live.map(({ round }) => round), endsAt: wallMs + Math.max(...live.map(({ leftMs }) => leftMs)) };
}

/** An unreadable database refuses the update, because a stop could cost a judge its work. */
function liveJudges({ readJudges }: Pick<Checked, "readJudges">): LiveJudges | undefined {
  try { return readJudges?.(); } catch (error) { throw new Refused(`review judges are unreadable: ${message(error)}`, { cause: error }); }
}

type Clock = Pick<DeployIo, "now" | "pause" | "elapsed">;
const liveNow = (clock: Clock): number => clock.elapsed?.() ?? clock.now();

/** Looks once more at the limit, then refuses by round. */
async function untilNoJudge(read: () => LiveJudges | undefined, limitMs: number, clock: Clock, seen: (live: LiveJudges, limit: number) => void = () => undefined): Promise<void> {
  const limit = clock.now() + limitMs;
  for (;;) {
    const live = read();
    if (live === undefined) return;
    seen(live, limit);
    const remaining = limit - clock.now();
    if (remaining <= 0) throw new Refused(`judge round still in flight: ${live.rounds.join(", ")}`);
    await clock.pause(Math.min(1_000, remaining));
  }
}

/** A line of the step file. Without `since` no wait is running; `waitedMs` is what the finished ones took. */
export type JudgeWait = { waitedMs: number; rounds?: string[]; since?: string; until?: string };
/** A smaller change of the latest end is only two clocks read a moment apart. */
const JUDGE_END_CHANGE_MS = 5_000;

/** Waits while a review judge runs, because a stop would lose its work. Returns whether it waited. */
async function waitForJudges({ step }: Pick<Run, "step">, checked: Checked, waits: { waitedMs: number }, clock: Clock): Promise<boolean> {
  const read = () => liveJudges(checked);
  if (read() === undefined) return false;
  const started = liveNow(clock), wallStart = clock.now(), since = new Date(wallStart).toISOString();
  let told: { rounds: string; until: number } | undefined;
  try {
    await untilNoJudge(read, JUDGE_WAIT_MS - waits.waitedMs, { ...clock, now: () => liveNow(clock) }, ({ rounds, endsAt }, limit) => {
      const until = Math.min(endsAt, wallStart + limit - started), names = rounds.join(",");
      if (told?.rounds === names && Math.abs(until - told.until) < JUDGE_END_CHANGE_MS) return;
      told = { rounds: names, until };
      step("judge-wait", { waitedMs: waits.waitedMs, rounds, since, until: new Date(until).toISOString() } satisfies JudgeWait);
    });
  } finally {
    waits.waitedMs += liveNow(clock) - started;
    step("judge-wait-over", { waitedMs: waits.waitedMs } satisfies JudgeWait);
  }
  return true;
}

type ReviewHistoryChildResult = ChildResult & { stderr?: string };

function requireReviewHistoryReply(reply: ReviewHistoryChildResult): void {
  if (reply.timedOut || reply.code !== 0) {
    const outcome = reply.timedOut ? "timed out" : "failed";
    const stderr = reply.stderr?.trim();
    throw new Error(`review history read ${outcome} after install (exit ${String(reply.code)})${stderr ? `: ${stderr}` : ""}`);
  }
  const invalid = new Error("invalid review history reply after install");
  try {
    const result = JSON.parse(reply.stdout) as { isError?: unknown; content?: { type?: unknown; text?: string }[] };
    const content = result.content?.[0];
    if (result.isError === true) throw new Error("review history returned an error after install");
    if (content?.type !== "text" || typeof content.text !== "string") throw invalid;
    const rows: unknown = JSON.parse(content.text);
    if (!Array.isArray(rows)) throw invalid;
    const queryRows = rows as ({ roundKey?: unknown } | null)[];
    if (queryRows.every((row) => typeof row?.roundKey === "string" && row.roundKey.length > 0 &&
      row.roundKey === queryRows[0]?.roundKey)) return;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) throw invalid;
    throw error;
  }
  throw invalid;
}

function runCairnCommand(bin: string, args: string[], releaseDir: string, env: NodeJS.ProcessEnv, timeout: number, input?: string): Promise<ReviewHistoryChildResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [bin, ...args], {
      cwd: releaseDir, env,
      timeout: Math.max(timeout, 1), maxBuffer: 8 * 1024 * 1024, windowsHide: true,
    }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
      const timedOut = error?.killed === true && error.signal === "SIGTERM" && typeof error.code !== "string";
      resolve({ code, stdout, stderr: stderr.trim() || error?.message || "", timedOut });
    });
    child.stdin?.on("error", (error) => reject(new Error("Cairn command input could not be sent", { cause: error })));
    child.stdin?.end(input);
  });
}

function readInstalledReviewHistory(bin: string, releaseDir: string, profile: string, timeout: number): Promise<ReviewHistoryChildResult> {
  return runCairnCommand(bin, ["review-request"], releaseDir, { ...process.env, XDG_CONFIG_HOME: win32.join(profile, ".config") },
    timeout, JSON.stringify({ name: "review_query", arguments: { limit: 1 } }));
}

export type PowerShell = (script: string, env: Record<string, string>, timeoutMs: number) => Promise<Record<string, unknown>>;
export type RunChild = (file: string, args: string[], timeoutMs: number, options?: ChildOptions) => Promise<ChildResult>;

/** Lists the agents on Cairn's Herdr over the launcher's socket. A timeout or a failed read is unreadable. */
function herdrListing(run: RunChild, herdr: string, socket: string, left: (ceiling: number) => number) {
  return async (kind: "agent" | "pane"): Promise<string> => {
    const remaining = left(HERDR_LIST_MS);
    if (remaining <= 0) throw new Refused(`No time left to read the Herdr ${kind} list`);
    const listing = await run(herdr, [kind, "list"], remaining, { env: { ...process.env, HERDR_SOCKET_PATH: socket } });
    if (listing.timedOut) throw new Refused(`Herdr ${kind} list timed out`);
    if (listing.code !== 0) throw new Refused(`Herdr ${kind} list is unreadable`);
    return listing.stdout;
  };
}

export function agentLister(run: RunChild, herdr: string, socket: string, left: (ceiling: number) => number): () => Promise<Agent[]> {
  const list = herdrListing(run, herdr, socket, left);
  return async () => parseAgents(await list("agent"));
}

function paneTerminals(output: string): PaneTerminal[] {
  const listing: unknown = JSON.parse(output);
  const entries = isRecord(listing) && isRecord(listing.result) ? listing.result.panes : undefined;
  if (!Array.isArray(entries)) throw new Refused("Herdr pane list is unreadable");
  const seen = new Set<string>();
  return entries.map((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.pane_id !== "string" || entry.pane_id === ""
      || typeof entry.terminal_id !== "string" || entry.terminal_id === "" || seen.has(entry.pane_id)) {
      throw new Refused("Herdr pane list has an invalid terminal identity");
    }
    seen.add(entry.pane_id);
    return { pane: entry.pane_id, terminalId: entry.terminal_id };
  });
}

/** Reads identity around the listings so the panes belong to the process it names. */
export function herdrReader(shell: PowerShell, listAgents: () => Promise<Agent[]>, expected: { program: string; arguments: string[] },
  left: (ceiling: number) => number, listPanes?: () => Promise<string>): () => Promise<HerdrSnapshot> {
  const identity = async (): Promise<{ pid: number; createdAt: string }> => {
    const remaining = left(HERDR_JOB_READ_MS);
    if (remaining <= 0) throw new Refused("No time left to read Herdr identity");
    let reading: Record<string, unknown>;
    try { reading = await shell(HERDR_JOB_SCRIPT, {}, remaining); } catch (error) { throw new Refused(`Herdr identity: the job read failed: ${message(error)}`); }
    return herdrIdentity(reading, expected);
  };
  return async () => {
    const before = await identity();
    const agents = await listAgents();
    const panes = listPanes === undefined ? undefined : paneTerminals(await listPanes());
    const after = await identity();
    if (after.pid !== before.pid || after.createdAt !== before.createdAt) {
      throw new Refused(`Herdr changed during the agent read: PID ${String(before.pid)} -> ${String(after.pid)}, CreationDate ${before.createdAt} -> ${after.createdAt}`);
    }
    return { ...before, agents, ...(panes === undefined ? {} : { panes }) };
  };
}

/** Each snapshot rereads the launcher because install can replace it. */
async function trackReads(go: Go, launcherPath: string, receipt: Record<string, unknown>, problems: string[],
  left: (ceiling: number) => number, recovering = false, io: DeployIo = WINDOWS_IO): Promise<Pick<Checked, "readAgents" | "readHerdr">> {
  const readLauncher = () => herdrFromLauncher(readFileSync(launcherPath, "utf8"));
  const listing = ({ herdr, socket }: ReturnType<typeof herdrFromLauncher>, budget: Run["left"]) => herdrListing(io.runChild, herdr, socket, budget);
  const readHerdr = async (budget: Run["left"], includePanes = go.track === "herdr") => {
    const current = readLauncher();
    const list = listing(current, budget);
    return herdrReader(io.powershell, async () => parseAgents(await list("agent")), { program: current.herdr, arguments: current.programArguments },
      budget, includePanes ? () => list("pane") : undefined)();
  };
  const initial = recovering ? undefined : readLauncher();
  if (trackPlan(go).agentGate) {
    const readAgents = async (budget: Run["left"]): Promise<string[]> => agentProblems(go.allow, parseAgents(await listing(initial ?? readLauncher(), budget)("agent")));
    if (!recovering) problems.push(...(await readAgents(left)));
    return { readAgents, readHerdr };
  }
  const readAgents = (): Promise<string[]> => Promise.resolve([]);
  if (!recovering) try { receipt.herdrPreflight = await readHerdr(left); } catch (error) { problems.push(error instanceof Error ? error.message : String(error)); }
  return { readAgents, readHerdr };
}

/** The bytes beside the fleet state file, the large part of a saved set. A host without its two main stores is not saved. */
function storeSizes(fleetState: string, problems: string[]): number {
  for (const suffix of [".tracked-work", ".operator-asks"]) if (!existsSync(`${fleetState}${suffix}`)) problems.push(`no store to back up at ${fleetState}${suffix}`);
  const folder = win32.dirname(fleetState);
  return readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.startsWith(win32.basename(fleetState)))
    .reduce((bytes, entry) => bytes + statSync(join(folder, entry.name)).size, 0);
}

/** Every read-only check. Problems are collected so one REFUSED receipt names all of them. */
/** `compared` is the archive of an earlier preflight of this run, whose digest matched. */
async function preflight({ go, paths, digest, receipt, left, updateFacts, recoverable, preparationReplay }: Run, compared?: Buffer): Promise<Checked> {
  if ((receipt.runner as { sha256: string }).sha256 !== go.runnerSha256) throw new Refused("runner hash does not match the go file");
  const configPath = win32.join(paths.profile, ".config", "cairn", "config.json");
  const config = readJson(configPath) as { daemon?: { nodeId?: unknown }; sidecar?: { authToken?: unknown; fleet?: { statePath?: unknown } }; reviewHistory?: ReviewConfig };
  const problems: string[] = [];
  const databasePath = reviewDatabase(config.reviewHistory, go.nodeId, problems);
  const readFacts = (budget: number) => powershell(FACTS_SCRIPT, { CAIRN_RUNNER_PID: String(process.pid), CAIRN_RUNNER_TASK: TASK_NAME, CAIRN_RUNNER_PRIVATE: paths.owned,
    CAIRN_RUNNER_CHECK_JUDGE: String(recoverable === true || databasePath !== undefined) }, budget);
  let facts = await readTwice(receipt, () => readFacts(left(FACTS_READ_MS)));
  if (preparationReplay !== undefined && facts.bootIdentity !== preparationReplay.bootId) {
    facts = await waitForOldHost(go, facts, readFacts, configPath, left, WINDOWS_IO);
  }
  problems.push(...hostProblems(go, facts as unknown as HostFacts));
  if (config.daemon?.nodeId !== go.nodeId) problems.push("config is not the go file's node");
  if (typeof config.sidecar?.authToken !== "string" || config.sidecar.authToken.length === 0) problems.push("no sidecar passphrase exists yet, so the installer would print a new one");
  const bootIdentity = facts.bootIdentity;
  const boot = readBootIdentity(bootIdentity);
  if ((recoverable || databasePath !== undefined) && boot === undefined) problems.push("Windows boot identity is unavailable");
  const managedHerdr = win32.join(process.env.LOCALAPPDATA ?? "", "Cairn", "tools", MANAGED_HERDR_DIRECTORY, "herdr.exe");
  if (process.env.LOCALAPPDATA === undefined || !existsSync(managedHerdr)) problems.push(`managed Herdr is missing at ${managedHerdr}`);
  const herdrReads = await trackReads(go, String(facts.launcher), receipt, problems, left);
  const current = await loopbackRead(configPath);
  if (current.served !== go.rollback.sha) problems.push("served stamp is not the pinned rollback");
  const signInProblem = signInModeProblem(go.accessVerification, current.accessVerification);
  if (signInProblem) problems.push(signInProblem);
  if (sha256(readFileSync(archiveOf(go.rollback))) !== go.rollback.archiveSha256) problems.push("rollback archive does not match the pin");
  const releases = releasesFolder(process.env.LOCALAPPDATA);
  const rollbackDir = rollbackRelease(releases, stageOf(go.rollback), go.rollback.sha);
  receipt.rollbackRelease = rollbackDir;
  if (readFileSync(win32.join(rollbackDir, "SOURCE_SHA.txt"), "utf8").trim() !== go.rollback.sha) problems.push("rollback release is not the pinned sha");
  const statePath = config.sidecar?.fleet?.statePath;
  const storeBytes = storeSizes(typeof statePath === "string" ? statePath : win32.join(paths.profile, ".local", "state", "cairn", "fleet-revocation.json"), problems);
  const archiveBytes = compared ?? readPreparationArchive(go, paths, digest, preparationReplay !== undefined);
  const room = archiveBytes.length * 4 + storeBytes + DISK_MARGIN_BYTES;
  for (const root of [win32.dirname(releases), paths.owned]) {
    const disk = statfsSync(root);
    if (disk.bavail * disk.bsize < room) problems.push(`not enough free disk under ${root}`);
  }
  if (problems.length > 0) throw new Refused(problems.join("; "));
  const reviewDataHost = config.reviewHistory?.dataHostNodeId === go.nodeId && config.reviewHistory.serveOnDataHost === true;
  updateFacts?.({ bootId: boot ?? null, managedHerdr, configPath, rollbackRelease: rollbackDir, herdrLauncher: facts.launcher });
  return { managedHerdr, configPath, archiveBytes, ...herdrReads,
    ...(databasePath === undefined || boot === undefined ? {} : {
      readJudges: () => {
        const database = new DatabaseSync(databasePath, { readOnly: true, timeout: 5_000 });
        try {
          database.exec("PRAGMA query_only = ON");
          return readLiveJudges(database, boot, Number(process.hrtime.bigint() / 1_000_000n), Date.now());
        } finally { database.close(); }
      },
    }),
    ...(reviewDataHost ? {
      readReviewHistory: (bin, releaseDir, budget) => readInstalledReviewHistory(bin, releaseDir, paths.profile, budget(REVIEW_HISTORY_MS)),
    } : {}),
  };
}

const readBootIdentity = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : undefined;

function readRecoveryFacts(paths: Paths, io: DeployIo, budget: number): Promise<Record<string, unknown>> {
  return io.powershell(FACTS_SCRIPT, { CAIRN_RUNNER_PID: String(process.pid), CAIRN_RUNNER_TASK: TASK_NAME,
    CAIRN_RUNNER_PRIVATE: paths.owned, CAIRN_RUNNER_CHECK_JUDGE: "false" }, budget);
}

export async function waitForOldHost(go: Go, initial: Record<string, unknown>,
  readFacts: (budget: number) => Promise<Record<string, unknown>>, configPath: string, left: Run["left"], io: Pick<DeployIo, "loopbackRead" | "now" | "elapsed" | "pause">): Promise<Record<string, unknown>> {
  if (typeof initial.bootIdentity !== "string" || initial.bootIdentity === "") throw new Refused("Windows boot identity is unavailable");
  const until = liveNow(io) + left(START_TASKS_MS);
  const remaining = (ceiling: number) => Math.min(left(ceiling), until - liveNow(io));
  let facts = initial, readError: unknown;
  while (remaining(LOOPBACK_READ_MS) > 0) {
    if (isRecord(facts.tasks) && facts.tasks["cairn.herdr"] === "Running") {
      const current = await io.loopbackRead(configPath, Math.floor(remaining(LOOPBACK_READ_MS) / 2));
      if (remaining(LOOPBACK_READ_MS) > 0 && current.served === go.rollback.sha && current.health === "ok" &&
          current.held !== true && matchesAccessVerification(go.accessVerification, current.accessVerification)) return facts;
    }
    if (remaining(SERVED_RETRY_MS) <= 0) break;
    await io.pause(remaining(SERVED_RETRY_MS));
    if (remaining(FACTS_READ_MS) <= 0) break;
    try { facts = await readFacts(remaining(FACTS_READ_MS)); }
    catch (error) { readError = error; facts = {}; }
  }
  throw new Refused("Herdr and the old release did not become ready after Windows restarted", { cause: readError });
}

const archiveCopy = (paths: Paths, digest: string): string => join(paths.owned, `${digest}.tar.gz`);
function hasOwnedArchive(path: string): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry === undefined) return false;
  if (!entry.isFile() || entry.nlink !== 1) throw new Refused("The owned archive is not a regular file with one link");
  return true;
}

function readPreparationArchive(go: Go, paths: Paths, digest: string, replay: boolean): Buffer {
  const copy = archiveCopy(paths, digest);
  const source = replay && hasOwnedArchive(copy) ? copy : archiveOf(go.target);
  return verifiedArchive(source, go.target.archiveSha256);
}

function prepareArchiveCopy(run: Run, bytes: Buffer): string {
  const copy = archiveCopy(run.paths, run.digest);
  if (hasOwnedArchive(copy)) {
    if (run.preparationReplay === undefined) throw new Refused("The owned archive already exists");
    verifiedArchive(copy, run.go.target.archiveSha256);
  } else if (run.recoverable) replaceFile(copy, bytes);
  else writeFileSync(copy, bytes, { flag: "wx" });
  return copy;
}

/**
 * Unpacks the bytes preflight hashed, from a copy the runner owns, into a fresh folder under releases. `io` and
 * `releases` are replaceable so a test drives the real checks; `join` is `win32.join` on the host.
 */
export async function unpack(run: Run, { archiveBytes, managedHerdr }: Pick<Checked, "archiveBytes" | "managedHerdr">, io: Pick<DeployIo, "runChild"> = WINDOWS_IO,
  releases: string = releasesFolder(process.env.LOCALAPPDATA), recordPath: string = installRecordFile(run.paths.profile, process.env.XDG_STATE_HOME)): Promise<{ releaseDir: string; bin: string; staging?: string; keepRunning?: string[]; hostStateFile?: string }> {
  const { go, digest, receipt, left } = run;
  const copy = prepareArchiveCopy(run, archiveBytes);
  const tar = `${SYSTEM32}\\tar.exe`;
  const listings: ChildResult[] = [];
  for (const flag of ["-tf", "-tvf"]) listings.push(await io.runChild(tar, [flag, copy], left(TAR_LIST_MS)));
  const [names, verbose] = listings;
  const entries = names?.code === 0 && verbose?.code === 0 ? archiveProblems(names.stdout, verbose.stdout, go.target.sha) : ["archive listing failed"];
  if (entries.length > 0) throw new Refused(entries.slice(0, 5).join("; "));
  // A dry run never moves or replaces an existing release folder; it checks the new tree where it was unpacked.
  const extract = async (into: string) => {
    const args = ["-xf", copy, "-C", into], budget = left(TAR_EXTRACT_MS);
    if (!run.recoverable || io !== WINDOWS_IO) return (await io.runChild(tar, args, budget)).code === 0;
    try { return (await runUpdateChild(run, WINDOWS_IO, tar, args, budget, {})).code === 0; }
    catch (error) {
      if (await waitForUpdateChild(run.paths, digest, WINDOWS_IO)) throw new UpdateChildBusy("The unpack child is still running", { cause: error });
      throw error;
    }
  };
  const { releaseDir, warning, staging } = await placeRelease(releases, go.target.sha, digest, extract, removeUnpacked,
    { inUse: (folder) => releaseInUse(folder, { releases, rollbackSha: go.rollback.sha, recordPath }), stageOnly: go.mode === "dry", freshScratch: run.preparationReplay !== undefined });
  if (warning !== undefined) receipt.unpackWarning = warning;
  try {
    if (readFileSync(join(releaseDir, "SOURCE_SHA.txt"), "utf8").trim() !== go.target.sha) throw new Refused("unpacked release is not the target sha");
    if (`v${readFileSync(join(releaseDir, ".nvmrc"), "utf8").trim()}` !== process.version) throw new Refused("target .nvmrc does not match the runner's Node");
    const bin = join(releaseDir, "packages", "cli", "dist", "bin.js");
    // One window for every first answer, so a slow release leaves time for the update itself.
    const answerWindow = left(FIRST_ANSWER_CEILING_MS), answersBy = performance.now() + answerWindow, answers: { asked: string; seconds: number; code: number | null; timedOut: boolean }[] = [];
    receipt.firstAnswers = answers;
    const ask = async (name: string, file: string, flag: string, cwd: string): Promise<Answer> => {
      const began = performance.now();
      const reply = await io.runChild(process.execPath, [file, flag], Math.max(answersBy - began, 1), { cwd });
      answers.push({ asked: name, seconds: Math.round((performance.now() - began) / 100) / 10, code: reply.code, timedOut: reply.timedOut });
      return { reply, problem: answerProblem(name, reply, Math.round(answerWindow / 1000)) };
    };
    const { reply: version, problem: unanswered } = await ask("target --version", bin, "--version", releaseDir);
    if (unanswered !== undefined) throw new Refused(unanswered);
    const reported = version.stdout.trim();
    if (reported !== `cairn ${go.target.sha}`) throw new Refused(`target --version: reports ${reported.slice(0, 80) || "nothing"}, not the target sha`);
    const { reply: help, problem: helpless } = await ask("target --help", bin, "--help", releaseDir);
    const problem = helpless ?? consentProblem(help) ?? storeCommandProblem(help, run.recoverable) ?? installCheckProblem(help, go.mode, run.recoverable);
    if (problem !== undefined) throw new Refused(problem);
    const { keepRunning, hostStateFile } = await checkTargetInstall(run, managedHerdr, bin, releaseDir, io);
    run.updateFacts?.({ releaseDir, bin, ...(warning === undefined ? {} : { warning }) });
    return { releaseDir, bin, ...(staging === undefined ? {} : { staging }), keepRunning, ...(hostStateFile === undefined ? {} : { hostStateFile }) };
  } catch (error) {
    throw unpackFailure(error, staging ?? releaseDir);
  }
}

function unpackFailure(error: unknown, folder: string): unknown {
  if (error instanceof UpdateChildBusy) return error;
  const problem = removeUnpacked(folder);
  return problem === undefined ? error : new Error(`${message(error)}; ${problem}`, { cause: error });
}

const hostInstallArguments = (bin: string, managedHerdr: string, flags: string[]): string[] =>
  [bin, "install", "--role", "host", "--herdr", managedHerdr, "--overwrite", ...flags];

const hostStateSnapshotFile = ({ owned }: Pick<Paths, "owned">, digest: string): string => join(owned, `${digest}.host-state.json`);

function interpretCheckResult(result: ChildResult): { plan: "skip"; keepRunning: string[]; warning?: string } | { plan: "replace"; cause: string; line: string } | { error: string } {
  if (result.timedOut) return { error: "install check timed out" };
  if (result.code === 0) {
    if (!result.stdout.split(/\r?\n/u).includes("Host install check passed")) return { error: "install check returned no confirmation" };
    return { plan: "skip", ...readHostCheckPlan(result.stdout) };
  }
  const stderr = result.stderr ?? "";
  const refusal = result.code === 1 ? installRefusal(stderr) : undefined;
  if (refusal !== undefined) return { plan: "replace", cause: refusal.cause, line: refusal.line };
  return { error: stderr.trimEnd().split(/\r?\n/u).at(-1) || installExitReason(result.code) };
}

async function checkTargetInstall(run: Run, managedHerdr: string, bin: string, cwd: string, io: Pick<DeployIo, "runChild"> = WINDOWS_IO): Promise<{ keepRunning: string[]; hostStateFile?: string }> {
  run.step("check-target-install");
  const hostStateFile = run.go.mode === "run" ? hostStateSnapshotFile(run.paths, run.digest) : undefined;
  const flags = [...trackPlan(run.go).installFlags, ...(hostStateFile === undefined ? [] : ["--write-host-state", hostStateFile])];
  const remaining = run.left(INSTALL_CHECK_MS);
  const argv = [...hostInstallArguments(bin, managedHerdr, flags), "--check"];
  const options = { cwd, env: cairnEnv(run.paths) };
  const check = remaining <= 0 ? { error: "no time left for the install check" } : interpretCheckResult(await (
    run.recoverable && io === WINDOWS_IO ? runUpdateChild(run, WINDOWS_IO, process.execPath, argv, remaining, options)
      : io.runChild(process.execPath, argv, remaining, options)));
  const problem = "error" in check ? check.error : check.plan === "replace" ? check.line : undefined;
  const keepRunning = !("error" in check) && check.plan === "skip" ? check.keepRunning : undefined;
  const planWarning = !("error" in check) && check.plan === "skip" ? check.warning : undefined;
  run.receipt.installChecks = {
    target: problem ?? "passed",
    ...(keepRunning !== undefined && keepRunning.length > 0 ? { keepRunning } : {}),
    ...(planWarning === undefined ? {} : { planWarning }),
  };
  if (problem !== undefined) throw new Refused(`target install check: ${problem}`);
  return { keepRunning: keepRunning ?? [], ...(hostStateFile === undefined ? {} : { hostStateFile }) };
}

/** Removes a release folder this run unpacked. Returns why it could not, so the receipt says so. */
function removeUnpacked(folder: string): string | undefined {
  try { rmSync(folder, { recursive: true, force: true, maxRetries: 5 }); return undefined; } catch (error) { return `could not remove ${folder}: ${error instanceof Error ? error.message : String(error)}`; }
}

type ReleasePaths = { releases: string; recordPath: string };

/** The Windows reads and children `deploy` uses, replaceable so a test drives the real deploy off Windows. */
export type DeployIo = { powershell: PowerShell; runChild: RunChild; launchUpdateChild?: typeof launchPowerShell; loopbackRead: typeof loopbackRead; pause: (ms: number) => Promise<unknown>; now: () => number; elapsed?: () => number; releasePaths?: ReleasePaths | undefined; restoreAdmission?: typeof readRestoreAdmission };
const releasePaths = (io: Pick<DeployIo, "releasePaths">, paths: Pick<Paths, "profile">): ReleasePaths => io.releasePaths ?? {
  releases: releasesFolder(process.env.LOCALAPPDATA), recordPath: installRecordFile(paths.profile, process.env.XDG_STATE_HOME),
};
const WINDOWS_IO: DeployIo = { powershell, runChild, loopbackRead, pause: (ms) => delay(ms), now: () => Date.now(), elapsed: () => performance.now() };

/**
 * After install refused a Herdr change, removes the release this run unpacked unless a process still names it, so a
 * herdr-track rerun of the same target can unpack again. The receipt says which happened.
 */
async function releaseRefusedTarget(io: DeployIo, releaseDir: string, receipt: Record<string, unknown>, left: (ceiling: number) => number, inUse: () => string | undefined): Promise<void> {
  let users: number;
  try {
    const { count } = await io.powershell(RELEASE_USERS_SCRIPT, { CAIRN_RUNNER_RELEASE: releaseDir }, left(30_000));
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) throw new Error("invalid process count");
    users = count;
  } catch (error) {
    receipt.refusedRelease = { path: releaseDir, removed: false, reason: `process read failed: ${error instanceof Error ? error.message : String(error)}` };
    return;
  }
  if (users !== 0) { receipt.refusedRelease = { path: releaseDir, removed: false, reason: `${String(users)} processes name it` }; return; }
  let problem: string | undefined;
  try { problem = inUse() ?? removeUnpacked(releaseDir); } catch (error) { problem = `release reference read failed: ${message(error)}`; }
  receipt.refusedRelease = problem === undefined ? { path: releaseDir, removed: true } : { path: releaseDir, removed: false, reason: problem };
}

/** The rollback can still need the candidate's bin to restore stores. */
class InstallRefused extends Error {
  readonly freeTarget: () => Promise<void>;
  /** Only exit 6 (host-state-changed) opens the zero-write restart path on the herdr track. */
  readonly bothTracks: boolean;
  constructor(text: string, freeTarget: () => Promise<void>, bothTracks = false) {
    super(text);
    this.freeTarget = freeTarget;
    this.bothTracks = bothTracks;
  }
}

/** Install, start the Cairn tasks and check readiness. */
export async function deploy(run: Run, checked: Checked, bin: string, releaseDir: string, io: DeployIo = WINDOWS_IO): Promise<string | void> {
  const { go, paths, digest, receipt, left, step, updateFacts, recoverable, checkStarts } = run;
  const held = recoverable === true;
  if (held) { publishHold(paths, digest, go, { releasePaths: io.releasePaths }); updateFacts?.({ held: true }); }
  const installed = run.installed ?? await installTarget(run, checked, bin, releaseDir, held, io);
  step("start-tasks");
  const started = await startAndCheck(updateTaskIo({ paths, digest, recoverable }, io), go, checked, cairnTasks(go), go.target.sha, left(START_TASKS_MS), false, [], checkStarts, held);
  receipt.tasks = started.tasks;
  receipt.served = started.served;
  if (started.problem !== undefined) throw new Error(started.problem);
  receipt.servedAt ??= new Date().toISOString();
  return installed.warning ?? undefined;
}

async function installTarget({ go, paths, digest, receipt, left, step, updateFacts, hostStateFile, recoverable, flushJournal, replayInstall }: Run,
  checked: Checked, bin: string, releaseDir: string, held: boolean, io: DeployIo): Promise<{ warning: string | null }> {
  const plan = trackPlan(go);
  if (replayInstall && plan.agentGate) {
    const problems = await checked.readAgents(left);
    if (problems.length > 0) throw new Refused(problems.join("; "));
  }
  step("install");
  await flushJournal?.();
  const log = win32.join(paths.owned, `${digest}.install.log`);
  const argv = [...hostInstallArguments(bin, checked.managedHerdr, [...plan.installFlags, ...(held ? ["--update-hold"] : [])]), ...(hostStateFile === undefined ? [] : ["--expect-host-state", hostStateFile])];
  const options = { cwd: releaseDir, log, env: cairnEnv(paths) };
  const install = await (recoverable && (io === WINDOWS_IO || io.launchUpdateChild !== undefined) ? runUpdateChild({ paths, digest }, io, process.execPath, argv, left(INSTALL_MS), {
    ...options, acceptedExit: 5, onUpdateResult: (result) => {
      try {
        if (result.timedOut) throw new Error("install timed out");
        requireInstallResult(result, receipt, () => Promise.resolve());
      }
      catch (error) { recordUpdateFailure(paths, digest, error); }
    },
  })
    : io.runChild(process.execPath, argv, left(INSTALL_MS), options));
  receipt.install = { code: install.code, timedOut: install.timedOut, log };
  const resumeIssues = (install.stderr ?? "").split(/\r?\n/u).flatMap((line) => {
    const coded = /^herdr-resume-(unconfirmed|defaulted) \(([^)]+)\): (\S+): (.+)$/u.exec(line);
    return coded === null ? [] : [{ status: coded[1], paneId: coded[2], name: coded[3], reason: coded[4] }];
  });
  if (resumeIssues.length > 0 || install.code === 5) receipt.herdrResumeIssues = resumeIssues;
  try {
    await requireCompletedInstall(install, { paths, digest, receipt, left, recoverable }, bin, releaseDir, go.rollback.sha, io);
  } finally {
    if (go.track === "herdr") receipt.herdrAfter = await readSnapshot(checked.readHerdr, left);
    updateFacts?.({ ...(go.track === "herdr" ? { herdrAfter: receipt.herdrAfter } : {}), ...(resumeIssues.length > 0 ? { resumeIssues } : {}) });
  }
  const warning = install.code !== 5 ? null : resumeIssues.length > 0 ? "Installer reported unconfirmed resumes" : "Installer reported exit 5 without resume details";
  const installed = { warning };
  updateFacts?.({ installed, installResumeIssues: resumeIssues });
  return installed;
}

async function requireCompletedInstall(install: ChildResult, { paths, digest, receipt, left, recoverable }: Pick<Run, "paths" | "digest" | "receipt" | "left" | "recoverable">,
  bin: string, releaseDir: string, rollbackSha: string, io: DeployIo): Promise<void> {
  try {
    if (install.timedOut) throw new Error("install timed out");
    requireInstallResult(install, receipt, () => releaseRefusedTarget(io, releaseDir, receipt, left, () => releaseInUse(releaseDir, { ...releasePaths(io, paths), rollbackSha })));
  } catch (error) {
    if (recoverable) recordUpdateFailure(paths, digest, error);
    if (!install.timedOut) throw error;
    const residual = await io.powershell(String.raw`[pscustomobject]@{count=@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:CAIRN_RUNNER_BIN) }).Count} | ConvertTo-Json -Compress`, { CAIRN_RUNNER_BIN: bin }, left(RESIDUAL_CHECK_MS));
    throw new Error(`install timed out; ${String(residual.count)} installer processes left after taskkill`, { cause: error });
  }
}

function requireInstallResult(install: ChildResult, receipt: Record<string, unknown>, freeTarget: () => Promise<void>): void {
  if (install.code === HOST_STATE_CHANGED_EXIT_CODE) {
    const stderr = install.stderr ?? "";
    const drift = hostStateChangedRefusal(stderr);
    const unverified = drift === undefined ? hostStateUnverifiedRefusal(stderr) : undefined;
    if (drift !== undefined) receipt.hostStateChanged = drift.inputs;
    else if (unverified !== undefined) receipt.hostStateUnverified = unverified.line;
    const summary = drift?.line ?? unverified?.line ?? `host state changed before install (exit ${String(install.code)})`;
    throw new InstallRefused(`${summary}; install exited ${String(install.code)}`, freeTarget, true);
  }
  if (install.code !== 0 && install.code !== 5) {
    const refusal = installRefusal(install.stderr ?? "");
    if (refusal === undefined) throw new Error(installExitReason(install.code));
    receipt.installRefusal = { code: refusal.code, cause: refusal.cause };
    throw new InstallRefused(`${refusal.line}; install exited ${String(install.code)}; a release that changes Herdr needs --track herdr`, freeTarget);
  }
}

const cairnEnv = (paths: Pick<Paths, "profile">, pathApi: Pick<typeof win32, "join"> = win32): NodeJS.ProcessEnv => ({ ...process.env, XDG_CONFIG_HOME: pathApi.join(paths.profile, ".config") });
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Every Cairn task but cairn.herdr, on both tracks: the backup needs the sidecar stopped, and Herdr's panes must live. */
const cairnTasks = (go: Pick<Go, "expectedTasks">): string[] => go.expectedTasks.filter((name) => name !== "cairn.herdr");
const tasksToStop = (go: Pick<Go, "expectedTasks">, keepRunning: readonly string[] = []): string[] =>
  cairnTasks(go).filter((name) => !keepRunning.includes(name));

/** A failed install or a restore that stopped can leave a task off or take it away, so on the way back that counts as stopped. */
const STOPPED = { before: ["Ready", "Disabled"], wayBack: ["Ready", "Disabled", "Gone"] };

/** A way back also stops every other Cairn service that runs by then, because the restore refuses beside one. Returns all it stopped. */
async function stopTasks(io: DeployIo, names: string[], timeoutMs: number, wayBack = false, disable = false): Promise<{ stopped: string[]; stoppingAt: string }> {
  if (names.length === 0 && !wayBack) return { stopped: [], stoppingAt: new Date(io.now()).toISOString() };
  const { tasks, stoppingAt } = await io.powershell(TASKS_STOP_SCRIPT, { CAIRN_RUNNER_STOP: names.join(","), ...wayBack ? { CAIRN_RUNNER_STOP_RUNNING: "1" } : {}, ...disable ? { CAIRN_RUNNER_DISABLE: "1" } : {} }, timeoutMs);
  const states = tasks as Record<string, string>, stopped = [...new Set([...names, ...Object.keys(states)])];
  const accepted = disable ? ["Disabled", ...wayBack ? ["Gone"] : []] : STOPPED[wayBack ? "wayBack" : "before"];
  const running = stopped.filter((name) => !(names.includes(name) ? accepted : STOPPED.wayBack).includes(states[name] ?? ""));
  if (running.length > 0) throw new Error(`tasks did not stop: ${running.join(",")}`);
  return { stopped, stoppingAt: String(stoppingAt) };
}

/** What an update stops, written before its first stop. Every way back starts these tasks again, and no others. */
export type StoppedTasks = { digest: string; at: string; target: string; rollback: string; tasks: string[] };
const stoppedFile = ({ owned }: Pick<Paths, "owned">, digest: string): string => join(owned, `${digest}.stopped.json`);

function readStopped(paths: Paths, digest: string): string[] {
  const path = stoppedFile(paths, digest);
  if (existsSync(path)) return (readJson(path) as StoppedTasks).tasks;
  const archived = join(paths.root, `go-${digest}.json`);
  const bytes = readFileSync(existsSync(archived) ? archived : paths.go);
  if (sha256(bytes) !== digest) throw new Error("The go file belongs to another update");
  return cairnTasks({ expectedTasks: readExpectedTasks((JSON.parse(bytes.toString("utf8")) as Record<string, unknown>).expectedTasks) });
}

function writeStopped({ go, paths, digest }: Run, now: number): void {
  const stopped = { digest, at: new Date(now).toISOString(), target: go.target.sha, rollback: go.rollback.sha, tasks: cairnTasks(go) };
  replaceFile(stoppedFile(paths, digest), JSON.stringify(stopped));
}

/** Starts `start`, then requires `sha` served healthy and after that every expected task Running, before the time is up. */
async function startAndCheck(io: DeployIo, go: Pick<Go, "expectedTasks" | "accessVerification">, checked: Pick<Checked, "configPath">, start: string[], sha: string, timeoutMs: number, partialStop = false, keepRunning: readonly string[] = [], firstServing?: () => void, heldOk = false, observe?: (reading: Awaited<ReturnType<typeof loopbackRead>>) => void) {
  const began = io.now();
  const remaining = (ceiling = timeoutMs) => Math.max(1, Math.min(ceiling, began + timeoutMs - io.now()));
  const startTasks = (names: string[], budget: number) => names.length === 0 ? Promise.resolve({ skipped: [] })
    : io.powershell(START_TASKS_SCRIPT, { CAIRN_RUNNER_START: names.join(",") }, budget);
  const announceFirstServing = () => {
    firstServing?.();
    firstServing = undefined;
  };
  const phaseTasks = (names: string[]) => names.filter((name) => !heldOk || name !== NOTIFY_TASK);
  const expected = phaseTasks(go.expectedTasks), taskNames = [...expected, ...heldOk ? [NOTIFY_TASK] : []];
  const first = await startTasks(phaseTasks(start), timeoutMs);
  let skipped = partialStop ? (first.skipped as string[]).filter((name) => !keepRunning.includes(name)) : [];
  const taskLimit = Math.min(timeoutMs, TASKS_RUNNING_MS);
  let tasks: Record<string, string> | undefined;
  const healthyBuild = (served: Awaited<ReturnType<typeof loopbackRead>>) => served.served === sha && served.health === "ok"
    && matchesAccessVerification(go.accessVerification, served.accessVerification) && (served.held === true) === heldOk;
  const missing = () => expected.filter((name) => tasks?.[name] !== "Running");
  const readTasks = (healthy: boolean) => taskNames.length > 0 && (healthy || skipped.length > 0 || missing().length > 0);
  const holdProblem = () => heldOk && !STOPPED.wayBack.includes(tasks?.[NOTIFY_TASK] ?? "")
    ? `${NOTIFY_TASK} is ${tasks?.[NOTIFY_TASK] ?? "unreadable"} while the host is held` : undefined;
  for (;;) {
    const served = await io.loopbackRead(checked.configPath, remaining(LOOPBACK_READ_MS));
    observe?.(served);
    const healthy = healthyBuild(served);
    if (healthy) announceFirstServing();
    if (readTasks(healthy)) {
      tasks = (await io.powershell(TASK_STATES_SCRIPT, { CAIRN_RUNNER_TASKS: taskNames.join(",") }, remaining())).tasks as Record<string, string>;
    }
    const notRunning = missing(), spent = io.now() - began;
    // A task can still say Running while the failed stop is taking effect.
    const retry = skipped.filter((name) => tasks?.[name] === "Ready");
    if (retry.length > 0 && spent < taskLimit) {
      const retried = await startTasks(retry, remaining(taskLimit - spent));
      skipped = [...skipped.filter((name) => !retry.includes(name)), ...retried.skipped as string[]];
    }
    if (healthy && notRunning.length === 0 && (skipped.length === 0 || spent >= taskLimit)) return { tasks, served, problem: holdProblem() };
    if (notRunning.length > 0 && spent >= taskLimit) return { tasks, served, problem: `tasks not Running: ${notRunning.join(",")}` };
    if (spent >= timeoutMs) return { tasks, served, problem: "served stamp or health is wrong" };
    await io.pause(remaining(spent < taskLimit ? Math.min(SERVED_RETRY_MS, taskLimit - spent) : SERVED_RETRY_MS));
  }
}

// Keep XML bytes intact when stdout splits a Unicode character across chunks.
const EXPORT_TASKS_SCRIPT = String.raw`$definitions=@{}
foreach($name in ($env:CAIRN_RUNNER_EXPORT -split ',')){
  $xml=Export-ScheduledTask -TaskPath '\' -TaskName $name
  $definitions[$name]=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($xml))
}
[pscustomobject]@{definitions=$definitions} | ConvertTo-Json -Compress -Depth 3`;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** What ends the restore of a set after a restart, when the go file may be another one. */
type UpdateFacts = { bin: string; releaseDir: string; configPath: string; go: Pick<Go, "track" | "target" | "rollback" | "accessVerification"> };
const FACTS_FILE = "update.json";
/** The restore writes it before its first change and removes it at its end; a test keeps it equal to the product's name. */
export const RESTORE_PLAN_FILE = "restore-plan.json";
const RESTORE_DONE_FILE = "restore-done.json";
const PENDING_SAVE = /^save-[a-f0-9]{64}$/u;
const SAVED_SET = /^([0-9a-f]{64})\.stores$/u;
const HOST_STATE_FILE = /^([0-9a-f]{64})\.host-state\.json$/u;

/** The digests of the updates whose saved set holds a restore that began and did not end. */
function unfinishedRestores({ owned }: Paths): string[] {
  if (!existsSync(owned)) return [];
  return readdirSync(owned).flatMap((name) => existsSync(join(owned, name, RESTORE_PLAN_FILE)) ? SAVED_SET.exec(name)?.[1] ?? [] : []);
}

type StoreBackup = { folder: string; recoverRefusal?: (bothTracks?: boolean) => Promise<{ skip?: string; problem?: string }> };

class HostStateFailure extends Error {
  readonly exitCode: number | null;
  readonly lines: readonly string[];
  constructor(message: string, exitCode: number | null, lines: readonly string[]) {
    super(message);
    this.exitCode = exitCode;
    this.lines = lines;
  }
}

class RollbackUnsafe extends Error {}
class UpdateChildBusy extends Error {}
function deferUpdateChild(error: UpdateChildBusy): 0 {
  if (error.cause !== undefined) throw error;
  return 0;
}
class RestoreAdmissionRefused extends Error {}
class RestoreAdmissionFailed extends Error {}

/** Saves or restores the host's state with the target's command, which runs no installer. */
async function hostState(io: DeployIo, paths: Paths, bin: string, releaseDir: string, args: string[], timeoutMs: number, digest?: string): Promise<string[]> {
  const argv = ["--disable-warning=ExperimentalWarning", bin, "host-state", ...args], options = { cwd: releaseDir, env: cairnEnv(paths) };
  const result = await (digest === undefined || io !== WINDOWS_IO ? io.runChild(process.execPath, argv, timeoutMs, options)
    : runUpdateChild({ paths, digest }, io, process.execPath, argv, timeoutMs, options));
  const lines = (result.stderr ?? "").split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== "");
  // Its progress lines frame the cause. An error outside the command carries the same prefix.
  const cause = lines.filter((line) => !line.startsWith("cairn: ")), said = (cause.length > 0 ? cause : lines).join(" ");
  if (!result.timedOut && result.code === HOST_STATE_RESTORE_WAIT_EXIT_CODE && args[0] === "restore") {
    throw new RestoreAdmissionRefused(said || "The restore must wait.");
  }
  if (result.timedOut || result.code !== 0) {
    throw new HostStateFailure(`host-state ${args[0]} ${result.timedOut ? "timed out" : `exited ${String(result.code)}`}${said ? `: ${said}` : ""}`,
      result.timedOut ? null : result.code, cause);
  }
  return result.stdout.trim().split(/\r?\n/u);
}

/** The sidecar reads this and tells open pages; a test keeps it equal to the product's name. */
export const UPDATE_NOTICE_FILE = "update-notice.json";

/** Median seconds from the task stop to the new build served, over the last five updates of this track. */
export function usualUpdateSeconds(receipts: string, track: Track): number | undefined {
  const past = readdirSync(receipts).filter((name) => name.endsWith(".json")).flatMap((name) => {
    try {
      const receipt = readJson(join(receipts, name));
      if (receipt.outcome !== "DONE" || receipt.track !== track || typeof receipt.servedAt !== "string") return [];
      const steps = readFileSync(join(receipts, name.replace(/\.json$/u, ".steps.jsonl")), "utf8").split("\n").filter(Boolean);
      const stopped = steps.map((line) => JSON.parse(line) as { step?: string; at?: string }).find((line) => line.step === "stop-tasks");
      const seconds = (Date.parse(receipt.servedAt) - Date.parse(stopped?.at ?? "")) / 1000;
      return Number.isFinite(seconds) && seconds > 0 ? [{ at: receipt.servedAt, seconds }] : [];
    } catch (error) {
      // A receipt that can't be read only leaves the estimate, never stops the update.
      console.error(`Skipped ${name} for the usual update time: ${message(error)}`);
      return [];
    }
  }).sort((first, second) => second.at.localeCompare(first.at)).slice(0, 5).map((run) => run.seconds).sort((first, second) => first - second);
  if (past.length === 0) return undefined;
  const middle = Math.floor(past.length / 2);
  return Math.max(1, Math.round(past.length % 2 === 1 ? past[middle]! : (past[middle - 1]! + past[middle]!) / 2));
}

function readRestoreAdmission(paths: Paths, bin: string, releaseDir: string, backup: string, timeout: number): Promise<ChildResult> {
  return runCairnCommand(bin, ["host-state", "check-restore", backup], releaseDir, cairnEnv(paths), timeout);
}

// Task Scheduler keeps the task visible to the move while the runner stops and restarts services.
async function checkRestoreAdmission(read: typeof readRestoreAdmission, paths: Paths, bin: string, releaseDir: string, backup: string, timeout: number): Promise<void> {
  try {
    const answer = await read(paths, bin, releaseDir, backup, timeout);
    const reason = answer.stderr?.trim();
    if (!answer.timedOut) {
      if (answer.code === HOST_STATE_RESTORE_WAIT_EXIT_CODE) throw new RestoreAdmissionRefused(reason || "The restore must wait.");
      if (answer.code === 64) {
        const usage = reason?.split(/\r?\n/u).map(line => line.trim());
        if (usage?.includes(LEGACY_RESTORE_USAGE) && !usage.includes(RESTORE_CHECK_USAGE)) return;
      }
      if (answer.code === 0 && answer.stdout.split(/\r?\n/u).includes(HOST_STATE_RESTORE_READY)) return;
    }
    throw new Error(reason || (answer.timedOut ? "The restore check timed out." : "The restore check did not confirm admission."));
  } catch (error) {
    if (error instanceof RestoreAdmissionRefused) throw error;
    throw new RestoreAdmissionFailed(message(error), { cause: error });
  }
}

/** Words for open pages only, so a failure is recorded and the update goes on. */
async function announceUpdate({ go, paths, receipt }: Pick<Run, "go" | "paths" | "receipt">, io: DeployIo): Promise<void> {
  try {
    const notice = join(dirname(releasePaths(io, paths).recordPath), UPDATE_NOTICE_FILE);
    const usualSeconds = usualUpdateSeconds(paths.receipts.run, go.track);
    writeFileSync(notice, JSON.stringify({ writtenAt: new Date().toISOString(), ...(usualSeconds === undefined ? {} : { usualSeconds }) }));
    receipt.updateNotice = notice;
    await io.pause(UPDATE_NOTICE_MS);
  } catch (error) { receipt.updateNoticeProblem = message(error); }
}

function clearUpdateNotice(receipt: Record<string, unknown>, keepPath = false): void {
  if (typeof receipt.updateNotice !== "string") return;
  const notice = receipt.updateNotice;
  if (!keepPath) delete receipt.updateNotice;
  try { rmSync(notice, { force: true }); } catch (error) { receipt.updateNoticeProblem = message(error); }
}

const hostFingerprintReader = ({ go, paths, left }: Pick<Run, "go" | "paths" | "left">, configPath: string, io: DeployIo) =>
  async () => {
    try {
      const { releases, recordPath } = releasePaths(io, paths);
      const config = sha256(readFileSync(configPath));
      const record = readFileSync(recordPath);
      const fields: unknown = JSON.parse(record.toString("utf8"));
      if (!isRecord(fields)) throw new Error("install record is not an object");
      const link = fields.releaseLink;
      if (link !== undefined && !isRecord(link)) throw new Error("install record releaseLink is not an object");
      const intended = link?.intended;
      if (intended !== undefined && intended !== null && typeof intended !== "string") throw new Error("install record releaseLink.intended is invalid");
      const current = sha256(Buffer.from(realpathSync.native(join(releases, "current"))));
      const { definitions } = await io.powershell(EXPORT_TASKS_SCRIPT, { CAIRN_RUNNER_EXPORT: go.expectedTasks.join(",") }, left(TASK_EXPORT_MS));
      const taskDigests = Object.fromEntries(go.expectedTasks.map((name) => {
        const encoded = isRecord(definitions) ? definitions[name] : undefined;
        const xml = typeof encoded === "string" ? Buffer.from(encoded, "base64") : Buffer.alloc(0);
        if (xml.length === 0 || xml.toString("base64") !== encoded) throw new Error(`task definition unavailable: ${name}`);
        const task = xml.toString("utf8").replace(/(<Settings>(?:(?!<\/Settings>)[\s\S])*?<Enabled>)false(<\/Enabled>)/u, "$1true$2");
        return [name, sha256(Buffer.from(task))];
      }));
      return { config, record: sha256(record), intended: intended == null ? null : sha256(Buffer.from(intended)), current, tasks: taskDigests };
    } catch (error) { return { error: message(error) }; }
  };

/**
 * Stops the Cairn tasks and saves the host's state with the target's command into a new private folder. On a failure it starts
 * the tasks again: a host back on the rollback release is Refused; anything else is FAILED.
 * Returns undefined, with nothing stopped, when a review judge has started in the meantime.
 */
export async function saveStores(run: Run, checked: Checked, bin: string, releaseDir: string, io: DeployIo = WINDOWS_IO): Promise<StoreBackup | undefined> {
  const { go, paths, digest, receipt, left, step } = run;
  const tasksIo = updateTaskIo(run, io);
  const fingerprint = hostFingerprintReader(run, checked.configPath, io);
  const before = await fingerprint();
  receipt.hostBeforeInstall = before;
  run.updateFacts?.({ hostBeforeInstall: before });
  const restart = async (name: string, partialStop = false) => {
    step(name);
    try {
      const started = await startAndCheck(tasksIo, run.go, checked, cairnTasks(run.go), go.rollback.sha, left(START_TASKS_MS), partialStop, run.keepRunning);
      receipt.tasks = started.tasks;
      receipt.served = started.served;
      return started.problem;
    } catch (error) {
      if (run.recoverable) await requireRestartChildGone(paths, digest, io, error);
      return message(error);
    }
  };
  let running: string[];
  // Before the last look for judges, so nothing slow stands between that look and the stop.
  try { running = (await io.powershell(RUNNING_TASKS_SCRIPT, {}, left(RUNNING_TASKS_READ_MS))).running as string[]; }
  catch (error) { throw new Refused(`running tasks are unreadable: ${message(error)}`, { cause: error }); }
  const expectedTasks = [...new Set([...go.expectedTasks, ...running])];
  // The reads may take their whole time. Outside the try, because no task has stopped yet.
  requireTimeToSwitch({ left, receipt });
  await announceUpdate({ go, paths, receipt }, io);
  let lookedAt: number;
  try {
    requireTimeToSwitch({ left, receipt });
    lookedAt = io.now();
    if (liveJudges(checked) !== undefined) { clearUpdateNotice(receipt); return undefined; }
    run.go = { ...go, expectedTasks };
    run.updateFacts?.({ tasks: run.go.expectedTasks });
    try { writeStopped(run, lookedAt); } catch (error) { throw new Refused(`the list of what to stop cannot be written: ${message(error)}`, { cause: error }); }
    try { step("stop-tasks"); await run.flushJournal?.(); } catch (error) { throw new Refused(`the run journal or step log cannot be written: ${message(error)}`, { cause: error }); }
    run.markPastStop?.();
  } catch (error) {
    clearUpdateNotice(receipt);
    throw error;
  }
  let stopped = false;
  try {
    const { stoppingAt } = await stopTasks(tasksIo, tasksToStop(run.go, run.keepRunning), left(STOP_TASKS_MS));
    stopped = true;
    receipt.judgeLook = { at: new Date(lookedAt).toISOString(), stoppingAt, gapMs: Date.parse(stoppingAt) - lookedAt };
    const folder = await finishStoreSave(run, checked, bin, releaseDir, io);
    return { folder, recoverRefusal: async (bothTracks = false) => {
      if (!bothTracks && go.track !== "cairn") return { skip: "direct refusal restart only applies to cairn track" };
      const after = await fingerprint();
      receipt.hostAfterRefusal = after;
      const skip = refusalFingerprintProblem(before, after);
      if (skip !== undefined) return { skip };
      if (run.recoverable) decideUpdate(paths, digest, { word: "go back",
        reason: readDecision(paths, digest)?.reason ?? "The candidate installer refused", restartOld: true });
      const problem = await restart("refused-restart");
      return problem === undefined ? {} : { problem };
    } };
  } catch (error) {
    if (error instanceof UpdateChildBusy) throw error;
    if (run.recoverable) {
      decideUpdate(paths, digest, { word: "go back", reason: message(error), restartOld: true });
      if (await waitForUpdateChild(paths, digest, io)) throw error;
    }
    const problem = await restart("restart-tasks", !stopped);
    if (problem === undefined) throw new Refused(message(error));
    throw new Error(`${message(error)}; ${problem}`, { cause: error });
  }
}

function refusalFingerprintProblem(before: unknown, after: Awaited<ReturnType<ReturnType<typeof hostFingerprintReader>>>): string | undefined {
  if (!isRecord(before) || typeof before.error === "string" || "error" in after) {
    return `host fingerprint unavailable: ${isRecord(before) && typeof before.error === "string" ? before.error : after.error ?? "saved fingerprint is missing"}`;
  }
  if (before.intended !== null) return "install record already had an intended release";
  const changed = Object.keys(after).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key as keyof typeof after]));
  return changed.length > 0 ? `host fingerprints changed: ${changed.join(", ")}` : undefined;
}

function clearPendingSave(folder: string): void {
  const problem = removeUnpacked(folder);
  if (problem !== undefined) throw new Error(problem);
}
async function finishStoreSave(run: Run, checked: Checked, bin: string, releaseDir: string, io: DeployIo): Promise<string> {
  const { go, paths, digest, receipt, left, step } = run;
  const folder = join(paths.owned, `${digest}.stores`);
  step("store-backup");
  await run.flushJournal?.();
  receipt.storeBackup = { path: folder };
  const published = existsSync(folder);
  const pending = run.recoverable && !published ? join(paths.owned, `save-${digest}`) : folder;
  const marker = join(pending, "update-save");
  if (!run.recoverable || !existsSync(marker)) {
    if (run.recoverable && published) throw new Error("The saved set does not belong to this update");
    if (run.recoverable) clearPendingSave(pending);
    const lines = await hostState(io, paths, bin, releaseDir, ["save", pending, ...run.recoverable ? ["--for-update"] : []], left(HOST_STATE_MS), run.recoverable ? digest : undefined);
    receipt.storeBackup = { path: folder, lines };
  }
  const facts: UpdateFacts = { bin, releaseDir, configPath: checked.configPath, go: { track: go.track, target: go.target, rollback: go.rollback, accessVerification: go.accessVerification } };
  if (run.recoverable) {
    if ((existsSync(marker) && readFileSync(marker, "utf8") !== digest) || !existsSync(join(pending, "set.json"))) throw new Error("The saved set is incomplete or belongs to another update");
    await stopTasks(updateTaskIo(run, io), tasksToStop(go, run.keepRunning), left(STOP_TASKS_MS), false, true);
    writeOnce(marker, digest);
    replaceFile(join(pending, FACTS_FILE), JSON.stringify(facts));
    if (!published) whileHeld(() => renameSync(pending, folder));
  } else writeFileSync(join(folder, FACTS_FILE), JSON.stringify(facts), { flag: "wx" });
  run.updateFacts?.({ backupFolder: folder });
  return folder;
}

/** What a way back needs of its run, also when it goes on after a restart. */
type WayBack = Pick<Run, "paths" | "step" | "receipt"> & { go: UpdateFacts["go"] & Pick<Go, "expectedTasks">; digest?: string };

/**
 * The new release may start again only while the link names it: a failed install points it back, and so does a restore that
 * fails after it removed its plan. The restore writes that plan before its first change.
 */
function changedNothing({ paths, receipt }: WayBack, error: unknown, releaseDir: string, backup: string, io: DeployIo): boolean {
  try {
    if (realpathSync.native(join(releasePaths(io, paths).releases, "current")) !== realpathSync.native(releaseDir)) return false;
    const planPath = join(backup, RESTORE_PLAN_FILE);
    if (lstatSync(planPath, { throwIfNoEntry: false }) === undefined) return true;
    // Exit 2 over a plan without a step: an earlier run at most switched tasks off, and somebody wrote since.
    return error instanceof HostStateFailure && error.exitCode === 2 && readJson(planPath).step === undefined;
  } catch (unread) {
    receipt.restoreUnclear = message(unread);
    return false;
  }
}

function finishedRestoreLines(backup: string): string[] | undefined {
  const finished = join(backup, RESTORE_DONE_FILE);
  if (existsSync(finished)) {
    const plan = readJson(finished);
    if (plan.step !== "files" || !Array.isArray(plan.completedLines) || !plan.completedLines.every((line: unknown) => typeof line === "string")) {
      throw new RollbackUnsafe(`Restore result is damaged: ${finished}`);
    }
    return plan.completedLines;
  }
  return undefined;
}

function recordRestoreRefusal(error: unknown, receipt: Record<string, unknown>): void {
  if (!(error instanceof HostStateFailure) || ![2, 3, 4].includes(error.exitCode ?? 0)) return;
  receipt.restoreRefusal = error.lines;
  const command = error.lines.find((line) => / --replace-changed$/u.test(line));
  if (command !== undefined) receipt.restoreCommand = command;
}

function requireStoppedHold(paths: Paths, digest: string, stopped: string[]): true {
  if (stopped.length === 0 || readDecision(paths, digest)?.word !== "go back") throw new RollbackUnsafe("Held restore requires stopped tasks and a go-back decision");
  return true;
}

async function restoreForRollback(run: WayBack, checked: Pick<Checked, "configPath">, bin: string, releaseDir: string, backup: string, stopped: string[],
  budget: Run["left"], io: DeployIo, recoverable = false, tasksIo = io): Promise<string[]> {
  const { go, paths, step, receipt, digest } = run;
  step("rollback-restore");
  const finished = finishedRestoreLines(backup);
  if (finished !== undefined) return finished;
  const held = digest !== undefined && isHeldRun(paths, digest, { releasePaths: io.releasePaths });
  const fromHold = held && requireStoppedHold(paths, digest, stopped);
  try {
    return await hostState(io, paths, bin, releaseDir, ["restore", backup, ...(fromHold ? ["--from-update-hold"] : [])], budget(HOST_STATE_MS), recoverable ? digest : undefined);
  } catch (error) {
    if (error instanceof UpdateChildBusy || error instanceof RestoreAdmissionRefused) throw error;
    if (recoverable) recordRestoreRefusal(error, receipt);
    if (changedNothing(run, error, releaseDir, backup, io)) {
      step("rollback-refused-restart");
      try {
        const started = await startAndCheck(tasksIo, go, checked, stopped, go.target.sha, budget(START_TASKS_MS), false, [], undefined, held);
        receipt.rollbackRestart = { ...started, healthy: started.problem === undefined };
        // The new release stays, so no sign-in may try that restore again.
        if (started.problem === undefined) rmSync(join(backup, RESTORE_PLAN_FILE), { force: true });
      } catch (failure) { receipt.rollbackRestart = { healthy: false, problem: await restartFailure(run, tasksIo, failure) }; }
    } else if (recoverable && (!(error instanceof HostStateFailure) || ![2, 3, 4].includes(error.exitCode ?? 0))) {
      throw error;
    }
    throw new RollbackUnsafe(message(error), { cause: error });
  }
}

type HerdrBaseline = Pick<HerdrSnapshot, "pid" | "createdAt"> & { panes: PaneTerminal[] };
type RollbackStartup = { baseline?: HerdrBaseline; baselineBootId?: string; baselineAfterRestore?: true; herdrStopped?: true };
type SavedRollbackStartup = { path: string; state: RollbackStartup; problem?: Error };

class RestoredHerdrFailure extends Error {}

function rollbackStartup(backup: string, filesBack: boolean): SavedRollbackStartup {
  const path = join(backup, "rollback-start.json");
  try { return { path, state: readRollbackStartup(path) }; }
  catch (error) {
    if (!filesBack) throw error;
    return { path, state: {}, problem: new Error(`Rollback startup record: ${message(error)}`, { cause: error }) };
  }
}

function readRollbackStartup(path: string): RollbackStartup {
  if (!existsSync(path)) return {};
  const { baseline, baselineBootId, baselineAfterRestore, herdrStopped } = readJson(path);
  if ((baselineBootId !== undefined && readBootIdentity(baselineBootId) === undefined) ||
    (baselineAfterRestore !== undefined && baselineAfterRestore !== true) || (herdrStopped !== undefined && herdrStopped !== true) || (baseline !== undefined &&
    (!isRecord(baseline) || !Number.isSafeInteger(baseline.pid) || typeof baseline.createdAt !== "string" ||
      !Array.isArray(baseline.panes) || !baseline.panes.every((pane: unknown) => isRecord(pane) &&
        typeof pane.pane === "string" && typeof pane.terminalId === "string")))) {
    throw new RollbackUnsafe(`Rollback startup record is damaged: ${path}`);
  }
  return { baseline, baselineBootId, baselineAfterRestore, herdrStopped } as RollbackStartup;
}

async function rollbackBoot({ paths, receipt, left }: Run, io: DeployIo): Promise<string | undefined> {
  try {
    const budget = left(FACTS_READ_MS);
    if (budget <= 0) throw new Error("no time left");
    const current = readBootIdentity((await readRecoveryFacts(paths, io, budget)).bootIdentity);
    receipt.herdrRollbackBootProblem = current === undefined ? "current Windows boot identity is unavailable" : undefined;
    return current;
  } catch (error) {
    receipt.herdrRollbackBootProblem = `current Windows boot identity is unreadable: ${message(error)}`;
    return undefined;
  }
}

async function herdrBaseline(run: Run, checked: Checked, io: DeployIo, filesRestored: boolean,
  startup?: { path: string; state: RollbackStartup }): Promise<HerdrBaseline> {
  const { receipt, left, rollbackRecovery } = run;
  const saved = startup?.state.baseline;
  const currentBoot = startup === undefined ? undefined : await rollbackBoot(run, io);
  const savedBoot = saved === undefined ? readBootIdentity(rollbackRecovery?.bootId) : startup?.state.baselineBootId;
  const rebooted = savedBoot !== undefined && currentBoot !== undefined && savedBoot !== currentBoot;
  let entry = await readSnapshot(checked.readHerdr, left);
  receipt.herdrRollbackEntry = entry;
  if (rebooted && rollbackHerdrReadProblem(entry) !== undefined) entry = await waitForRollbackHerdr(run, checked, io, entry);
  if (saved !== undefined && !rebooted) {
    const bootProblem = receipt.herdrRollbackBootProblem;
    requireRollbackHerdr(saved, entry, filesRestored && savedBoot !== undefined && typeof bootProblem === "string" ? bootProblem : undefined);
    return saved;
  }

  const problem = rollbackHerdrReadProblem(entry);
  const installed = receipt.herdrAfter as HerdrRead | undefined;
  if (!rebooted && (problem !== undefined || (installed && !("error" in installed) && !("error" in entry) && !sameHerdr(installed, entry)))) {
    const reason = problem ?? "Herdr changed again before rollback";
    const bootProblem = savedBoot === undefined ? "saved Windows boot identity is unavailable" : receipt.herdrRollbackBootProblem;
    throw new Error(rollbackRecovery === undefined || typeof bootProblem !== "string" ? reason : `${reason}: ${bootProblem}`);
  }
  if ("error" in entry || entry.panes === undefined) throw new Error(rollbackHerdrReadProblem(entry));
  const baseline = { pid: entry.pid, createdAt: entry.createdAt, panes: entry.panes };
  const baselineBootId = currentBoot ?? savedBoot;
  if (startup !== undefined && baselineBootId !== undefined) {
    Object.assign(startup.state, { baseline, baselineBootId, baselineAfterRestore: filesRestored || undefined });
    replaceFile(startup.path, JSON.stringify(startup.state));
  }
  return baseline;
}

function requireRollbackHerdr(baseline: HerdrBaseline, reading: HerdrRead, bootProblem?: string): void {
  if ("error" in reading || reading.panes === undefined) throw new Error(rollbackHerdrReadProblem(reading));
  if (!sameHerdr(baseline, reading) || !sameTerminals(baseline.panes, reading.panes)) {
    throw new Error(["Herdr identity or panes changed during rollback", bootProblem].filter(Boolean).join("; "));
  }
  if (bootProblem !== undefined) throw new Error(bootProblem);
}

function rollbackHerdrReadProblem(entry: HerdrRead): string | undefined {
  if ("error" in entry) return `Herdr rollback baseline: ${entry.error}`;
  return entry.panes === undefined ? "Herdr rollback panes are unreadable" : undefined;
}

async function waitForRollbackHerdr({ receipt, left }: Pick<Run, "receipt" | "left">, checked: Checked, io: DeployIo, entry: HerdrRead): Promise<HerdrRead> {
  const until = liveNow(io) + left(HERDR_RESUME_CHECK_MS);
  const remaining = (ceiling: number) => Math.min(left(ceiling), until - liveNow(io));
  while (remaining(SERVED_RETRY_MS) > 0) {
    await io.pause(remaining(SERVED_RETRY_MS));
    if (remaining(HERDR_RESUME_CHECK_MS) <= 0) break;
    entry = await readSnapshot(checked.readHerdr, remaining);
    receipt.herdrRollbackEntry = entry;
    if (rollbackHerdrReadProblem(entry) === undefined) return entry;
  }
  throw new Error(`Herdr did not become readable after Windows restarted: ${rollbackHerdrReadProblem(entry)}`);
}

/** Starts what the restore registered, and Herdr again only when its own task went back. */
async function startRestored({ go, step, receipt, digest, paths }: WayBack, checked: Pick<Checked, "configPath">, said: string[], start: string[],
  budget: Run["left"], io: DeployIo, startup?: { path: string; state: RollbackStartup }): Promise<boolean> {
  receipt.restored = said;
  const herdrWentBack = said.includes(HERDR_WENT_BACK);
  let herdrStopFailure: { cause: unknown } | undefined;
  if (herdrWentBack && startup?.state.herdrStopped !== true) {
    step("rollback-herdr-stop");
    try {
      await stopTasks(io, ["cairn.herdr"], budget(STOP_TASKS_MS));
      // Save the stop before any start. Start-ScheduledTask already skips a running task.
      if (startup !== undefined) replaceFile(startup.path, JSON.stringify({ ...startup.state, herdrStopped: true }));
    } catch (error) {
      if (startup === undefined || error instanceof UpdateChildBusy) throw error;
      herdrStopFailure = { cause: error };
    }
  }
  step("rollback-start");
  const { problem, tasks, served } = await startAndCheck(io, go, checked, herdrWentBack ? go.expectedTasks : start, go.rollback.sha, budget(START_TASKS_MS))
    .catch(async (error: unknown) => {
      if (digest !== undefined) await requireRestartChildGone(paths, digest, io, error);
      throw error;
    });
  Object.assign(receipt, { tasks, served });
  if (problem !== undefined) throw new Error(problem);
  // The restore ends with how a person starts Cairn, which is done now.
  receipt.restored = [...said, "Cairn was started again."];
  if (herdrStopFailure !== undefined) throw new RestoredHerdrFailure(`Herdr restart after restore: ${message(herdrStopFailure.cause)}`, herdrStopFailure);
  return herdrWentBack;
}

/** Puts the saved state back, release link and task definitions included, and starts the old release from it. Nothing is installed. */
export async function rollBack(run: Run, checked: Checked, bin: string, releaseDir: string, backup: string, io: DeployIo = WINDOWS_IO): Promise<void> {
  const { go, paths, left, step, receipt } = run;
  const tasksIo = updateTaskIo(run, io);
  const budget = (ceiling: number): number => {
    const remaining = left(ceiling);
    if (remaining <= 0) throw new Error("no time left");
    return remaining;
  };
  const finished = run.recoverable ? finishedRestoreLines(backup) : undefined;
  const filesRestored = finished !== undefined;
  const filesBack = filesRestored || (run.recoverable === true && readOptionalJson(join(backup, RESTORE_PLAN_FILE))?.step === "files");
  const startup = run.recoverable ? rollbackStartup(backup, filesBack) : undefined;
  const herdrTrack = go.track === "herdr";
  let stopped: string[] = [];
  if (!filesRestored) {
    step("rollback-check");
    await checkRestoreAdmission(io.restoreAdmission ?? readRestoreAdmission, paths, bin, releaseDir, backup, budget(HOST_STATE_MS));
  }
  const baseline = herdrTrack && !filesBack ? await herdrBaseline(run, checked, io, false, startup).catch((error: unknown) => {
    if (startup?.state.baseline === undefined) throw error;
    receipt.herdrRollbackBaselineProblem ??= message(error);
    return startup.state.baseline;
  }) : undefined;
  if (!filesRestored) {
    step("rollback-page-off");
    // The older release lets other machines reach the Gemini page. A gateway without Gemini exits 1 here.
    const page = await io.runChild(process.execPath, [bin, "model-gateway", "close", "gemini"], left(PAGE_OFF_MS), { cwd: releaseDir, env: cairnEnv(paths) })
      .catch((error: unknown) => ({ code: null, timedOut: false, stdout: message(error) }));
    receipt.geminiPageOff = { code: page.code, timedOut: page.timedOut, line: page.stdout.trim().split(/\r?\n/u).at(-1) };
    if (checked.readJudges !== undefined) {
      step("rollback-review-wait");
      // A review that outlasts the wait must not keep a broken host.
      try { await untilNoJudge(checked.readJudges, left(ROLLBACK_JUDGE_WAIT_MS), io); } catch (error) { receipt.reviewCutOff = message(error); }
    }
    step("rollback-stop");
    ({ stopped } = await stopTasks(tasksIo, cairnTasks(go), budget(STOP_TASKS_MS), true, run.recoverable));
  }
  const said = await restoreForRollback(run, checked, bin, releaseDir, backup, stopped, budget, io, run.recoverable, tasksIo);
  const herdrWentBack = await startRestored(run, checked, said, cairnTasks(go), budget, tasksIo, startup);
  if (typeof receipt.herdrRollbackBaselineProblem === "string") {
    step("rollback-herdr-check");
    throw new RestoredHerdrFailure(receipt.herdrRollbackBaselineProblem);
  }
  if (startup?.problem !== undefined) throw new RestoredHerdrFailure(startup.problem.message, { cause: startup.problem });
  if (herdrTrack && !herdrWentBack) await verifyRestoredHerdr(run, checked, io, baseline, filesBack ? startup : undefined);
}

async function verifyRestoredHerdr(run: Run, checked: Checked, io: DeployIo, baseline: HerdrBaseline | undefined,
  resume: SavedRollbackStartup | undefined): Promise<void> {
  const { step, receipt, left } = run;
  step("rollback-herdr-check");
  try {
    if (resume?.state.baseline !== undefined) baseline = await herdrBaseline(run, checked, io, true, resume);
    if (baseline === undefined) throw new Error("The original Herdr pane identities are unavailable");
    const after = await readSnapshot(checked.readHerdr, left);
    receipt.herdrAfterRollback = after;
    if (resume?.state.baselineAfterRestore === true) {
      receipt.herdrRollbackComparison = "Compared Herdr after file restore with a later snapshot; pane survival was not verified.";
    }
    requireRollbackHerdr(baseline, after);
  } catch (error) {
    throw new RestoredHerdrFailure(message(error), { cause: error });
  }
}

/** The mode and track a go file declares, read before `parseGo` can refuse it, so a refusal lands where the M5 poller reads and names its track. */
function declared(bytes: Buffer): { mode: "dry" | "run" | undefined; track: Track | undefined } {
  if (bytes.length > GO_LIMIT_BYTES) return { mode: undefined, track: undefined };
  try {
    const fields = JSON.parse(bytes.toString("utf8")) as { mode?: unknown; track?: unknown } | null;
    return { mode: fields?.mode === "dry" || fields?.mode === "run" ? fields.mode : undefined, track: fields?.track === "cairn" || fields?.track === "herdr" ? fields.track : undefined };
  } catch { return { mode: undefined, track: undefined }; }
}

const sameHerdr = (before: Pick<HerdrSnapshot, "pid" | "createdAt">, after: HerdrSnapshot): boolean => before.pid === after.pid && before.createdAt === after.createdAt;
const sameTerminals = (before: PaneTerminal[], after: PaneTerminal[]): boolean =>
  before.length === after.length && before.every(pane => after.some(current => current.pane === pane.pane && current.terminalId === pane.terminalId));

async function readSnapshot(read: Checked["readHerdr"], left: Run["left"], includePanes?: boolean): Promise<HerdrRead> {
  if (read === undefined) return { error: "Herdr snapshot reader is unavailable" };
  try { return await read(left, includePanes); } catch (error) { return { error: message(error) }; }
}

/** After this the tasks stop, and a run that is out of time could neither finish nor go back. */
function requireTimeToSwitch({ left, receipt, recoverable }: Pick<Run, "left" | "receipt" | "recoverable">): void {
  if (recoverable) return;
  const remaining = left(RUN_DEADLINE_MS), needed = SWITCH_MS + CANARY_ROLLBACK_RESERVE_MS;
  const seconds = Math.floor(remaining / 1000);
  receipt.secondsLeftToSwitch = seconds;
  if (remaining < needed) throw new Refused(`not enough time left to switch: ${String(seconds)} s of ${String(needed / 1000)} s`);
}

async function lastReadBeforeLine({ go, step, receipt, updateFacts, left }: Run, checked: Checked): Promise<HerdrSnapshot> {
  const late = trackPlan(go).agentGate ? await checked.readAgents(left) : [];
  if (late.length > 0) throw new Refused(late.join("; "));
  step("herdr-snapshot");
  const before = await readSnapshot(checked.readHerdr, left);
  receipt.herdrBefore = before;
  updateFacts?.({ herdrBefore: before });
  if ("error" in before) throw new Refused(before.error);
  if (go.track === "herdr") {
    if (before.panes === undefined) throw new Refused("Herdr pane identities are unreadable");
    const problems = [...agentProblems(go.allow, before.agents), ...resumeProblems(go.allow, before, before)];
    if (problems.length > 0) throw new Refused(problems.join("; "));
  }
  return before;
}

function resumeProblems(allow: Allowed[], before: HerdrSnapshot, after: HerdrRead): string[] {
  if ("error" in after) return [after.error];
  if (after.panes === undefined) return ["Herdr pane identities are unreadable"];
  const restarted = !sameHerdr(before, after);
  return allow.flatMap(entry => {
    const agent = after.agents.find(candidate => candidate.name === entry.name && candidate.pane === entry.pane && candidate.sessionId === entry.session_id);
    const prior = before.panes?.find(candidate => candidate.pane === entry.pane)?.terminalId;
    const current = after.panes?.find(candidate => candidate.pane === entry.pane)?.terminalId;
    if (agent === undefined) return [`Resume unconfirmed for ${entry.name ?? "unnamed"} on ${entry.pane}`];
    if (prior === undefined || current === undefined || agent.terminalId !== current || (prior !== current) !== restarted) {
      return [`Terminal identity unconfirmed on ${entry.pane}`];
    }
    return [];
  });
}

async function checkResumes({ go, step, receipt, left }: Run, checked: Checked, before: HerdrSnapshot, requireReadable = false): Promise<string[]> {
  step("herdr-resume-check");
  const expires = Date.now() + left(HERDR_RESUME_CHECK_MS);
  const budget = (ceiling: number) => Math.min(left(ceiling), expires - Date.now());
  const pause = checked.pauseForResume ?? delay;
  let problems = ["No time left to check restored sessions"];
  let readable = false;
  for (let attempt = 0; attempt < 6 && budget(HERDR_RESUME_CHECK_MS) > 0; attempt += 1) {
    const after = await readSnapshot(checked.readHerdr, budget);
    receipt.herdrResumeSnapshot = after;
    readable = !("error" in after) && after.panes !== undefined;
    problems = resumeProblems(go.allow, before, after);
    const installed = receipt.herdrAfter as HerdrRead | undefined;
    if (installed !== undefined && !("error" in installed) && !("error" in after) && !sameHerdr(installed, after)) {
      throw new Error("Herdr changed again after install");
    }
    if (problems.length === 0) break;
    if (attempt < 5 && budget(1_000) > 0) await pause(budget(1_000));
  }
  if (requireReadable && !readable) throw new Error("The saved update's Herdr check is unreadable");
  return problems;
}

/** Reads Herdr after the switch and records it and its changes; a failed read is a reading too, since the check must fail on it by name. */
async function checkHerdr(receipt: Record<string, unknown>, read: () => Promise<HerdrSnapshot>, snapshot: HerdrSnapshot): Promise<string[]> {
  let after: HerdrRead;
  try { after = await read(); } catch (error) { after = { error: error instanceof Error ? error.message : String(error) }; }
  receipt.herdrAfter = after;
  const drift = herdrDrift(snapshot, after);
  receipt.herdrChanges = drift.changes;
  return drift.failures;
}

/** The cairn track's last DONE check: Herdr's process and panes are the ones from before the line. */
async function requireHerdrUnchanged(receipt: Record<string, unknown>, before: HerdrSnapshot | undefined, read: (() => Promise<HerdrSnapshot>) | undefined,
  step: (name: string) => void): Promise<void> {
  if (before === undefined || read === undefined) return;
  step("herdr-check");
  const failures = await checkHerdr(receipt, read, before);
  if (failures.length > 0) throw new Error(failures.join("; "));
}

/** The best-effort after-read for a cairn-track failure past the line, unless the DONE check already took one. */
async function driftAfterFailure(receipt: Record<string, unknown>, before: HerdrSnapshot | undefined, read: (() => Promise<HerdrSnapshot>) | undefined): Promise<string[]> {
  if (before === undefined || read === undefined || Object.hasOwn(receipt, "herdrAfter")) return [];
  return checkHerdr(receipt, read, before);
}

export const CANARY_FAILURES = {
  "relay:start-only-unsupported": "rollback", "admission:start-only-unavailable": "rollback", "admission:spawn-unavailable": "rollback",
  "workspace.create:internal": "rollback", "workspace.create:transport-failed": "rollback", "workspace.create:unsupported-action": "rollback",
  "pane.readiness:internal": "rollback", "pane.readiness:transport-failed": "rollback",
  "agent.start:internal": "rollback", "agent.start:transport-failed": "rollback", "agent.start:unsupported-action": "rollback",
  "agent.start:invalid-payload": "rollback", "agent.start:not-authorized": "rollback", "agent.start:invalid-start-report": "rollback",
  "agent.start:claude-signed-out": "external", "agent.start:codex-signed-out": "external",
  "agent.start:claude-cli-missing": "external", "agent.start:codex-cli-missing": "external", "agent.start:gemini-cli-missing": "external",
  "agent.start:muse-cli-missing": "external", "agent.start:codex-path-not-set": "external", "agent.start:agent-cli-resolved-to-script": "external",
  "agent.start:codex-version-mismatch": "external", "agent.start:claude-home-folder": "external",
  "validation:check-model-unavailable": "external",
  "validation:agent-name-taken": "cleanup", "agent.start:agent-name-taken": "cleanup", "agent.start:name-taken": "cleanup",
  "relay:machine-not-connected": "retry", "validation:machine-not-connected": "retry",
  "workspace.create:stale-fence": "retry", "agent.start:stale-fence": "retry",
} as const;
type CanaryClass = (typeof CANARY_FAILURES)[keyof typeof CANARY_FAILURES] | "uncertain";
type CanaryReply = { stage: string; code?: string; dispatch: string; closed: boolean; ok: boolean; paneId?: string; occurrenceId?: string; closeCode?: string; closeDispatch?: string };
type CanaryAttemptReply = CanaryReply & { requestId: string };
const dispatchedRequest = (dispatch: string): boolean => /^request=.+$/u.test(dispatch);

export function classifyCanaryFailure({ stage, code, dispatch, closed }: Pick<CanaryReply, "stage" | "code" | "dispatch" | "closed">): CanaryClass {
  if (!closed || (dispatch !== "not dispatched" && !dispatchedRequest(dispatch))) return "uncertain";
  if (code === "not-connected" && dispatch === "not dispatched") return "uncertain";
  const key = `${stage}:${code}`;
  return Object.hasOwn(CANARY_FAILURES, key) ? CANARY_FAILURES[key as keyof typeof CANARY_FAILURES] : "uncertain";
}

class CanaryFailure extends Error {
  readonly disposition: Exclude<CanaryClass, "retry">;
  constructor(disposition: CanaryFailure["disposition"], reason: string) {
    super(reason);
    this.disposition = disposition;
  }
}

/** Only a fault outside Cairn keeps the new release; an uncertain check goes back like a failed one. */
function canaryHoldOutcome(error: unknown): "EXTERNAL-OUTAGE" | undefined {
  return error instanceof CanaryFailure && error.disposition === "external" ? "EXTERNAL-OUTAGE" : undefined;
}

type CanaryAttempt = { requestId: string; kind: string; name: string; workingDirectory: string };
type CanaryIo = { child: RunChild; now: () => number; pause: (milliseconds: number) => Promise<unknown> };
const WINDOWS_CANARY_IO: CanaryIo = { child: runChild, now: Date.now, pause: delay };

function canaryFolder(configPath: string): string {
  const config = readJson(configPath);
  const connector = isRecord(config.connector) ? config.connector : undefined;
  const paths = isRecord(connector?.paths) ? connector.paths : undefined;
  const defaults = isRecord(config.paths) ? config.paths : undefined;
  const root = paths?.spawnRoot ?? defaults?.spawnRoot;
  if (typeof root !== "string" || !win32.isAbsolute(root)) throw new CanaryFailure("uncertain", "Canary spawn root is unavailable");
  return win32.resolve(root, `.${CANARY_NAME}`);
}

function matchesCanary(reply: Record<string, unknown>, attempt: CanaryAttempt, nodeId: string): boolean {
  return reply.relay === 1 && reply.outcome === "start-only" && reply.requestId === attempt.requestId
    && reply.name === attempt.name && reply.kind === attempt.kind && (reply.nodeId === undefined || reply.nodeId === nodeId)
    && (reply.workingDirectory === undefined || (typeof reply.workingDirectory === "string" && samePath(reply.workingDirectory, attempt.workingDirectory)));
}

function readCanaryReply(result: ChildResult, attempt: CanaryAttempt, nodeId: string): CanaryReply {
  if (result.timedOut) throw new CanaryFailure("uncertain", "Lane canary timed out");
  let reply: unknown;
  try { reply = JSON.parse(result.stdout); } catch { throw new CanaryFailure("uncertain", "Lane canary reply is unreadable"); }
  if (!isRecord(reply) || !matchesCanary(reply, attempt, nodeId)
    || typeof reply.ok !== "boolean" || typeof reply.closed !== "boolean" || typeof reply.stage !== "string" || typeof reply.dispatch !== "string") {
    throw new CanaryFailure("uncertain", "Lane canary reply does not match the request");
  }
  const paneId = typeof reply.paneId === "string" && reply.paneId ? reply.paneId : undefined;
  const occurrenceId = typeof reply.occurrenceId === "string" && reply.occurrenceId ? reply.occurrenceId : undefined;
  const fields = { stage: reply.stage, dispatch: reply.dispatch, closed: reply.closed, ok: reply.ok,
    ...(paneId === undefined ? {} : { paneId }), ...(occurrenceId === undefined ? {} : { occurrenceId }) };
  if (reply.ok && result.code === 0 && reply.closed && reply.stage === "complete" && paneId && occurrenceId
    && reply.workingDirectory !== undefined && reply.nodeId === nodeId && dispatchedRequest(reply.dispatch)) return fields;
  if (!reply.ok && result.code === 1 && typeof reply.code === "string") {
    return { ...fields, code: reply.code, ...(typeof reply.closeCode === "string" ? { closeCode: reply.closeCode } : {}),
      ...(typeof reply.closeDispatch === "string" ? { closeDispatch: reply.closeDispatch } : {}) };
  }
  throw new CanaryFailure("uncertain", "Lane canary reply is incomplete");
}

async function runCanaryAttempts(run: Run, checked: Checked, bin: string, releaseDir: string, deadline: number, io: CanaryIo,
  replies: CanaryAttemptReply[]): Promise<void> {
  const workingDirectory = canaryFolder(checked.configPath);
  const room = () => Math.floor(deadline - io.now());
  for (let budget = room(); budget > 0; budget = room()) {
    const attempt = { kind: CANARY_KIND, name: CANARY_NAME, workingDirectory, requestId: randomUUID() };
    run.receipt.canaryAttempt = attempt;
    run.step("canary", attempt);
    const args = [bin, "lane", "canary", "--kind", attempt.kind, "--json", "--request-id", attempt.requestId,
      "--timeout-ms", String(budget), "--deadline-at", String(deadline)];
    const options = { cwd: releaseDir, env: cairnEnv(run.paths), acceptedExit: 1 };
    const dispatch = { kind: "dispatched", requestId: attempt.requestId } as const;
    saveCheck(run, dispatch);
    const savePane = (result: ChildResult) => {
      const paneId = canaryReplyPane(result, attempt, run.go.nodeId);
      if (paneId !== undefined) saveCheck(run, { ...dispatch, paneId });
    };
    const child = await (run.recoverable && io === WINDOWS_CANARY_IO
      ? runUpdateChild(run, WINDOWS_IO, process.execPath, args, budget, { ...options, onUpdateResult: savePane })
      : io.child(process.execPath, args, budget, options).then((result) => { savePane(result); return result; }));
    const reply = readCanaryReply(child, attempt, run.go.nodeId);
    replies.push({ requestId: attempt.requestId, ...reply });
    run.step("canary-reply", { requestId: attempt.requestId, ...reply });
    if (room() <= 0) break;
    if (reply.ok) return;
    const disposition = classifyCanaryFailure(reply);
    if (disposition !== "retry") throw new CanaryFailure(disposition, `Lane canary ${reply.stage}: ${reply.code}`);
    if (run.check !== undefined) {
      const after = await readSnapshot(checked.readHerdr, ceiling => Math.min(ceiling, CANARY_HERDR_READ_MS, room()), true);
      const problem = canaryCleanupProblem(after, replies);
      if (problem !== undefined) throw problem;
      saveCheck(run, { kind: "canary" });
    }
    await io.pause(Math.max(0, Math.min(room(), CANARY_RETRY_MS)));
  }
  throw new CanaryFailure("uncertain", "Lane canary budget expired");
}

function canaryReplyPane(child: ChildResult, attempt: CanaryAttempt, nodeId: string): string | undefined {
  try { return readCanaryReply(child, attempt, nodeId).paneId; }
  catch (error) { if (error instanceof CanaryFailure) return undefined; throw error; }
}

export async function runDeployCanary(run: Run, checked: Checked, bin: string, releaseDir: string, io = WINDOWS_CANARY_IO): Promise<void> {
  const started = io.now();
  const budget = Math.min(CANARY_CEILING_MS, run.left(RUN_DEADLINE_MS) - (run.recoverable ? 0 : CANARY_ROLLBACK_RESERVE_MS));
  const cutoff = started + Math.floor(budget);
  const replies: CanaryAttemptReply[] = [];
  let failure: CanaryFailure | undefined;
  try {
    await runCanaryAttempts(run, checked, bin, releaseDir, cutoff - CANARY_HERDR_READ_MS, io, replies);
  } catch (error) {
    if (error instanceof UpdateChildBusy) throw error;
    failure = error instanceof CanaryFailure ? error : new CanaryFailure("uncertain", `Lane canary failed: ${message(error)}`);
  }
  run.step("canary-cleanup");
  const after = await readSnapshot(checked.readHerdr, ceiling => Math.min(ceiling, cutoff - io.now()), true);
  run.receipt.canary = { replies, elapsedMs: io.now() - started };
  const cleanup = canaryCleanupProblem(after, replies);
  if (cleanup !== undefined) throw cleanup;
  if (io.now() > cutoff) failure ??= new CanaryFailure("uncertain", "Lane canary budget expired");
  const last = replies.at(-1);
  if (run.check?.kind !== "dispatched" || (last?.requestId === run.check.requestId && last.closed)) {
    saveCheck(run, failure === undefined ? { kind: "herdr" }
      : { kind: "canary failed", external: failure.disposition === "external", reason: failure.message });
  }
  if (failure !== undefined) throw failure;
}

function canaryCleanupProblem(after: HerdrRead, replies: CanaryReply[]): CanaryFailure | undefined {
  if ("error" in after) return new CanaryFailure("uncertain", `Lane canary cleanup is unconfirmed: ${after.error}`);
  if (after.panes === undefined) return new CanaryFailure("uncertain", "Lane canary pane list is unavailable");
  const pane = after.agents.find(agent => agent.name === CANARY_NAME)?.pane
    ?? after.panes.find(candidate => replies.some(reply => reply.paneId === candidate.pane))?.pane;
  return pane === undefined ? undefined : new CanaryFailure("cleanup", `Lane canary pane remains: ${pane}`);
}

type RehearsalSource = { entry: { name: string }; live: string; saved: string };
const BUNDLE_SIDECAR = ["packages", "sidecar", "dist"] as const;
const REHEARSAL_PREFIX = "rehearsal-";
const removeRehearsal = (path: string): void => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

function sweepRehearsals({ owned }: Paths): void {
  for (const entry of readdirSync(owned, { withFileTypes: true }))
    if (entry.isDirectory() && entry.name.startsWith(REHEARSAL_PREFIX)) removeRehearsal(join(owned, entry.name));
}

export async function readRehearsalStores(release: string, configPath: string, paths: Pick<Paths, "profile">, timeout: number): Promise<RehearsalSource[]> {
  const ERROR_TAIL_LENGTH = 4096;
  const args = [join(release, "packages", "cli", "dist", "bin.js"), "host-state", "rehearsal-stores", configPath];
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, { cwd: release, env: cairnEnv(paths, { join }), timeout, killSignal: "SIGKILL", windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        const status = error.signal ? `${error.killed ? "timed out, " : ""}signal ${error.signal}` : `exit code ${String(error.code ?? "unknown")}`;
        const tail = stderr.slice(-ERROR_TAIL_LENGTH).trim();
        reject(new Refused(`target could not list rehearsal stores (${status})${tail ? `: ${tail}` : ""}`, { cause: error }));
      }
      else try { resolve(JSON.parse(stdout) as RehearsalSource[]); } catch (cause) { reject(new Refused("invalid rehearsal store list", { cause })); }
    });
  });
}

function sourceBytes(path: string): number {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats === undefined) return 0;
  if (!stats.isFile() || stats.nlink !== 1) throw new Refused("rehearsal source is not a regular file with one link");
  return stats.size;
}

function rehearsalBudget(left: Run["left"]): number {
  const milliseconds = Math.floor(left(RUN_DEADLINE_MS) - (SWITCH_MS + CANARY_ROLLBACK_RESERVE_MS));
  if (milliseconds <= 0) throw new Refused("rehearsal deadline exceeded");
  return milliseconds;
}

function rehearsalHttp(port: number, path: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    get({ host: "127.0.0.1", port, path, signal, agent: false }, response => {
      response.on("error", reject).setEncoding("utf8");
      let stamp = "";
      response.on("data", (chunk: string) => {
        if (path === "/") return;
        stamp += chunk;
        if (stamp.length > 128) response.destroy(new Refused("rehearsal SHA response is too large"));
      }).on("end", () => {
        if (response.statusCode === 200) resolve(stamp.trim());
        else reject(new Refused(`rehearsal ${path} returned HTTP ${String(response.statusCode)}`));
      });
    }).on("error", reject);
  });
}

/** The child runs the target's sidecar migrations and serves the candidate page and stamp. */
export async function probeRehearsal(release: string, scratch: string, sha: string, milliseconds: number,
  timeout = AbortSignal.timeout(milliseconds)): Promise<void> {
  timeout.throwIfAborted();
  const child = spawn(process.execPath, [join(release, ...BUNDLE_SIDECAR, "bin.js"), "--rehearsal", String(milliseconds)], {
    cwd: release,
    env: { PATH: dirname(process.execPath), HOME: scratch, USERPROFILE: scratch, TEMP: scratch, TMP: scratch, CAIRN_REHEARSAL_ROOT: scratch,
      ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot || process.env.SYSTEMROOT } : {}) },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  const ready = Promise.withResolvers<number>();
  let failure: Error | undefined, stdout = "", stderr = "";
  const closed = new Promise<void>(resolve => { child.once("close", () => resolve()); });
  const exited = closed.then(() => { throw failure ?? new Refused(`rehearsal child exited (${String(child.exitCode ?? child.signalCode)})${stderr ? `: ${stderr.trim()}` : ""}`); });
  child.on("error", error => { failure = error; });
  child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-1000); });
  child.stdout.on("data", (chunk: Buffer) => {
    if (stdout.includes("\n")) return;
    stdout += chunk.toString();
    if (stdout.length > 80) ready.reject(new Refused("invalid rehearsal readiness"));
    const line = stdout.split("\n", 1)[0];
    if (!stdout.includes("\n")) return;
    const port = Number(/^rehearsal listening ([1-9][0-9]{0,4})\r?$/u.exec(line ?? "")?.[1]);
    if (port <= 65_535) ready.resolve(port);
    else ready.reject(new Refused("invalid rehearsal port"));
  });
  const expired = new Promise<never>((_, reject) => timeout.addEventListener("abort",
    () => reject(new Refused("rehearsal deadline exceeded")), { once: true }));
  const probe = async () => {
    const port = await ready.promise;
    timeout.throwIfAborted();
    await rehearsalHttp(port, "/", timeout);
    if (await rehearsalHttp(port, "/source-sha.txt", timeout) !== sha) throw new Refused("rehearsal served the wrong SHA");
  };
  try { await Promise.race([probe(), exited, expired]); }
  finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(timeout.aborted ? "SIGKILL" : "SIGTERM");
      const forced = setTimeout(() => child.kill("SIGKILL"), Math.min(milliseconds, 1_000));
      try { await closed; } finally { clearTimeout(forced); }
    } else await closed;
  }
}

/** Uses the separately installed runner's SQLite with the release's catalog and path resolution. */
export async function rehearseRelease(run: { go: { target: { sha: string } }; paths: Pick<Paths, "owned" | "profile">; left: Run["left"] },
  checked: Pick<Checked, "configPath">, release: string,
  { stores: readStores = readRehearsalStores, freeBytes = (path) => { const disk = statfsSync(path); return disk.bavail * disk.bsize; },
    probe = probeRehearsal, remove = removeRehearsal }: { stores?: typeof readRehearsalStores; freeBytes?: (path: string) => number;
      probe?: typeof probeRehearsal; remove?: typeof removeRehearsal } = {}): Promise<void> {
  let scratch: string | undefined, refusal: Refused | undefined;
  try {
    const stores = await readStores(release, checked.configPath, run.paths, rehearsalBudget(run.left));
    if (!Array.isArray(stores)) throw new Refused("invalid rehearsal store list");
    const savedPaths = new Set<string>();
    for (const { entry, live, saved } of stores) {
      const [name, file, ...extra] = saved.split(sep), key = saved.toLowerCase();
      if (name !== entry?.name || name === undefined || !/^[a-z][a-z0-9-]+$/u.test(name) || extra.length > 0 || savedPaths.has(key)
        || (file !== undefined && (!(name === "start-attempts" || name === "lane-copies") || !file.startsWith(name + "-") || !/^[\w.%~-]+\.sqlite$/u.test(file)))
        || !isAbsolute(live) || (process.platform === "win32" && !/^[a-z]:[\\/][^:]+$/iu.test(live))) throw new Refused("invalid rehearsal store path");
      savedPaths.add(key);
    }
    for (const required of ["tracked-work", "operator-asks"])
      if (!savedPaths.has(required)) throw new Refused(`missing rehearsal store ${required}`);
    const room = (mustFit: number) => {
      if (!(freeBytes(run.paths.owned) >= DISK_MARGIN_BYTES + mustFit)) throw new Refused("not enough free disk for rehearsal");
    };
    const reserved = stores.reduce((total, { live }) => total + sourceBytes(live) + ["-wal", "-shm", "-journal"]
      .reduce((bytes, suffix) => bytes + sourceBytes(live + suffix), 0), 0);
    room(reserved * 3);
    scratch = mkdtempSync(join(run.paths.owned, REHEARSAL_PREFIX));
    for (const { entry, live, saved } of stores) {
      const check = () => { rehearsalBudget(run.left); room(reserved * 2); };
      check();
      const dest = join(scratch, "stores", saved);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      const database = new DatabaseSync(live, { readOnly: true, timeout: Math.min(1_000, rehearsalBudget(run.left)) });
      try {
        await sqliteBackup(database, dest, { rate: 64, progress: check });
        check();
      } catch (error) {
        throw new Refused(`${entry.name} snapshot failed: ${message(error)}`, { cause: error });
      } finally { database.close(); }
    }
    await probe(release, scratch, run.go.target.sha, rehearsalBudget(run.left));
    rehearsalBudget(run.left);
  } catch (error) { refusal = new Refused(`pre-stop rehearsal: ${message(error)}`, { cause: error }); }
  finally {
    try { if (scratch !== undefined) remove(scratch); }
    catch (error) { refusal = new Refused(`${refusal === undefined ? "" : refusal.message + "; "}rehearsal cleanup failed: ${message(error)}`, { cause: new AggregateError([refusal, error]) }); }
  }
  if (refusal !== undefined) throw refusal;
}

/** The Windows-bound steps of a run, replaceable so the receipt and cleanup logic can run off Windows. */
export type Steps = {
  preflight: typeof preflight; unpack: typeof unpack; saveStores: typeof saveStores; deploy: typeof deploy;
  canary: typeof runDeployCanary; rollBack: typeof rollBack;
  rehearse: (run: Run, configPath: string, releaseDir: string) => Promise<void>;
  recheck: (run: Run, checked: Checked, bin: string, releaseDir: string) => Promise<{ keepRunning: string[]; hostStateFile?: string }>;
};
const WINDOWS_STEPS: Steps = {
  preflight, unpack, saveStores, deploy, canary: runDeployCanary, rollBack,
  rehearse: async (run, configPath, releaseDir) => {
    run.step("rehearsal");
    await rehearseRelease(run, { configPath }, releaseDir);
  },
  recheck: (run, checked, bin, releaseDir) => checkTargetInstall(run, checked.managedHerdr, bin, releaseDir),
};

export const EXIT_CODES = { DONE: 0, DRY: 0, REFUSED: 2, FAILED: 1, "ROLLED-BACK": 1, "RESUME-UNCONFIRMED": 5, "EXTERNAL-OUTAGE": 1, "ROLLBACK-UNSAFE": 1 } as const;
export type ReceiptOutcome = keyof typeof EXIT_CODES;
export const HOST_UPDATE_RUN = "host-update";
export const UPDATE_JOURNAL_STEPS = [
  "preflight", "unpack", "check-target-install", "rehearsal", "herdr-snapshot",
  "stop-tasks", "store-backup", "install", "start-tasks",
  "review-history", "canary", "herdr-check",
] as const;
export type UpdateJournalStep = (typeof UPDATE_JOURNAL_STEPS)[number];
export const FORWARD_JOURNAL_STEPS: readonly UpdateJournalStep[] = [
  "stop-tasks", "store-backup", "install", "start-tasks", "review-history", "canary", "herdr-check",
];
export const OUTCOME_JOURNAL_ENDS = {
  DONE: "completed",
  DRY: "completed",
  REFUSED: "refused",
  FAILED: "failed",
  "ROLLED-BACK": "went-back",
  "RESUME-UNCONFIRMED": "completed",
  "EXTERNAL-OUTAGE": "stayed",
  "ROLLBACK-UNSAFE": "stayed",
} as const satisfies Record<ReceiptOutcome, JournalEnd>;
export const runDir = (paths: Pick<Paths, "owned">, digest: string): string => join(paths.owned, RUNS_DIR, digest);
export const runJournalPath = (paths: Pick<Paths, "owned">, digest: string): string => join(runDir(paths, digest), JOURNAL_FILE);
export const runFactsPath = (paths: Pick<Paths, "owned">, digest: string): string => join(runDir(paths, digest), "facts.json");
export const runResultPath = (paths: Pick<Paths, "owned">, digest: string): string => join(runDir(paths, digest), "result.json");
const runLockPath = (paths: Pick<Paths, "owned">): string => join(paths.owned, "run.lock");
const decisionPath = (paths: Pick<Paths, "owned">, digest: string): string => join(runDir(paths, digest), "decision.json");
type OpenOutcome = "DONE" | "RESUME-UNCONFIRMED" | "EXTERNAL-OUTAGE";
type PendingFailure = { word: "pending failure"; reason: string } &
  ({ failure: "installer refusal"; bothTracks: boolean } | { failure: "external outage" });
type UpdateDecision = { word: "open"; outcome: OpenOutcome; reason?: string; receipt?: Record<string, unknown> }
  | { word: "go back"; reason: string; restartOld?: true } | PendingFailure;

function readDecision(paths: Pick<Paths, "owned">, digest: string): UpdateDecision | undefined {
  const path = decisionPath(paths, digest);
  if (!existsSync(path)) return undefined;
  const { word, outcome, reason, receipt, restartOld, failure, bothTracks } = readJson(path) ?? {};
  if (word === "pending failure" && typeof reason === "string") {
    if (failure === "external outage") return { word, reason, failure };
    if (failure === "installer refusal" && typeof bothTracks === "boolean") return { word, reason, failure, bothTracks };
  }
  if (word === "go back" && typeof reason === "string") return { word, reason, ...(restartOld === true ? { restartOld } : {}) };
  if (word === "open" && (outcome === "DONE" || outcome === "RESUME-UNCONFIRMED" || outcome === "EXTERNAL-OUTAGE") &&
      (reason === undefined || typeof reason === "string")) return { word, outcome, ...(reason === undefined ? {} : { reason }), ...(isRecord(receipt) ? { receipt } : {}) };
  throw new SyntaxError("The update decision is damaged");
}
const opensHost = (outcome: unknown): outcome is OpenOutcome => outcome === "DONE" || outcome === "RESUME-UNCONFIRMED" || outcome === "EXTERNAL-OUTAGE";
function decideUpdate(paths: Pick<Paths, "owned">, digest: string, decision: UpdateDecision, manual = false): OpenOutcome | undefined {
  const path = decisionPath(paths, digest), body = JSON.stringify(decision);
  let earlier: UpdateDecision | undefined;
  if (manual) {
    try {
      earlier = readDecision(paths, digest);
      if (decision.word === "go back" || earlier?.word !== "open") replaceFile(path, body);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      console.error(`Replacing a damaged decision: ${message(error)}`);
      replaceFile(path, body);
    }
  } else if (!writeOnce(path, body) && decision.word !== "pending failure") {
    const pending = readDecision(paths, digest);
    if (pending?.word === "pending failure" && (decision.word === "go back" ||
        (pending.failure === "external outage" && decision.outcome === "EXTERNAL-OUTAGE"))) replaceFile(path, body);
  }
  const recorded = readDecision(paths, digest);
  if (recorded?.word !== decision.word || (!manual && "outcome" in recorded && "outcome" in decision && recorded.outcome !== decision.outcome)) throw new Error("The update decision conflicts with this transition");
  return earlier?.word === "open" ? earlier.outcome : undefined;
}
function recordUpdateFailure(paths: Paths, digest: string, error: unknown, restartOld = false): UpdateDecision | undefined {
  const previous = readDecision(paths, digest);
  if (previous !== undefined || error instanceof UpdateChildBusy) return previous;
  const reason = message(error);
  const decision: UpdateDecision = restartOld ? { word: "go back", reason, restartOld: true }
    : error instanceof InstallRefused ? { word: "pending failure", failure: "installer refusal", bothTracks: error.bothTracks, reason }
    : canaryHoldOutcome(error) !== undefined ? { word: "pending failure", failure: "external outage", reason }
    : { word: "go back", reason };
  decideUpdate(paths, digest, decision);
  return decision;
}

function requireOutcomeDecision(paths: Pick<Paths, "owned">, digest: string, outcome: ReceiptOutcome, reason: string | undefined, receipt: Record<string, unknown>, held = true): void {
  if (!held) return;
  if (outcome === "ROLLBACK-UNSAFE") {
    if (readDecision(paths, digest)?.word === "open") throw new Error("The held update already opened");
  } else decideUpdate(paths, digest, opensHost(outcome) ? { word: "open", outcome, ...(reason === undefined ? {} : { reason }), receipt } : { word: "go back", reason: reason ?? outcome });
}

export const HOLD_FILE = "host-update-hold.json";
export const NOTIFY_TASK = "cairn.notify";
export const holdPath = (paths: Pick<Paths, "profile">, io: Pick<DeployIo, "releasePaths"> = {}): string => join(dirname(releasePaths(io, paths).recordPath), HOLD_FILE);
export function publishHold(paths: Paths, digest: string, go: Go, io: Pick<DeployIo, "releasePaths"> = {}): void {
  const path = holdPath(paths, io);
  mkdirSync(dirname(path), { recursive: true });
  replaceFile(path, JSON.stringify({ digest, journalPath: runJournalPath(paths, digest), targetSha: go.target.sha, nodeId: go.nodeId }));
}
function readOptionalJson(path: string): Record<string, unknown> | undefined {
  try { return readJson(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
function isHeldRun(paths: Pick<Paths, "owned" | "profile">, digest: string, io: Pick<DeployIo, "releasePaths">): boolean {
  const facts = runFactsPath(paths, digest);
  return (statSync(facts, { throwIfNoEntry: false })?.isFile() === true && readJson(facts).held === true) || readOptionalJson(holdPath(paths, io))?.digest === digest;
}
function releaseHold(paths: Pick<Paths, "owned" | "profile">, digest: string, io: Pick<DeployIo, "releasePaths">, receipt: Record<string, unknown>): void {
  try {
    const pointer = holdPath(paths, io), factsPath = runFactsPath(paths, digest);
    const hold = readOptionalJson(pointer);
    if (hold !== undefined && (typeof hold.digest !== "string" || !DIGEST.test(hold.digest))) throw new Error("The hold pointer is damaged");
    if (hold?.digest === digest) whileHeld(() => rmSync(pointer, { force: true }));
    const facts = readOptionalJson(factsPath);
    if (facts?.held === true) replaceFile(factsPath, JSON.stringify({ ...facts, held: false }));
  } catch (error) { receipt.holdClearProblem = message(error); }
}
const notifyHint = `run cairn install --role host --overwrite to activate ${NOTIFY_TASK}`;
class OpenSignInMismatch extends Error {}
function checkOpenSettlement(paths: Pick<Paths, "owned" | "profile">, digest: string, io: Pick<DeployIo, "releasePaths">, reading?: Awaited<ReturnType<typeof loopbackRead>>): void {
  if (!isHeldRun(paths, digest, io) && readDecision(paths, digest)?.word !== "open") return;
  const path = join(runDir(paths, digest), "sign-in-mismatch.txt");
  if (reading === undefined) {
    if (existsSync(path)) throw new OpenSignInMismatch(readFileSync(path, "utf8") || "The saved sign-in mismatch is unreadable");
  } else if (hasReadSignInMode(reading.accessVerification)) {
    try {
      const go = readOptionalJson(runFactsPath(paths, digest))?.go as Partial<Go> | undefined;
      const problem = signInModeProblem(go?.accessVerification, reading.accessVerification);
      if (problem) {
        if (!existsSync(path)) writeOnce(path, problem);
      } else if (go?.target?.sha && reading.served === go.target.sha && reading.health === "ok" && reading.held !== true) {
        whileHeld(() => rmSync(path, { force: true }));
      }
    } catch (error) {
      throw new OpenSignInMismatch("Could not save the open update's sign-in check", { cause: error });
    }
  }
}

function openActivationProblem(paths: Paths, digest: string, error: unknown): string {
  if (error instanceof UpdateChildBusy || readDecision(paths, digest)?.word === "open") throw error;
  return message(error);
}

async function checkSavedOpenSignIn(paths: Pick<Paths, "owned" | "profile">, digest: string, io: Pick<DeployIo, "releasePaths"> & Partial<Pick<DeployIo, "loopbackRead">>, receipt: Record<string, unknown>): Promise<Awaited<ReturnType<typeof loopbackRead>> | undefined> {
  let current: Awaited<ReturnType<typeof loopbackRead>> | undefined;
  try {
    current = await (io.loopbackRead ?? loopbackRead)(win32.join(paths.profile, ".config", "cairn", "config.json"));
    checkOpenSettlement(paths, digest, io, current);
    if (current.health !== "ok" || !hasReadSignInMode(current.accessVerification)) throw new Error("served stamp or health is wrong");
  } catch (error) {
    if (error instanceof OpenSignInMismatch) throw error;
    console.warn(receipt.notifyActivationWarning = `${message(error)}. To finish, ${notifyHint}.`);
  }
  checkOpenSettlement(paths, digest, io);
  return current;
}

async function checkSavedResult(paths: Paths, digest: string, io: DeployIo, outcome: ReceiptOutcome, receipt: Record<string, unknown>): Promise<void> {
  if (opensHost(outcome) && !existsSync(manualRecoveryPath(paths, digest)) && readDecision(paths, digest)?.word === "open") {
    await checkSavedOpenSignIn(paths, digest, io, receipt);
  }
}

async function activateAfterOpen(paths: Paths, digest: string, io: DeployIo, receipt: Record<string, unknown>, replayingOpen = false): Promise<void> {
  const held = isHeldRun(paths, digest, { releasePaths: io.releasePaths });
  if (!held && !replayingOpen) return;
  const observe = (reading: Awaited<ReturnType<typeof loopbackRead>>) => checkOpenSettlement(paths, digest, io, reading);
  try {
    const { bin, releaseDir, managedHerdr, go, checkStartedAt, tasks } = readJson(runFactsPath(paths, digest));
    const savedGo = go as Partial<Go> | undefined;
    const target = text(savedGo?.target?.sha, SHA, "activation SHA");
    const accessVerification = savedGo?.accessVerification;
    const now = io.now(), checkEnd = typeof checkStartedAt === "string" ? Date.parse(checkStartedAt) + CHECK_RUN_MS : now;
    const deadline = checkEnd > now ? Math.max(checkEnd, now + START_TASKS_MS) : now + CHECK_RUN_MS;
    const checked = { configPath: win32.join(paths.profile, ".config", "cairn", "config.json") };
    const ready = await startAndCheck(io, { expectedTasks: [], accessVerification }, checked, [], target, timeBefore(io, deadline, START_TASKS_MS), false, [], undefined, false, observe);
    if (ready.problem) throw new Error(ready.problem);
    if (!held || receipt.notifyActivated === true || receipt.notifyActivationWarning !== undefined) return;
    const args = hostInstallArguments(text(bin, /./u, "activation bin"), text(managedHerdr, /./u, "activation Herdr"), []);
    const services = readOptionalJson(releasePaths({ releasePaths: io.releasePaths }, paths).recordPath)?.services;
    const notify = (services as Record<string, unknown> | undefined)?.[NOTIFY_TASK];
    await installAfterOpen(paths, digest, io, args, text(releaseDir, /./u, "activation release"), deadline);
    const expected = tasks ?? savedGo?.expectedTasks;
    if ((Array.isArray(expected) && expected.includes(NOTIFY_TASK)) || (isRecord(notify) && (Array.isArray(notify.pending) || Array.isArray(notify.recorded)))) {
      const { problem } = await startAndCheck(io, { expectedTasks: [NOTIFY_TASK], accessVerification }, checked, [], target, timeBefore(io, deadline, TASKS_RUNNING_MS), false, [], undefined, false, observe);
      if (problem) throw new Error(problem);
    }
    receipt.notifyActivated = true;
  } catch (error) {
    if (error instanceof UpdateChildBusy || error instanceof OpenSignInMismatch) throw error;
    console.warn(receipt.notifyActivationWarning = `${message(error)}. To finish, ${notifyHint}.`);
  } finally {
    checkOpenSettlement(paths, digest, io);
  }
}
async function installAfterOpen(paths: Paths, digest: string, io: DeployIo, args: string[], cwd: string, deadline: number): Promise<void> {
  const options = { cwd, env: cairnEnv(paths) };
  let failure = "Activation time ran out";
  for (let attempt = 0; attempt < 3 && io.now() < deadline; attempt += 1) {
    const until = Math.min(deadline, io.now() + INSTALL_MS), timeout = timeBefore(io, until);
    const result = await (io === WINDOWS_IO ? runUpdateChild({ paths, digest }, io, process.execPath, args, timeout, options, until)
      : io.runChild(process.execPath, args, timeout, options));
    if (result.code === 0 && !result.timedOut) return;
    failure = result.timedOut ? "Activation install timed out" : `Activation install exited ${String(result.code)}: ${childReason(result.stderr ?? "")}`;
  }
  throw new Error(failure);
}
export function interruptedUpdateAction(evidence: {
  ended: boolean; word: UpdateDecision["word"] | undefined; childAlive: boolean; usable: boolean; switched: boolean; stopped: boolean; restartOld?: boolean;
}): "settle" | "wait" | "fail" | "restore" | "start-old" | "refuse" {
  if (evidence.ended || evidence.word === "open") return "settle";
  if (evidence.childAlive) return "wait";
  if (evidence.restartOld) return "start-old";
  if (evidence.switched || evidence.word === "go back") return evidence.usable ? "restore" : "fail";
  return evidence.stopped ? "start-old" : "refuse";
}

export function journalHasStopped(journal: RunJournal, paths: Pick<Paths, "owned">, digest: string): boolean {
  return journal.direction === "back"
    || journal.steps.some((entry) => FORWARD_JOURNAL_STEPS.includes(entry.name as UpdateJournalStep) && entry.state !== "waiting")
    || existsSync(stoppedFile(paths, digest));
}

function retireGoFile(paths: Pick<Paths, "root" | "go">, digest: string): void {
  if (!existsSync(paths.go)) return;
  if (sha256(readFileSync(paths.go)) !== digest) return;
  whileHeld(() => { renameSync(paths.go, join(paths.root, `go-${digest}.json`)); });
}

const SQLITE_BUSY = 5;
const isSqliteBusy = (error: unknown): boolean =>
  (error as { errcode?: unknown } | undefined)?.errcode === SQLITE_BUSY || /database is locked/u.test(message(error));

/** Acquires the process-scoped SQLite lock; released by the OS if the holder dies. */
function acquireRunLock(paths: Pick<Paths, "owned">, quiet = false): { release: () => void } | undefined {
  mkdirSync(paths.owned, { recursive: true });
  const lock = runLockPath(paths);
  const database = new DatabaseSync(lock);
  database.exec("PRAGMA busy_timeout = 0");
  try {
    database.exec("BEGIN IMMEDIATE");
  } catch (error) {
    database.close();
    if (isSqliteBusy(error)) {
      if (!quiet) console.error(`Another host update holds ${lock}`);
      return undefined;
    }
    throw error;
  }
  return { release: () => { try { database.exec("ROLLBACK"); } finally { database.close(); } } };
}

/** Process-scoped SQLite lock: released by the OS if the holder dies. */
export async function withRunLock<Result>(paths: Pick<Paths, "owned">, action: () => Promise<Result>, quiet = false): Promise<Result | undefined> {
  let held: ReturnType<typeof acquireRunLock>;
  try { held = acquireRunLock(paths, quiet); }
  catch (error) {
    if (!quiet) throw error;
    await delay(250);
    try { held = acquireRunLock(paths, quiet); }
    catch (again) { throw new AggregateError([error, again], "Could not open the update lock", { cause: again }); }
  }
  if (held === undefined) return undefined;
  try {
    const startRoot = process.env.CAIRN_DEPLOY_START_ROOT;
    if (startRoot !== undefined) {
      const pointer = await import(pathToFileURL(join(startRoot, "host-deploy-pointer.mts")).href) as typeof import("./host-deploy-pointer.mts");
      if (realpathSync(pointer.readCurrentRunner(startRoot).runner) !== realpathSync(fileURLToPath(import.meta.url))) {
        throw new Refused("The registered runner changed before the update started");
      }
    }
    return await action();
  }
  finally { held.release(); }
}

/** Ends an open journal (or replaces an ended one when requested), copying a damaged journal aside first. */
async function closeRunJournalUnlocked(
  paths: Pick<Paths, "owned" | "profile" | "receipts">,
  digest: string,
  end: JournalEnd,
  reason: string,
  options: { ignoreMissing?: boolean; replaceEnded?: boolean; allowReplaceFailed?: boolean; requireSilentNow?: number; receipt?: Record<string, unknown> } = {},
  io: Pick<DeployIo, "releasePaths"> & Partial<Pick<DeployIo, "loopbackRead">> = {},
): Promise<string> {
  const path = runJournalPath(paths, digest);
  const reading = await readRunJournal(path);
  if (reading.kind === "none") {
    if (options.ignoreMissing) return `No journal for ${digest}`;
    throw new Error(`No journal found for ${digest}`);
  }
  const held = isHeldRun(paths, digest, io);
  const manual = options.allowReplaceFailed && MANUAL_JOURNAL_ENDS.includes(end as ManualJournalEnd);
  const warning = held && manual && end === "stayed" ? `. If you use notifications, ${notifyHint}.` : "";
  reason += warning;
  const saveClosed = async (journal: RunJournal): Promise<void> => {
    const open = end === "completed" || end === "stayed";
    const receipt = options.receipt ?? {};
    let earlierOutcome: OpenOutcome | undefined;
    let observed: Awaited<ReturnType<typeof loopbackRead>> | undefined;
    if (manual && open) observed = await checkSavedOpenSignIn(paths, digest, io, receipt);
    if (manual && (held || end === "went-back")) {
      earlierOutcome = decideUpdate(paths, digest, open ? { word: "open", outcome: "DONE", reason } : { word: "go back", reason }, true);
    }
    else if (held && readDecision(paths, digest)?.word !== (open ? "open" : "go back")) throw new Error("The held update has no matching decision");
    if (open) checkOpenSettlement(paths, digest, io);
    if (manual && end === "stayed") rmSync(join(paths.owned, `${digest}.stores`, RESTORE_PLAN_FILE), { force: true });
    recordManualEndSwitch(paths, digest, Boolean(manual), end, observed, receipt);
    await saveRunJournal(path, journal);
    if (held) releaseHold(paths, digest, io, receipt);
    if (manual) writeOnce(manualRecoveryPath(paths, digest), new Date().toISOString());
    if (!manual) return;
    const result = runResultPath(paths, digest), file = join(paths.receipts.run, `${digest}.json`), prior = readOptionalJson(file);
    const saved = readOptionalJson(result) ?? prior;
    const outcome = open ? saved?.outcome ?? earlierOutcome : "ROLLED-BACK";
    if (outcome === undefined) return;
    const body = JSON.stringify({ ...saved, mode: "run", reason, digest, ...receipt,
      outcome, ...(!open && saved?.outcome !== "ROLLED-BACK" ? { earlier: saved } : {}),
      notifyActivationWarning: receipt.notifyActivationWarning ?? (warning.slice(2) || undefined) });
    replaceFile(result, body);
    mkdirSync(paths.receipts.run, { recursive: true });
    replaceFile(file, body);
  };
  if (reading.kind === "unreadable") {
    const kept = join(runDir(paths, digest), `journal.damaged.${new Date().toISOString().replaceAll(":", "-")}.json`);
    whileHeld(() => { copyFileSync(path, kept); });
    const now = new Date().toISOString();
    const replaced: RunJournal = {
      version: 1, run: HOST_UPDATE_RUN, id: digest, startedAt: now, direction: end === "went-back" ? "back" : "forward",
      reason: `${reason} (damaged journal kept at ${kept})`, end,
      steps: UPDATE_JOURNAL_STEPS.map((name) => ({ name, state: "waiting", at: null, reason: null })),
    };
    await saveClosed(replaced);
    return `Closed journal ${digest} as ${end} (damaged copy kept at ${kept})${warning}`;
  }
  const replaceableEnds = end === "went-back" ? ["failed", "completed", "stayed"] : ["failed"];
  const canReplaceEnded = manual && replaceableEnds.includes(reading.run.end ?? "");
  if (reading.run.end !== null && !options.replaceEnded && !canReplaceEnded) {
    throw new Error(`Journal for ${digest} is already ended (${reading.run.end})`);
  }
  if (reading.run.end === null && options.requireSilentNow !== undefined) {
    const ageMs = options.requireSilentNow - statSync(path).mtimeMs;
    if (ageMs < JOURNAL_DEAD_AFTER_MS) {
      const waitSeconds = Math.max(1, Math.ceil((JOURNAL_DEAD_AFTER_MS - ageMs) / 1000));
      throw new Error(`Cannot close journal ${digest}: it was active ${String(Math.max(0, Math.round(ageMs / 1000)))} s ago; wait ${String(waitSeconds)} s`);
    }
  }
  const now = new Date().toISOString();
  const steps = reading.run.steps.map((entry) => {
    if (end === "went-back" && entry.state === "undoing") return { ...entry, state: "undone" as const, at: now };
    if (end === "completed" && entry.state === "begun") return { ...entry, state: "finished" as const, at: now };
    return entry;
  });
  await saveClosed({ ...reading.run, direction: end === "went-back" ? "back" : end === "completed" ? "open" : reading.run.direction, reason, end, steps });
  return `Closed journal ${digest} as ${end}${warning}`;
}

export const MANUAL_JOURNAL_ENDS = ["went-back", "stayed"] as const;
export type ManualJournalEnd = (typeof MANUAL_JOURNAL_ENDS)[number];

/** Ends an open, failed, or damaged journal under the run lock, refusing a live run (< 2 min since last sign). */
export async function closeRunJournal(paths: Pick<Paths, "owned" | "profile" | "receipts">, digest: string, end: ManualJournalEnd, reason: string, now = Date.now(), io: Pick<DeployIo, "releasePaths"> & Partial<Pick<DeployIo, "loopbackRead">> = {}): Promise<string> {
  if (!MANUAL_JOURNAL_ENDS.includes(end)) {
    throw new Error(`close-journal accepts only ${MANUAL_JOURNAL_ENDS.join(" or ")}; other ends belong to the runner`);
  }
  const closed = await withRunLock(paths, () => closeRunJournalUnlocked(paths, digest, end, reason, { allowReplaceFailed: true, requireSilentNow: now }, io));
  if (closed === undefined) throw new Error(`Cannot close journal ${digest}: another host update holds the lock`);
  return closed;
}

const AUTO_CLOSE_FROM_RECEIPT: readonly ReceiptOutcome[] = ["DONE", "DRY", "REFUSED", "ROLLED-BACK", "RESUME-UNCONFIRMED", "EXTERNAL-OUTAGE"];

function settledReceiptOutcome(paths: Pick<Paths, "receipts">, digest: string): ReceiptOutcome | undefined {
  const path = join(paths.receipts.run, `${digest}.json`);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = readJson(path);
    const outcome = parsed.outcome;
    return typeof outcome === "string" && AUTO_CLOSE_FROM_RECEIPT.includes(outcome as ReceiptOutcome) ? outcome as ReceiptOutcome : undefined;
  } catch (error) {
    console.error(`Could not read prior receipt ${path}: ${message(error)}`);
    return undefined;
  }
}

async function reconcileOpenJournals(paths: Pick<Paths, "owned" | "receipts" | "profile">, currentDigest: string, receipt: Record<string, unknown>, io: Pick<DeployIo, "releasePaths">): Promise<void> {
  const root = join(paths.owned, "runs");
  if (!existsSync(root)) return;
  const closed: string[] = [];
  for (const name of readdirSync(root)) {
    if (name === currentDigest || !DIGEST.test(name)) continue;
    const reading = await readRunJournal(runJournalPath(paths, name));
    if (reading.kind === "none" || (reading.kind === "run" && reading.run.end !== null)) continue;
    const settled = settledReceiptOutcome(paths, name);
    if (settled !== undefined) {
      const note = `Earlier update ${name} ended ${settled} by its receipt`;
      await closeRunJournalUnlocked(paths, name, OUTCOME_JOURNAL_ENDS[settled], note, { receipt }, io);
      console.error(note);
      closed.push(note);
      continue;
    }
    if (reading.kind === "unreadable") {
      throw new Refused(`an earlier update's journal (${name}) is unreadable (${reading.cause}); follow docs/wiki/install/go-back.md`);
    }
    if (!journalHasStopped(reading.run, paths, name)) {
      const note = `Earlier update ${name} ended before it stopped anything`;
      await closeRunJournalUnlocked(paths, name, "failed", note, { receipt }, io);
      console.error(note);
      closed.push(note);
      continue;
    }
    const at = programRunProgress(reading.run).step ?? "unknown";
    throw new Refused(`an earlier update (${name}) stopped at ${at}; follow docs/wiki/install/go-back.md`);
  }
  if (closed.length > 0) receipt.closedPriorRuns = closed;
}

const STEP_MAP: Partial<Record<string, UpdateJournalStep>> = {
  preflight: "preflight", unpack: "unpack", "check-target-install": "check-target-install", rehearsal: "rehearsal",
  "herdr-snapshot": "herdr-snapshot", "stop-tasks": "stop-tasks", "store-backup": "store-backup",
  install: "install", "start-tasks": "start-tasks", "review-history-read": "review-history",
  canary: "canary", "herdr-check": "herdr-check", "herdr-resume-check": "herdr-check",
};

/** Way-back steps carry their own step names at the end of `steps` so `programRunProgress` names the way-back step itself. */
function applyRollbackStep(journal: RunJournal, name: string, at: string, steps: RunJournal["steps"]): RunJournal {
  for (const entry of steps) {
    if (entry.state === "undoing") { entry.state = "undone"; entry.at = at; }
  }
  const existing = steps.find((entry) => entry.name === name);
  if (existing !== undefined) { existing.state = "undoing"; existing.at = at; existing.reason = null; }
  else steps.push({ name, state: "undoing", at, reason: null });
  return { ...journal, direction: "back", directionAt: journal.directionAt ?? at, steps };
}

function applyStepToJournal(journal: RunJournal, name: string, at: string, fields?: Record<string, unknown>): RunJournal {
  const steps = journal.steps.map((entry) => ({ ...entry }));
  const set = (stepName: UpdateJournalStep, state: RunJournal["steps"][number]["state"], reason: string | null = null) => {
    const entry = steps.find((candidate) => candidate.name === stepName)!;
    entry.state = state;
    entry.at = at;
    entry.reason = reason;
  };
  if (name === "judge-wait") { set("preflight", "begun", `waiting for review judge: ${Array.isArray(fields?.rounds) ? fields.rounds.join(", ") : "unknown"}`); return { ...journal, steps }; }
  if (name === "judge-wait-over") { set("preflight", "begun", null); return { ...journal, steps }; }
  if (name === "crossing") { set("herdr-snapshot", "finished"); return { ...journal, steps }; }
  if (name === "canary-reply" || name === "canary-cleanup") { steps.find((candidate) => candidate.name === "canary")!.at = at; return { ...journal, steps }; }
  if (name === "restart-tasks" || name === "refused-restart" || name.startsWith("rollback-")) return applyRollbackStep(journal, name, at, steps);
  const mapped = STEP_MAP[name];
  if (mapped === undefined) return journal;
  for (const prior of steps.slice(0, UPDATE_JOURNAL_STEPS.indexOf(mapped))) {
    if (prior.state === "begun") { prior.state = "finished"; prior.at = at; prior.reason = null; }
  }
  set(mapped, "begun", null);
  return { ...journal, steps };
}

const TIMED_PHASES = ["preparation", "forward", "check", "judge"] as const;
type TimedPhase = (typeof TIMED_PHASES)[number];
const PREPARATION_REPLAY_LIMIT = 2;
type ForwardStep = "stop-tasks" | "store-backup" | "install" | "start-tasks" | "check";
const FORWARD_CHECK_STEPS: readonly UpdateJournalStep[] = ["review-history", "canary", "herdr-check"];
type ForwardReplay = { step: ForwardStep; before: HerdrSnapshot; keepRunning: string[]; installed?: { warning: string | null }; check?: CheckProgress };
type UpdateReplay = { journal: RunJournal; facts: Record<string, unknown>; bytes: Buffer; attempts: number; forward?: ForwardReplay };
const FORWARD_REPLAY_LIMIT = 2;
const preparationWakePath = (paths: Paths, digest: string): string => join(runDir(paths, digest), "preparation-wake");

type UpdateJournalHandle = {
  step: (name: string, fields?: Record<string, unknown>) => void;
  updateFacts: (patch: Record<string, unknown>) => void;
  setPastStop: (value: boolean) => void;
  recordProblem: (file: string, error: unknown) => void;
  flush: (throwPrepError?: boolean) => Promise<void>;
  finish: (outcome: ReceiptOutcome, reason: string | undefined, held: boolean) => Promise<boolean>;
  stopHeartbeat: () => void;
  timePhase: (phase?: TimedPhase, firstServe?: string) => void;
  used: (phase: TimedPhase) => number;
};

async function openUpdateJournal(paths: Paths, digest: string, started: number, go: Go, receipt: Record<string, unknown>,
  clock: Clock, heartbeatMs = JOURNAL_HEARTBEAT_MS, replay?: UpdateReplay): Promise<UpdateJournalHandle> {
  const folder = runDir(paths, digest);
  mkdirSync(folder, { recursive: true });
  const jPath = runJournalPath(paths, digest);
  const fPath = runFactsPath(paths, digest);
  let journal: RunJournal = replay?.journal ?? {
    version: 1, run: HOST_UPDATE_RUN, id: digest, startedAt: new Date(started).toISOString(),
    direction: "forward", reason: null, end: null,
    steps: UPDATE_JOURNAL_STEPS.map((name) => ({ name, state: "waiting", at: null, reason: null })),
  };
  const facts: Record<string, unknown> = replay?.facts ?? {
    digest, go, programs: { node: process.execPath, runner: paths.runner, version: runnerBundleHash() }, bootId: null,
    tasks: go.expectedTasks, backupFolder: null, herdrBefore: null, herdrAfter: null, warnings: [],
  };
  const previous = facts.phaseUsedMs;
  const usedMs = { preparation: 0, forward: 0, check: 0, judge: 0 };
  for (const phase of TIMED_PHASES) {
    if (replay === undefined) break;
    const value = isRecord(previous) ? previous[phase] : undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Refused("The saved phase clock cannot be verified");
    usedMs[phase] = value;
  }
  let active: TimedPhase | undefined = replay?.forward?.step === "check" ? "check" : replay?.forward === undefined ? "preparation" : "forward";
  let since = liveNow(clock);
  const used = (phase: TimedPhase) => usedMs[phase] + (phase === active ? liveNow(clock) - since : 0);
  const writeFacts = () => {
    facts.phaseUsedMs = Object.fromEntries(TIMED_PHASES.map((phase) => [phase, used(phase)]));
    replaceFile(fPath, `${JSON.stringify(facts, null, 2)}\n`);
  };
  if (replay?.forward !== undefined) facts.forwardAttempts = replay.attempts + 1;
  else if (replay !== undefined) {
    facts.preparationAttempts = replay.attempts + 1;
    journal = { ...journal, steps: journal.steps.map((entry) => ({ ...entry, state: "waiting", at: null, reason: null })) };
  }
  writeFacts();
  await saveRunJournal(jPath, journal);
  if (replay !== undefined) rmSync(preparationWakePath(paths, digest), { force: true });
  let pastStop = replay?.forward !== undefined;
  let prepError: { file: string; error: unknown } | undefined;
  const recordProblem = (file: string, error: unknown): void => {
    const list = (receipt.journalWriteProblems as { file: string; error: string }[] | undefined) ?? [];
    list.push({ file, error: message(error) });
    receipt.journalWriteProblems = list;
  };
  const checkpoint = () => {
    try { writeFacts(); } catch (error) {
      if (pastStop) recordProblem(fPath, error);
      else prepError ??= { file: fPath, error };
    }
  };
  const timePhase = (phase?: TimedPhase, firstServe?: string) => {
    if (active === phase) return;
    if (active !== undefined) usedMs[active] = used(active);
    since = liveNow(clock);
    active = phase;
    if (firstServe === undefined) checkpoint();
    else {
      Object.assign(facts, { checkStartedAt: firstServe, check: { kind: "startup" } });
      writeFacts();
    }
  };
  let pending = Promise.resolve();
  // Catch inside the chain so a failed write can never become an unhandled rejection.
  const queue = (write: () => Promise<void>) => {
    pending = pending.then(async () => {
      try { await write(); } catch (error) {
        if (pastStop) recordProblem(jPath, error);
        else prepError ??= { file: jPath, error };
      }
    });
  };
  const heartbeat = setInterval(() => {
    if (active !== undefined) checkpoint();
    void showJournalAlive(jPath).catch((error: unknown) => { receipt.heartbeatError = message(error); });
  }, heartbeatMs);
  heartbeat.unref();
  return {
    step: (name, fields) => {
      if (name === "judge-wait") timePhase("judge");
      if (name === "judge-wait-over") timePhase("preparation");
      const next = applyStepToJournal(journal, name, new Date().toISOString(), fields);
      if (next === journal) return;
      journal = next;
      if (active !== undefined) checkpoint();
      const snapshot = journal;
      queue(() => saveRunJournal(jPath, snapshot));
    },
    updateFacts: (patch) => {
      const { warning, resumeIssues, ...rest } = patch;
      Object.assign(facts, rest);
      const warnings = facts.warnings as unknown[];
      if (warning !== undefined) warnings.push(warning);
      if (Array.isArray(resumeIssues)) warnings.push(...(resumeIssues as unknown[]));
      try { writeFacts(); } catch (error) {
        if (!pastStop || patch.held === true || patch.installed !== undefined || patch.check !== undefined) throw new Refused(`cannot write update facts (${fPath}): ${message(error)}`, { cause: error });
        recordProblem(fPath, error);
      }
    },
    setPastStop: (value) => { pastStop = value; },
    recordProblem,
    flush: async (throwPrepError = true) => {
      await pending;
      if (throwPrepError && !pastStop && prepError !== undefined) {
        throw new Refused(`cannot write update journal (${prepError.file}): ${message(prepError.error)}`, { cause: prepError.error });
      }
    },
    finish: async (outcome, reason, held) => {
      timePhase();
      clearInterval(heartbeat);
      await pending;
      if (held && outcome === "ROLLBACK-UNSAFE") return false;
      const end = OUTCOME_JOURNAL_ENDS[outcome];
      const now = new Date().toISOString();
      const steps = journal.steps.map((entry) => {
        if (end === "completed" && entry.state === "begun") return { ...entry, state: "finished" as const, at: now, reason: null };
        if (end === "went-back" && entry.state === "undoing") return { ...entry, state: "undone" as const, at: now, reason: null };
        return entry;
      });
      journal = { ...journal, ...(outcome === "DONE" || outcome === "RESUME-UNCONFIRMED" || outcome === "EXTERNAL-OUTAGE" ? { direction: "open" as const } : {}), end, reason: reason ?? null, steps };
      try { await saveRunJournal(jPath, journal); return true; } catch (error) { recordProblem(jPath, error); return false; }
    },
    stopHeartbeat: () => { timePhase(); clearInterval(heartbeat); },
    timePhase, used,
  };
}

const rollbackFailureOutcome = (held: boolean, crossed: boolean): ReceiptOutcome => held ? "ROLLBACK-UNSAFE" : crossed ? "FAILED" : "REFUSED";
function recordRollbackFailure(receipt: Record<string, unknown>, failure: unknown, held: boolean): { outcome: ReceiptOutcome; reason: string } {
  const reason = message(failure);
  if (failure instanceof RollbackUnsafe) {
    receipt.rollbackFailure = { step: "rollback-restore", reason };
    return { outcome: held || (receipt.rollbackRestart as { healthy?: boolean } | undefined)?.healthy === true ? "ROLLBACK-UNSAFE" : "FAILED", reason };
  }
  receipt.rollbackFailure = { step: receipt.step, reason };
  return { outcome: held && !(failure instanceof RestoredHerdrFailure) ? "ROLLBACK-UNSAFE" : "FAILED", reason: `rollback failed at ${String(receipt.step)}: ${reason}` };
}

function removeRunFolder(folder: string, left: string[]): void {
  const entries = readdirSync(folder);
  if (entries.some((entry) => entry.startsWith("journal.damaged."))) {
    for (const entry of entries) if (!entry.startsWith("journal.damaged.")) rmSync(join(folder, entry), { recursive: true, force: true });
    return;
  }
  const problem = removeUnpacked(folder);
  if (problem !== undefined) left.push(problem);
}

function dropOlderRuns(owned: string, digest: string, left: string[]): void {
  const runsRoot = join(owned, RUNS_DIR);
  if (!existsSync(runsRoot)) return;
  for (const name of readdirSync(runsRoot)) {
    if (name === digest || !DIGEST.test(name)) continue;
    const jPath = runJournalPath({ owned }, name);
    if (!existsSync(jPath)) continue;
    // Never remove an open or unreadable journal, and preserve any damaged journal copy.
    try {
      const parsed: unknown = JSON.parse(readFileSync(jPath, "utf8"));
      if (!isRunJournal(parsed) || parsed.end === null) continue;
    } catch (error) { left.push(`run ${name}: ${message(error)}`); continue; }
    removeRunFolder(join(runsRoot, name), left);
  }
}

function dropPendingSaves({ owned }: Paths, mode: Go["mode"] | undefined, outcome: ReceiptOutcome, receipt: Record<string, unknown>): void {
  if (mode !== "run" || !(opensHost(outcome) || outcome === "ROLLED-BACK" || outcome === "REFUSED") || !existsSync(owned)) return;
  try {
    const problems = readdirSync(owned, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() && PENDING_SAVE.test(entry.name) ? removeUnpacked(join(owned, entry.name)) ?? [] : []);
    if (problems.length > 0) receipt.pendingSavesLeft = problems;
  } catch (error) { receipt.pendingSavesLeft = [message(error)]; }
}

/** A saved set holds keys, so after a passed update only its own stays. DONE is written by then, and nothing here changes it. */
async function dropOlderSets({ owned }: Paths, digest: string, receipt: Record<string, unknown>, writeAgain: () => Promise<unknown>): Promise<void> {
  if (!existsSync(owned)) return;
  const left: string[] = [];
  try {
    const entries = readdirSync(owned);
    const older = entries.filter((name) => SAVED_SET.test(name) && name !== `${digest}.stores`);
    for (const name of older) {
      const problem = removeUnpacked(join(owned, name));
      if (problem !== undefined) left.push(problem);
      else {
        const oldDigest = name.replace(SAVED_SET, "$1");
        rmSync(stoppedFile({ owned }, oldDigest), { force: true });
        rmSync(hostStateSnapshotFile({ owned }, oldDigest), { force: true });
      }
    }
    for (const name of entries) {
      if (!HOST_STATE_FILE.test(name) || name === `${digest}.host-state.json`) continue;
      try { rmSync(join(owned, name), { force: true }); }
      catch (error) { left.push(`could not remove ${join(owned, name)}: ${message(error)}`); }
    }
    dropOlderRuns(owned, digest, left);
  } catch (error) { left.push(message(error)); }
  if (left.length === 0) return;
  receipt.olderSetsLeft = left;
  try { await writeAgain(); } catch (error) { left.push(message(error)); }
}

/** A dry run changes nothing, so the staging must be reusable by the real run that follows it. */
function removeDryStaging(releaseDir: string): void {
  const problem = removeUnpacked(releaseDir);
  if (problem !== undefined) throw new Refused(problem);
}

function retireOrRecord(paths: Paths, digest: string, folders: string[], active: UpdateJournalHandle, makeBody: () => string): void {
  try { retireGoFile(paths, digest); } catch (error) {
    active.recordProblem(paths.go, error);
    const updated = makeBody();
    for (const folder of folders) {
      try { replaceFile(join(folder, `${digest}.json`), updated); } catch (rewriteError) { console.error(`Could not record go retirement problem: ${message(rewriteError)}`); }
    }
  }
}

function appendStepLine(path: string, line: string): void {
  const file = openSync(path, "a+");
  try {
    const { size } = fstatSync(file);
    const last = Buffer.alloc(1);
    const needsBreak = size > 0 && readSync(file, last, 0, last.length, size - 1) === last.length && last.toString() !== "\n";
    appendFileSync(file, `${needsBreak ? "\n" : ""}${line}\n`);
  } finally { closeSync(file); }
}

/** Appends each step to the steps log and writes the one receipt, in the folders where the go file's mode is polled. */
function receiptWriter(paths: Paths, digest: string, mode: "dry" | "run" | undefined, receipt: Record<string, unknown>,
  journal?: () => UpdateJournalHandle | undefined, io: Pick<DeployIo, "releasePaths"> = {}, releaseDir?: () => string | undefined) {
  // A file whose mode cannot be read has no known poller, so its refusal is written to both.
  const folders = mode === undefined ? [paths.receipts.run, paths.receipts.dry] : [paths.receipts[mode]];
  const step = (name: string, fields?: Record<string, unknown>): void => {
    receipt.step = name;
    for (const folder of folders) appendStepLine(join(folder, `${digest}.steps.jsonl`), JSON.stringify({ step: name, at: new Date().toISOString(), ...fields }));
    journal?.()?.step(name, fields);
  };
  const finish = async (outcome: ReceiptOutcome, reason?: string, over = false): Promise<number> => {
    const held = mode === "run" && isHeldRun(paths, digest, io);
    requireOutcomeDecision(paths, digest, outcome, reason, receipt, held);
    if (outcome === "ROLLBACK-UNSAFE") receipt.manualRecovery = manualRecoveryCommand(paths, digest, held, (receipt.rollbackRestart as { healthy?: boolean } | undefined)?.healthy === true);
    if (outcome === "FAILED") {
      receipt.watchdogHerdr = "Unverified after FAILED (CAI-6258)";
      if (receipt.rollBackSkipped === undefined && receipt.rollbackFailure === undefined) {
        receipt.rollBackSkipped = reason ?? "Rollback did not start";
      }
    }
    dropPendingSaves(paths, mode, outcome, receipt);
    // Its removal takes the words off a page that stayed connected. The next sidecar ignores a file left behind.
    clearUpdateNotice(receipt, true);
    const snapshot = hostStateSnapshotFile(paths, digest);
    if (existsSync(snapshot)) {
      try { rmSync(snapshot, { force: true }); }
      catch (error) { receipt.hostStateCleanupProblem = message(error); }
    }
    // Record the wanted switch before writing result.json so a crash after the end still switches.
    recordOutcomeSwitch(paths, digest, mode, outcome, releaseDir, receipt);
    const makeBody = () => `${JSON.stringify({ ...receipt, outcome, reason, finishedAt: new Date().toISOString() }, null, 2)}\n`;
    const active = journal?.();
    if (active !== undefined) {
      const resultFile = runResultPath(paths, digest);
      await active.flush(false);
      try { replaceFile(resultFile, makeBody()); } catch (error) { active.recordProblem(resultFile, error); }
      if (await active.finish(outcome, activationReason(reason, receipt), held) && held) releaseHold(paths, digest, io, receipt);
    }
    const body = makeBody();
    for (const folder of folders) (over ? replaceFile : writeOnce)(join(folder, `${digest}.json`), body);
    if (active && !over && (!held || !isHeldRun(paths, digest, io))) retireOrRecord(paths, digest, folders, active, makeBody);
    return EXIT_CODES[outcome];
  };
  return { step, finish };
}

type ClaimOutcome = { exit: number } | { error: unknown } | { go?: Go; journal?: UpdateJournalHandle };

async function claimRun(paths: Paths, bytes: Buffer, digest: string, started: number, mode: "dry" | "run" | undefined,
  receipt: Record<string, unknown>, clock: Clock, heartbeatMs = JOURNAL_HEARTBEAT_MS, locked = false, io: DeployIo = WINDOWS_IO): Promise<ClaimOutcome> {
  if (mode !== "run") return writeOnce(join(paths.claims, digest), `${new Date(started).toISOString()}\n`) ? {} : { exit: 3 };
  const claim = async (): Promise<ClaimOutcome> => {
    const resultFile = runResultPath(paths, digest);
    const receiptFile = join(paths.receipts.run, `${digest}.json`);
    if (existsSync(resultFile) && (!existsSync(receiptFile) || existsSync(manualRecoveryPath(paths, digest)))) {
      const saved = readFileSync(resultFile, "utf8");
      const parsed = JSON.parse(saved) as { outcome?: unknown; reason?: unknown };
      const outcome: ReceiptOutcome = typeof parsed.outcome === "string" && Object.hasOwn(EXIT_CODES, parsed.outcome) ? parsed.outcome as ReceiptOutcome : "FAILED";
      await checkSavedResult(paths, digest, io, outcome, parsed);
      writeOnce(receiptFile, JSON.stringify({ ...parsed, outcome }));
      const fileIo = { releasePaths: io.releasePaths };
      if (outcome === "ROLLBACK-UNSAFE" && isHeldRun(paths, digest, fileIo)) return { exit: EXIT_CODES[outcome] };
      if (!existsSync(manualRecoveryPath(paths, digest))) await closeRunJournalUnlocked(paths, digest, OUTCOME_JOURNAL_ENDS[outcome], typeof parsed.reason === "string" ? parsed.reason : outcome, { ignoreMissing: true, replaceEnded: true, receipt: parsed }, fileIo);
      retireGoFile(paths, digest);
      return { exit: EXIT_CODES[outcome] };
    }
    if (!writeOnce(join(paths.claims, digest), `${new Date(started).toISOString()}\n`)) return { exit: 3 };
    try {
      const go = parseGo(bytes, started);
      await reconcileOpenJournals(paths, digest, receipt, io);
      sweepRehearsals(paths);
      if (locked) await setRecoveryTask(true, io);
      return { go, journal: await openUpdateJournal(paths, digest, started, go, receipt, clock, heartbeatMs) };
    } catch (error) { return { error }; }
  };
  const claimed = locked ? await claim() : await withRunLock(paths, claim);
  return claimed ?? { exit: 3 };
}

function requireNoUnfinishedRestores(paths: Paths): void {
  const unfinished = unfinishedRestores(paths);
  if (unfinished.length > 0) throw new Refused(`an earlier restore is unfinished: ${unfinished.map((name) => join(paths.owned, `${name}.stores`, RESTORE_PLAN_FILE)).join(", ")}`);
}

function buildRunContext(go: Go, paths: Paths, digest: string, receipt: Record<string, unknown>, started: number,
  waits: { waitedMs: number }, clock: Clock, step: Run["step"], activeJournal?: UpdateJournalHandle): Run {
  return {
    go, paths, digest, receipt,
    left: (ceiling) => Math.min(ceiling, started + waits.waitedMs + RUN_DEADLINE_MS - clock.now()),
    step,
    ...(activeJournal === undefined ? {} : {
      updateFacts: activeJournal.updateFacts,
      flushJournal: () => activeJournal.flush(),
      markPastStop: () => { activeJournal.setPastStop(true); },
    }),
  };
}

async function finishUnchangedInstallRefusal(error: unknown, recover: StoreBackup["recoverRefusal"], parts: string[],
  finish: ReturnType<typeof receiptWriter>["finish"], held: boolean): Promise<number | undefined> {
  if (!(error instanceof InstallRefused) || recover === undefined) return undefined;
  const recovery = await recover(error.bothTracks).catch((failure: unknown) => {
    if (failure instanceof UpdateChildBusy && failure.cause === undefined) return undefined;
    throw failure;
  });
  if (recovery === undefined) return 0;
  if (recovery.skip !== undefined) { parts.push(`refused restart skipped: ${recovery.skip}`); return undefined; }
  if (recovery.problem !== undefined) return finish(held ? "ROLLBACK-UNSAFE" : "FAILED", [...parts, `refused-restart: ${recovery.problem}`].filter(Boolean).join("; "));
  await error.freeTarget();
  return finish("REFUSED", parts.filter(Boolean).join("; "));
}

function startUpdatePhase(run: Run, clock: Clock, phase: "preparation" | "forward" | "check", limit: number, journal?: UpdateJournalHandle, firstServe?: string): void {
  if (!run.recoverable) return;
  journal?.timePhase(phase, firstServe);
  const started = liveNow(clock);
  run.left = (ceiling) => Math.min(ceiling, limit - (journal?.used(phase) ?? liveNow(clock) - started));
}

async function recordSwitchIntent(run: Run, folder: string, clock: Clock, io: DeployIo, journal?: UpdateJournalHandle, replayingCheck = false): Promise<void> {
  if (!run.recoverable || replayingCheck) return;
  const { paths, digest, go } = run;
  run.updateFacts?.({ backupFolder: folder });
  savedRestore(paths, digest, go.target.sha, readJson(runFactsPath(paths, digest)), io);
  await writeRunJournalAtomically(switchIntentPath(paths, digest), JSON.stringify({ digest }));
  run.checkStarts = () => {
    const firstServe = new Date(clock.now()).toISOString();
    startUpdatePhase(run, clock, "check", checkRunLimit(go.track === "herdr"), journal, firstServe);
    run.receipt.servedAt = firstServe;
    run.check = { kind: "startup" };
  };
}

async function checkUpdatedHost(run: Run, checked: Checked, bin: string, releaseDir: string, steps: Steps,
  before: HerdrSnapshot, readHerdr: (() => Promise<HerdrSnapshot>) | undefined, afterOutage = false, requireReadable = false): Promise<string | undefined> {
  const { step } = run;
  if (!afterOutage && run.check?.kind === "complete") return run.check.warning ?? undefined;
  if (!afterOutage && run.check?.kind === "canary failed") {
    throw new CanaryFailure(run.check.external ? "external" : "rollback", run.check.reason);
  }
  if (!afterOutage && (run.check === undefined || run.check.kind === "review") && checked.readReviewHistory !== undefined) {
    step("review-history-read");
    requireReviewHistoryReply(await checked.readReviewHistory(bin, releaseDir, run.left));
  }
  if (!afterOutage && run.check?.kind === "review") saveCheck(run, { kind: "canary" });
  if (!afterOutage && (run.check === undefined || run.check.kind === "canary")) {
    await steps.canary(run, checked, bin, releaseDir);
    if (run.check?.kind === "canary") saveCheck(run, { kind: "herdr" });
  }
  const warning = await checkUpdatedHerdr(run, checked, before, readHerdr, requireReadable);
  if (run.check !== undefined && run.left(CHECK_RUN_MS) < 0) throw new Error("The check ran out of time");
  if (!afterOutage) saveCheck(run, { kind: "complete", warning: warning ?? null });
  return warning;
}

async function checkUpdatedHerdr(run: Run, checked: Checked, before: HerdrSnapshot, readHerdr: (() => Promise<HerdrSnapshot>) | undefined, requireReadable: boolean): Promise<string | undefined> {
  const { go, step, receipt } = run;
  if (trackPlan(go).driftCheck) {
    const read = requireReadable ? boundedHerdrRead(run, checked) : readHerdr;
    if (requireReadable && read === undefined) throw new Error("The Herdr check is unreadable");
    await requireHerdrUnchanged(receipt, before, read, step);
    run.updateFacts?.({ herdrAfter: receipt.herdrAfter });
    return undefined;
  }
  const problems = await checkResumes(run, checked, before, requireReadable);
  receipt.herdrResumeProblems = problems;
  return problems.length > 0 ? problems.join("; ") : undefined;
}

function boundedHerdrRead(run: Run, checked: Checked): (() => Promise<HerdrSnapshot>) | undefined {
  const read = checked.readHerdr, started = run.left(CHECK_RUN_MS);
  if (read === undefined) return undefined;
  return () => read((ceiling) => Math.min(run.left(ceiling), HERDR_DRIFT_CHECK_MS - (started - run.left(CHECK_RUN_MS))));
}

async function waitForRollbackAdmission(error: unknown, locked: boolean | undefined, journal: UpdateJournalHandle | undefined, step: Run["step"]): Promise<number | undefined> {
  if (error instanceof UpdateChildBusy) return 0;
  if (!(error instanceof RestoreAdmissionRefused) || !locked) return undefined;
  step("rollback-waiting", { reason: message(error) });
  await journal?.flush();
  return 1;
}

/**
 * Runs one go file to a receipt. Exits 0 for DONE or DRY, 1 for failures and held outcomes, 2 for REFUSED,
 * 3 when already claimed, and 5 for RESUME-UNCONFIRMED.
 * `join` is `win32.join` on the host; it also lets tests use folders on any platform.
 */
export async function runGo(paths: Paths, steps: Steps = WINDOWS_STEPS, clock: Clock = WINDOWS_IO,
  options: { heartbeatMs?: number; locked?: boolean; io?: DeployIo; replay?: UpdateReplay | undefined } = {}): Promise<number> {
  const replay = options.replay;
  const started = replay === undefined ? clock.now() : Date.parse(replay.journal.startedAt);
  const bytes = replay?.bytes ?? readFileSync(paths.go), digest = sha256(bytes);
  const { mode, track } = declared(bytes);
  for (const folder of [paths.claims, paths.receipts.run, paths.receipts.dry, paths.owned]) mkdirSync(folder, { recursive: true });
  const receipt: Record<string, unknown> = { digest, startedAt: new Date(started).toISOString(), runner: { sha256: runnerBundleHash(), node: process.version },
    ...(track === undefined ? {} : { track }) };
  const runIo = options.io ?? WINDOWS_IO, fileIo = { releasePaths: runIo.releasePaths };
  const claim = await (replay
    ? reopenUpdate(paths, digest, replay, receipt, clock, options.heartbeatMs)
    : claimRun(paths, bytes, digest, started, mode, receipt, clock, options.heartbeatMs, options.locked, runIo));
  if ("exit" in claim) return claim.exit;
  if ("error" in claim) return replay?.forward !== undefined ? recoverUpdate(paths, digest, runIo, { cause: claim.error })
    : receiptWriter(paths, digest, mode, receipt, undefined, fileIo).finish("REFUSED", message(claim.error));
  const { go: parsedGo, journal: activeJournal } = claim;
  const waits = { waitedMs: activeJournal?.used("judge") ?? 0 };
  let crossed = replay?.forward !== undefined, unpacked: string | undefined, targetReleaseDir: string | undefined, before: HerdrSnapshot | undefined;
  let rollBack: (() => Promise<void>) | undefined, recoverRefusal: StoreBackup["recoverRefusal"];
  const { step, finish } = receiptWriter(paths, digest, mode, receipt, () => activeJournal, fileIo, () => targetReleaseDir);
  let readHerdr: (() => Promise<HerdrSnapshot>) | undefined, verifyHerdr: (() => Promise<string | undefined>) | undefined;
  const settle = async (outcome: OpenOutcome, reason?: string): Promise<number> => {
    activeJournal?.timePhase();
    if (options.locked || isHeldRun(paths, digest, fileIo)) requireOutcomeDecision(paths, digest, outcome, reason, receipt);
    await activateAfterOpen(paths, digest, runIo, receipt);
    return finish(outcome, reason);
  };
  const prepareFailure = async (error: unknown): Promise<number | undefined> => {
    if (error instanceof UpdateChildBusy) return deferUpdateChild(error);
    if (options.locked && crossed && rollBack === undefined) {
      activeJournal?.stopHeartbeat();
      return recoverUpdate(paths, digest, runIo, { cause: error });
    }
    if (options.locked && crossed) recordUpdateFailure(paths, digest, error);
    return options.locked && await waitForUpdateChild(paths, digest, runIo) ? 0 : undefined;
  };
  const finishFailure = async (error: unknown): Promise<number> => {
    const deferred = await prepareFailure(error);
    if (deferred !== undefined) return deferred;
    const outage = canaryHoldOutcome(error), parts = [message(error)];
    try { if (outage !== undefined) return settle(outage, parts.concat(await verifyHerdr?.() ?? []).join("; ")); }
    catch (drift) {
      parts.push(openActivationProblem(paths, digest, drift));
      if (options.locked && crossed) decideUpdate(paths, digest, { word: "go back", reason: parts.join("; ") });
    }
    activeJournal?.timePhase();
    if (!crossed && unpacked !== undefined) parts.push(removeUnpacked(unpacked) ?? "");
    parts.push(...await driftAfterFailure(receipt, crossed && track === "cairn" ? before : undefined, readHerdr));
    const activeHold = isHeldRun(paths, digest, fileIo);
    const refused = await finishUnchangedInstallRefusal(error, recoverRefusal, parts, finish, activeHold);
    if (refused !== undefined) return refused;
    let outcome = rollbackFailureOutcome(activeHold, crossed);
    if (rollBack !== undefined) {
      receipt.reason = message(error);
      try { await rollBack(); outcome = "ROLLED-BACK"; }
      catch (failure) {
        const waiting = await waitForRollbackAdmission(failure, options.locked, activeJournal, step);
        if (waiting !== undefined) return waiting;
        const result = recordRollbackFailure(receipt, failure, activeHold);
        outcome = result.outcome;
        parts.push(result.reason);
      }
    }
    if (outcome === "ROLLED-BACK" && error instanceof InstallRefused) await error.freeTarget();
    return finish(outcome, parts.filter(Boolean).join("; "));
  };
  let settled: { outcome: "DONE" | "RESUME-UNCONFIRMED"; reason?: string } | undefined;
  try {
    const prepare = async (run: Run) => {
      const { go } = run;
      beginPreparation(run, options.locked, replay, clock, activeJournal);
      const onceNoJudgeRuns = async (ready: Checked): Promise<Checked> => {
        let current = ready;
        while (await waitForJudges(run, current, waits, clock)) { step("preflight"); current = await steps.preflight(run, current.archiveBytes); }
        return current;
      };
      step("preflight");
      let checked = await steps.preflight(run);
      if (go.mode !== "dry") checked = await onceNoJudgeRuns(checked);
      step("unpack");
      const { releaseDir, bin, staging, keepRunning, hostStateFile } = await steps.unpack(run, checked);
      run.keepRunning = keepRunning;
      run.hostStateFile = hostStateFile;
      unpacked = staging ?? releaseDir;
      if (go.mode === "dry") { unpacked = undefined; removeDryStaging(staging ?? releaseDir); return { checked, bin, releaseDir, before: undefined }; }
      await steps.rehearse(run, checked.configPath, releaseDir);
      let backup: StoreBackup | undefined;
      for (;;) {
        const snapshot = checked.readHerdr;
        readHerdr = snapshot === undefined ? undefined : () => snapshot(run.left);
        before = await lastReadBeforeLine(run, checked);
        requireTimeToSwitch(run);
        startUpdatePhase(run, clock, "forward", FORWARD_RUN_MS, activeJournal);
        if (run.recoverable && run.hostStateFile !== undefined) {
          run.updateFacts?.({ keepRunning: run.keepRunning ?? [], hostStateHash: sha256(readFileSync(run.hostStateFile)), reviewDataHost: checked.readReviewHistory !== undefined });
        }
        step("crossing");
        await activeJournal?.flush();
        crossed = true;
        backup = await steps.saveStores(run, checked, bin, releaseDir).catch((error: unknown) => {
          // The tasks are running the rollback release again, so nothing has changed.
          if (error instanceof Refused) { crossed = false; activeJournal?.setPastStop(false); }
          throw error;
        });
        if (backup !== undefined) break;
        crossed = false;
        activeJournal?.setPastStop(false);
        startUpdatePhase(run, clock, "preparation", RUN_DEADLINE_MS, activeJournal);
        checked = await onceNoJudgeRuns(checked);
        const refreshed = await steps.recheck(run, checked, bin, releaseDir);
        run.keepRunning = refreshed.keepRunning;
        run.hostStateFile = refreshed.hostStateFile;
      }
      return { checked, bin, releaseDir, backup, before };
    };
    try {
      const go = parsedGo ?? parseGo(bytes, started);
      Object.assign(receipt, { mode: go.mode, target: go.target, rollback: { sha: go.rollback.sha, stage: go.rollback.stage } });
      const run = buildRunContext(go, paths, digest, receipt, started, waits, clock, step, activeJournal);
      const prepared = replay?.forward === undefined ? await prepare(run) : await resumeForward(run, replay, clock, runIo, activeJournal);
      const { checked, bin, releaseDir, backup }: { checked: Checked; bin: string; releaseDir: string; backup?: StoreBackup } = prepared;
      targetReleaseDir = releaseDir;
      before = prepared.before;
      if (backup === undefined) return await finish("DRY");
      readHerdr = checked.readHerdr === undefined ? undefined : () => checked.readHerdr!(run.left);
      const saving = checked, { folder } = backup;
      if (before === undefined) throw new Error("The Herdr baseline is missing");
      const replayingCheck = replay?.forward?.step === "check";
      await recordSwitchIntent(run, folder, clock, runIo, activeJournal, replayingCheck);
      rollBack = () => run.recoverable ? updateRollback(run, saving, bin, releaseDir, folder, steps.rollBack) : steps.rollBack(run, saving, bin, releaseDir, folder);
      recoverRefusal = backup.recoverRefusal;
      const resumeWarning = await startOrResumeCheck(run, checked, bin, releaseDir, steps, replayingCheck);
      const snapshot = before;
      verifyHerdr = async () => [await checkUpdatedHost(run, checked, bin, releaseDir, steps, snapshot, readHerdr, true, true), resumeWarning].filter(Boolean).join("; ") || undefined;
      const warning = await checkUpdatedHost(run, checked, bin, releaseDir, steps, before, readHerdr, false, run.check !== undefined) ?? resumeWarning;
      settled = warning === undefined ? { outcome: "DONE" } : { outcome: "RESUME-UNCONFIRMED", reason: warning };
    } catch (error) {
      return await finishFailure(error);
    }
    const done = await settle(settled.outcome, settled.reason);
    if (settled.outcome === "DONE") await dropOlderSets(paths, digest, receipt, () => finish("DONE", undefined, true));
    return done;
  } finally { activeJournal?.stopHeartbeat(); }
}

async function startOrResumeCheck(run: Run, checked: Checked, bin: string, releaseDir: string, steps: Steps, replayingCheck: boolean): Promise<string | void> {
  const warning = replayingCheck ? run.installed?.warning ?? undefined : await steps.deploy(run, checked, bin, releaseDir);
  if (run.check?.kind === "startup") saveCheck(run, { kind: "review" });
  return warning;
}

function beginPreparation(run: Run, locked: boolean | undefined, replay: UpdateReplay | undefined, clock: Clock, journal?: UpdateJournalHandle): void {
  if (locked && run.go.mode === "run") run.recoverable = true;
  if (replay !== undefined) run.preparationReplay = { bootId: replay.facts.bootId };
  startUpdatePhase(run, clock, "preparation", RUN_DEADLINE_MS, journal);
  requireNoUnfinishedRestores(run.paths);
  if (run.left(RUN_DEADLINE_MS) <= 0) throw new Refused("No preparation time left");
}

async function reopenUpdate(paths: Paths, digest: string, replay: UpdateReplay, receipt: Record<string, unknown>,
  clock: Clock, heartbeatMs?: number): Promise<ClaimOutcome> {
  try {
    const started = Date.parse(replay.journal.startedAt);
    const go = parseGo(replay.bytes, started);
    if (go.mode !== "run" || replay.journal.id !== digest || replay.journal.run !== HOST_UPDATE_RUN ||
        !existsSync(join(paths.claims, digest)) || JSON.stringify(go) !== JSON.stringify(replay.facts.go)) throw new Refused("The claimed update cannot be verified");
    return { go, journal: await openUpdateJournal(paths, digest, started, go, receipt, clock, heartbeatMs, replay) };
  } catch (error) { return { error }; }
}

function readPreparationReplay(paths: Paths, digest: string, journal: RunJournal, facts: Record<string, unknown> | undefined, enabled: boolean): UpdateReplay | undefined {
  if (!enabled || journal.direction !== "forward" || facts?.digest !== digest || facts.phaseUsedMs === undefined) return undefined;
  const attempts = facts.preparationAttempts === undefined ? 0 : facts.preparationAttempts;
  if (typeof attempts !== "number" || !Number.isSafeInteger(attempts) || attempts < 0) throw new Refused("The preparation repeat count cannot be verified");
  if (attempts >= PREPARATION_REPLAY_LIMIT) throw new Refused("The preparation repeat limit was reached");
  return { journal, facts, bytes: readClaimedGo(paths, digest), attempts };
}

function readClaimedGo(paths: Paths, digest: string): Buffer {
  const retired = join(paths.root, `go-${digest}.json`);
  const saved = existsSync(retired) ? retired : paths.go;
  if (!existsSync(saved)) throw new Refused("The saved go file is missing");
  const bytes = readFileSync(saved);
  if (sha256(bytes) !== digest) throw new Refused("The saved go file belongs to another update");
  return bytes;
}

function readCheckProgress(value: unknown): CheckProgress | undefined {
  if (!isRecord(value)) return undefined;
  switch (value.kind) {
    case "startup": case "review": case "canary": case "herdr": return { kind: value.kind };
    case "dispatched": return typeof value.requestId === "string" && value.requestId !== "" &&
      (value.paneId === undefined || typeof value.paneId === "string" && value.paneId !== "")
      ? { kind: value.kind, requestId: value.requestId, ...(value.paneId === undefined ? {} : { paneId: value.paneId }) } : undefined;
    case "canary failed": return typeof value.reason === "string" && typeof value.external === "boolean"
      ? { kind: value.kind, reason: value.reason, external: value.external } : undefined;
    case "complete": return typeof value.warning === "string" || value.warning === null
      ? { kind: value.kind, warning: value.warning } : undefined;
    default: return undefined;
  }
}

function checkReplayCeiling(check: CheckProgress, review: boolean, herdrTrack: boolean): number {
  const reviewTime = review ? REVIEW_HISTORY_MS : 0;
  const herdrTime = herdrCheckLimit(herdrTrack);
  switch (check.kind) {
    case "startup": case "review": return reviewTime + CANARY_CEILING_MS + herdrTime;
    case "canary": return CANARY_CEILING_MS + herdrTime;
    case "herdr": return herdrTime;
    case "canary failed": return check.external ? herdrTime : 0;
    case "complete": return 0;
    case "dispatched": return Infinity;
  }
}

function readForwardReplay(paths: Paths, digest: string, journal: RunJournal, facts: Record<string, unknown>): UpdateReplay | undefined {
  const attempts = facts.forwardAttempts ?? 0, used = facts.phaseUsedMs;
  if (typeof attempts !== "number" || !Number.isSafeInteger(attempts) || attempts < 0 || attempts >= FORWARD_REPLAY_LIMIT ||
      !isRecord(used) || typeof used.forward !== "number" || !Number.isFinite(used.forward) || used.forward < 0 ||
      journal.direction !== "forward") return undefined;
  const state = (name: UpdateJournalStep) => journal.steps.find((entry) => entry.name === name)?.state;
  const checking = hasCheckProgress(facts, used.check, state);
  const check = checking ? readCheckProgress(facts.check) : undefined;
  if (checking && !checkReplayFits(facts, check, used.check)) return undefined;
  if (checking && state("canary") !== "waiting" && check?.kind === "review") return undefined;
  const installed = readInstalled(facts.installed);
  const switching = existsSync(switchIntentPath(paths, digest));
  const folder = join(paths.owned, `${digest}.stores`);
  if (existsSync(join(folder, RESTORE_PLAN_FILE)) || existsSync(join(folder, RESTORE_DONE_FILE))) return undefined;
  const step = interruptedForwardStep(state, switching, installed !== undefined, checking);
  if (step === undefined) return undefined;
  const ceiling = forwardReplayCeiling(step, existsSync(folder), savedHerdrTrack(facts.go));
  if (!checking && FORWARD_RUN_MS - used.forward < ceiling + FACTS_READ_MS) return undefined;
  const before = readHerdrBaseline(facts.herdrBefore);
  const keepRunning = list(facts.keepRunning, 32, "kept tasks", (name, at) => text(name, /^cairn\.[a-z0-9.-]+$/u, at));
  return { journal, facts, bytes: readClaimedGo(paths, digest), attempts, forward: { step, before, keepRunning,
    ...(installed === undefined ? {} : { installed }), ...(check === undefined ? {} : { check }) } };
}

function readInstalled(installed: unknown): ForwardReplay["installed"] {
  if (installed === undefined) return undefined;
  if (!isRecord(installed) || (installed.warning !== null && typeof installed.warning !== "string")) throw new Error("The saved installer result is unreadable");
  return { warning: installed.warning };
}

function interruptedForwardStep(state: (step: UpdateJournalStep) => unknown, switching: boolean, installed: boolean, checking: boolean): ForwardStep | undefined {
  if (installed) return !switching || state("install") === "waiting" ? undefined : checking ? "check" : "start-tasks";
  if (checking || state("start-tasks") !== "waiting") return undefined;
  if (switching) return "install";
  return state("stop-tasks") === "finished" || state("store-backup") === "begun" ? "store-backup" : "stop-tasks";
}

const savedHerdrTrack = (go: unknown): boolean => isRecord(go) && go.track === "herdr";
const hasCheckProgress = (facts: Record<string, unknown>, used: unknown, state: (step: UpdateJournalStep) => unknown): boolean =>
  facts.checkStartedAt !== undefined || facts.check !== undefined || used !== 0 || FORWARD_CHECK_STEPS.some((name) => state(name) !== "waiting");

function checkReplayFits(facts: Record<string, unknown>, check: CheckProgress | undefined, used: unknown): boolean {
  const herdrTrack = savedHerdrTrack(facts.go), limit = checkRunLimit(herdrTrack);
  return check !== undefined && typeof facts.checkStartedAt === "string" && Number.isFinite(Date.parse(facts.checkStartedAt)) &&
    typeof used === "number" && Number.isFinite(used) && used >= 0 && used < limit &&
    limit - used >= checkReplayCeiling(check, facts.reviewDataHost === true, herdrTrack);
}

const canReplayForward = (word: UpdateDecision | undefined, failure: unknown, continuation: unknown) =>
  word === undefined && failure === undefined && continuation !== undefined;

function tryForwardReplay(paths: Paths, digest: string, journal: RunJournal, facts: Record<string, unknown> | undefined, receipt: Record<string, unknown>, eligible: boolean): UpdateReplay | undefined {
  if (!eligible || facts === undefined) return undefined;
  try { return readForwardReplay(paths, digest, journal, facts); }
  catch (error) { receipt.forwardReplayProblem = message(error); return undefined; }
}

function forwardReplayCeiling(step: ForwardStep, published: boolean, agentGate: boolean): number {
  const agentRead = agentGate ? HERDR_LIST_MS : 0;
  switch (step) {
    case "stop-tasks": return HOST_STATE_MS + STOP_TASKS_MS * 2 + agentRead;
    case "store-backup": return (published ? STOP_TASKS_MS : HOST_STATE_MS + STOP_TASKS_MS * 2) + agentRead;
    case "install": return INSTALL_MS + RESIDUAL_CHECK_MS + HERDR_JOB_READ_MS * 2 + HERDR_LIST_MS * 2 + agentRead;
    case "start-tasks": return START_TASKS_MS;
    case "check": return 0;
  }
}

function readHerdrBaseline(value: unknown): HerdrSnapshot {
  if (!isRecord(value) || typeof value.pid !== "number" || typeof value.createdAt !== "string" || !Array.isArray(value.agents)) {
    throw new Error("The saved Herdr baseline is unverified");
  }
  return value as HerdrSnapshot;
}

async function resumeForward(run: Run, replay: UpdateReplay, clock: Clock, io: DeployIo, journal?: UpdateJournalHandle) {
  const { paths, digest, receipt } = run, { facts, forward } = replay;
  if (forward === undefined) throw new Error("The forward step is missing");
  run.recoverable = true;
  const checking = forward.step === "check";
  if (forward.check !== undefined) run.check = forward.check;
  startUpdatePhase(run, clock, checking ? "check" : "forward", checking ? checkRunLimit(run.go.track === "herdr") : FORWARD_RUN_MS, journal);
  const stopped = readJson(stoppedFile(paths, digest));
  if (stopped.digest !== digest || stopped.target !== run.go.target.sha || stopped.rollback !== run.go.rollback.sha ||
      typeof facts.managedHerdr !== "string" || typeof facts.herdrLauncher !== "string" || typeof facts.configPath !== "string" || typeof facts.reviewDataHost !== "boolean") {
    throw new Error("The saved forward inputs are unverified");
  }
  run.go = { ...run.go, expectedTasks: readExpectedTasks(["cairn.herdr", ...list(stopped.tasks, 32, "saved tasks", (name, at) => text(name, /^cairn\.[a-z0-9.-]+$/u, at))]) };
  run.keepRunning = forward.keepRunning;
  if (forward.installed === undefined) run.replayInstall = true;
  if (forward.installed !== undefined) {
    run.installed = forward.installed;
    if (isRecord(facts.herdrAfter)) receipt.herdrAfter = facts.herdrAfter;
    receipt.herdrResumeIssues = facts.installResumeIssues;
  }
  const hostStateFile = hostStateSnapshotFile(paths, digest);
  if (forward.installed === undefined && sha256(readFileSync(hostStateFile)) !== facts.hostStateHash) throw new Error("The original install snapshot is unverified");
  run.hostStateFile = hostStateFile;
  const checked: Checked = { configPath: facts.configPath, archiveBytes: Buffer.alloc(0), managedHerdr: facts.managedHerdr,
    ...await trackReads(run.go, facts.herdrLauncher, receipt, [], run.left, true, io),
    ...(checking ? { pauseForResume: io.pause } : {}),
    ...(facts.reviewDataHost === true ? { readReviewHistory: (bin, releaseDir, budget) => readInstalledReviewHistory(bin, releaseDir, paths.profile, budget(REVIEW_HISTORY_MS)) } : {}),
  };
  const releaseDir = join(releasePaths(io, paths).releases, `cairn-${run.go.target.sha}`);
  const bin = join(releaseDir, "packages", "cli", "dist", "bin.js");
  if (facts.releaseDir !== releaseDir || facts.bin !== bin || !existsSync(bin) ||
      readFileSync(join(releaseDir, "SOURCE_SHA.txt"), "utf8").trim() !== run.go.target.sha) throw new Error("The saved target release is unverified");
  const published = existsSync(join(paths.owned, `${digest}.stores`));
  const ceiling = forwardReplayCeiling(forward.step, published, trackPlan(run.go).agentGate);
  await verifyForwardReplay(run, facts, forward, checked.configPath, io, ceiling);
  if (checking || forward.step === "install" || forward.step === "start-tasks") {
    const { backup } = savedRestore(paths, digest, run.go.target.sha, facts, io);
    return { checked, bin, releaseDir, backup: { folder: backup } satisfies StoreBackup, before: forward.before };
  }
  if (!published) {
    if (forward.step === "stop-tasks") { run.step("stop-tasks"); await run.flushJournal?.(); }
    await stopTasks(updateTaskIo(run, io), tasksToStop(run.go, run.keepRunning), run.left(STOP_TASKS_MS));
  }
  const folder = await finishStoreSave(run, checked, bin, releaseDir, io);
  return { checked, bin, releaseDir, backup: { folder } satisfies StoreBackup, before: forward.before };
}

async function verifyForwardReplay(run: Run, facts: Record<string, unknown>, forward: ForwardReplay, configPath: string, io: DeployIo, ceiling: number): Promise<void> {
  const { paths, left } = run, check = forward.check;
  const bootBudget = check === undefined ? Math.min(FACTS_READ_MS, left(FORWARD_RUN_MS) - ceiling) : left(FACTS_READ_MS);
  if (bootBudget <= 0 || (check === undefined && bootBudget < FACTS_READ_MS)) throw new Error("The interrupted step has too little time left");
  const boot = await readRecoveryFacts(paths, io, bootBudget);
  if (readBootIdentity(boot.bootIdentity) === undefined || boot.bootIdentity !== facts.bootId) throw new Error("The saved update was prepared in another or unverified Windows boot");
  if (check === undefined) {
    if (left(ceiling) < ceiling) throw new Error("The interrupted step has too little time left");
    return;
  }
  await requireHeldTarget(run.go, configPath, boot.tasks, io, left);
  if (left(CHECK_RUN_MS) <= 0 || left(CHECK_RUN_MS) < checkReplayCeiling(check, facts.reviewDataHost === true, run.go.track === "herdr")) throw new Error("The interrupted check has too little time left");
  run.receipt.servedAt = facts.checkStartedAt;
}

function sweepInterruptedRehearsal(paths: Paths, receipt: Record<string, unknown>): void {
  try { sweepRehearsals(paths); } catch (error) { receipt.rehearsalCleanupProblem = message(error); }
}

function preparationRefusal(paths: Paths, receipt: Record<string, unknown>, failure?: { cause: unknown }) {
  sweepInterruptedRehearsal(paths, receipt);
  return { outcome: "REFUSED" as const, reason: ["The update broke off before it stopped Cairn", ...(failure === undefined ? [] : [message(failure.cause)])].join(": ") };
}

function sweepInterruptedUnpacks(releases: string | undefined, digest: string): void {
  if (releases === undefined || !existsSync(releases)) return;
  for (const entry of readdirSync(releases, { withFileTypes: true })) {
    if (!entry.isDirectory() || !(entry.name === `.u-${digest.slice(0, 12)}` || /^\.u-[a-zA-Z0-9]{6}$/u.test(entry.name))) continue;
    const problem = removeUnpacked(join(releases, entry.name));
    if (problem !== undefined) throw new Refused(problem);
  }
}

function recoverPreparation(paths: Paths, digest: string, journal: RunJournal, facts: Record<string, unknown> | undefined,
  receipt: Record<string, unknown>, options: { enabled: boolean; held: boolean; releases: string | undefined; native: boolean; failure: { cause: unknown } | undefined }) {
  try {
    if (!options.held && facts?.phaseUsedMs !== undefined) {
      const releases = options.releases ?? (options.native ? releasesFolder(process.env.LOCALAPPDATA) : undefined);
      sweepInterruptedUnpacks(releases, digest);
    }
    const replay = readPreparationReplay(paths, digest, journal, facts, options.enabled && !options.held);
    if (replay !== undefined) { sweepRehearsals(paths); return replay; }
  } catch (error) { return preparationRefusal(paths, receipt, { cause: error }); }
  return preparationRefusal(paths, receipt, options.failure);
}

const manualRecoveryPath = (paths: Pick<Paths, "owned">, digest: string): string => join(runDir(paths, digest), "manual-recovery");
const manualRecoveryCommand = (paths: Paths, digest: string, held: boolean, stayed = false) => `& "${process.execPath}" "${paths.runner}" ${held ? `close-journal ${digest} ${stayed ? "stayed" : "went-back"}` : `end ${digest}`}`;
const activationReason = <Reason extends string | undefined>(reason: Reason, receipt: Record<string, unknown>) => typeof receipt.notifyActivationWarning === "string" ? [reason, receipt.notifyActivationWarning].filter(Boolean).join(" ") : reason;
const switchIntentPath = (paths: Paths, digest: string): string => join(runDir(paths, digest), "switch-intent.json");
const rollbackClockPath = (paths: Paths, digest: string): string => join(runDir(paths, digest), "rollback-time.json");
const pendingRestore = (paths: Paths): string | undefined =>
  unfinishedRestores(paths).find((digest) => !existsSync(manualRecoveryPath(paths, digest))
    && !existsSync(switchIntentPath(paths, digest)) && !existsSync(rollbackClockPath(paths, digest)));

const childRecordPath = (paths: Paths, digest: string): string => join(runDir(paths, digest), "child.json");
const loadJob = String.raw`Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:CAIRN_DEPLOY_JOB_TYPE)))
function Active {
  try { [CairnRunJob]::Count($env:CAIRN_DEPLOY_JOB) }
  catch { if($_.Exception.GetBaseException().GetType().Name -ne 'MissingJob'){ throw }; 0 }
}`;
const jobType = Buffer.from(RUN_JOB_TYPE).toString("base64");
const childJobEnv = (name: string) => ({ CAIRN_DEPLOY_JOB: name, CAIRN_DEPLOY_JOB_TYPE: jobType });
const childArgument = (argument: string): string => '"' + argument.replace(/(\\*)"/gu, '$1$1\\"').replace(/\\+$/u, "$&$&") + '"';
const jobRead = String.raw`${loadJob}
[pscustomobject]@{active=(Active)} | ConvertTo-Json -Compress`;
const jobKill = String.raw`${loadJob}
if((Active) -gt 0){ [CairnRunJob]::TerminateUntilEmpty($env:CAIRN_DEPLOY_JOB,1,100) }
[pscustomobject]@{active=(Active)} | ConvertTo-Json -Compress`;

async function waitForUpdateChild(paths: Paths, digest: string, io: DeployIo, until = Infinity): Promise<boolean> {
  const record = childRecordPath(paths, digest);
  if (!existsSync(record)) return false;
  const firstRead: { firstReadFailed?: string } = {};
  try {
    const { name, deadline } = readJson(record);
    if (typeof name !== "string" || !/^Global\\cairn-update-[a-f0-9]{32}$/u.test(name) || typeof deadline !== "number" || !Number.isFinite(deadline)) {
      throw new Error("The update's child record is damaged");
    }
    return await readTwice(firstRead, async () => {
      const reading = await io.powershell(io.now() >= deadline ? jobKill : jobRead, childJobEnv(name), timeBefore(io, until, RESIDUAL_CHECK_MS));
      if (!Number.isSafeInteger(reading.active) || Number(reading.active) < 0) throw new Error("The update child count is unverified");
      return reading.active !== 0;
    });
  } catch (error) {
    throw new UpdateChildBusy(`The update child could not be checked: ${firstRead.firstReadFailed === undefined ? "" : `${firstRead.firstReadFailed}; `}${message(error)}`, { cause: error });
  }
}

async function requireRestartChildGone(paths: Paths, digest: string, io: DeployIo, error: unknown): Promise<void> {
  if (await waitForUpdateChild(paths, digest, io)) throw new UpdateChildBusy("The old task restart is still running", { cause: error });
  if (error instanceof UpdateChildBusy) throw error;
}

async function restartFailure({ paths, digest }: WayBack, io: DeployIo, error: unknown): Promise<string> {
  if (digest !== undefined) await requireRestartChildGone(paths, digest, io, error);
  return message(error);
}

function timeBefore(io: Pick<DeployIo, "now">, deadline: number, ceiling = Infinity): number {
  const time = Math.min(deadline - io.now(), ceiling);
  if (time <= 0) throw new Error("The update child deadline expired");
  return time;
}

function savedChildFailure(paths: Paths, digest: string): { cause: Error } | undefined {
  let child: Record<string, unknown> | undefined;
  try { child = readOptionalJson(childRecordPath(paths, digest)); }
  catch (error) { throw new UpdateChildBusy("The update child record is unreadable", { cause: error }); }
  if (child?.failure === true) return { cause: new Error(child.timedOut === true ? "The update child timed out" : `The update child exited ${String(child.code)}`) };
  return undefined;
}

export async function runUpdateChild(run: Pick<Run, "paths" | "digest">, io: DeployIo, file: string, args: string[], timeout: number, options: ChildOptions, deadline = io.now() + timeout): Promise<ChildResult> {
  if (await waitForUpdateChild(run.paths, run.digest, io, deadline)) throw new UpdateChildBusy("An update child is still running");
  const name = `Global\\cairn-update-${randomBytes(16).toString("hex")}`;
  const env = childJobEnv(name);
  const record = childRecordPath(run.paths, run.digest);
  let timedOut = false;
  timeBefore(io, deadline);
  replaceFile(record, JSON.stringify({ name, deadline }));
  const created = await io.powershell(String.raw`${loadJob}
[pscustomobject]@{handle=[CairnRunJob]::Create($env:CAIRN_DEPLOY_JOB,[int]$env:CAIRN_DEPLOY_OWNER)} | ConvertTo-Json -Compress`,
  { ...env, CAIRN_DEPLOY_OWNER: String(process.pid) }, timeBefore(io, deadline, RESIDUAL_CHECK_MS));
  if (typeof created.handle !== "number" || created.handle <= 0) throw new Error("The child job was not created");
  const launch = String.raw`$ErrorActionPreference='Stop'
${loadJob}
[CairnRunJob]::Join($env:CAIRN_DEPLOY_JOB)
$start=[Diagnostics.ProcessStartInfo]::new($env:CAIRN_DEPLOY_FILE,$env:CAIRN_DEPLOY_ARGV)
$start.UseShellExecute=$false
$start.CreateNoWindow=$true
$start.RedirectStandardOutput=$true
$start.RedirectStandardError=$true
$process=[Diagnostics.Process]::Start($start)
if($null -eq $process){ throw 'The update child did not start.' }
$outStream=[Console]::OpenStandardOutput()
$errStream=[Console]::OpenStandardError()
$stdout=$process.StandardOutput.BaseStream.CopyToAsync($outStream)
$stderr=$process.StandardError.BaseStream.CopyToAsync($errStream)
$body=[Text.Encoding]::UTF8.GetBytes((@{pid=$process.Id;startedAt=$process.StartTime.ToUniversalTime().ToString('o')} | ConvertTo-Json -Compress))
$identity=[IO.File]::Open($env:CAIRN_DEPLOY_CHILD,'CreateNew','Write','None')
try { $identity.Write($body,0,$body.Length); $identity.Flush($true) } finally { $identity.Dispose() }
$process.WaitForExit()
[void]$stdout.GetAwaiter().GetResult()
[void]$stderr.GetAwaiter().GetResult()
$outStream.Flush()
$errStream.Flush()
exit $process.ExitCode`;
  const saveResult = (result: ChildResult) => {
    const { code, timedOut } = result;
    const failure = timedOut || (code !== 0 && code !== options.acceptedExit);
    try { options.onUpdateResult?.(result); }
    finally { replaceFile(record, JSON.stringify({ name, deadline, failure, code, timedOut })); }
  };
  const result = await (io.launchUpdateChild ?? launchPowerShell)(launch, {
    ...options.env, ...env, CAIRN_DEPLOY_FILE: file, CAIRN_DEPLOY_ARGV: args.map(childArgument).join(" "),
    CAIRN_DEPLOY_CHILD: join(runDir(run.paths, run.digest), `${name.slice(name.lastIndexOf("\\") + 1)}.process.json`),
  }, timeBefore(io, deadline), { ...options, onTimeout: async () => {
    timedOut = true;
    saveResult({ code: null, timedOut: true, stdout: "" });
    const killed = await io.powershell(jobKill, env, RESIDUAL_CHECK_MS);
    if (killed.active !== 0) throw new Error("The update child job did not empty");
  } }).then((result) => { saveResult(result); return result; }, async (error: unknown) => {
    if (timedOut !== true) saveResult({ code: null, timedOut: false, stdout: "" });
    await requireRestartChildGone(run.paths, run.digest, io, error);
    throw error;
  });
  if (await waitForUpdateChild(run.paths, run.digest, io)) throw new UpdateChildBusy("The update child tree is still running");
  return result;
}

function updateTaskIo(run: Pick<Run, "paths" | "digest" | "recoverable">, io: DeployIo): DeployIo {
  if (!run.recoverable || (io !== WINDOWS_IO && io.launchUpdateChild === undefined)) return io;
  return { ...io, powershell: async (script, env, timeout) => {
    if (script !== TASKS_STOP_SCRIPT && script !== START_TASKS_SCRIPT) return io.powershell(script, env, timeout);
    const encoded = Buffer.from(`$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'\n${script}`, "utf16le").toString("base64");
    return powershellAnswer(await runUpdateChild(run, io, POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], timeout, { env: { ...process.env, ...env } }));
  } };
}

export async function updateRollback(run: Run, checked: Checked, bin: string, releaseDir: string, backup: string, restore = rollBack): Promise<void> {
  const { paths, digest } = run;
  decideUpdate(paths, digest, { word: "go back", reason: typeof run.receipt.reason === "string" ? run.receipt.reason : "The update failed" });
  if (existsSync(join(backup, RESTORE_DONE_FILE))) {
    const started = performance.now();
    await restore({ ...run, left: (ceiling) => Math.min(ceiling, STOP_TASKS_MS + START_TASKS_MS + ROLLBACK_HERDR_MS - (performance.now() - started)) }, checked, bin, releaseDir, backup);
    return;
  }
  const clockFile = rollbackClockPath(paths, digest);
  const prior = existsSync(clockFile) ? readJson(clockFile) : { attempts: 0, used: 0 };
  let { attempts, used } = prior as { attempts: number; used: number };
  if (!Number.isSafeInteger(attempts) || attempts < 0 || !Number.isFinite(used) || used < 0) throw new RollbackUnsafe("The rollback clock is damaged");
  let failure: unknown = new Error("The rollback ran out of time");
  while (attempts < 2 && used < ROLLBACK_RUN_MS) {
    attempts += 1;
    const started = performance.now();
    const elapsed = () => used + performance.now() - started;
    let paused = false;
    const checkpoint = () => replaceFile(clockFile, JSON.stringify({ attempts: paused ? attempts - 1 : attempts, used: paused ? used : elapsed() }));
    checkpoint();
    const saveProgress = () => {
      try { checkpoint(); } catch (error) { run.receipt.rollbackClockError = message(error); }
    };
    const heartbeat = setInterval(saveProgress, JOURNAL_HEARTBEAT_MS);
    heartbeat.unref();
    try {
      await restore({ ...run, left: (ceiling) => Math.min(ceiling, ROLLBACK_RUN_MS - elapsed()) }, checked, bin, releaseDir, backup);
      return;
    } catch (error) {
      paused = error instanceof RestoreAdmissionRefused;
      if (paused || error instanceof RollbackUnsafe || error instanceof UpdateChildBusy || error instanceof RestoredHerdrFailure) throw error;
      failure = error;
      run.receipt.rollbackRetry = message(error);
    } finally {
      clearInterval(heartbeat);
      saveProgress();
      used = elapsed();
    }
  }
  throw failure;
}

const recoveryTaskScript = String.raw`
$task=Get-ScheduledTask -TaskPath '\' | Where-Object TaskName -EQ $env:CAIRN_RECOVERY_TASK
if(-not $task){
  if($env:CAIRN_RECOVERY_ENABLE -eq '1'){ throw 'The minute recovery task is missing.' }
  '{"enabled":false}'; return
}
if($env:CAIRN_RECOVERY_ENABLE -eq '1' -and -not $task.Settings.Enabled){ $task | Enable-ScheduledTask | Out-Null }
if($env:CAIRN_RECOVERY_ENABLE -eq '0' -and $task.Settings.Enabled){ $task | Disable-ScheduledTask | Out-Null }
[pscustomobject]@{enabled=[bool](Get-ScheduledTask -TaskPath '\' -TaskName $env:CAIRN_RECOVERY_TASK).Settings.Enabled} | ConvertTo-Json -Compress`;
async function setRecoveryTask(enabled: boolean, io: DeployIo): Promise<void> {
  const reading = await io.powershell(recoveryTaskScript, { CAIRN_RECOVERY_TASK: RESUME_TASK_NAME, CAIRN_RECOVERY_ENABLE: enabled ? "1" : "0" }, FACTS_READ_MS);
  if (reading.enabled !== enabled) throw new Error("Could not verify the minute task state");
}

async function interruptedDigests(paths: Paths): Promise<string[]> {
  const folder = join(paths.owned, RUNS_DIR);
  const open: string[] = [];
  for (const digest of existsSync(folder) ? readdirSync(folder).filter((name) => DIGEST.test(name)) : []) {
    const reading = await readRunJournal(runJournalPath(paths, digest));
    if (reading.kind === "unreadable" || reading.kind === "run" && (reading.run.end === null || !existsSync(manualRecoveryPath(paths, digest)) &&
        existsSync(runResultPath(paths, digest)) && statSync(join(paths.receipts.run, `${digest}.json`), { throwIfNoEntry: false })?.isFile() !== true)) open.push(digest);
  }
  return open;
}

async function interruptedDigest(paths: Paths): Promise<string | undefined> {
  const open = await interruptedDigests(paths);
  if (open.length > 1) throw new Error("More than one update has an unfinished journal");
  return open[0];
}

function savedRestore(paths: Paths, digest: string, target: string, facts: Record<string, unknown>, io: Pick<DeployIo, "releasePaths">): { bin: string; releaseDir: string; backup: string } {
  const backup = join(paths.owned, `${digest}.stores`);
  const releaseDir = join(releasePaths(io, paths).releases, `cairn-${target}`);
  const bin = join(releaseDir, "packages", "cli", "dist", "bin.js");
  if (facts.backupFolder !== backup || facts.releaseDir !== releaseDir || facts.bin !== bin || !existsSync(bin) ||
      readFileSync(join(releaseDir, "SOURCE_SHA.txt"), "utf8").trim() !== target || !existsSync(join(backup, "set.json"))) {
    throw new Error(`${backup}: the saved set or its own release cannot be verified`);
  }
  return { bin, releaseDir, backup };
}

async function interruptedRestoreInputs(paths: Paths, digest: string, go: Go, facts: Record<string, unknown>, io: DeployIo) {
  const { bin, releaseDir, backup } = savedRestore(paths, digest, go.target.sha, facts, { releasePaths: io.releasePaths });
  const plan = join(backup, RESTORE_PLAN_FILE);
  if (existsSync(plan)) {
    const current = await readTwice({}, () => io.powershell(RESUME_FACTS_SCRIPT, { CAIRN_RUNNER_TASK: TASK_NAME }, FACTS_READ_MS));
    const byHand = repairedByHand(plan, releasePaths(io, paths).recordPath, current.tasks as Record<string, string>, go.expectedTasks);
    if (byHand !== undefined) throw new RollbackUnsafe(byHand);
  }
  return { bin, releaseDir, backup };
}

function interruptedResult(word: UpdateDecision | undefined, saved: Record<string, unknown> | undefined): {
  outcome: ReceiptOutcome; reason: string; receipt: Record<string, unknown> | undefined;
} {
  if (saved !== undefined && typeof saved.outcome === "string" && Object.hasOwn(EXIT_CODES, saved.outcome)) {
    return { outcome: saved.outcome as ReceiptOutcome, reason: typeof saved.reason === "string" ? saved.reason : "The update ended", receipt: saved };
  }
  if (word?.word === "open") return { outcome: word.outcome, reason: word.reason ?? "The update passed its checks", receipt: word.receipt };
  throw new Error("The ended update has no readable result");
}

function readRecoveryGo(facts: Record<string, unknown> | undefined, digest: string, startedAt: string): Go | undefined {
  return facts?.digest === digest ? parseGo(Buffer.from(JSON.stringify(facts.go)), Date.parse(startedAt)) : undefined;
}

function recordRecoveryFailure(paths: Paths, digest: string, failure?: { cause: unknown }): UpdateDecision | undefined {
  const switched = existsSync(switchIntentPath(paths, digest));
  if (failure === undefined || (!switched && !existsSync(stoppedFile(paths, digest)))) return undefined;
  return recordUpdateFailure(paths, digest, failure.cause, !switched);
}

async function resolvePendingFailure(run: Run, facts: Record<string, unknown>, pending: PendingFailure, io: DeployIo): Promise<UpdateDecision> {
  const { go, paths, digest, receipt } = run;
  if (pending.failure === "external outage") {
    try {
      const { bin, releaseDir } = savedRestore(paths, digest, go.target.sha, facts, io);
      const warning = await verifyPendingOutage(run, facts, bin, releaseDir, io);
      return { word: "open", outcome: "EXTERNAL-OUTAGE", reason: [pending.reason, warning].filter(Boolean).join("; ") };
    } catch (error) { receipt.outageCheckProblem = message(error); }
  } else if ((go.track === "cairn" || pending.bothTracks) && typeof facts.configPath === "string") {
    const after = await hostFingerprintReader(run, facts.configPath, io)();
    receipt.hostAfterRefusal = after;
    if (refusalFingerprintProblem(facts.hostBeforeInstall, after) === undefined) return { word: "go back", reason: pending.reason, restartOld: true };
  }
  return { word: "go back", reason: pending.reason };
}

async function verifyPendingOutage(run: Run, facts: Record<string, unknown>, bin: string, releaseDir: string, io: DeployIo): Promise<string> {
  const { go, receipt, left, paths } = run;
  if (typeof facts.herdrLauncher !== "string" || typeof facts.configPath !== "string") throw new Error("The saved check inputs are unreadable");
  const boot = await readRecoveryFacts(paths, io, FACTS_READ_MS);
  if (readBootIdentity(boot.bootIdentity) === undefined || boot.bootIdentity !== facts.bootId) throw new Error("The saved check is from another or unverified boot");
  await requireHeldTarget({ ...go, expectedTasks: readExpectedTasks(facts.tasks ?? go.expectedTasks) }, facts.configPath, boot.tasks, io, left);
  const checked: Checked = { configPath: facts.configPath, managedHerdr: String(facts.managedHerdr), archiveBytes: Buffer.alloc(0), pauseForResume: io.pause,
    ...await trackReads(go, facts.herdrLauncher, receipt, [], left, true, io) };
  if (isRecord(facts.herdrAfter)) receipt.herdrAfter = facts.herdrAfter;
  const read = checked.readHerdr;
  const warning = await checkUpdatedHost(run, checked, bin, releaseDir, WINDOWS_STEPS, readHerdrBaseline(facts.herdrBefore),
    read === undefined ? undefined : () => read(left), true, true);
  return [warning, isRecord(facts.installed) ? facts.installed.warning : undefined].filter(Boolean).join("; ");
}

async function requireHeldTarget(go: Go, configPath: string, tasks: unknown, io: DeployIo, left: Run["left"]): Promise<void> {
  const budget = left(LOOPBACK_READ_MS);
  if (budget <= 0) throw new Error("The interrupted check has too little time left");
  const served = await io.loopbackRead(configPath, budget);
  if (served.served !== go.target.sha || served.health !== "ok" || served.held !== true ||
      !matchesAccessVerification(go.accessVerification, served.accessVerification)) throw new Error("The held target is unverified");
  const expected = go.expectedTasks.filter((name) => name !== NOTIFY_TASK);
  if (!isRecord(tasks) || expected.some((name) => tasks[name] !== "Running") ||
      !STOPPED.wayBack.includes(String(Object.hasOwn(tasks, NOTIFY_TASK) ? tasks[NOTIFY_TASK] : "Gone"))) throw new Error("The held target tasks are unverified");
}

type InterruptedCanary =
  | { kind: "pane"; requestId: string; paneId: string; ownership: "not verified" }
  | { kind: "unidentified"; requestId: string; reason: "The canary pane could not be identified" }
  | { kind: "listing failed"; requestId: string; reason: string };

async function interruptedCanary(go: Go, launcher: unknown, check: Extract<CheckProgress, { kind: "dispatched" }>, io: DeployIo): Promise<InterruptedCanary> {
  const { requestId } = check;
  const pane = (paneId: string): InterruptedCanary => ({ kind: "pane", requestId, paneId, ownership: "not verified" });
  if (check.paneId !== undefined) return pane(check.paneId);
  const left = (ceiling: number) => Math.min(CANARY_HERDR_READ_MS, ceiling);
  const reads = typeof launcher === "string" ? await trackReads(go, launcher, {}, [], left, true, io) : undefined;
  const after = await readSnapshot(reads?.readHerdr, left, true);
  if ("error" in after) return { kind: "listing failed", requestId, reason: after.error };
  if (after.panes === undefined) return { kind: "listing failed", requestId, reason: "Herdr pane list is unavailable" };
  const candidate = after.agents.find((agent) => agent.name === CANARY_NAME && after.panes?.some((entry) => entry.pane === agent.pane));
  return candidate === undefined ? { kind: "unidentified", requestId, reason: "The canary pane could not be identified" } : pane(candidate.pane);
}

export async function recoverUpdate(paths: Paths, digest: string, io: DeployIo = WINDOWS_IO, failure?: { cause: unknown },
  continueReplay?: (replay: UpdateReplay) => Promise<number>): Promise<number> {
  if (failure?.cause instanceof UpdateChildBusy) return deferUpdateChild(failure.cause);
  const file = join(paths.receipts.run, `${digest}.json`), fileIo = { releasePaths: io.releasePaths };
  const prior = statSync(file, { throwIfNoEntry: false })?.isFile() ? readJson(file) : undefined;
  const held = isHeldRun(paths, digest, fileIo);
  if (held && prior?.outcome === "ROLLBACK-UNSAFE") return 0;
  let word = readDecision(paths, digest) ?? recordRecoveryFailure(paths, digest, failure);
  const reading = await readRunJournal(runJournalPath(paths, digest));
  const journal = reading.kind === "run" ? reading.run : undefined;
  const receipt: Record<string, unknown> = { digest, startedAt: journal?.startedAt, mode: "run",
    ...(failure === undefined ? {} : { interruptedBy: message(failure.cause) }) };
  mkdirSync(paths.receipts.run, { recursive: true });
  let resumed: Awaited<ReturnType<typeof openResumeJournal>>;
  const writer = receiptWriter(paths, digest, "run", receipt, undefined, fileIo);
  const step = (name: string) => { writer.step(name); resumed?.step(name); };
  const resultPath = runResultPath(paths, digest);
  const finish = async (outcome: ReceiptOutcome, reason: string) => {
    await resumed?.stop();
    requireOutcomeDecision(paths, digest, outcome, reason, receipt, held);
    if (opensHost(outcome)) await activateAfterOpen(paths, digest, io, receipt, word?.word === "open");
    dropPendingSaves(paths, "run", outcome, receipt);
    if (opensHost(outcome)) recordRunnerSwitch(paths, digest, releaseDirFromFacts(paths, digest), receipt);
    try { replaceFile(runResultPath(paths, digest), JSON.stringify({ ...receipt, outcome, reason })); } catch (error) {
      if (outcome !== "ROLLBACK-UNSAFE") throw error;
      receipt.resultWriteProblem = message(error);
    }
    if (!held || outcome !== "ROLLBACK-UNSAFE") {
      await closeRunJournalUnlocked(paths, digest, OUTCOME_JOURNAL_ENDS[outcome], activationReason(reason, receipt), { replaceEnded: true, receipt }, fileIo);
      retireGoFile(paths, digest);
    }
    return writer.finish(outcome, reason, true);
  };
  const saved = prior?.outcome === "ROLLBACK-UNSAFE" ? prior : readOptionalJson(resultPath), earlierOutcome = settledReceiptOutcome(paths, digest);
  if (saved !== undefined || word?.word === "open" || earlierOutcome !== undefined || journal?.end != null) {
    const settled = interruptedResult(word, saved ?? (earlierOutcome === undefined ? undefined : prior));
    Object.assign(receipt, settled.receipt);
    return finish(settled.outcome, settled.reason);
  }
  if (journal === undefined) throw new Error("The update journal cannot be verified");
  const recover = async (): Promise<{ outcome: ReceiptOutcome; reason: string } | UpdateReplay | undefined> => {
    const facts = readOptionalJson(runFactsPath(paths, digest));
    const check = readCheckProgress(facts?.check);
    const failedChild = word === undefined && failure === undefined && check?.kind !== "canary failed" ? savedChildFailure(paths, digest) : undefined;
    word ??= recordRecoveryFailure(paths, digest, failedChild);
    const go = readRecoveryGo(facts, digest, journal.startedAt);
    if (go) Object.assign(receipt, { track: go.track, target: go.target, rollback: { sha: go.rollback.sha, stage: go.rollback.stage } });
    const stopped = journalHasStopped(journal, paths, digest);
    const intent = switchIntentPath(paths, digest);
    const switched = existsSync(intent) || journal.steps.some((entry) => entry.name === "install" && entry.state !== "waiting");
    const validIntent = existsSync(intent) && readJson(intent).digest === digest;
    const childAlive = await waitForUpdateChild(paths, digest, io);
    const action = interruptedUpdateAction({ ended: false, word: word?.word, childAlive, usable: validIntent, switched, stopped, restartOld: word?.word === "go back" && word.restartOld === true });
    if (action === "wait") return undefined;
    if (action === "fail") throw new Error("The update journal or switch intent cannot be verified");
    if (action === "refuse") return recoverPreparation(paths, digest, journal, facts, receipt, {
      enabled: continueReplay !== undefined && failedChild === undefined, held, failure: failure ?? failedChild,
      releases: fileIo.releasePaths?.releases, native: io === WINDOWS_IO,
    });
    if (validIntent && go !== undefined && check?.kind === "dispatched") {
      word ??= recordRecoveryFailure(paths, digest, { cause: new Error("The update broke off after canary dispatch") });
      receipt.interruptedCanary = await interruptedCanary(go, facts?.herdrLauncher, check, io);
    }
    const forwardEligible = canReplayForward(word, failure ?? failedChild, continueReplay);
    const replay = tryForwardReplay(paths, digest, journal, facts, receipt, forwardEligible && Boolean(go));
    return replay ?? recoverStopped(go, facts, action);
  };
  const recoverStopped = async (go: Go | undefined, facts: Record<string, unknown> | undefined, action: ReturnType<typeof interruptedUpdateAction>): Promise<{ outcome: ReceiptOutcome; reason: string }> => {
    sweepInterruptedRehearsal(paths, receipt);
    const configPath = win32.join(paths.profile, ".config", "cairn", "config.json");
    const stopList = readJson(stoppedFile(paths, digest));
    if (stopList.digest !== digest || typeof stopList.rollback !== "string" || !SHA.test(stopList.rollback)) throw new Error("The saved stop list cannot be verified");
    const tasks = readExpectedTasks(["cairn.herdr", ...list(stopList.tasks, 32, "saved tasks", (name, at) => text(name, /^cairn\.[a-z0-9.-]+$/u, at))]);
    const releasesMatch = go !== undefined && facts !== undefined && go.rollback.sha === stopList.rollback && go.target.sha === stopList.target;
    if (word?.word === "pending failure") {
      if (!releasesMatch) throw new Error("The update releases do not match the stop list");
      word = await resolvePendingFailure({ go, paths, digest, receipt, step, left: (ceiling) => ceiling }, facts, word, io);
      decideUpdate(paths, digest, word);
      if (word.word === "open") return interruptedResult(word, undefined);
    }
    if (action === "start-old" || (word?.word === "go back" && word.restartOld)) {
      decideUpdate(paths, digest, { word: "go back", reason: "The interrupted update must restart the old version", restartOld: true });
      step("restart-tasks");
      const started = await startAndCheck(updateTaskIo({ paths, digest, recoverable: true }, io), { expectedTasks: tasks, accessVerification: go ? go.accessVerification : undefined }, { configPath }, tasks.filter((name) => name !== "cairn.herdr"), stopList.rollback, START_TASKS_MS, true)
        .catch(async (error: unknown) => { await requireRestartChildGone(paths, digest, io, error); throw error; });
      Object.assign(receipt, started);
      if (started.problem !== undefined) throw new Error(started.problem);
      return { outcome: "REFUSED", reason: word?.reason ?? "The interrupted update restarted the old version" };
    }
    if (!releasesMatch) throw new Error("The update releases do not match the stop list");
    const phase = programRunProgress(journal).step?.replaceAll("-", " ") ?? "installation";
    const reason = word?.reason ?? (failure === undefined ? `the update broke off during ${phase}` : message(failure.cause));
    decideUpdate(paths, digest, { word: "go back", reason });
    const { bin, releaseDir, backup } = await interruptedRestoreInputs(paths, digest, Object.assign(go, { expectedTasks: tasks }), facts, io);
    receipt.reason = reason;
    if (isRecord(facts.herdrAfter)) receipt.herdrAfter = facts.herdrAfter;
    resumed = await openResumeJournal(paths, digest, receipt);
    const run: Run = { go, paths, digest, receipt, recoverable: true, step, left: () => 0, rollbackRecovery: { bootId: facts.bootId } };
    const checked: Checked = { configPath, archiveBytes: Buffer.alloc(0), managedHerdr: String(facts.managedHerdr), readAgents: () => Promise.resolve([]),
      ...(go.track === "herdr" && typeof facts.herdrLauncher === "string" ? await trackReads(go, facts.herdrLauncher, receipt, [], run.left, true, io) : {}) };
    await updateRollback(run, checked, bin, releaseDir, backup, (run, checked, bin, releaseDir, backup) => rollBack(run, checked, bin, releaseDir, backup, io));
    return { outcome: "ROLLED-BACK", reason: `Went back: ${reason}` };
  };
  let result: Awaited<ReturnType<typeof recover>>;
  try { result = await recover(); }
  catch (error) {
    if (error instanceof RestoreAdmissionRefused) {
      await resumed?.stop();
      writer.step("rollback-waiting", { reason: message(error) });
      return 1;
    }
    if (error instanceof UpdateChildBusy) {
      await resumed?.stop();
      return deferUpdateChild(error);
    }
    receipt.recoveryError = message(error);
    receipt.manualRecovery = manualRecoveryCommand(paths, digest, held);
    result = recordRollbackFailure(receipt, error, held);
  }
  if (result === undefined) return 0;
  if ("outcome" in result) return finish(result.outcome, result.reason);
  return continueReplay!(result);
}

/** Handles the sign-in task, a published go file, or a minute recovery wake. */
export async function scheduledUpdate(paths: Paths, wake: boolean, io: DeployIo = WINDOWS_IO, steps: Steps = WINDOWS_STEPS): Promise<number> {
  let handoff: string | undefined;
  const code = await withRunLock(paths, async () => {
    const active = await interruptedDigest(paths);
    let replayToRun: UpdateReplay | undefined;
    let code = 0;
    if (active !== undefined) {
      code = await recoverUpdate(paths, active, io, undefined, async (replay) => {
        const path = preparationWakePath(paths, active);
        if (wake && writeOnce(path, String(io.now() + RECOVERY_INTERVAL_MS))) { handoff = active; return 0; }
        if (existsSync(path)) {
          const deadline = Number(readFileSync(path, "utf8"));
          if (!Number.isFinite(deadline) || io.now() >= deadline) {
            return recoverUpdate(paths, active, io, { cause: new Error("The runner did not pick up preparation") });
          }
        }
        if (!wake) replayToRun = replay;
        return 0;
      });
      if (replayToRun === undefined && await interruptedDigest(paths) !== undefined) return code;
    }
    if (replayToRun === undefined && (wake || !existsSync(paths.go) || active !== undefined && settledReceiptOutcome(paths, active) === undefined)) {
      const pending = pendingRestore(paths);
      if (pending !== undefined && (!wake || restoreWasWaiting(paths, pending))) {
        code = await resumeRestore(paths, io, { locked: true });
      }
      const plan = switchWakePlan(paths, code === HOST_STATE_RESTORE_WAIT_EXIT_CODE || (pending !== undefined && restoreWasWaiting(paths, pending)));
      await setRecoveryTask(plan.enable, io);
      handoff ??= plan.handoff;
      return code === HOST_STATE_RESTORE_WAIT_EXIT_CODE ? 1 : code;
    }
    code = await runGo(paths, steps, io, { locked: true, io, replay: replayToRun });
    if (await interruptedDigest(paths) === undefined) {
      const pending = pendingRestore(paths);
      if (pending === undefined || !restoreWasWaiting(paths, pending)) {
        const plan = switchWakePlan(paths, false);
        await setRecoveryTask(plan.enable, io);
        handoff ??= plan.handoff;
      }
    }
    return code;
  }, true) ?? 0;
  if (handoff === undefined) return code;
  const digest = handoff;
  try {
    await io.powershell(START_TASKS_SCRIPT, { CAIRN_RUNNER_START: TASK_NAME }, FACTS_READ_MS);
  } catch (error) {
    console.error(`The normal update task could not start: ${message(error)}`);
    if (digest === "switch") return code;
    return await withRunLock(paths, async () => {
      if (await interruptedDigest(paths) !== digest || !existsSync(preparationWakePath(paths, digest))) return 0;
      const result = await recoverUpdate(paths, digest, io, { cause: error });
      if (await interruptedDigest(paths) === undefined) await setRecoveryTask(false, io);
      return result;
    }, true) ?? 0;
  }
  return code;
}

const RESTORE_WAIT_STEP = "resume-waiting";
function restoreWasWaiting(paths: Paths, digest: string): boolean {
  const path = join(paths.receipts.run, `${digest}.steps.jsonl`);
  if (!existsSync(path)) return false;
  const lines = readFileSync(path, "utf8").split("\n");
  // A stopped writer may have left an incomplete last line.
  lines.pop();
  for (const line of lines.reverse()) {
    if (line.trim() === "") continue;
    let step: unknown;
    try { step = (JSON.parse(line) as { step?: unknown } | null)?.step; }
    catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (step === RESTORE_WAIT_STEP) return true;
    if (step === "resumed" || step === "resume-failed") return false;
  }
  return false;
}

/** Why a restore that stopped is no longer this program's to end. The restore itself refuses the changes only it can see. */
function repairedByHand(planPath: string, recordPath: string, tasks: Record<string, string>, expected: string[]): string | undefined {
  const { step } = readJson(planPath);
  const record = statSync(recordPath, { throwIfNoEntry: false });
  // Before its first change the restore has put no install record back, so a newer one is from an install.
  if (step === undefined && record !== undefined && record.mtimeMs > statSync(planPath).mtimeMs) return "Cairn was installed after the restore stopped";
  // Once begun, the restore has switched the tasks off, so only a person can have started one.
  const running = step === "begun" ? expected.filter((name) => name !== "cairn.herdr" && tasks[name] === "Running") : [];
  return running.length > 0 ? `Cairn was started after the restore stopped: ${running.join(", ")}` : undefined;
}

/** Reopens an existing journal (including one ended `stayed`) in direction `back` with a heartbeat while `resumeRestore` runs. */
async function openResumeJournal(paths: Pick<Paths, "owned">, digest: string, receipt: Record<string, unknown>, heartbeatMs = JOURNAL_HEARTBEAT_MS) {
  const jPath = runJournalPath(paths, digest);
  const reading = await readRunJournal(jPath);
  if (reading.kind !== "run") return undefined;
  let journal: RunJournal = { ...reading.run, direction: "back", directionAt: reading.run.directionAt ?? new Date().toISOString(), end: null, reason: "Resuming restore after restart" };
  const recordProblem = (error: unknown) => {
    const list = (receipt.journalWriteProblems as { file: string; error: string }[] | undefined) ?? [];
    list.push({ file: jPath, error: message(error) });
    receipt.journalWriteProblems = list;
  };
  try { await saveRunJournal(jPath, journal); } catch (error) { recordProblem(error); }
  let pending = Promise.resolve();
  const heartbeat = setInterval(() => {
    void showJournalAlive(jPath).catch((error: unknown) => { receipt.heartbeatError = message(error); });
  }, heartbeatMs);
  heartbeat.unref();
  return {
    step: (name: string) => {
      if (!name.startsWith("rollback-")) return;
      journal = applyRollbackStep(journal, name, new Date().toISOString(), journal.steps.map((entry) => ({ ...entry })));
      const snapshot = journal;
      pending = pending.then(async () => { try { await saveRunJournal(jPath, snapshot); } catch (error) { recordProblem(error); } });
    },
    stop: async (restorePrior = false) => {
      clearInterval(heartbeat);
      await pending;
      if (restorePrior) await saveRunJournal(jPath, reading.run);
    },
  };
}

function manualHostRestore(bin: string, backup: string): string {
  const argument = (value: string) => "'" + value.replaceAll("'", "''") + "'";
  return `& ${argument(process.execPath)} ${argument(bin)} host-state restore ${argument(backup)}`;
}

/**
 * Ends the restore that a restart of Windows cut off, and starts the old release. Without one it does nothing at all.
 * Returns 0 when idle or restored, 1 on failure, or the restore wait code while a move or install blocks it.
 */
export async function resumeRestore(paths: Paths, io: DeployIo = WINDOWS_IO, options: { heartbeatMs?: number; locked?: boolean } = {}): Promise<number> {
  const digest = pendingRestore(paths);
  if (digest === undefined) return 0;
  const fileIo = { releasePaths: io.releasePaths }, held = isHeldRun(paths, digest, fileIo);
  const started = Date.now();
  const left = (ceiling: number): number => Math.min(ceiling, started + RUN_DEADLINE_MS - Date.now());
  const budget = (ceiling: number): number => {
    if (left(ceiling) <= 0) throw new Error("no time left");
    return left(ceiling);
  };
  const receipt: Record<string, unknown> = { digest, startedAt: new Date(started).toISOString(), mode: "run" };
  mkdirSync(paths.receipts.run, { recursive: true });
  let resumeJournal: Awaited<ReturnType<typeof openResumeJournal>>;
  let restoreCommand: string | undefined;
  const prior = readOptionalJson(join(paths.receipts.run, `${digest}.json`));
  if (prior?.outcome === "ROLLBACK-UNSAFE") return 0;
  if (prior !== undefined) receipt.earlier = prior;
  const writer = receiptWriter(paths, digest, "run", receipt, undefined, fileIo);
  const step = (name: string, fields?: Record<string, unknown>): void => { writer.step(name, fields); resumeJournal?.step(name); };
  try {
    const { update, tasks } = await readTwice(receipt, () => io.powershell(RESUME_FACTS_SCRIPT, { CAIRN_RUNNER_TASK: TASK_NAME }, budget(FACTS_READ_MS))) as { update: string; tasks: Record<string, string> };
    if (update === "Running" && !options.locked) return 0;
    const backup = join(paths.owned, `${digest}.stores`), planPath = join(backup, RESTORE_PLAN_FILE);
    const { bin, releaseDir, configPath, go: facts } = readJson(join(backup, FACTS_FILE)) as UpdateFacts, list = readStopped(paths, digest);
    const go = { ...facts, expectedTasks: ["cairn.herdr", ...list] };
    Object.assign(receipt, { track: go.track, target: go.target, rollback: { sha: go.rollback.sha, stage: go.rollback.stage } });
    const run = { go, paths, step, receipt, digest }, byHand = repairedByHand(planPath, releasePaths(io, paths).recordPath, tasks, list);
    if (byHand !== undefined) throw new Error(`${byHand}. Nothing was changed.`);
    restoreCommand = manualHostRestore(bin, backup);
    await checkRestoreAdmission(io.restoreAdmission ?? readRestoreAdmission, paths, bin, releaseDir, backup, budget(HOST_STATE_MS));
    resumeJournal = await openResumeJournal(paths, digest, receipt, options.heartbeatMs);
    step("resume");
    if (held) decideUpdate(paths, digest, { word: "go back", reason: "Resume the interrupted restore" });
    step("rollback-stop");
    const { stopped } = await stopTasks(io, list, budget(STOP_TASKS_MS), true, held);
    await startRestored(run, { configPath }, await restoreForRollback(run, { configPath }, bin, releaseDir, backup, stopped, budget, io, held), go.expectedTasks, budget, io);
    step("resumed");
    await resumeJournal?.stop();
    const reason = "The restore went on after a restart of Windows";
    try { await closeRunJournalUnlocked(paths, digest, "went-back", reason, { ignoreMissing: true, replaceEnded: true, receipt }, fileIo); } catch (error) {
      receipt.journalCloseProblem = {
        file: runJournalPath(paths, digest),
        error: message(error),
        howToEnd: `node "${paths.runner}" close-journal ${digest} went-back`,
      };
    }
    await writer.finish("ROLLED-BACK", reason, true);
    return 0;
  } catch (error) {
    const waiting = error instanceof RestoreAdmissionRefused;
    await resumeJournal?.stop(waiting);
    const reason = message(error);
    receipt.reason = reason;
    if (waiting) {
      writer.step(RESTORE_WAIT_STEP, { reason });
      return HOST_STATE_RESTORE_WAIT_EXIT_CODE;
    }
    if (held || error instanceof RestoreAdmissionFailed) {
      step("resume-failed", { reason });
      receipt.recoveryError = reason;
      const journal = await readRunJournal(runJournalPath(paths, digest));
      receipt.manualRecovery = journal.kind === "none" ? restoreCommand : manualRecoveryCommand(paths, digest, held);
      return writer.finish(recordRollbackFailure(receipt, error, held).outcome, reason, true);
    }
    step("resume-stopped", { reason });
    return 1;
  }
}

// SetAccessControl, because without admin rights Set-Acl fails on a folder that is protected already.
const PRIVATE_FOLDER_SCRIPT = String.raw`$user=[Security.Principal.WindowsIdentity]::GetCurrent()
$acl=New-Object Security.AccessControl.DirectorySecurity; $acl.SetAccessRuleProtection($true,$false)
foreach($sid in @($user.User,(New-Object Security.Principal.SecurityIdentifier('S-1-5-18')))){ $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))) }
[IO.Directory]::SetAccessControl($env:CAIRN_RUNNER_PRIVATE,$acl)
function Rights($read){ @("protected=$($read.AreAccessRulesProtected)")+@($read.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | ForEach-Object { "$($_.IdentityReference.Value) $($_.AccessControlType) $($_.FileSystemRights) $($_.InheritanceFlags) $($_.PropagationFlags)" } | Sort-Object) }
$set=Rights ([IO.Directory]::GetAccessControl($env:CAIRN_RUNNER_PRIVATE))
if(($set -join ';') -ne ((Rights $acl) -join ';')){ throw "private folder is not owner-only: $($set -join '; ')" }
[pscustomobject]@{rights=$set} | ConvertTo-Json -Compress`;

/** Leaves the folder to the current user and SYSTEM alone, however often it is asked. */
export const makePrivate = (folder: string): Promise<Record<string, unknown>> => powershell(PRIVATE_FOLDER_SCRIPT, { CAIRN_RUNNER_PRIVATE: folder }, 60_000);

const REGISTER_SCRIPT = String.raw`$user=[Security.Principal.WindowsIdentity]::GetCurrent()
$action=New-ScheduledTaskAction -Execute $env:CAIRN_RUNNER_CONHOST -Argument ('--headless "'+$env:CAIRN_RUNNER_NODE+'" "'+$env:CAIRN_RUNNER_FILE+'"') -WorkingDirectory $env:CAIRN_RUNNER_ROOT
$principal=New-ScheduledTaskPrincipal -UserId $user.Name -LogonType Interactive -RunLevel Limited
function Limited($minutes,$disabled){ New-ScheduledTaskSettingsSet -MultipleInstances Parallel -ExecutionTimeLimit (New-TimeSpan -Minutes $minutes) -RestartCount 0 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -Disable:$disabled }
$resume=New-ScheduledTaskAction -Execute $env:CAIRN_RUNNER_CONHOST -Argument ('--headless "'+$env:CAIRN_RUNNER_NODE+'" "'+$env:CAIRN_RUNNER_FILE+'" resume') -WorkingDirectory $env:CAIRN_RUNNER_ROOT
$minute=New-ScheduledTaskTrigger -Once -At (Get-Date).AddMilliseconds([int]$env:CAIRN_RUNNER_INTERVAL_MS) -RepetitionInterval ([TimeSpan]::FromMilliseconds([int]$env:CAIRN_RUNNER_INTERVAL_MS))
$specs=@(
  @{ TaskName=$env:CAIRN_RUNNER_TASK; Action=$action; Principal=$principal; Settings=(Limited $env:CAIRN_RUNNER_MINUTES $false); Trigger=(New-ScheduledTaskTrigger -AtLogOn -User $user.Name) },
  @{ TaskName=$env:CAIRN_RUNNER_RESUME; Action=$resume; Principal=$principal; Settings=(Limited $env:CAIRN_RUNNER_RESUME_MINUTES $true); Trigger=$minute }
)
function IsUser($name){
  if(-not $name){ return $false }
  if($name -like 'S-1-*'){ return $name -eq $user.User.Value }
  try { return [Security.Principal.NTAccount]::new($name).Translate([Security.Principal.SecurityIdentifier]).Value -eq $user.User.Value }
  catch {
    if($_.Exception -is [Security.Principal.IdentityNotMappedException] -or $_.Exception.InnerException -is [Security.Principal.IdentityNotMappedException]){ return $false }
    throw
  }
}
function Matches($task,$spec){
  $actions=@($task.Actions | Where-Object { $_ }); $triggers=@($task.Triggers | Where-Object { $_ })
  if($actions.Count -ne 1 -or $actions[0].Execute -ne $spec.Action.Execute -or $actions[0].Arguments -ne $spec.Action.Arguments -or $actions[0].WorkingDirectory -ne $spec.Action.WorkingDirectory){ return $false }
  if(-not (IsUser $task.Principal.UserId) -or $task.Principal.LogonType -ne 'Interactive' -or $task.Principal.RunLevel -ne 'Limited'){ return $false }
  foreach($key in @('MultipleInstances','RestartCount','DisallowStartIfOnBatteries','StopIfGoingOnBatteries','AllowDemandStart','RunOnlyIfIdle','RunOnlyIfNetworkAvailable','StartWhenAvailable')){
    if($task.Settings.$key -ne $spec.Settings.$key){ return $false }
  }
  if($task.Settings.Enabled -ne ($spec.TaskName -eq $env:CAIRN_RUNNER_TASK) -or [Xml.XmlConvert]::ToTimeSpan($task.Settings.ExecutionTimeLimit) -ne [Xml.XmlConvert]::ToTimeSpan($spec.Settings.ExecutionTimeLimit)){ return $false }
  if($spec.TaskName -eq $env:CAIRN_RUNNER_RESUME){
    return $triggers.Count -eq 1 -and $triggers[0].CimClass.CimClassName -eq 'MSFT_TaskTimeTrigger' -and $triggers[0].Enabled -and
      $triggers[0].Repetition.Interval -eq $spec.Trigger.Repetition.Interval -and -not $triggers[0].EndBoundary -and -not $triggers[0].Repetition.Duration
  }
  return $triggers.Count -eq 1 -and $triggers[0].CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' -and
    $triggers[0].Enabled -and (IsUser $triggers[0].UserId) -and -not $triggers[0].StartBoundary -and
    -not $triggers[0].EndBoundary -and $triggers[0].Delay -in @($null,'','PT0S') -and -not $triggers[0].Repetition.Interval
}
$scheduler=New-Object -ComObject 'Schedule.Service'
$scheduler.Connect()
$folder=$scheduler.GetFolder('\')
$existing=@{}
Get-ScheduledTask -TaskPath '\' | ForEach-Object { $existing[$_.TaskName]=$_ }
$states=@{}
foreach($spec in $specs){
  $name=$spec.TaskName; $task=$existing[$name]
  if(-not $task){ $states[$name]='needed'; continue }
  if(Matches $task $spec){ $states[$name]='kept'; continue }
  $owner=[Security.AccessControl.RawSecurityDescriptor]::new($folder.GetTask($name).GetSecurityDescriptor(1)).Owner
  $states[$name]=if($owner -eq $user.User){'needed'}else{'refused'}
}
if($env:CAIRN_RUNNER_APPLY -eq '1' -and 'refused' -notin $states.Values){
  foreach($spec in $specs){
    $name=$spec.TaskName
    if($states[$name] -ne 'needed'){ continue }
    try {
      Register-ScheduledTask @spec -TaskPath '\' -Force | Out-Null
      if(-not (Matches (Get-ScheduledTask -TaskPath '\' -TaskName $name) $spec)){ throw 'Task did not read back as registered.' }
    } catch { throw ('{0}: {1}' -f $name,$_.Exception.Message) }
    $states[$name]='made'
  }
}
$states | ConvertTo-Json -Compress`;

export async function registerDeployTasks(read: (apply: boolean) => Promise<Record<string, unknown>>, refreshFiles: () => Promise<void>): Promise<Record<string, unknown>> {
  const names = [TASK_NAME, RESUME_TASK_NAME];
  const verify = (states: Record<string, unknown>, allowed: readonly string[]): void => {
    const refusals = names.filter((name) => states[name] === "refused");
    if (refusals.length > 0) throw new Error(names.map((name) => {
      if (states[name] === "kept") return `${name}: kept`;
      if (!refusals.includes(name)) return `${name}: refused because the other task needs attention.`;
      return `${name}: refused. When neither deploy task is Running, run Unregister-ScheduledTask -TaskName '${name}' in an administrator window. Then run register in a normal window.`;
    }).join("\n"));
    if (names.some((name) => !allowed.some((state) => states[name] === state))) throw new Error("Could not verify both deploy tasks");
  };
  const before = await read(false);
  verify(before, ["kept", "needed"]);
  await refreshFiles();
  if (names.every((name) => before[name] === "kept")) return before;
  const after = await read(true);
  verify(after, ["kept", "made"]);
  return after;
}

/** Copies the runner and its journal module outside every release and makes any needed tasks. Node runs under `conhost.exe --headless` because an
 * Interactive Node task opens a terminal the operator could close mid-install; conhost drops the exit code, so the
 * receipt is the result. */
async function register(paths: Paths): Promise<void> {
  if (process.execPath.toLowerCase().startsWith(STAGE_ROOT.toLowerCase())) throw new Error("register with a Node outside the stage root");
  const tasks = await registerDeployTasks((apply) => powershell(REGISTER_SCRIPT, {
    CAIRN_RUNNER_NODE: process.execPath, CAIRN_RUNNER_CONHOST: CONHOST, CAIRN_RUNNER_FILE: paths.runner, CAIRN_RUNNER_ROOT: paths.root,
    CAIRN_RUNNER_TASK: TASK_NAME, CAIRN_RUNNER_RESUME: RESUME_TASK_NAME, CAIRN_RUNNER_MINUTES: String(RUN_TASK_MINUTES),
    CAIRN_RUNNER_RESUME_MINUTES: String(RESUME_TASK_MINUTES), CAIRN_RUNNER_APPLY: apply ? "1" : "0",
    CAIRN_RUNNER_INTERVAL_MS: String(RECOVERY_INTERVAL_MS),
  }, 60_000), async () => {
    mkdirSync(paths.owned, { recursive: true });
    const pointerSource = runnerFiles().find(({ name }) => name === "host-deploy-pointer.mts");
    if (pointerSource === undefined) throw new Error("Runner pointer reader is missing");
    const { installRunner } = await import(pathToFileURL(pointerSource.source).href) as typeof import("./host-deploy-pointer.mts");
    await installRunner(paths.root, runnerFiles(), runnerBundleHash(), process.execPath, async (runner, expected) => {
      const result = await runChild(process.execPath, [runner, "self-test", expected], 60_000);
      if (result.code !== 0 || result.timedOut || result.stdout !== `${runnerSelfTestLine(expected)}\n`) {
        throw new Error(`Runner self-test failed: ${result.stderr ?? "no confirmation"}`);
      }
    });
    await makePrivate(paths.owned);
  });
  console.log(JSON.stringify({ tasks, runnerSha256: runnerBundleHash(), conhostSha256: sha256(readFileSync(CONHOST)), files: readdirSync(paths.root) }));
}

/** register() installs the runner outside the checkout, so it repeats scripts/main-module.mts inline instead of importing it. */
/** Hands a single digest to the operator or records the result of their manual recovery. */
export async function endUpdate(paths: Paths, digest: string, end: ManualJournalEnd | undefined, reason: string, io: DeployIo = WINDOWS_IO): Promise<string> {
  if (!DIGEST.test(digest) || end !== undefined && !MANUAL_JOURNAL_ENDS.includes(end)) throw new Error("Invalid journal or end");
  const closed = await withRunLock(paths, async () => {
    if (await waitForUpdateChild(paths, digest, io)) throw new Refused("An update child is still running");
    const prior = await readRunJournal(runJournalPath(paths, digest));
    if (end === undefined && isHeldRun(paths, digest, { releasePaths: io.releasePaths })) throw new Refused("A held update requires an explicit end: went-back or stayed");
    if (end === undefined && prior.kind === "run" && prior.run.end !== null) {
      if (prior.run.end === "failed") writeOnce(manualRecoveryPath(paths, digest), new Date().toISOString());
      if ((await interruptedDigests(paths)).length === 0) await setRecoveryTask(hasPendingSwitch(paths), io);
      return `Journal already ended (${prior.run.end})`;
    }
    if (end === undefined && readDecision(paths, digest)?.word === "open") {
      await recoverUpdate(paths, digest, io);
      if ((await interruptedDigests(paths)).length === 0) await setRecoveryTask(hasPendingSwitch(paths), io);
      return "The update already passed its checks";
    }
    const result = await closeRunJournalUnlocked(paths, digest, end ?? "failed", end === undefined ? "Manual recovery started" : reason || "Ended by hand", { allowReplaceFailed: true }, io);
    writeOnce(manualRecoveryPath(paths, digest), new Date().toISOString());
    if ((await interruptedDigests(paths)).length === 0) await setRecoveryTask(hasPendingSwitch(paths), io);
    return result;
  });
  if (closed === undefined) throw new Refused("An update is running");
  return closed;
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined || entry === "") return false;
  try {
    return realpathSync.native(entry) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

if (isEntryPoint() && process.argv[2] === "self-test") {
  const expected = process.argv[3];
  if (process.argv.length !== 4 || expected === undefined || !DIGEST.test(expected) || runnerBundleHash() !== expected) throw new Error("Runner hash does not match");
  console.log(runnerSelfTestLine(expected));
} else if (isEntryPoint()) {
  const profile = process.env.USERPROFILE;
  if (process.platform !== "win32" || profile === undefined) throw new Error("the deploy runner runs only on Windows with USERPROFILE set");
  const paths = runnerPaths(profile);
  if (process.argv[2] === "register") {
    const registered = await withRunLock(paths, async () => {
      if (await interruptedDigest(paths) !== undefined) throw new Refused("An update is open");
      await register(paths);
      return true;
    });
    if (!registered) throw new Refused("An update is running");
  }
  else if (process.argv[2] === "resume") process.exitCode = await scheduledUpdate(paths, true);
  else if (process.argv[2] === "close-journal" || process.argv[2] === "end") {
    const handoff = process.argv[2] === "end";
    const [, , , digest, end, ...rest] = process.argv;
    if (digest === undefined || !DIGEST.test(digest) || !(handoff && end === undefined) && !MANUAL_JOURNAL_ENDS.includes(end as ManualJournalEnd)) {
      throw new Error("Use end <digest> [stayed|went-back] or close-journal <digest> <stayed|went-back>.");
    }
    const closed = await endUpdate(paths, digest, end as ManualJournalEnd | undefined, rest.join(" "));
    console.log(closed);
  }
  else if (process.argv.length === 2) process.exitCode = await scheduledUpdate(paths, false);
  else throw new Error("usage: host-deploy-runner.mts [register | resume | close-journal <digest> <end> [reason]]");
}
