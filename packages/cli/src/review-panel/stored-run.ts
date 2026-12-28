import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { GIT_RELAY_PATH } from "@cairn/connector";
import { normalizeRepositoryKey } from "@cairn/contract";
import { MAX_REVIEW_HISTORY_FRAME_BYTES, type ReviewHistoryOperation } from "@cairn/contract/fleet";
import type { PanelRunWrite, PanelStopCode } from "@cairn/contract/review-history-tools";
import { sendPanelRun, type PanelSend } from "../review-request.ts";
import type { PanelSeatResult } from "./panel-envelope.ts";
import { atomicWriteReviewText, resolveReviewRunsRoot } from "./run-state.ts";

/** Leaves room in the frame for the request around the write. */
export const PANEL_WRITE_LIMIT = MAX_REVIEW_HISTORY_FRAME_BYTES - 1024 * 1024;
/** One limit for this run and every waiting one, so a slow host delays a command only this long. */
const DELIVERY_LIMIT_MILLISECONDS = 20_000;
const REFUSED = ".refused.json";

// Beside review-runs, not inside it: `activate` stops at an unknown folder there.
export const unsentRunsRoot = () => join(dirname(resolveReviewRunsRoot()), "review-unsent");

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
  readonly seats: readonly { readonly askedModel: string; readonly votes: boolean; readonly cannotRunHere: boolean; readonly result: PanelSeatResult }[];
}

export interface PanelRunEnd {
  readonly cleanAfter: boolean;
  readonly stopCode: PanelStopCode | null;
}

type Git = (...args: string[]) => Promise<string>;

async function repositoryOf(git: Git, remote: string): Promise<string> {
  // `remote get-url` would give the relay's own address, so the configured one is read.
  const url = await git("config", "--default", "", "--get", `remote.${remote}.url`);
  const relayed = url.indexOf(GIT_RELAY_PATH);
  const key = normalizeRepositoryKey(relayed < 0 ? url : url.slice(relayed + GIT_RELAY_PATH.length));
  if (key === undefined) throw new Error(`remote ${remote} is not a GitHub repository`);
  return key;
}

async function singleMergeBase(git: Git, base: string, head: string): Promise<string> {
  let bases: string[];
  try { bases = (await git("merge-base", "--all", base, head)).split("\n").filter(Boolean); }
  catch (error) { throw new Error("no merge base with the target branch", { cause: error }); }
  if (bases.length !== 1) throw new Error(`${bases.length} merge bases with the target branch`);
  return bases[0]!;
}

function storedSeat({ askedModel, votes, cannotRunHere, result }: PanelRunFacts["seats"][number]): PanelRunWrite["seats"][number] {
  const { outcome } = result;
  const observedModel = "observedModel" in outcome ? outcome.observedModel : undefined;
  return { seatId: result.seat.id, askedModel, ...(observedModel !== undefined && { observedModel }), cannotRunHere, votes,
    status: outcome.status, text: "text" in outcome ? outcome.text ?? "" : "", startedAt: result.startedAt, durationMs: result.durationMs };
}

/** Everything the store keeps that the run's end cannot change, read right after the last reviewer settled. */
export async function draftPanelRun(git: Git, facts: PanelRunFacts) {
  const { head, base, brief } = facts;
  return {
    version: 1 as const, runId: facts.runId, repository: await repositoryOf(git, facts.baseRemote), commit: head,
    tree: await git("rev-parse", "--verify", "--end-of-options", `${head}^{tree}`),
    targetBranch: facts.targetBranch, targetCommit: base, mergeBase: await singleMergeBase(git, base, head),
    changedFiles: (await git("diff", "--name-only", "-z", "--no-renames", "--end-of-options", `${base}...${head}`, "--")).split("\0").filter(Boolean),
    filesNotInPatch: [...facts.filesNotInPatch], cleanBefore: facts.cleanBefore,
    brief: { text: brief, bytes: Buffer.byteLength(brief), sha256: createHash("sha256").update(brief).digest("hex") },
    seats: facts.seats.map(storedSeat),
  };
}

/** Cuts the middle of the longest answers until the write fits, keeping the end, where the verdict line is. */
export function fitPanelRun(write: PanelRunWrite, limit = PANEL_WRITE_LIMIT): PanelRunWrite {
  const seats = write.seats.map(seat => ({ ...seat }));
  const fitted = { ...write, seats };
  while (Buffer.byteLength(JSON.stringify(fitted)) > limit) {
    const longest = seats.reduce((first, second) => second.text.length > first.text.length ? second : first);
    if (longest.text.length < 1_024) throw new Error("the run is too large for one request");
    const kept = Math.floor(longest.text.length / 4);
    longest.text = `${longest.text.slice(0, kept).toWellFormed()}\n[cut]\n${longest.text.slice(-kept).toWellFormed()}`;
    longest.textCut = true;
  }
  return fitted;
}

/** Saves the only copy that is ever sent. A failure is said here and never changes the review's result. */
export function savePanelRun(draft: Awaited<ReturnType<typeof draftPanelRun>>, { cleanAfter, stopCode }: PanelRunEnd): void {
  try {
    const write = fitPanelRun({ ...draft, cleanAfter, complete: stopCode === null, stopCode });
    const operation = { name: "review_run_record", arguments: write,
      operationId: `panel-${createHash("sha256").update(write.runId).digest("hex")}` };
    mkdirSync(unsentRunsRoot(), { recursive: true, mode: 0o700 });
    atomicWriteReviewText(join(unsentRunsRoot(), `${write.runId}.json`), JSON.stringify(operation), true);
  } catch (error) { warn(`Run ${draft.runId} was not saved, so it cannot be stored: ${words(error)}`); }
}

/** Sends one saved run. A confirmed one is removed and a refused one is set aside, so it is not sent again. */
async function sendSaved(runId: string, send: PanelSend, signal: AbortSignal) {
  const path = join(unsentRunsRoot(), `${runId}.json`);
  const answer = await send(JSON.parse(readFileSync(path, "utf8")) as ReviewHistoryOperation, signal);
  if (answer.kind === "stored") rmSync(path, { force: true });
  if (answer.kind === "refused") renameSync(path, join(unsentRunsRoot(), `${runId}${REFUSED}`));
  return answer;
}

function unsentRunIds(): string[] {
  try {
    return readdirSync(unsentRunsRoot()).filter(name => name.endsWith(".json") && !name.startsWith(".") && !name.endsWith(REFUSED))
      .map(name => name.slice(0, -".json".length)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") warn(`Saved review runs could not be listed: ${words(error)}`);
    return [];
  }
}

/** This run first, then the waiting ones, until the host cannot be reached or the time is up. */
export async function deliverPanelRuns(runId: string, send: PanelSend = sendPanelRun): Promise<void> {
  const signal = AbortSignal.timeout(DELIVERY_LIMIT_MILLISECONDS);
  const saved = unsentRunIds();
  for (const id of [...saved.filter(id => id === runId), ...saved.filter(id => id !== runId)]) {
    try {
      const answer = await sendSaved(id, send, signal);
      if (answer.kind === "refused") warn(`The review store refused run ${id}, so it is not sent again: ${answer.why}`);
      if (answer.kind !== "unreached") continue;
      warn(`Run ${id} is not stored yet: ${answer.why}\nStore it with: cairn review-panel store ${id}`);
      return;
    } catch (error) { warn(`Saved run ${id} could not be sent: ${words(error)}`); }
  }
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
