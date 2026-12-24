import { closeSync, constants, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { SeatOutcome } from "@cairn/contract/review-panel";
import { requireSubscriptionJudgeRegistry } from "./judge-config.ts";
import { subscriptionJudgeIdentity } from "./judge-identity-node.ts";
import { JudgeSeatFailure, requireSubscriptionTime, superviseJudgeSeat } from "./judge-seat-supervisor.ts";
import { reviewLauncherFingerprint, verifyReviewLauncher } from "./review-launcher.ts";
import { claudeReviewFloor, claudeSettings, reviewCliQualification, reviewMachinePolicy } from "./seat-cli-profile.ts";
import { verifyCredentialAncestors } from "./seat-credential.ts";
import { type CliSeatCapture, type ReviewPreparation, type SeatProcessGate } from "./seat-cli-process.ts";
import { InvalidScorerOutputError } from "./validity-judge.ts";

/** This seat launches, claims and stamps judgments as this one identity. */
export const nativeJudgeIdentity = subscriptionJudgeIdentity;
const { model, effort, role } = nativeJudgeIdentity;
const isolatedClaudeArgs = [
  "--restricted", "--safe-mode", "--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
  "--setting-sources", "", "--disable-slash-commands", "--settings", claudeSettings,
];
const argumentsForScore = [
  "-p", "--model", model, "--effort", effort, "--permission-mode", "plan", ...isolatedClaudeArgs,
  "--no-session-persistence", "--output-format", "stream-json", "--verbose",
];

interface SubscriptionFixture {
  readonly kind: "controlled-fixture";
  readonly role: typeof role;
  readonly script: string;
  readonly fingerprint: string;
  readonly scriptFingerprint: string;
  readonly uid: number;
}

interface SubscriptionWork {
  readonly gate: SeatProcessGate;
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly schedule: (deadline: number, callback: () => void) => () => void;
  readonly executeUntil: number;
  readonly drainUntil: number;
  readonly launchUntil: (launchesLeft: number) => number;
  readonly unverifiedDrain: (path?: string) => void;
  readonly executionFinished?: () => void;
  readonly onProbe?: (reading: { probe: "version" | "auth"; exitCode: number | null; elapsedMs: number }) => void;
  /** Called as each qualification or score phase starts, for per-phase timing. */
  readonly onPhase?: (phase: string) => void;
  readonly readProcessRows?: import("./review-admission/calibration-processes.ts").ReviewProcessRows;
}

const unavailable = () => new Error("Subscription judge seat could not be qualified");
const refused = (label: string) => `Subscription judge output was invalid: ${label}`;
const usageLimit = "Claude usage limit reached";
const childFailed = "Subscription judge child failed";
const probeFailed = "Subscription judge probe failed";

/** A refusal is one of this file's labels; the one child text in any is an event's type and subtype, limited by eventName. */
class ScoreRefusal extends Error {
  readonly label: string;
  constructor(label: string, options?: ErrorOptions) {
    super(label, options);
    this.label = label;
  }
}
const complete = (text: string) => ({ status: "reviewed", text, usage: null }) as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function empty(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

function parseUniqueObject(line: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(line); }
  catch (error) { throw new ScoreRefusal("a line was not a JSON object", { cause: error }); }
  if (!isObject(value)) throw new ScoreRefusal("a line was not a JSON object");
  const containers: (Set<string> | undefined)[] = [];
  // JSON.parse already validated syntax. Decode key tokens to catch escaped aliases.
  for (const [token] of line.matchAll(/"(?:[^"\\]|\\[\s\S])*"\s*:?|[{}[\]]/gu)) {
    if (token === "{") containers.push(new Set());
    else if (token === "[") containers.push(undefined);
    else if (token === "}" || token === "]") containers.pop();
    else if (token.endsWith(":")) {
      const keys = containers.at(-1)!;
      const key = JSON.parse(token.slice(0, -1)) as string;
      if (keys.has(key)) throw new ScoreRefusal("a line repeated a key");
      keys.add(key);
    }
  }
  return value;
}

function scoredBlock(block: unknown): boolean {
  if (!isObject(block)) return false;
  return block.type === "text" ? typeof block.text === "string" : block.type === "thinking" && typeof block.thinking === "string";
}

function requireAssistant(event: Record<string, unknown>): void {
  const message = event.message;
  if (!isObject(message) || message.model !== model || !Array.isArray(message.content) || message.content.length === 0 ||
    !message.content.every(scoredBlock)) throw new ScoreRefusal("bad assistant event");
}

function resultText(event: Record<string, unknown>, assistant: boolean): string {
  const usage = event.modelUsage;
  const models = isObject(usage) ? Object.keys(usage) : [];
  if (!assistant || event.subtype !== "success" || event.is_error !== false ||
    models.length !== 1 || models[0] !== model || typeof event.result !== "string") throw new ScoreRefusal("bad result");
  return event.result;
}

function requireStart(event: Record<string, unknown>): void {
  if (event.model !== model) throw new ScoreRefusal("wrong model at start");
  for (const list of ["tools", "mcp_servers", "plugins", "skills"] as const) {
    if (!empty(event[list])) throw new ScoreRefusal(`${list} not empty at start`);
  }
}

function eventName(event: Record<string, unknown>): string {
  const [type, subtype] = [event.type, event.subtype].map(part =>
    typeof part === "string" && /^[a-z0-9_]+$/u.test(part) ? part : "unknown");
  const name = `${type}/${subtype}`;
  return name.length > 64 ? "unknown" : name;
}

function requireWithinLimit(event: Record<string, unknown>): void {
  const limit = event.rate_limit_info;
  if (!isObject(limit)) throw new ScoreRefusal("malformed rate limit data");
  if (limit.isUsingOverage === true) throw new ScoreRefusal("overage is in use");
  if ((limit.status !== "allowed" && limit.status !== "allowed_warning") ||
    (limit.isUsingOverage !== undefined && limit.isUsingOverage !== false)) throw new ScoreRefusal("malformed rate limit data");
}

const reachedLimit = (event: Record<string, unknown>) => event.type === "rate_limit_event" &&
  (event.rate_limit_info as { status?: unknown } | null | undefined)?.status === "rejected";

export function captureScore(): CliSeatCapture {
  let initialized = false;
  let assistant = false;
  let answer: string | undefined;
  let refusal: string | undefined;
  let limited = false;

  function accept(event: Record<string, unknown>): void {
    const { type, subtype } = event;
    const unexpected = () => new ScoreRefusal(`unexpected event ${eventName(event)}`);
    if (answer !== undefined) throw unexpected();
    if (!initialized) {
      if (type !== "system" || subtype !== "init") throw unexpected();
      requireStart(event);
      initialized = true;
    } else if (type === "rate_limit_event") {
      requireWithinLimit(event);
    } else if (type === "assistant") {
      requireAssistant(event);
      assistant = true;
    } else if (type === "result") {
      answer = resultText(event, assistant);
    } else if (type !== "system" || subtype !== "thinking_tokens") throw unexpected();
  }

  return {
    record(line) {
      try {
        const event = parseUniqueObject(line);
        if (reachedLimit(event)) limited = true;
        else accept(event);
      } catch (error) {
        refusal ??= refused(error instanceof ScoreRefusal ? error.label : "a line could not be read");
      }
    },
    finish({ code, droppedRow }) {
      if (code !== 0) return { status: "unavailable", reason: limited ? usageLimit : childFailed };
      const reason = limited ? usageLimit : refusal ?? (droppedRow ? refused("a row was dropped") : undefined);
      return reason === undefined && answer !== undefined ? complete(answer)
        : { status: "no_output", reason: reason ?? refused("no result"), usage: null };
    },
  };
}

function captureProbe(observe: (code: number | null) => void): CliSeatCapture {
  let output: string | undefined;
  let duplicate = false;
  return {
    record(line) {
      duplicate ||= output !== undefined;
      output = line;
    },
    finish({ code, droppedRow }) {
      observe(code);
      return code === 0 && !duplicate && !droppedRow && output
        ? complete(output)
        : { status: "unavailable", reason: probeFailed };
    },
  };
}

function captureAuth(observe: (code: number | null) => void): CliSeatCapture {
  const stdout: Buffer[] = [];
  return {
    buffers: { limit: 1024 * 1024, stdout: chunk => stdout.push(chunk), stderr() {} },
    record() {},
    finish({ code }) {
      observe(code);
      return code === 0 ? complete(Buffer.concat(stdout).toString("utf8"))
        : { status: "unavailable", reason: probeFailed };
    },
  };
}

export function verifyLogin(text: string, account?: string): void {
  let login: Record<string, unknown>;
  try { login = parseUniqueObject(text); }
  catch { throw unavailable(); }
  if (login.loggedIn !== true || login.authMethod !== ["claude", "ai"].join(".") || login.apiProvider !== "firstParty") throw unavailable();
  if (account === undefined) return;
  const refuse = (reason: string) => new JudgeSeatFailure("transport_failed", reason);
  if (typeof login.email !== "string" || !login.email) throw refuse("Claude reported no account for the review judge");
  if (login.email.toLowerCase() !== account) throw refuse("The review judge is signed in to another account than its setting names");
}

type EvidenceProcess = (options: ReviewPreparation, signal: AbortSignal) => Promise<Buffer>;

/** Evidence is qualification work: each Git command stops at the last probe's cutoff, before the first score's reserve. */
async function runEvidenceProcess(supervisor: ReturnType<typeof superviseJudgeSeat>,
  qualificationLaunches: number, options: ReviewPreparation, signal: AbortSignal, readProcessRows: SubscriptionWork["readProcessRows"]): Promise<Buffer> {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const { env = {}, ...command } = options;
  const result = await supervisor.run({ ...command, env, readProcessRows }, {
    buffers: { limit: options.limit, stdout: chunk => stdout.push(chunk), stderr: chunk => stderr.push(chunk) },
    record() {},
    finish: ({ code }) => code === 0 && !(options.rejectStderr && stderr.length)
      ? complete("") : { status: "unavailable", reason: "Evidence checkout failed" },
  }, qualificationLaunches, "preparation", signal);
  if (result.status !== "reviewed") throw unavailable();
  return Buffer.concat(stdout);
}

function inspectFixture(fixture: SubscriptionFixture, command: string): void {
  if (fixture.kind !== "controlled-fixture" || fixture.role !== role || fixture.uid !== process.geteuid?.() ||
    !isAbsolute(fixture.script) || realpathSync(fixture.script) !== fixture.script ||
    !verifyReviewLauncher(command, fixture.fingerprint) || !verifyReviewLauncher(fixture.script, fixture.scriptFingerprint)) throw unavailable();
}

type QualifiedRound<Result> = (score: (prompt: string) => Promise<string>, signal: AbortSignal, prepare: EvidenceProcess,
  checkScore: (launches: number) => void, makeScratch: (prefix: string) => string) => Promise<Result>;
/** `userHome` is set on macOS, where the keychain lookup needs it; no `profile` beside it means the default login. */
type Launcher = Readonly<{ command: string; prefix: string[]; check(): void; account?: string | undefined;
  profile?: string; userHome?: { path: string; username: string } }>;

export async function withSubscriptionFixture<Result>(work: SubscriptionWork & { fixture: SubscriptionFixture }, scores: number,
  scoreRound: QualifiedRound<Result>): Promise<Result> {
  requireSubscriptionTime(work, scores + 2);
  const fixture = { ...work.fixture };
  const command = realpathSync(process.execPath);
  reviewLauncherFingerprint(command);
  reviewLauncherFingerprint(fixture.script);
  inspectFixture(fixture, command);
  const script = lstatSync(fixture.script, { bigint: true });
  if (!script.isFile() || script.uid !== BigInt(fixture.uid) || (script.mode & 0o022n) !== 0n) throw unavailable();
  return withSubscriptionLauncher(work, scores, { command, prefix: [fixture.script], check() {
    inspectFixture(work.fixture, command);
    if (work.fixture.script !== fixture.script || work.fixture.scriptFingerprint !== fixture.scriptFingerprint ||
      work.fixture.fingerprint !== fixture.fingerprint) throw unavailable();
    const current = lstatSync(fixture.script, { bigint: true });
    if (current.ino !== script.ino || current.dev !== script.dev || current.ctimeNs !== script.ctimeNs) throw unavailable();
  } }, scoreRound);
}

export type NativeJudgeLauncher = Readonly<{ command: string; fingerprint?: string | undefined; registryPath: string; profile: string;
  account?: string | undefined }>;

function nativeFile(path: string, uid: number): void {
  if (!isAbsolute(path) || realpathSync.native(path) !== path) throw unavailable();
  verifyCredentialAncestors(dirname(path));
  const info = lstatSync(path);
  if (!info.isFile() || (info.uid !== uid && info.uid !== 0) || (info.mode & 0o022) !== 0) throw unavailable();
}

/** An update moves Claude Code's link, so the link's folder is held to the same rule as the binary's. */
function resolveNativeCommand(path: string): string {
  if (!isAbsolute(path)) throw unavailable();
  verifyCredentialAncestors(dirname(path));
  return realpathSync.native(path);
}

function requireNativeBinary(path: string): void {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const header = Buffer.alloc(4);
    if (readSync(descriptor, header) !== header.length ||
      !(process.platform === "darwin" ? [0xcffaedfe, 0xcafebabe, 0xcafebabf] : [0x7f454c46]).includes(header.readUInt32BE())) throw unavailable();
  } finally { closeSync(descriptor); }
}

export async function withNativeSubscriptionSeat<Result>(work: SubscriptionWork, input: NativeJudgeLauncher, scores: number,
  scoreRound: QualifiedRound<Result>): Promise<Result> {
  if (!Number.isSafeInteger(scores) || scores < 0) throw unavailable();
  requireSubscriptionTime(work, scores + 2);
  const { command: configuredCommand, fingerprint: configuredFingerprint, registryPath, profile, account } = input;
  const { uid, homedir, username } = userInfo();
  if (process.platform !== "darwin" && process.platform !== "linux") throw unavailable();
  // Resolved once, so every launch of a round runs one binary even if an update moves the link.
  const command = resolveNativeCommand(configuredCommand);
  nativeFile(command, uid);
  nativeFile(registryPath, uid);
  requireNativeBinary(command);
  requireSubscriptionJudgeRegistry(registryPath);
  const roundFingerprint = reviewLauncherFingerprint(command);
  if (configuredFingerprint !== undefined && roundFingerprint !== configuredFingerprint) {
    throw new JudgeSeatFailure("transport_failed", "Subscription judge launcher fingerprint changed");
  }
  if (!isAbsolute(profile) || realpathSync.native(profile) !== profile) throw unavailable();
  verifyCredentialAncestors(profile);
  if (account !== undefined && profile === join(homedir, ".claude")) {
    throw new JudgeSeatFailure("transport_failed", "A review judge with an account setting needs its own login folder");
  }
  // Setting CLAUDE_CONFIG_DIR changes the macOS keychain lookup even for the default path.
  const userHome = process.platform === "darwin" ? { path: homedir, username } : undefined;
  const defaultFolder = userHome !== undefined && profile === join(homedir, ".claude");
  const profileIdentity = lstatSync(profile);
  const check = () => {
    const current = lstatSync(profile);
    const settingsAllowed = reviewMachinePolicy("claude", homedir, profile) === "allowed" &&
      (defaultFolder || !["settings.json", "settings.local.json"].some(name =>
        lstatSync(join(profile, name), { throwIfNoEntry: false }) !== undefined));
    if (!current.isDirectory() || current.uid !== uid ||
      (defaultFolder ? (current.mode & 0o022) !== 0 : (current.mode & 0o777) !== 0o700) ||
      current.dev !== profileIdentity.dev || current.ino !== profileIdentity.ino ||
      !settingsAllowed || !verifyReviewLauncher(command, roundFingerprint)) throw unavailable();
  };
  check();
  return await withSubscriptionLauncher(work, scores, { command, prefix: [], check, account,
    ...(userHome && { userHome }), ...(defaultFolder ? {} : { profile }) }, scoreRound);
}

function requireClaudeVersion(text: string): void {
  const { version, cliVersion } = reviewCliQualification("claude", text);
  if (version === "qualified") return;
  const found = cliVersion !== undefined && text === `${cliVersion} (Claude Code)` ? cliVersion : "an unrecognized version";
  throw new JudgeSeatFailure("transport_failed", `Subscription judge needs Claude Code ${claudeReviewFloor} or later, found ${found}`);
}

/** A failed probe keeps the generic error; every other reason is a fixed text that may reach the caller. */
function launchFailure(outcome: SeatOutcome, scoring: boolean): Error {
  if (!("reason" in outcome) || outcome.reason === probeFailed) return unavailable();
  if (outcome.status === "no_output" || outcome.status === "truncated") {
    return scoring ? new InvalidScorerOutputError(outcome.reason) : unavailable();
  }
  return outcome.status === "unavailable" ? new JudgeSeatFailure("transport_failed", outcome.reason) : unavailable();
}

function withSubscriptionLauncher<Result>(work: SubscriptionWork, scores: number,
  launcher: Launcher, scoreRound: QualifiedRound<Result>): Promise<Result> {
  requireSubscriptionTime(work, scores + 2);
  let remaining = scores + 2;
  const supervisor = superviseJudgeSeat(launcher.prefix.length ? { ...work, scratchCleanupFailed: work.unverifiedDrain } : work, () => remaining);
  return supervisor.finish(async () => {
    const scratch = supervisor.makeScratch("cairn-judge-");
    const cwdPath = realpathSync(scratch);
    const directory = lstatSync(cwdPath, { bigint: true });
    const { command, prefix, profile, userHome, account } = launcher;
    // A stored Anthropic sign-in profile can belong to another account, so every launch points away from it.
    const env = { HOME: userHome?.path ?? cwdPath, TMPDIR: cwdPath, PATH: "/usr/bin:/bin", XDG_CONFIG_HOME: cwdPath,
      ANTHROPIC_CONFIG_DIR: cwdPath, ...(userHome && { USER: userHome.username, LOGNAME: userHome.username }),
      ...(userHome && profile === undefined ? {} : { CLAUDE_CONFIG_DIR: profile ?? cwdPath }),
      DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };
    function checkLaunch(): void {
      launcher.check();
      const cwd = lstatSync(cwdPath, { bigint: true });
      if (cwd.ino !== directory.ino || cwd.dev !== directory.dev || cwd.uid !== directory.uid || cwd.mode !== directory.mode) throw unavailable();
    }

    async function launch(args: string[], capture: CliSeatCapture, input?: string): Promise<string> {
      const result = await supervisor.run({ command, args: [...prefix, ...args], env, cwd: cwdPath, readProcessRows: work.readProcessRows,
        ...(input === undefined ? {} : { input }) }, capture, remaining,
        input === undefined ? "preparation" : "seat", supervisor.signal, checkLaunch);
      if (result.status !== "reviewed") throw launchFailure(result, input !== undefined);
      remaining--;
      return result.text;
    }
    const observe = (probe: "version" | "auth", start = work.now()) => (exitCode: number | null) =>
      work.onProbe?.({ probe, exitCode, elapsedMs: work.now() - start });
    work.onPhase?.("version probe");
    requireClaudeVersion(await launch(["--version"], captureProbe(observe("version"))));
    work.onPhase?.("auth probe");
    const authArgs = ["auth", "status", "--json"];
    verifyLogin(await launch(userHome ? [...isolatedClaudeArgs, ...authArgs] : authArgs, captureAuth(observe("auth"))), account);
    supervisor.checkScore(scores);
    return scoreRound(prompt => launch(argumentsForScore, captureScore(), prompt), supervisor.signal,
      (options, signal) => runEvidenceProcess(supervisor, scores + 1, options, signal, work.readProcessRows), supervisor.checkScore, supervisor.makeScratch);
  });
}
