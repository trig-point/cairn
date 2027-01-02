import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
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
import type { HarnessSuccessor } from "./harness-successors.ts";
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
  successor?: HarnessSuccessor;
}>;

const SHARED = 0;
const DECISION_ONLY = 1;
const REVIEW_ONLY = 2;
type Audience = typeof SHARED | typeof DECISION_ONLY | typeof REVIEW_ONLY;

const schema = `CREATE TABLE IF NOT EXISTS pull_request_agents (
  repository TEXT NOT NULL, number INTEGER NOT NULL, shown TEXT NOT NULL,
  cairn_id TEXT, session TEXT, node TEXT NOT NULL, name TEXT NOT NULL,
  since TEXT NOT NULL, said_by TEXT NOT NULL,
  PRIMARY KEY (repository, number)
) STRICT;
CREATE INDEX IF NOT EXISTS pull_request_agents_cairn ON pull_request_agents (cairn_id);
CREATE INDEX IF NOT EXISTS pull_request_agents_session ON pull_request_agents (session);
CREATE TABLE IF NOT EXISTS pull_request_author_families (
  repository TEXT NOT NULL, number INTEGER NOT NULL, family TEXT NOT NULL,
  decision_only INTEGER NOT NULL DEFAULT ${SHARED},
  PRIMARY KEY (repository, number, family)
) STRICT;
CREATE TABLE IF NOT EXISTS pull_request_author_sessions (
  repository TEXT NOT NULL, number INTEGER NOT NULL, node TEXT NOT NULL, agent TEXT NOT NULL,
  ticket TEXT, named_as TEXT, program TEXT, model_read INTEGER NOT NULL CHECK (model_read IN (0, 1)),
  PRIMARY KEY (repository, number, node, agent)
) STRICT;
CREATE INDEX IF NOT EXISTS pull_request_author_sessions_node ON pull_request_author_sessions(node);
CREATE TABLE IF NOT EXISTS pull_request_unrecognized_model (
  repository TEXT NOT NULL, number INTEGER NOT NULL, PRIMARY KEY (repository, number)
) STRICT;`;

const UNKNOWN_MODEL = "An author's model company is unknown";
const UNRECOGNIZED_MODEL = "An author's model isn't recognized";
const reviewCompanies: ReadonlySet<string> = new Set(REVIEW_COMPANIES);
const isCompany = (value: string): value is ReviewCompany => reviewCompanies.has(value);
const storedCompany = (value: string): ReviewCompany | undefined =>
  value === "muse" ? "meta" : isCompany(value) ? value : companyOf(value);

function programFallback(program: unknown): { company?: ReviewCompany; incomplete: boolean } {
  const kind = supportedAgentKindFor(typeof program === "string" ? program : undefined);
  return kind === undefined ? { incomplete: true } : {
    company: providerCompanies[kind], incomplete: kind === "codex" || kind === "muse",
  };
}

function reportedModels(agent: Agent["message"]) {
  const observed = agent.modelObservation;
  const launch = agent.agentSwitch?.state === "switched" ? agent.agentSwitch.launch : undefined;
  const readable = (model?: string) => {
    const name = model?.trim();
    return name && name !== UNRECORDED_LAUNCH_VALUE ? name : undefined;
  };
  const from = readable(launch?.from?.model);
  const names = [observed?.source === "unconfirmed" ? undefined : readable(observed?.value), readable(agent.model), from];
  const companies = names.filter(name => name !== undefined).map(companyOf);
  return { companies, missingFrom: launch !== undefined && from === undefined };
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

  restPulls(agent: Agent, ticketPulls: readonly ExternalRef[], stampsTicket: boolean): readonly string[] {
    const { cairnId, session } = keysOf(agent);
    const named = this.#database?.prepare(`SELECT repository, number FROM pull_request_agents
      WHERE cairn_id = ? OR (session = ? AND (cairn_id IS NULL OR ? IS NULL))`).all(cairnId, session, cairnId) ?? [];
    const fromTicket = roleOf(agent) === "lane" && stampsTicket ? ticketPulls.map(({ externalId }) => externalId) : [];
    return [...new Set([...fromTicket, ...named.map(({ repository, number }) => `${String(repository)}#${String(number)}`)])];
  }

  authorFamilies(pull: Pull): string[] {
    if (this.#closed) return [];
    const names = this.#names(), kept = keptUnder(pull, names), entry = this.#entry(kept);
    const saved = this.#store().prepare("SELECT family FROM pull_request_author_families WHERE repository IN (SELECT value FROM json_each(?)) AND number = ? AND decision_only != ?")
      .all(JSON.stringify((names.linkOf(pull.repository)?.names ?? [kept.repository]).map(oneCase)), kept.number, REVIEW_ONLY).map(row => String(row.family));
    const current = entry === undefined ? undefined : this.#currentEntry(entry);
    return [...new Set([...saved, ...entry && current !== entry ? decisionFamilies(entry) : [],
      ...current ? decisionFamilies(current, listed(current, this.#options.fleet().roster)?.message) : []])];
  }

  #authorship(kept: Pull, names: RepositoryNames, entry?: Entry, doubt?: string): PullRequestAuthorship {
    const repositories = JSON.stringify((names.linkOf(kept.repository)?.names ?? [kept.repository]).map(oneCase));
    const database = this.#store();
    const saved = database.prepare("SELECT family FROM pull_request_author_families WHERE repository IN (SELECT value FROM json_each(?)) AND number = ? AND decision_only != ?")
      .all(repositories, kept.number, DECISION_ONLY).map(row => storedCompany(String(row.family)));
    const rows = database.prepare("SELECT node, named_as, program, model_read FROM pull_request_author_sessions WHERE repository IN (SELECT value FROM json_each(?)) AND number = ?")
      .all(repositories, kept.number);
    const fallback = rows.filter(row => row.model_read === 0).map(row => programFallback(row.program));
    for (const author of entry === undefined ? [] : new Set([entry, this.#currentEntry(entry)])) {
      if (rows.some(row => row.node === author.node && row.named_as === author.name)) continue;
      const session: unknown = author.session === null ? null : JSON.parse(author.session);
      fallback.push(programFallback(Array.isArray(session) ? session[0] : undefined));
    }
    const companies = [...new Set([...saved, ...fallback.map(value => value.company)])].filter(company => company !== undefined).sort();
    const marked = database.prepare("SELECT 1 FROM pull_request_unrecognized_model WHERE repository IN (SELECT value FROM json_each(?)) AND number = ? LIMIT 1")
      .get(repositories, kept.number) !== undefined;
    const reason = marked ? UNRECOGNIZED_MODEL : saved.includes(undefined) || fallback.some(value => value.incomplete) ? UNKNOWN_MODEL : doubt;
    if (companies.length === 0) return { kind: "not-known", reason: reason ?? "No author companies were recorded" };
    return reason === undefined ? { kind: "complete", companies } : { kind: "incomplete", companies, reason };
  }

  #currentEntry(entry: Entry): Entry {
    const ref = entry.cairnId !== null ? { kind: "cairn" as const, node: entry.node, value: entry.cairnId }
      : entry.session === null ? undefined : { kind: "session" as const, node: entry.node, value: entry.session };
    const target = ref === undefined ? undefined : this.#options.successor?.(ref);
    return target === undefined ? entry : { ...entry, node: target.ref.node, name: target.name,
      cairnId: target.ref.kind === "cairn" ? target.ref.value : null, session: target.sessionRef.value };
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
    const { keys, shown, closed } = this.#tickets(pull, github, names);
    const current = entry === undefined ? undefined : this.#currentEntry(entry);
    const named = current === undefined ? undefined : listed(current, fleet.roster);
    const answer = (state: PullRequestAgentAnswer["state"], agents: Found[] = [], reason?: string, authorDoubt = reason): PullRequestAgentAnswer =>
      ({ kind: "answer", repository: names.linkOf(pull.repository)?.present ?? shown ?? entry?.shown ?? pull.repository, state, agents,
        authorship: this.#authorship(kept, names, named === undefined ? entry : undefined, authorDoubt), ...reason === undefined ? {} : { reason } });

    if (isOver(github)) {
      // Nothing is removed because a read failed, so only GitHub's own word removes an entry.
      if (entry !== undefined) this.#forgetIfNewer(kept, entry, github);
      return answer("not-open");
    }
    if (named !== undefined && entry !== undefined) this.#remember(kept, current === entry ? seenAs(entry, named) : entry, named.message);
    const ticketLanes = ticketAuthors(keys, fleet);
    if (github.outcome === "read" || closed !== true) this.#rememberAuthors(kept, named, ticketLanes);
    const { state, agents, reason } = this.#whoWorks({ entry: current, named, keys, ticketLanes, fleet, unread: github.outcome === "refused" ? github.reason : undefined });
    const authorDoubt = reason ?? (github.outcome === "refused" ? `GitHub was not read (${github.reason})`
      : state === "nobody" ? undefined : this.#doubt(named === undefined ? current : undefined, keys, fleet) ?? undefined);
    return answer(state, agents, reason, authorDoubt);
  }

  /** The same rules for the board, from what is stored: it names nobody and asks GitHub nothing. One reader reads the links once. */
  reader(options: Readonly<{ readOnly?: true }> = {}): (pull: Pull) => PullRequestWorkers {
    const fleet = this.#options.fleet();
    const names = this.#names();
    if (!options.readOnly) this.#moveRenamed(names);
    let links: ReadonlyMap<string, Tickets> | undefined;
    return (pull) => {
      const kept = keptUnder(pull, names);
      const stored = !options.readOnly ? this.#entry(kept) : (names.linkOf(kept.repository)?.names ?? [kept.repository])
        .flatMap(repository => {
          const row = this.#database?.prepare("SELECT * FROM pull_request_agents WHERE repository = ? AND number = ?").get(oneCase(repository), kept.number);
          return row === undefined ? [] : [entryOf(row)];
        }).sort((left, right) => right.since.localeCompare(left.since))[0];
      const entry = stored === undefined ? undefined : this.#currentEntry(stored);
      const named = entry === undefined ? undefined : listed(entry, fleet.roster);
      links ??= this.#links(names);
      const linked = this.#linked(pull, names, links);
      const keys = linked?.keys ?? new Set<string>();
      const ticketLanes = ticketAuthors(keys, fleet);
      if (!options.readOnly && linked?.closed !== true) this.#rememberAuthors(kept, named, ticketLanes);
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
    const linked = this.#linked(pull, names);
    return { keys: new Set([...(text.match(TICKET_KEYS) ?? []).map((key) => key.toUpperCase()), ...linked?.keys ?? []]), shown: linked?.shown,
      ...(linked?.closed === undefined ? {} : { closed: linked.closed }) };
  }

  #linked(pull: Pull, names: RepositoryNames, links = this.#links(names)): Tickets | undefined {
    return links.get(oneCase(filedAddress(`${pull.repository}#${pull.number}`, names)));
  }

  /** Every linked pull request with the tickets that link it, under the repository's first name. */
  #links(names: RepositoryNames, store = this.#options.tracked()?.store()): ReadonlyMap<string, Tickets> {
    const links = new Map<string, Tickets>();
    if (store === undefined) return links;
    const add = (identifier: string, ref: ExternalRef): void => {
      const { externalId } = ref;
      const address = oneCase(filedAddress(externalId, names));
      const previous = links.get(address);
      links.set(address, { keys: (previous?.keys ?? new Set<string>()).add(identifier.toUpperCase()),
        shown: externalId.slice(0, externalId.lastIndexOf("#")) });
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
      for (const [address, tickets] of links) {
        const separator = address.lastIndexOf("#");
        const repository = address.slice(0, separator);
        const suffix = address.slice(separator);
        const aliases = names.linkOf(repository)?.names ?? [repository];
        const status = this.#storedPrStatus(store, aliases.map(alias => `${alias}${suffix}`));
        if (status !== null) {
          const { state } = status.snapshot;
          links.set(address, { ...tickets, closed: state === "closed" || state === "merged" });
        }
      }
    });
    return links;
  }

  #storedPrStatus(store: TrackedWorkStore, addresses: readonly string[]): ReturnType<typeof confirmedPrStatus> {
    try {
      return confirmedPrStatus(store.readPullRequestStatus(addresses));
    } catch (error) {
      this.#options.onError(error);
      return null;
    }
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
    const current = entry === undefined ? undefined : listed(this.#currentEntry(entry), roster);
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
      target.message);
    if (this.#linked(pull, this.#names())?.closed !== true) this.#rememberAuthors(pull, target, []);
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
      const store = this.#options.tracked()?.store();
      const names = storedRepositoryNames(store);
      this.#moveRenamed(names);
      const present: [Pull, Entry, Agent, boolean][] = [];
      const gone: [Pull, Entry][] = [];
      for (const row of this.#database.prepare("SELECT * FROM pull_request_agents").all()) {
        const pull = { repository: String(row.repository), number: Number(row.number) };
        const entry = entryOf(row);
        const current = this.#currentEntry(entry);
        const agent = listed(current, roster);
        if (agent === undefined) {
          // A list the fleet reading doesn't have yet proves nobody gone.
          if (current.node === nodeId && !notReporting.has(nodeId)) gone.push([pull, entry]);
          continue;
        }
        if (agent.nodeId !== nodeId) continue;
        const next = current === entry ? seenAs(entry, agent) : entry;
        present.push([pull, next, agent, !isDeepStrictEqual(next, entry)]);
      }
      if (present.length > 0) inTransaction(this.#database, () => {
        for (const [pull, entry, agent, changed] of present) {
          if (changed) this.#write(pull, entry);
          this.#rememberDecision(pull, entry, agent.message);
        }
      });
      this.#refreshTicketAuthors(roster.filter(agent => agent.nodeId === nodeId), names, present, store);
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
        database.exec(`ALTER TABLE pull_request_author_families ADD COLUMN decision_only INTEGER NOT NULL DEFAULT ${SHARED}`);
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
    const renamed = database.prepare("SELECT repository FROM pull_request_author_families UNION SELECT repository FROM pull_request_author_sessions UNION SELECT repository FROM pull_request_unrecognized_model").all().flatMap(row => {
      const from = String(row.repository), to = oneCase(names.present(from));
      return from === to ? [] : [{ from, to }];
    });
    if (former.length === 0 && renamed.length === 0) return;
    inTransaction(database, () => {
      for (const { from, to } of renamed) {
        for (const row of database.prepare("SELECT number, family, decision_only FROM pull_request_author_families WHERE repository = ?").all(from)) {
          const audience = row.decision_only === DECISION_ONLY || row.decision_only === REVIEW_ONLY ? row.decision_only : SHARED;
          this.#saveCompany({ repository: to, number: Number(row.number) }, String(row.family), audience);
        }
        database.prepare("DELETE FROM pull_request_author_families WHERE repository = ?").run(from);
        database.prepare(`INSERT INTO pull_request_author_sessions SELECT ?, number, node, agent, ticket, named_as, program, model_read
          FROM pull_request_author_sessions WHERE repository = ? ON CONFLICT(repository, number, node, agent) DO UPDATE
          SET model_read = max(model_read, excluded.model_read), program = coalesce(program, excluded.program),
          ticket = coalesce(ticket, excluded.ticket), named_as = coalesce(named_as, excluded.named_as)`).run(to, from);
        database.prepare("DELETE FROM pull_request_author_sessions WHERE repository = ?").run(from);
        database.prepare("INSERT OR IGNORE INTO pull_request_unrecognized_model SELECT ?, number FROM pull_request_unrecognized_model WHERE repository = ?").run(to, from);
        database.prepare("DELETE FROM pull_request_unrecognized_model WHERE repository = ?").run(from);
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

  #remember(pull: Pull, entry: Entry, agent: Agent["message"]): void {
    const previous = this.#entry(pull), db = this.#store();
    inTransaction(db, () => {
      if (!isDeepStrictEqual(previous, entry)) this.#write(pull, entry);
      if (previous !== undefined) this.#rememberDecision(pull, previous);
      this.#rememberDecision(pull, entry, agent);
    });
  }

  #saveCompany(pull: Pull, company: string, audience: Audience): void {
    this.#store().prepare(`INSERT INTO pull_request_author_families VALUES (?, ?, ?, ?)
      ON CONFLICT(repository, number, family) DO UPDATE SET decision_only = ${SHARED}
      WHERE decision_only != ${SHARED} AND decision_only != excluded.decision_only`)
      .run(oneCase(pull.repository), pull.number, company, audience);
  }

  #rememberDecision(pull: Pull, entry: Entry, agent?: Agent["message"]): void {
    for (const family of decisionFamilies(entry, agent)) this.#saveCompany(pull, family, DECISION_ONLY);
  }

  #authorChange(pull: Pull, agent: Agent, ticket?: string) {
    const database = this.#store();
    const repository = oneCase(pull.repository);
    const { nodeId, message } = agent;
    const key = [repository, pull.number, nodeId, message.agentId] as const;
    const old = database.prepare("SELECT ticket, named_as, program, model_read FROM pull_request_author_sessions WHERE repository = ? AND number = ? AND node = ? AND agent = ?").get(...key);
    const { companies, missingFrom } = reportedModels(message);
    const modelRead = old?.model_read === 1 || companies.length > 0;
    const program = message.agentKind ?? old?.program ?? null;
    const linked = ticket?.toUpperCase() ?? old?.ticket ?? null;
    const namedAs = ticket === undefined ? nameOf(agent) : old?.named_as ?? null;
    const mark = (companies.includes(undefined) || (missingFrom && old?.model_read !== 1)) &&
      database.prepare("SELECT 1 FROM pull_request_unrecognized_model WHERE repository = ? AND number = ?").get(repository, pull.number) === undefined;
    const known = [...new Set(companies)].filter(company => company !== undefined).filter(company =>
      database.prepare("SELECT 1 FROM pull_request_author_families WHERE repository = ? AND number = ? AND family = ? AND decision_only != ?")
        .get(repository, pull.number, company, DECISION_ONLY) === undefined);
    const changed = old === undefined || old.model_read !== Number(modelRead) || old.ticket !== linked || old.named_as !== namedAs || old.program !== program;
    if (!changed && !mark && known.length === 0) return undefined;
    return () => {
      if (changed) database.prepare("INSERT OR REPLACE INTO pull_request_author_sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(...key, linked, namedAs, program, Number(modelRead));
      for (const company of known) this.#saveCompany(pull, company, REVIEW_ONLY);
      if (mark) database.prepare("INSERT OR IGNORE INTO pull_request_unrecognized_model VALUES (?, ?)").run(repository, pull.number);
    };
  }

  #rememberAuthors(pull: Pull, named: Agent | undefined, lanes: readonly TicketLane[]): void {
    if (named === undefined && lanes.length === 0) return;
    inTransaction(this.#store(), () => {
      if (named !== undefined) this.#authorChange(pull, named)?.();
      for (const { agent, ticket } of lanes) if (named === undefined || !sameAgent(named, agent)) this.#authorChange(pull, agent, ticket)?.();
    });
  }

  #refreshTicketAuthors(roster: Roster, names: RepositoryNames, named: readonly [Pull, Entry, Agent, boolean][], store?: TrackedWorkStore): void {
    const database = this.#store();
    const pending = named.map(([pull, , agent]) => [pull, this.#authorChange(pull, agent)] as const);
    for (const agent of roster) {
      const ticket = agent.message.ticket;
      if (ticket?.status !== "known") continue;
      const rows = database.prepare("SELECT repository, number FROM pull_request_author_sessions WHERE node = ? AND agent = ? AND ticket = ?")
        .all(agent.nodeId, agent.message.agentId, ticket.key.toUpperCase());
      for (const row of rows) {
        const pull = { repository: String(row.repository), number: Number(row.number) };
        if (!named.some(([namedPull, , namedAgent]) => namedPull.repository.toLowerCase() === pull.repository && namedPull.number === pull.number && sameAgent(namedAgent, agent))) {
          pending.push([pull, this.#authorChange(pull, agent, ticket.key)]);
        }
      }
    }
    const changes = pending.filter((change): change is readonly [Pull, () => void] => change[1] !== undefined);
    if (changes.length === 0) return;
    const eligible = changes.filter(([pull]) => {
      const addresses = (names.linkOf(pull.repository)?.names ?? [pull.repository]).map(repository => `${repository}#${pull.number}`);
      const status = store === undefined ? null : this.#storedPrStatus(store, addresses);
      return status?.snapshot.state !== "closed" && status?.snapshot.state !== "merged";
    });
    if (eligible.length === 0) return;
    const links = store === undefined ? new Map<string, Tickets>() : this.#links(names, store);
    inTransaction(database, () => {
      for (const [pull, write] of eligible) if (this.#linked(pull, names, links)?.closed !== true) write();
    });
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
