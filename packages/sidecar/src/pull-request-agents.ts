import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  companyOf, fleetParentRefFromWire, providerCompanies, resolveFleetParentRef, roleForAgentName, stableAgentRef, supportedAgentKindFor, UNRECORDED_LAUNCH_VALUE,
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
import { confirmedPrStatus } from "./tracked-work-pr-status.ts";
import { laneDoubt, type LaneDoubt } from "./tracked-work-ready-waits.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";

type Operation = PullRequestAgentRequestMessage["operation"];
type Result = PullRequestAgentResultMessage["result"];
type Refusal = Extract<Result, { kind: "error" }>;
type Agent = AttributedAgentStateMessage;
type Roster = FleetReading["roster"];
type Found = PullRequestAgentAnswer["agents"][number];
type Tickets = Readonly<{ keys: Set<string>; shown: string | undefined; closed?: boolean }>;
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
  decision_only INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (repository, number, family)
) STRICT;
CREATE TABLE IF NOT EXISTS pull_request_author_sessions (
  agent TEXT NOT NULL, repository TEXT NOT NULL, number INTEGER NOT NULL, ticket TEXT,
  state TEXT NOT NULL CHECK (state IN ('unread', 'program', 'model')),
  fallback TEXT, earlier_unknown INTEGER NOT NULL CHECK (earlier_unknown IN (0, 1)), occurrence TEXT,
  companies TEXT NOT NULL, terminal TEXT, generation TEXT,
  PRIMARY KEY (agent, repository, number)
) STRICT;
CREATE TABLE IF NOT EXISTS pull_request_authorship_closed (
  repository TEXT NOT NULL, number INTEGER NOT NULL, PRIMARY KEY (repository, number)
) STRICT;
CREATE INDEX IF NOT EXISTS pull_request_author_sessions_pull ON pull_request_author_sessions(repository, number);`;

const UNKNOWN_MODEL = "An author's model company is unknown";
const reviewCompanies: ReadonlySet<string> = new Set(REVIEW_COMPANIES);
const isCompany = (value: string): value is ReviewCompany => reviewCompanies.has(value);
const storedCompany = (value: string): ReviewCompany | undefined =>
  value === "muse" ? "meta" : isCompany(value) ? value : companyOf(value);

type AuthorState = "unread" | "program" | "model";
type AuthorSession = Readonly<{
  state: AuthorState; fallback: ReviewCompany | null; uncertain: boolean; ticket: string | null;
  companies: ReviewCompany[]; occurrence: string | null; terminal: string | null; generation: string | null;
}>;
function authorSessionOf(row: Record<string, SQLOutputValue>): AuthorSession {
  const companies: unknown = JSON.parse(String(row.companies));
  return {
    state: row.state === "model" || row.state === "program" ? row.state : "unread",
    fallback: typeof row.fallback === "string" ? storedCompany(row.fallback) ?? null : null,
    uncertain: row.earlier_unknown === 1, ticket: typeof row.ticket === "string" ? row.ticket : null,
    companies: Array.isArray(companies) ? companies.filter((value): value is ReviewCompany => typeof value === "string" && isCompany(value)) : [],
    occurrence: typeof row.occurrence === "string" ? row.occurrence : null,
    terminal: typeof row.terminal === "string" ? row.terminal : null,
    generation: typeof row.generation === "string" ? row.generation : null,
  };
}

const parsedSession = (entry?: Entry): unknown[] => {
  const saved: unknown = entry?.session == null ? null : JSON.parse(entry.session);
  return Array.isArray(saved) ? saved : [];
};
const readableModel = (model?: string) => {
  const name = model?.trim();
  return name && name !== UNRECORDED_LAUNCH_VALUE ? name : undefined;
};
type ModelReading = "known" | "unrecognized" | "missing";

function mergeObservation(previous: AuthorSession | undefined, agent: Agent["message"] | undefined, entry: Entry | undefined,
  ticket: string | null, generation: string): AuthorSession {
  const [sessionKind] = parsedSession(entry);
  const program = agent?.agentKind ?? supportedAgentKindFor(typeof sessionKind === "string" ? sessionKind : undefined);
  const start = readableModel(agent?.model);
  const startCompany = start === undefined ? undefined : companyOf(start);
  const observed = agent?.modelObservation;
  const model = (observed?.source === "unconfirmed" ? undefined : readableModel(observed?.value)) ?? start;
  const current = model === undefined ? undefined : companyOf(model);
  const launch = agent?.agentSwitch?.launch;
  const from = readableModel(launch?.from?.model);
  const prior = from === undefined ? undefined : companyOf(from);
  const unknownEarlier = launch !== undefined && prior === undefined;
  const reading: ModelReading = current !== undefined ? "known" : model === undefined ? "missing" : "unrecognized";
  const fallback = program === undefined ? null : providerCompanies[program];
  const defaultState = fallback === null || program === "codex" || program === "muse" ? "unread" : "program";
  const cases = {
    known: { state: "model", uncertain: false, fallback: null },
    missing: { state: previous?.state ?? defaultState, uncertain: false, fallback: previous === undefined ? fallback : previous.fallback },
    unrecognized: { state: previous?.state === "model" ? "model" : "unread",
      uncertain: previous?.state === "model" || startCompany !== undefined || prior !== undefined, fallback },
  } as const;
  const next = cases[reading];
  return {
    state: next.state, uncertain: previous?.uncertain === true || next.uncertain || unknownEarlier,
    fallback: unknownEarlier || previous?.uncertain === true ? fallback ?? previous?.fallback ?? null : next.fallback,
    companies: [...new Set([...previous?.companies ?? [], current, startCompany, prior])]
      .filter(company => company !== undefined).sort(),
    ticket: ticket ?? previous?.ticket ?? null, occurrence: agent?.occurrenceId ?? previous?.occurrence ?? null,
    terminal: agent?.agentId ?? previous?.terminal ?? null, generation: agent === undefined ? previous?.generation ?? null : generation,
  };
}

const decisionFamilies = (entry: Entry, agent?: Agent["message"]): string[] => {
  const session: unknown = entry.session === null ? null : JSON.parse(entry.session);
  const families = { codex: "openai", claude: "anthropic", gemini: "google", muse: "muse" };
  return [Array.isArray(session) ? session[0] as unknown : undefined, agent?.agentKind, agent?.model, agent?.agentSwitch?.launch?.from?.model].flatMap(value => {
    if (typeof value !== "string") return [];
    if (Object.hasOwn(families, value)) return [families[value as keyof typeof families]];
    const model = value.toLowerCase().split("/").at(-1);
    return model?.startsWith("gpt-") ? ["openai"] : model?.startsWith("claude-") ? ["anthropic"] : model?.startsWith("gemini-") ? ["google"] : [];
  });
};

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
function provisionalAuthorKey(agent?: Agent["message"], entry?: Entry): string | undefined {
  const cairnId = agent?.cairnAgentIdStatus === "bound" ? agent.cairnAgentId : entry?.cairnId;
  if (cairnId != null) return `cairn:${cairnId}`;
  return agent === undefined ? undefined : `occurrence:${agent.occurrenceId}`;
}
function authorKey(agent?: Agent["message"], entry?: Entry): string | undefined {
  const session = agent === undefined ? parsedSession(entry)[1] : agent.sessionId;
  return typeof session === "string" ? `session:${session}` : provisionalAuthorKey(agent, entry);
}
const provisionalKeys = (agent: Agent["message"], entry?: Entry): string[] =>
  [...new Set([provisionalAuthorKey(agent, entry), `occurrence:${agent.occurrenceId}`])].filter(key => key !== undefined);

function sameProvisionalLaunch(key: string, saved: AuthorSession, agent: Agent["message"], generation: string): boolean {
  return saved.occurrence === agent.occurrenceId || (key.startsWith("cairn:") && saved.generation !== generation
    && saved.terminal === agent.agentId && agent.replaces === undefined);
}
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
  readonly #generation = randomUUID();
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

  authorFamilies(pull: Pull): string[] {
    if (this.#closed) return [];
    const names = this.#names(), kept = keptUnder(pull, names), entry = this.#entry(kept);
    const saved = this.#store().prepare("SELECT family FROM pull_request_author_families WHERE repository IN (SELECT value FROM json_each(?)) AND number = ?")
      .all(JSON.stringify((names.linkOf(pull.repository)?.names ?? [kept.repository]).map(oneCase)), kept.number).map(row => String(row.family));
    return [...new Set([...saved, ...entry ? decisionFamilies(entry, listed(entry, this.#options.fleet().roster)?.message) : []])];
  }

  #authorship(kept: Pull, names: RepositoryNames, entry?: Entry, doubt?: string): PullRequestAuthorship {
    const repositories = JSON.stringify((names.linkOf(kept.repository)?.names ?? [kept.repository]).map(oneCase));
    const saved = this.#store().prepare("SELECT family FROM pull_request_author_families WHERE repository IN (SELECT value FROM json_each(?)) AND number = ? AND decision_only = 0")
      .all(repositories, kept.number).map(row => storedCompany(String(row.family)));
    const rows = this.#store().prepare("SELECT * FROM pull_request_author_sessions WHERE repository IN (SELECT value FROM json_each(?)) AND number = ?")
      .all(repositories, kept.number);
    const sessions = rows.map(authorSessionOf);
    const key = authorKey(undefined, entry);
    if (entry !== undefined && !rows.some(row => row.agent === key) && sessions.length === 0) {
      sessions.push(mergeObservation(undefined, undefined, entry, null, this.#generation));
    }
    const companies = [...new Set([...saved, ...sessions.flatMap(session => [...session.companies, session.fallback])])]
      .filter(company => company != null).sort();
    const uncertain = saved.includes(undefined) || sessions.some(session => session.state === "unread" || session.uncertain);
    const reason = uncertain ? UNKNOWN_MODEL : doubt;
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
        authorship: this.#authorship(kept, names, this.#entry(kept), authorDoubt), ...reason === undefined ? {} : { reason } });

    if (github.outcome === "read" && !isOver(github)) this.#setAuthorshipClosed(kept, false);
    if (isOver(github)) {
      // Nothing is removed because a read failed, so only GitHub's own word removes an entry.
      if (entry !== undefined) this.#forgetIfNewer(kept, entry, github);
      if (github.outcome === "read") this.#setAuthorshipClosed(kept, true);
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
      const linked = links.get(oneCase(filedAddress(`${pull.repository}#${pull.number}`, names)));
      const keys = linked?.keys ?? new Set<string>();
      const ticketLanes = ticketAuthors(keys, fleet);
      if (linked?.closed === true) this.#setAuthorshipClosed(kept, true);
      else this.#rememberTicketAuthors(kept, ticketLanes);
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
    const add = (identifier: string, ref: ExternalRef): void => {
      const { externalId } = ref;
      const address = oneCase(filedAddress(externalId, names));
      const previous = links.get(address);
      const state = confirmedPrStatus(store.readObservation(ref, { role: "pr-status" }))?.snapshot.state;
      links.set(address, { keys: (previous?.keys ?? new Set<string>()).add(identifier.toUpperCase()),
        shown: externalId.slice(0, externalId.lastIndexOf("#")), closed: previous?.closed === true || state === "merged" || state === "closed" });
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
      const names = this.#names();
      this.#moveRenamed(names);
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
          this.#rememberDecision(pull, entry, agent);
          this.#rememberAuthor(pull, agent, entry);
        }
      });
      this.#refreshTicketAuthors(roster.filter(agent => agent.nodeId === nodeId), names);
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
    if (this.#database !== undefined) return this.#database;
    const database = openWalStore(this.#options.path, "pull request agents", schema);
    try {
      if (!database.prepare("PRAGMA table_info(pull_request_author_families)").all().some(column => column.name === "decision_only")) {
        database.exec("ALTER TABLE pull_request_author_families ADD COLUMN decision_only INTEGER NOT NULL DEFAULT 0");
      }
      return this.#database = database;
    } catch (error) {
      database.close();
      throw error;
    }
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
    const renamed = database.prepare("SELECT repository FROM pull_request_author_families UNION SELECT repository FROM pull_request_author_sessions UNION SELECT repository FROM pull_request_authorship_closed").all().flatMap(row => {
      const from = String(row.repository), to = oneCase(names.present(from));
      return from === to ? [] : [{ from, to }];
    });
    if (former.length === 0 && renamed.length === 0) return;
    inTransaction(database, () => {
      for (const { from, to } of renamed) {
        database.prepare(`INSERT INTO pull_request_author_families SELECT ?, number, family, decision_only
          FROM pull_request_author_families WHERE repository = ?
          ON CONFLICT(repository, number, family) DO UPDATE SET decision_only = min(decision_only, excluded.decision_only)`).run(to, from);
        database.prepare("DELETE FROM pull_request_author_families WHERE repository = ?").run(from);
        for (const row of database.prepare("SELECT * FROM pull_request_author_sessions WHERE repository = ?").all(from)) {
          this.#writeAuthorSession({ repository: to, number: Number(row.number) }, String(row.agent), authorSessionOf(row));
        }
        database.prepare("DELETE FROM pull_request_author_sessions WHERE repository = ?").run(from);
        database.prepare("INSERT OR IGNORE INTO pull_request_authorship_closed SELECT ?, number FROM pull_request_authorship_closed WHERE repository = ?").run(to, from);
        database.prepare("DELETE FROM pull_request_authorship_closed WHERE repository = ?").run(from);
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
      if (previous !== undefined) this.#rememberDecision(pull, previous);
      if (replaced !== undefined) this.#rememberLegacyAuthor(pull, replaced);
      this.#rememberDecision(pull, entry, agent);
      this.#rememberAuthor(pull, agent, entry);
    });
  }

  #rememberLegacyAuthor(pull: Pull, entry: Entry): void {
    const key = authorKey(undefined, entry);
    if (key !== undefined && this.#authorSession(pull, key) === undefined) this.#writeAuthorSession(pull, key, mergeObservation(undefined, undefined, entry, null, this.#generation));
  }

  #authorSession(pull: Pull, key: string): AuthorSession | undefined {
    const row = this.#store().prepare("SELECT * FROM pull_request_author_sessions WHERE agent = ? AND repository = ? AND number = ?")
      .get(key, oneCase(pull.repository), pull.number);
    return row === undefined ? undefined : authorSessionOf(row);
  }

  #writeAuthorSession(pull: Pull, key: string, observed: AuthorSession): void {
    const previous = this.#authorSession(pull, key);
    const next = previous === undefined ? observed : {
      ...observed, companies: [...new Set([...previous.companies, ...observed.companies])].sort(),
      uncertain: previous.uncertain || observed.uncertain,
    };
    if (isDeepStrictEqual(previous, next)) return;
    this.#store().prepare("INSERT OR REPLACE INTO pull_request_author_sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(key, oneCase(pull.repository), pull.number, next.ticket, next.state, next.fallback, Number(next.uncertain), next.occurrence, JSON.stringify(next.companies), next.terminal, next.generation);
  }

  #rememberDecision(pull: Pull, entry: Entry, agent?: Agent["message"]): void {
    const keep = this.#store().prepare("INSERT OR IGNORE INTO pull_request_author_families VALUES (?, ?, ?, 1)");
    for (const family of decisionFamilies(entry, agent)) keep.run(oneCase(pull.repository), pull.number, family);
  }

  #rememberAuthor(pull: Pull, agent: Agent["message"], entry?: Entry, ticket?: string): void {
    if (this.#authorshipClosed(pull)) return;
    const key = authorKey(agent, entry);
    if (key === undefined) return;
    let previous = this.#authorSession(pull, key);
    const aliases = provisionalKeys(agent, entry);
    for (const alias of aliases) {
      if (alias === key) continue;
      const saved = this.#authorSession(pull, alias);
      if (saved === undefined || !sameProvisionalLaunch(alias, saved, agent, this.#generation)) continue;
      this.#deleteAuthorSession(pull, alias);
      previous = previous === undefined ? saved : {
        ...previous, companies: [...new Set([...previous.companies, ...saved.companies])],
        uncertain: previous.uncertain || saved.uncertain, ticket: previous.ticket ?? saved.ticket,
      };
    }
    if (previous?.occurrence != null && key.startsWith("cairn:") && !sameProvisionalLaunch(key, previous, agent, this.#generation)) {
      this.#deleteAuthorSession(pull, key);
      this.#writeAuthorSession(pull, `occurrence:${previous.occurrence}`, { ...previous, ticket: null });
      previous = undefined;
    }
    this.#writeAuthorSession(pull, key, mergeObservation(previous, agent, entry, ticket?.toUpperCase() ?? null, this.#generation));
  }

  #deleteAuthorSession(pull: Pull, key: string): void {
    this.#store().prepare("DELETE FROM pull_request_author_sessions WHERE agent = ? AND repository = ? AND number = ?")
      .run(key, oneCase(pull.repository), pull.number);
  }

  #rememberTicketAuthors(pull: Pull, lanes: readonly TicketLane[]): void {
    if (lanes.length === 0) return;
    const database = this.#store();
    inTransaction(database, () => {
      for (const { agent, ticket } of lanes) {
        this.#rememberAuthor(pull, agent.message, undefined, ticket);
      }
    });
  }

  #refreshTicketAuthors(roster: Roster, names: RepositoryNames): void {
    const agents = new Map(roster.flatMap(agent => {
      const { ticket } = agent.message;
      if (ticket?.status !== "known") return [];
      const keys = new Set([authorKey(agent.message), ...provisionalKeys(agent.message)]);
      return [...keys].flatMap(key => key === undefined ? [] : [[key, { message: agent.message, ticket: ticket.key.toUpperCase() }] as const]);
    }));
    if (agents.size === 0) return;
    const database = this.#store();
    const linked = database.prepare("SELECT * FROM pull_request_author_sessions WHERE ticket IS NOT NULL AND agent IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify([...agents.keys()]));
    if (linked.length === 0) return;
    const links = this.#links(names);
    inTransaction(database, () => {
      for (const row of linked) {
        const agent = agents.get(String(row.agent));
        const pull = { repository: String(row.repository), number: Number(row.number) };
        if (links.get(oneCase(filedAddress(`${pull.repository}#${pull.number}`, names)))?.closed === true) {
          this.#setAuthorshipClosed(pull, true);
          continue;
        }
        if (agent !== undefined && agent.ticket === row.ticket && (row.agent === authorKey(agent.message) || sameProvisionalLaunch(String(row.agent), authorSessionOf(row), agent.message, this.#generation))) {
          this.#rememberAuthor(pull, agent.message);
        }
      }
    });
  }

  #authorshipClosed(pull: Pull): boolean {
    return this.#store().prepare("SELECT 1 FROM pull_request_authorship_closed WHERE repository = ? AND number = ?")
      .get(oneCase(pull.repository), pull.number) !== undefined;
  }

  #setAuthorshipClosed(pull: Pull, closed: boolean): void {
    const sql = closed ? "INSERT OR IGNORE INTO pull_request_authorship_closed VALUES (?, ?)"
      : "DELETE FROM pull_request_authorship_closed WHERE repository = ? AND number = ?";
    this.#store().prepare(sql).run(oneCase(pull.repository), pull.number);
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
      this.#rememberDecision(pull, entry, agent?.message);
      this.#setAuthorshipClosed(pull, true);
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
