/** Finds who works on a pull request for a caller that has its head commit and base branch, not its number. */
import { normalizeRepositoryKey, type PullRequestAgentFindMessage, type PullRequestAgentResultMessage } from "@cairn/contract";
import { createRepositoryLookUp, readRepository, type LookUpOptions, type Read } from "./github-lookup.ts";
import { isCurrentLane } from "./operator-asks.ts";
import { roleOf, type PullRequestAgents } from "./pull-request-agents.ts";
import { storedRepositoryNames } from "./repository-names.ts";
import { ticketIndex, type FleetReading } from "./tracked-work-owners.ts";
import { countedFor, newestReads } from "./tracked-work-plan-reading.ts";
import { newestConfirmed, refKey } from "./tracked-work-state.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { record } from "./tracked-work-github.ts";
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
  Promise<Readonly<{ kind: "found"; pulls: readonly Pull[] }> | Readonly<{ kind: "none" }> | Readonly<{ kind: "unread"; reason: string }>>;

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
    const pulls: Pull[] = [];
    for (let pages = 0; pages < MOST_PAGES; pages += 1) {
      const reply = (await page({ repository, base, after }))();
      if (reply.outcome === "refused") return { kind: "unread", reason: `GitHub was not read (${reply.reason})` };
      pulls.push(...reply.pulls.filter((each) => each.headOid === headOid.toLowerCase()));
      if (reply.next === null) return pulls.length === 0 ? { kind: "none" } : { kind: "found", pulls };
      after = reply.next;
    }
    return { kind: "unread", reason: `more than ${MOST_PAGES * 100} open pull requests go into ${base}` };
  };
}

type Tracked = Readonly<{ store(): TrackedWorkStore | undefined }> | undefined;

type Unseen = Readonly<{ reason: string; agent: Extract<Result, { kind: "answer" }>["agents"][number] }>;

/**
 * Why a running lane of this repository may work on the pull request unseen; null when none can. No reason names a lane or a ticket.
 * A lane outside the board doesn't count: the host never reads its links, and branch, title and `gh` name it without them.
 */
function unseenLane(tracked: Tracked, fleet: FleetReading, repository: string, openedAt: string): Unseen | null {
  const store = tracked?.store();
  const names = storedRepositoryNames(store);
  const filed = (name: string) => names.first(normalizeRepositoryKey(name) ?? name).toLowerCase();
  const lanes = fleet.roster.filter((agent) => roleOf(agent) === "lane"
    && (agent.message.githubRepo === undefined || filed(agent.message.githubRepo) === filed(repository)));
  const unread = store === undefined ? undefined : linksReader(store, Date.parse(openedAt));
  for (const { nodeId, message: { name, ticket } } of lanes) {
    const lane = { name, node: nodeId };
    if (!fleet.stamping.has(nodeId)) return { reason: "a lane's ticket was not read", agent: lane };
    // Without a ticket a lane can only be named, and without Linear there are no links to read.
    if (ticket?.status !== "known" || tracked === undefined) continue;
    const reason = unread === undefined ? "tickets are not read on the host" : unread(ticket.key);
    if (reason !== null) return { reason, agent: { ...lane, ticket: ticket.key } };
  }
  return null;
}

/** Reads the board once, and says for each ticket key why its links can't be trusted; null when they can. */
function linksReader(store: TrackedWorkStore, since: number): (key: string) => string | null {
  return store.withObservationRows(() => {
    const entries = countedFor(store.listItems().map((item) => ({ item, evidence: {
      project: store.listObservations("project", item.projectRef), membership: store.listObservations("membership", item.projectRef),
    } })));
    // The index reads only the two lists handed here.
    const issueOf = ticketIndex(entries as unknown as Parameters<typeof ticketIndex>[0]);
    const newest = newestReads(entries);
    const unlisted = entries.some(({ evidence }) => newestConfirmed(evidence.membership) === null
      && newestConfirmed(evidence.project)?.outcome !== "absent");
    return (key) => {
      const issueRef = issueOf(key);
      const member = issueRef && newest.get(refKey(issueRef))?.member;
      if (member === undefined) return unlisted ? "a lane's ticket may be in a project whose tickets were never read" : null;
      // Linear starts a ticket with its first pull request, and only started tickets get their links read again.
      if (member.category !== "started") return null;
      const row = store.readObservation(member.issueRef, { role: "open-links" });
      // A read under way when the pull request opened may have missed it.
      const read = "latest" in row && Date.parse(row.confirmed?.startedAt ?? "") >= since;
      return read ? null : "a lane's ticket links were not read since the pull request opened";
    };
  });
}

type FindOptions = Readonly<{
  agents: Pick<PullRequestAgents, "dispatch">;
  find: FindOpenPullRequest;
  tracked: () => Tracked;
  fleet: () => FleetReading;
  onError: (error: unknown) => void;
}>;

export async function findPullRequestAgent({ agents, find, tracked, fleet }: Omit<FindOptions, "onError">,
  { requestId, repository, headOid, baseBranch }: PullRequestAgentFindMessage, node: string): Promise<Result> {
  const found = await find(repository, headOid, baseBranch);
  if (found.kind !== "found") {
    const reason = found.kind === "none" ? `no open pull request into ${baseBranch} has this commit` : found.reason;
    return { kind: "answer", repository, agents: [], state: found.kind === "none" ? "not-open" : "not-known",
      reason, authorship: { kind: "not-known", reason } };
  }
  const of = async ({ number, openedAt }: Pull): Promise<Result> => {
    const answer = await agents.dispatch({ type: "pull-request-agent.request", requestId, repository, number, operation: { action: "read" } }, node);
    if (answer.kind !== "answer") return answer;
    const unseen = answer.state === "nobody" ? unseenLane(tracked(), fleet(), repository, openedAt) : null;
    if (unseen === null) return { ...answer, number };
    const { authorship } = answer;
    const reason = authorship?.kind === "incomplete" ? authorship.reason : unseen.reason;
    return { ...answer, number, state: "not-known", reason: unseen.reason, agents: [unseen.agent],
      authorship: authorship === undefined || authorship.kind === "not-known" ? { kind: "not-known", reason }
        : { kind: "incomplete", companies: authorship.companies, reason } };
  };
  // Two open pull requests can share a commit and a base: somebody on any of them counts, and nobody has to hold for each.
  const answers: Result[] = [];
  for (const pull of found.pulls) answers.push(await of(pull));
  return answers.reduce((best, answer) => rankOf(answer) < rankOf(best) ? answer : best);
}

const RANKS = ["worker", "orchestrator", "not-known", "not-open", "nobody"];
const rankOf = (result: Result): number => RANKS.indexOf(result.kind === "answer" ? result.state : "not-known");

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
