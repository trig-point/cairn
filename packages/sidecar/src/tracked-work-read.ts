import type { GitHubMergeReader } from "./tracked-work-github.ts";
import type { ReadPullNow } from "./tracked-work-read-pull.ts";
import { githubPullRequestRequestSchema, pullRequestReasonText, type MergeCheckAnswer, type TrackedWorkPullRequestMergeCheckMessage, type OpenPullRequests } from "@cairn/contract";
import type { EarlierWork, ReadStartReasons } from "./tracked-work-judge-start.ts";
import { performance } from "node:perf_hooks";
import { normalizePullRequestAnswer, normalizeRepositoryKey, parseLinearTarget, projectRegistrationInput, PULL_REQUEST_REPOSITORY_NOT_CONNECTED, PULL_REQUEST_REVIEW_NO_TARGET_BRANCH, pullRequestNotRead, type ErrorMessage, type MayStartAnswer, type PullRequestReadAnswer, type TrackedWorkBoardSettingRequestMessage, type TrackedWorkWorkflowSettingRequestMessage, type TrackedWorkDirectorRequestMessage, type TrackedWorkDirectorResultMessage } from "@cairn/contract";
import { BOARD_SETTING_REFUSED, BUILD_TOKENS_SUBJECT, externalRefSchema, itemPatchSchema, keelSourceSchema, registrationSchema, REVIEWS_SUBJECT, REVIEW_TOKENS_SUBJECT, scopeKey, type ExternalRef, type TrackedActor, type TrackedItem } from "@cairn/contract/tracked-work";
import {
  GITHUB_NO_ACCESS, decodeTrackedWorkPageRequest, unfilteredDirectorRefusalSchema,
  decodeTrackedWorkSliceRequest,
  encodeBoardList,
  encodeReadinessStarts, encodeReviewTokensList,
  encodeTrackedWorkPage,
  encodeTrackedWorkSlice,
  encodeTrackedWorkSummary,
  TRACKED_WORK_SLICE_FRAME_MAX_BYTES,
  TRACKED_WORK_SLICE_MAX_BYTES,
  TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES,
  type FreeLanes,
  type PageCodecResult,
  type TrackedWorkPage,
  type TrackedWorkPageRequest,
  type TrackedWorkSummary, type DirectorWait,
  type SummaryDetail,
} from "@cairn/contract/tracked-work-page";
import { LINEAR_CONFIG_KEY } from "@cairn/contract/config-values";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { readRunningMove, UnreadableHostFile } from "@cairn/contract/host-record";
import { programRunProgress, readProgramRun, ROLE_MOVE_RUN } from "@cairn/contract/program-run";
import { roleMoveId } from "@cairn/host-service";
import { isLiveAutomation, isLiveOperator } from "./access/index.ts";
import type { BoardOrchestratorRoleOutcome } from "./director-role.ts";
import type { AttributedAgentStateMessage } from "./feed/types.ts";
import type { DirectorCheck, NamedDirector } from "./named-director.ts";
import type { RoleSetter } from "./sender-identity.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { isCurrentLane, type TicketAsk } from "./operator-asks.ts";
import type { MayStart, Meter } from "./tracked-work-may-start.ts";
import { confirmedMembers } from "./tracked-work-attention.ts";
import { readBoardAfter, type AfterSources } from "./tracked-work-board-after.ts";
import type { BoardListDraft } from "./tracked-work-board-record.ts";
import { buildTrackedWorkPage, buildTrackedWorkSlice, buildTrackedWorkSummary, mergedInWindow, neglectWindows, TRACKED_WORK_TIERS, type ConnectionPolicy, type PageAsk, type PageInput, readyOrderOf } from "./tracked-work-page.ts";
import { buildRowReader } from "./tracked-work-build-tokens.ts";
import { reviewTokensList } from "./tracked-work-review-tokens.ts";
import { loadStartedPrReads, ticketPrReads, workflowRepositories } from "./tracked-work-pr-status.ts";
import { lanesNeverSetUp, type ReadyWaitsAnswer } from "./tracked-work-ready-view.ts";
import { HOST_START_MS } from "./tracked-work-status.ts";
import { readOncePerConnection, type OutsideEntries } from "./tracked-work-outside-tickets.ts";
import { claimsFromRoster, findOrchestrator, ticketIndex, type FleetReading, type TicketIndex } from "./tracked-work-owners.ts";
import { storedRepositoryNames } from "./repository-names.ts";
import { releaseDeployActive } from "./tracked-work-releases.ts";
import { keelSourceOf, newestConfirmed, refKey, resolvePostMerge, type ItemEvidence } from "./tracked-work-state.ts";
import type { ReadDecisionStart } from "./design-decision-start.ts";
import type { ReadinessStartStore, StartFilter } from "./readiness-start-store.ts";
import type { RegisterResult, TrackedWorkStore } from "./tracked-work-store.ts";
import { sameLinearProject } from "./tracked-work-keys.ts";
import type { DirectorMachine } from "./director-machines.ts";

/** What the routes need from the running tracked-work reads. `store()` is undefined once shutdown begins. */
type PaidAgent = Readonly<{ machine: string; agent: string; paidKey?: string; paidRecord?: "unreadable" | "unmatched" }>;

export type TrackedWorkAccess = Readonly<{
  /** Reads the repository links again, after a rename was recorded or removed. */
  readRepositoryNames?: () => void;
  store: () => TrackedWorkStore | undefined;
  /** Each Linear connection, with the workspace from its linear.app URLs when it has one. */
  connections: readonly Readonly<{ connectionId: string; workspace?: string }>[];
  /** True while the Settings key store has not been read, so an empty `connections` does not mean there is no key. */
  connectionsUnread?: boolean;
  policyFor: (connectionId: string, itemId?: string) => ConnectionPolicy;
  refreshItem: (itemId: string) => void;
  /** Reads the initiative's project list and then each project it gained; its failures go to diagnostics. */
  refreshInitiative: (initiativeId: string) => void;
  /** Stops the item's read in flight, if any. */
  cancelItem: (itemId: string) => void;
  /** True when a GitHub merge reader runs. */
  mergeReader?: boolean;
  hasGitHubOwner?: () => Promise<boolean>;
  readPullNow?: ReadPullNow;
  /** The connections whose webhook Linear has turned off. */
  linearUpdatesPaused?: () => readonly string[];
  /** False when the connection is gone, or its team list is read and lacks this team key. */
  readsTeam?: (connectionId: string, teamKey: string) => boolean;
  boardTeamsRead?: (connectionId: string) => boolean;
  boardHasTeam?: (connectionId: string, teamKey: string) => boolean;
  /** The ready tickets whose pull requests are read. Absent where nothing refreshes. */
  readyTickets?: () => ReadonlySet<string>;
  /** Absent on a host that never watches lanes. */
  readyWaits?: Readonly<{ answer: (item: TrackedItem, staleAfterMs: number | null, loaded: (item: TrackedItem) => ItemEvidence,
    outside?: (connectionId: string) => OutsideEntries) => ReadyWaitsAnswer }> | undefined;
  mayStart?: MayStart;
  readDecisionStart?: ReadDecisionStart;
  /** For the judgment of recorded starts: every reason a ticket has now, and its pull requests opened before. */
  startReasons?: ReadStartReasons;
  startPulls?: EarlierWork["pulls"];
}>;

function releaseProblemFor(store: TrackedWorkStore, resolved: ReturnType<typeof resolvePostMerge>): Pick<ItemEvidence, "releaseProblem"> {
  if (!releaseDeployActive(resolved.postMerge) || !resolved.repository) return {};
  const problem = store.releaseRepository(storedRepositoryNames(store).first(resolved.repository).toLowerCase())?.problem ?? null;
  return problem === null ? {} : { releaseProblem: problem };
}

/**
 * The rows one item reads: its project and membership, the link rows at each completed member's current completion in
 * the newest confirmed membership, and the merge rows at the scope each of those links gives. A row stamped under an
 * earlier membership read is not this item's evidence.
 */
export function loadItemEvidence(store: TrackedWorkStore, item: TrackedItem): ItemEvidence {
  const membership = store.listObservations("membership", item.projectRef);
  const members = newestConfirmed(membership)?.snapshot?.members ?? [];
  const completed = members.flatMap((member) => (member.presence === "present" && member.completion !== null ? [{ subject: member.issueRef, completion: member.completion }] : []));
  const links = completed.map(({ subject, completion }) => {
    const wanted = scopeKey({ role: "links", completion });
    return { subject, completion, rows: store.listObservations("links", subject).filter((row) => scopeKey(row.scope) === wanted) };
  });
  const prScopes = new Map<string, { subject: ExternalRef; scopes: Set<string> }>();
  for (const { subject, completion, rows } of links) {
    for (const row of rows) {
      for (const { prRef, linkGeneration } of row.confirmed?.snapshot?.links ?? []) {
        const wanted = prScopes.get(refKey(prRef)) ?? { subject: prRef, scopes: new Set<string>() };
        wanted.scopes.add(scopeKey({ role: "merge", memberRef: subject, completion, linkGeneration }));
        prScopes.set(refKey(prRef), wanted);
      }
    }
  }
  const workflow = store.listObservations("workflow", item.projectRef);
  const evidence: ItemEvidence = {
    project: store.listObservations("project", item.projectRef),
    membership,
    links: links.map(({ subject, rows }) => ({ subject, rows })),
    merges: [...prScopes.values()].map(({ subject, scopes }) => ({ subject, rows: store.listObservations("merge", subject).filter((row) => scopes.has(scopeKey(row.scope))) })),
    keel: store.listObservations("keel", item.projectRef),
    workflow,
    ...(store.clearedWorkflowRepository(item) ? { clearedWorkflowRepository: true } : {}),
    ...(workflow.length > 0 ? { workflowRepositories: workflowRepositories(store, item.projectRef) } : {}),
    workflowTeams: store.listObservations("workflow-teams", item.projectRef),
  };
  const resolved = resolvePostMerge(item, evidence);
  const withReleases = { ...evidence, ...releaseProblemFor(store, resolved) };
  const target = resolved.postMerge?.onMerge;
  if (target === undefined || store.moveWorkflowSince(item.projectRef) === null) return withReleases;
  const completedOutsideTarget = new Set(members.flatMap((member) => member.presence === "present" && member.category === "completed"
    && member.workflowStateName !== target ? [refKey(member.issueRef)] : []));
  const failures = new Map<string, Set<string>>();
  for (const { issue, ticketKey, state } of store.projectTicketMoves(item.projectRef, "merge")) {
    const reason = state.kind !== "settled" ? state.failure
      : state.outcome === "cannot-tell" && completedOutsideTarget.has(refKey(issue)) ? "could not confirm GitHub set the status" : null;
    if (reason === null) continue;
    const tickets = failures.get(reason) ?? new Set<string>();
    tickets.add(ticketKey);
    failures.set(reason, tickets);
  }
  return { ...withReleases, ticketMoveProblems: [...failures].map(([failure, tickets]) => ({ read: "ticket-move", subject: null, tickets: [...tickets], failure })) };
}

const storedPrStatus = (store: TrackedWorkStore) => (prRef: ExternalRef) => store.readObservation(prRef, { role: "pr-status" });

/** How the page's numbers and the refresher look up an unfinished ticket's links and a pull request's status. */
export const storedPullReads = (store: TrackedWorkStore, ready: ReadonlySet<string>) => ({
  openTicketReads: (issueRef: ExternalRef) => ({ ready: ready.has(refKey(issueRef)), links: store.readObservation(issueRef, { role: "open-links" }) }),
  prStatusOf: storedPrStatus(store),
  reviews: store.readObservation(REVIEWS_SUBJECT, { role: "reviews" }),
});

export type RepositorySources = Readonly<{ fleet: () => FleetReading; tracked: () => TrackedWorkAccess | undefined }>;

/**
 * Whether a lookup may read this repository, given as a normalized key: a live agent was started in it, or a project
 * tracked on a connected workspace names it as its Keel source or in a completed ticket's current pull request link.
 */
export function allowsRepository(repository: string, sources: RepositorySources, currentOnly = false): boolean {
  const names = storedRepositoryNames(sources.tracked()?.store());
  const same = (other: string) => {
    const key = normalizeRepositoryKey(other);
    return key !== undefined && (currentOnly ? key === repository && names.present(key) === key : names.first(key) === names.first(repository));
  };
  if (sources.fleet().roster.some(({ message }) => message.githubRepo !== undefined && same(message.githubRepo))) return true;
  const access = sources.tracked();
  const store = access?.store();
  if (access === undefined || store === undefined) return false;
  const connected = new Set(access.connections.map(({ connectionId }) => connectionId));
  return store.listItems().some((item) => {
    if (!connected.has(item.projectRef.connectionId)) return false;
    const evidence = loadItemEvidence(store, item);
    const project = newestConfirmed(evidence.project);
    if (project?.outcome === "absent") return false;
    const keel = keelSourceOf(item, project);
    if (keel !== null && same(keel.repository)) return true;
    if (confirmedMembers(evidence) === null) return false;
    return evidence.links.some(({ rows }) => {
      const links = newestConfirmed(rows);
      return links?.outcome === "read" && links.snapshot.links.some(({ prRef }) => same(prRef.externalId.split("#")[0]!));
    });
  });
}

type Reply = Parameters<RouterHandlerContext["send"]>[0];

function fitSummaryPrRows(page: TrackedWorkPage | TrackedWorkSummary, encode: (value: unknown) => PageCodecResult<Reply>): PageCodecResult<Reply> | undefined {
  if (page.selection.kind !== "project") return undefined;
  const { detail } = page.selection;
  const members = detail.members;
  if (members === null) return undefined;
  const candidates = members.flatMap(({ pullRequests }, index) => (pullRequests ?? []).map((_row, rank) => ({ index, rank })));
  if (candidates.length === 0) return undefined;
  candidates.sort((left, right) => left.rank - right.rank || left.index - right.index);
  const trim = (count: number) => {
    const byMember = new Map<number, number>();
    for (const { index } of candidates.slice(0, count)) byMember.set(index, (byMember.get(index) ?? 0) + 1);
    const trimmed = members.map(({ pullRequests, ...member }, index) => {
      const keep = byMember.get(index);
      return keep === undefined ? member : { ...member, pullRequests: pullRequests!.slice(0, keep) };
    });
    return encode({ ...page, selection: { kind: "project", detail: { ...detail, members: trimmed } } });
  };
  let encoded = trim(0);
  if (!encoded.ok) return encoded;
  let low = 0;
  let high = candidates.length;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    const attempt = trim(middle);
    if (attempt.ok) {
      low = middle;
      encoded = attempt;
    } else high = middle;
  }
  return encoded;
}

const refuse = (requestId: string, code: ErrorMessage["code"], message: string, fieldPath?: string): Reply =>
  ({ type: "error", requestId, code, message, ...(fieldPath === undefined ? {} : { fieldPath }) });

const tooSoon = (requestId: string): Reply => refuse(requestId, "too-soon", "Too many tracked work reads. Try again shortly.");
const denied = (requestId: string): Reply => refuse(requestId, "unauthorized", "Tracked work access denied");

const idle = (access: TrackedWorkAccess, store: TrackedWorkStore) => access.connections.length === 0 && store.listItems().length === 0;

/**
 * Not configured while no Linear connection exists, from config or Settings, and no item is stored. Otherwise the saved
 * keys are not read yet, or a store could not open or has closed.
 */
const unavailable = (requestId: string, access: TrackedWorkAccess | undefined): Reply => access === undefined || (access.connections.length === 0 && access.connectionsUnread !== true)
  ? { type: "error", requestId, code: "not-configured", message: "Linear is not connected", configKey: LINEAR_CONFIG_KEY }
  : refuse(requestId, "internal", access.connectionsUnread === true && access.store() !== undefined ? "Linear connections are not read" : "Tracked work store is unavailable");

type Refusal = Readonly<{ refused: string; message: string }>;
const noConnection: Refusal = { refused: "registration.projectRef.connectionId", message: "projectRef.connectionId: no Linear connection has this name" };
const listed = (names: readonly string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`);

/**
 * The named connection if it exists. When none is named, the only connection if it has no workspace, or else the one
 * matching the pasted URL's workspace. The browser never sees connection names, so the form sends none.
 */
function chooseConnection(connections: TrackedWorkAccess["connections"], projectRef: Record<string, unknown>, workspace: unknown): Readonly<{ connectionId: string }> | Refusal {
  const chosen = "connectionId" in projectRef
    ? connections.find(({ connectionId }) => connectionId === projectRef.connectionId)
    : connections.length === 1 && connections[0]?.workspace === undefined ? connections[0] : connections.find((connection) => connection.workspace !== undefined && connection.workspace === workspace);
  if (chosen !== undefined) return { connectionId: chosen.connectionId };
  if ("connectionId" in projectRef || connections.length === 0) return noConnection;
  const workspaces = connections.flatMap((connection) => (connection.workspace === undefined ? [] : [connection.workspace]));
  return { refused: "registration.workspace", message: `Paste the project URL from ${listed(workspaces.sort())}` };
}

/** The registration with a configured connection on its project ref, or the field to refuse. */
function withConnection(fields: Record<string, unknown>, workspace: unknown, access: TrackedWorkAccess): Readonly<{ registration: object }> | Refusal {
  if (typeof fields.projectRef !== "object" || fields.projectRef === null) return noConnection;
  const projectRef = fields.projectRef as Record<string, unknown>;
  if (!("connectionId" in projectRef) && !externalRefSchema.shape.externalId.safeParse(projectRef.externalId).success) {
    return { refused: "registration.projectRef.externalId", message: "projectRef.externalId: not a project ID" };
  }
  const chosen = chooseConnection(access.connections, projectRef, workspace);
  return "refused" in chosen ? chosen : { registration: { ...fields, projectRef: { ...projectRef, connectionId: chosen.connectionId } } };
}

/**
 * The stored item a registration repeats, a refusal, or the registration to store. A URL on an install with workspace
 * labels goes to that workspace's connection, where the store key decides a repeat. Otherwise a name must match exactly,
 * and an unnamed registration repeats on project ID alone (survives a rename, cannot check the workspace).
 */
function resolveRegistration(items: readonly TrackedItem[], fields: Record<string, unknown>, workspace: unknown, access: TrackedWorkAccess):
  Readonly<{ repeat: string } | { registration: unknown }> | Refusal {
  const projectRef = typeof fields.projectRef === "object" && fields.projectRef !== null ? fields.projectRef as Record<string, unknown> : {};
  const named = "connectionId" in projectRef;
  if (!named && typeof workspace === "string" && access.connections.some((connection) => connection.workspace !== undefined)) {
    return withConnection(fields, workspace, access);
  }
  const asked = typeof projectRef.externalId === "string" ? [projectRef.externalId] : [];
  const stored = items.filter((item) => sameLinearProject([item.projectRef.externalId, item.canonicalProjectId], asked) && (!named || item.projectRef.connectionId === projectRef.connectionId));
  // Two rows of one connection can be one project: stored once by slug ID and once by UUID.
  if (new Set(stored.map((item) => item.projectRef.connectionId)).size > 1) return { refused: "registration.projectRef.connectionId", message: "projectRef.connectionId: tracked on more than one connection" };
  if (stored[0] === undefined) return withConnection(fields, workspace, access);
  return named ? { registration: fields } : { repeat: stored[0].itemId };
}

const recordOf = (value: unknown): Record<string, unknown> | undefined => (typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined);
const namesInitiative = (fields: Record<string, unknown>) => recordOf(fields.initiativeRef) !== undefined;

/** A store message reads `path: reason`; the refusal names the registration field the path points at. */
function refuseInvalid(requestId: string, storeMessage: string): Reply {
  const path = storeMessage.includes(": ") ? storeMessage.slice(0, storeMessage.indexOf(": ")) : "";
  const message = storeMessage.startsWith(": ") ? storeMessage.slice(2) : storeMessage;
  return refuse(requestId, "validation-failed", message, path === "" ? "registration" : `registration.${path}`);
}

const BUSY_REGISTER = { kind: "busy" } as const;
const NO_FLEET: FleetReading = { roster: [], stamping: new Set(), notReporting: new Map() };
const UNKNOWN_LANES: FreeLanes = { kind: "unknown" };

/** One retry on a version conflict: the source is set outright, so the latest write wins. */
function setKeelSource(store: TrackedWorkStore, itemId: string, keelSource: unknown): ReturnType<TrackedWorkStore["updateInputs"]> {
  const first = store.updateInputs(itemId, store.item(itemId)?.version ?? 0, { keelSource });
  return first.kind === "conflict" ? store.updateInputs(itemId, first.item.version, { keelSource }) : first;
}

/**
 * Operators and signed-in automation may read, and a lane through isLiveAutomation's lane branch. No recheck at send is
 * needed only because check to send is one synchronous pass; an await between them must add fleet.health.get's recheck.
 */
const mayRead = (context: RouterHandlerContext) => isLiveOperator(context) || isLiveAutomation(context);
const NUMBERED_READ_OPEN_PULLS_MAX_BYTES = 128 * 1024;

/** All lane sockets together may spend this much host time on tracked-work reads in any window; operators are not charged. */
export const LANE_READ_BUDGET_MS = 2_500;
export const LANE_READ_WINDOW_MS = 10_000;

/** Refused director requests logged in any window; one more line says that the rest are left out. */
export const REFUSAL_LOG_LIMIT = 20;
export const REFUSAL_LOG_WINDOW_MS = 60_000;

const OPERATOR: TrackedActor = { kind: "operator" };
type DirectorOperation = TrackedWorkDirectorRequestMessage["operation"];
type DirectorResult = TrackedWorkDirectorResultMessage["result"];
type MoveReading = Extract<DirectorResult, { kind: "move-status" }>["reading"];

async function readMoveStatus(environment: ConfigEnvironment): Promise<MoveReading> {
  const journal = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (journal.kind === "unreadable") return { kind: "damaged", path: journal.path, reason: journal.cause };
  const progress = journal.kind === "run" ? { kind: "journal" as const, id: journal.run.id, direction: journal.run.direction,
    end: journal.run.end, ...programRunProgress(journal.run) } : undefined;
  let recorded;
  try { recorded = await readRunningMove(environment); } catch (error) {
    if (error instanceof UnreadableHostFile) return progress === undefined
      ? { kind: "damaged", path: error.path, reason: error.reason }
      : { ...progress, recordProblem: { path: error.path, reason: error.reason } };
    throw error;
  }
  if (recorded !== undefined && (journal.kind !== "run" || journal.run.id !== roleMoveId(recorded) || journal.run.end !== null)) {
    return { kind: "record", role: recorded.role, number: recorded.number, machine: recorded.machine,
      previousMachine: recorded.previousMachine, outcome: recorded.outcome === "started" ? "started" : "open", since: recorded.at,
      detail: "The detailed step journal is on the machine running the move." };
  }
  if (progress !== undefined) return progress;
  return { kind: "none", detail: "No move journal or active move is recorded on the host." };
}
type ReadyAnswer = Extract<MayStartAnswer, { kind: "ready" }>;
const EVERY_PROJECT: TrackedWorkPageRequest = { directors: { scope: "all" }, project: null };

/**
 * The next step of the first project whose waiting tickets hold `key`, when it is another ticket. Undefined also when
 * the page's sources cannot tell.
 */
function firstBefore(key: string, input: PageInput): ReadyAnswer["first"] {
  const asked = ticketIndex(input.items)(key);
  // An earlier key is no member's identifier now, but the plan can still name the waiting ticket by it.
  const isAsked = ({ issueRef, planKey }: ReadyWaitsAnswer["waits"][number]) => (asked === undefined ? planKey.toUpperCase() === key.toUpperCase() : refKey(issueRef) === refKey(asked));
  for (const { item } of input.items) {
    const wait = input.readyWaits?.get(item.itemId)?.waits.find(isAsked);
    if (wait === undefined) continue;
    const { selection } = buildTrackedWorkSummary({ ...input, request: { ...EVERY_PROJECT, project: item.itemId } });
    const next = selection.kind === "project" ? selection.detail.nextStep : null;
    if (next === null || next === undefined || refKey(next.issueRef) === refKey(wait.issueRef)) return undefined;
    // The page's next step passes over a ticket that could not be judged; "comes first" may not.
    const { evidence } = input.items.find((entry) => entry.item.itemId === item.itemId)!;
    const order = readyOrderOf(item, evidence, input, input.readyWaits!.get(item.itemId)!);
    if (typeof order === "string" || order[0]?.issue === null) return undefined;
    const title = input.items.flatMap(({ evidence }) => confirmedMembers(evidence) ?? []).find(({ issueRef }) => refKey(issueRef) === refKey(next.issueRef))?.title;
    return title ? { ticket: next.identifier, title } : undefined;
  }
  return undefined;
}

type DirectorErrorCode = Extract<DirectorResult, { kind: "error" }>["code"];
const refuseDirector = (code: DirectorErrorCode): Extract<DirectorResult, { kind: "error" }> => ({ kind: "error", code });

/** The add both callers share, after each caller's own check. A project stored now is read from Linear at once. */
function storeProject(store: TrackedWorkStore, access: TrackedWorkAccess, registration: unknown, addedBy: TrackedActor): RegisterResult {
  const result = store.register(registration, addedBy);
  if (result.kind === "registered" && result.created) access.refreshItem(result.itemId);
  return result;
}

type FreshPullReading = Awaited<ReturnType<ReadPullNow>>;
type WireReading = Extract<PullRequestReadAnswer, { kind: "reading" }>;

function wirePullChecks(checks: Extract<FreshPullReading, { kind: "reading" }>["checks"]): WireReading["checks"] {
  if (checks.kind === "not-read") return checks;
  const { value } = checks;
  if (value.answer === "list-not-read") return { kind: "not-read", reason: value.reason };
  if (value.answer === "conflict") return { kind: "read", readAt: checks.readAt, value: { answer: "conflict" } };
  if (value.answer === "nothing-required") return { kind: "read", readAt: checks.readAt, value };
  const inQueue = value.inQueue === true ? { inQueue: true as const } : {};
  const conflictUnknown = value.conflictUnknown === true ? { conflictUnknown: true as const } : {};
  const mergeCommitIncomplete = value.mergeCommitIncomplete === true ? { mergeCommitIncomplete: true as const } : {};
  return {
    kind: "read",
    readAt: checks.readAt,
    value: {
      answer: value.answer,
      ...inQueue,
      ...conflictUnknown,
      ...mergeCommitIncomplete,
      checks: value.checks.map(({ name, app, answer, reason, checkRun, workflowRun }) => ({
        name,
        app,
        answer,
        ...(reason === undefined ? {} : { reason }),
        ...(checkRun === undefined ? {} : { checkRun }),
        ...(workflowRun === undefined ? {} : { workflowRun }),
      })),
    },
  };
}

function wirePullReview(review: Extract<FreshPullReading, { kind: "reading" }>["review"]): WireReading["review"] {
  if (review.kind === "not-read") return review;
  const { value } = review;
  if (value.kind === "none-for-this-commit") return { kind: "read", readAt: review.readAt, value };
  const { targetBranch, missing, touches, ...round } = value.round;
  return {
    kind: "read",
    readAt: review.readAt,
    value: {
      kind: "round",
      round: {
        ...round,
        touches: [...touches],
        ...(missing === undefined ? {} : { missing: [...missing] }),
        targetBranch: targetBranch ?? null,
        // Without a stored review run, no target branch was verified.
        ...(targetBranch === undefined ? { note: PULL_REQUEST_REVIEW_NO_TARGET_BRANCH } : {}),
      },
    },
  };
}

function wirePullTicket(ticket: Extract<FreshPullReading, { kind: "reading" }>["ticket"]): WireReading["ticket"] {
  if (ticket.kind === "not-read") return ticket;
  const { value } = ticket;
  if (value.kind === "no-stored-link") return { kind: "read", readAt: ticket.readAt, value };
  const { link, state, otherLinksNotRead } = value;
  const wireState: Extract<Extract<WireReading["ticket"], { kind: "read" }>["value"], { kind: "linked" }>["state"] =
    state.kind === "not-read" ? state : {
      kind: "read",
      readAt: state.readAt,
      value: {
        key: state.value.key,
        title: state.value.title,
        status: { name: state.value.status.name, category: state.value.status.category },
        project: state.value.project,
        updatedAt: state.value.updatedAt,
      },
    };
  return {
    kind: "read",
    readAt: ticket.readAt,
    value: {
      kind: "linked",
      link: { key: link.key, readAt: link.readAt },
      state: wireState,
      ...(otherLinksNotRead === undefined ? {} : { otherLinksNotRead }),
    },
  };
}

function wirePullReading(reading: FreshPullReading): PullRequestReadAnswer {
  if (reading.kind !== "reading") return normalizePullRequestAnswer(reading);
  return normalizePullRequestAnswer({
    kind: "reading",
    commit: reading.commit,
    branch: reading.branch,
    headReadAt: reading.headReadAt,
    verifiedAt: reading.verifiedAt,
    required: reading.required.kind === "not-read" ? reading.required : {
      kind: "read",
      readAt: reading.required.readAt,
      value: reading.required.value.map(({ name, app, sources }) => ({ name, app, sources: [...sources] })),
    },
    checks: wirePullChecks(reading.checks),
    review: wirePullReview(reading.review),
    ticket: wirePullTicket(reading.ticket),
    mayMerge: reading.mayMerge,
    ...(reading.verification === undefined ? {} : { verification: reading.verification }),
  });
}

export function createTrackedWorkDispositions(
  access: TrackedWorkAccess | undefined,
  options: Readonly<{ now?: () => number; monotonicNow?: () => number; diagnostics?: (message: unknown) => void; fleet?: () => FleetReading; asks?: () => readonly TicketAsk[] | undefined; freeLanes?: () => FreeLanes; onKeelSource?: (repository: string) => void; onOrchestratorNamed?: ((agent: AttributedAgentStateMessage, changed: boolean, director?: RoleSetter) => BoardOrchestratorRoleOutcome) | undefined; checkDirector?: (context: RouterHandlerContext, paneId: string) => DirectorCheck; directedCrews?: () => string[]; paidAgents?: () => PaidAgent[]; starts?: Pick<ReadinessStartStore, "read">; machines?: () => DirectorMachine[] | undefined; directorWait?: (() => DirectorWait) | undefined; board?: AfterSources; stalled?: ((store: TrackedWorkStore, input: PageInput, detail: SummaryDetail) => Exclude<SummaryDetail["stalled"], undefined>) | undefined; stateEnvironment?: ConfigEnvironment; openPullRequests?: (repository: string) => OpenPullRequests | undefined;
    knownRepository?: (repository: string, repositoryId?: number | null) => Promise<boolean>; mergeCheck?: Readonly<{ read: ReadPullNow; github: Pick<GitHubMergeReader, "keyFor"> }> | undefined }> = {},
): Pick<RouterDispositionTable, "tracked-work.page.get" | "tracked-work.summary.get" | "tracked-work.slice.get" | "tracked-work.may-start.get" | "tracked-work.pull-request.get" | "tracked-work.pull-request.merge-check" | "tracked-work.register" | "tracked-work.remove" | "tracked-work.orchestrator.set" | "tracked-work.workflow.set" | "tracked-work.director.request" | "tracked-work.board-setting.request" | "tracked-work.workflow-setting.request"> {
  const now = options.now ?? Date.now;
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  const hostStartedAt = monotonicNow();
  const laneSpends: { finishedAt: number; cost: number }[] = [];
  const diagnostics = options.diagnostics ?? (() => {});
  let refusalLog = { startedAt: Number.NEGATIVE_INFINITY, lines: 0 };
  const neglectWindowMs = neglectWindows();
  return {
    "tracked-work.page.get": { kind: "handler", async handle({ requestId, request }, context) {
      const reply = readPage(requestId, request, context, false);
      context.send(reply instanceof Promise ? await reply : reply);
    } },
    "tracked-work.summary.get": { kind: "handler", async handle({ requestId, request }, context) {
      const reply = readPage(requestId, request, context, true);
      context.send(reply instanceof Promise ? await reply : reply);
    } },
    "tracked-work.slice.get": { kind: "handler", handle({ requestId, request }, context) {
      context.send(readSlice(requestId, request, context));
    } },
    "tracked-work.may-start.get": { kind: "handler", async handle({ requestId, key }, context) {
      context.send(await readMayStart(requestId, key, context));
    } },
    "tracked-work.pull-request.get": { kind: "handler", async handle({ requestId, repository, number, includeOpenPullRequests }, context) {
      context.send(await readPullRequest(requestId, repository, number, includeOpenPullRequests === true, context));
    } },
    "tracked-work.pull-request.merge-check": { kind: "handler", handle: readMergeCheck },
    "tracked-work.register": { kind: "handler", handle({ requestId, registration }, context) {
      context.send(register(requestId, registration, context));
    } },
    "tracked-work.remove": { kind: "handler", handle({ requestId, itemId }, context) {
      context.send(remove(requestId, itemId, context));
    } },
    "tracked-work.orchestrator.set": { kind: "handler", handle({ requestId, itemId, name }, context) {
      context.send(setOrchestrator(requestId, itemId, name, context));
    } },
    "tracked-work.workflow.set": { kind: "handler", handle({ requestId, itemId, value }, context) {
      context.send(setWorkflow(requestId, itemId, value, context));
    } },
    "tracked-work.director.request": { kind: "handler", async handle({ requestId, operation, paneId }, context) {
      const result = operation.action === "move-status"
        ? await directorMoveStatus(paneId, context)
        : directorWrite(operation, paneId, context);
      if (result.kind === "error" && !(operation.action === "directed-crews" && unfilteredDirectorRefusalSchema.safeParse(result.code).success)) {
        logRefusal(`Tracked work director ${operation.action} refused: ${result.code}, machine ${context.laneNodeId ?? "none"}`);
      }
      context.send({ type: "tracked-work.director.result", requestId, result });
    } },
    "tracked-work.board-setting.request": { kind: "handler", handle({ requestId, change }, context) {
      context.send(boardSetting(requestId, change, context));
    } },
    "tracked-work.workflow-setting.request": { kind: "handler", handle({ requestId, itemId, value }, context) {
      context.send(hostWorkflowSetting(requestId, itemId, value, context));
    } },
  };

  /** The checks every read shares, then one synchronous pass over the store: no refresh can commit between two reads. */
  function read<Request>(requestId: string, decoded: PageCodecResult<Request>, context: RouterHandlerContext, answer: (store: TrackedWorkStore, request: Request) => Reply,
    /** An answer of the host's own, which needs no Linear. */
    own?: (request: Request) => Reply | undefined): Reply {
    if (!mayRead(context)) return denied(requestId);
    if (overLaneBudget(context)) return tooSoon(requestId);
    if (!decoded.ok) return refuse(requestId, "validation-failed", "Invalid tracked work request", "request");
    const store = access?.store();
    try {
      const ownReply = meterFor(context)(() => own?.(decoded.value));
      if (ownReply !== undefined) return ownReply;
      if (access === undefined || store === undefined || idle(access, store)) return unavailable(requestId, access);
      return meterFor(context)(() => answer(store, decoded.value));
    } catch (error) {
      diagnostics(`Tracked work read failed: ${error instanceof Error ? error.message : String(error)}`);
      return refuse(requestId, "internal", "Tracked work read failed");
    }
  }

  /** The caller is checked again at the end, because its credential can end while the reads run. */
  async function readMayStart(requestId: string, key: string, context: RouterHandlerContext): Promise<Reply> {
    if (!mayRead(context)) return denied(requestId);
    if (overLaneBudget(context)) return tooSoon(requestId);
    if (access?.mayStart === undefined) return unavailable(requestId, access);
    const meter = meterFor(context);
    const answer = await access.mayStart(key, meter);
    if (!mayRead(context)) return denied(requestId);
    if (answer === "busy") return tooSoon(requestId);
    return { type: "tracked-work.may-start.result", requestId, answer: answer.kind === "ready" ? withFirst(key, answer, meter, context) : answer };
  }

  async function readMergeCheck({ requestId, repository, number, headSha }: TrackedWorkPullRequestMergeCheckMessage, context: RouterHandlerContext) {
    const allowed = () => mayRead(context) && (context.laneNodeId === undefined ? isLiveOperator(context) : isCurrentLane(context));
    if (!allowed()) return context.send(denied(requestId));
    if (overLaneBudget(context)) return context.send(tooSoon(requestId));
    const unavailable = (reason: string): MergeCheckAnswer => ({ kind: "not-read", reason: pullRequestReasonText(reason) });
    const ports = options.mergeCheck, meter = meterFor(context), keyName = repository.toLowerCase(), owner = keyName.split("/")[0]!;
    const connected = async (id?: number | null) => meter(() => repositoryAllowed(keyName, true)) || await options.knownRepository?.(keyName, id) === true;
    const disconnected = { kind: "repository-not-connected" } as const;
    const reply = (answer: MergeCheckAnswer) => context.send(allowed() ? { type: "tracked-work.pull-request.merge-check.result", requestId, answer } : denied(requestId));
    if (!githubPullRequestRequestSchema.safeParse({ repository, number }).success) return reply(unavailable("Invalid pull request"));
    if (ports === undefined) return reply(unavailable("GitHub reader is not configured"));
    try {
      if (!await connected() || !allowed()) return reply(disconnected);
      const key = await ports.github.keyFor(owner);
      if (!allowed()) return context.send(denied(requestId));
      if (key.kind !== "ready") return reply(key.kind === "refused" ? disconnected : unavailable(key.reason));
      const result = await ports.read(repository, number, meter, undefined, headSha);
      const pending = result.kind === "reading" ? result.mergeCheck : undefined;
      if (!await connected(pending?.repositoryId ?? null)) return reply(disconnected);
      const latest = await ports.github.keyFor(owner);
      if (latest.kind !== "ready" || latest.generation !== key.generation) return reply(unavailable("GitHub access changed"));
      if (pending) return reply(allowed() ? pending.read() : disconnected);
      return reply(result.kind === "not-read" && result.reason === GITHUB_NO_ACCESS ? disconnected :
        unavailable(result.kind === "not-read" ? result.reason : "Pull request changed or could not be verified"));
    } catch (error) {
      diagnostics(error);
      return reply(unavailable("Merge readiness could not be read"));
    }
  }

  /** Checks repository access before any source read and again before replying, alongside credential checks. */
  async function readPullRequest(requestId: string, repository: string, number: number | undefined, includeOpen: boolean, context: RouterHandlerContext): Promise<Reply> {
    if (!mayRead(context)) return denied(requestId);
    if (overLaneBudget(context)) return tooSoon(requestId);
    if (number !== undefined && access?.readPullNow === undefined) return unavailable(requestId, access);
    const meter = meterFor(context);
    if ((number !== undefined || !isLiveOperator(context)) && !meter(() => repositoryAllowed(repository))) {
      return { type: "tracked-work.pull-request.result", requestId, answer: pullRequestNotRead(PULL_REQUEST_REPOSITORY_NOT_CONNECTED) };
    }
    const kept = () => meter(() => options.openPullRequests?.(repository.toLowerCase()));
    if (number === undefined) {
      const openPullRequests = kept();
      return openPullRequests === undefined
        ? { type: "tracked-work.pull-request.result", requestId, answer: pullRequestNotRead("Open pull requests are unavailable") }
        : { type: "tracked-work.pull-request.result", requestId, answer: { kind: "open-pull-requests" }, openPullRequests };
    }
    if (access?.readPullNow === undefined) return unavailable(requestId, access);
    const reading = await access.readPullNow(repository, number, meter);
    if (!mayRead(context)) return denied(requestId);
    if (!meter(() => repositoryAllowed(repository))) {
      return { type: "tracked-work.pull-request.result", requestId, answer: pullRequestNotRead(PULL_REQUEST_REPOSITORY_NOT_CONNECTED) };
    }
    if (reading.kind === "not-read" && reading.reason === "busy") return tooSoon(requestId);
    const reply = { type: "tracked-work.pull-request.result", requestId, answer: wirePullReading(reading) } as const;
    return includeOpen ? meter(() => {
      const openPullRequests = options.openPullRequests?.(repository.toLowerCase());
      const full = { ...reply, openPullRequests };
      return openPullRequests !== undefined && Buffer.byteLength(JSON.stringify(full)) <= NUMBERED_READ_OPEN_PULLS_MAX_BYTES ? full : reply;
    }) : reply;
  }

  /** Uses the same repository gate as the other host lookups; an unreadable store denies rather than leaking. */
  function repositoryAllowed(repository: string, currentOnly = false): boolean {
    const key = normalizeRepositoryKey(repository);
    if (key === undefined) return false;
    try {
      const fleetReading = readFleet();
      return allowsRepository(key, { fleet: () => fleetReading ?? NO_FLEET, tracked: () => access }, currentOnly);
    } catch (error) {
      diagnostics(`Tracked work repository check failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /** A `ready` answer, with the ticket the page's next step names when that is not the asked one. */
  function withFirst(key: string, ready: ReadyAnswer, meter: Meter, context: RouterHandlerContext): ReadyAnswer {
    try {
      const store = access?.store();
      const first = store === undefined ? undefined : meter(() => store.withObservationRows(() => firstBefore(key, pageInput(store, EVERY_PROJECT, context))));
      return first === undefined ? ready : { ...ready, first };
    } catch (error) {
      diagnostics(`Tracked work next step before ${key} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return ready;
    }
  }

  /** Charges a lane for the time `work` holds the host; an operator is not charged. */
  function meterFor(context: RouterHandlerContext): Meter {
    if (context.laneNodeId === undefined) return (work) => work();
    return (work) => {
      const started = monotonicNow();
      try {
        return work();
      } finally {
        const finishedAt = monotonicNow();
        laneSpends.push({ finishedAt, cost: finishedAt - started });
      }
    };
  }

  function overLaneBudget(context: RouterHandlerContext): boolean {
    return context.laneNodeId !== undefined && laneTimeSpent() >= LANE_READ_BUDGET_MS;
  }

  /** Lane read time that finished inside the window ending now; older spends are dropped. */
  function laneTimeSpent(): number {
    const windowStart = monotonicNow() - LANE_READ_WINDOW_MS;
    while (laneSpends[0] !== undefined && laneSpends[0].finishedAt <= windowStart) laneSpends.shift();
    return laneSpends.reduce((spent, { cost }) => spent + cost, 0);
  }

  /** The roster as of this read, or undefined when there is none or the read throws, so nothing takes it for an empty fleet. */
  function readFleet(): FleetReading | undefined {
    try {
      return options.fleet?.();
    } catch (error) {
      diagnostics(`Tracked work fleet read failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  /** Admission headroom as of this read; a read that throws gives unknown, so no wave splits on a guess. */
  function readFreeLanes(): FreeLanes {
    try {
      return options.freeLanes?.() ?? UNKNOWN_LANES;
    } catch (error) {
      diagnostics(`Tracked work free lanes read failed: ${error instanceof Error ? error.message : String(error)}`);
      return UNKNOWN_LANES;
    }
  }

  /**
   * Open asks whose ticket names one tracked issue. Only a live operator's read opens the ask store; undefined, or a
   * read that throws, leaves Asks not set up.
   */
  function readAsks(context: RouterHandlerContext, issueOf: TicketIndex): PageAsk[] | undefined {
    if (!isLiveOperator(context)) return undefined;
    try {
      return options.asks?.()?.flatMap(({ id, title, ticket, createdAt }) => {
        const issueRef = issueOf(ticket);
        return issueRef === undefined ? [] : [{ askId: id, title, issueRef, createdAt }];
      });
    } catch (error) {
      diagnostics(`Tracked work ask read failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  /** What the page builds from, read in one synchronous pass over the store. */
  function pageInput(store: TrackedWorkStore, request: TrackedWorkPageRequest, context: RouterHandlerContext): PageInput {
    const items = store.listItems().map((item) => ({ item, evidence: loadItemEvidence(store, item) }));
    const loaded = new Map(items.map(({ item, evidence }) => [item.itemId, evidence]));
    const evidenceOf = (item: TrackedItem): ItemEvidence => loaded.get(item.itemId) ?? loadItemEvidence(store, item);
    const reading = readFleet();
    const fleet = reading ?? NO_FLEET;
    const issueOf = ticketIndex(items);
    const asks = readAsks(context, issueOf);
    const outsideTickets = readOncePerConnection((connectionId) => store.outsideTickets(connectionId));
    return {
      request, evaluatedAt: now(), items, fleet: reading, policyFor: access!.policyFor, neglectWindowMs, freeLanes: readFreeLanes(),
      claims: claimsFromRoster(fleet.roster, fleet.stamping, issueOf), fleetReporting: fleet.stamping.size > 0, notReporting: [...fleet.notReporting.values()], mergeReader: access!.mergeReader === true,
      linearUpdatesPaused: access!.linearUpdatesPaused?.() ?? [],
      lostAttempts: store.lostAttempts(),
      initiatives: store.listInitiatives(),
      outsideTickets,
      ...access!.readsTeam === undefined ? {} : { readsTeam: access!.readsTeam },
      readyWaits: access!.readyWaits === undefined || lanesNeverSetUp(reading) ? undefined
        : new Map(items.map(({ item }) => [item.itemId, access!.readyWaits!.answer(item, access!.policyFor(item.projectRef.connectionId, item.itemId).staleAfterMs, evidenceOf, outsideTickets)])),
      pullRequestsOf: (issueRef: ExternalRef) => ticketPrReads(store, issueRef).confirmed?.pullRequests,
      pullRequestReadOf: (issueRef: ExternalRef) => ticketPrReads(store, issueRef),
      ...storedPullReads(store, access!.readyTickets?.() ?? new Set()),
      reviewTokens: store.readObservation(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" }),
      buildTokens: store.readObservation(BUILD_TOKENS_SUBJECT, { role: "build-tokens" }),
      hostStarting: monotonicNow() - hostStartedAt < HOST_START_MS,
      startedPrReads: loadStartedPrReads(store, items.map(({ item }) => item.projectRef)),
      ...asks === undefined ? {} : { asks },
      ...options.directorWait === undefined ? {} : { directorWait: options.directorWait() },
    };
  }

  /** The full page, or the summary without completed history. A selected project whose body is over the limit is sent without it. */
  function readPage(requestId: string, requestJson: string, context: RouterHandlerContext, summary: boolean): Reply | Promise<Reply> {
    const decoded = decodeTrackedWorkPageRequest(requestJson);
    const build = (hasGitHubOwner?: boolean) => read(requestId, decoded, context, (store, request) => store.withObservationRows(() => {
      const input = { ...pageInput(store, request, context), hasGitHubOwner };
      let page: TrackedWorkPage | TrackedWorkSummary;
      if (summary) {
        const built = buildTrackedWorkSummary(input);
        page = built.selection.kind === "project" ? { ...built, selection: { ...built.selection,
          detail: { ...built.selection.detail, stalled: options.stalled?.(store, input, built.selection.detail) ?? null } } } : built;
      } else page = buildTrackedWorkPage(input);
      const encode = (value: unknown): PageCodecResult<Reply> => {
        const encoded = summary ? encodeTrackedWorkSummary(value) : encodeTrackedWorkPage(value);
        if (!encoded.ok) return encoded;
        const reply: Reply = summary
          ? { type: "tracked-work.summary.snapshot", requestId, summary: encoded.value }
          : { type: "tracked-work.page.snapshot", requestId, page: encoded.value };
        const frame = Buffer.byteLength(JSON.stringify(reply));
        return summary && frame > TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES
          ? { ok: false, failure: "too-large", detail: `${frame} frame bytes, limit ${TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES}` }
          : { ok: true, value: reply };
      };
      let encoded = encode(page);
      if (summary && !encoded.ok && encoded.failure === "too-large") {
        encoded = fitSummaryPrRows(page, encode) ?? encoded;
      }
      if (!encoded.ok && encoded.failure === "too-large" && page.selection.kind === "project") {
        const { itemId } = page.selection.detail;
        diagnostics(`Tracked work ${summary ? "summary" : "page"} for item ${itemId} was too large (${encoded.detail}); trying it without its body.`);
        encoded = encode({ ...page, selection: { kind: "too-large", itemId } });
      }
      if (encoded.ok) return encoded.value;
      if (encoded.failure === "too-large") return refuse(requestId, "reply-over-cap", "Tracked work reply too large");
      diagnostics(`Tracked work page failed its schema: ${encoded.detail}`);
      return refuse(requestId, "internal", "Tracked work read failed");
    }));
    if (access?.hasGitHubOwner === undefined || !decoded.ok || !mayRead(context) || overLaneBudget(context)) return build();
    return access.hasGitHubOwner().then(build, (error: unknown) => {
      diagnostics(`Tracked work GitHub access read failed: ${error instanceof Error ? error.message : String(error)}`);
      return build(false);
    });
  }

  function readSlice(requestId: string, requestJson: string, context: RouterHandlerContext): Reply {
    return read(requestId, decodeTrackedWorkSliceRequest(requestJson), context, (store, request) => {
      if (request.list === "review-tokens") return store.withObservationRows(() => readReviewTokensList(requestId, pageInput(store, EVERY_PROJECT, context)));
      if (request.list === "board") return readBoard(requestId, store, request.project);
      if (request.list === "starts") throw new Error("starts are answered before the store is read");
      const item = store.item(request.project);
      const draft = buildTrackedWorkSlice({ request, evaluatedAt: now(), found: item === undefined ? undefined : { item, evidence: loadItemEvidence(store, item) },
        reviews: store.readObservation(REVIEWS_SUBJECT, { role: "reviews" }),
        prStatusOf: storedPrStatus(store), items: store.listItems().map((tracked) => ({ item: tracked, evidence: loadItemEvidence(store, tracked) })),
        outsideTickets: readOncePerConnection((connectionId) => store.outsideTickets(connectionId)) });
      return fitSlice(requestId, draft, encodeTrackedWorkSlice);
    }, (request) => request.list === "starts" ? readStarts(requestId, request) : undefined);
  }

  function readStarts(requestId: string, filter: StartFilter): Reply {
    const { matching, rows, ...rest } = options.starts?.read(filter)
      ?? { state: "not-read" as const, rows: [], matching: 0, lost: 0, waiting: 0, recordingSince: [] };
    const readAt = new Date(now()).toISOString();
    return fitSlice(requestId, { available: rows.length, slice: (take: number) => {
      const kept = rows.slice(0, take);
      return { ...rest, readAt, rows: kept, leftOut: matching - kept.length };
    } }, encodeReadinessStarts);
  }

  function readBoard(requestId: string, store: TrackedWorkStore, itemId: string | undefined): Reply {
    const listed = store.boardList(itemId, reportUnreadSetting);
    switch (listed.kind) {
      case "read": return fitSlice(requestId, withAfter(store, listed.draft), encodeBoardList);
      case "not-found": return refuse(requestId, "not-found", "No tracked project has that item ID", "request");
      case "setting-not-read": return refuse(requestId, "internal", "Board setting could not be read");
    }
  }

  /** Added only for projects the setting names. The open steps and stops come first, so a large answer loses rows of this part before any of theirs. */
  function withAfter(store: TrackedWorkStore, draft: BoardListDraft): BoardListDraft {
    const named = draft.slice(0).projects.flatMap((project) => project.named ? store.item(project.itemId)?.projectRef ?? [] : []);
    if (options.board === undefined || named.length === 0) return draft;
    try {
      const after = readBoardAfter(store, options.board, named, now());
      return { available: draft.available + after.available, slice: (take) => ({ ...draft.slice(Math.min(take, draft.available)), after: after.slice(Math.max(0, take - draft.available)) }) };
    } catch (error) {
      diagnostics(`What happened after the board's steps could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return { available: draft.available, slice: (take) => ({ ...draft.slice(take), after: "not-read" }) };
    }
  }

  function readReviewTokensList(requestId: string, input: PageInput): Reply {
    const encoded = encodeReviewTokensList(reviewTokensList(input.reviewTokens!, mergedInWindow(input), input.evaluatedAt, buildRowReader(input.buildTokens)));
    if (encoded.ok) return { type: "tracked-work.slice.snapshot", requestId, slice: encoded.value };
    diagnostics(`Tracked work review tokens could not be sent: ${encoded.detail}`);
    return refuse(requestId, "internal", "Tracked work read failed");
  }

  /**
   * As many rows, up to the slice's row limit, as fit both the inner JSON cap and the reply frame cap, with the real next
   * cursor. One row that cannot fit alone is refused rather than answered with a cursor that would ask for it again.
   */
  function fitSlice<Slice>(requestId: string, draft: Readonly<{ available: number; slice: (take: number) => Slice }>,
    encode: (slice: Slice) => PageCodecResult<string>): Reply {
    const measure = (take: number) => {
      const slice = draft.slice(take);
      const inner = Buffer.byteLength(JSON.stringify(slice));
      const frame = Buffer.byteLength(JSON.stringify({ type: "tracked-work.slice.snapshot", requestId, slice: JSON.stringify(slice) }));
      return { slice, inner, frame, fits: inner <= TRACKED_WORK_SLICE_MAX_BYTES && frame <= TRACKED_WORK_SLICE_FRAME_MAX_BYTES };
    };
    const full = measure(draft.available);
    let fitted = full;
    // Below the full take, every candidate carries a cursor, so size grows with the take and binary search works.
    for (let low = 1, high = full.fits ? 0 : draft.available - 1; low <= high;) {
      const middle = Math.floor((low + high) / 2);
      const candidate = measure(middle);
      if (candidate.fits) [fitted, low] = [candidate, middle + 1];
      else high = middle - 1;
    }
    if (!fitted.fits) {
      diagnostics(`Tracked work slice row was too large (${fitted.inner} bytes, ${fitted.frame} frame bytes)`);
      return refuse(requestId, "reply-over-cap", "Tracked work row too large");
    }
    const encoded = encode(fitted.slice);
    if (encoded.ok) return { type: "tracked-work.slice.snapshot", requestId, slice: encoded.value };
    diagnostics(`Tracked work slice failed its schema: ${encoded.detail}`);
    return refuse(requestId, "internal", "Tracked work read failed");
  }

  /** Operator-only like register. The store decides the item is gone; the read in flight is cancelled in the same tick. */
  function remove(requestId: string, itemId: string, context: RouterHandlerContext): Reply {
    if (!isLiveOperator(context)) return refuse(requestId, "unauthorized", "Tracked work removal denied");
    const store = access?.store();
    if (access === undefined || store === undefined) return unavailable(requestId, access);
    try {
      const result = store.remove(itemId);
      if (result.kind === "busy") return refuse(requestId, "operation-capacity-exhausted", "Busy, nothing removed. Try again.");
      for (const removedId of result.itemIds) access.cancelItem(removedId);
      return { type: "tracked-work.removed", requestId, removed: result.found, itemIds: [...result.itemIds] };
    } catch (error) {
      diagnostics(`Tracked work removal failed: ${error instanceof Error ? error.message : String(error)}`);
      return refuse(requestId, "internal", "Removal failed");
    }
  }

  function logRefusal(line: string): void {
    const at = monotonicNow();
    if (at - refusalLog.startedAt >= REFUSAL_LOG_WINDOW_MS) refusalLog = { startedAt: at, lines: 0 };
    refusalLog.lines += 1;
    if (refusalLog.lines <= REFUSAL_LOG_LIMIT) diagnostics(line);
    else if (refusalLog.lines === REFUSAL_LOG_LIMIT + 1) diagnostics("More refused director requests are left out of the log for up to a minute");
  }

  /** Reads the host's move journal and record, checking the director before and after the async file read. */
  async function directorMoveStatus(paneId: string, context: RouterHandlerContext): Promise<DirectorResult> {
    try {
      const before = options.checkDirector?.(context, paneId);
      if (before === undefined) return refuseDirector("unavailable");
      if ("refused" in before) return refuseDirector(before.refused);
      const reading = await readMoveStatus(options.stateEnvironment ?? process.env);
      const after = options.checkDirector?.(context, paneId);
      if (after === undefined) return refuseDirector("unavailable");
      if ("refused" in after) return refuseDirector(after.refused);
      return { kind: "move-status", reading };
    } catch (error) {
      diagnostics(`Tracked work director move-status failed: ${error instanceof Error ? error.message : String(error)}`);
      return refuseDirector("unavailable");
    }
  }

  /** The named director's reads and writes. Check and use are one synchronous pass, so the director cannot change between them. */
  function directorWrite(operation: Exclude<DirectorOperation, { action: "move-status" }>, paneId: string, context: RouterHandlerContext): DirectorResult {
    try {
      const director = options.checkDirector?.(context, paneId);
      if (director === undefined) return refuseDirector("unavailable");
      if ("refused" in director) return refuseDirector(director.refused);
      if (operation.action === "directed-crews") {
        const crews = options.directedCrews?.();
        return crews === undefined ? refuseDirector("unavailable") : { kind: "directed-crews", crews };
      }
      if (operation.action === "paid-agents") {
        const agents = options.paidAgents?.();
        return agents === undefined ? refuseDirector("unavailable") : { kind: "paid-agents", agents };
      }
      if (operation.action === "machines") {
        const machines = options.machines?.();
        return machines === undefined ? refuseDirector("unavailable") : { kind: "machines", machines };
      }
      const store = access?.store();
      if (access === undefined || store === undefined) return refuseDirector("unavailable");
      switch (operation.action) {
        case "add": return directorAdd(store, access, operation.url, director);
        case "set-orchestrator": return directorSetOrchestrator(store, operation, director);
        case "board-setting": return { kind: "board-setting", setting: store.boardSetting(reportUnreadSetting) };
        case "set-board-setting": return directorSetBoardSetting(store, operation, director);
        case "workflow-setting": return workflowSetting(store, operation.itemId, operation.value);
      }
    } catch (error) {
      diagnostics(`Tracked work director ${operation.action} failed: ${error instanceof Error ? error.message : String(error)}`);
      return refuseDirector("unavailable");
    }
  }

  function workflowSetting(store: TrackedWorkStore, itemId: string, value: TrackedWorkWorkflowSettingRequestMessage["value"], allowed?: () => boolean): Extract<DirectorResult, { kind: "workflow-setting" | "error" }> {
    if (value === undefined) {
      const setting = store.workflowSetting(itemId);
      return setting === undefined ? refuseDirector("project-not-found") : { kind: "workflow-setting", ...setting };
    }
    const result = store.setWorkflowOverride(itemId, value, allowed);
    switch (result.kind) {
      case "saved": access?.refreshItem(itemId); return { kind: "workflow-setting", current: result.current, previous: result.previous };
      case "not-found": return refuseDirector("project-not-found");
      case "invalid": return refuseDirector("invalid-setting");
      case "denied": return refuseDirector("unavailable");
      case "busy": return refuseDirector("busy");
    }
  }

  function hostWorkflowSetting(requestId: string, itemId: string, value: TrackedWorkWorkflowSettingRequestMessage["value"], context: RouterHandlerContext): Reply {
    const allowed = () => context.setupHostCurrent?.() === true;
    if (!allowed()) return refuse(requestId, "unauthorized", "Only a command on the host can use the workflow setting");
    const store = access?.store();
    if (store === undefined) return unavailable(requestId, access);
    try {
      const result = workflowSetting(store, itemId, value, allowed);
      if (result.kind !== "error") return { type: "tracked-work.workflow-setting.result", requestId, current: result.current, previous: result.previous };
      if (result.code === "unavailable") return refuse(requestId, "unauthorized", "Only a command on the host can use the workflow setting");
      if (result.code === "project-not-found") return refuse(requestId, "not-found", "No tracked project has that item ID");
      if (result.code === "busy") return refuse(requestId, "operation-capacity-exhausted", "Busy, nothing saved. Try again.");
      return refuse(requestId, "validation-failed", "Invalid workflow setting");
    } catch (error) {
      diagnostics(`Tracked work workflow setting failed: ${error instanceof Error ? error.message : String(error)}`);
      return refuse(requestId, "internal", value === undefined ? "Workflow setting not read" : "Workflow setting not saved");
    }
  }

  /** A tracked project is left alone: a repeat never reaches the store, which would mark it tracked on its own. */
  function directorAdd(store: TrackedWorkStore, access: TrackedWorkAccess, url: string, { ref, name }: NamedDirector): DirectorResult {
    const target = parseLinearTarget(url);
    if (target?.workspace === undefined) return refuseDirector("invalid-project-address");
    if (target.kind === "initiative") return directorAddInitiative(store, access, target.slug, target.workspace, { kind: "director", ref, name });
    const { workspace, ...fields } = projectRegistrationInput(target);
    const items = store.listItems();
    const resolved = resolveRegistration(items, fields, workspace, access);
    if ("refused" in resolved) return refuseDirector("workspace-not-connected");
    if ("repeat" in resolved) return { kind: "already-tracked", itemId: resolved.repeat };
    const registration = registrationSchema.parse(resolved.registration);
    const stored = items.find((item) => item.projectRef.connectionId === registration.projectRef.connectionId
      && sameLinearProject([item.projectRef.externalId, item.canonicalProjectId], [registration.projectRef.externalId]));
    if (stored !== undefined) return { kind: "already-tracked", itemId: stored.itemId };
    const result = storeProject(store, access, registration, { kind: "director", ref, name });
    switch (result.kind) {
      case "registered": return { kind: "added", itemId: result.itemId, linear: "not-read-yet" };
      case "busy": return refuseDirector("busy");
      case "invalid": return refuseDirector("invalid-project-address");
    }
  }

  function directorAddInitiative(store: TrackedWorkStore, access: TrackedWorkAccess, externalId: string, workspace: string, director: TrackedActor): DirectorResult {
    const chosen = chooseConnection(access.connections, { externalId }, workspace);
    if ("refused" in chosen) return refuseDirector("workspace-not-connected");
    const result = store.registerInitiative({ initiativeRef: { externalId, connectionId: chosen.connectionId }, tier: "now" }, director);
    switch (result.kind) {
      case "registered":
        if (!result.created) return { kind: "initiative-already-tracked", initiativeId: result.initiativeId };
        access.refreshInitiative(result.initiativeId);
        return { kind: "initiative-added", initiativeId: result.initiativeId };
      case "busy": return refuseDirector("busy");
      case "invalid": return refuseDirector("invalid-project-address");
    }
  }

  function namedOrchestratorOutcome(name: string, changed: boolean, director?: RoleSetter): Readonly<{ state: ReturnType<typeof findOrchestrator>["state"]; roleMissing?: true }> {
    const found = findOrchestrator(name, readFleet());
    if (found.state !== "running") return { state: found.state };
    const outcome = options.onOrchestratorNamed?.(found.agent, changed, director);
    return outcome?.roleMissing === true ? { state: found.state, roleMissing: true } : { state: found.state };
  }

  function directorSetOrchestrator(store: TrackedWorkStore, { itemId, name }: Extract<DirectorOperation, { action: "set-orchestrator" }>, director: NamedDirector): DirectorResult {
    const result = store.setOrchestratorName(itemId, name, { kind: "director", ref: director.ref, name: director.name });
    switch (result.kind) {
      case "saved": {
        if (name === null) return { kind: "orchestrator-cleared", itemId };
        const outcome = namedOrchestratorOutcome(name, result.unchanged !== true, { ref: director.ref, name: director.name });
        return { kind: "orchestrator-set", itemId, state: outcome.state, ...(outcome.roleMissing === true ? { roleMissing: true } : {}) };
      }
      case "not-found": return refuseDirector("project-not-found");
      case "invalid": return refuseDirector("invalid-name");
      case "busy": return refuseDirector("busy");
    }
  }

  function directorSetBoardSetting(store: TrackedWorkStore, { projects, limit, operatorFromRound }: Extract<DirectorOperation, { action: "set-board-setting" }>, { ref, name }: NamedDirector): DirectorResult {
    const result = store.changeBoardSetting({ projects, limit, operatorFromRound }, { kind: "director", ref, name });
    switch (result.kind) {
      case "saved": return { kind: "board-setting", setting: result.setting };
      case "not-found": return refuseDirector("project-not-found");
      case "invalid": return refuseDirector("invalid-setting");
      case "denied": return refuseDirector("unavailable");
      case "busy": return refuseDirector("busy");
    }
  }

  function reportUnreadSetting(error: unknown): void {
    diagnostics(`Tracked work board setting could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }

  /** The command on the host. Its proof is asked again inside the write. */
  function boardSetting(requestId: string, change: TrackedWorkBoardSettingRequestMessage["change"], context: RouterHandlerContext): Reply {
    const fromHost = () => context.setupHostCurrent?.() === true;
    const denial = () => refuse(requestId, "unauthorized", "Only a command on the host can use the board setting");
    if (!fromHost()) return denial();
    const store = access?.store();
    if (store === undefined) return unavailable(requestId, access);
    try {
      if (change === undefined) return { type: "tracked-work.board-setting.result", requestId, setting: store.boardSetting(reportUnreadSetting) };
      const result = store.changeBoardSetting(change, { kind: "host-command" }, fromHost);
      switch (result.kind) {
        case "saved": return { type: "tracked-work.board-setting.result", requestId, setting: result.setting };
        case "not-found": return refuse(requestId, "not-found", "No tracked project has that item ID", "change.projects");
        case "invalid": return refuse(requestId, "validation-failed", BOARD_SETTING_REFUSED, "change");
        case "denied": return denial();
        case "busy": return refuse(requestId, "operation-capacity-exhausted", "Busy, nothing saved. Try again.");
      }
    } catch (error) {
      diagnostics(`Tracked work board setting write failed: ${error instanceof Error ? error.message : String(error)}`);
      return refuse(requestId, "internal", "Board setting not saved");
    }
  }

  /** Operator-only like register. The named director has a message of its own; no other agent may change who leads a project. */
  function setOrchestrator(requestId: string, itemId: string, name: string | null, context: RouterHandlerContext): Reply {
    if (!isLiveOperator(context)) return refuse(requestId, "unauthorized", "Tracked work orchestrator denied");
    const store = access?.store();
    if (store === undefined) return unavailable(requestId, access);
    try {
      const result = store.setOrchestratorName(itemId, name, OPERATOR);
      switch (result.kind) {
        case "saved": {
          const outcome = name === null ? undefined : namedOrchestratorOutcome(name, result.unchanged !== true);
          return { type: "tracked-work.orchestrator.saved", requestId, itemId, ...(outcome?.roleMissing === true ? { roleMissing: true } : {}) };
        }
        case "not-found": return refuse(requestId, "not-found", "No tracked project has this ID", "itemId");
        case "invalid": return refuse(requestId, "validation-failed", "Not an agent name", "name");
        case "busy": return refuse(requestId, "operation-capacity-exhausted", "Busy, nothing saved. Try again.");
      }
    } catch (error) {
      diagnostics(`Tracked work orchestrator write failed: ${error instanceof Error ? error.message : String(error)}`);
      return refuse(requestId, "internal", "Orchestrator not saved");
    }
  }

  /** Same connections as setOrchestrator; raw JSON lets workflowOverrideSchema name the invalid field. */
  function setWorkflow(requestId: string, itemId: string, valueJson: string | null, context: RouterHandlerContext): Reply {
    const allowed = () => isLiveOperator(context);
    if (!allowed()) return refuse(requestId, "unauthorized", "Tracked work workflow denied");
    const store = access?.store();
    if (store === undefined) return unavailable(requestId, access);
    let value: unknown = null;
    if (valueJson !== null) {
      try {
        value = JSON.parse(valueJson);
      } catch (error) {
        diagnostics(`Tracked work workflow JSON parse failed: ${error instanceof Error ? error.message : String(error)}`);
        return refuse(requestId, "validation-failed", "Not valid JSON", "value");
      }
    }
    try {
      const result = store.setWorkflowOverride(itemId, value, allowed);
      switch (result.kind) {
        case "saved": access?.refreshItem(itemId); return { type: "tracked-work.workflow.saved", requestId, itemId };
        case "not-found": return refuse(requestId, "not-found", "No tracked project has this ID", "itemId");
        case "invalid": {
          const split = result.message.indexOf(": ");
          const path = split === -1 ? "" : result.message.slice(0, split);
          const message = split === -1 ? result.message : result.message.slice(split + 2);
          return refuse(requestId, "validation-failed", message, path === "" ? "value" : path);
        }
        case "denied": return refuse(requestId, "unauthorized", "Tracked work workflow denied");
        case "busy": return refuse(requestId, "operation-capacity-exhausted", "Busy, nothing saved. Try again.");
      }
    } catch (error) {
      diagnostics(`Tracked work workflow write failed: ${error instanceof Error ? error.message : String(error)}`);
      return refuse(requestId, "internal", "Workflow setting not saved");
    }
  }

  /** The initiative registers on the connection its URL's workspace names; its projects arrive with the read that starts now. */
  function registerInitiative(requestId: string, fields: Record<string, unknown>, workspace: unknown, store: TrackedWorkStore, access: TrackedWorkAccess): Reply {
    try {
      return storeInitiative(requestId, fields, workspace, store, access);
    } catch (error) {
      diagnostics(`Tracked work initiative registration failed: ${error instanceof Error ? error.message : String(error)}`);
      return refuse(requestId, "internal", "Registration failed");
    }
  }

  function storeInitiative(requestId: string, fields: Record<string, unknown>, workspace: unknown, store: TrackedWorkStore, access: TrackedWorkAccess): Reply {
    const initiativeRef = fields.initiativeRef as Record<string, unknown>;
    if (!externalRefSchema.shape.externalId.safeParse(initiativeRef.externalId).success) {
      return refuse(requestId, "validation-failed", "initiativeRef.externalId: not an initiative ID", "registration.initiativeRef.externalId");
    }
    const chosen = chooseConnection(access.connections, initiativeRef, workspace);
    if ("refused" in chosen) return refuse(requestId, "validation-failed", chosen.message, chosen.refused);
    const result = store.registerInitiative({ initiativeRef: { ...initiativeRef, connectionId: chosen.connectionId }, tier: fields.tier }, OPERATOR);
    switch (result.kind) {
      case "invalid": return refuseInvalid(requestId, result.message);
      case "busy": return refuse(requestId, "operation-capacity-exhausted", "Busy, nothing stored. Try again.");
      case "registered":
        if (result.created) access.refreshInitiative(result.initiativeId);
        return { type: "tracked-work.registered", requestId, itemId: result.initiativeId, created: result.created };
    }
  }

  /** Called once the store took the registration, so a source present here has already passed its schema. */
  function reportKeelSource(input: unknown): void {
    const keel = keelSourceSchema.safeParse(input);
    if (keel.success) options.onKeelSource?.(keel.data.repository);
  }

  function register(requestId: string, registrationJson: string, context: RouterHandlerContext): Reply {
    if (!isLiveOperator(context)) return refuse(requestId, "unauthorized", "Tracked work registration denied");
    const store = access?.store();
    if (access === undefined || store === undefined) return unavailable(requestId, access);
    let input: unknown;
    try {
      input = JSON.parse(registrationJson);
    } catch {
      return refuse(requestId, "validation-failed", "registration: not JSON", "registration");
    }
    // The workspace only picks the connection; the stored registration never holds it.
    const { workspace, ...fields } = recordOf(input) ?? {};
    if (!TRACKED_WORK_TIERS.some(({ tier }) => tier === fields.tier)) {
      return refuse(requestId, "validation-failed", "tier: must be now, next or later", "registration.tier");
    }
    if (namesInitiative(fields)) return registerInitiative(requestId, fields, workspace, store, access);
    // Checked before anything is written, so a refused repeat leaves the project as it was.
    const keelChange = itemPatchSchema.safeParse({ keelSource: fields.keelSource });
    if (fields.keelSource !== undefined && !keelChange.success) {
      const [issue] = keelChange.error.issues;
      return refuseInvalid(requestId, `${issue?.path.map(String).join(".")}: ${issue?.message}`);
    }
    let result: RegisterResult;
    try {
      const resolved = resolveRegistration(store.listItems(), fields, workspace, access);
      if ("refused" in resolved) return refuse(requestId, "validation-failed", resolved.message, resolved.refused);
      result = "repeat" in resolved ? store.keepItem(resolved.repeat) : storeProject(store, access, resolved.registration, OPERATOR);
      if (result.kind === "registered" && !result.created && fields.keelSource !== undefined) {
        const updated = setKeelSource(store, result.itemId, fields.keelSource);
        if (updated.kind === "invalid") return refuseInvalid(requestId, updated.message);
        if (updated.kind !== "updated") result = BUSY_REGISTER;
      }
    } catch (error) {
      diagnostics(`Tracked work registration failed: ${error instanceof Error ? error.message : String(error)}`);
      return refuse(requestId, "internal", "Registration failed");
    }
    switch (result.kind) {
      case "invalid":
        return refuseInvalid(requestId, result.message);
      case "busy":
        return refuse(requestId, "operation-capacity-exhausted", "Busy, nothing stored. Try again.");
      case "registered": {
        reportKeelSource(fields.keelSource);
        return { type: "tracked-work.registered", requestId, itemId: result.itemId, created: result.created };
      }
    }
  }
}
