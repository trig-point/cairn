import { MAY_START_LIMIT_MS, type LinearTicket, type ReadinessChecks } from "@cairn/contract";
import type { SourceSnapshot } from "@cairn/contract/tracked-work";
import { readReviews, type HostReviewRead } from "./host-review-reads.ts";
import type { LeaseScheduler } from "./lease/index.ts";
import type { chooseTicketConnection } from "./linear-ticket-lookup.ts";
import { readReadinessChecks, type CommitAddress } from "./readiness-checks-reader.ts";
import { filedAddress, presentAddress, storedRepositoryNames } from "./repository-names.ts";
import { confirmedMembers } from "./tracked-work-attention.ts";
import { record, REVISION, type GitHubMergeReader } from "./tracked-work-github.ts";
import { PULL_REQUEST_REF } from "./tracked-work-page.ts";
import { readRequiredBranch } from "./tracked-work-required-checks.ts";
import { refKey } from "./tracked-work-state.ts";
import type { BranchChecks, TrackedWorkStore } from "./tracked-work-store.ts";

type NotRead = Readonly<{ kind: "not-read"; reason: string }>;
type Fact<Value> = NotRead | Readonly<{ kind: "read"; value: Value; readAt: string }>;
type ReviewRound = NonNullable<SourceSnapshot<"reviews">["pullRequests"][number]["round"]>;
type Review = Readonly<{ kind: "round"; round: ReviewRound }> | Readonly<{ kind: "none-for-this-commit"; olderCommit: string | null }>;
type Link = Readonly<{ key: string; readAt: string }>;
type Ticket = Readonly<{ kind: "no-tracked-ticket" }> | Readonly<{ kind: "linked"; link: Link; state: Fact<LinearTicket> }>;
type Checks = Extract<BranchChecks, { checks: unknown }>["checks"];

export type FreshPullReading = NotRead
  | Readonly<{ kind: "changed"; firstCommit: string; lastCommit: string; firstBranch: string; lastBranch: string }>
  | Readonly<{ kind: "reading"; commit: string; branch: string; headReadAt: string; verifiedAt: string;
      required: Fact<Checks>; checks: Fact<ReadinessChecks>; review: Fact<Review>; ticket: Fact<Ticket> }>;

export type ReadPullNow = (repository: string, number: number) => Promise<FreshPullReading>;
type Options = Readonly<{
  github: Pick<GitHubMergeReader, "freshSource"> | undefined;
  reviews: HostReviewRead | undefined;
  store: () => TrackedWorkStore | undefined;
  choose: (teamKey: string) => ReturnType<typeof chooseTicketConnection>;
  schedule: LeaseScheduler;
  shutdown: AbortSignal;
  diagnostics: (error: unknown) => void;
  now?: () => Date;
}>;

const MAX_IN_FLIGHT = 2;
const notRead = (reason: string): NotRead => ({ kind: "not-read", reason });
const read = <Value>(value: Value, readAt: string): Fact<Value> => ({ kind: "read", value, readAt });
type GitHub = ReturnType<GitHubMergeReader["freshSource"]>;
const HEAD_QUERY = `query ReadinessHead($owner: String!, $name: String!, $number: Int!) {
  rateLimit { cost limit remaining resetAt }
  repository(owner: $owner, name: $name) { nameWithOwner pullRequest(number: $number) { headRefOid baseRefName } }
}`;

async function head(github: GitHub, owner: string, name: string, number: number): Promise<Fact<CommitAddress>> {
  const reply = await github.query({ query: HEAD_QUERY, variables: { owner, name, number } });
  if ("failure" in reply) return notRead(reply.failure);
  if (reply.errors.length > 0) return notRead("GitHub could not read the pull request");
  const repository = record(reply.data.repository);
  const pull = record(repository?.pullRequest);
  const commit = pull?.headRefOid;
  const branch = pull?.baseRefName;
  if (typeof repository?.nameWithOwner !== "string" || repository.nameWithOwner.toLowerCase() !== `${owner}/${name}` ||
    typeof commit !== "string" || !REVISION.test(commit) || typeof branch !== "string" || branch.length === 0) {
    return notRead("GitHub did not identify the pull request and its head");
  }
  return read({ owner, name, number, head: commit, base: branch }, reply.readAt.toISOString());
}

async function review(options: Options, repository: string, address: CommitAddress, now: () => Date, signal: AbortSignal): Promise<Fact<Review>> {
  if (options.reviews === undefined) return notRead("Review store is not configured");
  const result = await readReviews(options.reviews, { pullRequests: [{ repository, number: address.number,
    head: address.head, targetBranch: address.base }], tickets: [] }, now, signal);
  if (result.outcome !== "read") return notRead(result.outcome === "failed" ? result.failure : "Review store did not answer");
  const [answer] = result.snapshot.pullRequests;
  if (result.snapshot.pullRequests.length !== 1 || answer?.number !== address.number || answer.repository.toLowerCase() !== repository) {
    return notRead("Review store did not identify the pull request");
  }
  const round = answer.round;
  return read(round?.commit === address.head ? { kind: "round", round }
    : { kind: "none-for-this-commit", olderCommit: round?.commit ?? null }, result.readAt);
}

function linkedTickets(store: TrackedWorkStore, address: string): Link[] {
  const names = storedRepositoryNames(store);
  const filed = filedAddress(address, names).toLowerCase();
  const links = new Map<string, Link>();
  store.withObservationRows(() => {
    for (const { projectRef } of store.listItems()) {
      const members = confirmedMembers({ project: store.listObservations("project", projectRef),
        membership: store.listObservations("membership", projectRef) });
      for (const { issueRef, identifier } of members ?? []) {
        for (const row of [...store.listObservations("open-links", issueRef), ...store.listObservations("links", issueRef)]) {
          const confirmed = row.confirmed;
          if (confirmed?.outcome !== "read" || !confirmed.snapshot.links.some(({ prRef }) =>
            filedAddress(prRef.externalId, names).toLowerCase() === filed)) continue;
          const key = refKey(issueRef);
          if ((links.get(key)?.readAt ?? "") < confirmed.readAt) links.set(key, { key: identifier, readAt: confirmed.readAt });
        }
      }
    }
  });
  return [...links.values()];
}

export function createReadPullNow(options: Options): ReadPullNow {
  const now = options.now ?? (() => new Date());
  let running = 0;
  return async (repository, number) => {
    if (running >= MAX_IN_FLIGHT) return notRead("busy");
    if (options.github === undefined) return notRead("GitHub reader is not configured");
    const names = storedRepositoryNames(options.store());
    const match = PULL_REQUEST_REF.exec(presentAddress(`${repository}#${number}`, names).toLowerCase());
    if (match === null || Number(match[3]) !== number) return notRead("Invalid pull request");
    const owner = match[1]!;
    const name = match[2]!;
    const present = `${owner}/${name}`;
    const limit = new AbortController();
    const cancel = options.schedule(MAY_START_LIMIT_MS, () => limit.abort());
    const signal = AbortSignal.any([limit.signal, options.shutdown]);
    const stopReason = () => notRead(limit.signal.aborted ? "Read timed out" : "Host stopped the read");
    const within = async <Value>(work: () => Promise<Fact<Value>>): Promise<Fact<Value>> => {
      if (signal.aborted) return stopReason();
      const stopped = Promise.withResolvers<NotRead>();
      const stop = () => stopped.resolve(stopReason());
      signal.addEventListener("abort", stop, { once: true });
      try {
        return await Promise.race([stopped.promise, work()]);
      } catch (error) {
        options.diagnostics(error);
        return notRead("Source read failed");
      } finally {
        signal.removeEventListener("abort", stop);
      }
    };
    running++;
    try {
      const github = options.github.freshSource(owner, signal);
      const first = await within(() => head(github, owner, name, number));
      if (first.kind === "not-read") return first;
      const address = first.value;
      let sourcesRead = 0;
      const counted = <Value>(fact: Fact<Value>): Fact<Value> => {
        if (fact.kind === "read") sourcesRead++;
        return fact;
      };
      const readingReview = within(() => review(options, present, address, now, signal)).then(counted);
      const readingTicket = (async (): Promise<Fact<Ticket>> => {
        const store = options.store();
        if (store === undefined) return notRead("Tracked work is unavailable");
        const links = linkedTickets(store, `${present}#${number}`);
        const readAt = now().toISOString();
        const [link] = links;
        if (links.length > 1) return notRead("Two tracked tickets link the pull request");
        if (link === undefined) return read({ kind: "no-tracked-ticket" }, readAt);
        const state = await within(async (): Promise<Fact<LinearTicket>> => {
          const chosen = options.choose(link.key.slice(0, link.key.lastIndexOf("-")));
          if ("refusal" in chosen) return notRead(chosen.refusal);
          const result = await chosen.reader.readTicket(link.key, signal);
          return result.kind === "read" ? read(result.ticket, now().toISOString()) : notRead("reason" in result ? result.reason : result.kind);
        });
        if (state.kind === "read") sourcesRead++;
        return read({ kind: "linked", link, state }, readAt);
      })().catch((error: unknown) => {
        options.diagnostics(error);
        return notRead("Tracked ticket links could not be read");
      });
      const required = await within(async () => {
        const answer = await readRequiredBranch(github, present, number, address.base);
        return "failure" in answer ? notRead(answer.failure) : read(answer.checks, now().toISOString());
      });
      const checks = required.kind === "not-read" ? required : await within(async () => {
        const answer = await readReadinessChecks(github, address, { checks: required.value }, null);
        return answer.answer === "list-not-read" ? notRead(answer.reason) : read(answer, now().toISOString());
      });
      // Verify while independent sources are pending, so a timeout there does not discard completed facts.
      const beforeVerification = sourcesRead;
      let last = await within(() => head(github, owner, name, number));
      const changed = (latest: CommitAddress) => address.head !== latest.head || address.base !== latest.base;
      const change = (latest: CommitAddress): FreshPullReading => ({
        kind: "changed", firstCommit: address.head, lastCommit: latest.head, firstBranch: address.base, lastBranch: latest.base,
      });
      if (last.kind === "not-read") return last;
      if (changed(last.value)) return change(last.value);
      const [reviewFact, ticketFact] = await Promise.all([readingReview, readingTicket]);
      if (sourcesRead !== beforeVerification) {
        last = await within(() => head(github, owner, name, number));
        if (last.kind === "not-read") return last;
        if (changed(last.value)) return change(last.value);
      }
      return { kind: "reading", commit: address.head, branch: address.base, headReadAt: first.readAt, verifiedAt: last.readAt,
        required, checks, review: reviewFact, ticket: ticketFact };
    } finally {
      cancel();
      limit.abort();
      running--;
    }
  };
}
