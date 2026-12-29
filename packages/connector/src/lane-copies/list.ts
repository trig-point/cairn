import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { LANE_COPY_REFUSALS, type LaneCopyListed } from "@cairn/contract/fleet";
import { isInsideRoot } from "@cairn/herdr-client";
import { quotePowerShell } from "@cairn/host-service";
import { quoteForPosixShell } from "../environment-probe.ts";
import { EMPTIED_LEFT, listedByGit, onlyEmptied } from "./emptied.ts";
import type { CopyGit } from "./git.ts";
import { whatWouldBeLost, type Limits, type Loss } from "./holds-nothing.ts";
import { mergedPullHolding, type FetchPull, type MergedPulls } from "./merge-proof.ts";
import { copyWasUsed, type LaneCopy } from "./store.ts";

export type PaneFolder = Readonly<{ folders: readonly string[]; agent: boolean }>;
export type ListLimits = Readonly<{
  /** Ends every read still going, so the answer leaves before the host stops waiting. */
  until?: AbortSignal;
  /** Ends one read, so a slow folder costs its own line only. */
  limit?: () => AbortSignal;
  report?: (line: string, error: unknown) => void;
}>;
export type Merges = Readonly<{ pulls: MergedPulls; fetchPull: FetchPull }>;
type Machine = ListLimits & Readonly<{ panes: readonly PaneFolder[] | undefined; signal: AbortSignal; windows: boolean; merges?: Merges }>;
/** Where the terminals are; `proved` only if each agent has a folder and each of an agent's was resolved. */
type Places = Readonly<{ agents: readonly string[]; all: readonly string[]; proved: boolean }>;

export const COPY_LOOK_MILLISECONDS = 5_000;
export const MERGE_QUESTION_MILLISECONDS = 10_000;
const FOLDER_WALK_MILLISECONDS = 20_000;
const REF_DELETE_MILLISECONDS = 5_000;
export const BRANCHES_PER_QUESTION = 50;
const UNSAVED = "It holds commits that exist nowhere else.";
const COPIES_AT_A_TIME = 4;
const TOO_SLOW = "Cannot tell what it holds: reading it took too long.";
const UNTOLD = "Cannot tell whether its agent runs.";

const missing = async (path: string): Promise<boolean> => lstat(path).then(() => false, (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return true;
  throw error;
});

function readLimit({ signal, until, limit }: Machine): AbortSignal {
  return AbortSignal.any([signal, ...(until === undefined ? [] : [until]), limit?.() ?? AbortSignal.timeout(COPY_LOOK_MILLISECONDS)]);
}

/** A file read on a dead volume takes no signal, so the read is raced against its limit too. */
export async function within<Result>(ends: AbortSignal, read: () => Promise<Result>): Promise<Result> {
  let release = (): void => undefined;
  const ended = new Promise<never>((_resolve, reject) => {
    const abort = (): void => { reject(ends.reason as Error); };
    release = () => { ends.removeEventListener("abort", abort); };
    ends.addEventListener("abort", abort, { once: true });
  });
  try {
    ends.throwIfAborted();
    return await Promise.race([read(), ended]);
  } finally { release(); }
}

/** A link or junction spells a folder differently, so text alone cannot show that no agent is in a copy. */
async function placesOf(machine: Machine): Promise<Places | undefined> {
  const { panes, signal, report } = machine;
  if (panes === undefined) return undefined;
  const unresolved = new Set<string>();
  const resolved = new Map<string, readonly string[]>(await Promise.all([...new Set(panes.flatMap(pane => pane.folders))].map(async folder => {
    try {
      return [folder, [folder, await within(readLimit(machine), () => realpath(folder))]] as const;
    } catch (error) {
      signal.throwIfAborted();
      // A folder that is not there cannot be a link to a copy that is, so its own spelling is enough.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        unresolved.add(folder);
        report?.(`A terminal's folder could not be resolved for the list of copies: ${folder}`, error);
      }
      return [folder, [folder]] as const;
    }
  })));
  const proved = panes.every(pane => !pane.agent || (pane.folders.length > 0 && !pane.folders.some(folder => unresolved.has(folder))));
  const spellings = (of: readonly PaneFolder[]) => of.flatMap(pane => pane.folders.flatMap(folder => resolved.get(folder)!));
  return { agents: spellings(panes.filter(pane => pane.agent)), all: spellings(panes), proved };
}

type Unproved = Extract<Loss, { why?: undefined }>;
type Contents = Readonly<{ why: string; branch?: string; unproved?: Unproved; gone?: true }>;

/** An agent may still work in the repository, so no read may take a lock or refresh its index. */
const readingOnly = (git: CopyGit, signal: AbortSignal): CopyGit =>
  (cwd, args, options) => git(cwd, ["--no-optional-locks", ...args], { ...options, signal });

async function contents(copy: LaneCopy, git: CopyGit, signal: AbortSignal, limits: Limits): Promise<Contents> {
  const reading = readingOnly(git, signal);
  const found = await limits.read(async () => {
    if (await missing(copy.root)) return await listedByGit(copy, reading)
      ? { why: "Its folder is away." } : { why: "Its folder is gone.", gone: true as const };
    // Without this, Git would answer for a repository above the folder.
    if (await missing(join(copy.root, ".git"))) {
      return await onlyEmptied(copy, reading) ? { why: `${EMPTIED_LEFT} ${copy.root}`, gone: true as const } : { why: "Its folder is no longer a checkout." };
    }
    return { head: (await reading(copy.root, ["rev-parse", "--abbrev-ref", "HEAD"])).trim() };
  });
  if (found.why !== undefined) return found;
  const { head } = found;
  const used = copyWasUsed(copy);
  const lost = await whatWouldBeLost(reading, copy.root, { commit: copy.commit, branch: copy.branch, halfMade: false, used, limits });
  const branch = head === "HEAD" ? {} : { branch: head };
  if (lost.why !== undefined) return { why: lost.why, ...branch };
  const why = lost.unsaved.length > 0 ? UNSAVED : "It holds no work.";
  return { why, ...branch, ...(used ? { unproved: lost } : {}) };
}

async function lookInto(copy: LaneCopy, git: CopyGit, machine: Machine): Promise<Contents> {
  const ends = readLimit(machine);
  let walking: AbortSignal | undefined;
  const limits: Limits = {
    read: run => within(ends, run),
    walk: run => {
      const limit = AbortSignal.any([machine.signal, ...(machine.until === undefined ? [] : [machine.until]), AbortSignal.timeout(FOLDER_WALK_MILLISECONDS)]);
      walking = limit;
      return within(limit, () => run(limit));
    },
  };
  try {
    return await contents(copy, git, ends, limits);
  } catch (error) {
    machine.signal.throwIfAborted();
    machine.report?.(`A lane copy could not be read: ${copy.root}`, error);
    if ((walking ?? ends).aborted) return { why: TOO_SLOW };
    return { why: `Cannot tell what it holds: it could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"}).` };
  }
}

/** A copy that only a merge could free: its line waits for GitHub's answer. */
type Waiting = Readonly<{ copy: LaneCopy; index: number; branches: readonly string[]; lost: Unproved; holds: string; kept: string }>;

async function mergeWords({ copy, branches, lost, holds }: Waiting, pulls: Awaited<ReturnType<MergedPulls>>, git: CopyGit, machine: Machine): Promise<string> {
  const unread = `${holds} Merge not read.`;
  if (pulls.kind !== "read") return unread;
  const ends = readLimit(machine);
  try {
    return await within(ends, async () => {
      const reading = readingOnly(git, ends);
      const own = pulls.pulls.filter(pull => branches.includes(pull.branch));
      // The ref goes even when the time for the proof has run out.
      const dropRef: CopyGit = (cwd, args) => git(cwd, args, { signal: AbortSignal.timeout(REF_DELETE_MILLISECONDS) });
      const merged = await mergedPullHolding(reading, dropRef, copy, own, lost.needed, machine.merges!.fetchPull, ends, machine.report);
      if (merged === undefined) {
        return branches.some(branch => pulls.truncatedBranches.includes(branch)) ? unread : `${holds} No merged pull request holds it.`;
      }
      for (const commit of lost.unsaved) {
        if (!await merged.holds(commit)) return `Merged, but ${UNSAVED.replace("It", "it")}`;
      }
      return "Merged, nothing would be lost.";
    });
  } catch (error) {
    machine.signal.throwIfAborted();
    machine.report?.(`A lane copy's merge could not be read: ${copy.root}`, error);
    return unread;
  }
}

/** One question for each repository, whatever the number of its copies. */
async function askMerges(waiting: readonly Waiting[], machine: Machine): Promise<ReadonlyMap<Waiting, Awaited<ReturnType<MergedPulls>>>> {
  const answers = new Map<Waiting, Awaited<ReturnType<MergedPulls>>>();
  const { merges } = machine;
  await Promise.all([...Map.groupBy(waiting, each => each.copy.repository.toLowerCase())].map(async ([, group]) => {
    const branches = [...new Set(group.flatMap(each => each.branches))];
    const read: Awaited<ReturnType<MergedPulls>> = { kind: "read", pulls: [], truncatedBranches: [] };
    let answer: Awaited<ReturnType<MergedPulls>> = merges === undefined ? { kind: "unread" } : read;
    const ends = AbortSignal.any([machine.signal, ...(machine.until === undefined ? [] : [machine.until]), AbortSignal.timeout(MERGE_QUESTION_MILLISECONDS)]);
    try {
      for (let next = 0; next < branches.length && answer.kind === "read"; next += BRANCHES_PER_QUESTION) {
        const part = await within(ends, () => merges!.pulls(group[0]!.copy.repository, branches.slice(next, next + BRANCHES_PER_QUESTION), ends));
        answer = part.kind === "read" ? { kind: "read", pulls: [...answer.pulls, ...part.pulls],
          truncatedBranches: [...answer.truncatedBranches, ...part.truncatedBranches] } : part;
      }
    } catch (error) {
      machine.signal.throwIfAborted();
      machine.report?.(`Merged pull requests could not be read: ${group[0]!.copy.repository}`, error);
      answer = { kind: "unread" };
    }
    for (const each of group) answers.set(each, answer);
  }));
  return answers;
}

/** An agent may have named its branch, so anything but plain characters is quoted. */
function pushLine(copy: LaneCopy, branch: string, windows: boolean): string {
  const quote = windows ? quotePowerShell : quoteForPosixShell;
  return `git -C ${quote(copy.mainCheckout)} push origin ${/^[\w./-]+$/u.test(branch) ? branch : quote(branch)}`;
}

export const OTHER_BRANCH = "Its recorded branch is not checked out.";

type Described = Readonly<{ line?: LaneCopyListed; waiting?: Omit<Waiting, "index"> }>;

async function describe(copy: LaneCopy, git: CopyGit, places: Places | undefined, machine: Machine): Promise<Described> {
  const listed = { folder: copy.root, agent: copy.lane, ticket: copy.ticket, branch: copy.branch };
  if (copy.removal !== undefined) {
    return { line: { ...listed, folder: copy.removal.aside, why: copy.kept ?? LANE_COPY_REFUSALS.removing } };
  }
  const inside = (folder: string) => isInsideRoot(copy.root, folder);
  if (places?.agents.some(inside) === true) return { line: { ...listed, why: "Its agent runs." } };
  if (places?.proved !== true) return { line: { ...listed, why: copy.kept === undefined ? UNTOLD : `${UNTOLD} Kept: ${copy.kept}` } };
  const kept = copy.kept === undefined ? "" : ` Kept: ${copy.kept}`;
  if (copy.phase === "adding") {
    // Only a copy whose removal was tried can have been emptied; a start may still be making the others.
    const left = copy.kept === undefined ? undefined : await lookInto(copy, git, machine);
    const why = left?.gone === true ? left.why : "Half made: its start did not finish making it.";
    return { line: { ...listed, why: `${why}${kept}` } };
  }
  const terminal = places.all.some(inside) ? " A terminal is still open there." : "";
  const { why, branch, unproved, gone } = await lookInto(copy, git, machine);
  if (gone === true && why === "Its folder is gone.") return {};
  if (gone === true) return { line: { ...listed, why: `${why}${kept}` } };
  const line = { ...listed, why: `No agent runs there. ${why}${terminal}${kept}`,
    ...(branch === undefined ? {} : { push: pushLine(copy, branch, machine.windows) }) };
  return describeMerge(copy, line, { unproved, branch, terminal, why, kept });
}

function describeMerge(copy: LaneCopy, line: LaneCopyListed, { unproved, branch, terminal, why, kept }:
  { unproved: Unproved | undefined; branch: string | undefined; terminal: string; why: string; kept: string }): Described {
  const branchNote = (branch !== undefined || unproved !== undefined) && branch !== copy.branch && copy.kept !== OTHER_BRANCH ? ` ${OTHER_BRANCH}` : "";
  if (unproved === undefined || terminal !== "") return { line: { ...line, why: line.why + branchNote } };
  const branches = [...new Set([copy.branch, ...(branch === undefined ? [] : [branch])])];
  return { line, waiting: { copy, branches, lost: unproved, holds: why, kept: kept + branchNote } };
}

async function fourAtATime(count: number, run: (index: number) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(COPIES_AT_A_TIME, count) }, async () => {
    while (next < count) await run(next++);
  }));
}

export async function describeCopies(copies: readonly LaneCopy[], git: CopyGit, machine: Machine): Promise<readonly LaneCopyListed[]> {
  if (copies.length === 0) return [];
  const places = await placesOf(machine);
  const listed: (LaneCopyListed | undefined)[] = [];
  const waiting: Waiting[] = [];
  await fourAtATime(copies.length, async index => {
    const { line, waiting: merge } = await describe(copies[index]!, git, places, machine);
    listed[index] = line;
    if (merge !== undefined) waiting.push({ ...merge, index });
  });
  const answers = await askMerges(waiting, machine);
  await fourAtATime(waiting.length, async at => {
    const each = waiting[at]!;
    const words = await mergeWords(each, answers.get(each)!, git, machine);
    listed[each.index] = { ...listed[each.index]!, why: `No agent runs there. ${words}${each.kept}` };
  });
  return listed.filter(line => line !== undefined);
}
