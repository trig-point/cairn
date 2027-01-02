import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  apiStageBudgetMs, approachAnswerLimit, approachBriefLimit, approachLauncher, approachRequirements, approachVerdict, createApproachView, launchApproachSeat, refusePausedSeats, REVIEW_SEAT_SCRATCH_PREFIX, separateSeatRoots, setViewDirectories,
  type ApproachAnswer, type ApproachRepository, type ApproachRound, type ApproachSeat, type ApproachView, type ReviewAdmission, type ReviewRequestResult,
  type SeatProcessGate, type SeatProviderRoute,
} from "@cairn/critic-harness";
import type { ReviewSettingsUsed } from "@cairn/contract";
import type { ResolvedApproachRow } from "./settings.ts";
import type { ReviewHistoryOperation } from "@cairn/contract/fleet";
import { APPROACH_RUN_STAGING_PREFIX, REVIEW_NO_CHECKOUT_DIRECTORY } from "@cairn/contract/host-state-list";
import { approachTickets, type ApproachRecord } from "@cairn/contract/review-history-tools";
import { APPROACH_WORDS } from "@cairn/contract/tracked-work";
import { requestIdOption } from "./options.ts";
import { roundStopReason, timedOut } from "./round-stop.ts";
import { openSeatLogins, usesClaude, usesCodex, type SeatLogin, type SeatLogins } from "@cairn/connector/review-seat-login";
import { atomicWriteReviewText, ensureReviewRunDirectory, finishReviewRunManifest,
  parseReviewRunManifest, writeReviewRunManifest, type ReviewRunManifest } from "./run-state.ts";
import { preparationGateFor, seatGateFor } from "./windows-gate.ts";

export const APPROACH_USAGE = "usage: cairn review-panel --mode approach --request-id <id> --prompt-file <file> --ticket <key[,key...]> --round <R1|R2|R3> --include <seats> [--list approach|crucible] [--asked <seats>] [--repo <path> --commit <full-sha>] [--timeout-ms <ms>]\n"
  + "Reviewers come from Settings: the approach list, or crucible with --list crucible. Without saved Settings the built-in list is used.\n"
  + "An R2 result is stored with its tickets, so R2 requires --asked: every seat the check asked, those of this run included.";
const artifactLimit = approachAnswerLimit + 4_096;
type Routes = Readonly<Record<SeatProviderRoute["kind"], SeatProviderRoute | undefined>>;

type ApproachList = "approach" | "crucible";
const approachMaxSeats = 20;
export const APPROACH_CALLER_PREFIX = "approach-caller-v1:";

/** What the caller asked for, before Settings resolves it to reviewers. */
export interface ApproachOptions {
  mode: "approach";
  requestId: string;
  promptFile: string;
  tickets: readonly string[];
  round: ApproachRound;
  list: ApproachList;
  includeIds: readonly string[];
  askedIds?: readonly string[];
  timeoutMs: number;
  repository?: ApproachRepository;
}

export interface ResolvedApproachOptions extends ApproachOptions {
  seats: readonly ApproachSeat[];
  /** Asked seats that this run does not hold; the stored check says they did not run. */
  notRun: readonly string[];
  settingsUsed: ReviewSettingsUsed;
}

const listed = (values: readonly string[] = []) => values.flatMap(value => value.split(",").map(entry => entry.trim()));

function askedIds(option: readonly string[] | undefined, ids: readonly string[], required: boolean): string[] | undefined {
  // A default would store one seat that ran alone as the whole check.
  if (required && option === undefined) throw new Error("--round R2 requires --asked: name every asked seat, those of this run included");
  if (option === undefined) return undefined;
  const asked = listed(option);
  if (ids.some(id => !asked.includes(id)) || new Set(asked).size !== asked.length || asked.some(id => id === "")) {
    throw new Error("--asked requires unique approach seat IDs, the --include seats among them");
  }
  return asked;
}

/** The reviewers Settings chose for this request, or why none can start. */
export function resolveApproachSeats(options: ApproachOptions, roster: readonly ResolvedApproachRow[]): { seats: readonly ApproachSeat[]; notRun: readonly string[] } {
  const byId = new Map(roster.map(row => [row.seat.id, row]));
  const known = roster.map(row => row.seat.id).join(", ");
  for (const id of options.includeIds) {
    const row = byId.get(id);
    if (row === undefined) throw new Error(`Unknown approach seat in --include: ${id}. Approach seats: ${known}`);
    if (row.selection === "off") throw new Error(`Approach seat ${id} is off`);
  }
  const seats = roster.filter(row => options.includeIds.includes(row.seat.id)).map(row => row.seat);
  if (seats.length > approachMaxSeats) throw new Error(`An approach check can run at most ${approachMaxSeats} reviewers (selected ${seats.length})`);
  if (options.includeIds.includes("claude-opus") && options.includeIds.includes("claude-fable")) throw new Error("Choose one Claude seat");
  const asked = options.askedIds ?? options.includeIds;
  const unknownAsked = asked.find(id => !byId.has(id));
  if (unknownAsked !== undefined) throw new Error(`Unknown approach seat in --asked: ${unknownAsked}. Approach seats: ${known}`);
  if (options.repository && seats.every(seat => seat.kind === "gateway" || seat.kind === "gemini")) throw new Error("Repository evidence needs a CLI seat");
  return { seats, notRun: asked.filter(id => !options.includeIds.includes(id)).sort() };
}

/** Compared on a repeat: what the caller asked for, never the reviewers or sign-in Settings resolved. */
export function approachCallerFingerprint(options: ApproachOptions, briefHash: string, root: string): string {
  return APPROACH_CALLER_PREFIX + digest(JSON.stringify(["approach-caller-v1", options.list,
    [...options.includeIds].sort(), options.askedIds === undefined ? null : [...options.askedIds].sort(),
    options.tickets.join(","), options.round, options.timeoutMs, root, briefHash,
    ...(options.repository ? [options.repository.path, options.repository.commit] : [])]));
}

/** `stored` is false for an isolated run, whose result never reaches the review store. */
export function parseApproachOptions(args: string[], stored = true): ApproachOptions | "help" {
  const { values } = parseArgs({ args, options: {
    mode: { type: "string" }, "request-id": { type: "string" }, "prompt-file": { type: "string" },
    ticket: { type: "string", multiple: true }, round: { type: "string" }, include: { type: "string", multiple: true },
    list: { type: "string" }, asked: { type: "string", multiple: true }, "timeout-ms": { type: "string" }, repo: { type: "string" }, commit: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.mode !== "approach") throw new Error("Expected --mode approach");
  if (values.help) return "help";
  const requestId = requestIdOption(values["request-id"]);
  if (!values["prompt-file"]?.trim()) throw new Error("--prompt-file is required");
  const round = values.round;
  const tickets = approachTickets.safeParse(listed(values.ticket));
  if (!tickets.success) throw new Error(`Invalid --ticket: ${tickets.error.issues[0]!.message}`);
  if (round !== "R1" && round !== "R2" && round !== "R3") throw new Error("--round must be R1, R2, or R3");
  const list = values.list ?? "approach";
  if (list !== "approach" && list !== "crucible") throw new Error("--list must be approach or crucible");
  const ids = listed(values.include);
  if (!ids.length || ids.some(id => id === "") || new Set(ids).size !== ids.length) throw new Error("--include requires unique approach seat IDs");
  refusePausedSeats(ids);
  const asked = askedIds(values.asked, ids, stored && round === "R2");
  const timeout = values["timeout-ms"];
  const timeoutMs = timeout === undefined ? apiStageBudgetMs : Number(timeout);
  if (timeout !== undefined && (!/^\d+$/u.test(timeout) || timeoutMs < 1 || timeoutMs > apiStageBudgetMs)) {
    throw new Error(`--timeout-ms must be between 1 and ${apiStageBudgetMs}`);
  }
  const { repo, commit } = values;
  let repository: ApproachRepository | undefined;
  if (repo !== undefined || commit !== undefined) {
    if (!repo?.trim() || !commit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit)) {
      throw new Error("Pair --repo with a full --commit SHA");
    }
    repository = { path: resolve(repo), commit };
  }
  return { mode: "approach", requestId, promptFile: resolve(values["prompt-file"]), tickets: tickets.data, round, list, includeIds: ids,
    ...(asked !== undefined && { askedIds: asked }), timeoutMs, ...(repository && { repository }) };
}

function digest(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function boundedFile(path: string, limit: number, follow = false): Buffer {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (follow ? 0 : constants.O_NOFOLLOW));
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size > limit) throw new Error("File exceeds its allowed size or type");
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(descriptor, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== info.size || fstatSync(descriptor).size !== info.size) {
      throw new Error("File changed while being read");
    }
    return bytes.subarray(0, offset);
  } finally { closeSync(descriptor); }
}

export function readApproachBrief(file: string) {
  const bytes = boundedFile(file, approachBriefLimit, true);
  const prompt = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (!prompt.trim()) throw new Error("Approach brief is empty");
  return { prompt, digest: digest(bytes) };
}

export async function prepareApproach(options: ResolvedApproachOptions, routes: Routes, root: string, login: SeatLogin): Promise<{
  cwd: string;
  repository?: ApproachRepository;
  excluded: string[];
  entries: { seat: ApproachSeat; route: SeatProviderRoute | undefined; launcher: Awaited<ReturnType<typeof approachLauncher>> }[];
  key: string;
  login: SeatLogin;
}> {
  // Without a repository no checkout is read, so an empty folder of our own stands in for one.
  const empty = join(dirname(root), REVIEW_NO_CHECKOUT_DIRECTORY);
  if (!options.repository) mkdirSync(empty, { recursive: true, mode: 0o700 });
  const cwd = realpathSync.native(options.repository ? process.cwd() : empty);
  let repository: ApproachRepository | undefined;
  const excluded = options.repository ? [options.repository.path] : [];
  if (options.repository) {
    try {
      repository = { ...options.repository, path: realpathSync.native(options.repository.path) };
      if (repository.path !== options.repository.path) excluded.push(repository.path);
    } catch {
      // Accepted requests can replay after the checkout moves.
    }
  }
  const entries = await Promise.all(options.seats.map(async seat => {
    const route = seat.kind === "gateway" ? routes.gateway : undefined;
    const launcher = await approachLauncher(seat, cwd, excluded);
    return { seat, route, launcher };
  }));
  const workload = entries.map(({ seat, route, launcher }) => [seat, route?.baseUrl ?? null, launcher]);
  // "own" adds nothing, so a round stored without a sign-in choice keeps its key.
  const key = `approach-panel-v1:${digest(JSON.stringify(login.kind === "own" ? workload : [...workload, login.kind]))}`;
  return { cwd, entries, key, excluded, login, ...(repository && { repository }) };
}

function startRun(root: string, manifest: ReviewRunManifest): string {
  ensureReviewRunDirectory(root);
  const runDir = join(root, manifest.runId);
  if (lstatSync(runDir, { throwIfNoEntry: false })) throw new Error("Approach run directory already exists");
  const temporary = mkdtempSync(join(dirname(root), APPROACH_RUN_STAGING_PREFIX));
  try {
    writeReviewRunManifest(temporary, manifest);
    renameSync(temporary, runDir);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
  return runDir;
}

function flushDirectory(path: string): void {
  // Windows cannot flush a directory.
  if (process.platform === "win32") return;
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

interface Artifact {
  seatId: string;
  path: string;
  bytes: number;
  sha256: string;
}

/** Which sign-in the reviewer was given, never whose; a refused one was given none. */
function billingPath(seat: ApproachSeat, login: SeatLogin, refused: boolean): string {
  if (refused) return "none";
  return login.kind === "pool" && (usesClaude(seat) || usesCodex(seat)) ? `${seat.billing}, gateway shared accounts` : seat.billing;
}

function persistSeat(runDir: string, seat: ApproachSeat, answer: ApproachAnswer & { timedOut?: boolean; refused?: boolean },
  round: ApproachRound, login: SeatLogin) {
  const { exitCode, text, reason, reasoningTokens } = answer;
  const observedModel = answer.observedModel ?? null;
  const verdict = exitCode === 0 && text ? approachVerdict(text, round) ?? null : null;
  const api = seat.kind === "gateway" || seat.kind === "gemini";
  const autonomy = answer.repoAccess ? "read-only committed view" : api ? "none (api transport)" : "isolated workspace; tools disabled";
  const body = [
    `SEAT: ${seat.id}`, `REQUESTED_MODEL: ${seat.model}`, `REQUESTED_EFFORT: ${seat.effort}`,
    `OBSERVED_MODEL: ${observedModel ?? "unobserved"}`,
    `OBSERVED_EFFORT: ${reasoningTokens === undefined ? "unobserved" : `reasoning_tokens=${reasoningTokens}`}`,
    `PROVIDER: ${api ? "unreported (provider does not send this field)" : seat.kind + " CLI"}`,
    `AUTONOMY_PIN: ${autonomy}`,
    `BILLING_PATH: ${billingPath(seat, login, answer.refused === true)}`, `REPO_ACCESS: ${answer.repoAccess ?? "none"}`, "",
    ...(text ? [text, ""] : []),
    ...(exitCode !== 0 ? [`SEAT_STATUS: ${exitCode === 4 ? "INCOMPLETE" : "UNAVAILABLE"} ${reason}`] : []),
  ].join("\n").trimEnd() + "\n";
  const path = join(runDir, `${seat.id}.md`);
  atomicWriteReviewText(path, body, true);
  const artifact: Artifact = { seatId: seat.id, path, bytes: Buffer.byteLength(body), sha256: digest(body) };
  // Kept in the receipt, so a replay never adds a count to a run that finished without one.
  const requirements = round === "R2" && text && verdict === "APPROVE WITH REQUIREMENTS" ? approachRequirements(text) : undefined;
  return { ...artifact, ...(requirements !== undefined && { requirements }), exitCode, model: seat.model, observedModel, verdict: verdict?.slice(0, 512) ?? null,
    ...(verdict && verdict.length > 512 && { verdictTruncated: true }), ...(reason && { reason }), ...(answer.timedOut && { timedOut: true }),
    ...(answer.cannotRunHere && { notRun: true }),
    ...(answer.repoAccess && { commit: answer.repoAccess }) };
}

/** Checks a finished run's artifacts against its printed result, and returns the write that stores it: none for R1 and R3. */
export function readApproachRun(result: ReviewRequestResult, root: string, options: ApproachOptions): ReviewHistoryOperation | undefined {
  if (!result.stdout) return undefined;
  const runDir = join(root, options.requestId);
  const receipt = JSON.parse(result.stdout) as { version: number; mode: string; runId: string; manifestPath: string;
    seats: (Artifact & Pick<ApproachAnswer, "exitCode"> & { verdict: string | null; requirements?: number | "not-numbered"; timedOut?: true; notRun?: true })[] };
  if (!lstatSync(runDir, { throwIfNoEntry: false })?.isDirectory()) throw new Error("Invalid approach run directory");
  const manifestPath = join(runDir, "run.json");
  const manifest = parseReviewRunManifest(boundedFile(manifestPath, 4_096).toString("utf8"));
  if (manifest.kind !== "ok" || manifest.manifest.mode !== "approach"
    || manifest.manifest.runId !== options.requestId || manifest.manifest.tickets.join(",") !== options.tickets.join(",")
    || manifest.manifest.round !== options.round || manifest.manifest.commit !== options.repository?.commit || !manifest.manifest.endedAt
    || receipt.version !== 1 || receipt.mode !== "approach" || receipt.runId !== options.requestId
    || receipt.manifestPath !== manifestPath || receipt.seats.length !== manifest.manifest.selectedSeatIds.length) {
    throw new Error("Recorded approach artifacts could not be verified");
  }
  for (const [index, seatId] of manifest.manifest.selectedSeatIds.entries()) {
    const artifact = receipt.seats[index];
    const path = join(runDir, `${seatId}.md`);
    if (artifact?.seatId !== seatId || artifact.path !== path) throw new Error("Invalid approach artifact path");
    const bytes = boundedFile(path, artifactLimit);
    if (bytes.length !== artifact.bytes || digest(bytes) !== artifact.sha256) throw new Error("Recorded approach artifact changed");
  }
  if (options.round !== "R2") return undefined;
  const asked = options.askedIds ?? manifest.manifest.selectedSeatIds;
  const notRun = asked.filter(id => !manifest.manifest.selectedSeatIds.includes(id)).sort();
  // The ID and the end time come from the finished run, so a repeat sends the same write.
  return { name: "approach_record", operationId: `approach-${digest(options.requestId)}`, arguments: {
    tickets: [...options.tickets], runId: options.requestId, round: options.round, endedAt: manifest.manifest.endedAt, complete: result.exitCode === 0,
    seats: [...receipt.seats.map(({ seatId, exitCode, verdict, requirements, timedOut, notRun }) => {
      const word = APPROACH_WORDS.find(known => verdict === known || !known.startsWith("APPROVE") && verdict?.startsWith(`${known} `));
      return word !== undefined ? { seatId, word, ...(requirements !== undefined && { requirements }) }
        : { seatId, noWord: notRun ? "not-run" as const : exitCode === 4 ? "no-verdict" as const : timedOut ? "time-limit" as const : "unavailable" as const };
    }), ...notRun.map(seatId => ({ seatId, noWord: "not-run" as const }))],
  } satisfies ApproachRecord };
}

const unprovenExit = (drained: boolean, signal: AbortSignal) =>
  drained ? "" : `Review round stopped: ${roundStopReason(signal) ?? "Seat exit unverified"}`;

function unpreparedView(signal: AbortSignal): Error {
  const stop = roundStopReason(signal);
  return new Error(`Could not prepare the requested repository commit${stop === undefined ? "" : `: ${stop}`}`);
}

/** Each seat's admission gate, and the end of the round's start phase once every seat has launched or ended. */
export function approachGates(options: { requestId: string; seats: readonly Pick<ApproachSeat, "id">[] }, admission: ReviewAdmission, signal: AbortSignal,
  unverifiedDrain: (words?: string) => void, refused: (seat: string, error: unknown) => void, deadline: number) {
  // On Windows each program of a review runs in a job, as in a pull request review.
  const windowsPreparation = process.platform === "win32" ? { deadline, unverifiedDrain } : undefined;
  const preparing = (gate: SeatProcessGate) => preparationGateFor(gate, windowsPreparation);
  const runId = options.requestId;
  let gateFailed = false;
  let seatStarted = false;
  const starting = new Set<string>(options.seats.map(seat => seat.id));
  const seatStartedOrFailed = (id: string) => {
    if (!starting.delete(id) || starting.size > 0) return;
    try { admission.endBurst(runId); }
    catch (error) { process.stderr.write(`Review startup remains reserved: ${error instanceof Error ? error.message : "unknown error"}\n`); }
  };
  const admittedFor = (seat: string): SeatProcessGate => (start, role = "seat") => {
    let admitted = false;
    return admission.launch(runId, signal, record => {
      admitted = true;
      if (role !== "seat") return start(record);
      return start((pid: number | undefined) => {
        record(pid);
        if (pid === undefined) return;
        seatStarted = true;
        seatStartedOrFailed(seat);
      });
    }, role, seat).catch((error: unknown) => {
      if (!admitted && !signal.aborted) {
        gateFailed = true;
        // Before any seat process there is no exit left to verify.
        if (seatStarted) unverifiedDrain();
        else refused(seat, error);
      }
      throw error;
    });
  };
  const failure = () => {
    if (!gateFailed) return undefined;
    const stop = roundStopReason(signal);
    return stop === undefined ? "Approach seat admission failed" : `Approach seat admission failed: ${stop}`;
  };
  const forSeat = (seat: string) => {
    const gate = admittedFor(seat);
    return { processGate: seatGateFor(gate), preparationGate: preparing(gate) };
  };
  return { forSeat, preparing, seatStartedOrFailed, failure };
}

export async function runReservedApproach(options: ResolvedApproachOptions, prompt: string, root: string,
  prepared: Awaited<ReturnType<typeof prepareApproach>>, admission: ReviewAdmission, signal: AbortSignal,
  unverifiedDrain: (words?: string) => void, refused: (seat: string, error: unknown) => void, deadline: number): Promise<ReviewRequestResult> {
  const runId = options.requestId;
  const manifest: ReviewRunManifest = {
    mode: "approach", runId, tickets: options.tickets, round: options.round, list: options.list, settingsUsed: options.settingsUsed, promptFile: basename(options.promptFile),
    ...(options.repository && { commit: options.repository.commit }),
    pid: process.pid, startedAt: new Date().toISOString(), selectedSeatIds: options.seats.map(seat => seat.id),
    expectedSeats: options.seats.length,
  };
  let runDir: string | undefined;
  let view: ApproachView | undefined;
  let scratch: string | undefined;
  let logins: SeatLogins | undefined;
  const started = performance.now();
  let settled = 0;
  let drained = true;
  let completedReviews: number | undefined;
  const noteUnverifiedDrain = (words?: string) => { drained = false; unverifiedDrain(words); };
  const gates = approachGates(options, admission, signal, noteUnverifiedDrain, refused, deadline);
  const progress = setInterval(() => process.stderr.write(
    `Approach panel: ${settled}/${options.seats.length} seats settled, ${Math.floor((performance.now() - started) / 1000)}s elapsed\n`), 2_000).unref();
  try {
    if (options.repository) {
      if (!prepared.repository) throw new Error("Could not open the requested repository");
      scratch = mkdtempSync(join(separateSeatRoots(prepared.repository.path).tempRoot, `${REVIEW_SEAT_SCRATCH_PREFIX}${process.pid}-`));
      const prepare = gates.preparing(start => admission.launch(runId, signal, start, "preparation"));
      try { view = await createApproachView(prepared.repository, scratch, signal, prepare, noteUnverifiedDrain, prepared.cwd); }
      catch { throw unpreparedView(signal); }
    }
    const publishedDir = startRun(root, manifest);
    runDir = publishedDir;
    completedReviews = undefined;
    // Opened after the view is built. A listener runs on this event loop, so nothing below may block it.
    const opened = openSeatLogins(prepared.login, options.seats, signal);
    logins = opened;
    const answers = await Promise.all(prepared.entries.map(async entry => {
      const launch = async (): Promise<ApproachAnswer & { refused?: true }> => {
        const { refusal, cannotRunHere, ...signIn } = await opened.for(entry.seat);
        // A refused reviewer never starts, so it cannot fall back to the machine's own sign-in.
        if (refusal !== undefined) return { exitCode: 3, reason: refusal, refused: true, ...(cannotRunHere && { cannotRunHere }) };
        return launchApproachSeat({ ...entry, ...signIn, cwd: prepared.cwd, prompt, round: options.round,
          signal, ...gates.forSeat(entry.seat.id), unverifiedDrain: noteUnverifiedDrain, view, excluded: prepared.excluded, deadline });
      };
      const answer = await launch().finally(() => gates.seatStartedOrFailed(entry.seat.id));
      settled += 1;
      return { ...answer, timedOut: timedOut(signal) };
    }));
    // A seat exits 0 only when its answer carries the round's verdict.
    const answered = answers.filter(answer => answer?.exitCode === 0).length;
    completedReviews = answered === 0 && !drained ? undefined : answered;
    const seats = prepared.entries.map(({ seat }, index) => persistSeat(publishedDir, seat, answers[index]!, options.round, prepared.login));
    const refusal = gates.failure();
    if (refusal !== undefined) throw new Error(refusal);
    const exitCode = signal.aborted || !drained || answered === 0 ? 2 : 0;
    finishReviewRunManifest(runDir, manifest, exitCode === 0 ? "completed" : "failed", undefined, completedReviews);
    flushDirectory(runDir);
    flushDirectory(root);
    return { exitCode, stdout: JSON.stringify({ version: 1, mode: "approach", runId, tickets: options.tickets,
      round: options.round, manifestPath: join(runDir, "run.json"), seats }),
      stderr: unprovenExit(drained, signal) };
  } catch (error) {
    if (runDir) finishReviewRunManifest(runDir, manifest, "failed", undefined, completedReviews);
    throw error;
  } finally {
    clearInterval(progress);
    await logins?.release();
    if (scratch && drained) removeView(scratch);
  }
}

export function removeView(scratch: string): void {
  try { setViewDirectories(join(scratch, "committed-view"), 0o700); }
  catch { process.emitWarning("Could not unlock approach repository view"); }
  try { rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }); }
  catch { process.emitWarning("Could not remove approach repository view"); }
}
