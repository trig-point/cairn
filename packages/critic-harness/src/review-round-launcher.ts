import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { checkoutGit, checkoutGitEnvironment, resolveCheckout } from "./seat-checkout.ts";
import { runReviewPreparation, type SeatProcessGate } from "./seat-cli-process.ts";
import { snapshotGitEnvironment } from "./seat-snapshot.ts";

export interface ReviewRoundLaunch {
  readonly remote: string;
  readonly pr: number;
  readonly head: string;
  readonly baseBranch: string;
  readonly roundsRoot: string;
  readonly checkoutDeadlineAt: number;
}

export interface ReviewRoundDirectory {
  readonly directory: string;
  readonly checkout: string;
  readonly baseRef: string;
}

export interface RecordedReviewFiles {
  readonly disposition: string;
  readonly evidence: readonly string[];
}

export type ReviewRoundLaunchResult = ReviewRoundDirectory & {
  readonly archive: string;
  readonly archiveReadBack: { readonly ok: true } | { readonly ok: false; readonly error: string };
};

export type PinnedReviewFetch = Pick<ReviewRoundLaunch, "remote" | "pr" | "head" | "baseBranch" | "checkoutDeadlineAt"> & {
  readonly baseTip: string; readonly mergeBase: string;
};
type FetchGit = (cwd: string, args: string[], fetch?: true) => Promise<string>;
export class ReviewFetchRefusal extends Error {}

async function fetchCheckout(input: Omit<ReviewRoundLaunch, "roundsRoot">,
  directory: string, git: FetchGit, pins?: Pick<PinnedReviewFetch, "baseTip" | "mergeBase">): Promise<ReviewRoundDirectory> {
  if (!Number.isSafeInteger(input.pr) || input.pr <= 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(input.head)) {
    throw new Error("Expected a PR number and full head commit");
  }
  const checkout = join(directory, "checkout");
  const baseRef = `refs/remotes/origin/${input.baseBranch}`;
  const prRef = "refs/cairn/pull-head";

  await git(directory, ["check-ref-format", baseRef]);
  await git(directory, ["init", "--quiet", "--template=", `--object-format=${input.head.length === 64 ? "sha256" : "sha1"}`, checkout]);
  if (!pins) await git(checkout, ["remote", "add", "--", "origin", input.remote]);
  await git(checkout, ["fetch", "--no-tags", "--", pins ? input.remote : "origin", `refs/heads/${input.baseBranch}:${baseRef}`,
    `refs/pull/${input.pr}/head:${prRef}`], true);
  if (await git(checkout, ["rev-parse", "--verify", `${prRef}^{commit}`]) !== input.head) {
    throw new ReviewFetchRefusal(pins ? "head-mismatch" : "PR head changed before checkout");
  }
  if (pins) {
    if (![pins.baseTip, pins.mergeBase].every(oid => oid.length === input.head.length && /^[a-f0-9]+$/u.test(oid))) {
      throw new ReviewFetchRefusal("invalid-base-pin");
    }
    const bases = await git(checkout, ["merge-base", "--all", baseRef, prRef]).catch((error: unknown) => {
      if ((error as { code?: unknown }).code === 1) throw new ReviewFetchRefusal("no-common-ancestor");
      throw error;
    });
    if (bases.includes("\n")) throw new ReviewFetchRefusal("multiple-merge-bases");
    if (bases !== pins.mergeBase) throw new ReviewFetchRefusal("merge-base-mismatch");
    const common = await git(checkout, ["merge-base", "--all", baseRef, pins.baseTip]).catch((error: unknown) => {
      if ((error as { code?: unknown }).code === 1 || (error as { code?: unknown }).code === 128) return "";
      throw error;
    });
    if (common !== pins.baseTip) throw new ReviewFetchRefusal("base-tip-diverged");
  }
  await git(checkout, ["checkout", "--quiet", "--detach", input.head]);
  return { directory, checkout, baseRef: pins?.mergeBase ?? baseRef };
}

export async function fetchPinnedReview(input: PinnedReviewFetch, directory: string, command: string, path: string,
  authEnv: NodeJS.ProcessEnv, signal: AbortSignal, gate: SeatProcessGate, unverifiedDrain: () => void): Promise<ReviewRoundDirectory> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, input.checkoutDeadlineAt - Date.now()))]);
  const env = snapshotGitEnvironment({ PATH: path });
  return fetchCheckout(input, directory, async (cwd, args, fetch) => (await runReviewPreparation({
    command, cwd, args, env: fetch ? { ...env, ...authEnv } : env, limit: 1_048_576, unverifiedDrain,
  }, deadline, gate)).toString("utf8").trim(), input);
}

export async function launchReviewRound(
  input: ReviewRoundLaunch,
  recordVerdict: (round: ReviewRoundDirectory) => Promise<RecordedReviewFiles>,
): Promise<ReviewRoundLaunchResult> {
  const directory = await mkdtemp(join(await realpath(input.roundsRoot), `pr-${input.pr}-`));
  const env = { ...checkoutGitEnvironment(), GIT_TERMINAL_PROMPT: "0" };
  const round = await fetchCheckout(input, directory, (cwd, args) => checkoutGit(cwd, input.checkoutDeadlineAt, args, env));
  await resolveCheckout({ repo: round.checkout, head: input.head, baseRef: round.baseRef }, input.checkoutDeadlineAt, env);
  const files = await recordVerdict(round);
  const archive = join(directory, "archive");
  try {
    const evidence = join(archive, "evidence");
    await mkdir(archive, { mode: 0o700 });
    await mkdir(evidence, { mode: 0o700 });
    const entries = [
      { source: files.disposition, destination: join(archive, "disposition") },
      ...files.evidence.map(source => ({ source, destination: join(evidence, basename(source)) })),
    ];
    for (const { source, destination } of entries) {
      await copyFile(source, destination, constants.COPYFILE_EXCL);
    }
    for (const { source, destination } of entries) {
      const archived = await readFile(destination);
      if (!archived.equals(await readFile(source))) {
        throw new Error(`Archived file differs from recorded evidence: ${basename(destination)}`);
      }
    }
    return { ...round, archive, archiveReadBack: { ok: true } };
  } catch (error) {
    return { ...round, archive, archiveReadBack: { ok: false, error: error instanceof Error ? error.message : String(error) } };
  }
}
