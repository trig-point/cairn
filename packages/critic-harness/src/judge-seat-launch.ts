import { closeSync, constants, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { SeatOutcome } from "@cairn/contract/review-panel";
import { JudgeSeatFailure, requireSubscriptionTime, superviseJudgeSeat } from "./judge-seat-supervisor.ts";
import { verifyCredentialAncestors } from "./seat-credential.ts";
import { type CliSeatCapture, type ReviewPreparation, type SeatProcessGate } from "./seat-cli-process.ts";
import { InvalidScorerOutputError } from "./validity-judge.ts";

export interface SubscriptionWork {
  readonly gate: SeatProcessGate;
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly schedule: (deadline: number, callback: () => void) => () => void;
  readonly executeUntil: number;
  readonly drainUntil: number;
  readonly launchUntil: (launchesLeft: number) => number;
  readonly endStart?: () => void;
  readonly unverifiedDrain: (path?: string) => void;
  readonly executionFinished?: () => void;
  readonly onProbe?: (reading: { probe: "version" | "auth"; exitCode: number | null; elapsedMs: number }) => void;
  /** Called as each qualification or score phase starts, for per-phase timing. */
  readonly onPhase?: (phase: string) => void;
  readonly readProcessRows?: import("./review-admission/calibration-processes.ts").ReviewProcessRows;
}

export const unavailable = () => new Error("Subscription judge seat could not be qualified");
export const refused = (label: string) => `Subscription judge output was invalid: ${label}`;
export const childFailed = "Subscription judge child failed";
const probeFailed = "Subscription judge probe failed";

/** A reason a seat's reader wrote. It can name an event's type and subtype; no other child text leaves through it. */
export class ScoreRefusal extends Error {
  readonly label: string;
  constructor(label: string, options?: ErrorOptions) {
    super(label, options);
    this.label = label;
  }
}
export const complete = (text: string) => ({ status: "reviewed", text, usage: null }) as const;

export function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function parseUniqueObject(line: string): Record<string, unknown> {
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

export function captureProbe(observe: (code: number | null) => void): CliSeatCapture {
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

/** The whole output of one probe, up to a byte limit. */
export function captureOutput(limit: number, observe: (code: number | null) => void): CliSeatCapture {
  const stdout: Buffer[] = [];
  return {
    buffers: { limit, stdout: chunk => stdout.push(chunk), stderr() {} },
    record() {},
    finish({ code }) {
      observe(code);
      return code === 0 ? complete(Buffer.concat(stdout).toString("utf8"))
        : { status: "unavailable", reason: probeFailed };
    },
  };
}

type EvidenceProcess = (options: ReviewPreparation, signal: AbortSignal) => Promise<Buffer>;
export type QualifiedRound<Result> = (score: (prompt: string) => Promise<string>, signal: AbortSignal, prepare: EvidenceProcess,
  checkScore: (launches: number) => void, makeScratch: (prefix: string) => string) => Promise<Result>;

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

export function nativeFile(path: string, uid: number): void {
  if (!isAbsolute(path) || realpathSync.native(path) !== path) throw unavailable();
  verifyCredentialAncestors(dirname(path));
  const info = lstatSync(path);
  if (!info.isFile() || (info.uid !== uid && info.uid !== 0) || (info.mode & 0o022) !== 0) throw unavailable();
}

/** An update moves Claude Code's link, so the link's folder is held to the same rule as the binary's. */
export function resolveNativeCommand(path: string): string {
  if (!isAbsolute(path)) throw unavailable();
  verifyCredentialAncestors(dirname(path));
  return realpathSync.native(path);
}

export function requireNativeBinary(path: string): void {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const header = Buffer.alloc(4);
    if (readSync(descriptor, header) !== header.length ||
      !(process.platform === "darwin" ? [0xcffaedfe, 0xcafebabe, 0xcafebabf] : [0x7f454c46]).includes(header.readUInt32BE())) throw unavailable();
  } finally { closeSync(descriptor); }
}

/** A failed probe keeps the generic error; every other reason is a fixed text that may reach the caller. */
function launchFailure(outcome: SeatOutcome, scoring: boolean): Error {
  if (!("reason" in outcome) || outcome.reason === probeFailed) return unavailable();
  if (outcome.status === "no_output" || outcome.status === "truncated") {
    return scoring ? new InvalidScorerOutputError(outcome.reason) : unavailable();
  }
  return outcome.status === "unavailable" ? new JudgeSeatFailure("transport_failed", outcome.reason) : unavailable();
}

type SeatLaunch = (args: string[], capture: CliSeatCapture, input?: string) => Promise<string>;

/** What one seat brings to the shared launch loop. */
export type LaunchedSeat = Readonly<{
  command: string;
  prefix: readonly string[];
  /** Runs before every launch; throws when the machine or the program changed. */
  check(): void;
  /** Builds the children's environment inside the round's scratch folder. */
  env(cwdPath: string): NodeJS.ProcessEnv;
  /** Runs the two probes and returns how one finding is scored. */
  qualify(launch: SeatLaunch, cwdPath: string): Promise<(prompt: string) => Promise<string>>;
}>;

export function runSeatRound<Result>(work: SubscriptionWork, scores: number, seat: LaunchedSeat,
  scoreRound: QualifiedRound<Result>): Promise<Result> {
  requireSubscriptionTime(work, scores + 2);
  let remaining = scores + 2;
  const supervisor = superviseJudgeSeat(seat.prefix.length ? { ...work, scratchCleanupFailed: work.unverifiedDrain } : work, () => remaining);
  const round = async () => {
    const scratch = supervisor.makeScratch("cairn-judge-");
    const cwdPath = realpathSync(scratch);
    const directory = lstatSync(cwdPath, { bigint: true });
    const env = seat.env(cwdPath);
    function checkLaunch(): void {
      seat.check();
      const cwd = lstatSync(cwdPath, { bigint: true });
      if (cwd.ino !== directory.ino || cwd.dev !== directory.dev || cwd.uid !== directory.uid || cwd.mode !== directory.mode) throw unavailable();
    }

    const launch: SeatLaunch = async (args, capture, input) => {
      // Only a score has input.
      if (input !== undefined) work.endStart?.();
      const result = await supervisor.run({ command: seat.command, args: [...seat.prefix, ...args], env, cwd: cwdPath,
        readProcessRows: work.readProcessRows, ...(input === undefined ? {} : { input }) }, capture, remaining,
        input === undefined ? "preparation" : "seat", supervisor.signal, checkLaunch);
      if (result.status !== "reviewed") throw launchFailure(result, input !== undefined);
      remaining--;
      return result.text;
    };
    const score = await seat.qualify(launch, cwdPath);
    supervisor.checkScore(scores);
    return scoreRound(score, supervisor.signal,
      (options, signal) => runEvidenceProcess(supervisor, scores + 1, options, signal, work.readProcessRows), supervisor.checkScore, supervisor.makeScratch);
  };
  // A round that never scores has ended its start too.
  return supervisor.finish(() => round().finally(() => work.endStart?.()));
}
