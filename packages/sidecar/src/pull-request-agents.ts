import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  fleetParentRefFromWire, fleetParentRefKey, resolveFleetParentRef, roleForAgentName,
  type AgentRole, type GitHubPullRequestResponse, type PullRequestAgentAnswer, type PullRequestAgentRequestMessage, type PullRequestAgentResultMessage,
} from "@cairn/contract";
import type { ExternalRef } from "@cairn/contract/tracked-work";
import { inTransaction, openWalStore } from "./director-inbox.ts";
import type { AttributedAgentStateMessage, FeedConsumer } from "./feed/index.ts";
import type { LookUpPullRequest } from "./github-pull-request-lookup.ts";
import { isCurrentLane } from "./operator-asks.ts";
import type { RouterHandlerContext, RouterDispositionTable } from "./router/router.ts";
import { displayNameOf, type AgentRoleRef, type SenderIdentityStore } from "./sender-identity.ts";
import type { SessionTicketStore } from "./session-ticket-store.ts";
import { confirmedMembers } from "./tracked-work-attention.ts";
import { PR_STATUS_MAX_AGE_MS, READY_LINKS_INTERVAL_MS } from "./tracked-work-limits.ts";
import { ROSTER_NOT_CURRENT, ticketIndex, type FleetReading, type TicketIndex } from "./tracked-work-owners.ts";
import { presentMembers, ticketPrReads, withReadPullRequests } from "./tracked-work-pr-status.ts";
import { lanesOn, laneDoubt, type LaneDoubt } from "./tracked-work-ready-waits.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";

type Operation = PullRequestAgentRequestMessage["operation"];
type Result = PullRequestAgentResultMessage["result"];
type Refusal = Extract<Result, { kind: "error" }>;
type Agent = AttributedAgentStateMessage;
type Roster = FleetReading["roster"];
type Found = PullRequestAgentAnswer["agents"][number];
type Pull = Readonly<{ repository: string; number: number }>;
type Linked = Readonly<{
  lanes: readonly Readonly<{ agent: Agent; ticket: string }>[];
  tickets: ReadonlyMap<string, Readonly<{ issueRef: ExternalRef; key: string }>>;
  shown: string | undefined; unread: boolean; issueOf: TicketIndex;
}>;
/** Who was named for a pull request. Node and name are kept so that a machine that is off still reads as somebody. */
type Entry = Readonly<{ shown: string; keys: readonly string[]; node: string; name: string; since: string; saidBy: string }>;

export type PullRequestAgentsOptions = Readonly<{
  path: string;
  /** A host without an uplink has no lanes to answer about. */
  hosted: boolean;
  feed: Pick<FeedConsumer, "getRoster" | "onRosterComplete">;
  identities: Pick<SenderIdentityStore, "resolvePaneIdentity" | "alternateRef">;
  fleet: () => FleetReading;
  tracked: () => Readonly<{ store(): TrackedWorkStore | undefined; readyTickets?(): ReadonlySet<string> }> | undefined;
  sessions: Pick<SessionTicketStore, "sessionsOf">;
  lookUp: LookUpPullRequest;
  now?: () => number;
  onError: (error: unknown) => void;
}>;

const schema = `CREATE TABLE IF NOT EXISTS pull_request_agents (
  repository TEXT NOT NULL, number INTEGER NOT NULL, shown TEXT NOT NULL,
  key TEXT NOT NULL, other_key TEXT, node TEXT NOT NULL, name TEXT NOT NULL,
  since TEXT NOT NULL, said_by TEXT NOT NULL,
  PRIMARY KEY (repository, number)
) STRICT;`;

const refuse = (code: Refusal["code"], detail: string): Refusal => ({ kind: "error", code, detail });
/** GitHub's names ignore case. */
const oneCase = (repository: string): string => repository.toLowerCase();
const DOUBTS: Readonly<Record<LaneDoubt, string>> = {
  "lanes-not-read": "the agents were not read",
  "machine-list-not-current": "a connected machine's agent list is not current",
  "last-lane-machine-not-reporting": "the machine of the ticket's last lane is not connected",
  "lane-ticket-not-read": "a lane's ticket was not read",
  "host-just-started": "the host just started",
};
const NO_TICKET: ExternalRef = { connectionId: "none", externalId: "none" };
const LINKS_NOT_READ = "the ticket's pull request links were not read";

const nameOf = ({ message }: Agent): string => displayNameOf(message);
/** The rule of `findLane` in the CLI: a director's name wins over a missing stored role. */
function roleOf(agent: Agent): AgentRole {
  const name = nameOf(agent);
  return /(?:^|[-_])director$/u.test(name.toLowerCase()) ? "director" : agent.message.role ?? roleForAgentName(name);
}
const found = (agent: Agent, ticket?: string): Found => ({ name: nameOf(agent), node: agent.nodeId, ...ticket === undefined ? {} : { ticket } });
const sameAgent = (left: Agent, right: Agent): boolean => left.nodeId === right.nodeId && left.message.agentId === right.message.agentId;

export class PullRequestAgents {
  readonly #options: PullRequestAgentsOptions;
  readonly #now: () => number;
  readonly #startedAt: number;
  readonly #stopRefresh: () => void;
  #database: DatabaseSync | undefined;
  #closed: boolean;

  constructor(options: PullRequestAgentsOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#startedAt = this.#now();
    this.#closed = !options.hosted;
    this.#stopRefresh = options.feed.onRosterComplete(() => { this.#refreshListed(); });
  }

  readonly disposition: RouterDispositionTable["pull-request-agent.request"] = {
    kind: "handler",
    handle: async (request: PullRequestAgentRequestMessage, context: RouterHandlerContext) => {
      let result: Result;
      try {
        result = this.#closed ? refuse("unavailable", "Pull request agents unavailable")
          : context.laneNodeId === undefined || !isCurrentLane(context) ? refuse("unauthenticated", "Current lane credential required")
          : await this.dispatch(request, context.laneNodeId);
      } catch (error) {
        this.#options.onError(error);
        result = refuse("unavailable", "Pull request agents unavailable");
      }
      context.send({ type: "pull-request-agent.result", requestId: request.requestId, result });
    },
  };

  async dispatch({ repository, number, operation, paneId }: PullRequestAgentRequestMessage, node: string): Promise<Result> {
    const pull: Pull = { repository, number };
    return operation.action === "read" ? this.#answer(pull) : this.#name(pull, operation, node, paneId);
  }

  close(): void {
    this.#closed = true;
    this.#stopRefresh();
    this.#database?.close();
    this.#database = undefined;
  }

  async #answer(pull: Pull): Promise<PullRequestAgentAnswer> {
    const github = (await this.#options.lookUp(pull))();
    const fleet = this.#options.fleet();
    const entry = this.#entry(pull);
    const linked = this.#linked(pull, fleet);
    const answer = (state: PullRequestAgentAnswer["state"], agents: Found[] = [], reason?: string): PullRequestAgentAnswer =>
      ({ kind: "answer", repository: linked.shown ?? entry?.shown ?? pull.repository, state, agents, ...reason === undefined ? {} : { reason } });

    if (isOver(github)) {
      // Nothing is removed because a read failed, so only GitHub's own word removes an entry.
      if (github.outcome === "read") this.#forget(pull);
      return answer("not-open");
    }
    const named = entry === undefined ? undefined : this.#listed(entry, fleet.roster);
    if (named !== undefined) this.#remember(pull, this.#entryFor(named, entry!.shown, entry!.saidBy, entry!.since));
    const lanes = [
      ...named !== undefined && roleOf(named) === "lane" ? [found(named)] : [],
      ...linked.lanes.filter(({ agent }) => named === undefined || !sameAgent(agent, named)).map(({ agent, ticket }) => found(agent, ticket)),
    ];
    if (lanes.length > 0) return answer("worker", lanes);
    if (named !== undefined) return answer("orchestrator", [found(named)]);
    if (github.outcome === "refused") return answer("not-known", [], `GitHub was not read (${github.reason})`);
    const doubt = this.#doubt(entry, linked, fleet);
    return doubt === null ? answer("nobody") : answer("not-known", [], doubt);
  }

  /** The running lanes whose ticket GitHub links with the pull request, and every started or ready ticket it links. */
  #linked(pull: Pull, fleet: FleetReading): Linked {
    const tracked = this.#options.tracked();
    const lanes: { agent: Agent; ticket: string }[] = [];
    const tickets = new Map<string, Readonly<{ issueRef: ExternalRef; key: string }>>();
    let shown: string | undefined;
    let unread = false;
    const store = tracked?.store();
    if (tracked === undefined || store === undefined) return { lanes, tickets, shown, unread: true, issueOf: (() => undefined) as TicketIndex };
    const items = store.listItems().map((item) => ({ item, evidence: { project: store.listObservations("project", item.projectRef),
      membership: store.listObservations("membership", item.projectRef), keel: [], links: [], merges: [] } }));
    const issueOf = ticketIndex(items);
    const wanted = `${oneCase(pull.repository)}#${pull.number}`;
    const links = (issueRef: ExternalRef) => {
      const reads = ticketPrReads(store, issueRef);
      const match = reads.confirmed?.pullRequests.find(({ prRef }) => oneCase(prRef.externalId) === wanted);
      if (match !== undefined) shown = match.prRef.externalId.slice(0, match.prRef.externalId.lastIndexOf("#"));
      return { reads, linked: match !== undefined };
    };
    for (const agent of fleet.roster) {
      const { ticket } = agent.message;
      if (roleOf(agent) !== "lane" || ticket?.status !== "known") continue;
      const issueRef = issueOf(ticket.key);
      if (issueRef === undefined) continue;
      const { reads, linked } = links(issueRef);
      if (linked && lanesOn(issueRef, { fleet, issueOf }).includes(agent)) {
        lanes.push({ agent, ticket: ticket.key });
      } else if (!linked && (reads.latest === "failed" || reads.latest === "refused" || reads.confirmed === null
        || this.#now() - Date.parse(reads.confirmed.readAt) > READY_LINKS_INTERVAL_MS + PR_STATUS_MAX_AGE_MS)) unread = true;
    }
    for (const { evidence } of items) {
      const members = confirmedMembers(evidence) === undefined ? [] : presentMembers(evidence.membership[0]!);
      for (const { issueRef, identifier } of withReadPullRequests(members, tracked.readyTickets?.() ?? new Set())) {
        if (links(issueRef).linked) tickets.set(identifier, { issueRef, key: identifier });
      }
    }
    return { lanes, tickets, shown, unread, issueOf };
  }

  /** Why an empty answer can't be trusted as "nobody". */
  #doubt(entry: Entry | undefined, linked: Linked, fleet: FleetReading): string | null {
    if (entry !== undefined && fleet.notReporting.has(entry.node)) {
      return `${entry.name}'s machine ${fleet.notReporting.get(entry.node)!.machine} is not connected`;
    }
    const input = { fleet, issueOf: linked.issueOf, isNameOf: () => false, now: this.#now(), startedAt: this.#startedAt };
    const general = laneDoubt(NO_TICKET, undefined, input);
    if (general !== null) return DOUBTS[general];
    for (const { issueRef, key } of linked.tickets.values()) {
      const sessions = this.#options.sessions.sessionsOf([key]);
      if (sessions.kind !== "read") return "the ticket's last lane was not read";
      const [last] = [...sessions.sessions].sort((left, right) => right.lastSeenMs - left.lastSeenMs);
      if (last === undefined) continue;
      const doubt = laneDoubt(issueRef, { issueRef, planKey: key, since: null, cover: { kind: "lane", node: last.nodeId, name: "" } }, input);
      if (doubt !== null) return DOUBTS[doubt];
    }
    return linked.unread ? LINKS_NOT_READ : null;
  }

  #name(pull: Pull, operation: Exclude<Operation, { action: "read" }>, node: string, paneId: string | undefined): Result {
    const fleet = this.#options.fleet();
    const { roster } = fleet;
    const caller = paneId === undefined ? undefined : roster.find((agent) => agent.nodeId === node && agent.message.paneId === paneId
      && this.#keysOf(agent).length > 0);
    // A pane that matches no agent is never taken for the operator.
    if (paneId !== undefined && caller === undefined) return refuse("refused", "Agent pane unavailable");
    const asked = operation.action === "name" ? operation : undefined;
    let target = caller;
    if (asked?.agent !== undefined) {
      const matches = roster.filter((agent) => nameOf(agent) === asked?.agent && (asked?.machine === undefined || agent.nodeId === asked?.machine));
      if (matches.length > 1) return refuse("invalid", `${asked?.agent} is on several machines or ambiguous; add --machine`);
      if (matches.length === 0) {
        return refuse("invalid", fleet.notReporting.size === 0 ? `unknown agent ${asked?.agent}` : `${asked?.agent} is not listed, and not every machine reports`);
      }
      target = matches[0];
    }
    if (target === undefined) return refuse("invalid", "Name an agent");
    const entry = this.#entry(pull);
    const current = entry === undefined ? undefined : this.#listed(entry, roster);
    const same = current !== undefined && sameAgent(current, target);
    // A late report from gh never undoes a handover.
    if (operation.action === "opened" && entry !== undefined && !same) return refuse("refused", `${entry.name} is already named for this pull request`);
    const problem = caller === undefined ? null : this.#mayName(caller, target, operation.action, { entry, current, same, fleet });
    if (problem !== null) return refuse("refused", problem);
    const saidBy = caller === undefined ? "operator" : nameOf(caller);
    // gh read the name from GitHub's own address.
    const shown = operation.action === "opened" ? pull.repository : entry?.shown ?? pull.repository;
    this.#remember(pull, this.#entryFor(target, shown, saidBy, same ? entry!.since : new Date(this.#now()).toISOString()));
    return { kind: "named", repository: shown, name: nameOf(target), node: target.nodeId };
  }

  #mayName(caller: Agent, target: Agent, action: "name" | "opened",
    { entry, current, same, fleet }: Readonly<{ entry: Entry | undefined; current: Agent | undefined; same: boolean; fleet: FleetReading }>): string | null {
    const role = roleOf(caller);
    if (role === "director") return null;
    const self = sameAgent(caller, target);
    if (role === "orchestrator") {
      return self || this.#isParent(caller, target, fleet.roster) ? null : `${nameOf(caller)} may name itself and its own lanes`;
    }
    if (!self) return "A lane may name only itself";
    // Opening the pull request proves the work; the ticket rule keeps a review lane from claiming somebody else's.
    if (action === "name" && caller.message.ticket?.status !== "known") return "A lane without a ticket can't name itself";
    if (entry === undefined || same) return null;
    if (current !== undefined) return roleOf(current) === "lane" ? `The worker lane ${nameOf(current)} is named for it and runs` : null;
    const ended = !fleet.notReporting.has(entry.node) && ![...fleet.notReporting.values()].some(({ reason }) => ROSTER_NOT_CURRENT.has(reason));
    return ended ? null : `${entry.name} is named for it and its machine can't be checked`;
  }

  #isParent(parent: Agent, child: Agent, roster: Roster): boolean {
    const { parentRef, parentAgentId, parentLinksUnavailable } = child.message;
    if (parentLinksUnavailable === true) return false;
    if (parentRef === undefined) return child.nodeId === parent.nodeId && parentAgentId === parent.message.agentId;
    const agents = roster.map(({ nodeId, message }) => ({ nodeId, agentId: message.agentId, name: message.agentName ?? "",
      agentKind: message.agentKind, sessionId: message.sessionId, cairnAgentId: message.cairnAgentId, cairnAgentIdStatus: message.cairnAgentIdStatus }));
    const resolved = resolveFleetParentRef(agents, fleetParentRefFromWire(parentRef));
    return resolved?.nodeId === parent.nodeId && resolved.agentId === parent.message.agentId;
  }

  /** The agent's Cairn ID and session, so it is found under either one. */
  #keysOf(agent: Agent): string[] {
    const roster = this.#options.feed.getRoster({ completedOnly: true });
    const identity = this.#options.identities.resolvePaneIdentity(agent.nodeId, agent.message.paneId, roster);
    if (identity === undefined) return [];
    const alternate = this.#options.identities.alternateRef(identity.ref, roster);
    return [identity.ref, ...alternate === undefined ? [] : [alternate]].map((ref: AgentRoleRef) => fleetParentRefKey(fleetParentRefFromWire(ref)));
  }

  #listed(entry: Entry, roster: Roster, keysOf = (agent: Agent) => this.#keysOf(agent)): Agent | undefined {
    return roster.find((agent) => agent.nodeId === entry.node && keysOf(agent).some((key) => entry.keys.includes(key)));
  }

  #entryFor(agent: Agent, shown: string, saidBy: string, since: string): Entry {
    return { shown, keys: this.#keysOf(agent), node: agent.nodeId, name: nameOf(agent), since, saidBy };
  }

  #refreshListed(): void {
    if (this.#closed || this.#database === undefined) return;
    try {
      const { roster } = this.#options.fleet();
      const known = new Map<Agent, string[]>();
      const keysOf = (agent: Agent) => known.get(agent) ?? known.set(agent, this.#keysOf(agent)).get(agent)!;
      for (const row of this.#database.prepare("SELECT repository, number FROM pull_request_agents").all()) {
        const pull = { repository: String(row.repository), number: Number(row.number) };
        const entry = this.#entry(pull)!;
        const agent = this.#listed(entry, roster, keysOf);
        if (agent !== undefined) this.#remember(pull, { ...entry, keys: keysOf(agent), name: nameOf(agent) });
      }
    } catch (error) { this.#options.onError(error); }
  }

  #store(): DatabaseSync {
    return this.#database ??= openWalStore(this.#options.path, "pull request agents", schema);
  }

  #entry({ repository, number }: Pull): Entry | undefined {
    const row = this.#store().prepare("SELECT * FROM pull_request_agents WHERE repository = ? AND number = ?").get(oneCase(repository), number);
    return row === undefined ? undefined : { shown: String(row.shown), keys: [row.key, row.other_key].flatMap((key) => key === null ? [] : [String(key)]),
      node: String(row.node), name: String(row.name), since: String(row.since), saidBy: String(row.said_by) };
  }

  #remember(pull: Pull, entry: Entry): void {
    // Each write is a full disk sync, and this runs at every agent list.
    if (isDeepStrictEqual(this.#entry(pull), entry)) return;
    const { repository, number } = pull;
    const { shown, keys, node, name, since, saidBy } = entry;
    const db = this.#store();
    const [key, other] = keys;
    if (key === undefined) throw new Error("The agent has no Cairn ID or session");
    inTransaction(db, () => db.prepare("INSERT OR REPLACE INTO pull_request_agents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(oneCase(repository), number, shown, key, other ?? null, node, name, since, saidBy));
  }

  #forget({ repository, number }: Pull): void {
    this.#store().prepare("DELETE FROM pull_request_agents WHERE repository = ? AND number = ?").run(oneCase(repository), number);
  }
}

/** Closed, merged or unknown to GitHub. */
function isOver(reply: GitHubPullRequestResponse): boolean {
  return reply.outcome === "refused" ? reply.reason === "not-found" : reply.pullRequest.state === "closed" || reply.pullRequest.state === "merged";
}
