/** When the next read of a commit's workflow runs may go out, and how long an answer counts. */
import { GITHUB_API_ORIGIN } from "@cairn/contract/config";
import { isRefusedCheck, mayChangeUnderTheSameCounts, needsWorkflowRuns } from "./github-check-runs.ts";
import { REQUEST_TIMEOUT_MS, SECONDARY_LIMIT_MINIMUM_MS } from "./tracked-work-limits.ts";

/** A granted right, a queued run and a repaired outage change no check counts, so no answer counts for longer than this. */
export const WORKFLOW_RUNS_KEPT_MS = 10 * 60_000;
const KEPT_COMMITS = 500;

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields | undefined => typeof value === "object" && value !== null ? value as Fields : undefined;

/** The time left to all the run reads of one status read or lookup, so that they cannot outlast the poll. */
export type RunsTime = { leftMs: number };
export const runsTime = (): RunsTime => ({ leftMs: REQUEST_TIMEOUT_MS });

export class WorkflowRunReads {
  readonly #fetch: typeof fetch;
  readonly #now: () => Date;
  readonly #kept = new Map<string, Readonly<{ counts: string; answer: unknown; until: number }>>();
  readonly #pausedUntil = new Map<string, number>();

  constructor(fetchRequest: typeof fetch, now: () => Date) {
    this.#fetch = fetchRequest;
    this.#now = now;
  }

  /**
   * Where the key is refused each check and GitHub counts a failure, puts the commit's workflow runs, or why they were not
   * read, on that rollup as `workflowRuns`.
   */
  async addTo(owner: string, token: string, data: Fields, errors: readonly Fields[], time: RunsTime, signal: AbortSignal): Promise<void> {
    const paths = new Map(errors.filter(isRefusedCheck).map(({ path }) => [String((path as unknown[])[0]), path as unknown[]]));
    for (const path of paths.values()) {
      const at = (length: number) => path.slice(0, length).reduce<unknown>((value, key) => fields(value)?.[String(key)], data);
      const repository = fields(at(1))?.nameWithOwner;
      const commit = fields(at(6));
      const rollup = fields(commit?.statusCheckRollup);
      if (typeof repository !== "string" || typeof commit?.oid !== "string" || rollup === undefined || !needsWorkflowRuns(rollup)) continue;
      const head = `${repository}@${commit.oid}`;
      const counts = JSON.stringify(rollup.contexts, ["totalCount", "checkRunCountsByState", "statusContextCountsByState", "state", "count"]);
      const kept = this.#kept.get(head);
      if (kept?.counts === counts && this.#now().getTime() < kept.until) {
        rollup.workflowRuns = kept.answer;
        continue;
      }
      const held = (this.#pausedUntil.get(owner) ?? 0) > this.#now().getTime() ? "rate-limited" : time.leftMs <= 0 ? "time-limit" : undefined;
      if (held !== undefined || signal.aborted) {
        rollup.workflowRuns = { failure: held ?? "aborted" };
        continue;
      }
      const startedAt = this.#now().getTime();
      rollup.workflowRuns = await this.#read(owner, token, repository, commit.oid, AbortSignal.any([signal, AbortSignal.timeout(time.leftMs)]));
      time.leftMs -= this.#now().getTime() - startedAt;
      if (signal.aborted || mayChangeUnderTheSameCounts(rollup)) continue;
      if (this.#kept.size >= KEPT_COMMITS) this.#kept.clear();
      this.#kept.set(head, { counts, answer: rollup.workflowRuns, until: this.#now().getTime() + WORKFLOW_RUNS_KEPT_MS });
    }
  }

  async #read(owner: string, token: string, repository: string, head: string, signal: AbortSignal): Promise<unknown> {
    try {
      const response = await this.#fetch(`${GITHUB_API_ORIGIN}/repos/${repository}/actions/runs?head_sha=${head}&per_page=100`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
        redirect: "error",
        signal,
      });
      this.#pauseAfter(owner, response);
      return response.ok ? await response.json() as unknown : { failure: `http-${response.status}` };
    } catch (error) {
      return { failure: "unreachable", error };
    }
  }

  /** REST requests have a quota apart from GraphQL points, so their limits stop only these reads. */
  #pauseAfter(owner: string, response: Response): void {
    const now = this.#now().getTime();
    const retryAfter = Number(response.headers.get("retry-after"));
    if (response.headers.get("x-ratelimit-remaining") === "0") this.#pausedUntil.set(owner, Number(response.headers.get("x-ratelimit-reset")) * 1000);
    else if (retryAfter > 0 || response.status === 403 || response.status === 429) this.#pausedUntil.set(owner, now + Math.max(retryAfter * 1000 || 0, SECONDARY_LIMIT_MINIMUM_MS));
  }
}
