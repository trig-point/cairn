/** Finds who works on a pull request for a caller that has its head commit and base branch, not its number. */
import type { PullRequestAgentFindMessage, PullRequestAgentResultMessage } from "@cairn/contract";
import { createRepositoryLookUp, readRepository, type LookUpOptions, type Read } from "./github-lookup.ts";
import { isCurrentLane } from "./operator-asks.ts";
import type { PullRequestAgents } from "./pull-request-agents.ts";
import { OPEN_LINKS_REFUSALS } from "./tracked-work-pr-status.ts";
import { confirmedMembers } from "./tracked-work-attention.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { record } from "./tracked-work-github.ts";
import { isOpen } from "./tracked-work-state.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";

type Result = PullRequestAgentResultMessage["result"];
type Asked = Readonly<{ repository: string; base: string; after: string | null }>;
type Pull = Readonly<{ number: number; headOid: string; openedAt: string }>;
type Page = Readonly<{ pulls: readonly Pull[]; next: string | null }>;

/** Newest first, so a just opened pull request is on the first page. */
const QUERY = `query OpenPullRequests($owner: String!, $name: String!, $base: String!, $after: String) {
  rateLimit { cost limit remaining resetAt }
  repository(owner: $owner, name: $name) {
    nameWithOwner databaseId
    pullRequests(states: OPEN, baseRefName: $base, first: 100, after: $after, orderBy: { field: CREATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { number headRefOid createdAt }
    }
  }
}`;
const MOST_PAGES = 5;

function pullOf(node: unknown): Pull | undefined {
  const { number, headRefOid, createdAt } = record(node) ?? {};
  return typeof number === "number" && typeof headRefOid === "string" && typeof createdAt === "string"
    ? { number, headOid: headRefOid.toLowerCase(), openedAt: createdAt } : undefined;
}

/** Anything short of a whole page is a failure, because a missing row would read as "no such pull request". */
function readPage(entry: unknown, errors: Parameters<typeof readRepository>[1], repository: string): Read<Page> {
  const read = readRepository(entry, errors, repository);
  if (read.kind !== "found") return read;
  const list = record(read.found.pullRequests);
  const info = record(list?.pageInfo);
  const nodes = Array.isArray(list?.nodes) ? list.nodes : undefined;
  const pulls = nodes?.map(pullOf).filter((pull) => pull !== undefined);
  if (errors.length > 0 || pulls === undefined || pulls.length !== nodes?.length) return { kind: "failed", reason: "read-error" };
  if (info?.hasNextPage === false) return { kind: "read", facts: { pulls, next: null } };
  return info?.hasNextPage === true && typeof info.endCursor === "string"
    ? { kind: "read", facts: { pulls, next: info.endCursor } } : { kind: "failed", reason: "malformed-response" };
}

export type FindOpenPullRequest = (repository: string, headOid: string, base: string) =>
  Promise<Readonly<{ kind: "found"; pull: Pull }> | Readonly<{ kind: "none" }> | Readonly<{ kind: "unread"; reason: string }>>;

export function createOpenPullRequestFind(options: LookUpOptions): FindOpenPullRequest {
  const page = createRepositoryLookUp<Asked, Page, Page & { outcome: "read" }>(options, {
    noun: "open pull requests",
    query: QUERY,
    variables: ({ base, after }) => ({ base, after }),
    id: (repository, { base, after }) => `${repository} into ${base} after ${after ?? "the start"}`,
    interpret: readPage,
    reply: (facts) => ({ outcome: "read", ...facts }),
    // An earlier "none" says nothing about a pull request opened since.
    keptMilliseconds: 0,
  });
  return async (repository, headOid, base) => {
    let after: string | null = null;
    for (let pages = 0; pages < MOST_PAGES; pages += 1) {
      const reply = (await page({ repository, base, after }))();
      if (reply.outcome === "refused") return { kind: "unread", reason: `GitHub was not read (${reply.reason})` };
      const pull = reply.pulls.find((each) => each.headOid === headOid.toLowerCase());
      if (pull !== undefined) return { kind: "found", pull };
      if (reply.next === null) return { kind: "none" };
      after = reply.next;
    }
    return { kind: "unread", reason: `more than ${MOST_PAGES * 100} open pull requests go into ${base}` };
  };
}

/** Whether every open ticket's links were read since the pull request opened, so that no ticket can hold it unseen. */
function linksReadSince(store: TrackedWorkStore | undefined, openedAt: string): boolean {
  if (store === undefined) return true;
  const since = Date.parse(openedAt);
  return store.withObservationRows(() => store.listItems().every(({ projectRef }) => {
    const members = confirmedMembers({ project: store.listObservations("project", projectRef), membership: store.listObservations("membership", projectRef) });
    return (members ?? []).filter(({ category }) => isOpen(category)).every(({ issueRef }) => {
      const row = store.readObservation(issueRef, { role: "open-links" });
      if (!("latest" in row)) return false;
      // A read that Linear's budget keeps refusing would leave every answer unknown.
      return OPEN_LINKS_REFUSALS.has(row.latest.failure ?? "") || Date.parse(row.confirmed?.readAt ?? "") >= since;
    });
  }));
}

type FindOptions = Readonly<{
  agents: Pick<PullRequestAgents, "dispatch">;
  find: FindOpenPullRequest;
  tracked: () => TrackedWorkStore | undefined;
  onError: (error: unknown) => void;
}>;

export async function findPullRequestAgent({ agents, find, tracked }: Omit<FindOptions, "onError">,
  { requestId, repository, headOid, baseBranch }: PullRequestAgentFindMessage, node: string): Promise<Result> {
  const found = await find(repository, headOid, baseBranch);
  if (found.kind !== "found") {
    return { kind: "answer", repository, agents: [], ...found.kind === "none"
      ? { state: "not-open", reason: `no open pull request into ${baseBranch} has this commit` }
      : { state: "not-known", reason: found.reason } };
  }
  const { number, openedAt } = found.pull;
  const answer = await agents.dispatch({ type: "pull-request-agent.request", requestId, repository, number, operation: { action: "read" } }, node);
  if (answer.kind !== "answer") return answer;
  return answer.state === "nobody" && !linksReadSince(tracked(), openedAt)
    ? { ...answer, number, state: "not-known", reason: "ticket links were not read since the pull request opened" }
    : { ...answer, number };
}

export function pullRequestFindDisposition(options: FindOptions): RouterDispositionTable["pull-request-agent.find"] {
  return {
    kind: "handler",
    handle: async (request: PullRequestAgentFindMessage, context: RouterHandlerContext) => {
      let result: Result;
      try {
        result = context.laneNodeId === undefined || !isCurrentLane(context)
          ? { kind: "error", code: "unauthenticated", detail: "Current lane credential required" }
          : await findPullRequestAgent(options, request, context.laneNodeId);
      } catch (error) {
        options.onError(error);
        result = { kind: "error", code: "unavailable", detail: "Pull request agents unavailable" };
      }
      context.send({ type: "pull-request-agent.result", requestId: request.requestId, result });
    },
  };
}
