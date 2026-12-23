import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { requestLocalReviewHistory, type LocalReviewHistoryResult } from "@cairn/connector";
import type { ReviewHistoryOperation } from "@cairn/contract/fleet";
import { prCorrelationParser } from "./pr-correlation.ts";
import { family, type Round } from "./recorder.ts";

type ObjectValue = Record<string, unknown>;
export type Call = (name: string, args: ObjectValue) => Promise<unknown>;
type HistoryPaths = Parameters<typeof requestLocalReviewHistory>[0];
type Dispatch = (paths: HistoryPaths, operation: ReviewHistoryOperation) => Promise<LocalReviewHistoryResult>;
interface StoredRow extends ObjectValue { seat: string; targetRef: string; roundKey: string; recordedAt: string }

/** Rounds asked for in one repository read; halved while the store refuses the reply as too large. */
const PAGE_ROUNDS = 100;

class ReplyTooLarge extends Error {}

/** The waits of `historyRetryDelays` in review-store's judge-round.ts, which owns them; importing it would add a dependency. */
const BUSY_WAITS = [500, 1_000];
/** How a busy review store words a refused read and a refused write. */
const BUSY_STORE = ['"Review history lock is busy"', '"STORE_BUSY"'];

class Busy extends Error {}

function object(value: unknown): ObjectValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Malformed review history object");
  return value as ObjectValue;
}

function rows(value: unknown): StoredRow[] {
  if (!Array.isArray(value) || value.some(row => typeof object(row).seat !== "string")) throw new Error("Malformed review query rows");
  return value as StoredRow[];
}

function correlatedElsewhere(row: StoredRow, pr: number): boolean {
  const identifiers = [row.roundId, row.roundKey].filter((value): value is string => typeof value === "string");
  return identifiers.some(value => (value.match(/\d+/g) ?? []).some(candidate => {
    const number = Number(candidate);
    return number !== pr && (prCorrelationParser.parse(value, number) !== null || prCorrelationParser.roundKeyContainsPr(value, number));
  }));
}

/** The same round always gets the same operation ID, so a retry replays its receipt instead of writing twice. */
function recordOperationId(args: ObjectValue): string {
  return `bot-round-sweep:${createHash("sha256").update(JSON.stringify(args)).digest("hex").slice(0, 32)}`;
}

/** Calls a review operation on this machine's Cairn review history route and returns the parsed JSON result. */
export function routeCall(paths: HistoryPaths, dispatch: Dispatch = requestLocalReviewHistory,
  wait: (milliseconds: number) => Promise<unknown> = delay): Call {
  return async (name, args) => {
    const operation = (name === "review_record"
      ? { name, arguments: args, operationId: recordOperationId(args) }
      : { name, arguments: args }) as ReviewHistoryOperation;
    const attempt = async (): Promise<unknown> => {
      const reply = await dispatch(paths, operation);
      if (reply.kind !== "fleet") {
        const message = `${name}: review history ${reply.kind}${"reason" in reply ? ` (${reply.reason})` : ""}`;
        throw "reason" in reply && reply.reason === "busy" ? new Busy(message) : new Error(message);
      }
      if (reply.result.outcome !== "tool-result") {
        const reason = "reason" in reply.result ? reply.result.reason : undefined;
        const message = `${name}: review history ${reply.result.outcome}${reason ? ` (${reason})` : ""}`;
        throw reason === "reply-too-large" ? new ReplyTooLarge(message) : new Error(message);
      }
      const text = reply.result.result.content.map(part => part.text).filter(part => typeof part === "string").join("\n");
      if (reply.result.result.isError) {
        const message = `${name}: ${text}`;
        throw BUSY_STORE.some(wording => text.includes(wording)) ? new Busy(message) : new Error(message);
      }
      if (!text) throw new Error(`${name}: empty result`);
      return JSON.parse(text) as unknown;
    };
    for (let retry = 0; ; retry++) {
      try {
        return await attempt();
      } catch (error) {
        const pause = BUSY_WAITS[retry];
        // A repeated record replays its receipt, so retrying a write is safe.
        if (!(error instanceof Busy) || pause === undefined) throw error;
        await wait(pause);
      }
    }
  };
}

export class ReviewStore {
  private readonly snapshots = new Map<string, Promise<StoredRow[]>>();
  private readonly call: Call;

  constructor(call: Call) { this.call = call; }

  /** A failed read stays cached, so the run asks each repository once. */
  private snapshot(repo: string): Promise<StoredRow[]> {
    let read = this.snapshots.get(repo);
    if (!read) {
      read = this.readRepo(repo);
      this.snapshots.set(repo, read);
    }
    return read;
  }

  private async fitting(args: ObjectValue, size: number): Promise<{ page: StoredRow[]; limit: number }> {
    for (let limit = size; ; limit = Math.floor(limit / 2)) {
      try {
        return { page: rows(await this.call("review_query", { ...args, limit })), limit };
      } catch (error) {
        if (!(error instanceof ReplyTooLarge) || limit === 1) throw error;
      }
    }
  }

  private async readRepo(repo: string): Promise<StoredRow[]> {
    const all: StoredRow[] = [];
    let size = PAGE_ROUNDS;
    let to: string | undefined;
    while (true) {
      const { page, limit } = await this.fitting({ repo, ...(to ? { to } : {}) }, size);
      size = limit;
      if (new Set(page.map(row => row.roundKey)).size < limit) return [...all, ...page];
      const oldest = page.at(-1)?.recordedAt;
      if (!oldest || !Number.isFinite(Date.parse(oldest))) throw new Error("Invalid review query cursor");
      // Starts over at the full size: a shrunken one would call a lone round saturated.
      const ties = await this.fitting({ repo, from: oldest, to: oldest }, PAGE_ROUNDS);
      if (new Set(ties.page.map(row => row.roundKey)).size >= ties.limit) throw new Error("Review query timestamp saturated; inventory is incomplete");
      all.push(...page.filter(row => row.recordedAt !== oldest), ...ties.page);
      const next = new Date(Date.parse(oldest) - 1).toISOString();
      if (to && next >= to) throw new Error("Review query cursor did not advance");
      to = next;
    }
  }

  async prior(pr: { repo: string; number: number; headRefOid: string; commits: { commit: { oid: string } }[] }): Promise<Set<string>> {
    const repoRows = await this.snapshot(pr.repo);
    const existing: StoredRow[] = [];
    const references = new Set([pr.headRefOid, ...pr.commits.map(entry => entry.commit.oid)]);
    const result = object(await this.call("review_query", { repo: pr.repo, pr: pr.number, limit: 500 }));
    if (result.status === "matched") existing.push(...rows(result.rounds));
    else if (result.status !== "no-form-matched") throw new Error("Unknown PR review query result " + JSON.stringify(result));
    existing.push(...repoRows.filter(row => references.has(row.targetRef) && !correlatedElsewhere(row, pr.number)));
    return new Set(existing.map(row => family(row.seat)));
  }

  async record(round: Round): Promise<{ status: string; roundKey: string; readback: StoredRow[] }> {
    const receipt = object(await this.call("review_record", { ...round }));
    if (typeof receipt.roundKey !== "string" || !["recorded", "already_recorded"].includes(String(receipt.status))) throw new Error("Unexpected review record receipt " + JSON.stringify(receipt));
    const readback = rows(await this.call("review_query", { roundKey: receipt.roundKey }));
    const expected = round.census[0];
    const stored = readback[0];
    if (!expected || readback.length !== 1 || !stored || family(stored.seat) !== family(expected.seatId) || stored.outcomeStatus !== "reviewed" || stored.targetRef !== round.targetRef) throw new Error("Review readback census mismatch");
    for (const field of ["startedAt", "durationMs", "durationSource", "timedOut"] as const) {
      if (stored[field] !== expected[field]) throw new Error("Review readback timing mismatch: " + field);
    }
    const observed = stored.findings;
    if (!Array.isArray(observed)) throw new Error("Readback omitted findings");
    const assessments = (values: ObjectValue[]): string => JSON.stringify(values.map(finding => ({ id: finding.id, assessment: finding.assessment })).sort((left, right) => String(left.id).localeCompare(String(right.id))));
    if (assessments(observed.map(object)) !== assessments(round.findings.map(finding => ({ ...finding })))) throw new Error("Review readback findings mismatch");
    return { status: String(receipt.status), roundKey: receipt.roundKey, readback };
  }
}
