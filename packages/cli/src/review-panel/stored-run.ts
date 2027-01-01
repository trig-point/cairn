import { createHash } from "node:crypto";
import { REVIEW_MODEL_SETTINGS_UNSET } from "@cairn/contract";
import { defaultReviewFastSeatIds } from "@cairn/critic-harness";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { MAX_REVIEW_HISTORY_FRAME_BYTES, type ReviewHistoryOperation } from "@cairn/contract/fleet";
import type { PanelRunWrite, PanelStopCode, PullRequestAgentRecord } from "@cairn/contract/review-history-tools";
import { REVIEW_SERVICE_VERSION } from "@cairn/review-store";
import { isRunStored, sendPanelRun, type PanelSend } from "../review-request.ts";
import type { PanelSeatResult } from "./panel-envelope.ts";
import type { ReviewRosterSettings } from "./settings.ts";
import { repositoryOf } from "./repository-of.ts";
import { atomicWriteReviewText, resolveReviewRunsRoot } from "./run-state.ts";

/** Leaves room in the frame for the request around the write. */
const PANEL_WRITE_LIMIT = MAX_REVIEW_HISTORY_FRAME_BYTES - 1024 * 1024;
/** One limit for this run and every waiting one, so a slow host delays a command only this long. */
export const DELIVERY_LIMIT_MILLISECONDS = 20_000;
// Not ending in ".json", so no run ID can name a waiting file like a set-aside one.
const REFUSED = ".json.refused";

// Beside review-runs, not inside it: `activate` stops at an unknown folder there.
const unsentRunsRoot = () => join(dirname(resolveReviewRunsRoot()), "review-unsent");

const warn = (line: string) => process.stderr.write(`cairn review-panel: ${line}\n`);
const words = (error: unknown) => error instanceof Error ? error.message : String(error);

export interface PanelRunFacts {
  readonly runId: string;
  readonly baseRemote: string;
  readonly targetBranch: string;
  readonly head: string;
  readonly base: string;
  readonly cleanBefore: boolean;
  readonly filesNotInPatch: readonly string[];
  readonly brief: string;
  readonly pullRequest?: Readonly<{ number: number; repository?: string | undefined }> | undefined;
  readonly pullRequestAgent?: PullRequestAgentRecord | undefined;
  readonly setUp: PanelRunWrite["setUp"];
  readonly setUpAt: string;
  readonly settings?: Pick<ReviewRosterSettings, "fastSeatIds" | "modelSettings"> | undefined;
  readonly panelChoice?: PanelRunWrite["panelChoice"];
  readonly seats: readonly { readonly askedModel: string; readonly askedEffort: string; readonly votes: boolean; readonly cannotRunHere: boolean; readonly result: PanelSeatResult }[];
}

export interface PanelRunEnd {
  readonly cleanAfter: boolean;
  readonly stopCode: PanelStopCode | null;
}

type Git = (...args: string[]) => Promise<string>;

export async function singleMergeBase(git: Git, base: string, head: string): Promise<string> {
  let bases: string[];
  try { bases = (await git("merge-base", "--all", base, head)).split("\n").filter(Boolean); }
  catch (error) { throw new Error("no merge base with the target branch", { cause: error }); }
  if (bases.length !== 1) throw new Error(`${bases.length} merge bases with the target branch`);
  return bases[0]!;
}

function storedSeat({ askedModel, askedEffort, votes, cannotRunHere, result }: PanelRunFacts["seats"][number]): PanelRunWrite["seats"][number] {
  const { outcome } = result;
  const observedModel = "observedModel" in outcome ? outcome.observedModel : undefined;
  return { seatId: result.seat.id, askedModel, askedEffort, ...(observedModel !== undefined && { observedModel }), cannotRunHere, votes,
    status: outcome.status, text: "text" in outcome ? outcome.text ?? "" : "", startedAt: result.startedAt, durationMs: result.durationMs,
    durationSource: result.durationSource, timedOut: result.timedOut, ...("reason" in outcome && outcome.reason && { reason: outcome.reason }),
    ...("usage" in outcome && outcome.usage && { usage: outcome.usage }) };
}

export const defaultReviewSettingsUsed = (readAt: string) =>
  ({ source: "default", revision: REVIEW_MODEL_SETTINGS_UNSET, readAt } satisfies PanelRunWrite["modelSettings"]);

/** Everything the store keeps that the run's end cannot change, read right after the last reviewer settled. */
export async function draftPanelRun(git: Git, facts: PanelRunFacts) {
  const { head, base, brief } = facts;
  const repository = await repositoryOf(git, facts.baseRemote);
  return {
    version: 1 as const, reviewServiceVersion: REVIEW_SERVICE_VERSION, runId: facts.runId, repository, commit: head,
    tree: await git("rev-parse", "--verify", "--end-of-options", `${head}^{tree}`),
    targetBranch: facts.targetBranch, targetCommit: base, mergeBase: await singleMergeBase(git, base, head),
    changedFiles: (await git("diff", "--name-only", "-z", "--no-renames", "--end-of-options", `${base}...${head}`, "--")).split("\0").filter(Boolean),
    filesNotInPatch: [...facts.filesNotInPatch], cleanBefore: facts.cleanBefore,
    brief: { text: brief, bytes: Buffer.byteLength(brief), sha256: createHash("sha256").update(brief).digest("hex") },
    seats: facts.seats.map(storedSeat),
    ...(facts.pullRequest && { pullRequest: { repository: facts.pullRequest.repository ?? repository, number: facts.pullRequest.number } }),
    ...facts.pullRequestAgent && { pullRequestAgent: facts.pullRequestAgent },
    setUp: facts.setUp, setUpAt: facts.setUpAt, enabledOnly: true as const,
    fastSeatIds: facts.settings?.fastSeatIds ?? defaultReviewFastSeatIds,
    modelSettings: facts.settings?.modelSettings ?? defaultReviewSettingsUsed(facts.setUpAt),
    ...(facts.panelChoice && { panelChoice: facts.panelChoice }),
  };
}

/** Which stop code a run that did not end well is stored with. */
export function panelStopCode(end: Readonly<{ endedWell: boolean; checkout: "changed" | "unread" | undefined;
  outOfTime: boolean; stopped: boolean; unwritten: boolean }>): PanelStopCode | null {
  if (end.endedWell) return null;
  if (end.checkout) return end.checkout === "unread" ? "checkout-unverified" : "checkout-changed";
  if (end.outOfTime) return "time-limit";
  if (end.stopped) return "stopped";
  return end.unwritten ? "results-not-written" : "failed";
}

/** Saves the only copy that is ever sent. A failure is said here and never changes the review's result. */
export function savePanelRun(draft: Awaited<ReturnType<typeof draftPanelRun>>, { cleanAfter, stopCode }: PanelRunEnd): void {
  try {
    const write: PanelRunWrite = { ...draft, cleanAfter, complete: stopCode === null, stopCode };
    // An answer is stored whole or not at all: a cut one could read as another verdict.
    if (Buffer.byteLength(JSON.stringify(write)) > PANEL_WRITE_LIMIT) throw new Error("the run is too large for one request");
    const operation = { name: "review_run_record", arguments: write,
      operationId: `panel-${createHash("sha256").update(write.runId).digest("hex")}` };
    mkdirSync(unsentRunsRoot(), { recursive: true, mode: 0o700 });
    atomicWriteReviewText(join(unsentRunsRoot(), `${write.runId}.json`), JSON.stringify(operation), true);
  } catch (error) { warn(`Run ${draft.runId} was not saved, so it cannot be stored: ${words(error)}`); }
}

/** Sends one saved run. A confirmed one is removed and a refused one is set aside, so it is not sent again. */
async function sendSaved(runId: string, send: PanelSend, signal: AbortSignal) {
  const path = join(unsentRunsRoot(), `${runId}.json`);
  const operation = JSON.parse(readFileSync(path, "utf8")) as ReviewHistoryOperation;
  // An older host refuses the version field outright; sending the same run without it still stores the run.
  const { reviewServiceVersion, ...withoutVersion } = operation.arguments as Record<string, unknown>;
  const stripped = { ...operation, arguments: withoutVersion } as ReviewHistoryOperation;
  let answer!: Awaited<ReturnType<typeof send>>;
  for (const attempt of [operation, stripped]) {
    answer = await send(attempt, signal);
    if (answer.kind !== "refused" || answer.code !== "BAD_INPUT" || reviewServiceVersion === undefined) break;
  }
  if (answer.kind === "stored") rmSync(path, { force: true });
  if (answer.kind === "refused") renameSync(path, join(unsentRunsRoot(), `${runId}${REFUSED}`));
  return answer;
}

function unsentRunIds(): string[] {
  try {
    return readdirSync(unsentRunsRoot()).filter(name => name.endsWith(".json") && !name.startsWith("."))
      .map(name => name.slice(0, -".json".length)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") warn(`Saved review runs could not be listed: ${words(error)}`);
    return [];
  }
}

/**
 * This run first, then the waiting ones, until the host cannot be reached or the time is up.
 * `kept`: this run is stored or waiting; undefined where no saved copy of it was found. `reached`: the host answered.
 */
export async function deliverPanelRuns(runId: string, send: PanelSend = sendPanelRun): Promise<{ kept: boolean | undefined; reached: boolean }> {
  const signal = AbortSignal.timeout(DELIVERY_LIMIT_MILLISECONDS);
  const saved = unsentRunIds();
  let kept: boolean | undefined;
  for (const id of [...saved.filter(id => id === runId), ...saved.filter(id => id !== runId)]) {
    try {
      const answer = await sendSaved(id, send, signal);
      if (id === runId) kept = answer.kind !== "refused";
      if (answer.kind === "refused") warn(`The review store refused run ${id}, so it is not sent again: ${answer.why}`);
      if (answer.kind !== "unreached") continue;
      warn(`Run ${id} is not stored yet: ${answer.why}\nStore it with: cairn review-panel store ${id}`);
      return { kept, reached: false };
    } catch (error) {
      // Another panel on this machine sent it first.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      if (id === runId) kept = true;
      warn(`Saved run ${id} could not be sent: ${words(error)}`);
    }
  }
  return { kept, reached: true };
}

/** Says how to record the findings, once the run is stored or waiting. The host is asked where no saved copy was found: an earlier call or another one may have sent it. */
export async function nameRecordCommand(runId: string, kept: boolean | undefined, isStored = isRunStored): Promise<boolean> {
  try {
    if (!(kept ?? await isStored(runId, AbortSignal.timeout(DELIVERY_LIMIT_MILLISECONDS)))) return true;
    process.stderr.write(`Record what you decided about the findings: cairn review-panel record ${runId} --file <path>\n` +
      "The file's form is in cairn review-panel --help.\n");
    return true;
  } catch (error) {
    warn(`It is not known whether run ${runId} is stored: ${words(error)}`);
    return false;
  }
}

/** Sends a run that is still waiting here, before its findings are recorded. A run without a saved copy is the host's to judge. */
export async function storeWaitingRun(runId: string, send: PanelSend): Promise<void> {
  if (existsSync(join(unsentRunsRoot(), `${runId}${REFUSED}`))) throw new Error(`The review store refused run ${runId}, so nothing was recorded`);
  if (!existsSync(join(unsentRunsRoot(), `${runId}.json`))) return;
  const answer = await sendSaved(runId, send, AbortSignal.timeout(DELIVERY_LIMIT_MILLISECONDS));
  if (answer.kind === "refused") throw new Error(`The review store refused run ${runId}, so nothing was recorded: ${answer.why}`);
  if (answer.kind === "unreached") throw new Error(`Run ${runId} is not confirmed as stored, so nothing was recorded: ${answer.why}`);
}

/** `cairn review-panel store <run-id>`: sends the saved write and needs nothing else. */
export async function storeSavedRun(args: readonly string[], output: (text: string) => void, send: PanelSend = sendPanelRun): Promise<number> {
  const [runId, ...rest] = args;
  if (rest.length || !runId || !/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(runId)) throw new Error("usage: cairn review-panel store <run-id>");
  if (existsSync(join(unsentRunsRoot(), `${runId}${REFUSED}`))) throw new Error(`The review store refused run ${runId}; it is not sent again`);
  if (!existsSync(join(unsentRunsRoot(), `${runId}.json`))) throw new Error(`No run ${runId} waits to be stored on this machine`);
  const answer = await sendSaved(runId, send, AbortSignal.timeout(DELIVERY_LIMIT_MILLISECONDS));
  if (answer.kind !== "stored") throw new Error(`Run ${runId} is not stored: ${answer.why}`);
  output(`Stored review run ${runId}`);
  return 0;
}
