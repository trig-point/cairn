import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  companyOf, fleetParentRefFromWire, parseReviewSeatId, plainName, providerCompanies, resolveFleetParentRef, roleForAgentName, stableAgentRef, supportedAgentKindFor,
  type AgentRole, type GitHubPullRequestResponse, type PullRequestAgentAnswer, type PullRequestAgentRequestMessage, type PullRequestAgentResultMessage,
  type PullRequestAuthorship,
} from "@cairn/contract";
import { REVIEW_COMPANIES, type ReviewCompany } from "@cairn/contract/review-panel";
import type { ExternalRef } from "@cairn/contract/tracked-work";
import { inTransaction, openWalStore } from "./director-inbox.ts";
import type { AttributedAgentStateMessage, FeedConsumer } from "./feed/index.ts";
import type { LookUpPullRequest } from "./github-pull-request-lookup.ts";
import { isCurrentLane } from "./operator-asks.ts";
import { filedAddress, storedRepositoryNames, type RepositoryNames } from "./repository-names.ts";
import type { RouterHandlerContext, RouterDispositionTable } from "./router/router.ts";
import { displayNameOf } from "./sender-identity.ts";
import type { SessionTicketStore } from "./session-ticket-store.ts";
import { confirmedMembers } from "./tracked-work-attention.ts";
import { ROSTER_NOT_CURRENT, type FleetReading } from "./tracked-work-owners.ts";
import { laneDoubt, type LaneDoubt } from "./tracked-work-ready-waits.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";

type Operation = PullRequestAgentRequestMessage["operation"];
type Result = PullRequestAgentResultMessage["result"];
type Refusal = Extract<Result, { kind: "error" }>;
type Agent = AttributedAgentStateMessage;
type Roster = FleetReading["roster"];
type Found = PullRequestAgentAnswer["agents"][number];
type Tickets = Readonly<{ keys: Set<string>; shown: string | undefined }>;
/** The state and agents of one open pull request, as the command answers them. */
export type PullRequestWorkers = Pick<PullRequestAgentAnswer, "state" | "agents" | "reason">;
type Pull = Readonly<{ repository: string; number: number }>;
/** Who was named for a pull request. Node and name are kept so that a machine that is off still reads as somebody. */
type Entry = Readonly<{ shown: string; node: string; name: string; since: string; saidBy: string }> & Keys;
/** Neither names a machine, so an agent that was moved is still found. */
type Keys = Readonly<{ cairnId: string | null; session: string | null }>;

type PullRequestAgentsOptions = Readonly<{
  afterOpen?: (start: () => void) => void;
  path: string;
  /** A host without an uplink has no lanes to answer about. */
  hosted: boolean;
  feed: Pick<FeedConsumer, "getRoster" | "onRosterComplete">;
  fleet: () => FleetReading;
  tracked: () => Readonly<{ store(): TrackedWorkStore | undefined; readyTickets?(): ReadonlySet<string> }> | undefined;
  sessions: Pick<SessionTicketStore, "sessionsOf">;
  lookUp: LookUpPullRequest;
  now?: () => number;
  onError: (error: unknown) => void;
}>;

const schema = `CREATE TABLE IF NOT EXISTS pull_request_agents (
  repository TEXT NOT NULL, number INTEGER NOT NULL, shown TEXT NOT NULL,
  cairn_id TEXT, session TEXT, node TEXT NOT NULL, name TEXT NOT NULL,
  since TEXT NOT NULL, said_by TEXT NOT NULL,
  PRIMARY KEY (repository, number)
) STRICT;
CREATE TABLE IF NOT EXISTS pull_request_author_families (
  repository TEXT NOT NULL, number INTEGER NOT NULL, family TEXT NOT NULL,
  PRIMARY KEY (repository, number, family)
) STRICT;
CREATE TABLE IF NOT EXISTS pull_request_author_sessions (
  agent TEXT NOT NULL, repository TEXT NOT NULL, number INTEGER NOT NULL, ticket TEXT NOT NULL,
  PRIMARY KEY (agent, repository, number, ticket)
) STRICT;
CREATE INDEX IF NOT EXISTS pull_request_author_sessions_pull ON pull_request_author_sessions(repository, number);`;

const UNKNOWN_COMPANY = "unknown";
const NAMED_AUTHOR_OBSERVED = "named-author-observed";
type AuthorFamily = ReviewCompany | typeof UNKNOWN_COMPANY | typeof NAMED_AUTHOR_OBSERVED;
const UNKNOWN_MODEL = "An author's model company is unknown";
const reviewCompanies: ReadonlySet<string> = new Set(REVIEW_COMPANIES);
const isCompany = (value: string): value is ReviewCompany => reviewCompanies.has(value);
function modelCompany(model: string): ReviewCompany | undefined {
  const known = companyOf(model);
  if (known !== undefined) return known;
  const normalized = plainName(model);
  return normalized === "grok" ? parseReviewSeatId(normalized)?.company : undefined;
}
const storedCompany = (value: string): ReviewCompany | undefined =>
  value === "muse" ? "meta" : isCompany(value) ? value : modelCompany(value);

function observedFamilies(agent: Agent["message"] | undefined, savedSession: string | null = null): AuthorFamily[] {
  const session: unknown = savedSession === null ? null : JSON.parse(savedSession);
  const sessionKind: unknown = Array.isArray(session) ? session[0] : undefined;
  const program = agent?.agentKind ?? supportedAgentKindFor(typeof sessionKind === "string" ? sessionKind : undefined);
  const model = agent?.model;
  const priorModel = agent?.agentSwitch?.launch?.from?.model;
  const current = model === undefined ? undefined : modelCompany(model);
  const prior = priorModel === undefined ? undefined : modelCompany(priorModel);
  const fallback = program === undefined ? undefined : providerCompanies[program];
  const company = current ?? (prior !== undefined && model === undefined ? prior : fallback);
  const uncertain = current === undefined && (model !== undefined || priorModel !== undefined || program === "codex" || program === "muse" || company === undefined)
    || priorModel !== undefined && prior === undefined;
  const families: (AuthorFamily | undefined)[] = [company, prior, uncertain ? UNKNOWN_COMPANY : undefined];
  return [...new Set(families.filter(value => value !== undefined))];
}

const refuse = (code: Refusal["code"], detail: string): Refusal => ({ kind: "error", code, detail });
/** GitHub's names ignore case. */
const oneCase = (repository: string): string => repository.toLowerCase();
/** A renamed repository's entries are kept under its present name. */
const keptUnder = ({ repository, number }: Pull, names: RepositoryNames): Pull => ({ repository: names.linkOf(repository)?.present ?? repository, number });
const DOUBTS: Readonly<Record<LaneDoubt, string>> = {
  "lanes-not-read": "the agents were not read",
  "machine-list-not-current": "a connected machine's agent list is not current",
  "last-lane-machine-not-reporting": "the machine of the ticket's last lane is not connected",
  "lane-ticket-not-read": "a lane's ticket was not read",
  "host-just-started": "the host just started",
};
const NO_TICKET: ExternalRef = { connectionId: "none", externalId: "none" };
const TICKET_KEYS = /(?<![A-Za-z0-9])[A-Za-z][A-Za-z0-9]*-[1-9]\d*(?![A-Za-z0-9])/gu;
const SWEEP_PER_LIST = 3;
const SWEEP_AGAIN_MS = 3_600_000;

const nameOf = ({ message }: Agent): string => displayNameOf(message);
/** The rule of `findLane` in the CLI: a director's name wins over a missing stored role. */
export function roleOf(agent: Agent): AgentRole {
  const name = nameOf(agent);
  return /(?:^|[-_])director$/u.test(name.toLowerCase()) ? "director" : agent.message.role ?? roleForAgentName(name);
}
const found = (agent: Agent, ticket?: string): Found => ({ name: nameOf(agent), node: agent.nodeId, ...ticket === undefined ? {} : { ticket } });
const sameAgent = (left: Agent, right: Agent): boolean => left.nodeId === right.nodeId && left.message.agentId === right.message.agentId;
function keysOf({ nodeId, message: { agentKind, sessionId, cairnAgentId, cairnAgentIdStatus } }: Agent): Keys {
  const lasting = stableAgentRef({ nodeId, agentKind, sessionId, cairnAgentId, cairnAgentIdStatus });
  return { cairnId: lasting?.kind === "cairn" ? lasting.value : null, session: stableAgentRef({ nodeId, agentKind, sessionId })?.value ?? null };
}
const hasKey = ({ cairnId, session }: Keys): boolean => cairnId !== null || session !== null;
const authorKeys = (agent: Agent): string[] => {
  const { cairnId, session } = keysOf(agent);
  return [...cairnId === null ? [] : [`cairn:${cairnId}`], ...session === null ? [] : [`session:${session}`]];
};
type TicketLane = Readonly<{ agent: Agent; ticket: string }>;
const ticketAuthors = (keys: ReadonlySet<string>, fleet: FleetReading): TicketLane[] => fleet.roster.flatMap((agent) => {
  const { ticket } = agent.message;
  return roleOf(agent) === "lane" && fleet.stamping.has(agent.nodeId) && ticket?.status === "known" && keys.has(ticket.key.toUpperCase())
    ? [{ agent, ticket: ticket.key }] : [];
});
/** A Cairn ID wins over a session, and the stored machine decides among equals. */
function listed(entry: Entry, roster: Roster): Agent | undefined {
  const byCairnId = entry.cairnId === null ? [] : roster.filter((agent) => keysOf(agent).cairnId === entry.cairnId);
  const matches = byCairnId.length > 0 ? byCairnId : roster.filter((agent) => {
    const { cairnId, session } = keysOf(agent);
    return session !== null && session === entry.session && (cairnId === null || entry.cairnId === null);
  });
  return matches.find(({ nodeId }) => nodeId === entry.node) ?? matches[0];
}
/** A key that is unbound for a moment is kept. */
const seenAs = (entry: Entry, agent: Agent): Entry => {
  const { cairnId, session } = keysOf(agent);
  return { ...entry, cairnId: cairnId ?? entry.cairnId, session: session ?? entry.session, node: agent.nodeId, name: nameOf(agent) };
};
const notStarted = (agent: Agent): Refusal => refuse("refused", `${nameOf(agent)} has just started and has no ID yet; try again`);

export class PullRequestAgents {
  readonly #options: PullRequestAgentsOptions;
  readonly #now: () => number;
  readonly #startedAt: number;
  #stopRefresh = () => {};
  /** When GitHub was last asked about an entry whose agent is gone. */
  readonly #swept = new Map<string, number>();
  #database: DatabaseSync | undefined;
  #closed: boolean;

  constructor(options: PullRequestAgentsOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#startedAt = this.#now();
    this.#closed = !options.hosted;
    (options.afterOpen ?? (start => start()))(() => { this.#stopRefresh = options.feed.onRosterComplete(nodeId => this.#refreshListed(nodeId)); });
    // After a restart the entries are refreshed before anybody asks.
    try { if (!this.#closed && existsSync(options.path)) this.#store(); } catch (error) { options.onError(error); }
  }

  authorFamilies(pull: Pull): ReviewCompany[] {
    if (this.#closed) return [];
    const names = this.#names(), kept = keptUnder(pull, names), entry = this.#entry(kept);
    const named = entry === undefined ? undefined : listed(entry, this.#options.fleet().roster);
    const authorship = this.#authorship(kept, names, entry, named?.message);
    return authorship.kind === "not-known" ? [] : authorship.companies;
  }

  #authorship(kept: Pull, names: RepositoryNames, entry?: Entry, named?: Agent["message"], doubt?: string): PullRequestAuthorship {
    const saved = this.#store().prepare("SELECT family FROM pull_request_author_families WHERE repository IN (SELECT value FROM json_each(?)) AND number = ?")
      .all(JSON.stringify((names.linkOf(kept.repository)?.names ?? [kept.repository]).map(oneCase)), kept.number).map(row => String(row.family));
    const live = named !== undefined || (entry !== undefined && !saved.includes(NAMED_AUTHOR_OBSERVED)) ? observedFamilies(named, entry?.session) : [];
    const normalized = [...saved, ...live].filter(family => family !== NAMED_AUTHOR_OBSERVED).map(storedCompany);
    const companies = [...new Set(normalized.filter(company => company !== undefined))].sort();
    const reason = normalized.includes(undefined) ? UNKNOWN_MODEL : doubt;
    if (companies.length === 0) return { kind: "not-known", reason: reason ?? "No author companies were recorded" };
    return reason === undefined ? { kind: "complete", companies } : { kind: "incomplete", companies, reason };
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
    const names = this.#names();
    this.#moveRenamed(names);
    const kept = keptUnder(pull, names);
    const entry = this.#entry(kept);
    const { keys, shown } = this.#tickets(pull, github, names);
    const answer = (state: PullRequestAgentAnswer["state"], agents: Found[] = [], reason?: string, authorDoubt = reason): PullRequestAgentAnswer =>
      ({ kind: "answer", repository: names.linkOf(pull.repository)?.present ?? shown ?? entry?.shown ?? pull.repository, state, agents,
        authorship: this.#authorship(kept, names, entry, undefined, authorDoubt), ...reason === undefined ? {} : { reason } });

    if (isOver(github)) {
      // Nothing is removed because a read failed, so only GitHub's own word removes an entry.
      if (entry !== undefined) this.#forgetIfNewer(kept, entry, github);
      if (entry === undefined && github.outcome === "read") this.#forgetAuthorSessions(kept);
      return answer("not-open");
    }
    const named = entry === undefined ? undefined : listed(entry, fleet.roster);
    if (named !== undefined) this.#remember(kept, seenAs(entry!, named), named.message);
    const ticketLanes = ticketAuthors(keys, fleet);
    this.#rememberTicketAuthors(kept, ticketLanes);
    const { state, agents, reason } = this.#whoWorks({ entry, named, keys, ticketLanes, fleet, unread: github.outcome === "refused" ? github.reason : undefined });
    const authorDoubt = reason ?? (github.outcome === "refused" ? `GitHub was not read (${github.reason})`
      : state === "nobody" ? undefined : this.#doubt(named === undefined ? entry : undefined, keys, fleet) ?? undefined);
    return answer(state, agents, reason, authorDoubt);
  }

  /** The same rules for the board, from what is stored: it names nobody and asks GitHub nothing. One reader reads the links once. */
  reader(): (pull: Pull) => PullRequestWorkers {
    const fleet = this.#options.fleet();
    const names = this.#names();
    this.#moveRenamed(names);
    let links: ReadonlyMap<string, Tickets> | undefined;
    return (pull) => {
      const kept = keptUnder(pull, names);
      const entry = this.#entry(kept);
      const named = entry === undefined ? undefined : listed(entry, fleet.roster);
      links ??= this.#links(names);
      const keys = links.get(oneCase(filedAddress(`${pull.repository}#${pull.number}`, names)))?.keys ?? new Set<string>();
      const ticketLanes = ticketAuthors(keys, fleet);
      this.#rememberTicketAuthors(kept, ticketLanes);
      return this.#whoWorks({ entry, named, keys, ticketLanes, fleet, unread: undefined });
    };
  }

  #whoWorks({ entry, named, keys, ticketLanes, fleet, unread }: Readonly<{
    entry: Entry | undefined; named: Agent | undefined; keys: ReadonlySet<string>; ticketLanes: readonly TicketLane[]; fleet: FleetReading; unread: string | undefined;
  }>): PullRequestWorkers {
    const lanes = [
      ...named !== undefined && roleOf(named) === "lane" ? [found(named)] : [],
      ...ticketLanes.filter(({ agent }) => named === undefined || !sameAgent(agent, named)).map(({ agent, ticket }) => found(agent, ticket)),
    ];
    if (lanes.length > 0) return { state: "worker", agents: lanes };
    if (named !== undefined) return { state: "orchestrator", agents: [found(named)] };
    if (unread !== undefined) return { state: "not-known", agents: [], reason: `GitHub was not read (${unread})` };
    const doubt = this.#doubt(entry, keys, fleet);
    return doubt === null ? { state: "nobody", agents: [] } : { state: "not-known", agents: [], reason: doubt };
  }

  /** The ticket keys in the branch and title, and of every ticket whose stored links hold the pull request. */
  #tickets(pull: Pull, github: GitHubPullRequestResponse, names: RepositoryNames): Tickets {
    const text = github.outcome === "read" ? `${github.pullRequest.headBranch ?? ""} ${github.pullRequest.title}` : "";
    const linked = this.#links(names).get(oneCase(filedAddress(`${pull.repository}#${pull.number}`, names)));
    return { keys: new Set([...(text.match(TICKET_KEYS) ?? []).map((key) => key.toUpperCase()), ...linked?.keys ?? []]), shown: linked?.shown };
  }

  /** Every linked pull request with the tickets that link it, under the repository's first name. */
  #links(names: RepositoryNames): ReadonlyMap<string, Tickets> {
    const links = new Map<string, Tickets>();
    const store = this.#options.tracked()?.store();
    if (store === undefined) return links;
    const add = (identifier: string, { externalId }: ExternalRef): void => {
      const address = oneCase(filedAddress(externalId, names));
      const keys = links.get(address)?.keys ?? new Set<string>();
      links.set(address, { keys: keys.add(identifier.toUpperCase()), shown: externalId.slice(0, externalId.lastIndexOf("#")) });
    };
    store.withObservationRows(() => {
      for (const { projectRef } of store.listItems()) {
        const members = confirmedMembers({ project: store.listObservations("project", projectRef), membership: store.listObservations("membership", projectRef) });
        for (const { issueRef, identifier } of members ?? []) {
          // A completed ticket keeps its pull requests under "links".
          for (const { confirmed } of [...store.listObservations("open-links", issueRef), ...store.listObservations("links", issueRef)]) {
            for (const { prRef } of confirmed?.snapshot?.links ?? []) add(identifier, prRef);
          }
        }
      }
    });
    return links;
  }

  /** Why an empty answer can't be trusted as "nobody". */
  #doubt(entry: Entry | undefined, keys: ReadonlySet<string>, fleet: FleetReading): string | null {
    if (entry !== undefined && fleet.notReporting.has(entry.node)) {
      return `${entry.name}'s machine ${fleet.notReporting.get(entry.node)!.machine} is not connected`;
    }
    const renewed = entry === undefined ? undefined : fleet.roster.find((agent) => agent.nodeId === entry.node && nameOf(agent) === entry.name);
    if (renewed !== undefined) return `${entry!.name} on ${renewed.nodeId} may run with a new session`;
    const input = { fleet, issueOf: () => undefined, isNameOf: () => false, now: this.#now(), startedAt: this.#startedAt };
    const general = laneDoubt(NO_TICKET, undefined, input);
    if (general !== null) return DOUBTS[general];
    if (keys.size === 0) return null;
    const sessions = this.#options.sessions.sessionsOf([...keys]);
    if (sessions.kind !== "read") return "the ticket's last lane was not read";
    for (const { key, nodeId, sessionId } of sessions.sessions.filter((session) => session.open)) {
      const running = sessionId === null ? undefined : fleet.roster.find(({ message }) => message.sessionId === sessionId);
      const cover = { kind: "lane" as const, node: running?.nodeId ?? nodeId, name: running?.message.name ?? "" };
      const doubt = laneDoubt(NO_TICKET, { issueRef: NO_TICKET, planKey: key, since: null, cover }, input);
      if (doubt !== null) return DOUBTS[doubt];
    }
    return null;
  }

  #name(pull: Pull, operation: Exclude<Operation, { action: "read" }>, node: string, paneId: string | undefined): Result {
    const fleet = this.#options.fleet();
    const { roster } = fleet;
    const caller = paneId === undefined ? undefined : roster.find((agent) => agent.nodeId === node && agent.message.paneId === paneId);
    // A pane that matches no agent is never taken for the operator.
    if (paneId !== undefined && caller === undefined) return refuse("refused", "Agent pane unavailable");
    const target = this.#target(operation, caller, fleet);
    if (!("nodeId" in target)) return target;
    const keys = keysOf(target);
    if (!hasKey(keys)) return notStarted(target);
    const names = this.#names();
    this.#moveRenamed(names);
    const kept = keptUnder(pull, names);
    const entry = this.#entry(kept);
    const current = entry === undefined ? undefined : listed(entry, roster);
    const same = current !== undefined && sameAgent(current, target);
    // A late report from gh never undoes a handover.
    if (operation.action === "opened" && entry !== undefined && !same) return refuse("already-named", `${entry.name} is already named for this pull request`);
    const problem = caller === undefined ? null : this.#mayName(caller, target, operation.action, { entry, current, same, fleet });
    if (problem !== null) return refuse("refused", problem);
    return this.#keep(kept, target, { action: operation.action, caller, entry, same });
  }

  #target(operation: Exclude<Operation, { action: "read" }>, caller: Agent | undefined, fleet: FleetReading): Agent | Refusal {
    const asked = operation.action === "name" ? operation : undefined;
    let target = caller;
    if (asked?.agent !== undefined) {
      const matches = fleet.roster.filter((agent) => nameOf(agent) === asked?.agent && (asked?.machine === undefined || agent.nodeId === asked?.machine));
      if (matches.length > 1) return refuse("invalid", `${asked?.agent} is on several machines or ambiguous; add --machine`);
      if (matches.length === 0) {
        return refuse("invalid", fleet.notReporting.size === 0 ? `unknown agent ${asked?.agent}` : `${asked?.agent} is not listed, and not every machine reports`);
      }
      target = matches[0];
    }
    return target ?? refuse("invalid", "Name an agent");
  }

  #keep(pull: Pull, target: Agent,
    { action, caller, entry, same }: Readonly<{ action: "name" | "opened"; caller: Agent | undefined; entry: Entry | undefined; same: boolean }>): Result {
    const saidBy = caller === undefined ? "operator" : nameOf(caller);
    // gh read the name from GitHub's own address.
    const shown = action === "opened" ? pull.repository : entry?.shown ?? pull.repository;
    const since = same ? entry!.since : new Date(this.#now()).toISOString();
    this.#remember(pull, { ...same ? seenAs(entry!, target) : { ...keysOf(target), node: target.nodeId, name: nameOf(target) }, shown, saidBy, since },
      target.message, same ? undefined : entry);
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

  /** Looks only at the agents of the machine whose list came in. */
  #refreshListed(nodeId: string): void {
    if (this.#closed || this.#database === undefined) return;
    try {
      const { roster, notReporting } = this.#options.fleet();
      this.#moveRenamed(this.#names());
      const present: [Pull, Entry, Agent["message"], boolean][] = [];
      const gone: [Pull, Entry][] = [];
      for (const row of this.#database.prepare("SELECT * FROM pull_request_agents").all()) {
        const pull = { repository: String(row.repository), number: Number(row.number) };
        const entry = entryOf(row);
        const agent = listed(entry, roster);
        if (agent === undefined) {
          // A list the fleet reading doesn't have yet proves nobody gone.
          if (entry.node === nodeId && !notReporting.has(nodeId)) gone.push([pull, entry]);
          continue;
        }
        if (agent.nodeId !== nodeId) continue;
        const next = seenAs(entry, agent);
        present.push([pull, next, agent.message, !isDeepStrictEqual(next, entry)]);
      }
      if (present.length > 0) inTransaction(this.#database, () => {
        for (const [pull, entry, agent, changed] of present) {
          if (changed) this.#write(pull, entry);
          this.#rememberNamedAuthor(pull, entry, agent);
        }
      });
      this.#refreshTicketAuthors(roster.filter(agent => agent.nodeId === nodeId));
      void this.#sweep(gone);
    } catch (error) { this.#options.onError(error); }
  }

  /** Removes the entries of closed pull requests that nobody asks about, a few for each list. */
  async #sweep(gone: readonly [Pull, Entry][]): Promise<void> {
    const due = gone.filter(([pull]) => this.#now() - (this.#swept.get(`${pull.repository}#${pull.number}`) ?? -SWEEP_AGAIN_MS) >= SWEEP_AGAIN_MS)
      .slice(0, SWEEP_PER_LIST);
    for (const [pull] of due) this.#swept.set(`${pull.repository}#${pull.number}`, this.#now());
    try {
      for (const [pull, entry] of due) {
        const github = (await this.#options.lookUp(pull))();
        if (this.#closed) return;
        // Somebody may have been named while GitHub answered.
        if (isDeepStrictEqual(this.#entry(pull), entry)) this.#forgetIfNewer(pull, entry, github);
      }
    } catch (error) { this.#options.onError(error); }
  }

  #store(): DatabaseSync {
    if (this.#closed) throw new Error("Pull request agents are closed");
    return this.#database ??= openWalStore(this.#options.path, "pull request agents", schema);
  }

  /** Parses the whole stored review answer, so read once for each question or agent list. */
  #names(): RepositoryNames {
    return storedRepositoryNames(this.#options.tracked()?.store());
  }

  /** Runs on every agent list too, so no row stays under a name that `cairn repository forget` gives up later. */
  #moveRenamed(names: RepositoryNames): void {
    const database = this.#store();
    const former = database.prepare("SELECT * FROM pull_request_agents").all().flatMap((row) => {
      const from = { repository: String(row.repository), number: Number(row.number) };
      const to = keptUnder(from, names);
      return oneCase(to.repository) === from.repository ? [] : [{ from, to, entry: { ...entryOf(row), shown: to.repository } }];
    });
    const renamed = database.prepare("SELECT DISTINCT repository FROM pull_request_author_families").all().flatMap(row => {
      const from = String(row.repository), to = oneCase(names.present(from));
      return from === to ? [] : [{ from, to }];
    });
    if (former.length === 0 && renamed.length === 0) return;
    inTransaction(database, () => {
      for (const { from, to } of renamed) {
        database.prepare("INSERT OR IGNORE INTO pull_request_author_families SELECT ?, number, family FROM pull_request_author_families WHERE repository = ?").run(to, from);
        database.prepare("DELETE FROM pull_request_author_families WHERE repository = ?").run(from);
        database.prepare("INSERT OR IGNORE INTO pull_request_author_sessions SELECT agent, ?, number, ticket FROM pull_request_author_sessions WHERE repository = ?").run(to, from);
        database.prepare("DELETE FROM pull_request_author_sessions WHERE repository = ?").run(from);
      }
      for (const { from, to, entry } of former) {
        const standing = this.#entry(to);
        if (standing === undefined || standing.since < entry.since) this.#write(to, entry);
        this.#delete(from);
      }
    });
  }

  #delete({ repository, number }: Pull): void {
    this.#store().prepare("DELETE FROM pull_request_agents WHERE repository = ? AND number = ?").run(oneCase(repository), number);
  }

  #entry({ repository, number }: Pull): Entry | undefined {
    const row = this.#store().prepare("SELECT * FROM pull_request_agents WHERE repository = ? AND number = ?").get(oneCase(repository), number);
    return row === undefined ? undefined : entryOf(row);
  }

  #remember(pull: Pull, entry: Entry, agent: Agent["message"], replaced?: Entry): void {
    const previous = this.#entry(pull), db = this.#store();
    inTransaction(db, () => {
      if (!isDeepStrictEqual(previous, entry)) this.#write(pull, entry);
      if (replaced !== undefined) this.#rememberLegacyAuthor(pull, replaced);
      this.#rememberNamedAuthor(pull, entry, agent);
    });
  }

  #rememberLegacyAuthor(pull: Pull, entry: Entry): void {
    const observed = this.#store().prepare("SELECT 1 FROM pull_request_author_families WHERE repository = ? AND number = ? AND family = ?")
      .get(oneCase(pull.repository), pull.number, NAMED_AUTHOR_OBSERVED);
    if (observed === undefined) this.#rememberNamedAuthor(pull, entry);
  }

  #rememberNamedAuthor(pull: Pull, entry: Entry, agent?: Agent["message"]): void {
    this.#rememberFamilies(pull, [...observedFamilies(agent, entry.session), NAMED_AUTHOR_OBSERVED]);
  }

  #rememberFamilies(pull: Pull, families: readonly AuthorFamily[]): void {
    const keep = this.#store().prepare("INSERT OR IGNORE INTO pull_request_author_families VALUES (?, ?, ?)");
    for (const family of families) keep.run(oneCase(pull.repository), pull.number, family);
  }

  #rememberTicketAuthors(pull: Pull, lanes: readonly TicketLane[]): void {
    if (lanes.length === 0) return;
    const database = this.#store();
    inTransaction(database, () => {
      const remember = database.prepare("INSERT OR IGNORE INTO pull_request_author_sessions VALUES (?, ?, ?, ?)");
      for (const { agent, ticket } of lanes) {
        this.#rememberFamilies(pull, observedFamilies(agent.message));
        for (const key of authorKeys(agent)) remember.run(key, oneCase(pull.repository), pull.number, ticket.toUpperCase());
      }
    });
  }

  #refreshTicketAuthors(roster: Roster): void {
    const agents = new Map(roster.flatMap(agent => {
      const { ticket } = agent.message;
      return ticket?.status !== "known" ? [] : authorKeys(agent).map(key => [key, { message: agent.message, ticket: ticket.key.toUpperCase() }] as const);
    }));
    if (agents.size === 0) return;
    const database = this.#store();
    const linked = database.prepare("SELECT * FROM pull_request_author_sessions WHERE agent IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify([...agents.keys()]));
    if (linked.length === 0) return;
    inTransaction(database, () => {
      for (const row of linked) {
        const agent = agents.get(String(row.agent));
        if (agent !== undefined && agent.ticket === row.ticket) {
          this.#rememberFamilies({ repository: String(row.repository), number: Number(row.number) }, observedFamilies(agent.message));
        }
      }
    });
  }

  #forgetAuthorSessions(pull: Pull): void {
    this.#store().prepare("DELETE FROM pull_request_author_sessions WHERE repository = ? AND number = ?").run(oneCase(pull.repository), pull.number);
  }

  #write({ repository, number }: Pull, { shown, cairnId, session, node, name, since, saidBy }: Entry): void {
    this.#store().prepare("INSERT OR REPLACE INTO pull_request_agents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(oneCase(repository), number, shown, cairnId, session, node, name, since, saidBy);
  }

  /** A kept answer from before the agent was named says nothing about that naming. */
  #forgetIfNewer(pull: Pull, entry: Entry, github: GitHubPullRequestResponse): void {
    if (github.outcome !== "read" || !isOver(github) || Date.parse(github.readAt) <= Date.parse(entry.since)) return;
    inTransaction(this.#store(), () => {
      const agent = listed(entry, this.#options.fleet().roster);
      if (agent === undefined) this.#rememberLegacyAuthor(pull, entry);
      else this.#rememberNamedAuthor(pull, entry, agent.message);
      this.#forgetAuthorSessions(pull);
      this.#delete(pull);
    });
  }
}

function entryOf(row: Record<string, unknown>): Entry {
  const text = (value: unknown) => typeof value === "string" ? value : null;
  return { shown: String(row.shown), cairnId: text(row.cairn_id), session: text(row.session),
    node: String(row.node), name: String(row.name), since: String(row.since), saidBy: String(row.said_by) };
}

/** Closed, merged or unknown to GitHub. */
function isOver(reply: GitHubPullRequestResponse): boolean {
  return reply.outcome === "refused" ? reply.reason === "not-found" : reply.pullRequest.state === "closed" || reply.pullRequest.state === "merged";
}
