import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { LaneCopyListed } from "@cairn/contract/fleet";
import { isInsideRoot } from "@cairn/herdr-client";
import { quotePowerShell } from "@cairn/host-service";
import { quoteForPosixShell } from "../environment-probe.ts";
import { EMPTIED_LEFT, onlyEmptied } from "./emptied.ts";
import type { CopyGit } from "./git.ts";
import { keptForContents } from "./holds-nothing.ts";
import type { LaneCopy } from "./store.ts";

export type PaneFolder = Readonly<{ folders: readonly string[]; agent: boolean }>;
export type ListLimits = Readonly<{
  /** Ends every read still going, so the answer leaves before the host stops waiting. */
  until?: AbortSignal;
  /** Ends one read, so a slow folder costs its own line only. */
  limit?: () => AbortSignal;
  report?: (line: string, error: unknown) => void;
}>;
type Machine = ListLimits & Readonly<{ panes: readonly PaneFolder[] | undefined; signal: AbortSignal; windows: boolean }>;
/** Where the terminals are; `proved` only if each agent has a folder and each of an agent's was resolved. */
type Places = Readonly<{ agents: readonly string[]; all: readonly string[]; proved: boolean }>;

const COPY_LOOK_MILLISECONDS = 5_000;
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
async function within<Result>(ends: AbortSignal, read: () => Promise<Result>): Promise<Result> {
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

type Contents = Readonly<{ why: string; branch?: string; gone?: true }>;

async function contents(copy: LaneCopy, git: CopyGit, signal: AbortSignal): Promise<Contents> {
  if (await missing(copy.root)) return { why: "Its folder is away." };
  // An agent may still work in the repository, so no read may take a lock or refresh its index.
  const reading: CopyGit = (cwd, args, options) => git(cwd, ["--no-optional-locks", ...args], { ...options, signal });
  // Without this, Git would answer for a repository above the folder.
  if (await missing(join(copy.root, ".git"))) {
    return await onlyEmptied(copy, reading) ? { why: `${EMPTIED_LEFT} ${copy.root}`, gone: true } : { why: "Its folder is no longer a checkout." };
  }
  const head = (await reading(copy.root, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  const why = await keptForContents(reading, copy.root, copy.commit, copy.branch, false) ?? "It holds no work.";
  return head === "HEAD" ? { why } : { why, branch: head };
}

async function lookInto(copy: LaneCopy, git: CopyGit, machine: Machine, read = contents): Promise<Contents> {
  const ends = readLimit(machine);
  try {
    return await within(ends, () => read(copy, git, ends));
  } catch (error) {
    machine.signal.throwIfAborted();
    machine.report?.(`A lane copy could not be read: ${copy.root}`, error);
    if (ends.aborted) return { why: TOO_SLOW };
    return { why: `Cannot tell what it holds: it could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"}).` };
  }
}

/** An agent may have named its branch, so anything but plain characters is quoted. */
function pushLine(copy: LaneCopy, branch: string, windows: boolean): string {
  const quote = windows ? quotePowerShell : quoteForPosixShell;
  return `git -C ${quote(copy.mainCheckout)} push origin ${/^[\w./-]+$/u.test(branch) ? branch : quote(branch)}`;
}

async function describe(copy: LaneCopy, git: CopyGit, places: Places | undefined, machine: Machine): Promise<LaneCopyListed> {
  const listed = { folder: copy.root, agent: copy.lane, ticket: copy.ticket, branch: copy.branch };
  const inside = (folder: string) => isInsideRoot(copy.root, folder);
  if (places?.agents.some(inside) === true) return { ...listed, why: "Its agent runs." };
  if (places?.proved !== true) return { ...listed, why: UNTOLD };
  const kept = copy.kept === undefined ? "" : ` Kept: ${copy.kept}`;
  if (copy.phase === "adding") {
    // Only a copy whose removal was tried can have been emptied; a start may still be making the others.
    const left = copy.kept === undefined ? undefined : await lookInto(copy, git, machine, contents);
    return { ...listed, why: left?.gone === true ? left.why : `Half made: its start did not finish making it.${kept}` };
  }
  const terminal = places.all.some(inside) ? " A terminal is still open there." : "";
  const { why, branch, gone } = await lookInto(copy, git, machine);
  if (gone === true) return { ...listed, why };
  return { ...listed, why: `No agent runs there. ${why}${terminal}${kept}`,
    ...(branch === undefined ? {} : { push: pushLine(copy, branch, machine.windows) }) };
}

export async function describeCopies(copies: readonly LaneCopy[], git: CopyGit, machine: Machine): Promise<readonly LaneCopyListed[]> {
  if (copies.length === 0) return [];
  const places = await placesOf(machine);
  const listed: LaneCopyListed[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(COPIES_AT_A_TIME, copies.length) }, async () => {
    while (next < copies.length) {
      const index = next++;
      listed[index] = await describe(copies[index]!, git, places, machine);
    }
  }));
  return listed;
}
