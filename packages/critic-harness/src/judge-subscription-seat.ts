import { closeSync, constants, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { requireSubscriptionJudgeRegistry } from "./judge-config.ts";
import { subscriptionJudgeIdentity } from "./judge-identity-node.ts";
import { requireSubscriptionTime, superviseJudgeSeat } from "./judge-seat-supervisor.ts";
import { reviewLauncherFingerprint, verifyReviewLauncher } from "./review-launcher.ts";
import { claudeSettings, reviewMachinePolicy } from "./seat-cli-profile.ts";
import { verifyCredentialAncestors } from "./seat-credential.ts";
import { type CliSeatCapture, type ReviewPreparation, type SeatProcessGate } from "./seat-cli-process.ts";
import { InvalidScorerOutputError } from "./validity-judge.ts";

const fixtureVersion = "2.1.330 (Claude Code)";
const nativeVersion = "2.1.336 (Claude Code)";
const { model, effort, role } = subscriptionJudgeIdentity;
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
const invalidOutput = () => new InvalidScorerOutputError("Subscription judge output was invalid");
const complete = (text: string) => ({ status: "reviewed", text, usage: null }) as const;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidOutput();
  return value as Record<string, unknown>;
}

function empty(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

function parseAssistant(event: Record<string, unknown>): void {
  const message = object(event.message);
  if (message.model !== model || !Array.isArray(message.content) || message.content.length === 0 ||
    !message.content.every((block: unknown) => {
      const content = object(block);
      return content.type === "text" ? typeof content.text === "string" : content.type === "thinking" && typeof content.thinking === "string";
    })) throw invalidOutput();
}

function parseUniqueObject(line: string): Record<string, unknown> {
  const value = object(JSON.parse(line));
  const containers: (Set<string> | undefined)[] = [];
  // JSON.parse already validated syntax. Decode key tokens to catch escaped aliases.
  for (const [token] of line.matchAll(/"(?:[^"\\]|\\[\s\S])*"\s*:?|[{}[\]]/gu)) {
    if (token === "{") containers.push(new Set());
    else if (token === "[") containers.push(undefined);
    else if (token === "}" || token === "]") containers.pop();
    else if (token.endsWith(":")) {
      const keys = containers.at(-1)!;
      const key = JSON.parse(token.slice(0, -1)) as string;
      if (keys.has(key)) throw invalidOutput();
      keys.add(key);
    }
  }
  return value;
}

export function captureScore(): CliSeatCapture {
  let initialized = false;
  let assistant = false;
  let answer: string | undefined;
  let invalid = false;
  return {
    record(line) {
      try {
        const event = parseUniqueObject(line);
        if (answer !== undefined) throw invalidOutput();
        if (!initialized) {
          if (event.type !== "system" || event.subtype !== "init" || event.model !== model ||
            ![event.tools, event.mcp_servers, event.plugins, event.skills].every(empty)) throw invalidOutput();
          initialized = true;
        } else if (event.type === "rate_limit_event") {
          const limit = object(event.rate_limit_info);
          if ((limit.status !== "allowed" && limit.status !== "allowed_warning") ||
              (limit.isUsingOverage !== undefined && limit.isUsingOverage !== false)) throw invalidOutput();
        } else if (event.type === "assistant") {
          parseAssistant(event);
          assistant = true;
        } else if (event.type === "result") {
          const models = Object.keys(object(event.modelUsage));
          if (!assistant || event.subtype !== "success" || event.is_error !== false ||
            models.length !== 1 || models[0] !== model || typeof event.result !== "string") throw invalidOutput();
          answer = event.result;
        } else throw invalidOutput();
      } catch { invalid = true; }
    },
    finish({ code, droppedRow }) {
      if (code !== 0) return { status: "unavailable", reason: "Subscription judge child failed" };
      return invalid || answer === undefined || droppedRow
        ? { status: "no_output", reason: "Subscription judge output was invalid", usage: null }
        : complete(answer);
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
        : { status: "unavailable", reason: "Subscription judge probe failed" };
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
        : { status: "unavailable", reason: "Subscription judge probe failed" };
    },
  };
}

export function verifyLogin(text: string): void {
  let login: Record<string, unknown>;
  try { login = parseUniqueObject(text); }
  catch { throw unavailable(); }
  if (login.loggedIn !== true || login.authMethod !== ["claude", "ai"].join(".") || login.apiProvider !== "firstParty") throw unavailable();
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
type Launcher = Readonly<{ command: string; prefix: string[]; version: string; check(): void;
  profile?: string; defaultHome?: { path: string; username: string } }>;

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
  return withSubscriptionLauncher(work, scores, { command, prefix: [fixture.script], version: fixtureVersion, check() {
    inspectFixture(work.fixture, command);
    if (work.fixture.script !== fixture.script || work.fixture.scriptFingerprint !== fixture.scriptFingerprint ||
      work.fixture.fingerprint !== fixture.fingerprint) throw unavailable();
    const current = lstatSync(fixture.script, { bigint: true });
    if (current.ino !== script.ino || current.dev !== script.dev || current.ctimeNs !== script.ctimeNs) throw unavailable();
  } }, scoreRound);
}

export type NativeJudgeLauncher = Readonly<{ command: string; fingerprint: string; registryPath: string; profile: string }>;

function nativeFile(path: string, uid: number): void {
  if (!isAbsolute(path) || realpathSync.native(path) !== path) throw unavailable();
  verifyCredentialAncestors(dirname(path));
  const info = lstatSync(path);
  if (!info.isFile() || (info.uid !== uid && info.uid !== 0) || (info.mode & 0o022) !== 0) throw unavailable();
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
  const { command, fingerprint, registryPath, profile } = input;
  const { uid, homedir, username } = userInfo();
  if (process.platform !== "darwin" && process.platform !== "linux") throw unavailable();
  nativeFile(command, uid);
  nativeFile(registryPath, uid);
  requireNativeBinary(command);
  requireSubscriptionJudgeRegistry(registryPath);
  if (reviewLauncherFingerprint(command) !== fingerprint) throw new Error("Subscription judge launcher fingerprint changed");
  if (reviewMachinePolicy("claude", homedir) !== "allowed") throw unavailable();
  if (!isAbsolute(profile) || realpathSync.native(profile) !== profile) throw unavailable();
  verifyCredentialAncestors(profile);
  // Setting CLAUDE_CONFIG_DIR changes the macOS keychain lookup even for the default path.
  const defaultHome = process.platform === "darwin" && profile === join(homedir, ".claude")
    ? { path: homedir, username } : undefined;
  const profileIdentity = lstatSync(profile);
  const check = () => {
    const current = lstatSync(profile);
    const settingsAllowed = defaultHome
      ? reviewMachinePolicy("claude", homedir) === "allowed"
      : !["settings.json", "settings.local.json", "managed-settings.json", "managed-settings.d",
        "remote-settings.json", "policy-settings.json", "state"].some(name =>
        lstatSync(join(profile, name), { throwIfNoEntry: false }) !== undefined);
    if (!current.isDirectory() || current.uid !== uid ||
      (defaultHome ? (current.mode & 0o022) !== 0 : (current.mode & 0o777) !== 0o700) ||
      current.dev !== profileIdentity.dev || current.ino !== profileIdentity.ino ||
      !settingsAllowed || !verifyReviewLauncher(command, fingerprint)) throw unavailable();
  };
  check();
  return await withSubscriptionLauncher(work, scores, { command, prefix: [], version: nativeVersion, check,
    ...(defaultHome ? { defaultHome } : { profile }) }, scoreRound);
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
    const { command, version, prefix, profile, defaultHome } = launcher;
    const env = { HOME: defaultHome?.path ?? cwdPath, TMPDIR: cwdPath, PATH: "/usr/bin:/bin", XDG_CONFIG_HOME: cwdPath,
      ...(defaultHome ? { USER: defaultHome.username, LOGNAME: defaultHome.username } : { CLAUDE_CONFIG_DIR: profile ?? cwdPath }),
      DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_CLAUDE_MD: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };
    function checkLaunch(): void {
      launcher.check();
      const cwd = lstatSync(cwdPath, { bigint: true });
      if (cwd.ino !== directory.ino || cwd.dev !== directory.dev || cwd.uid !== directory.uid || cwd.mode !== directory.mode) throw unavailable();
    }

    async function launch(args: string[], capture: CliSeatCapture, input?: string): Promise<string> {
      const result = await supervisor.run({ command, args: [...prefix, ...args], env, cwd: cwdPath, readProcessRows: work.readProcessRows,
        ...(input === undefined ? {} : { input }) }, capture, remaining,
        input === undefined ? "preparation" : "seat", supervisor.signal, checkLaunch);
      if ((result.status === "no_output" || result.status === "truncated") && input !== undefined) throw invalidOutput();
      if (result.status !== "reviewed") throw unavailable();
      remaining--;
      return result.text;
    }
    const observe = (probe: "version" | "auth", start = work.now()) => (exitCode: number | null) =>
      work.onProbe?.({ probe, exitCode, elapsedMs: work.now() - start });
    work.onPhase?.("version probe");
    if (await launch(["--version"], captureProbe(observe("version"))) !== version) throw unavailable();
    work.onPhase?.("auth probe");
    const authArgs = ["auth", "status", "--json"];
    verifyLogin(await launch(defaultHome ? [...isolatedClaudeArgs, ...authArgs] : authArgs, captureAuth(observe("auth"))));
    supervisor.checkScore(scores);
    return scoreRound(prompt => launch(argumentsForScore, captureScore(), prompt), supervisor.signal,
      (options, signal) => runEvidenceProcess(supervisor, scores + 1, options, signal, work.readProcessRows), supervisor.checkScore, supervisor.makeScratch);
  });
}
