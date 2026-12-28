import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { LaneCopyListed } from "@cairn/contract/fleet";
import { isInsideRoot } from "@cairn/herdr-client";
import { quotePowerShell } from "@cairn/host-service";
import { quoteForPosixShell } from "../environment-probe.ts";
import type { CopyGit } from "./git.ts";
import { keptForContents } from "./holds-nothing.ts";
import type { LaneCopy } from "./store.ts";

export type PaneFolder = Readonly<{ folders: readonly string[]; agent: boolean }>;
/** `limit` ends the look into one copy, so a slow folder costs its own line only. */
type Machine = Readonly<{ panes: readonly PaneFolder[] | undefined; signal: AbortSignal; windows: boolean; limit?: () => AbortSignal }>;

const COPY_LOOK_MILLISECONDS = 5_000;
const TOO_SLOW = "Cannot tell what it holds: reading it took too long.";

const missing = async (path: string): Promise<boolean> => lstat(path).then(() => false, (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return true;
  throw error;
});

/** What the folder of a copy without an agent holds, in words for its line. */
async function contents(copy: LaneCopy, git: CopyGit, signal: AbortSignal): Promise<string> {
  if (await missing(copy.root)) return "Its folder is away.";
  // Without this, Git would answer for a repository above the folder.
  if (await missing(join(copy.root, ".git"))) return "Its folder is no longer a checkout.";
  // An agent may still work in the repository, so no read may take a lock or refresh its index.
  const reading: CopyGit = (cwd, args, options) => git(cwd, ["--no-optional-locks", ...args], { ...options, signal });
  return await keptForContents(reading, copy.root, copy.commit, copy.branch, false) ?? "It holds no work.";
}

/** A file read on a dead volume takes no signal, so the look is raced against its limit too. */
async function lookInto(copy: LaneCopy, git: CopyGit, { signal, limit }: Machine): Promise<string> {
  const ends = AbortSignal.any([signal, limit?.() ?? AbortSignal.timeout(COPY_LOOK_MILLISECONDS)]);
  let release = (): void => undefined;
  const ended = new Promise<never>((_resolve, reject) => {
    const abort = (): void => { reject(ends.reason as Error); };
    release = () => { ends.removeEventListener("abort", abort); };
    ends.addEventListener("abort", abort, { once: true });
  });
  try {
    ends.throwIfAborted();
    return await Promise.race([contents(copy, git, ends), ended]);
  } catch (error) {
    signal.throwIfAborted();
    if (ends.aborted) return TOO_SLOW;
    return `Cannot tell what it holds: it could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"}).`;
  } finally { release(); }
}

async function describe(copy: LaneCopy, git: CopyGit, machine: Machine): Promise<LaneCopyListed> {
  const { panes, windows } = machine;
  const listed = { folder: copy.root, agent: copy.lane, ticket: copy.ticket, branch: copy.branch };
  if (panes === undefined) return { ...listed, why: "Cannot tell whether its agent runs." };
  const inside = panes.filter(pane => pane.folders.some(folder => isInsideRoot(copy.root, folder)));
  if (inside.some(pane => pane.agent)) return { ...listed, why: "Its agent runs." };
  const quote = windows ? quotePowerShell : quoteForPosixShell;
  const push = `git -C ${quote(copy.mainCheckout)} push origin ${copy.branch}`;
  if (copy.phase === "adding") return { ...listed, why: "Half made: its start did not finish making it." };
  const terminal = inside.length > 0 ? " A terminal is still open there." : "";
  const kept = copy.kept === undefined ? "" : ` Kept: ${copy.kept}`;
  return { ...listed, why: `No agent runs there. ${await lookInto(copy, git, machine)}${terminal}${kept}`, push };
}

/** All at once, so that the slowest copy sets the time and not their number. */
export async function describeCopies(copies: readonly LaneCopy[], git: CopyGit, machine: Machine): Promise<readonly LaneCopyListed[]> {
  return await Promise.all(copies.map(copy => describe(copy, git, machine)));
}
