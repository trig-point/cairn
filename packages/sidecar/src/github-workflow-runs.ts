/** When the next read of a commit's workflow runs may go out, and how long an answer counts. */
import { isRefusedCheck, needsWorkflowRuns, workflowRunsWereRead } from "./github-check-runs.ts";
import type { GitHubRest } from "./github-rest.ts";
import { REQUEST_TIMEOUT_MS } from "./tracked-work-limits.ts";

/** A granted right, a queued run and a repaired outage change no check counts, so no answer counts for longer than this. */
export const WORKFLOW_RUNS_KEPT_MS = 10 * 60_000;
const KEPT_COMMITS = 500;

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields | undefined => typeof value === "object" && value !== null ? value as Fields : undefined;

/** The time left to all the run reads of one status read or lookup, so that they cannot outlast the poll. */
export type RunsTime = { leftMs: number };
export const runsTime = (): RunsTime => ({ leftMs: REQUEST_TIMEOUT_MS });

export class WorkflowRunReads {
  readonly #rest: GitHubRest;
  readonly #now: () => Date;
  readonly #kept = new Map<string, Readonly<{ counts: string; answer: unknown; until: number; statusRead?: RunsTime }>>();
  /** Commits whose read our own limit cut off, which the next status read asks first. */
  readonly #cutOff = new Set<string>();

  constructor(rest: GitHubRest, now: () => Date) {
    this.#rest = rest;
    this.#now = now;
  }

  async addTo(owner: string, token: string, data: Fields, errors: readonly Fields[], time: RunsTime, signal: AbortSignal, observeActivity = false): Promise<void> {
    const paths = new Map(errors.filter(isRefusedCheck).map(({ path }) => [String((path as unknown[])[0]), path as unknown[]]));
    const commits = [...paths.values()].flatMap((path) => {
      const at = (length: number) => path.slice(0, length).reduce<unknown>((value, key) => fields(value)?.[String(key)], data);
      const repository = fields(at(1))?.nameWithOwner;
      const commit = fields(at(6));
      const rollup = fields(commit?.statusCheckRollup);
      if (typeof repository !== "string" || typeof commit?.oid !== "string" || rollup === undefined || !needsWorkflowRuns(rollup, observeActivity)) return [];
      return [{ repository, oid: commit.oid, rollup, head: `${repository}@${commit.oid}` }];
    });
    commits.sort((one, other) => Number(this.#cutOff.has(other.head)) - Number(this.#cutOff.has(one.head)));
    for (const { repository, oid, rollup, head } of commits) {
      const counts = JSON.stringify(rollup.contexts, ["totalCount", "checkRunCountsByState", "statusContextCountsByState", "state", "count"]);
      if (this.#reuse(rollup, head, counts, observeActivity ? time : undefined)) continue;
      const held = this.#rest.held(owner, "actions") ?? (time.leftMs <= 0 ? "time-limit" : undefined);
      if (held !== undefined || signal.aborted) {
        if (held === "time-limit") this.#cutOff.add(head);
        rollup.workflowRuns = { failure: held ?? "aborted" };
      } else {
        rollup.workflowRuns = await this.#readWithin(time, head, signal, (limited) => this.#read(owner, token, repository, oid, limited));
      }
      if (!workflowRunsWereRead(rollup.workflowRuns)) continue;
      if (signal.aborted) continue;
      if (this.#kept.size >= KEPT_COMMITS) this.#kept.clear();
      this.#kept.set(head, { counts, answer: rollup.workflowRuns, until: this.#now().getTime() + WORKFLOW_RUNS_KEPT_MS,
        ...observeActivity ? { statusRead: time } : {} });
    }
  }

  #reuse(rollup: Fields, head: string, counts: string, time: RunsTime | undefined): boolean {
    const kept = this.#kept.get(head);
    if (kept === undefined || this.#now().getTime() >= kept.until) return false;
    rollup.lastWorkflowRuns = kept.answer;
    if (kept.counts !== counts || (time !== undefined && kept.statusRead !== time)) return false;
    rollup.workflowRuns = kept.answer;
    return true;
  }

  /** A read our own limit cut off counts as not made. One that had the whole limit is not put first, or it would starve the rest. */
  async #readWithin(time: RunsTime, head: string, signal: AbortSignal, read: (limited: AbortSignal) => Promise<unknown>): Promise<unknown> {
    const startedAt = this.#now().getTime();
    const givenMs = time.leftMs;
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(), givenMs);
    let answer: unknown;
    try {
      answer = await read(AbortSignal.any([signal, limit.signal]));
    } finally {
      clearTimeout(timer);
    }
    this.#cutOff.delete(head);
    if (!limit.signal.aborted || fields(answer)?.failure === undefined) {
      time.leftMs -= this.#now().getTime() - startedAt;
      return answer;
    }
    time.leftMs = 0;
    if (givenMs < REQUEST_TIMEOUT_MS) this.#cutOff.add(head);
    return { failure: "time-limit" };
  }

  async #read(owner: string, token: string, repository: string, head: string, signal: AbortSignal): Promise<unknown> {
    const reply = await this.#rest.get(owner, token, "actions", `/repos/${repository}/actions/runs?head_sha=${head}&per_page=100`, signal);
    return "body" in reply ? reply.body : reply;
  }
}
