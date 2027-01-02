import { MAY_START_MAX_BLOCKERS, MAY_START_MAX_LABELS, type MayStartTicketFacts } from "@cairn/contract";
import { GITHUB_HOST, LINEAR_GRAPHQL_ENDPOINT, type CairnConfig } from "@cairn/contract/config";
import { readReclassifiedComment } from "@cairn/contract/keel";
import {
  KEEL_CHANGES_PATH, KEEL_LINK_LABEL, keelSourceSchema, TICKET_CLASSES,
  type ClassChange, type KeelSource, type RefreshResult, type SourceSnapshot, type TicketClass, type WorkflowCategory,
} from "@cairn/contract/tracked-work";
import type { InitiativeRead, LinkReads, ListedProject, MembershipBaseline, MembershipRead, MirrorWrite, MoveTicketRead, ReadCost, TrackerDriver, TrackerMirror } from "./tracked-work-drivers.ts";
import { LinearMirror, readLinearWriteSource, writeLinearWriteSource, type Exchange } from "./tracked-work-linear-mirror.ts";
import { LinearQuota, POINTS_BUDGET, REQUEST_BUDGET_CEILING, type LinearQuotaKind, type LinearSingleKind, type Spend } from "./tracked-work-linear-quota.ts";
import { LIGHT_BATCH, REQUEST_TIMEOUT_MS } from "./tracked-work-limits.ts";
import type { TeamKeysRead } from "./linear-team-keys.ts";
import type { WebhookRead } from "./linear-webhook-registry.ts";
import type { KeelLink, ProjectLinkReads, TicketRead, TicketStart } from "./linear-ticket-lookup.ts";
import type { OutsideBlocker, OutsideReads, OutsideTicket } from "./tracked-work-outside-tickets.ts";
import { descriptionWaitFields, parseDescriptionWait } from "./tracked-work-readiness.ts";
import type { DescriptionReads } from "./tracked-work-ticket-requirements.ts";
import { linearUuid } from "./tracked-work-keys.ts";
import { isOpen } from "./tracked-work-state.ts";

/** A connection's settings without where its key comes from; the key source answers that. */
export type LinearDriverConnection = Omit<NonNullable<CairnConfig["sidecar"]["linear"]>["connections"][string], "tokenPath">;
/** Read once per read, never cached. `credential-store-unavailable` is a vault that did not answer and may next time. */
export type LinearKeySource = () => Promise<Readonly<{ kind: "key"; key: string }> | Readonly<{ kind: "failed"; reason: "credential-unreadable" | "credential-store-unavailable" }>>;
type FetchRequest = (url: string, init: RequestInit) => Promise<Response>;
/** Where a send goes and the hourly ledger it spends from. */
export type Transport = Readonly<{ fetch: FetchRequest; quota: LinearQuota }>;
/** What one Settings save check learned: the key's organization, a refusal (HTTP 401 or a GraphQL authentication error), or no answer. */
type LinearKeyCheck = Readonly<{ kind: "confirmed"; organizationId: string; urlKey: string }> | Readonly<{ kind: "denied" | "failed" }>;
/** One Settings request's outcome: `missing` is Linear's exact not-found, `unsent` changed nothing in Linear, and after `unanswered` it may have. */
export type LinearAnswer = Readonly<{ kind: "answered"; fields: Record<string, unknown> }> | Readonly<{ kind: "missing" | "refused" }> | Readonly<{ kind: "unsent" | "unanswered"; reason: string }>;
type Fields = Record<string, unknown>;
type Member = SourceSnapshot<"membership">["members"][number];
type Blocker = Extract<Member, { presence: "present" }>["blockedBy"][number];
type StoredMember = Extract<MembershipBaseline["members"][number], { presence: "present" }>;
type GraphReply = Readonly<{ data: Fields | null; errors: readonly Fields[] }>;
/** A send's raw outcome. `errors` is null when an error entry is not an object; `body` is undefined when the reply is not JSON. */
type Sent = Readonly<{ kind: "no-reply"; reason: "timeout" | "unreachable" | "aborted" }>
  | Readonly<{ kind: "replied"; status: number; ok: boolean; cost: number | null; limited: boolean; bodyLate: boolean; body: Fields | undefined; errors: readonly Fields[] | null }>;
type Session = { token: string; signal: AbortSignal; requests: number; sent: number; replied: number; budget: number; points: number; uncounted: boolean; refusal: string | null; kind?: LinearQuotaKind; detail?: LinearSingleKind | undefined };

const linkQuotaKind = (keepReserve: boolean): LinearQuotaKind => keepReserve ? "single" : "poll";
type Move = Readonly<{ fromCategory: WorkflowCategory | null; toCategory: WorkflowCategory; changedAt: string }>;
type Swap = Exclude<ClassChange, { record: "unreadable" }>;
type CommentRead = Readonly<{ outcome: "read"; comments: readonly Fields[] }> | Readonly<{ outcome: "not-read" | "truncated" }>;

const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_REQUEST_BUDGET = 150;
/** After a reply without a cost, later sends stop at 250 requests total: an estimated 1,440,000 points at the costliest measured detail batch (5,760). */
const UNCOUNTED_REQUEST_CEILING = 250;
/** A detail batch costs up to 5,760 points; comment and project link batches also stay this small. */
const DETAIL_BATCH = 10;
/** A failed batch larger than this is asked again in groups of it, and a failed group one by one: at most ten extra requests for one bad ticket. */
const SPLIT_BATCH = 5;
const DEFAULT_ATTACHMENT_PAGE_SIZE = 50;
const CATEGORIES: ReadonlySet<string> = new Set(["triage", "backlog", "unstarted", "started", "completed", "canceled"]);
const MISSING = Symbol("missing");

const PAGE_INFO = "pageInfo { hasNextPage endCursor }";
const HISTORY_PAGE = `nodes { id createdAt fromStateId toStateId fromState { type name } toState { type name } addedLabelIds removedLabelIds } ${PAGE_INFO}`;
const RELATION_PAGE = `nodes { type issue { id identifier state { type name } } } ${PAGE_INFO}`;
const DETAIL_FIELDS = `description history(first: 50) { ${HISTORY_PAGE} } inverseRelations(first: 50) { ${RELATION_PAGE} }`;
const LINK_FIELDS = `attachments(first: $first) { nodes { url } ${PAGE_INFO} }`;
const MAX_PAGE_SIZE = 250;
/** What a read asks for first of a project's links; Linear charges for the size asked, so it stays small and reads on only while the Keel link is missing. */
const KEEL_LINK_PAGE_SIZE = 10;
const MOVE_TICKET_QUERY = `query MergeMoveTicket($id: String!) {
  issue(id: $id) { id trashed project { id slugId } state { id type }
    history(first: 50, orderBy: createdAt) { nodes { toStateId createdAt sourceActor { type subType } } pageInfo { hasNextPage } }
    team { states(first: ${MAX_PAGE_SIZE}) { nodes { id name type } pageInfo { hasNextPage } } }
    attachments(first: ${MAX_PAGE_SIZE}) { nodes { url } pageInfo { hasNextPage } }
  }
}`;
const MOVE_TICKET_MUTATION = "mutation MergeMoveSetState($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success } }";
const KEEL_LINK_PATH = new RegExp(`^/([^/]+)/([^/]+)/tree/(.+)/${KEEL_CHANGES_PATH}/([^/]+)/?$`, "u");
const PULL_REQUEST_PATH = /^\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})\/pull\/([1-9][0-9]{0,9})(?:\/.*)?$/u;
const earlierKeysOf = (keys: unknown): Readonly<{ previousIdentifiers?: string[] }> => {
  if (keys === undefined) return {};
  if (!Array.isArray(keys)) throw new ReadFailure("malformed-response");
  return { previousIdentifiers: keys.map(text) };
};

const PROJECT_QUERY = `query ProjectIssues($id: String!, $first: Int!, $after: String) {
  project(id: $id) { id name url updatedAt externalLinks(first: ${KEEL_LINK_PAGE_SIZE}) { nodes { label url } ${PAGE_INFO} } issues(first: $first, after: $after, includeArchived: true, orderBy: createdAt) {
    nodes { id identifier previousIdentifiers title url priority updatedAt completedAt team { id } state { id type name } labelIds } ${PAGE_INFO} } } }`;
const INITIATIVE_QUERY = `query InitiativeProjects($id: String!, $first: Int!, $after: String) {
  initiative(id: $id) { id name projects(first: $first, after: $after, includeArchived: true, includeSubInitiatives: true) {
    nodes { id slugId archivedAt trashed status { type } } ${PAGE_INFO} } } }`;
const WORKSPACE_STATES_QUERY = `query WorkspaceStates($after: String) {
  workflowStates(first: ${MAX_PAGE_SIZE}, after: $after) { nodes { id name team { id } } ${PAGE_INFO} } }`;
const PROJECT_TEAMS_QUERY = `query ProjectWorkflowTeams($id: String!, $after: String) {
  project(id: $id) { teams(first: ${MAX_PAGE_SIZE}, after: $after) { nodes { id name } ${PAGE_INFO} } } }`;
const HISTORY_QUERY = `query IssueHistory($id: String!, $after: String) {
  issue(id: $id) { history(first: 50, after: $after) { ${HISTORY_PAGE} } } }`;
const RELATIONS_QUERY = `query IssueBlockers($id: String!, $after: String) {
  issue(id: $id) { inverseRelations(first: 50, after: $after) { ${RELATION_PAGE} } } }`;
const VIEWER_QUERY = "query SettingsCheck { viewer { organization { id urlKey } } }";
const TEAM_KEYS_QUERY = `query WorkspaceTeams($first: Int!, $after: String) {
  organization { urlKey } teams(first: $first, after: $after, includeArchived: true) { nodes { key } ${PAGE_INFO} } }`;
const ticketQuery = (extra: string) => `query TicketByKey($id: String!) {
  issue(id: $id) { identifier previousIdentifiers title updatedAt trashed state { name type } project { id slugId name externalLinks(first: ${KEEL_LINK_PAGE_SIZE}) { nodes { label url } ${PAGE_INFO} } }${extra} } }`;
const TICKET_QUERY = ticketQuery("");
const TICKET_TEXT_QUERY = ticketQuery(" id description");
const TICKET_START_QUERY = ticketQuery(` id description labels(first: ${MAY_START_MAX_LABELS}) { nodes { name parent { name } } pageInfo { hasNextPage } } inverseRelations(first: ${MAY_START_MAX_BLOCKERS}) { ${RELATION_PAGE} }`);
const ticketQueryFor = (mode: boolean | "text") => mode === true ? TICKET_START_QUERY : mode === "text" ? TICKET_TEXT_QUERY : TICKET_QUERY;
const ticketTextOf = ({ id, description }: Fields) => ({
  ...(typeof id === "string" && id !== "" ? { issueId: id } : {}),
  ...(description === undefined ? {} : { description: descriptionText(description) }),
});
const WEBHOOK_QUERY = "query WebhookState($id: String!) { webhook(id: $id) { enabled archivedAt } }";
const CLASS_LABELS_QUERY = `query ClassLabels($names: [String!]!, $after: String) {
  issueLabels(first: ${MAX_PAGE_SIZE}, after: $after, includeArchived: true, filter: { name: { in: $names } }) { nodes { id name } ${PAGE_INFO} } }`;
const COMMENT_PAGE = `nodes { id body createdAt } ${PAGE_INFO}`;
const COMMENTS_QUERY = `query IssueComments($id: String!, $after: String) {
  issue(id: $id) { comments(first: 50, after: $after) { ${COMMENT_PAGE} } } }`;
/** Past this many comment pages a member's reasons are recorded truncated, and never read again on later refreshes. */
const COMMENT_PAGE_LIMIT = 4;
/** How far a reclassification comment may sit from its history row, and how long an unmatched change waits for one. */
const DAY_MS = 86_400_000;
const ATTACHMENTS_QUERY = `query IssueAttachments($id: String!, $first: Int!, $after: String) {
  issue(id: $id) { attachments(first: $first, after: $after) { nodes { url } ${PAGE_INFO} } } }`;

type BatchShape = Readonly<{ name: string; fields: string; variables: string; size: number; entity?: "Project" }>;
const DETAIL_BATCH_SHAPE: BatchShape = { name: "IssueDetails", fields: DETAIL_FIELDS, variables: "", size: DETAIL_BATCH };
const BLOCKER_BATCH_SHAPE: BatchShape = { name: "IssueBlockerPages", fields: `description inverseRelations(first: 20) { ${RELATION_PAGE} }`, variables: "", size: LIGHT_BATCH };
const PLACEMENT_BATCH_SHAPE: BatchShape = { name: "IssuePlacements", fields: "trashed project { id }", variables: "", size: LIGHT_BATCH };
const LINK_BATCH_SHAPE: BatchShape = { name: "IssueLinks", fields: LINK_FIELDS, variables: "$first: Int!", size: LIGHT_BATCH };
const TICKET_BATCH_SHAPE: BatchShape = { name: "IssueTickets", fields: `id identifier url updatedAt trashed description state { name type } project { name url } inverseRelations(first: 20) { ${RELATION_PAGE} }`, variables: "", size: LIGHT_BATCH };
const DESCRIPTION_BATCH_SHAPE: BatchShape = { name: "IssueDescriptions", fields: "description", variables: "", size: DETAIL_BATCH };
const DECISION_TICKET_BATCH: BatchShape = { name: "DecisionTicketStates", fields: "trashed state { type }", variables: "", size: LIGHT_BATCH };
const PROJECT_LINK_BATCH_SHAPE: BatchShape = { name: "ProjectLinks", fields: `externalLinks(first: ${KEEL_LINK_PAGE_SIZE}) { nodes { label url } ${PAGE_INFO} }`, variables: "", size: DETAIL_BATCH, entity: "Project" };
const PROJECT_LINK_PAGES_QUERY = `query ProjectLinkPages($id: String!, $after: String) {
  project(id: $id) { externalLinks(first: ${KEEL_LINK_PAGE_SIZE}, after: $after) { nodes { label url } ${PAGE_INFO} } } }`;
const COMMENT_BATCH_SHAPE: BatchShape = { name: "IssueCommentPages", fields: `comments(first: 50) { ${COMMENT_PAGE} }`, variables: "", size: DETAIL_BATCH };

function batchQuery(shape: BatchShape, count: number): string {
  const { entity = "Issue" } = shape;
  const root = entity.toLowerCase();
  const indexes = Array.from({ length: count }, (_, index) => index);
  const parameters = [...indexes.map((index) => `$id${index}: String!`), ...shape.variables === "" ? [] : [shape.variables]];
  return `query ${shape.name}(${parameters.join(", ")}) {
    ${indexes.map((index) => `${root}${index}: ${root}(id: $id${index}) { ...Fields }`).join("\n    ")}
  }
  fragment Fields on ${entity} { ${shape.fields} }`;
}

/**
 * The canonical ref for a GitHub pull request URL, or null for any other URL. Owner and repository compare
 * without case, as GitHub's do; a scheme, `www.`, trailing tab, query or fragment names the same pull request.
 */
function pullRequestExternalId(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || (parsed.hostname !== GITHUB_HOST && parsed.hostname !== `www.${GITHUB_HOST}`) || parsed.port !== "") return null;
  const match = PULL_REQUEST_PATH.exec(parsed.pathname);
  if (match === null) return null;
  const [, owner, repository, number] = match;
  return `${owner!.toLowerCase()}/${repository!.toLowerCase()}#${number!}`;
}

/** The OpenSpec change a Keel link's URL names, or null when it is not a GitHub change directory. */
function keelSourceOfUrl(url: string): KeelSource | null {
  if (!URL.canParse(url)) return null;
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || (parsed.hostname !== GITHUB_HOST && parsed.hostname !== `www.${GITHUB_HOST}`) || parsed.port !== "") return null;
  const match = KEEL_LINK_PATH.exec(parsed.pathname);
  if (match === null) return null;
  let ref: string;
  try {
    ref = decodeURIComponent(match[3]!);
  } catch {
    return null;
  }
  const source = keelSourceSchema.safeParse({ repository: `${match[1]!}/${match[2]!}`, ref, changeId: match[4]! });
  return source.success ? source.data : null;
}

/**
 * The first link labelled Keel decides: its change, or an unreadable-link flag when it names none, so a later link never wins.
 * No fields when the reply leaves the links out, so the last confirmed link stands.
 */
function keelFieldsOfLinks(links: unknown): KeelLink {
  if (links === undefined || links === null) return {};
  const nodes = fields(links).nodes;
  if (nodes === undefined || nodes === null) return {};
  if (!Array.isArray(nodes)) return malformed();
  for (const node of nodes) {
    const link = fields(node);
    if (link.label !== KEEL_LINK_LABEL) continue;
    const keelSource = typeof link.url === "string" ? keelSourceOfUrl(link.url) : null;
    return keelSource === null ? { keelSource, keelLinkUnreadable: true } : { keelSource };
  }
  return { keelSource: null };
}

/** What one page of a project's links settled: its link, whether a Keel link decided it, and the next cursor. */
type KeelPage = Readonly<{ link: KeelLink; decided: boolean; more: boolean; endCursor: string | null }>;

function keelPageOf(links: unknown): KeelPage {
  if (links === undefined || links === null) return { link: {}, decided: false, more: false, endCursor: null };
  const connection = fields(links);
  const { nodes } = connection;
  if (nodes === undefined || nodes === null) return { link: {}, decided: false, more: false, endCursor: null };
  if (!Array.isArray(nodes)) return malformed();
  const link = keelFieldsOfLinks(links);
  const pageInfo = typeof connection.pageInfo === "object" && connection.pageInfo !== null ? connection.pageInfo as Fields : {};
  const more = pageInfo.hasNextPage === true;
  const endCursor = more && typeof pageInfo.endCursor === "string" && pageInfo.endCursor !== "" ? pageInfo.endCursor : null;
  return { link, decided: nodes.some((node) => fields(node).label === KEEL_LINK_LABEL), more, endCursor };
}

class ReadFailure extends Error {
  readonly reason: string;
  /** Linear refused the key itself, as opposed to failing to answer. */
  readonly denied: boolean;

  constructor(reason: string, denied = false) {
    super(reason);
    this.reason = reason;
    this.denied = denied;
  }
}

const isAuthenticationError = (error: Fields) => fields(error.extensions ?? {}).code === "AUTHENTICATION_ERROR";
/** The type Linear's own SDK maps to Forbidden. */
const isForbidden = (error: Fields) => fields(error.extensions ?? {}).type === "forbidden";

type BatchReply = Fields | typeof MISSING | ReadFailure;
type BatchReplies = Map<string, BatchReply>;

/** The ticket in a batch reply, with its blockers, description wait and Linear project when it has one. */
function outsideTicket(reply: Fields, issueId: string, blockedBy: readonly OutsideBlocker[]): OutsideTicket {
  const state = fields(reply.state);
  const project = reply.project == null ? null : fields(reply.project);
  return {
    issueId,
    key: text(reply.identifier),
    url: text(reply.url),
    statusName: text(state.name),
    ...(typeof reply.updatedAt === "string" && Number.isFinite(Date.parse(reply.updatedAt)) ? { updatedAt: reply.updatedAt } : {}),
    category: categoryOf(state.type),
    blockedBy,
    descriptionWait: parseDescriptionWait(descriptionText(reply.description)),
    ...(project === null ? {} : { projectName: text(project.name), projectUrl: text(project.url) }),
  };
}

function ticketLabelsOf(value: unknown): Readonly<{ labels: MayStartTicketFacts["labels"]; incomplete: boolean }> {
  if (value === undefined) return { labels: [], incomplete: true };
  const { nodes, pageInfo } = fields(value);
  if (!Array.isArray(nodes)) return malformed();
  const labels = nodes.map((node) => {
    const label = fields(node);
    return { name: text(label.name), group: label.parent == null ? null : text(fields(label.parent).name) };
  }).sort((left, right) => compareText(left.name, right.name) || compareText(left.group ?? "", right.group ?? ""));
  return { labels, incomplete: fields(pageInfo).hasNextPage !== false };
}

function descriptionText(value: unknown): string | null {
  return value === null ? null : typeof value === "string" ? value : malformed();
}

/** The work's result, or the signal's abort when that comes first. The work itself keeps running. */
async function within<Value>(signal: AbortSignal, work: Promise<Value>): Promise<Value> {
  const cut = Promise.withResolvers<never>();
  const onAbort = () => cut.reject(signal.reason);
  if (signal.aborted) onAbort();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([work, cut.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** The project or initiative a read started from is confirmed gone; a project read then makes both project and membership absent. */
class RootMissing extends Error {}

/** A connection with more pages than its read allows. */
class TooManyPages extends Error {}

/** What a read spent: requests sent and summed `x-complexity` points, unknown once any request got no reply or a reply lacked the header. */
function costOf(session: Session | undefined): ReadCost {
  return { requests: session?.sent ?? 0, points: session !== undefined && (session.uncounted || session.replied < session.sent) ? null : session?.points ?? 0 };
}

const malformed = (): never => { throw new ReadFailure("malformed-response"); };

/** The raw `root.id` stays the placement check's operand; only a valid UUID, lower-cased, leaves the driver. */
const canonical = (projectUuid: string | undefined): { canonicalProjectId?: string } => {
  const id = linearUuid(projectUuid);
  return id === undefined ? {} : { canonicalProjectId: id };
};

const swapOf = ({ historyId, changedAt, from, to }: Swap) => ({ historyId, changedAt, from, to });

function fields(value: unknown): Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Fields : malformed();
}

function moveNodes(page: Fields): Fields[] {
  return Array.isArray(page.nodes) ? page.nodes.map(fields) : malformed();
}

function text(value: unknown): string {
  return typeof value === "string" && value !== "" ? value : malformed();
}

function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : text(value);
}

function categoryOf(stateType: unknown): WorkflowCategory {
  if (stateType === "duplicate") return "canceled";
  return typeof stateType === "string" && CATEGORIES.has(stateType) ? stateType as WorkflowCategory : malformed();
}

function priorityRank(priority: unknown): number | null {
  if (typeof priority !== "number" || !Number.isInteger(priority) || priority < 0 || priority > 4) return malformed();
  return priority === 0 ? null : priority;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Absence is recorded only on Linear's exact entity-level not-found for this alias; any other error fails the read. */
function entityNotFound(errors: readonly Readonly<{ message?: unknown; code?: unknown; path?: unknown }>[], alias: string, entity: string): boolean {
  const [error] = errors;
  const path = error?.path;
  return errors.length === 1 && error?.message === `Entity not found: ${entity}`
    && error.code === "INPUT_ERROR" && Array.isArray(path) && path.length === 1 && path[0] === alias;
}

function single(reply: GraphReply, alias: string, entity: string): Fields | typeof MISSING {
  if (reply.errors.length === 0) return fields(reply.data?.[alias]);
  if (entityNotFound(reply.errors.map((error) => ({ ...error, code: fields(error.extensions ?? {}).code })), alias, entity)) return MISSING;
  throw new ReadFailure("source-error");
}

/**
 * Linear keeps completedAt at the first completion, so a proven exit then re-entry moves it to the later entry.
 * History that ends with an exit after that completion is a reopen between the page and history requests: unresolved, which fails the read.
 */
function completion(moves: readonly Move[], pageCompletedAt: string | null): Readonly<{ completedAt: string | null; unresolved: boolean }> {
  let latest = pageCompletedAt;
  let lastEntry: string | null = null;
  let exitedAt: string | null = null;
  for (const move of moves) {
    if (move.fromCategory === "completed" && move.toCategory !== "completed") exitedAt = move.changedAt;
    if (move.toCategory !== "completed" || move.fromCategory === null || move.fromCategory === "completed") continue;
    if (exitedAt !== null && (latest === null || Date.parse(move.changedAt) > Date.parse(latest))) latest = move.changedAt;
    lastEntry = move.changedAt;
    exitedAt = null;
  }
  const completedAt = pageCompletedAt === null ? lastEntry : latest;
  return { completedAt, unresolved: exitedAt !== null && (completedAt === null || Date.parse(exitedAt) >= Date.parse(completedAt)) };
}

/**
 * A stored member stands for a listed issue only at the exact same version and page fields, and only while every
 * state its history moved through still exists. Linear's raw completedAt is not compared: the stored one is derived.
 */
function unchanged(issue: Fields, prior: StoredMember, states: ReadonlySet<string>, classes: ReadonlyMap<string, TicketClass>): boolean {
  const state = fields(issue.state);
  // A label edit may leave updatedAt alone. Rows stored before class history, earlier keys or transition state names are read once.
  return prior.classLabels !== undefined && prior.previousIdentifiers !== undefined && classesOf(issue.labelIds, classes).join() === prior.classLabels.join() && issue.updatedAt === prior.sourceChangedAt && issue.identifier === prior.identifier && issue.title === prior.title
    && issue.url === prior.url && fields(issue.team).id === prior.teamId && state.id === prior.workflowStateId
    && state.name === prior.workflowStateName && categoryOf(state.type) === prior.category && priorityRank(issue.priority) === prior.priorityRank
    && prior.transitions.every((move) => move.fromStateName !== undefined && move.toStateName !== undefined
      && states.has(move.toStateId) && (move.fromCategory === null || states.has(move.fromStateId ?? "")));
}

type BlockerRead = Readonly<{ blockedBy: readonly Blocker[] } & ReturnType<typeof descriptionWaitFields>>;

/** The stored member back in the source shape, so the store stamps its completion and retained history again; its blockers and description wait are this read's. */
function reuse(prior: StoredMember, read: BlockerRead | typeof MISSING | undefined): Member {
  if (read === MISSING) return { issueRef: prior.issueRef, presence: "absent" };
  const { completion, retainedHistory, ...member } = prior;
  void completion;
  void retainedHistory;
  if (read === undefined) return member;
  const { descriptionWaitKind: priorKind, ...withoutKind } = member;
  void priorKind;
  return { ...withoutKind, ...read, blockedBy: [...read.blockedBy] };
}

/** The class names of label IDs, sorted and deduplicated; other labels, `clerical` among them, are not classes. */
function classesOf(labelIds: unknown, classes: ReadonlyMap<string, TicketClass>): TicketClass[] {
  const ids = labelIds === null || labelIds === undefined ? [] : Array.isArray(labelIds) ? labelIds.map(text) : malformed();
  return [...new Set(ids.flatMap((id) => classes.get(id) ?? []))].sort(compareText);
}

/**
 * Class label swaps in history order. Linear writes a swap as one row; two class rows at one instant are one
 * mutation, so exactly such a pair is read as one swap. Two or more classes on a side is unreadable, and an add or
 * removal alone is a first classification or an unclassing, not a change.
 */
function classChangesOf(history: readonly Fields[], classes: ReadonlyMap<string, TicketClass>): ClassChange[] {
  const rows = history.map((row) => ({ id: text(row.id), at: text(row.createdAt), added: classesOf(row.addedLabelIds, classes), removed: classesOf(row.removedLabelIds, classes) }))
    .filter((row) => row.added.length + row.removed.length > 0)
    .sort((left, right) => compareText(left.at, right.at) || compareText(left.id, right.id));
  const units: (typeof rows)[number][] = [];
  for (const row of rows) {
    const last = units.at(-1);
    const group = rows.filter((other) => other.at === row.at);
    if (group.length === 2 && last !== undefined && last.at === row.at) units[units.length - 1] = { ...last, added: [...last.added, ...row.added], removed: [...last.removed, ...row.removed] };
    else units.push(row);
  }
  return units.flatMap((unit): ClassChange[] => {
    const added = [...new Set(unit.added.filter((name) => !unit.removed.includes(name)))];
    const removed = [...new Set(unit.removed.filter((name) => !unit.added.includes(name)))];
    if (added.length > 1 || removed.length > 1) return [{ record: "unreadable", historyId: unit.id, changedAt: unit.at }];
    return added.length === 1 && removed.length === 1 ? [{ record: "not-read", historyId: unit.id, changedAt: unit.at, from: removed[0]!, to: added[0]! }] : [];
  });
}

/** Whether a change still waits on a comment read: never read, failed, or unmatched before its day was up. */
const awaitingReason = (change: ClassChange): boolean => change.record === "not-read" || (change.record === "none" && !change.settled);

/**
 * Pairs each swap with a reclassification comment for the same classes, closest in time first and one to one, never
 * more than a day apart. Linear's comment time decides; the fence's own `at` is never used.
 */
function matchReasons(swaps: readonly Swap[], comments: readonly Fields[]): Map<string, Extract<ClassChange, { record: "matched" }>> {
  const fences = comments.flatMap((comment) => {
    const fence = readReclassifiedComment(text(comment.body));
    return fence.kind === "record" ? [{ ...fence, commentId: text(comment.id), postedAt: Date.parse(text(comment.createdAt)) }] : [];
  });
  const pairs = swaps.flatMap((swap) => fences.filter((fence) => fence.from === swap.from && fence.to === swap.to)
    .map((fence) => ({ swap, fence, gap: Math.abs(fence.postedAt - Date.parse(swap.changedAt)) })))
    .filter((pair) => pair.gap <= DAY_MS)
    .sort((left, right) => left.gap - right.gap || Date.parse(left.swap.changedAt) - Date.parse(right.swap.changedAt)
      || left.fence.postedAt - right.fence.postedAt || compareText(left.fence.commentId, right.fence.commentId));
  const matched = new Map<string, Extract<ClassChange, { record: "matched" }>>();
  const used = new Set<string>();
  for (const { swap, fence } of pairs) {
    if (matched.has(swap.historyId) || used.has(fence.commentId)) continue;
    used.add(fence.commentId);
    const { historyId, changedAt, from, to } = swap;
    matched.set(historyId, { record: "matched", historyId, changedAt, from, to, commentId: fence.commentId, actor: fence.actor, reason: fence.reason });
  }
  return matched;
}

/** Reads a connection to its last page; a repeated or missing cursor fails the read rather than looping or stopping short. */
async function collectPages(readPage: (after: string | null) => Promise<unknown>, firstPage?: unknown, pageLimit = Number.POSITIVE_INFINITY): Promise<Fields[]> {
  const nodes: Fields[] = [];
  const cursors = new Set<string>();
  let after: string | null = null;
  let page = firstPage;
  for (;;) {
    const connection = fields(page ?? await readPage(after));
    page = undefined;
    const pageInfo = fields(connection.pageInfo);
    if (!Array.isArray(connection.nodes)) return malformed();
    nodes.push(...connection.nodes.map(fields));
    if (pageInfo.hasNextPage === false) return nodes;
    if (cursors.size + 1 >= pageLimit) throw new TooManyPages();
    if (pageInfo.hasNextPage !== true || typeof pageInfo.endCursor !== "string" || cursors.has(pageInfo.endCursor)) {
      throw new ReadFailure("cursor-stuck");
    }
    after = pageInfo.endCursor;
    cursors.add(after);
  }
}

/** A driver that can read workspace-wide lists once for a round of polls; calling what `openRound` returns ends the round. */
export type RoundSharer = Readonly<{ openRound(): () => void }>;
export const sharesRounds = <Driver extends object>(driver: Driver): driver is Driver & RoundSharer => "openRound" in driver;
/** What a round holds. Only a list that was read in full is kept, so a failed read is asked again. */
type Round = { open: number; classes?: ReadonlyMap<string, TicketClass>; teamOfState?: ReadonlyMap<string, Readonly<{ team: string; name: string }>> };

export type LinearDriverOptions = Readonly<{
  connectionId: string;
  connection: LinearDriverConnection;
  keySource: LinearKeySource;
  fetchRequest?: FetchRequest;
  now?: () => Date;
  pageSize?: number;
  attachmentPageSize?: number;
  requestBudget?: number;
  /** The hourly ledger and cooldown every connection of one Linear user shares. */
  quota: LinearQuota;
}>;

/**
 * Reads one Linear project's members, and completed members' PR links, over GraphQL. The key comes from its key source on every read and is sent only to Linear.
 * Every membership read lists the whole project; with a reusable baseline, only new and changed issues are read in detail.
 */
export class LinearDriver implements TrackerDriver {
  readonly refreshIntervalMs: number;
  readonly #connectionId: string;
  readonly #connection: LinearDriverConnection;
  readonly #keySource: LinearKeySource;
  readonly #fetch: FetchRequest;
  readonly #now: () => Date;
  readonly #pageSize: number;
  readonly #attachmentPageSize: number;
  readonly #requestBudget: number;
  readonly #quota: LinearQuota;
  readonly mirror?: TrackerMirror;
  readonly #writeSource = (query: string, variables: Fields, signal: AbortSignal, kind: LinearQuotaKind) => this.#mirrorSend(query, variables, signal, kind);
  #round: Round | null = null;

  constructor(options: LinearDriverOptions) {
    this.#connectionId = options.connectionId;
    this.#connection = options.connection;
    this.#keySource = options.keySource;
    this.#fetch = options.fetchRequest ?? fetch;
    this.#now = options.now ?? (() => new Date());
    this.#pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
    this.#attachmentPageSize = options.attachmentPageSize ?? DEFAULT_ATTACHMENT_PAGE_SIZE;
    this.#requestBudget = options.requestBudget ?? DEFAULT_REQUEST_BUDGET;
    this.#quota = options.quota;
    this.refreshIntervalMs = options.connection.refreshIntervalSeconds * 1000;
    if (options.connection.mirror !== undefined) {
      this.mirror = new LinearMirror(options.connection.mirror, this.#writeSource, this.#now, this.refreshIntervalMs);
    }
  }

  readMoveTicket(issueId: string, projectId: string, pullRequests: readonly string[], signal: AbortSignal, spend?: (cost: ReadCost) => void): Promise<MoveTicketRead> {
    return readLinearWriteSource((query, variables) => this.#mirrorSend(query, variables, signal, "single", spend, "moves"), MOVE_TICKET_QUERY, { id: issueId }, signal, (data): MoveTicketRead => {
      try {
        const issue = fields(data.issue);
        if (text(issue.id) !== issueId) return malformed();
        if (issue.trashed === true || issue.project === null) return { kind: "left" };
        const project = fields(issue.project);
        if (text(project.id) !== projectId && text(project.slugId) !== projectId) return { kind: "left" };
        const attachments = fields(issue.attachments);
        const attached = moveNodes(attachments).some(({ url }) => {
          const address = pullRequestExternalId(text(url));
          return address !== null && pullRequests.includes(address);
        });
        if (!attached) return fields(attachments.pageInfo).hasNextPage === false ? { kind: "left" } : { kind: "failed", reason: "links-incomplete" };
        const teamStates = fields(fields(issue.team).states);
        if (fields(teamStates.pageInfo).hasNextPage !== false) return { kind: "failed", reason: "catalog-incomplete" };
        const statuses = moveNodes(teamStates).map(({ id, name, type }) => ({ id: text(id), name: text(name), type: text(type) }));
        const state = fields(issue.state);
        const page = fields(issue.history);
        const history = moveNodes(page).map(({ toStateId, createdAt, sourceActor }) => {
          const at = Date.parse(text(createdAt));
          if (!Number.isFinite(at)) return malformed();
          const actor = sourceActor === null ? null : fields(sourceActor);
          return { toStateId: toStateId === null ? null : text(toStateId), at,
            sourceActor: actor === null ? null : { type: text(actor.type), subType: actor.subType === null ? null : text(actor.subType) } };
        });
        const more = fields(page.pageInfo).hasNextPage;
        if (typeof more !== "boolean") return malformed();
        const oldest = history.at(-1)?.at;
        const ordered = history.every((change, index) => index === 0 || history[index - 1]!.at >= change.at);
        const complete = !more || (ordered && oldest !== undefined && history.some((change) => change.toStateId !== null && change.at > oldest));
        return { kind: "read", state: { id: text(state.id), category: categoryOf(state.type) }, statuses, history: complete ? history : [] };
      } catch (error) {
        if (error instanceof ReadFailure) return { kind: "failed", reason: error.reason };
        throw error;
      }
    }, (errors) => entityNotFound(errors, "issue", "Issue") ? { kind: "left" } : { kind: "failed", reason: "source-error" });
  }

  writeMoveTicket(issueId: string, stateId: string, signal: AbortSignal, spend?: (cost: ReadCost) => void): Promise<MirrorWrite> {
    return writeLinearWriteSource((query, variables) => this.#mirrorSend(query, variables, signal, "single", spend, "moves"), MOVE_TICKET_MUTATION, { id: issueId, stateId }, signal, "issueUpdate", "status-rejected");
  }

  openRound(): () => void {
    const round = this.#round ??= { open: 0 };
    round.open += 1;
    return () => {
      if ((round.open -= 1) === 0) this.#round = null;
    };
  }

  async readMembership(projectId: string, signal: AbortSignal, baseline?: MembershipBaseline): Promise<MembershipRead> {
    let project: RefreshResult<"project"> | undefined;
    let projectUuid: string | undefined;
    let opened: Session | undefined;
    try {
      const session: Session = { token: await this.#token(), signal, requests: 0, sent: 0, replied: 0, budget: this.#requestBudget, points: 0, uncounted: false, refusal: null };
      opened = session;
      const issues = await collectPages(async (after) => {
        const root = single(await this.#post(session, PROJECT_QUERY, { id: projectId, first: this.#pageSize, after }), "project", "Project");
        if (root === MISSING) throw new RootMissing();
        projectUuid ??= text(root.id);
        project ??= { outcome: "read", snapshot: { name: text(root.name), url: text(root.url), ...await this.#keelLinkOrUnknown(session, projectUuid, root.externalLinks) }, readAt: this.#readAt(), sourceChangedAt: text(root.updatedAt) };
        return root.issues;
      });
      const ids = issues.map((issue) => text(issue.id));
      if (new Set(ids).size !== ids.length) throw new ReadFailure("duplicate-issue");
      const members = await this.#members(session, projectUuid ?? malformed(), issues, baseline);
      const sourceChangedAt = project?.outcome === "read" ? project.sourceChangedAt : malformed();
      return { project: project ?? malformed(), membership: { outcome: "read", snapshot: { members }, readAt: this.#readAt(), sourceChangedAt }, cost: costOf(session), ...canonical(projectUuid) };
    } catch (error) {
      if (error instanceof RootMissing) {
        const absent = { outcome: "absent", readAt: this.#readAt(), sourceChangedAt: null } as const;
        return { project: absent, membership: absent, cost: costOf(opened) };
      }
      const reason = signal.aborted ? "aborted" : error instanceof ReadFailure ? error.reason : "read-error";
      const failed = { outcome: "failed", failure: reason, readAt: this.#readAt() } as const;
      return { project: project ?? failed, membership: failed, cost: costOf(opened), ...(project === undefined ? {} : canonical(projectUuid)) };
    }
  }

  async readWorkflowTeams(projectId: string, signal: AbortSignal): Promise<Readonly<{ result: RefreshResult<"workflow-teams">; cost: ReadCost }>> {
    let opened: Session | undefined;
    try {
      const session: Session = { token: await this.#token(), signal, requests: 0, sent: 0, replied: 0, budget: this.#requestBudget, points: 0, uncounted: false, refusal: null };
      opened = session;
      const teams = await collectPages(async (after) => {
        const project = single(await this.#post(session, PROJECT_TEAMS_QUERY, { id: projectId, after }), "project", "Project");
        if (project === MISSING) throw new RootMissing();
        return project.teams;
      });
      const states = this.#round?.teamOfState ?? await this.#readStates(session);
      return { result: { outcome: "read", snapshot: { teams: teams.map((team) => ({ id: text(team.id), name: text(team.name),
        states: [...states.values()].filter((state) => state.team === team.id).map((state) => state.name) })) }, readAt: this.#readAt(), sourceChangedAt: null }, cost: costOf(session) };
    } catch (error) {
      return { result: { outcome: "failed", failure: signal.aborted ? "aborted" : error instanceof ReadFailure ? error.reason : "read-error", readAt: this.#readAt() }, cost: costOf(opened) };
    }
  }

  /** The initiative's name and its projects: each one's slug ID (the form a pasted project URL registers under), UUID and whether it is finished. */
  async readInitiative(initiativeId: string, signal: AbortSignal): Promise<InitiativeRead> {
    let opened: Session | undefined;
    try {
      const session: Session = { token: await this.#token(), signal, requests: 0, sent: 0, replied: 0, budget: this.#requestBudget, points: 0, uncounted: false, refusal: null };
      opened = session;
      let name: string | undefined;
      const projects = await collectPages(async (after) => {
        const root = single(await this.#post(session, INITIATIVE_QUERY, { id: initiativeId, first: MAX_PAGE_SIZE, after }), "initiative", "Initiative");
        if (root === MISSING) throw new RootMissing();
        name ??= text(root.name);
        return root.projects;
      });
      const listed = new Map(projects.map((project): [string, ListedProject] => {
        const slugId = text(project.slugId);
        const { type } = fields(project.status);
        const finished = type === "completed" || type === "canceled" || project.archivedAt != null || project.trashed === true;
        return [slugId, { slugId, id: text(project.id), finished }];
      }));
      return { outcome: "read", name: name ?? malformed(), projects: [...listed.values()].sort((left, right) => compareText(left.slugId, right.slugId)), cost: costOf(session) };
    } catch (error) {
      if (error instanceof RootMissing) return { outcome: "absent", cost: costOf(opened) };
      const failure = signal.aborted ? "aborted" : error instanceof ReadFailure ? error.reason : "read-error";
      return { outcome: "failed", failure, cost: costOf(opened) };
    }
  }

  async readTeamKeys(signal: AbortSignal, kind: LinearQuotaKind = "single"): Promise<TeamKeysRead> {
    // A pass can wait for this read, so a key that never comes must not hold it.
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    try {
      const session: Session = { token: await within(AbortSignal.any([signal, timeout]), this.#token()), signal, requests: 0, sent: 0, replied: 0, budget: this.#requestBudget, points: 0, uncounted: false, refusal: null, kind };
      let workspace: string | undefined;
      const teams = await collectPages(async (after) => {
        const reply = await this.#post(session, TEAM_KEYS_QUERY, { first: MAX_PAGE_SIZE, after });
        if (reply.errors.length > 0) throw new ReadFailure("source-error");
        const data = fields(reply.data);
        workspace ??= text(fields(data.organization).urlKey);
        return data.teams;
      });
      return { kind: "read", workspace: workspace ?? malformed(), teamKeys: teams.map((team) => text(team.key)) };
    } catch (error) {
      return { kind: "failed", reason: signal.aborted ? "aborted" : error instanceof ReadFailure ? error.reason : error === timeout.reason ? "timeout" : "read-error" };
    }
  }

  async readTicket(key: string, signal: AbortSignal, withStart: boolean | "text" = false, kind: LinearQuotaKind = "single"): Promise<TicketRead> {
    let opened: Session | undefined;
    try {
      // The budget also covers the ticket's project link pages, which a missing Keel link may need.
      const session: Session = { token: await this.#token(), signal, requests: 0, sent: 0, replied: 0, budget: this.#requestBudget, points: 0, uncounted: false, refusal: null, kind, detail: "ticket" };
      opened = session;
      const issue = single(await this.#post(session, ticketQueryFor(withStart), { id: key }), "issue", "Issue");
      if (issue === MISSING || issue.trashed === true) return { kind: "not-found" };
      const state = fields(issue.state);
      const project = issue.project == null ? null : fields(issue.project);
      if (!Array.isArray(issue.previousIdentifiers)) return malformed();
      const ticket = {
        key: text(issue.identifier), title: text(issue.title), status: { name: text(state.name), category: categoryOf(state.type) },
        project: project === null ? null : text(project.name), updatedAt: text(issue.updatedAt),
      };
      return { kind: "read", ticket, earlierKeys: issue.previousIdentifiers.map(text), project: project === null ? null : { id: text(project.id), slugId: text(project.slugId), link: await this.#keelLinkOrUnknown(session, text(project.id), project.externalLinks) }, ...withStart === true ? { start: this.#ticketStart(issue, ticket) } : {},
        ...withStart ? ticketTextOf(issue) : {} };
    } catch (error) {
      const reason = signal.aborted ? "aborted" : error instanceof ReadFailure ? error.reason : "read-error";
      // The session latches every quota, points and rate-limit refusal.
      return { kind: !signal.aborted && opened?.refusal != null ? "quota" : "failed", reason };
    }
  }

  async readTickets(keys: readonly string[], signal: AbortSignal, kind: LinearQuotaKind = "single"): Promise<OutsideReads> {
    const askedAt = new Map<string, string>();
    const read = await this.#readNow(TICKET_BATCH_SHAPE, keys, async (reply, session) => {
      if (reply instanceof ReadFailure) throw reply;
      if (reply === MISSING || reply.trashed === true) return { kind: "answered", ticket: null } as const;
      const issueId = text(reply.id);
      const relations = await this.#morePages(session, issueId, RELATIONS_QUERY, "inverseRelations", reply.inverseRelations);
      const blockedBy = this.#blockedBy(relations).map(({ issueRef, identifier, category }): OutsideBlocker => ({ issueId: issueRef.externalId, identifier, category }));
      return { kind: "answered", ticket: outsideTicket(reply, issueId, blockedBy) } as const;
    }, signal, askedAt, kind, "plan tickets");
    return { ...read, askedAt };
  }

  readDecisionTicketStates(keys: readonly string[], signal: AbortSignal) {
    return this.#readNow(DECISION_TICKET_BATCH, keys, reply => {
      if (reply instanceof ReadFailure) throw reply;
      return { kind: "read", state: reply === MISSING || reply.trashed === true ? "not-found" : categoryOf(fields(reply.state).type) } as const;
    }, signal, undefined, "poll");
  }

  /** Ticket descriptions by issue id, under the same limits as `readTickets`. */
  readDescriptions(issueIds: readonly string[], signal: AbortSignal): Promise<DescriptionReads> {
    return this.#readNow(DESCRIPTION_BATCH_SHAPE, issueIds, (reply) => {
      if (reply instanceof ReadFailure) throw reply;
      if (reply === MISSING) return { kind: "answered", found: false, description: null } as const;
      return { kind: "answered", found: true, description: reply.description === null ? null : typeof reply.description === "string" ? reply.description : malformed() } as const;
    }, signal);
  }

  /** Where each project's Keel link points now, under the same limits as `readTickets`. */
  async readProjectLinks(projectIds: readonly string[], signal: AbortSignal): Promise<ProjectLinkReads> {
    return (await this.#readNow(PROJECT_LINK_BATCH_SHAPE, projectIds, async (reply, session, projectId) => {
      if (reply instanceof ReadFailure) throw reply;
      return { kind: "answered", link: reply === MISSING ? null : await this.#keelLink(session, projectId, reply.externalLinks) } as const;
    }, signal, undefined, "single", "project links")).reads;
  }

  async #readNow<Answer>(shape: BatchShape, keys: readonly string[], answerOf: (reply: BatchReply, session: Session, key: string) => Answer | Promise<Answer>, signal: AbortSignal, askedAt?: Map<string, string>, kind: LinearQuotaKind = "poll", detail?: LinearSingleKind) {
    const reads = new Map<string, Answer | Readonly<{ kind: "failed"; reason: string }>>();
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const limit = AbortSignal.any([signal, timeout]);
    const failed = (error: unknown) => ({ kind: "failed", reason: signal.aborted ? "aborted" : timeout.aborted ? "timeout" : error instanceof ReadFailure ? error.reason : "read-error" }) as const;
    let session: Session;
    try {
      session = { token: await within(limit, this.#token()), signal: limit, requests: 0, sent: 0, replied: 0, budget: this.#requestBudget, points: 0, uncounted: false, refusal: null, kind, detail };
    } catch (error) {
      return { reads: new Map(keys.map((key) => [key, failed(error)])), cost: costOf(undefined) };
    }
    for (let start = 0; start < keys.length; start += shape.size) {
      const batch = keys.slice(start, start + shape.size);
      const replies: BatchReplies = new Map();
      try {
        await this.#batch(session, shape, batch, {}, replies, askedAt);
      } catch (error) {
        for (const key of batch) reads.set(key, failed(error));
      }
      for (const [key, reply] of replies) {
        try {
          reads.set(key, await answerOf(reply, session, key));
        } catch (error) {
          reads.set(key, failed(error));
        }
      }
    }
    return { reads, cost: costOf(session) };
  }

  async readWebhook(webhookId: string, signal: AbortSignal, kind: LinearQuotaKind = "single"): Promise<WebhookRead> {
    let opened: Session | undefined;
    try {
      const session: Session = { token: await this.#token(), signal, requests: 0, sent: 0, replied: 0, budget: 1, points: 0, uncounted: false, refusal: null, kind };
      opened = session;
      const reply = await this.#post(session, WEBHOOK_QUERY, { id: webhookId });
      if (reply.errors.some((error) => isAuthenticationError(error) || isForbidden(error))) return { kind: "unknown" };
      const webhook = single(reply, "webhook", "Webhook");
      if (webhook === MISSING) return { kind: "unknown" };
      if (typeof webhook.enabled !== "boolean") return malformed();
      return { kind: "read", paused: !webhook.enabled || webhook.archivedAt != null };
    } catch (error) {
      if (error instanceof ReadFailure && (error.denied || error.reason === "http-403")) return { kind: "unknown" };
      const reason = signal.aborted ? "aborted" : error instanceof ReadFailure ? error.reason : "read-error";
      return { kind: !signal.aborted && opened?.refusal != null ? "quota" : "failed", reason };
    }
  }

  /** Every listed issue as a member: the stored one where it is unchanged, otherwise read in detail. */
  async #members(session: Session, projectUuid: string, issues: readonly Fields[], baseline: MembershipBaseline | undefined): Promise<Member[]> {
    const earlier = new Map<string, StoredMember>();
    for (const member of baseline?.members ?? []) {
      if (member.presence === "present" && member.issueRef.connectionId === this.#connectionId) earlier.set(member.issueRef.externalId, member);
    }
    const listed = new Set(issues.map((issue) => text(issue.id)));
    const unlisted = [...earlier.keys()].filter((id) => !listed.has(id));
    // Once the list is known, the read can also spend one batch per listed or departed member, up to the ceiling.
    session.budget = Math.min(REQUEST_BUDGET_CEILING, this.#requestBudget + Math.ceil((listed.size + unlisted.length) / DETAIL_BATCH));
    const reusable = baseline?.reusable === true;
    const held = this.#round?.classes;
    let classes = held ?? await this.#classLabels(session);
    const states = await this.#workspaceStates(session, reusable && issues.some((issue) => earlier.has(text(issue.id))));
    const reused = new Map<string, StoredMember>();
    const reuseUnchanged = () => {
      reused.clear();
      for (const issue of issues) {
        const prior = earlier.get(text(issue.id));
        if (reusable && prior !== undefined && unchanged(issue, prior, states, classes)) reused.set(prior.issueRef.externalId, prior);
      }
    };
    reuseUnchanged();
    // A held list may predate a class label, which a detail read would then drop from the stored ticket.
    if (held !== undefined && reused.size < listed.size) {
      classes = await this.#classLabels(session);
      reuseUnchanged();
    }
    await this.#confirmRemovals(session, projectUuid, unlisted);
    const details = await this.#readAll(session, DETAIL_BATCH_SHAPE, [...listed].filter((id) => !reused.has(id)));
    // A blocker closing or reopening does not move the blocked issue's version, so open members' blockers are read every
    // time and closed members' blockers when the baseline says they are due.
    const blockers = await this.#blockers(session, [...reused.values()]
      .filter((member) => isOpen(member.category) || baseline?.blockersDue?.has(member.issueRef.externalId) === true).map((member) => member.issueRef.externalId));
    const members: Member[] = [];
    for (const issue of issues) {
      const prior = reused.get(text(issue.id));
      members.push(prior === undefined ? await this.#member(session, issue, details.get(text(issue.id)), classes) : reuse(prior, blockers.get(prior.issueRef.externalId)));
    }
    return this.#classReasons(session, members, earlier);
  }

  /** Every ID of a class label, archived ones included; a failed page fails the read rather than finding no changes. */
  async #classLabels(session: Session): Promise<Map<string, TicketClass>> {
    const labels = await collectPages(async (after) => {
      const reply = await this.#post(session, CLASS_LABELS_QUERY, { names: TICKET_CLASSES, after });
      if (reply.errors.length > 0) throw new ReadFailure("source-error");
      return fields(reply.data).issueLabels;
    });
    const names: ReadonlySet<string> = new Set(TICKET_CLASSES);
    const classes = new Map(labels.flatMap((label) => names.has(text(label.name)) ? [[text(label.id), text(label.name) as TicketClass] as const] : []));
    if (this.#round !== null) this.#round.classes = classes;
    return classes;
  }

  /**
   * Who and why for each class change, read last and only for members with a change still awaiting its reason. A failed
   * or refused comment read leaves those changes not read without failing the membership read; an abort still fails it.
   */
  async #classReasons(session: Session, members: readonly Member[], earlier: ReadonlyMap<string, StoredMember>): Promise<Member[]> {
    const known = new Map<string, ClassChange[]>();
    for (const member of members) {
      if (member.presence !== "present" || member.classChanges === undefined) continue;
      const prior = new Map((earlier.get(member.issueRef.externalId)?.classChanges ?? []).map((change) => [change.historyId, change]));
      known.set(member.issueRef.externalId, member.classChanges.map((change) => {
        const kept = prior.get(change.historyId);
        return change.record !== "unreadable" && kept?.record !== "unreadable" && kept?.from === change.from && kept.to === change.to ? kept : change;
      }));
    }
    const due = [...known].filter(([, changes]) => changes.some(awaitingReason)).map(([id]) => id);
    const startedAt = this.#now().getTime();
    const reads = new Map<string, CommentRead>();
    for (let start = 0; start < due.length; start += COMMENT_BATCH_SHAPE.size) {
      const batch = due.slice(start, start + COMMENT_BATCH_SHAPE.size);
      try {
        for (const [id, reply] of await this.#batch(session, COMMENT_BATCH_SHAPE, batch, {})) reads.set(id, await this.#comments(session, id, reply));
      } catch (error) {
        if (session.signal.aborted || !(error instanceof ReadFailure)) throw error;
        for (const id of batch) if (!reads.has(id)) reads.set(id, { outcome: "not-read" });
      }
    }
    return members.map((member) => {
      if (member.presence !== "present") return member;
      const changes = known.get(member.issueRef.externalId);
      const read = reads.get(member.issueRef.externalId);
      // A member read again in detail starts without its count, so only a complete comment read replaces the stored one.
      const counted = earlier.get(member.issueRef.externalId)?.classCommentsUnreadable;
      const kept = counted === undefined ? member : { ...member, classCommentsUnreadable: counted };
      if (changes === undefined || read === undefined) return changes === undefined ? kept : { ...kept, classChanges: changes };
      if (read.outcome !== "read") {
        return { ...kept, classChanges: changes.map((change): ClassChange => change.record !== "unreadable" && awaitingReason(change) ? { ...swapOf(change), record: read.outcome } : change) };
      }
      const unreadable = read.comments.filter((comment) => readReclassifiedComment(text(comment.body)).kind === "unreadable").length;
      const swaps = changes.filter((change): change is Swap => change.record !== "unreadable");
      const matched = matchReasons(swaps, read.comments);
      const { classCommentsUnreadable, ...rest } = member;
      void classCommentsUnreadable;
      return {
        ...rest,
        classChanges: changes.map((change): ClassChange => change.record === "unreadable" ? change
          : matched.get(change.historyId) ?? { ...swapOf(change), record: "none", settled: startedAt >= Date.parse(change.changedAt) + DAY_MS }),
        ...unreadable > 0 ? { classCommentsUnreadable: unreadable } : {},
      };
    });
  }

  /** One member's comments from its batch reply and continuation pages; a failure on one member affects only that member. */
  async #comments(session: Session, issueId: string, reply: Fields | typeof MISSING | ReadFailure): Promise<CommentRead> {
    try {
      if (reply === MISSING || reply instanceof ReadFailure) return { outcome: "not-read" };
      return { outcome: "read", comments: await collectPages(async (after) => {
        const root = single(await this.#post(session, COMMENTS_QUERY, { id: issueId, after }), "issue", "Issue");
        return root === MISSING ? Promise.reject(new ReadFailure("source-changed")) : root.comments;
      }, reply.comments, COMMENT_PAGE_LIMIT) };
    } catch (error) {
      if (error instanceof TooManyPages) return { outcome: "truncated" };
      if (session.signal.aborted || !(error instanceof ReadFailure)) throw error;
      return { outcome: "not-read" };
    }
  }

  #readAt(): string {
    return this.#now().toISOString();
  }

  async #token(): Promise<string> {
    const reading = await this.#keySource();
    if (reading.kind === "failed") throw new ReadFailure(reading.reason);
    return reading.key;
  }

  /**
   * Every request in a read, including continuations, passes the read's request budget and then the shared quota first;
   * every reply's `x-complexity` cost counts toward the read's points budget and the quota's hour. A refusal sticks to
   * the session, so a caller that catches it and retries sends no further requests.
   */
  #post(session: Session, query: string, variables: Fields): Promise<GraphReply> {
    return LinearDriver.#request({ fetch: this.#fetch, quota: this.#quota }, session, query, variables);
  }

  /** One `viewer` request through the same send, budget and quota as a read; a quota refusal sends nothing. */
  static async checkKey(transport: Transport, key: string, signal: AbortSignal): Promise<LinearKeyCheck> {
    const session: Session = { token: key, signal, requests: 0, sent: 0, replied: 0, budget: 1, points: 0, uncounted: false, refusal: null, kind: "single" };
    try {
      const reply = await LinearDriver.#request(transport, session, VIEWER_QUERY, {});
      if (reply.errors.some(isAuthenticationError)) return { kind: "denied" };
      const organization = fields(fields(reply.data?.viewer).organization);
      return reply.errors.length > 0 ? { kind: "failed" } : { kind: "confirmed", organizationId: text(organization.id), urlKey: text(organization.urlKey) };
    } catch (error) {
      return { kind: error instanceof ReadFailure && error.denied ? "denied" : "failed" };
    }
  }

  /** One request for Settings with the key in hand, sent at most once and never from the share of the hour kept for the polls. */
  static async ask(transport: Transport, key: string, signal: AbortSignal, query: string, variables: Fields, root: Readonly<{ alias: string; entity: string }>): Promise<LinearAnswer> {
    const session: Session = { token: key, signal, requests: 0, sent: 0, replied: 0, budget: 1, points: 0, uncounted: false, refusal: null, kind: "single" };
    try {
      const reply = await LinearDriver.#request(transport, session, query, variables);
      if (reply.errors.some((error) => isAuthenticationError(error) || isForbidden(error))) return { kind: "refused" };
      const answer = single(reply, root.alias, root.entity);
      return answer === MISSING ? { kind: "missing" } : { kind: "answered", fields: answer };
    } catch (error) {
      if (error instanceof ReadFailure && (error.denied || error.reason === "http-403")) return { kind: "refused" };
      // A rate-limited request was turned away whole, so it counts as not sent.
      return { kind: session.sent === 0 || session.refusal === "rate-limited" ? "unsent" : "unanswered", reason: error instanceof ReadFailure ? error.reason : "aborted" };
    }
  }

  /** The one session-bound request for reads and Settings. */
  static async #request(transport: Transport, session: Session, query: string, variables: Fields): Promise<GraphReply> {
    session.signal.throwIfAborted();
    const spend = LinearDriver.#admit(transport.quota, session);
    session.sent += 1;
    const sent = await LinearDriver.#send(transport, session.token, session.signal, query, variables, spend);
    if (sent.kind === "no-reply") throw new ReadFailure("unreachable");
    session.replied += 1;
    if (sent.cost === null) session.uncounted = true;
    else session.points += sent.cost;
    if (sent.errors === null) return malformed();
    if (sent.limited) session.refusal ??= "rate-limited";
    if (session.points > POINTS_BUDGET) {
      session.refusal ??= `points-budget-${session.points}`;
      throw new ReadFailure(`points-budget-${session.points}`);
    }
    if (sent.limited) throw new ReadFailure("rate-limited");
    if (!sent.ok) throw new ReadFailure(`http-${sent.status}`, sent.status === 401 || sent.errors.some(isAuthenticationError));
    // A body cut off by the time limit is no answer; one that arrived and cannot be parsed is malformed.
    if (sent.body === undefined) return sent.bodyLate ? Promise.reject(new ReadFailure("unreachable")) : malformed();
    return { data: sent.body.data === null || sent.body.data === undefined ? null : fields(sent.body.data), errors: sent.errors };
  }

  /** One request on an admitted spend: settles its cost in the shared quota and cools the quota on a rate limit. */
  static async #send(transport: Transport, token: string, signal: AbortSignal, query: string, variables: Fields, spend: Spend): Promise<Sent> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      response = await transport.fetch(LINEAR_GRAPHQL_ENDPOINT, {
        method: "POST",
        headers: { authorization: token, "content-type": "application/json" },
        body: JSON.stringify({ query, variables }),
        redirect: "error",
        signal: AbortSignal.any([signal, timeout]),
      });
    } catch {
      return { kind: "no-reply", reason: signal.aborted ? "aborted" : timeout.aborted ? "timeout" : "unreachable" };
    }
    const header = response.headers.get("x-complexity");
    const cost = header !== null && /^\d{1,9}$/u.test(header) ? Number(header) : null;
    transport.quota.settle(spend, cost);
    const parsed: unknown = await response.json().catch(() => undefined);
    const body = parsed === undefined ? undefined : typeof parsed === "object" && parsed !== null ? parsed as Fields : {};
    const entries: unknown[] = Array.isArray(body?.errors) ? body.errors : [];
    const isRecord = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
    const errors = entries.every((entry) => isRecord(entry) && (entry.extensions == null || isRecord(entry.extensions))) ? entries as Fields[] : null;
    const limited = response.status === 429 || (errors !== null && errors.some((error) => (error.extensions as Fields | undefined)?.code === "RATELIMITED"));
    if (limited) {
      const seconds = Number(response.headers.get("retry-after") ?? Number.NaN);
      transport.quota.coolDown(Number.isFinite(seconds) ? seconds : null);
    } else if (errors !== null) {
      transport.quota.recovered();
    }
    const bodyLate = body === undefined && timeout.aborted;
    return { kind: "replied", status: response.status, ok: response.ok, cost, limited, bodyLate, body, errors };
  }

  async #mirrorSend(query: string, variables: Fields, signal: AbortSignal, kind: LinearQuotaKind, spend?: (cost: ReadCost) => void, detail?: LinearSingleKind): Promise<Exchange> {
    if (signal.aborted) return { kind: "unsent", reason: "aborted", deferred: true };
    let token: string;
    try {
      token = await this.#token();
    } catch (error) {
      // A vault that did not answer may next time, so it defers; a key that cannot be read stays failed.
      const unavailable = error instanceof ReadFailure && error.reason === "credential-store-unavailable";
      return { kind: "unsent", reason: unavailable ? "credential-store-unavailable" : "token-unreadable", deferred: unavailable };
    }
    const admission = this.#quota.admit(kind, detail);
    if ("refusal" in admission) return { kind: "unsent", reason: admission.refusal, deferred: true };
    const sent = await LinearDriver.#send({ fetch: this.#fetch, quota: this.#quota }, token, signal, query, variables, admission.spend);
    spend?.({ requests: 1, points: sent.kind === "replied" ? sent.cost : null });
    if (sent.kind === "no-reply") return sent;
    const data = sent.body?.data;
    return {
      kind: "replied",
      status: sent.status,
      malformed: sent.body === undefined || sent.errors === null || (data != null && (typeof data !== "object" || Array.isArray(data))),
      data: data != null && typeof data === "object" && !Array.isArray(data) ? data as Fields : null,
      errors: (sent.errors ?? []).map((error) => ({
        message: typeof error.message === "string" ? error.message : "",
        code: typeof (error.extensions as Fields | undefined)?.code === "string" ? (error.extensions as Fields).code as string : null,
        path: Array.isArray(error.path) ? error.path : [],
      })),
    };
  }

  /** The spend this send holds in the shared quota, or a thrown refusal that stays latched on the session. */
  static #admit(quota: LinearQuota, session: Session): Spend {
    if (session.refusal === null && ++session.requests > (session.uncounted ? Math.min(session.budget, UNCOUNTED_REQUEST_CEILING) : session.budget)) session.refusal = "request-budget";
    if (session.refusal !== null) throw new ReadFailure(session.refusal);
    const admission = quota.admit(session.kind, session.detail);
    if ("refusal" in admission) {
      session.refusal = admission.refusal;
      throw new ReadFailure(admission.refusal);
    }
    return admission.spend;
  }

  /**
   * Every state ID of the workspace, asked for only when an incremental read or a review check needs it.
   * tasks.md:15: every configured review state must be one of its team's states.
   */
  async #workspaceStates(session: Session, incremental: boolean): Promise<ReadonlySet<string>> {
    const review = Object.entries(this.#connection.reviewStates).filter(([, stateIds]) => stateIds.length > 0);
    if (!incremental && review.length === 0) return new Set();
    const strayed = (teamOf: ReadonlyMap<string, Readonly<{ team: string; name: string }>>) => review.some(([teamId, stateIds]) => stateIds.some((stateId) => teamOf.get(stateId)?.team !== teamId));
    const held = this.#round?.teamOfState;
    // A held list may predate a review state, so only a fresh one may refuse the read.
    const teamOf = held !== undefined && !strayed(held) ? held : await this.#readStates(session);
    if (strayed(teamOf)) throw new ReadFailure("review-state-not-in-team");
    return new Set(teamOf.keys());
  }

  async #readStates(session: Session): Promise<ReadonlyMap<string, Readonly<{ team: string; name: string }>>> {
    const states = await collectPages(async (after) => single(await this.#post(session, WORKSPACE_STATES_QUERY, { after }), "workflowStates", "WorkflowState"));
    const teamOf = new Map(states.map((state) => [text(state.id), { team: text(fields(state.team).id), name: text(state.name) }]));
    if (this.#round !== null) this.#round.teamOfState = teamOf;
    return teamOf;
  }

  /** Each ID read once through aliased batches; one ID's failure fails the whole read. */
  async #readAll(session: Session, shape: BatchShape, ids: readonly string[]): Promise<Map<string, Fields | typeof MISSING>> {
    const replies = new Map<string, Fields | typeof MISSING>();
    for (let start = 0; start < ids.length; start += shape.size) {
      for (const [id, reply] of await this.#batch(session, shape, ids.slice(start, start + shape.size), {})) {
        if (reply instanceof ReadFailure) throw reply;
        replies.set(id, reply);
      }
    }
    return replies;
  }

  /** A stored member missing from a complete list leaves only once Linear shows it gone, trashed or outside the project. */
  async #confirmRemovals(session: Session, projectUuid: string, ids: readonly string[]): Promise<void> {
    for (const reply of (await this.#readAll(session, PLACEMENT_BATCH_SHAPE, ids)).values()) {
      if (reply !== MISSING && reply.trashed !== true && reply.project != null && fields(reply.project).id === projectUuid) {
        throw new ReadFailure("membership-incomplete");
      }
    }
  }

  async #blockers(session: Session, ids: readonly string[]): Promise<Map<string, BlockerRead | typeof MISSING>> {
    const reads = new Map<string, BlockerRead | typeof MISSING>();
    for (const [id, reply] of await this.#readAll(session, BLOCKER_BATCH_SHAPE, ids)) {
      reads.set(id, reply === MISSING ? MISSING : {
        blockedBy: this.#blockedBy(await this.#morePages(session, id, RELATIONS_QUERY, "inverseRelations", reply.inverseRelations)),
        ...descriptionWaitFields(descriptionText(reply.description)),
      });
    }
    return reads;
  }

  /** One aliased request for a batch; a failure of the request itself fails the whole batch by throwing. `results` keeps the replies that came before a throw. */
  async #batch(session: Session, shape: BatchShape, batch: readonly string[], variables: Fields, results: BatchReplies = new Map(), askedAt?: Map<string, string>): Promise<BatchReplies> {
    const { entity = "Issue" } = shape;
    const root = entity.toLowerCase();
    const sentAt = this.#readAt();
    const reply = await this.#post(session, batchQuery(shape, batch.length), { ...Object.fromEntries(batch.map((id, index) => [`id${index}`, id])), ...variables });
    if (reply.errors.length === 0 || batch.length === 1) {
      batch.forEach((id, index) => {
        results.set(id, single(reply, `${root}${index}`, entity));
        askedAt?.set(id, sentAt);
      });
      return results;
    }
    // One alias error nulls the whole reply, so the tickets are asked again in smaller groups to tell a missing one from its siblings.
    const size = batch.length > SPLIT_BATCH ? SPLIT_BATCH : 1;
    for (let start = 0; start < batch.length; start += size) {
      const group = batch.slice(start, start + size);
      try {
        await this.#batch(session, shape, group, variables, results, askedAt);
      } catch (error) {
        if (!(error instanceof ReadFailure)) throw error;
        for (const id of group) if (!results.has(id)) results.set(id, error);
      }
    }
    return results;
  }

  /**
   * Reads each issue's PR links from every attachment page, generic attachments included. Linear keeps no change
   * time for an issue's attachment set (a removal leaves no row), so the source time is the store's null.
   */
  async readLinks(issueIds: readonly string[], signal: AbortSignal, keepReserve = false): Promise<LinkReads> {
    const results = new Map<string, RefreshResult<"links">>();
    const failed = (error: unknown): RefreshResult<"links"> => ({
      outcome: "failed",
      failure: signal.aborted ? "aborted" : error instanceof ReadFailure ? error.reason : "read-error",
      readAt: this.#readAt(),
    });
    let session: Session;
    try {
      session = { token: await this.#token(), signal, requests: 0, sent: 0, replied: 0, budget: this.#requestBudget, points: 0, uncounted: false, refusal: null, kind: linkQuotaKind(keepReserve) };
    } catch (error) {
      for (const id of issueIds) results.set(id, failed(error));
      return Object.assign(results, { cost: costOf(undefined) });
    }
    const variables = { first: this.#attachmentPageSize };
    for (let start = 0; start < issueIds.length; start += LINK_BATCH_SHAPE.size) {
      const batch = issueIds.slice(start, start + LINK_BATCH_SHAPE.size);
      let replies: Map<string, Fields | typeof MISSING | ReadFailure>;
      try {
        replies = await this.#batch(session, LINK_BATCH_SHAPE, batch, variables);
      } catch (error) {
        for (const id of batch) results.set(id, failed(error));
        continue;
      }
      for (const [id, reply] of replies) {
        try {
          if (reply instanceof ReadFailure) throw reply;
          results.set(id, reply === MISSING ? { outcome: "absent", readAt: this.#readAt(), sourceChangedAt: null } : {
            outcome: "read",
            snapshot: { links: await this.#links(session, id, reply.attachments) },
            readAt: this.#readAt(),
            sourceChangedAt: null,
          });
        } catch (error) {
          results.set(id, failed(error));
        }
      }
    }
    return Object.assign(results, { cost: costOf(session) });
  }

  async #links(session: Session, issueId: string, firstPage: unknown): Promise<{ prRef: { connectionId: string; externalId: string } }[]> {
    const attachments = await collectPages(async (after) => {
      const root = single(await this.#post(session, ATTACHMENTS_QUERY, { id: issueId, first: this.#attachmentPageSize, after }), "issue", "Issue");
      return root === MISSING ? Promise.reject(new ReadFailure("source-changed")) : root.attachments;
    }, firstPage);
    const externalIds = new Set(attachments.map((attachment) => pullRequestExternalId(text(attachment.url))).filter((id) => id !== null));
    return [...externalIds].sort(compareText)
      .map((externalId) => ({ prRef: { connectionId: this.#connection.pullRequestConnectionId, externalId } }));
  }

  /** The project's Keel link, reading further pages only while none was found and more remain; a failed page fails the read. */
  async #keelLink(session: Session, projectId: string, firstLinks: unknown): Promise<KeelLink> {
    return this.#keelLinkPages(session, projectId, keelPageOf(firstLinks));
  }

  /** The Keel link where a failed later page leaves it unread, so no plan is denied from a list that was not read in full. */
  async #keelLinkOrUnknown(session: Session, projectId: string, firstLinks: unknown): Promise<KeelLink> {
    const first = keelPageOf(firstLinks);
    try {
      return await this.#keelLinkPages(session, projectId, first);
    } catch (error) {
      if (session.signal.aborted || !(error instanceof ReadFailure)) throw error;
      return {};
    }
  }

  async #keelLinkPages(session: Session, projectId: string, first: KeelPage): Promise<KeelLink> {
    let page = first;
    const cursors = new Set<string>();
    while (!page.decided && page.more) {
      if (page.endCursor === null || cursors.has(page.endCursor)) throw new ReadFailure("cursor-stuck");
      cursors.add(page.endCursor);
      const root = single(await this.#post(session, PROJECT_LINK_PAGES_QUERY, { id: projectId, after: page.endCursor }), "project", "Project");
      if (root === MISSING) throw new ReadFailure("source-changed");
      page = keelPageOf(root.externalLinks);
    }
    return page.link;
  }

  async #morePages(session: Session, issueId: string, query: string, field: string, firstPage: unknown): Promise<Fields[]> {
    return collectPages(async (after) => {
      const root = single(await this.#post(session, query, { id: issueId, after }), "issue", "Issue");
      return root === MISSING ? Promise.reject(new ReadFailure("source-changed")) : root[field];
    }, firstPage);
  }

  async #member(session: Session, issue: Fields, detail: Fields | typeof MISSING | undefined, classes: ReadonlyMap<string, TicketClass>): Promise<Member> {
    const issueRef = { connectionId: this.#connectionId, externalId: text(issue.id) };
    if (detail === MISSING) return { issueRef, presence: "absent" };
    if (detail === undefined) return malformed();
    const state = fields(issue.state);
    const category = categoryOf(state.type);
    const history = await this.#morePages(session, issueRef.externalId, HISTORY_QUERY, "history", detail.history);
    const relations = await this.#morePages(session, issueRef.externalId, RELATIONS_QUERY, "inverseRelations", detail.inverseRelations);
    const classChanges = classChangesOf(history, classes);
    // A move whose target state no longer resolves has no category to classify, so it is left out.
    const transitions = history.filter((row) => row.toStateId != null && row.toState != null)
      .sort((left, right) => compareText(text(left.createdAt), text(right.createdAt)) || compareText(text(left.id), text(right.id)))
      .map((row) => ({
        fromStateId: nullableText(row.fromStateId),
        fromCategory: row.fromState == null ? null : categoryOf(fields(row.fromState).type),
        fromStateName: row.fromState == null ? null : nullableText(fields(row.fromState).name),
        toStateId: text(row.toStateId),
        toCategory: categoryOf(fields(row.toState).type),
        toStateName: nullableText(fields(row.toState).name),
        changedAt: text(row.createdAt),
      }));
    const completed = category === "completed" ? completion(transitions, nullableText(issue.completedAt)) : { completedAt: null, unresolved: false };
    if (completed.unresolved) throw new ReadFailure("completion-unresolved");
    return {
      issueRef,
      presence: "present",
      identifier: text(issue.identifier),
      ...earlierKeysOf(issue.previousIdentifiers),
      title: text(issue.title),
      url: text(issue.url),
      teamId: text(fields(issue.team).id),
      workflowStateId: text(state.id),
      workflowStateName: text(state.name),
      category,
      priorityRank: priorityRank(issue.priority),
      transitions,
      blockedBy: this.#blockedBy(relations),
      sourceChangedAt: text(issue.updatedAt),
      completedAt: completed.completedAt,
      classLabels: classesOf(issue.labelIds, classes),
      ...classChanges.length > 0 ? { classChanges } : {},
      ...descriptionWaitFields(descriptionText(detail.description)),
    };
  }

  #ticketStart(issue: Fields, ticket: Readonly<{ key: string; project: string | null; status: Readonly<{ category: WorkflowCategory }> }>): TicketStart {
    const descriptionWait = issue.description === undefined ? undefined : parseDescriptionWait(descriptionText(issue.description));
    const labelsRead = ticketLabelsOf(issue.labels);
    const relationsRead = this.#ticketRelationsOf(issue.inverseRelations);
    return {
      descriptionWait,
      blockers: relationsRead?.open,
      facts: {
        key: ticket.key,
        project: ticket.project,
        stateType: ticket.status.category,
        labels: labelsRead.labels,
        labelsIncomplete: labelsRead.incomplete,
        blockers: relationsRead?.blockers ?? [],
        blockersIncomplete: relationsRead?.incomplete ?? true,
      },
    };
  }

  #ticketRelationsOf(value: unknown) {
    if (value === undefined) return undefined;
    const { nodes, pageInfo } = fields(value);
    if (!Array.isArray(nodes)) return malformed();
    const blockedBy = this.#blockedBy(nodes.map(fields));
    const incomplete = fields(pageInfo).hasNextPage !== false;
    const open = blockedBy.filter(({ category }) => isOpen(category)).map(({ identifier }) => identifier);
    // One open blocker already holds the ticket; with none, a further page may still hold one.
    return {
      open: open.length === 0 && incomplete ? undefined : open,
      blockers: blockedBy.map(({ identifier, category }) => ({ key: identifier, stateType: category })),
      incomplete,
    };
  }

  #blockedBy(relations: readonly Fields[]): Blocker[] {
    return relations.filter((relation) => relation.type === "blocks").map((relation) => {
      const blocker = fields(relation.issue);
      return {
        issueRef: { connectionId: this.#connectionId, externalId: text(blocker.id) },
        identifier: text(blocker.identifier),
        category: categoryOf(fields(blocker.state).type),
        stateName: text(fields(blocker.state).name),
      };
    }).sort((left, right) => compareText(left.issueRef.externalId, right.issueRef.externalId));
  }
}
