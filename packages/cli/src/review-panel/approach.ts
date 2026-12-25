import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  apiStageBudgetMs, approachAnswerLimit, approachBriefLimit, approachLauncher, approachSeats, approachVerdict, createApproachView, launchApproachSeat, refusePausedSeats, setViewDirectories,
  type ApproachAnswer, type ApproachRepository, type ApproachRound, type ApproachSeat, type ApproachView, type ReviewAdmission, type ReviewRequestResult,
  type SeatProcessGate, type SeatProviderRoute,
} from "@cairn/critic-harness";
import { requestIdOption } from "./options.ts";
import { roundStopReason } from "./round-stop.ts";
import { atomicWriteReviewText, ensureReviewRunDirectory, finishReviewRunManifest,
  parseReviewRunManifest, writeReviewRunManifest, type ReviewRunManifest } from "./run-state.ts";

export const APPROACH_USAGE = "usage: cairn review-panel --mode approach --request-id <id> --prompt-file <file> --ticket <key> --round <R1|R2|R3> --include <seats> [--repo <path> --commit <full-sha>] [--timeout-ms <ms>]";
const artifactLimit = approachAnswerLimit + 4_096;
type Routes = Readonly<Record<SeatProviderRoute["kind"], SeatProviderRoute | undefined>>;

export interface ApproachOptions {
  mode: "approach";
  requestId: string;
  promptFile: string;
  ticket: string;
  round: ApproachRound;
  seats: readonly ApproachSeat[];
  timeoutMs: number;
  repository?: ApproachRepository;
}

export function parseApproachOptions(args: string[]): ApproachOptions | "help" {
  const { values } = parseArgs({ args, options: {
    mode: { type: "string" }, "request-id": { type: "string" }, "prompt-file": { type: "string" },
    ticket: { type: "string" }, round: { type: "string" }, include: { type: "string", multiple: true },
    "timeout-ms": { type: "string" }, repo: { type: "string" }, commit: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.mode !== "approach") throw new Error("Expected --mode approach");
  if (values.help) return "help";
  const requestId = requestIdOption(values["request-id"]);
  if (!values["prompt-file"]?.trim()) throw new Error("--prompt-file is required");
  const ticket = values.ticket;
  const round = values.round;
  if (!ticket || !/^[a-z0-9][a-z0-9._-]{0,79}$/iu.test(ticket)) throw new Error("Invalid --ticket");
  if (round !== "R1" && round !== "R2" && round !== "R3") throw new Error("--round must be R1, R2, or R3");
  const ids = values.include?.flatMap(value => value.split(",").map(id => id.trim())) ?? [];
  refusePausedSeats(ids);
  const seats = approachSeats.filter(seat => ids.includes(seat.id));
  if (!seats.length || seats.length !== ids.length) throw new Error("--include requires unique approach seat IDs");
  if (ids.includes("claude-opus") && ids.includes("claude-fable")) throw new Error("Choose one Claude seat");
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
    if (seats.every(seat => seat.kind === "direct" || seat.kind === "gateway")) throw new Error("Repository evidence needs a CLI seat");
    repository = { path: resolve(repo), commit };
  }
  return { mode: "approach", requestId, promptFile: resolve(values["prompt-file"]), ticket, round, seats, timeoutMs,
    ...(repository && { repository }) };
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

export async function prepareApproach(options: ApproachOptions, routes: Routes, briefHash: string, root: string): Promise<{
  cwd: string;
  repository?: ApproachRepository;
  excluded: string[];
  entries: { seat: ApproachSeat; route: SeatProviderRoute | undefined; launcher: Awaited<ReturnType<typeof approachLauncher>> }[];
  key: string;
  fingerprint: string;
}> {
  const cwd = realpathSync.native(process.cwd());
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
    const route = seat.kind === "direct" || seat.kind === "gateway" ? routes[seat.kind] : undefined;
    const launcher = await approachLauncher(seat, cwd, excluded);
    return { seat, route, launcher };
  }));
  const workload = entries.map(({ seat, route, launcher }) => [seat, route?.baseUrl ?? null, launcher]);
  const key = `approach-panel-v1:${digest(JSON.stringify(workload))}`;
  const requested = entries.map(({ seat, route }) => [seat, route?.baseUrl ?? null]);
  const fingerprint = digest(JSON.stringify(["review-panel-request-v1", "approach", requested, options.ticket,
    options.round, options.timeoutMs, root, briefHash, process.env.CODEX_HOME ?? null,
    ...(options.repository ? [options.repository.path, options.repository.commit] : [])]));
  return { cwd, entries, key, fingerprint, excluded, ...(repository && { repository }) };
}

function startRun(root: string, manifest: ReviewRunManifest): string {
  ensureReviewRunDirectory(root);
  const runDir = join(root, manifest.runId);
  if (lstatSync(runDir, { throwIfNoEntry: false })) throw new Error("Approach run directory already exists");
  const temporary = mkdtempSync(join(dirname(root), ".approach-run-"));
  try {
    writeReviewRunManifest(temporary, manifest);
    renameSync(temporary, runDir);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
  return runDir;
}

function flushDirectory(path: string): void {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

interface Artifact {
  seatId: string;
  path: string;
  bytes: number;
  sha256: string;
}

function persistSeat(runDir: string, seat: typeof approachSeats[number], answer: ApproachAnswer, round: ApproachRound) {
  const { exitCode, text, reason, reasoningTokens } = answer;
  const observedModel = answer.observedModel ?? null;
  const verdict = exitCode === 0 && text ? approachVerdict(text, round) ?? null : null;
  const api = seat.kind === "direct" || seat.kind === "gateway";
  const autonomy = api ? "none (api transport)" : answer.repoAccess ? "read-only committed view" : "isolated workspace; tools disabled";
  const body = [
    `SEAT: ${seat.id}`, `REQUESTED_MODEL: ${seat.model}`, `REQUESTED_EFFORT: ${seat.effort}`,
    `OBSERVED_MODEL: ${observedModel ?? "unobserved"}`,
    `OBSERVED_EFFORT: ${reasoningTokens === undefined ? "unobserved" : `reasoning_tokens=${reasoningTokens}`}`,
    `PROVIDER: ${api ? "unreported (provider does not send this field)" : seat.kind + " CLI"}`,
    `AUTONOMY_PIN: ${autonomy}`,
    `BILLING_PATH: ${seat.billing}`, `REPO_ACCESS: ${answer.repoAccess ?? "none"}`, "",
    ...(text ? [text, ""] : []),
    ...(exitCode !== 0 ? [`SEAT_STATUS: ${exitCode === 4 ? "INCOMPLETE" : "UNAVAILABLE"} ${reason}`] : []),
  ].join("\n").trimEnd() + "\n";
  const path = join(runDir, `${seat.id}.md`);
  atomicWriteReviewText(path, body, true);
  const artifact: Artifact = { seatId: seat.id, path, bytes: Buffer.byteLength(body), sha256: digest(body) };
  return { ...artifact, exitCode, model: seat.model, observedModel, verdict: verdict?.slice(0, 512) ?? null,
    ...(verdict && verdict.length > 512 && { verdictTruncated: true }), ...(reason && { reason }),
    ...(answer.repoAccess && { commit: answer.repoAccess }) };
}

export function verifyApproachReplay(result: ReviewRequestResult, root: string, options: ApproachOptions): void {
  if (!result.stdout) return;
  const runDir = join(root, options.requestId);
  const receipt = JSON.parse(result.stdout) as { version: number; mode: string; runId: string; manifestPath: string; seats: Artifact[] };
  if (!lstatSync(runDir, { throwIfNoEntry: false })?.isDirectory()) throw new Error("Invalid approach run directory");
  const manifestPath = join(runDir, "run.json");
  const manifest = parseReviewRunManifest(boundedFile(manifestPath, 4_096).toString("utf8"));
  if (manifest.kind !== "ok" || manifest.manifest.mode !== "approach"
    || manifest.manifest.runId !== options.requestId || manifest.manifest.ticket !== options.ticket
    || manifest.manifest.round !== options.round || manifest.manifest.commit !== options.repository?.commit || !manifest.manifest.status
    || receipt.version !== 1 || receipt.mode !== "approach" || receipt.runId !== options.requestId
    || receipt.manifestPath !== manifestPath || receipt.seats.length !== options.seats.length) {
    throw new Error("Recorded approach artifacts could not be verified");
  }
  for (const [index, seat] of options.seats.entries()) {
    const artifact = receipt.seats[index];
    const path = join(runDir, `${seat.id}.md`);
    if (artifact?.seatId !== seat.id || artifact.path !== path) throw new Error("Invalid approach artifact path");
    const bytes = boundedFile(path, artifactLimit);
    if (bytes.length !== artifact.bytes || digest(bytes) !== artifact.sha256) throw new Error("Recorded approach artifact changed");
  }
}

/** Each seat's admission gate, and the end of the round's start phase once every seat has launched or ended. */
function approachGates(options: ApproachOptions, admission: ReviewAdmission, signal: AbortSignal,
  unverifiedDrain: () => void, refused: (seat: string, error: unknown) => void) {
  const runId = options.requestId;
  let gateFailed = false;
  let seatStarted = false;
  const starting = new Set<string>(options.seats.map(seat => seat.id));
  const seatStartedOrFailed = (id: string) => {
    if (!starting.delete(id) || starting.size > 0) return;
    try { admission.endBurst(runId); }
    catch (error) { process.stderr.write(`Review startup remains reserved: ${error instanceof Error ? error.message : "unknown error"}\n`); }
  };
  const forSeat = (seat: string): SeatProcessGate => (start, role = "seat") => {
    let admitted = false;
    return admission.launch(runId, signal, record => {
      admitted = true;
      if (role !== "seat") return start(record);
      return start(Object.assign((pid: number | undefined, holder?: string | null) => {
        record(pid, holder);
        if (pid === undefined) return;
        seatStarted = true;
        seatStartedOrFailed(seat);
      }, { ended: record.ended }));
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
  return { forSeat, seatStartedOrFailed, failure };
}

export async function runReservedApproach(options: ApproachOptions, prompt: string, root: string,
  prepared: Awaited<ReturnType<typeof prepareApproach>>, admission: ReviewAdmission, signal: AbortSignal,
  unverifiedDrain: () => void, refused: (seat: string, error: unknown) => void): Promise<ReviewRequestResult> {
  const runId = options.requestId;
  const manifest: ReviewRunManifest = {
    mode: "approach", runId, ticket: options.ticket, round: options.round, promptFile: basename(options.promptFile),
    ...(options.repository && { commit: options.repository.commit }),
    pid: process.pid, startedAt: new Date().toISOString(), selectedSeatIds: options.seats.map(seat => seat.id),
    expectedSeats: options.seats.length,
  };
  let runDir: string | undefined;
  let view: ApproachView | undefined;
  let scratch: string | undefined;
  const started = performance.now();
  let settled = 0;
  let drained = true;
  let completedReviews: number | undefined;
  const noteUnverifiedDrain = () => { drained = false; unverifiedDrain(); };
  const gates = approachGates(options, admission, signal, noteUnverifiedDrain, refused);
  const progress = setInterval(() => process.stderr.write(
    `Approach panel: ${settled}/${options.seats.length} seats settled, ${Math.floor((performance.now() - started) / 1000)}s elapsed\n`), 2_000).unref();
  try {
    if (options.repository) {
      if (!prepared.repository) throw new Error("Could not open the requested repository");
      scratch = mkdtempSync(join(realpathSync.native("/tmp"), "cairn-approach-view-"));
      const prepare: SeatProcessGate = start => admission.launch(runId, signal, start, "preparation");
      try { view = await createApproachView(prepared.repository, scratch, signal, prepare, noteUnverifiedDrain, prepared.cwd); }
      catch { throw new Error("Could not prepare the requested repository commit"); }
    }
    const publishedDir = startRun(root, manifest);
    runDir = publishedDir;
    completedReviews = undefined;
    const answers = await Promise.all(prepared.entries.map(async entry => {
      const gate = gates.forSeat(entry.seat.id);
      const answer = await launchApproachSeat({ ...entry, cwd: prepared.cwd, prompt, round: options.round,
        signal, processGate: gate, preparationGate: gate, unverifiedDrain: noteUnverifiedDrain, view, excluded: prepared.excluded })
        .finally(() => gates.seatStartedOrFailed(entry.seat.id));
      settled += 1;
      return answer;
    }));
    // A seat exits 0 only when its answer carries the round's verdict.
    const answered = answers.filter(answer => answer?.exitCode === 0).length;
    completedReviews = answered === 0 && !drained ? undefined : answered;
    const seats = prepared.entries.map(({ seat }, index) => persistSeat(publishedDir, seat, answers[index]!, options.round));
    const refusal = gates.failure();
    if (refusal !== undefined) throw new Error(refusal);
    const exitCode = signal.aborted || !drained ? 2 : 0;
    finishReviewRunManifest(runDir, manifest, exitCode === 0 ? "completed" : "failed", undefined, completedReviews);
    flushDirectory(runDir);
    flushDirectory(root);
    return { exitCode, stdout: JSON.stringify({ version: 1, mode: "approach", runId, ticket: options.ticket,
      round: options.round, manifestPath: join(runDir, "run.json"), seats }), stderr: "" };
  } catch (error) {
    if (runDir) finishReviewRunManifest(runDir, manifest, "failed", undefined, completedReviews);
    throw error;
  } finally {
    clearInterval(progress);
    if (scratch && drained) {
      try { setViewDirectories(join(scratch, "committed-view"), 0o700); }
      catch { process.emitWarning("Could not unlock approach repository view"); }
      try { rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }); }
      catch { process.emitWarning("Could not remove approach repository view"); }
    }
  }
}
