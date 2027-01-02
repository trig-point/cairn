import type { designDecisionCompliance } from "./design-decision-compliance.ts";
import { pullDesignDecisionReader } from "./design-decision-pull.ts";
import type { designDecisionNotices } from "./design-decision-notices.ts";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { CairnConfig } from "@cairn/contract/config";
import { hostInstallMode } from "@cairn/contract/install-config";
import { describeLockRefusal, tryTakeRunLock } from "@cairn/host-service";
import { isDeepStrictEqual } from "node:util";
import { BUILD_TOKENS_SUBJECT, isFinalMergeSnapshot, REVIEWS_SUBJECT, REVIEW_TOKENS_SUBJECT, type CompletionObservation, type EvidenceRole, type RepositoryLink, type ExternalRef, type KeelSource, type Observation, type RefreshRequest, type RefreshResult, type RefreshScope, type ScopeFor, type SourceSnapshot, type StoredSnapshot, type TrackedItem } from "@cairn/contract/tracked-work";
import { GITHUB_NO_ACCESS } from "@cairn/contract/tracked-work-page";
import { MAX_REVIEWS_PULL_REQUESTS, MAX_REVIEWS_TICKETS, type ReviewsInput } from "@cairn/contract/review-history-tools";
import { readReviews, readReviewTokens, type HostReviewRead } from "./host-review-reads.ts";
import type { LeaseScheduler } from "./lease/index.ts";
import { LinearTeamKeys, readsTeamKeys } from "./linear-team-keys.ts";
import { KeptReads, LOOKUP_ANSWER_KEPT_MS } from "./operator-lookup.ts";
import { boardReviewsToRead } from "./tracked-work-board-after.ts";
import { BoardPasses, type BoardPassReaders } from "./tracked-work-board-pass.ts";
import { createStartReasons, linkedPullsBefore } from "./tracked-work-judge-start.ts";
import { createReadPullNow, type FreshPullReading } from "./tracked-work-read-pull.ts";
import type { LiftedStopStore } from "./lifted-stops.ts";
import { createMayStart } from "./tracked-work-may-start.ts";
import { readsTickets, chooseTicketConnection, createTicketLookUp, ticketsUnavailable, type LookUpTicket, type TicketRead } from "./linear-ticket-lookup.ts";
import { TrackerDriverRegistry, TrackerReadRefusal, type LinkReads, type MembershipBaseline, type MembershipRead, type ReadCost, type TrackerDriver } from "./tracked-work-drivers.ts";
import { FollowUpLedger, MEMBERSHIP_RETRYABLE, retryable } from "./tracked-work-follow-ups.ts";
import { RATE_LIMITED_SENT, type AccessDecision, type GitHubMergeReader, type MergeReads } from "./tracked-work-github.ts";
import { linearVaultRowsSchema, parsePullRequestRef, type LinearTeamKeysResponse, type LinearVaultRows, type MayStartAnswer } from "@cairn/contract";
import { readCredentialVault, type CredentialVault } from "./credential-vault.ts";
import { keyFileSource, reconcileLinearConnections, settingsPolling } from "./tracked-work-linear-connections.ts";
import { HOUR_MS, leavesContentUnquestioned, SIGNAL_REQUEST_PACE_MS, type LinearQuota, type LinearQuotaKind } from "./tracked-work-linear-quota.ts";
import { drainMirrors, stageItemMirror } from "./tracked-work-mirror.ts";
import { moveMergedTickets } from "./tracked-work-merge-moves.ts";
import { BOARD_PASS_INTERVAL_MS, BUILD_TOKENS_INTERVAL_MS, DIRECTOR_SWEEP_INTERVAL_MS, dueOnTick, OPEN_LINKS_INTERVAL_MS, PR_STATUS_INTERVAL_MS, PR_STATUS_MAX_AGE_MS, PR_STATUS_MAX_BACKOFF_MS, PR_STATUS_MAX_FAILURES, READY_LINKS_INTERVAL_MS, REQUIRED_CHECKS_INTERVAL_MS, REVIEWS_INTERVAL_MS, SWEEP_TICKS_PER_INTERVAL, LIGHT_BATCH } from "./tracked-work-limits.ts";
import { readRequiredChecks } from "./tracked-work-required-checks.ts";
import { sharesRounds } from "./tracked-work-linear.ts";
import { LINK_SWEEP_MS, mergedInWindow, plannedTickets, PULL_REQUEST_REF, readyTickets, type ConnectionPolicy } from "./tracked-work-page.ts";
import { dueOutsideKeys, OUTSIDE_TICKET_MS, outsideCategories, outsideMemberOf, readsOutsideTickets, encodeOutsideEntries, withOutsideReads, type OutsideReads, type OutsideTicketReader } from "./tracked-work-outside-tickets.ts";
import { dueRequirements, readsDescriptions, ticketsWithRequirements, withRequirementReads, type DescriptionReader, type DescriptionReads } from "./tracked-work-ticket-requirements.ts";
import { KeelNotices, type KeelNoticeInput, type KeelNoticeOptions } from "./tracked-work-keel-notices.ts";
import { DirectorSweep, type DirectorSweepReaders } from "./tracked-work-director-sweep.ts";
import { KEEL_BEHIND_MEMBERSHIP_MS } from "./tracked-work-keel-notes.ts";
import { ReadyWaits } from "./tracked-work-ready-waits.ts";
import { loadItemEvidence, storedPullReads, type TrackedWorkAccess } from "./tracked-work-read.ts";
import { askBuildSessions, buildSessionsOf, type BuildTokenSources } from "./tracked-work-build-tokens.ts";
import { reviewTokensDue, type MergedWindow } from "./tracked-work-review-tokens.ts";
import { confirmFailure, confirmedPrStatus, membersToRead, OPEN_LINKS_REFUSALS, openLinksFor, presentMembers, startedMembers, workflowRepositories } from "./tracked-work-pr-status.ts";
import { joinLinks } from "./repository-join.ts";
import { storedRepositoryNames, type RepositoryNames } from "./repository-names.ts";
import { isClosedByArchive, deriveTrackedWork, isOpen, keelSourceOf, refKey, requestKey, resolvePostMerge, workflowRepository } from "./tracked-work-state.ts";
import { TrackedWorkStore, trackedWorkHoldPath, trackedWorkStorePath, type BeginResult, type CommitOptions, type CommitResult, type RefreshTicket, type StoredInitiative } from "./tracked-work-store.ts";
import { startWebhooks } from "./webhooks.ts";
import { LinearWebhookRegistry, readsWebhooks } from "./linear-webhook-registry.ts";
import type { PendingProject, WebhookStore } from "./webhook-store.ts";
import type { LinearConnectionsControl } from "./linear-connections-route.ts";

/** The review store refuses a whole question that is over a limit, so `more` only fills what `first` leaves. */
const withinLimit = <Asked>(first: readonly Asked[], more: readonly Asked[], limit: number): Asked[] => [...first, ...more.slice(0, Math.max(0, limit - first.length))];

/** The GitHub reader; it alone decides an owner's effective refusal. */
export type MergePhase = Pick<GitHubMergeReader, "readMerges" | "readPrStatuses" | "readKeelAndWorkflow" | "readRepositoryWorkflow" | "accessDecision" | "followRepositoryNames" | "repositoryNumber" | "sendCall" | "readBranch">;

export type TrackedWorkRefresherOptions = Readonly<{
  store: TrackedWorkStore;
  decisionCompliance?: ReturnType<typeof designDecisionCompliance> | undefined;
  decisionNotices?: ReturnType<typeof designDecisionNotices> | undefined;
  registry: TrackerDriverRegistry;
  /** Each configured connection's policy; an item on any other connection is never evaluated for follow-ups. */
  policies: ReadonlyMap<string, ConnectionPolicy>;
  /** The ledger every Linear driver shares; a Linear follow-up is refused when it has no reserve, and with no ledger none is. */
  quota?: LinearQuota;
  now?: () => Date;
  schedule?: LeaseScheduler;
  diagnostics?: (message: unknown) => void;
  merges?: MergePhase;
  /** More connections may arrive through `reconcile`; until then an item on a connection not yet known is not read. */
  awaitingConnections?: boolean;
  /** Asked on every poll and refresh while connections are awaited, so a vault that did not answer is asked again. */
  discover?: () => void;
  catchUpOnStart?: boolean | undefined;
  /** Called with each evaluated item after its follow-ups are planned. */
  notices?: KeelNotices | undefined;
  /** Called with each evaluated item too, and with every item after a pull request read or a lane change. */
  waits?: ReadyWaits | undefined;
  /** Filled at each connection's pass. */
  teamKeys?: LinearTeamKeys | undefined;
  /** Asked at each connection's pass whether Linear still sends its webhook. */
  webhooks?: LinearWebhookRegistry | undefined;
  /** Called when a project read first brings a Keel link, or brings a different one. */
  onKeelSource?: ((repository: string) => void) | undefined;
  /** Called once a review answer, with its repository links, is stored. */
  onReviewsStored?: (() => void) | undefined;
  ticketReads?: KeptReads<TicketRead> | undefined;
  /** Reads the review store; unset where the host has none to read. */
  readReviewHistory?: HostReviewRead | undefined;
  /** The session table and the way to ask a machine; unset where no machine can be asked. */
  buildTokens?: BuildTokenSources | undefined;
  /** Writes down the board's next steps, one pass a minute. */
  board?: BoardPasses | undefined;
  checkWakeAgents?: BoardPassReaders["agents"];
  directorSweep?: Pick<DirectorSweep, "run"> | undefined;
}>;

/** One PR and the scope each current completed member's link gives it; `completedAt` is the latest of those completions. */
type MergeGroup = Readonly<{ prRef: ExternalRef; scopes: ScopeFor<"merge">[]; completedAt: number }>;
/** A read the evaluator asked for that may run before the poll, and when its wait ends. */
type FollowUp = Readonly<{ request: RefreshRequest; key: string; dueAt: number }>;
type InFlight = Readonly<{ targeted: boolean; done: Promise<void> }>;

/** Merge tickets written between two yields to the event loop. */
const MERGE_WRITE_BATCH = 10;
type StatusAnswer = Awaited<ReturnType<MergePhase["readPrStatuses"]>>["reads"] extends ReadonlyMap<string, infer Answer> ? Answer : never;
/** One shared status read to run: every pull request due at `tickAt`, or only those in `found` for the tick's follow-up. */
type StatusRead = Readonly<{ tickAt: number; found?: ReadonlySet<string> }>;
/** A GitHub refusal that says nothing about the PR is written to its scopes, but never counts as an attempt on it. */
const RECORDED_REFUSALS: ReadonlySet<string> = new Set(["request-budget", "points-budget", "rate-limited"]);
const CATCH_UP_RETRY: ReadonlySet<string> = new Set([...RECORDED_REFUSALS, RATE_LIMITED_SENT, "points-window-unknown", "unreachable", "read-error", "no-outcome", "aborted", "access-unchecked", "access-unreadable", "http-408", "http-429", "http-500", "http-502", "http-503", "http-504"]);
type CatchUp = { retry: boolean; merges: Set<string>; statuses: Set<string> };
type CatchUpRead = Readonly<{ result: RefreshResult<"merge"> | RefreshResult<"pr-status"> }>;
const retryCatchUp = (read: CatchUpRead | undefined) => read === undefined || read.result.outcome === "failed" && CATCH_UP_RETRY.has(read.result.failure);
function markCatchUp(pending: CatchUp | undefined, role: "merges" | "statuses", key: string, read: CatchUpRead | undefined, stored = true): void {
  if (pending === undefined) return;
  if (!stored || retryCatchUp(read)) pending.retry = true;
  else pending[role].add(key);
}
// An item on a connection no longer configured is never read again, so its last reads are never called stale.
const unconfigured: ConnectionPolicy = { derive: { refreshIntervalMs: { project: Infinity, membership: Infinity }, reviewStates: new Map() }, staleAfterMs: null };

const NO_COST: ReadCost = { requests: 0, points: 0 };

const addCost = (left: ReadCost, right: ReadCost): ReadCost =>
  ({ requests: left.requests + right.requests, points: left.points === null || right.points === null ? null : left.points + right.points });

const refusedLinks = (ids: readonly string[], failure: string, readAt: string): LinkReads =>
  Object.assign(new Map(ids.map((id): [string, RefreshResult<"links">] => [id, { outcome: "failed", failure, readAt }])), { cost: NO_COST });

const describeCost = ({ requests, points }: ReadCost): string => `${requests} requests, ${points === null ? "points unknown" : `${points} points`}`;

/** The in-flight key of a connection's outside ticket read; never equal to an item ID. */
const decisionRead = (connectionId: string) => `decision-ticket:${connectionId}`;
const outsideRead = (connectionId: string): string => `outside-tickets:${connectionId}`;
const requiredChecksRead = (connectionId: string): string => `required-checks:${connectionId}`;
const requirementsRead = (connectionId: string): string => `ticket-requirements:${connectionId}`;

/** The owner whose key reads it: the present one, for a moved repository. */
const ownerOf = (prRef: ExternalRef, names: RepositoryNames): string | undefined => {
  const match = PULL_REQUEST_REF.exec(prRef.externalId);
  return match === null ? undefined : names.present(`${match[1]!}/${match[2]!}`).split("/")[0]!.toLowerCase();
};

function markCatchUpAccess(pending: CatchUp | undefined, groups: readonly MergeGroup[], refused: ReadonlyMap<string, AccessDecision>, names: RepositoryNames): void {
  if (pending === undefined) return;
  for (const group of groups) {
    const decision = refused.get(ownerOf(group.prRef, names) ?? "");
    if (decision?.kind === "deferred") pending.retry = true;
    else if (decision?.kind === "refused") pending.merges.add(refKey(group.prRef));
  }
}

function statusSlotAt(scheduledAt: number, observedAt: number): number {
  return scheduledAt + Math.floor(Math.max(0, observedAt - scheduledAt) / PR_STATUS_INTERVAL_MS) * PR_STATUS_INTERVAL_MS;
}

function scheduleUnref(delayMs: number, callback: () => void): () => void {
  const handle = setTimeout(callback, delayMs);
  handle.unref();
  return () => clearTimeout(handle);
}

/**
 * Reads each tracked project on its connection's interval, after syncing each tracked initiative's project list so a gained
 * or lost project follows on that tick. Between ticks it re-evaluates items and runs at most three budgeted follow-ups each,
 * never while a pass runs. A stored webhook signal starts an early read of its project the same way, one at a time across all projects.
 */
export class TrackedWorkRefresher {
  readonly #store: TrackedWorkStore;
  #registry: TrackerDriverRegistry;
  #policies: TrackedWorkRefresherOptions["policies"];
  #awaiting: boolean;
  readonly #quota: LinearQuota | undefined;
  readonly #now: () => Date;
  readonly #schedule: LeaseScheduler;
  readonly #diagnostics: (message: unknown) => void;
  readonly #shutdown = new AbortController();
  readonly #timers = new Map<string, () => void>();
  /** The wall-clock time each connection's next tick is due, which the sweep checks to catch a timer that never fired. */
  readonly #pollDue = new Map<string, number>();
  readonly #inFlight = new Map<string, InFlight>();
  /** Aborts one item's read in flight; cleared when that read ends. */
  readonly #cancels = new Map<string, AbortController>();
  /** Connections whose pass is running; no follow-up starts while any is running. */
  readonly #passing = new Set<string>();
  /** Connections with an accepted membership read since startup; a connection's mirrors drain only once it is here. */
  readonly #healthy = new Set<string>();
  /** The last pass or initiative refresh queued for each connection; the next one waits behind it. */
  readonly #queued = new Map<string, Promise<void>>();
  /** Connections with a pass queued that has not started; a tick joins it. */
  readonly #pending = new Set<string>();
  /** Connections held by a Settings replace or remove while their old driver's reads end. */
  readonly #held = new Set<string>();
  readonly #catchUpItems = new Set<string>();
  readonly #skippedItems = new Map<string, "skipped" | "read">();
  readonly #previousMembershipAt = new Map<string, number>();
  readonly #metadataChangedAt = new Map<string, number>();
  readonly #catchUpProgress = new Map<string, CatchUp>();
  readonly #catchUpOnStart: boolean;
  readonly #discover: () => void;
  readonly #decisionCompliance: TrackedWorkRefresherOptions["decisionCompliance"];
  readonly #decisionNotices: TrackedWorkRefresherOptions["decisionNotices"];
  readonly #ledger = new FollowUpLedger();
  readonly #plans = new Map<string, readonly FollowUp[]>();
  /** Merge reads that sent nothing and wrote nothing, not asked again until the item's next tick. */
  readonly #suppressed = new Map<string, Set<string>>();
  readonly #background = new Set<Promise<void>>();
  readonly #readReviewHistory: HostReviewRead | undefined;
  readonly #buildTokens: BuildTokenSources | undefined;
  readonly #board: BoardPasses | undefined;
  readonly #checkWakeAgents: BoardPassReaders["agents"];
  readonly #directorSweep: Pick<DirectorSweep, "run"> | undefined;
  readonly #ownReadCancels = new Map<string, () => void>();
  #sweepCancel: (() => void) | undefined;
  #wakeCancel: (() => void) | undefined;
  /** The latest tick of the one status grid. The first use sets it, and it advances only by whole intervals. */
  #gridTick: number | undefined;
  #tickCancel: (() => void) | undefined;
  #nextStatusRead: StatusRead | undefined;
  /** Aborts the shared status read in flight; set only while one runs. */
  #statusRead: AbortController | undefined;
  /** Items whose link read for a tick has not ended; a later tick joins it. */
  readonly #linkSweeps = new Map<string, Promise<readonly string[]>>();
  readonly #linkTicks = new Map<string, number>();
  /** Settles when the last asked read of the review store has ended; unset while none runs. */
  #reviewsRead: Promise<void> | undefined;
  /** Every project's ready tickets, for the items and reads `key` names; a keel commit clears it. The age of an outside answer does not matter here: an open one and an expired one both leave dependent tasks waiting. */
  #ready: Readonly<{ key: string; tickets: Readonly<{ members: ReadonlySet<string>; outside: ReadonlyMap<string, readonly ExternalRef[]> }> }> | undefined;
  readonly #statusTicks = new Map<string, Readonly<{ scheduledAt: number; failures: number }>>();
  readonly #merges: MergePhase | undefined;
  /** Consecutive failed GitHub reads of each PR, which stretch the wait before its next read. */
  readonly #mergeFailures = new Map<string, number>();
  /** When each repository was last asked what its branches require. */
  readonly #requiredChecksAt = new Map<string, number>();
  readonly #notices: KeelNotices | undefined;
  readonly #waits: ReadyWaits | undefined;
  /** The items whose plan is being read after a read of their tickets alone. */
  readonly #catchingUp = new Set<string>();
  /** The last pass started by a list of lanes; the next one runs after it. */
  #lanePass: Promise<void> = Promise.resolve();
  #lanePassQueued = false;
  readonly #teamKeys: LinearTeamKeys | undefined;
  readonly #webhooks: LinearWebhookRegistry | undefined;
  readonly #onKeelSource: (repository: string) => void;
  readonly #onReviewsStored: () => void;
  readonly #ticketReads: KeptReads<TicketRead> | undefined;
  /** The stored webhook signals; unset while webhooks are off or stopping. */
  #signals: Pick<WebhookStore, "pending" | "settle"> | undefined;
  readonly #contentQuestioned = new Set<string>();
  /** The signal generation each project was last read early for; a served read or the project's poll clears it. */
  readonly #asked = new Map<string, number>();
  /** When the next signal's read may start, and Infinity while one runs. */
  #signalAfter = 0;

  constructor(options: TrackedWorkRefresherOptions) {
    this.#store = options.store;
    this.#decisionCompliance = options.decisionCompliance;
    this.#decisionNotices = options.decisionNotices;
    this.#registry = options.registry;
    this.#policies = options.policies;
    this.#quota = options.quota;
    this.#now = options.now ?? (() => new Date());
    this.#schedule = options.schedule ?? scheduleUnref;
    this.#diagnostics = options.diagnostics ?? (() => {});
    this.#merges = options.merges;
    this.#awaiting = options.awaitingConnections === true;
    this.#catchUpOnStart = options.catchUpOnStart === true;
    this.#discover = options.discover ?? (() => {});
    this.#notices = options.notices;
    this.#waits = options.waits;
    this.#teamKeys = options.teamKeys;
    this.#webhooks = options.webhooks;
    this.#onKeelSource = options.onKeelSource ?? (() => {});
    this.#onReviewsStored = options.onReviewsStored ?? (() => {});
    this.#ticketReads = options.ticketReads;
    this.#readReviewHistory = options.readReviewHistory;
    this.#buildTokens = options.buildTokens;
    this.#board = options.board;
    this.#checkWakeAgents = options.checkWakeAgents;
    this.#directorSweep = options.directorSweep;
    const store = options.store;
    this.#merges?.followRepositoryNames(() => storedRepositoryNames(store));
  }

  start(): Promise<void> {
    if (this.#catchUpOnStart) for (const item of this.#store.listItems()) this.#catchUpItems.add(item.itemId);
    const connections = this.#registry.connections();
    for (const [connectionId, driver] of connections) this.#arm(connectionId, driver.refreshIntervalMs);
    this.#armSweep();
    const [history, builds] = [this.#readReviewHistory, this.#buildTokens];
    if (history !== undefined) {
      this.#armOwnRead("rounds", () => this.#readReviewsInTurn(history));
      this.#armOwnRead("review-tokens", () => this.#refreshReviewTokens(history));
      // A rename recorded before this start counts from the first read on, not after a whole interval.
      this.readRepositoryNames(true);
    }
    if (builds !== undefined) this.#armOwnRead("build-tokens", () => this.#refreshBuildTokens(builds));
    this.#armBoardPass();
    this.#armDirectorSweep();
    if (!this.#awaiting) this.#dropOutsideTickets();
    const pass = this.#pass(() => this.#store.listItems(), connections.map(([connectionId]) => connectionId));
    for (const [connectionId] of connections) void this.#enqueue(connectionId, () => pass);
    return pass;
  }

  /** Asks the review store now, so a rename that was just recorded or removed counts at once. */
  readRepositoryNames(atStart = false): void {
    const history = this.#readReviewHistory;
    if (history !== undefined) void this.#readReviewsInTurn(history, atStart);
  }

  /** One at a time: a slow read begun before a rename must not land after the one made for it. */
  #readReviewsInTurn(history: HostReviewRead, atStart = false): Promise<void> {
    const run = () => this.#refreshReviews(history, atStart).catch(this.#diagnostics);
    // With none running the read starts in the same turn, as a timer's read does.
    const read = this.#reviewsRead === undefined ? run() : this.#reviewsRead.then(run);
    this.#reviewsRead = read;
    void read.then(() => {
      if (this.#reviewsRead === read) this.#reviewsRead = undefined;
    });
    return read;
  }

  /** Reads the initiative's projects now, then each project it gained. A failed read changes nothing and goes to diagnostics. */
  refreshInitiative(initiativeId: string): void {
    const connectionId = this.#store.listInitiatives().find((initiative) => initiative.initiativeId === initiativeId)?.ref.connectionId;
    if (connectionId === undefined) return;
    void this.#enqueue(connectionId, async () => {
      for (const itemId of await this.#syncInitiatives((initiative) => initiative.initiativeId === initiativeId)) await this.refreshItem(itemId);
      await this.#readPlanFacts(connectionId);
    });
  }

  /** Reads a project just added, then its plan's outside tickets once the connection's queued work has ended. */
  refreshAdded(itemId: string): void {
    this.#spawn(this.refreshItem(itemId).then(() => {
      const connectionId = this.#shutdown.signal.aborted ? undefined : this.#store.item(itemId)?.projectRef.connectionId;
      return connectionId === undefined ? undefined : this.#enqueue(connectionId, () => this.#readPlanFacts(connectionId));
    }));
  }

  /**
   * Takes a new set of connections, from the vault's first answer or a Settings change. A removed connection's timers
   * stop at once; an added one is armed and all its items read, a `replaced` key reads them again under the new key,
   * and the sweep follows the new shortest interval. Items that waited for the vault's first answer are read too.
   */
  reconcile(registry: TrackerDriverRegistry, policies: TrackedWorkRefresherOptions["policies"], replaced: readonly string[] = []): void {
    const known = new Set(this.#registry.connections().map(([connectionId]) => connectionId));
    const next = new Map(registry.connections());
    const waited = this.#awaiting;
    this.#registry = registry;
    this.#policies = policies;
    this.#awaiting = false;
    this.#dropOutsideTickets();
    for (const connectionId of known) {
      if (!next.has(connectionId) || replaced.includes(connectionId)) this.#cancels.get(decisionRead(connectionId))?.abort();
      if (next.has(connectionId)) continue;
      this.#disarm(connectionId);
      void this.#teamKeys?.forget(connectionId);
      void this.#webhooks?.forget(connectionId);
      void this.#ticketReads?.forget(connectionId);
    }
    const added = [...next].filter(([connectionId]) => !known.has(connectionId));
    for (const [connectionId, driver] of added) {
      this.#disarm(connectionId);
      this.#arm(connectionId, driver.refreshIntervalMs);
    }
    this.#armSweep();
    this.#armStatus();
    for (const connectionId of new Set([...added.map(([connectionId]) => connectionId), ...replaced])) void this.#queuePass(connectionId);
    if (waited) this.#spawn(this.#pass(() => this.#store.listItems().filter((item) => !known.has(item.projectRef.connectionId) && !next.has(item.projectRef.connectionId)), []));
  }

  /**
   * Does not start any read, pass or follow-up on the connection until `release`. Aborts its reads in flight and waits
   * for them and its queued pass; once this resolves, its current driver sends nothing.
   */
  async hold(connectionId: string): Promise<void> {
    this.#held.add(connectionId);
    this.#armStatus();
    const teamKeys = this.#teamKeys?.forget(connectionId);
    const tickets = this.#ticketReads?.forget(connectionId);
    const webhook = this.#webhooks?.forget(connectionId);
    const held = this.#store.listItems().filter((item) => item.projectRef.connectionId === connectionId).map((item) => item.itemId);
    const reads = [...held, decisionRead(connectionId), outsideRead(connectionId), requirementsRead(connectionId), requiredChecksRead(connectionId)].flatMap((key) => {
      this.#cancels.get(key)?.abort();
      const running = this.#inFlight.get(key);
      return running === undefined ? [] : [running.done];
    });
    await Promise.allSettled([...reads, teamKeys, tickets, webhook, this.#queued.get(connectionId)]);
  }

  /** Takes the open signal store after each accepted delivery and at startup, or undefined before it closes. */
  readSignals(store: Pick<WebhookStore, "pending" | "settle"> | undefined): void {
    this.#signals = store;
    this.#rearm();
  }

  /** Called for every list of lanes a machine sends. Calls in one tick are one pass, and a list that changes nothing reads no project. */
  lanesListed(): void {
    const waits = this.#waits;
    if (waits === undefined || this.#lanePassQueued || this.#shutdown.signal.aborted) return;
    this.#lanePassQueued = true;
    this.#lanePass = this.#lanePass.then(() => yieldToEventLoop()).then(async () => {
      this.#lanePassQueued = false;
      const fleet = this.#shutdown.signal.aborted ? undefined : waits.changedLanes();
      if (fleet !== undefined) await this.#judgeWaits(fleet);
    }).catch(this.#diagnostics);
    this.#spawn(this.#lanePass);
  }

  /** Every project, since a ticket's lane or pull request can end a wait in another project's plan. */
  async #judgeWaits(fleet = this.#waits?.readFleet()): Promise<void> {
    if (this.#waits === undefined) return;
    for (const item of this.#store.listItems()) {
      await yieldToEventLoop();
      if (this.#shutdown.signal.aborted) return;
      if (this.#policies.has(item.projectRef.connectionId)) this.#waits.evaluate(item, this.policyFor(item.projectRef.connectionId, item.itemId).staleAfterMs, fleet);
    }
  }

  /** Aborts when `stop` is called. */
  get shutdownSignal(): AbortSignal {
    return this.#shutdown.signal;
  }

  release(connectionId: string): void {
    this.#held.delete(connectionId);
    this.#armStatus();
  }

  /** Not awaited by the pass, so a slow answer does not delay any item. */
  readTeamKeys(connectionId: string, kind: LinearQuotaKind = "single"): void {
    const driver = this.#driverOf(connectionId);
    if (this.#teamKeys === undefined || driver === undefined || !readsTeamKeys(driver)) return;
    if (this.#held.has(connectionId) || this.#shutdown.signal.aborted) return;
    this.#spawn(this.#teamKeys.read(connectionId, driver, this.#shutdown.signal, kind).then(() => undefined));
  }

  /** Not awaited by the pass either. */
  readWebhook(connectionId: string, kind: LinearQuotaKind = "single"): void {
    const driver = this.#driverOf(connectionId);
    if (this.#webhooks === undefined || driver === undefined || !readsWebhooks(driver)) return;
    if (this.#held.has(connectionId) || this.#shutdown.signal.aborted) return;
    this.#spawn(this.#webhooks.read(connectionId, driver, this.#shutdown.signal, kind));
  }

  /** One pass over the connection's items, after its earlier queued pass; a removed connection's pass sends nothing and records its items as unknown. */
  passConnection(connectionId: string): Promise<void> {
    return this.#queuePass(connectionId);
  }

  #queuePass(connectionId: string, fresh = true): Promise<void> {
    this.#pending.add(connectionId);
    return this.#enqueue(connectionId, () => {
      this.#pending.delete(connectionId);
      return this.#pass(() => this.#store.listItems().filter((item) => item.projectRef.connectionId === connectionId), [connectionId], fresh);
    });
  }

  /** Runs after the connection's earlier queued work; `hold` waits for whatever is queued. */
  #enqueue(connectionId: string, run: () => Promise<void>): Promise<void> {
    // With nothing ahead, the pass begins now, so a tick takes its tickets in the same turn.
    const ahead = this.#queued.get(connectionId);
    // A rejected entry ahead still lets this one run; its own spawn logs the rejection.
    const pass = ahead === undefined ? run() : ahead.then(run, run);
    this.#queued.set(connectionId, pass);
    const tracked = pass.finally(() => {
      if (this.#queued.get(connectionId) === pass) this.#queued.delete(connectionId);
    });
    this.#spawn(tracked);
    return tracked.catch(() => undefined);
  }

  #disarm(connectionId: string): void {
    this.#timers.get(connectionId)?.();
    this.#timers.delete(connectionId);
    this.#pollDue.delete(connectionId);
  }

  /** One read per item at a time: a second call while a whole-item read is in flight joins it, and one behind a follow-up waits for it. */
  refreshItem(itemId: string): Promise<void> {
    // Checked before the store read: once stop() resolves, the store may close while a sweep is still looping.
    if (this.#shutdown.signal.aborted) return Promise.resolve();
    const item = this.#store.item(itemId);
    if (item === undefined || this.#held.has(item.projectRef.connectionId)) return Promise.resolve();
    // Its connection may still come from the vault, so `reconcile` reads it rather than recording it as unknown here.
    if (this.#awaiting && this.#driverOf(item.projectRef.connectionId) === undefined) {
      this.#discover();
      return Promise.resolve();
    }
    const running = this.#inFlight.get(itemId);
    if (running !== undefined) return running.targeted ? running.done.then(() => this.refreshItem(itemId)) : running.done;
    return this.#track(itemId, false, (signal) => this.#read(item, signal));
  }

  /** Aborts the item's read before the next send or write, and the shared status read when no active item is left. */
  cancelItem(itemId: string): void {
    this.#catchUpItems.delete(itemId);
    this.#skippedItems.delete(itemId);
    this.#previousMembershipAt.delete(itemId);
    this.#metadataChangedAt.delete(itemId);
    this.#catchUpProgress.delete(itemId);
    this.#cancels.get(itemId)?.abort();
    this.#armStatus();
    this.#pruneCheckEpisodes();
  }

  /** Resolves once every read and follow-up in flight has ended. */
  async idle(): Promise<void> {
    while (this.#inFlight.size > 0 || this.#background.size > 0) {
      await Promise.allSettled([...this.#inFlight.values()].map(({ done }) => done).concat([...this.#background]));
    }
  }

  /** Aborts reads in flight and waits for them, so nothing is written once this resolves and the store may close. */
  async stop(): Promise<void> {
    this.#shutdown.abort();
    for (const cancel of [...this.#timers.values(), this.#sweepCancel, this.#wakeCancel, this.#tickCancel, ...this.#ownReadCancels.values()]) cancel?.();
    this.#timers.clear();
    await Promise.all([this.idle(), this.#decisionCompliance?.stop()]);
  }

  #arm(connectionId: string, intervalMs: number): void {
    if (this.#shutdown.signal.aborted) return;
    this.#timers.get(connectionId)?.();
    this.#pollDue.set(connectionId, this.#now().getTime() + intervalMs);
    this.#timers.set(connectionId, this.#schedule(intervalMs, () => this.#poll(connectionId)));
  }

  /** The only way a tick starts, from its timer or when the sweep finds it overdue; a tick during a pass joins that pass. */
  #poll(connectionId: string): void {
    if (this.#awaiting) this.#discover();
    const driver = this.#driverOf(connectionId);
    if (driver === undefined) return;
    this.#arm(connectionId, driver.refreshIntervalMs);
    if (!this.#passing.has(connectionId) && !this.#pending.has(connectionId)) void this.#queuePass(connectionId, false);
  }

  /**
   * The flag is set before the first item and cleared after the last, so a follow-up never starts between two reads of a pass.
   * A `fresh` pass waits out a read in flight and starts its own, so the read uses the connection as it is now.
   */
  async #pass(items: () => readonly TrackedItem[], connectionIds: readonly string[], fresh = false): Promise<void> {
    for (const connectionId of connectionIds) {
      this.#passing.add(connectionId);
      this.readTeamKeys(connectionId, "poll");
      this.readWebhook(connectionId, "poll");
    }
    const rounds = connectionIds.flatMap((connectionId) => {
      const driver = this.#driverOf(connectionId);
      return driver !== undefined && sharesRounds(driver) ? [driver.openRound()] : [];
    });
    try {
      // Without a tracked initiative the pass starts its first read in the same tick.
      const ours = (initiative: StoredInitiative) => connectionIds.includes(initiative.ref.connectionId);
      if (this.#store.listInitiatives().some(ours)) {
        await this.#syncInitiatives(ours);
      }
      const projects = [...items()].map((item) => ({ item, quietUntil: this.#quietUntil(item) })).sort((left, right) => Number(left.quietUntil > 0) - Number(right.quietUntil > 0));
      for (const { item, quietUntil } of projects) {
        if (this.#shutdown.signal.aborted) return;
        const skipped = this.#skippedItems.get(item.itemId);
        // Keep the longer limit through the next tick, then judge the project again.
        if (!fresh && skipped === "read") this.#skippedItems.delete(item.itemId);
        else if (!fresh && skipped === "skipped") this.#skippedItems.set(item.itemId, "read");
        if (!fresh && skipped !== "skipped" && quietUntil - (this.#driverOf(item.projectRef.connectionId)?.refreshIntervalMs ?? 0) / 2 > this.#now().getTime()) {
          this.#skippedItems.set(item.itemId, "skipped");
          this.#evaluate(item.itemId);
          await yieldToEventLoop();
          continue;
        }
        if (fresh) await this.#inFlight.get(item.itemId)?.done;
        await this.refreshItem(item.itemId);
        await yieldToEventLoop();
      }
      // Still marked as passing, so no poll, follow-up or sweep staging overlaps the mirror's writes.
      for (const connectionId of connectionIds) await this.#drain(connectionId);
      for (const connectionId of connectionIds) await this.#readPlanFacts(connectionId);
      for (const connectionId of connectionIds) await this.#readRequiredChecks(connectionId);
      this.#logHourlyUse(connectionIds);
    } finally {
      for (const connectionId of connectionIds) this.#passing.delete(connectionId);
      for (const close of rounds) close();
    }
    this.#warmDecisionReadings();
    await this.#dispatchDue();
  }

  /** Every Linear send of the last hour, this round's and those between rounds. */
  #logHourlyUse(connectionIds: readonly string[]): void {
    const used = this.#quota?.usedByKind();
    if (connectionIds.length === 0 || used === undefined || used.poll.requests + used.single.requests === 0) return;
    this.#diagnostics(`Tracked work: Linear used ${used.poll.requests} requests for polls (${used.poll.points} points) and ${used.single.requests} for single reads and writes (${used.single.points} points) in the last hour.`);
  }

  policyFor(connectionId: string, itemId?: string): ConnectionPolicy {
    const policy = this.#policies.get(connectionId) ?? unconfigured;
    const interval = this.#driverOf(connectionId)?.refreshIntervalMs;
    return itemId === undefined || !this.#skippedItems.has(itemId) || policy.staleAfterMs === null || interval === undefined
      ? policy : { ...policy, staleAfterMs: policy.staleAfterMs + interval };
  }

  #quietUntil(item: TrackedItem, allowSignalled = false): number {
    const driver = this.#driverOf(item.projectRef.connectionId);
    if (driver === undefined || this.#quota?.pollingCrowded() !== true || this.#catchUpItems.has(item.itemId)
      || !allowSignalled && this.#pendingSignals().some(({ projectRef }) => refKey(projectRef) === refKey(item.projectRef))) return 0;
    const project = this.#store.readObservation(item.projectRef, { role: "project" });
    const membership = this.#store.readObservation(item.projectRef, { role: "membership" });
    if (!("latest" in project) || !("latest" in membership) || project.latest.outcome !== "read" || membership.latest.outcome !== "read"
      || project.confirmed?.outcome !== "read" || membership.confirmed?.outcome !== "read") return 0;
    if (membership.confirmed.snapshot.members.some((member) => member.presence === "present" && member.category === "started")) return 0;
    const changed = [project.confirmed.sourceChangedAt, ...membership.confirmed.snapshot.members.flatMap((member) => member.presence === "present" ? [member.sourceChangedAt] : [])]
      .flatMap((at) => at === null ? [] : [Date.parse(at)]);
    const since = Math.min(this.#now().getTime() - Math.max(HOUR_MS, driver.refreshIntervalMs * 2), this.#previousMembershipAt.get(item.itemId) ?? Infinity);
    if (changed.some((at) => at > since) || (this.#metadataChangedAt.get(item.itemId) ?? -Infinity) > since) return 0;
    return Date.parse(membership.latest.startedAt) + driver.refreshIntervalMs * 2;
  }

  /** Applies each wanted initiative's current project list; a read that fails or finds no initiative leaves its projects as they were. Returns the new item IDs. */
  async #syncInitiatives(wanted: (initiative: StoredInitiative) => boolean): Promise<string[]> {
    const added: string[] = [];
    for (const initiative of this.#store.listInitiatives().filter(wanted)) {
      const driver = this.#driverOf(initiative.ref.connectionId);
      if (driver === undefined || this.#held.has(initiative.ref.connectionId) || this.#shutdown.signal.aborted) continue;
      const read = await driver.readInitiative(initiative.ref.externalId, this.#shutdown.signal);
      if (read.outcome !== "read") {
        this.#diagnostics(`Tracked initiative ${initiative.initiativeId} ${read.outcome === "failed" ? `read failed: ${read.failure}` : "was not found"} (${describeCost(read.cost)}); its projects stay.`);
        continue;
      }
      const synced = this.#store.syncInitiative(initiative.initiativeId, { name: read.name, projects: read.projects });
      if (synced.kind !== "synced") {
        this.#diagnostics(`Tracked initiative ${initiative.initiativeId} was not updated: ${synced.kind}.`);
        continue;
      }
      for (const itemId of synced.removed) this.cancelItem(itemId);
      if (this.#catchUpOnStart) for (const itemId of synced.added) this.#catchUpItems.add(itemId);
      added.push(...synced.added);
    }
    return added;
  }

  #spawn(work: Promise<void>): void {
    const tracked: Promise<void> = work.catch(this.#diagnostics).finally(() => this.#background.delete(tracked));
    this.#background.add(tracked);
  }

  /** Held in the background set, so `stop` aborts the drain and waits for it before the store closes. */
  async #drain(connectionId: string): Promise<void> {
    const driver = this.#driverOf(connectionId);
    if (driver?.mirror === undefined || this.#held.has(connectionId) || !this.#healthy.has(connectionId) || this.#shutdown.signal.aborted) return;
    const drained = drainMirrors({ store: this.#store, mirror: driver.mirror, connectionId, now: this.#now, intervalMs: driver.refreshIntervalMs, signal: this.#shutdown.signal })
      .catch(this.#diagnostics);
    this.#background.add(drained);
    try {
      await drained;
    } finally {
      this.#background.delete(drained);
    }
  }

  /** Registers a read under the item's abort and in-flight bookkeeping, which `stop` waits for. */
  #track(itemId: string, targeted: boolean, body: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const cancel = new AbortController();
    this.#cancels.set(itemId, cancel);
    const done = body(AbortSignal.any([this.#shutdown.signal, cancel.signal])).catch(this.#diagnostics).finally(() => {
      this.#inFlight.delete(itemId);
      if (this.#cancels.get(itemId) === cancel) this.#cancels.delete(itemId);
    }).then(() => this.#rearm());
    this.#inFlight.set(itemId, { targeted, done });
    return done;
  }

  #driverOf(connectionId: string): TrackerDriver | undefined {
    try {
      return this.#registry.driverFor(connectionId);
    } catch (error) {
      if (error instanceof TrackerReadRefusal) return undefined;
      throw error;
    }
  }

  #armSweep(): void {
    this.#sweepCancel?.();
    const intervals = this.#registry.connections().map(([, driver]) => driver.refreshIntervalMs);
    if (this.#shutdown.signal.aborted || intervals.length === 0) return;
    this.#sweepCancel = this.#schedule(Math.min(...intervals) / SWEEP_TICKS_PER_INTERVAL, () => {
      this.#armSweep();
      this.#spawn(this.#sweep());
    });
  }

  /** A tick found overdue starts through `#poll`, and every other idle connection's items are evaluated. */
  async #sweep(): Promise<void> {
    if (this.#shutdown.signal.aborted) return;
    const now = this.#now().getTime();
    const overdue = new Set([...this.#pollDue].filter(([connectionId, due]) => now >= due && !this.#passing.has(connectionId)).map(([connectionId]) => connectionId));
    for (const connectionId of overdue) this.#poll(connectionId);
    for (const item of this.#store.listItems()) {
      await yieldToEventLoop();
      if (this.#shutdown.signal.aborted) return;
      const { connectionId } = item.projectRef;
      if (!overdue.has(connectionId) && !this.#passing.has(connectionId)) this.#evaluate(item.itemId);
    }
    this.#warmDecisionReadings();
    if (this.#decisionNotices !== undefined && this.#teamKeys !== undefined) {
      const teamKeys = this.#teamKeys;
      this.#spawn(this.#decisionNotices(team => chooseTicketConnection(this.#registry.connections(), !this.#awaiting, teamKeys, team), this.#shutdown.signal));
    }
    await this.#sendNotices();
    await this.#dispatchDue();
  }

  #warmDecisionReadings(): void {
    if (!this.#decisionCompliance || this.#shutdown.signal.aborted) return;
    const ready = this.#readyTickets(), outsideReady = new Set([...ready.outside.values()].flat().map(refKey));
    const available = (id: string) => !this.#held.has(id) && !this.#passing.has(id);
    const members = this.#store.listItems().filter(({ projectRef }) => available(projectRef.connectionId)).flatMap(({ projectRef }) =>
      presentMembers(this.#store.readObservation(projectRef, { role: "membership" }))
        .filter(({ issueRef, category }) => category === "started" || ready.members.has(refKey(issueRef)))
        .map(({ issueRef, sourceChangedAt }) => ({ issueRef, updatedAt: sourceChangedAt })));
    const outside = this.#registry.connections().flatMap(([connectionId]) => available(connectionId)
      ? [...this.#store.outsideTickets(connectionId).values()].flatMap(({ answer }) => {
        const ticket = answer?.ticket;
        if (!ticket?.updatedAt) return [];
        const issueRef = { connectionId, externalId: ticket.issueId };
        return ticket.category === "started" || outsideReady.has(refKey(issueRef)) ? [{ issueRef, updatedAt: ticket.updatedAt }] : [];
      }) : []);
    const candidates = new Map([...outside, ...members].map(({ issueRef, updatedAt }) =>
      [refKey(issueRef), { connectionId: issueRef.connectionId, issueId: issueRef.externalId, updatedAt }]));
    this.#spawn(this.#decisionCompliance.preRead([...candidates.values()], async ({ connectionId, issueId }, read) => {
      const driver = this.#driverOf(connectionId);
      if (this.#shutdown.signal.aborted || !available(connectionId) || driver === undefined || !readsTickets(driver)) return undefined;
      let reading: Awaited<ReturnType<typeof read>> | undefined;
      await this.#track(decisionRead(connectionId), true, async (signal) => {
        const result = await driver.readTicket(issueId, signal, "text", "poll"), key = refKey({ connectionId, externalId: issueId });
        if (result.kind !== "read" || result.issueId !== issueId || signal.aborted || driver !== this.#driverOf(connectionId)) return;
        const fresh = this.#readyTickets();
        if (result.ticket.status.category === "started" || fresh.members.has(key) || [...fresh.outside.values()].some(refs => refs.some(ref => refKey(ref) === key)))
          reading = await read({ connectionId, issueId, ...result.ticket, description: result.description }, signal);
      });
      return reading;
    }, this.#shutdown.signal));
  }

  /** One round of notices over all projects; only a sweep starts it. */
  async #sendNotices(): Promise<void> {
    const round = this.#notices?.pass();
    if (round === undefined) return;
    const judged: KeelNoticeInput[] = [];
    for (const { itemId } of this.#store.listItems()) {
      await yieldToEventLoop();
      if (this.#shutdown.signal.aborted) return;
      const item = this.#store.item(itemId);
      const policy = item === undefined || !this.#policies.has(item.projectRef.connectionId) ? undefined : this.policyFor(item.projectRef.connectionId, item.itemId);
      const driver = item === undefined ? undefined : this.#driverOf(item.projectRef.connectionId);
      if (item === undefined || policy === undefined || driver === undefined) continue;
      try {
        const input = { item, evidence: loadItemEvidence(this.#store, item), evaluatedAt: this.#now().getTime(), policy, refreshIntervalMs: driver.refreshIntervalMs };
        judged.push(input);
        this.#notices?.evaluate(input, round);
      } catch (error) {
        this.#diagnostics(`Tracked work: keel notice for ${itemId} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.#tellRound("ready tickets", () => this.#notices?.tellTickets(round));
    this.#tellRound("unreadable plans", () => this.#notices?.tellUnreadable(judged, round));
  }

  /** One failed message of a round must not cost the others. */
  #tellRound(about: string, tell: () => void): void {
    try {
      tell();
    } catch (error) {
      this.#diagnostics(`Tracked work: notice about ${about} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Derives the item from its stored rows and keeps the reads a repeat could answer, each with the time its wait ends. */
  #evaluate(itemId: string): void {
    if (this.#shutdown.signal.aborted) return;
    const item = this.#store.item(itemId);
    const policy = item === undefined || !this.#policies.has(item.projectRef.connectionId) ? undefined : this.policyFor(item.projectRef.connectionId, item.itemId);
    const driver = item === undefined ? undefined : this.#driverOf(item.projectRef.connectionId);
    if (item === undefined || policy === undefined || driver === undefined) {
      this.#plans.delete(itemId);
      this.#suppressed.delete(itemId);
      this.#ledger.forget(itemId);
      return;
    }
    const input = { item, evidence: loadItemEvidence(this.#store, item), evaluatedAt: this.#now().getTime(), policy: policy.derive };
    const { refreshRequests, state } = deriveTrackedWork(input);
    stageItemMirror(this.#store, driver.mirror?.settings, input, state);
    this.#ledger.keep(itemId, new Set(refreshRequests.map(requestKey)));
    const linksBlocked = this.#linksBlocked(item);
    const quiet = this.#suppressed.get(itemId);
    this.#plans.set(itemId, this.#ledger.remaining(itemId) <= 0 ? [] : refreshRequests.flatMap((request) => {
      const key = requestKey(request);
      const sendable = request.role === "links" ? !linksBlocked : request.role === "merge" ? this.#merges !== undefined : request.role === "project" || request.role === "membership";
      if (!sendable || quiet?.has(key) === true) return [];
      const row = this.#store.readObservation(request.subject, request.scope);
      const latest = "latest" in row ? row.latest : undefined;
      if (!retryable(request, latest?.failure ?? null)) return [];
      const dueAt = this.#ledger.dueAt(itemId, key, latest === undefined ? 0 : Date.parse(latest.startedAt), driver.refreshIntervalMs);
      return [{ request, key, dueAt: request.role === "project" || request.role === "membership" ? Math.max(dueAt, this.#quietUntil(item, true)) : dueAt }];
    }));
    this.#waits?.evaluate(item, policy.staleAfterMs);
  }

  /** Links wait while membership fails for a reason a repeat cannot clear: no connection, credential or quota to read them with. */
  #linksBlocked(item: TrackedItem): boolean {
    const row = this.#store.readObservation(item.projectRef, { role: "membership" });
    return "latest" in row && row.latest.outcome === "failed" && !MEMBERSHIP_RETRYABLE.has(row.latest.failure ?? "");
  }

  /** Polls come first: nothing is read again while a pass runs, and each pass calls back here when it finishes. */
  async #dispatchDue(): Promise<void> {
    for (const itemId of [...this.#plans.keys()]) {
      await yieldToEventLoop();
      if (this.#shutdown.signal.aborted || this.#passing.size > 0) return;
      if (this.#inFlight.has(itemId)) continue;
      this.#evaluate(itemId);
      const item = this.#store.item(itemId);
      const due = (this.#plans.get(itemId) ?? []).filter((entry) => entry.dueAt <= this.#now().getTime());
      if (item !== undefined && due.length > 0) await this.#followUp(item, due);
    }
    const next = this.#now().getTime() < this.#signalAfter ? undefined : this.#nextSignal();
    if (next !== undefined) await this.#readSignalled(next.item, next.signalled);
    this.#rearm();
  }

  /** One timer for the earliest wait that has not ended, reset after every read so a finishing read cannot block it. */
  #rearm(): void {
    this.#armStatus();
    this.#wakeCancel?.();
    this.#wakeCancel = undefined;
    if (this.#shutdown.signal.aborted || this.#passing.size > 0) return;
    const waiting = [...this.#plans].filter(([itemId]) => !this.#inFlight.has(itemId)).flatMap(([, wanted]) => wanted.map((entry) => entry.dueAt));
    if (this.#signalAfter !== Infinity && this.#nextSignal() !== undefined) waiting.push(this.#signalAfter);
    if (waiting.length === 0) return;
    this.#wakeCancel = this.#schedule(Math.max(0, Math.min(...waiting) - this.#now().getTime()), () => {
      this.#wakeCancel = undefined;
      this.#spawn(this.#dispatchDue());
    });
  }

  /** Project and membership requests are one membership read; links and merges are each one targeted read of the requested subjects. */
  #followUp(item: TrackedItem, due: readonly FollowUp[]): Promise<void> {
    const { itemId } = item;
    if (this.#held.has(item.projectRef.connectionId)) return Promise.resolve();
    return this.#track(itemId, true, async (signal) => {
      const driver = this.#driverOf(item.projectRef.connectionId);
      const named = (...roles: EvidenceRole[]) => due.filter((entry) => roles.includes(entry.request.role));
      const step = async (wanted: readonly FollowUp[], run: (driver: TrackerDriver) => Promise<void>): Promise<void> => {
        if (driver === undefined || wanted.length === 0 || signal.aborted || this.#ledger.remaining(itemId) <= 0) return;
        this.#ledger.record(itemId, wanted.map((entry) => entry.key), this.#now().getTime());
        await run(driver);
      };
      await step(named("project", "membership"), async () => {
        const read = await this.#readMembership(item, signal, this.#quota?.headroom() ?? undefined);
        if (read !== undefined) this.#log(item.projectRef, read.outcome, read.cost);
        if (read?.stored && driver !== undefined && this.#merges !== undefined) await this.#readOpenLinks(item, driver, signal);
        if (read?.stored) this.#catchUpPlan(item);
      });
      // One batch is one budgeted read; only its keys are charged, so members past one batch wait for the next follow-up.
      const batch = this.#linksBlocked(item) ? [] : named("links").slice(0, LIGHT_BATCH);
      const ids = new Set(batch.map((entry) => entry.request.subject.externalId));
      await step(batch, async (linear) => void await this.#readLinks(item.projectRef, linear, itemId, signal, { ids, refusal: this.#quota?.headroom() ?? undefined }));
      const prs = new Set(named("merge").map((entry) => refKey(entry.request.subject)));
      await step(named("merge"), (github) => this.#readMerges(item.projectRef, github.refreshIntervalMs, itemId, signal, prs));
      this.#evaluate(itemId);
    });
  }

  #pendingSignals(): readonly PendingProject[] {
    try {
      return this.#signals?.pending() ?? [];
    } catch (error) {
      this.#diagnostics(error);
      return [];
    }
  }

  /**
   * The signal that waited longest and may start a read now. None while a poll runs, waits or is overdue, or while the
   * shared budget has no room for an early read; the sweep asks again.
   */
  #nextSignal(): Readonly<{ item: TrackedItem; signalled: PendingProject }> | undefined {
    if (this.#signals === undefined || this.#shutdown.signal.aborted || this.#passing.size > 0 || this.#pending.size > 0 || (this.#quota?.headroom() ?? null) !== null) return undefined;
    const now = this.#now().getTime();
    if ([...this.#pollDue.values()].some((due) => due <= now)) return undefined;
    const items = new Map(this.#store.listItems().map((item) => [refKey(item.projectRef), item]));
    for (const signalled of this.#pendingSignals()) {
      const { projectRef } = signalled;
      const item = items.get(refKey(projectRef));
      if (item === undefined || this.#inFlight.has(item.itemId) || this.#held.has(projectRef.connectionId) || this.#driverOf(projectRef.connectionId) === undefined) continue;
      if (this.#asked.get(refKey(projectRef)) !== signalled.generation) return { item, signalled };
    }
    return undefined;
  }

  /** The project with its tickets, and the links and blockers of the tickets the signal names; the poll keeps everything else. */
  #readSignalled(item: TrackedItem, signalled: PendingProject): Promise<void> {
    const ref = item.projectRef;
    this.#signalAfter = Infinity;
    this.#asked.set(refKey(ref), signalled.generation);
    return this.#track(item.itemId, true, async (signal) => {
      const startedAt = this.#now().getTime();
      const named = new Set(signalled.forcedIssueIds);
      let cost = NO_COST;
      try {
        const membership = await this.#readMembership(item, signal, undefined, named);
        if (membership !== undefined) {
          const { driver, stored } = membership;
          cost = membership.cost;
          if (driver !== undefined && stored) {
            cost = addCost(cost, await this.#readLinks(ref, driver, item.itemId, signal, { ids: named, refusal: undefined }));
            if (this.#merges !== undefined) cost = addCost(cost, await this.#readOpenLinks(item, driver, signal, false, named));
            cost = addCost(cost, await this.#moveSignalledTickets(item, driver, named, signal));
          }
          this.#log(ref, membership.outcome, cost, ", started by a webhook signal");
        }
        if (!signal.aborted) this.#settleSignal(signalled, membership?.accepted === true && this.#coversNamed(ref, named, startedAt));
      } finally {
        this.#signalAfter = this.#now().getTime() + cost.requests * SIGNAL_REQUEST_PACE_MS;
      }
      this.#catchUpPlan(item);
      this.#evaluate(item.itemId);
    });
  }

  async #moveSignalledTickets(item: TrackedItem, driver: TrackerDriver, named: ReadonlySet<string>, signal: AbortSignal): Promise<ReadCost> {
    const { projectRef, itemId } = item;
    if (this.#merges === undefined || driver.readMoveTicket === undefined || named.size === 0
      || signal.aborted || this.#store.moveWorkflowSince(projectRef) === null) return NO_COST;
    const workflowAfter = this.#workflowSequence(item);
    await this.#readKeel(item, signal);
    await this.#readWorkflowWithoutPlan(item, signal);
    const prs = new Set([...this.#mergeGroups(projectRef)].filter(([, group]) => group.scopes.some(({ memberRef }) => named.has(memberRef.externalId))).map(([key]) => key));
    await this.#readMerges(projectRef, driver.refreshIntervalMs, itemId, signal, prs);
    let cost = NO_COST;
    const moved = await moveMergedTickets({ store: this.#store, item, driver, github: this.#merges, signal, workflowAfter, now: this.#now, named,
      spend: (used) => { cost = addCost(cost, used); } });
    return moved ? addCost(cost, (await this.#readMembership(item, signal))?.cost ?? NO_COST) : cost;
  }

  #settleSignal(signalled: PendingProject, served: boolean): void {
    try {
      if (this.#signals?.settle(signalled, served) === true && served) this.#asked.delete(refKey(signalled.projectRef));
    } catch (error) {
      this.#diagnostics(error);
    }
  }

  /** Whether each named ticket's links were requested since `since`. A link Linear answered with an error counts, since the link sweeps retry it. */
  #coversNamed(projectRef: ExternalRef, named: ReadonlySet<string>, since: number): boolean {
    const asked = (row: Observation<"links" | "open-links">) => "latest" in row && Date.parse(row.latest.startedAt) >= since && !OPEN_LINKS_REFUSALS.has(row.latest.failure ?? "");
    return this.linkScopesToRead(projectRef).filter(({ issueRef }) => named.has(issueRef.externalId))
      .every(({ issueRef, scope }) => asked(this.#store.readObservation(issueRef, scope)));
  }

  linkScopesToRead(projectRef: ExternalRef): { issueRef: ExternalRef; scope: ScopeFor<"links" | "open-links"> }[] {
    return [
      ...[...this.#completedMembers(projectRef).values()].map(({ issueRef, completion }) =>
        ({ issueRef, scope: { role: "links" as const, completion } })),
      ...(this.#merges === undefined ? [] : this.#ticketsToRead(projectRef)).map((issueRef) =>
        ({ issueRef, scope: { role: "open-links" as const } })),
    ];
  }

  async #read(item: TrackedItem, signal: AbortSignal): Promise<void> {
    const passAt = this.#now().getTime();
    this.#ledger.poll(item.itemId);
    this.#suppressed.delete(item.itemId);
    const ref = item.projectRef;
    const catchUp = this.#catchUpItems.has(item.itemId);
    const signalled = this.#pendingSignals().find(({ projectRef }) => refKey(projectRef) === refKey(ref));
    const membership = await this.#readMembership(item, signal, undefined, catchUp ? new Set(this.#completedMembers(ref).keys()) : undefined);
    const complete = membership !== undefined && await this.#readItemDetails(item, membership, signal, passAt, catchUp);
    if (catchUp && membership?.accepted === true && complete && !signal.aborted) { this.#catchUpItems.delete(item.itemId); this.#catchUpProgress.delete(item.itemId); }
    this.#asked.delete(refKey(ref));
    if (signalled !== undefined && !signal.aborted && membership?.accepted === true && this.#coversNamed(ref, new Set(signalled.forcedIssueIds), passAt)) this.#settleSignal(signalled, true);
    if (!signal.aborted) this.#pruneCheckEpisodes();
    this.#evaluate(item.itemId);
  }

  async #readItemDetails(item: TrackedItem, membership: Readonly<{ driver: TrackerDriver | undefined; stored: boolean; cost: ReadCost; outcome: string }>,
    signal: AbortSignal, passAt: number, catchUp: boolean): Promise<boolean> {
    const { projectRef: ref, itemId } = item;
    const workflowAfter = this.#workflowSequence(item);
    const { driver, stored } = membership;
    if (stored) this.#healthy.add(ref.connectionId);
    let spent = driver !== undefined && stored ? addCost(membership.cost, await this.#readLinks(ref, driver, itemId, signal,
      catchUp ? { ids: new Set(this.#completedMembers(ref).keys()), refusal: undefined } : undefined)) : membership.cost;
    if (driver === undefined) { this.#log(ref, membership.outcome, spent); return false; }
    await this.#readKeel(item, signal);
    if (!stored) { this.#log(ref, membership.outcome, spent); return membership.outcome === "absent"; }
    const pending = this.#catchUpProgress.get(itemId) ?? { retry: false, merges: new Set<string>(), statuses: new Set<string>() };
    pending.retry = false;
    if (catchUp) this.#catchUpProgress.set(itemId, pending);
    const due = catchUp ? new Set([...this.#mergeGroups(ref)].filter(([key, group]) => !pending.merges.has(key) && !this.#finalMerge(group)).map(([key]) => key)) : undefined;
    await this.#readMerges(ref, driver.refreshIntervalMs, itemId, signal, due, catchUp ? pending : undefined);
    if (this.#merges === undefined) { this.#log(ref, membership.outcome, spent); return true; }
    spent = addCost(spent, await this.#readOpenLinks(item, driver, signal, catchUp, catchUp ? new Set(this.#ticketsToRead(ref).map((issue) => issue.externalId)) : undefined));
    await this.#readClosedStatuses(item, signal, passAt, catchUp, pending);
    await this.#readWorkflowWithoutPlan(item, signal);
    spent = addCost(spent, await this.#readWorkflowTeams(item, driver, signal));
    if (await moveMergedTickets({ store: this.#store, item, driver, github: this.#merges, signal, workflowAfter, now: this.#now,
      spend: (used) => { spent = addCost(spent, used); } })) {
      spent = addCost(spent, (await this.#readMembership(item, signal))?.cost ?? NO_COST);
    }
    this.#log(ref, membership.outcome, spent);
    return !pending.retry;
  }

  #workflowSequence(item: TrackedItem): number {
    return this.#store.listObservations("workflow", item.projectRef)[0]?.latest.sequence ?? 0;
  }

  /**
   * The project and membership rows of one read. A `refusal` writes that failure to both once instead of sending.
   * `undefined` when the read did not happen (busy store, removed item, nothing new to write) or was aborted.
   * `accepted` when both rows took an answer that is not a failure, an absent project included.
   */
  async #readMembership(item: TrackedItem, signal: AbortSignal, refusal?: string, named?: ReadonlySet<string>): Promise<Readonly<{ driver: TrackerDriver | undefined; stored: boolean; accepted: boolean; outcome: string; cost: ReadCost }> | undefined> {
    const ref = item.projectRef;
    if (refusal !== undefined && this.#holds(ref, { role: "project" }, refusal) && this.#holds(ref, { role: "membership" }, refusal)) return undefined;
    const startedAt = this.#now().toISOString();
    const project = this.#begin(ref, { role: "project" }, startedAt, item.itemId);
    const membership = this.#begin(ref, { role: "membership" }, startedAt, item.itemId);
    if (project.kind !== "begun" || membership.kind !== "begun") return undefined;
    const failedWith = (failure: string): MembershipRead => {
      const failed = { outcome: "failed", failure, readAt: this.#now().toISOString() } as const;
      return { project: failed, membership: failed, cost: NO_COST };
    };
    let read: MembershipRead;
    let driver: TrackerDriver | undefined;
    try {
      driver = this.#registry.driverFor(ref.connectionId);
      read = refusal === undefined ? await driver.readMembership(ref.externalId, signal, this.#baseline(ref, driver.refreshIntervalMs, named)) : failedWith(refusal);
    } catch (error) {
      if (!(error instanceof TrackerReadRefusal)) throw error;
      read = failedWith(error.reason);
    }
    if (signal.aborted) return undefined;
    const link = this.#keepKeelLink(ref, read.project);
    const committed = this.#commit(project.ticket, link.project, read.canonicalProjectId === undefined ? {} : { canonicalProjectId: read.canonicalProjectId });
    if (committed === "accepted" && link.changed !== undefined) this.#onKeelSource(link.changed.repository);
    // The row keeps only the latest attempt, so what it says about the content is remembered before this result replaces it.
    const earlier = this.#store.readObservation(ref, { role: "membership" });
    if ("latest" in earlier && earlier.latest.outcome === "failed" && !leavesContentUnquestioned(earlier.latest.failure)) this.#contentQuestioned.add(refKey(ref));
    const stored = this.#commit(membership.ticket, read.membership);
    this.#rememberMembership(item.itemId, startedAt, stored === "accepted", earlier, read.membership);
    if (stored === "accepted" && read.membership.outcome !== "failed") this.#contentQuestioned.delete(refKey(ref));
    const outcome = stored !== "accepted" ? stored : read.membership.outcome === "failed" ? read.membership.failure : read.membership.outcome;
    const accepted = committed === "accepted" && stored === "accepted" && read.project.outcome !== "failed" && read.membership.outcome !== "failed";
    return { driver, stored: stored === "accepted" && read.membership.outcome === "read", accepted, outcome, cost: read.cost };
  }

  #rememberMembership(itemId: string, startedAt: string, membershipAccepted: boolean, earlier: Observation<"membership">, read: RefreshResult<"membership">): void {
    if (!membershipAccepted || read.outcome !== "read" || !("confirmed" in earlier) || earlier.confirmed?.outcome !== "read") return;
    this.#previousMembershipAt.set(itemId, Date.parse(earlier.confirmed.startedAt));
    const details = (members: SourceSnapshot<"membership">["members"]) => members.flatMap((member) => member.presence === "present"
      ? [{ issueRef: member.issueRef, classLabels: member.classLabels, blockedBy: member.blockedBy }] : []);
    if (!isDeepStrictEqual(details(earlier.confirmed.snapshot.members), details(read.snapshot.members))) this.#metadataChangedAt.set(itemId, Date.parse(startedAt));
  }

  #log(ref: ExternalRef, outcome: string, cost: ReadCost, cause = ""): void {
    this.#diagnostics(`Tracked work: read ${ref.connectionId}/${ref.externalId}: ${outcome}, ${describeCost(cost)}${cause}.`);
  }

  /** True when the row's latest attempt already holds this failure. */
  #holds(subject: ExternalRef, scope: RefreshScope, failure: string | undefined): boolean {
    const row = this.#store.readObservation(subject, scope);
    return failure !== undefined && "latest" in row && row.latest.failure === failure;
  }

  /**
   * A read that leaves the project's links out keeps the last confirmed Keel link; a read that finds none clears it.
   * `changed` is a link the last confirmed read did not hold.
   */
  #keepKeelLink(ref: ExternalRef, project: RefreshResult<"project">): Readonly<{ project: RefreshResult<"project">; changed?: KeelSource }> {
    if (project.outcome !== "read") return { project };
    const earlier = this.#store.readObservation(ref, { role: "project" });
    const kept = "confirmed" in earlier && earlier.confirmed?.outcome === "read" ? earlier.confirmed.snapshot.keelSource : undefined;
    const read = project.snapshot.keelSource;
    if (read === undefined) return { project: kept === undefined ? project : { ...project, snapshot: { ...project.snapshot, keelSource: kept } } };
    return read === null || isDeepStrictEqual(read, kept) ? { project } : { project, changed: read };
  }

  /**
   * The accepted members, reusable unless a later membership attempt failed in a way that questions the content. A completed member's stored
   * blockers are due when its link scope is, so they share the hourly sweep; a signal's read asks only for those of the tickets it names. No lane assignment reaches the refresher yet.
   */
  #baseline(ref: ExternalRef, intervalMs: number, named?: ReadonlySet<string>): MembershipBaseline | undefined {
    const observation = this.#store.readObservation(ref, { role: "membership" });
    if (!("latest" in observation) || observation.confirmed?.outcome !== "read") return undefined;
    const { members } = observation.confirmed.snapshot;
    const blockersDue = new Set(members.flatMap((member) => member.presence === "present" && member.completion !== null && member.blockedBy.length > 0
      && (named?.has(member.issueRef.externalId) ?? this.#linkDue(member.issueRef, member.completion, intervalMs)) ? [member.issueRef.externalId] : []));
    const { latest, confirmed } = observation;
    const reusable = !this.#contentQuestioned.has(refKey(ref)) && (latest.sequence === confirmed.sequence || leavesContentUnquestioned(latest.failure));
    return { members, reusable, blockersDue };
  }

  /** A link scope is due when never read, when its last attempt failed, or on the hourly sweep. */
  #linkDue(issueRef: ExternalRef, completion: CompletionObservation, intervalMs: number): boolean {
    const observation = this.#store.readObservation(issueRef, { role: "links", completion });
    if (!("latest" in observation) || observation.latest.outcome === "failed") return true;
    return this.#aged(observation.latest.startedAt, LINK_SWEEP_MS, intervalMs);
  }

  /** True once `limitMs` has passed since `startedAt`, counting a tick that lands up to half an interval early. */
  #aged(startedAt: string, limitMs: number, intervalMs: number): boolean {
    return this.#now().getTime() - Date.parse(startedAt) >= limitMs - intervalMs / 2;
  }

  /**
   * Reads the members due from the starting list, in batches that take their scopes from the stored membership just before each begins.
   * A follow-up reads only the members it names, and a `refusal` is written to each of them in place of a send.
   */
  async #readLinks(projectRef: ExternalRef, driver: TrackerDriver, itemId: string, signal: AbortSignal, only?: Readonly<{ ids: ReadonlySet<string>; refusal: string | undefined }>): Promise<ReadCost> {
    let spent = NO_COST;
    const memberIds = [...this.#completedMembers(projectRef).values()]
      .filter((member) => only === undefined ? this.#linkDue(member.issueRef, member.completion, driver.refreshIntervalMs)
        : only.ids.has(member.issueRef.externalId) && !this.#holds(member.issueRef, { role: "links", completion: member.completion }, only.refusal))
      .map((member) => member.issueRef.externalId);
    let names: RepositoryNames | undefined;
    for (let start = 0; start < memberIds.length; start += LIGHT_BATCH) {
      const tickets: RefreshTicket<"links">[] = [];
      const completed = this.#completedMembers(projectRef);
      for (const memberId of memberIds.slice(start, start + LIGHT_BATCH)) {
        const member = completed.get(memberId);
        if (member === undefined) continue;
        const begun = this.#begin(member.issueRef, { role: "links", completion: member.completion }, this.#now().toISOString(), itemId);
        if (begun.kind === "begun") tickets.push(begun.ticket);
      }
      if (tickets.length === 0) continue;
      const asked = tickets.map((ticket) => ticket.subject.externalId);
      const refusal = only?.refusal;
      const reads: LinkReads = refusal === undefined ? await driver.readLinks(asked, signal)
        : refusedLinks(asked, refusal, this.#now().toISOString());
      spent = addCost(spent, reads.cost);
      if (signal.aborted) return spent;
      for (const ticket of tickets) {
        const read = await this.#joinNames(ticket.subject, names ??= storedRepositoryNames(this.#store), reads.get(ticket.subject.externalId) ?? { outcome: "failed", failure: "no-outcome", readAt: this.#now().toISOString() }, signal);
        if (signal.aborted) return spent;
        this.#commit(ticket, read);
      }
    }
    return spent;
  }

  /** The one place a tracker's addresses are filed under a renamed repository's first linked name. */
  async #joinNames<Role extends "links" | "open-links">(issue: ExternalRef, names: RepositoryNames, result: RefreshResult<Role>, signal: AbortSignal): Promise<RefreshResult<Role>> {
    if (result.outcome !== "read") return result;
    // Only the newest read of either kind: an address removed since must not vouch.
    const [newest] = [...this.#store.listObservations("links", issue), ...this.#store.listObservations("open-links", issue)]
      .flatMap(({ confirmed }) => confirmed?.outcome === "read" ? [confirmed] : [])
      .sort((left, right) => Date.parse(right.readAt) - Date.parse(left.readAt));
    const links = await joinLinks(result.snapshot.links, newest?.snapshot.links ?? [], names,
      async (repository, present) => this.#merges?.repositoryNumber(repository, present, signal));
    return { ...result, snapshot: { ...result.snapshot, links } };
  }

  /**
   * Tickets read long after the plan make the whole plan unusable until the next poll, so a read of the tickets alone
   * asks for the plan too. It runs beside the item's reads, so GitHub's queue holds up no signal.
   */
  #catchUpPlan(item: TrackedItem): void {
    const { itemId } = item;
    if (this.#catchingUp.has(itemId) || !this.#keelBehind(item)) return;
    this.#catchingUp.add(itemId);
    this.#spawn(this.#readKeel(item, this.#shutdown.signal).then(() => this.#evaluate(itemId)).finally(() => this.#catchingUp.delete(itemId)));
  }

  /** Whether the last accepted plan is now too far behind the tickets for `currentKeelReads`. */
  #keelBehind(item: TrackedItem): boolean {
    const project = this.#store.readObservation(item.projectRef, { role: "project" });
    const source = keelSourceOf(item, "confirmed" in project ? project.confirmed : null);
    if (!source) return false;
    const keel = this.#store.readObservation(item.projectRef, { role: "keel", ...source });
    const membership = this.#store.readObservation(item.projectRef, { role: "membership" });
    return "confirmed" in keel && keel.confirmed !== null && "confirmed" in membership && membership.confirmed !== null
      && Date.parse(membership.confirmed.readAt) - Date.parse(keel.confirmed.readAt) > KEEL_BEHIND_MEMBERSHIP_MS;
  }

  /** One read of the item's keel source on every membership interval; a failed attempt leaves the last accepted keel. */
  async #readKeel(item: TrackedItem, signal: AbortSignal): Promise<void> {
    const reader = this.#merges;
    const project = this.#store.readObservation(item.projectRef, { role: "project" });
    const source = keelSourceOf(item, "confirmed" in project ? project.confirmed : null);
    if (reader === undefined || !source || signal.aborted) return;
    const begun = this.#begin(item.projectRef, { role: "keel", ...source }, this.#now().toISOString(), item.itemId);
    const workflow = this.#begin(item.projectRef, { role: "workflow", repository: source.repository }, this.#now().toISOString(), item.itemId);
    if (begun.kind !== "begun" && workflow.kind !== "begun") return;
    const { result, workflow: workflowResult, record } = await reader.readKeelAndWorkflow(source, signal);
    if (signal.aborted) return;
    if (record && begun.kind === "begun") this.#commit(begun.ticket, result);
    if ((record || (item.workflowOverride?.kind === "repository" && item.workflowOverride.repository.toLowerCase() === source.repository.toLowerCase()))
      && workflow.kind === "begun" && workflowResult !== undefined) this.#commit(workflow.ticket, workflowResult);
    if (record) this.#ready = undefined;
  }

  async #readWorkflowWithoutPlan(item: TrackedItem, signal: AbortSignal): Promise<void> {
    const reader = this.#merges;
    const project = this.#store.readObservation(item.projectRef, { role: "project" });
    if (reader === undefined || signal.aborted || !("confirmed" in project) || project.confirmed?.outcome !== "read") return;
    const plan = keelSourceOf(item, project.confirmed);
    const selected = workflowRepository(item, project.confirmed);
    if (plan && selected?.toLowerCase() === plan.repository.toLowerCase()) return;
    const repositories = workflowRepositories(this.#store, item.projectRef);
    const repository = workflowRepository(item, project.confirmed, repositories.length === 1 ? repositories[0]! : null) ?? null;
    if (repository === null && repositories.length === 0) return;
    const begun = this.#begin(item.projectRef, { role: "workflow", repository }, this.#now().toISOString(), item.itemId);
    if (begun.kind !== "begun") return;
    if (repository === null) {
      this.#commit(begun.ticket, { outcome: "failed", failure: "workflow-multiple-repositories", readAt: this.#now().toISOString() });
      return;
    }
    const { result, record } = await reader.readRepositoryWorkflow(repository, signal);
    if (!signal.aborted && (record || item.workflowOverride?.kind === "repository")) this.#commit(begun.ticket, result);
  }

  async #readWorkflowTeams(item: TrackedItem, driver: TrackerDriver, signal: AbortSignal): Promise<ReadCost> {
    const { postMerge } = resolvePostMerge(item, {
      project: this.#store.listObservations("project", item.projectRef),
      workflow: this.#store.listObservations("workflow", item.projectRef),
      workflowRepositories: workflowRepositories(this.#store, item.projectRef),
      clearedWorkflowRepository: this.#store.clearedWorkflowRepository(item),
    });
    const noCost = { requests: 0, points: 0 };
    if (postMerge === undefined || signal.aborted) return noCost;
    const begun = this.#begin(item.projectRef, { role: "workflow-teams" }, this.#now().toISOString(), item.itemId);
    if (begun.kind !== "begun") return noCost;
    const { result, cost } = driver.readWorkflowTeams === undefined ? { result: { outcome: "failed" as const, failure: "workflow-teams-unavailable", readAt: this.#now().toISOString() }, cost: noCost }
      : await driver.readWorkflowTeams(item.projectRef.externalId, signal);
    if (!signal.aborted) this.#commit(begun.ticket, result);
    return cost;
  }

  /**
   * Records refusals, then reads each PR once, open ones first, with a ticket per scope taken before the send so a reply lands only there.
   * A follow-up reads only the PRs it names, without the rank, and sends nothing to an owner whose points window is unknown.
   */
  async #readMerges(projectRef: ExternalRef, intervalMs: number, itemId: string, signal: AbortSignal, only?: ReadonlySet<string>, catchUp?: CatchUp): Promise<void> {
    const reader = this.#merges;
    if (reader === undefined || signal.aborted) return;
    const groups = [...this.#mergeGroups(projectRef).values()].filter((group) => only === undefined || only.has(refKey(group.prRef)));
    const names = storedRepositoryNames(this.#store);
    const refused = await this.#recordRefusals(reader, groups, itemId, signal, names);
    markCatchUpAccess(catchUp, groups, refused, names);
    if (signal.aborted) return;
    const ordered = groups.filter((group) => (refused.get(ownerOf(group.prRef, names) ?? "")?.kind ?? "allowed") === "allowed").flatMap((group) => {
      const rank = only === undefined ? this.#mergeRank(group, intervalMs) : 0;
      return rank === null ? [] : [{ group, rank }];
    }).sort((left, right) => left.rank - right.rank || right.group.completedAt - left.group.completedAt);
    const bound: { group: MergeGroup; tickets: RefreshTicket<"merge">[] }[] = [];
    const startedAt = this.#now().toISOString();
    for (const [index, { group }] of ordered.entries()) {
      // Each ticket is a synchronous store write, so a large project hands the event loop back every batch.
      if (index > 0 && index % MERGE_WRITE_BATCH === 0) await yieldToEventLoop();
      const begun = group.scopes.map((scope) => this.#begin(group.prRef, scope, startedAt, itemId));
      const tickets = begun.flatMap((entry) => (entry.kind === "begun" ? [entry.ticket] : []));
      if (tickets.length === begun.length) bound.push({ group, tickets });
    }
    if (catchUp !== undefined && bound.length < ordered.length) catchUp.retry = true;
    if (bound.length === 0) return;
    const { reads } = await reader.readMerges(bound.map(({ group }) => group.prRef), signal, only !== undefined && catchUp === undefined);
    for (const { group } of bound) markCatchUp(catchUp, "merges", refKey(group.prRef), reads.get(refKey(group.prRef)));
    await this.#recordMerges(bound, reads, signal, itemId, catchUp);
    this.#diagnostics(`Tracked work: read ${[...reads.values()].filter((read) => read.sent).length} linked PRs of ${projectRef.connectionId}/${projectRef.externalId}.`);
  }

  /**
   * Writes each sent PR's reply to every scope ticket it was asked under; only a real send writes retry state. A PR left unsent
   * for budget or cooldown is recorded as failed without counting as an attempt; any other unsent PR writes nothing.
   */
  async #recordMerges(bound: readonly Readonly<{ group: MergeGroup; tickets: readonly RefreshTicket<"merge">[] }>[], reads: MergeReads["reads"], signal: AbortSignal, itemId: string, catchUp?: CatchUp): Promise<void> {
    for (const [index, { group, tickets }] of bound.entries()) {
      if (index > 0 && index % MERGE_WRITE_BATCH === 0) await yieldToEventLoop();
      if (signal.aborted) return;
      const key = refKey(group.prRef);
      const read = reads.get(key);
      if (read === undefined) continue;
      if (!read.sent) {
        this.#recordUnsent(group, tickets, read.result, itemId);
        continue;
      }
      if (read.result.outcome === "failed") this.#mergeFailures.set(key, (this.#mergeFailures.get(key) ?? 0) + 1);
      else this.#mergeFailures.delete(key);
      for (const ticket of tickets) if (this.#commit(ticket, read.result) === "dropped" && catchUp !== undefined) { catchUp.retry = true; catchUp.merges.delete(key); }
    }
  }

  #recordUnsent(group: MergeGroup, tickets: readonly RefreshTicket<"merge">[], result: RefreshResult<"merge">, itemId: string): void {
    if (result.outcome !== "failed" || !RECORDED_REFUSALS.has(result.failure)) return this.#suppress(itemId, group);
    for (const ticket of tickets) {
      // A failed send is the last attempt that counts for rank and age, so a refusal never replaces it.
      const row = this.#store.readObservation(ticket.subject, ticket.scope);
      const sentFailure = "latest" in row && row.latest.outcome === "failed" && !RECORDED_REFUSALS.has(row.latest.failure ?? "");
      if (!sentFailure) this.#commit(ticket, result);
    }
  }

  /**
   * Asks the reader for each owner's access and records a terminal refusal on every scope of that owner's PRs whose latest
   * attempt does not already hold it, due or not. A deferral writes nothing and is not asked again until the next tick.
   * Returns each owner's decision.
   */
  async #recordRefusals(reader: MergePhase, groups: readonly MergeGroup[], itemId: string, signal: AbortSignal, names: RepositoryNames): Promise<Map<string, AccessDecision>> {
    const refused = new Map<string, AccessDecision>();
    for (const owner of new Set(groups.flatMap((group) => ownerOf(group.prRef, names) ?? []))) refused.set(owner, await reader.accessDecision(owner));
    if (signal.aborted) return refused;
    const startedAt = this.#now().toISOString();
    for (const group of groups) {
      const decision = refused.get(ownerOf(group.prRef, names) ?? "");
      if (decision?.kind === "deferred") this.#suppress(itemId, group);
      if (decision?.kind !== "refused") continue;
      for (const scope of group.scopes) {
        const row = this.#store.readObservation(group.prRef, scope);
        if ("latest" in row && row.latest.failure === decision.reason) continue;
        const begun = this.#begin(group.prRef, scope, startedAt, itemId);
        if (begun.kind === "begun") this.#commit(begun.ticket, { outcome: "failed", failure: decision.reason, readAt: startedAt });
      }
    }
    return refused;
  }

  #suppress(itemId: string, group: MergeGroup): void {
    const keys = this.#suppressed.get(itemId) ?? new Set<string>();
    for (const scope of group.scopes) keys.add(requestKey({ role: "merge", subject: group.prRef, scope }));
    this.#suppressed.set(itemId, keys);
  }

  /** Each linked PR of the current completed members, from their confirmed link reads, with one scope per linking member. */
  #mergeGroups(projectRef: ExternalRef): Map<string, MergeGroup> {
    const groups = new Map<string, MergeGroup>();
    for (const { issueRef, completion } of this.#completedMembers(projectRef).values()) {
      const links = this.#store.readObservation(issueRef, { role: "links", completion });
      if (!("latest" in links) || links.confirmed?.outcome !== "read") continue;
      for (const { prRef, linkGeneration } of links.confirmed.snapshot.links) {
        const known = groups.get(refKey(prRef));
        const scope: ScopeFor<"merge"> = { role: "merge", memberRef: issueRef, completion, linkGeneration };
        const completedAt = Math.max(known?.completedAt ?? 0, Date.parse(completion.sourceChangedAt));
        groups.set(refKey(prRef), { prRef, scopes: [...known?.scopes ?? [], scope], completedAt });
      }
    }
    return groups;
  }

  #finalMerge(group: MergeGroup): boolean {
    return group.scopes.every((scope) => {
      const row = this.#store.readObservation(group.prRef, scope);
      return "confirmed" in row && row.confirmed?.outcome === "read" && isFinalMergeSnapshot(row.confirmed.snapshot);
    });
  }

  /**
   * 0 when an open PR is due again, 1 when a scope was never read, 2 when a failed or absent one is due, null otherwise; a final read is never due.
   * Open and absent rows wait the link sweep and a failure waits longer each time; a written refusal is skipped, so rank and age read the last send.
   */
  #mergeRank(group: MergeGroup, intervalMs: number): 0 | 1 | 2 | null {
    let rank: 0 | 1 | 2 | null = null;
    for (const scope of group.scopes) {
      const next = this.#scopeRank(group.prRef, scope, intervalMs);
      if (next !== null && (rank === null || next < rank)) rank = next;
    }
    return rank;
  }

  #scopeRank(prRef: ExternalRef, scope: ScopeFor<"merge">, intervalMs: number): 0 | 1 | 2 | null {
    const row = this.#store.readObservation(prRef, scope);
    if (!("latest" in row)) return 1;
    const attempt = row.latest.outcome === "failed" && RECORDED_REFUSALS.has(row.latest.failure ?? "") ? row.confirmed : row.latest;
    if (attempt === null) return 1;
    if (attempt.outcome === "failed") {
      const wait = Math.min(intervalMs * 2 ** (this.#mergeFailures.get(refKey(prRef)) ?? 0), LINK_SWEEP_MS);
      return this.#aged(attempt.startedAt, wait, intervalMs) ? 2 : null;
    }
    if (row.confirmed?.outcome === "read" && isFinalMergeSnapshot(row.confirmed.snapshot)) return null;
    if (!this.#aged(attempt.startedAt, LINK_SWEEP_MS, intervalMs)) return null;
    return row.confirmed?.outcome === "read" ? 0 : 2;
  }

  #completedMembers(projectRef: ExternalRef): Map<string, Readonly<{ issueRef: ExternalRef; completion: CompletionObservation }>> {
    const observation = this.#store.readObservation(projectRef, { role: "membership" });
    const members = "confirmed" in observation && observation.confirmed?.outcome === "read" ? observation.confirmed.snapshot.members : [];
    const completed = new Map<string, Readonly<{ issueRef: ExternalRef; completion: CompletionObservation }>>();
    for (const member of members) {
      if (member.presence === "present" && member.completion !== null) {
        completed.set(member.issueRef.externalId, { issueRef: member.issueRef, completion: member.completion });
      }
    }
    return completed;
  }

  /** What is asked about tickets once a membership read is in. */
  async #readPlanFacts(connectionId: string): Promise<void> {
    await this.#readOutsideTickets(connectionId);
    await this.#readTicketRequirements(connectionId);
  }

  /** Reads the descriptions that are due. Like the outside read, a failure is only logged. */
  #readTicketRequirements(connectionId: string): Promise<void> {
    const driver = this.#driverOf(connectionId);
    if (driver === undefined || !readsDescriptions(driver) || this.#held.has(connectionId) || this.#shutdown.signal.aborted) return Promise.resolve();
    return this.#track(requirementsRead(connectionId), true, (signal) => this.#askTicketRequirements(connectionId, driver, signal));
  }

  async #askTicketRequirements(connectionId: string, driver: TrackerDriver & DescriptionReader, signal: AbortSignal): Promise<void> {
    const reviews = this.#store.readObservation(REVIEWS_SUBJECT, { role: "reviews" });
    const answered = "latest" in reviews && reviews.confirmed?.outcome === "read" ? reviews.confirmed.snapshot.tickets ?? [] : [];
    const checks = new Map(answered.map(({ ticket, check }) => [ticket, check]));
    const members = this.#store.listItems().filter((item) => item.projectRef.connectionId === connectionId).flatMap((item) => {
      const membership = this.#store.readObservation(item.projectRef, { role: "membership" });
      return "latest" in membership && membership.confirmed?.outcome === "read" ? membership.confirmed.snapshot.members : [];
    });
    const tickets = ticketsWithRequirements(members, checks);
    const stored = this.#store.ticketRequirements(connectionId);
    const startedAt = this.#now().toISOString();
    const due = dueRequirements(tickets, stored, (readAt) => this.#aged(readAt, OUTSIDE_TICKET_MS, Math.min(driver.refreshIntervalMs, OUTSIDE_TICKET_MS)));
    const { reads, cost }: DescriptionReads = due.length === 0 ? { reads: new Map(), cost: NO_COST } : await driver.readDescriptions([...new Set(due.map(({ issueId }) => issueId))], signal);
    if (signal.aborted || this.#driverOf(connectionId) === undefined) return;
    const next = withRequirementReads(stored, tickets, reads, startedAt);
    if ((reads.size > 0 || next.size !== stored.size) && this.#store.saveTicketRequirements(connectionId, next).kind === "busy") {
      this.#diagnostics(`Tracked work: the ticket requirements of ${connectionId} were not stored: the store was busy.`);
    }
    if (due.length === 0) return;
    const failed = [...reads.values()].filter((read) => read.kind === "failed").length;
    this.#diagnostics(`Tracked work: asked ${connectionId} for ${reads.size} ticket descriptions: ${reads.size - failed} answered, ${failed} failed, ${describeCost(cost)}.`);
  }

  /**
   * Asks Linear for the plan tickets that no project on the board holds. Tracked under its own key, so a hold or a stop
   * ends it, and a failure is only logged: no project's read depends on it.
   */
  #readOutsideTickets(connectionId: string): Promise<void> {
    const driver = this.#driverOf(connectionId);
    if (driver === undefined || !readsOutsideTickets(driver) || this.#held.has(connectionId) || this.#shutdown.signal.aborted) return Promise.resolve();
    return this.#track(outsideRead(connectionId), true, (signal) => this.#askOutsideTickets(connectionId, driver, signal));
  }

  async #askOutsideTickets(connectionId: string, driver: TrackerDriver & OutsideTicketReader, signal: AbortSignal): Promise<void> {
    const teamKeys = this.#teamKeys;
    if (teamKeys === undefined) return;
    const { named, outside } = plannedTickets(this.#keelItems(this.#store.listItems().filter((item) => item.projectRef.connectionId === connectionId)));
    const stored = this.#store.outsideTicketsAsStored(connectionId);
    const startedAt = this.#now().toISOString();
    const wanted = dueOutsideKeys(outside, stored, (readAt) => this.#aged(readAt, OUTSIDE_TICKET_MS, Math.min(driver.refreshIntervalMs, OUTSIDE_TICKET_MS)));
    // No key can be asked before the connection's first team list arrives, so wait for the read the pass started.
    if (wanted.length > 0 && teamKeys.list([connectionId]).unread && readsTeamKeys(driver)) await teamKeys.read(connectionId, driver, this.#shutdown.signal, "poll");
    if (signal.aborted || this.#driverOf(connectionId) === undefined) return;
    // A renamed team's old key has a prefix no team has now. It may still resolve, so it is asked, each alone and last.
    const hasTeam = (key: string) => teamKeys.holds(connectionId, key.slice(0, key.lastIndexOf("-")));
    const due = teamKeys.list([connectionId]).unread ? [] : wanted;
    const reads = new Map<string, NonNullable<ReturnType<OutsideReads["reads"]["get"]>>>();
    const askedAt = new Map<string, string>();
    let cost = NO_COST;
    for (const batch of [due.filter(hasTeam), ...due.filter((key) => !hasTeam(key)).map((key) => [key])]) {
      if (batch.length === 0) continue;
      const answered = await driver.readTickets(batch, signal, "poll");
      if (signal.aborted || this.#driverOf(connectionId) === undefined) return;
      for (const [key, read] of answered.reads) reads.set(key, read);
      for (const [key, at] of answered.askedAt ?? []) askedAt.set(key, at);
      cost = addCost(cost, answered.cost);
    }
    const next = withOutsideReads(stored, named, reads, startedAt, askedAt);
    if (encodeOutsideEntries(next) !== encodeOutsideEntries(stored) && this.#store.saveOutsideTickets(connectionId, next).kind === "busy") {
      this.#diagnostics(`Tracked work: the plan and blocker tickets of ${connectionId} outside every tracked project were not stored: the store was busy.`);
    }
    if (due.length === 0) return;
    const failures = [...reads.values()].flatMap((read) => read.kind === "failed" ? [read.reason] : []);
    const refused = failures.filter((reason) => OPEN_LINKS_REFUSALS.has(reason)).length;
    this.#diagnostics(`Tracked work: asked ${connectionId} for ${due.length} plan and blocker tickets outside every tracked project: ${due.length - failures.length} answered, ${refused} refused, ${failures.length - refused} failed, ${describeCost(cost)}.`);
  }

  /** A removed connection's answers go with it, also when it was removed while the host was down. */
  #dropOutsideTickets(): void {
    const kept = new Set(this.#registry.connections().map(([connectionId]) => connectionId));
    if (this.#store.keepOutsideTickets(kept).kind === "busy") this.#diagnostics("Tracked work: a removed connection's plan tickets were not dropped: the store was busy.");
    if (this.#store.keepTicketRequirements(kept).kind === "busy") this.#diagnostics("Tracked work: a removed connection's ticket requirements were not dropped: the store was busy.");
  }

  /** The one rule for whose pull requests are read: the project's started tickets, then its ready ones. */
  #ticketsToRead(projectRef: ExternalRef): ExternalRef[] {
    const { members, outside } = this.#readyTickets();
    const own = membersToRead(this.#store.readObservation(projectRef, { role: "membership" }), members);
    // A moved ticket can be both a member under its new key and outside under the plan's old one.
    return [...new Map([...own, ...outside.get(refKey(projectRef)) ?? []].map((issue) => [refKey(issue), issue])).values()];
  }

  #keelItems(items: readonly TrackedItem[]) {
    return items.map((item) => ({ item, evidence: {
      project: this.#store.listObservations("project", item.projectRef),
      membership: this.#store.listObservations("membership", item.projectRef),
      keel: this.#store.listObservations("keel", item.projectRef),
    } }));
  }

  readyTickets(): ReadonlySet<string> {
    return this.#readyTickets().members;
  }

  #readyTickets() {
    const items = this.#store.listItems();
    const key = JSON.stringify([this.#store.membershipStamp(), this.#store.outsideStamp(), items]);
    if (this.#ready?.key !== key) {
      const answers = new Map([...new Set(items.map((item) => item.projectRef.connectionId))].map((connectionId) =>
        [connectionId, outsideCategories(this.#store.outsideTickets(connectionId), this.#now().getTime(), (this.#policies.get(connectionId) ?? unconfigured).staleAfterMs)]));
      const outside = new Map<string, ExternalRef[]>();
      const members = readyTickets(this.#keelItems(items), (connectionId) => answers.get(connectionId)!, ({ projectRef }, planKey) => {
        const found = outsideMemberOf(this.#store.outsideTickets(projectRef.connectionId), projectRef.connectionId, planKey);
        if (found !== undefined) outside.set(refKey(projectRef), [...outside.get(refKey(projectRef)) ?? [], found.issueRef]);
      }, (connectionId) => this.#store.outsideTickets(connectionId));
      this.#ready = { key, tickets: { members, outside } };
    }
    return this.#ready.tickets;
  }

  /** The one rule for the shared status read: the item is tracked, not held, has a driver and has a started or ready ticket. */
  #isActive(item: TrackedItem): boolean {
    const { connectionId } = item.projectRef;
    return !this.#held.has(connectionId) && this.#driverOf(connectionId) !== undefined && this.#ticketsToRead(item.projectRef).length > 0;
  }

  /** Each pull request linked by the given items' started and ready tickets, once, with one item that links it. */
  #linkedPrs(items: readonly TrackedItem[]): Map<string, Readonly<{ ref: ExternalRef; itemId: string }>> {
    return new Map(items.flatMap((item) => this.#ticketsToRead(item.projectRef).flatMap((issue) => openLinksFor(this.#store, issue).map(({ prRef }) => [refKey(prRef), { ref: prRef, itemId: item.itemId }] as const))));
  }

  #pruneCheckEpisodes(): void {
    try {
      const pruned = this.#store.pruneCheckEpisodes(() => this.#store.withObservationRows(() => {
        const items = this.#store.listItems();
        return [...[...this.#linkedPrs(items).values()].map(({ ref }) => ref), ...items.flatMap(({ projectRef }) => [
          ...this.#unfinishedPulls(projectRef).values(),
          ...[...this.#mergeGroups(projectRef).values()].map(({ prRef }) => ({ ref: prRef })),
        ].map(({ ref }) => ref))];
      }));
      if (pruned.kind === "busy") this.#diagnostics("Tracked work: PR check cleanup is waiting for the store.");
    } catch (error) {
      this.#diagnostics(error);
    }
  }

  #statusOf(): (ref: ExternalRef) => string | undefined {
    return (ref) => confirmedPrStatus(this.#store.readObservation(ref, { role: "pr-status" }))?.snapshot.state;
  }

  /**
   * The pull requests the board has open for one project: an unfinished ticket's counts until it is read as merged or
   * closed, a finished one's only when it was read as open.
   */
  #openPullRequests(item: TrackedItem, statusOf: (ref: ExternalRef) => string | undefined): ExternalRef[] {
    const open: ExternalRef[] = [];
    open.push(...[...this.#linkedPrs([item]).values()].map(({ ref }) => ref).filter((ref) => (statusOf(ref) ?? "open") === "open"));
    for (const { prRef, scopes } of this.#mergeGroups(item.projectRef).values()) {
      const states = scopes.flatMap((scope) => {
        const row = this.#store.readObservation(prRef, scope);
        if (!("latest" in row) || row.confirmed?.outcome !== "read") return [];
        // Dropping an archived one would leave the older status, which still says open, to decide.
        return [isClosedByArchive(row.confirmed.snapshot) ? "closed" : row.confirmed.snapshot.state];
      });
      // Until the first merge read, the status from when the ticket was unfinished still tells.
      if (states.length === 0 ? statusOf(prRef) === "open" : states.includes("open")) open.push(prRef);
    }
    return open;
  }

  /**
   * What the review store is asked for, read one project per turn of the event loop; nothing once the refresher stops.
   * Tickets are the open ones whose class was read as judgment. Pull requests are those the board has open: an
   * unfinished ticket's counts until it is read as merged or closed, a finished one's only when it was read as open.
   * What the board's recorded steps need comes last, so the limits cut it first.
   */
  async #reviewsToRead(): Promise<ReviewsInput> {
    const statusOf = this.#statusOf();
    const open: ExternalRef[] = [];
    const tickets = new Set<string>();
    for (const item of this.#store.listItems()) {
      await yieldToEventLoop();
      if (this.#shutdown.signal.aborted) return { pullRequests: [], tickets: [] };
      const membership = this.#store.readObservation(item.projectRef, { role: "membership" });
      for (const member of "latest" in membership && membership.confirmed?.outcome === "read" ? membership.confirmed.snapshot.members : []) {
        if (member.presence === "present" && isOpen(member.category) && member.classLabels?.includes("judgment")) tickets.add(member.identifier);
      }
      open.push(...this.#openPullRequests(item, statusOf));
    }
    const asked = new Map(open.map((ref) => [ref.externalId.toLowerCase(), ref]));
    const more = this.#boardReviewsToRead();
    const names = storedRepositoryNames(this.#store);
    const pullOf = (id: string, status?: StoredSnapshot<"pr-status">) => {
      const match = PULL_REQUEST_REF.exec(id);
      if (match === null) return [];
      const { baseBranch, headOid } = status ?? {};
      return [{ repository: names.first(`${match[1]}/${match[2]}`), number: Number(match[3]),
        ...(baseBranch === undefined || headOid === undefined ? {} : { noPanel: { head: headOid, targetBranch: baseBranch } }) }];
    };
    return { tickets: withinLimit([...tickets], more.tickets.filter((key) => !tickets.has(key)), MAX_REVIEWS_TICKETS),
      pullRequests: withinLimit([...asked.values()].flatMap((ref) => pullOf(ref.externalId,
        confirmedPrStatus(this.#store.readObservation(ref, { role: "pr-status" }))?.snapshot)),
      more.pullRequests.filter((id) => !asked.has(id.toLowerCase())).flatMap((id) => pullOf(id)), MAX_REVIEWS_PULL_REQUESTS) };
  }

  /** A board record that cannot be read never holds up the rest of the question. */
  #boardReviewsToRead(): ReturnType<typeof boardReviewsToRead> {
    try {
      return boardReviewsToRead(this.#store, this.#now().getTime(), this.#diagnostics);
    } catch (error) {
      this.#diagnostics(`Tracked work: the reviews of the board's steps were not asked for: ${error instanceof Error ? error.message : String(error)}.`);
      return { tickets: [], pullRequests: [] };
    }
  }

  /**
   * Each read on its own timer, since the status timer stops with the last active project and no read may hold up
   * another. The next wait starts when a read ends, so two of one kind never overlap.
   */
  #armOwnRead(kind: "rounds" | "review-tokens" | "build-tokens", refresh: () => Promise<void>): void {
    if (this.#shutdown.signal.aborted) return;
    this.#ownReadCancels.set(kind, this.#schedule(REVIEWS_INTERVAL_MS, () => void refresh().catch(this.#diagnostics).finally(() => this.#armOwnRead(kind, refresh))));
  }

  /** Armed again when a pass has ended, so two never overlap; `stop` waits for one that runs. */
  #armBoardPass(): void {
    const board = this.#board;
    if (board === undefined || this.#shutdown.signal.aborted) return;
    this.#ownReadCancels.set("board-pass", this.#schedule(BOARD_PASS_INTERVAL_MS, () =>
      this.#spawn(board.pass((connectionId, itemId) => this.#policies.has(connectionId) ? this.policyFor(connectionId, itemId).staleAfterMs : undefined, this.#shutdown.signal).finally(() => this.#armBoardPass()))));
  }

  #armDirectorSweep(): void {
    const sweep = this.#directorSweep;
    if (sweep === undefined || this.#shutdown.signal.aborted) return;
    this.#ownReadCancels.set("director-sweep", this.#schedule(DIRECTOR_SWEEP_INTERVAL_MS, () =>
      this.#spawn(sweep.run(this.#shutdown.signal).finally(() => this.#armDirectorSweep()))));
  }

  /** The merged pull requests of the window, read one project per turn of the event loop; undefined without a GitHub reader or once the refresher stops. */
  async #mergedWindow(): Promise<Readonly<{ evaluatedAt: number; window: MergedWindow }> | undefined> {
    if (this.#merges === undefined) return undefined;
    const items: { item: TrackedItem; evidence: ReturnType<typeof loadItemEvidence> }[] = [];
    for (const item of this.#store.listItems()) {
      await yieldToEventLoop();
      if (this.#shutdown.signal.aborted) return undefined;
      items.push({ item, evidence: loadItemEvidence(this.#store, item) });
    }
    const evaluatedAt = this.#now().getTime();
    return { evaluatedAt, window: mergedInWindow({ items, evaluatedAt, policyFor: (connectionId, itemId) => this.policyFor(connectionId, itemId), ...storedPullReads(this.#store, this.readyTickets()) }) };
  }

  /**
   * Asks the machines about the sessions that built the window's merged pull requests, those without a final answer
   * at most once an hour each. Like the read of the rounds, `stop` does not wait for it.
   */
  async #refreshBuildTokens(sources: BuildTokenSources): Promise<void> {
    const read = await this.#mergedWindow();
    if (read === undefined || read.window.merged.length === 0) return;
    const stored = this.#store.readObservation(BUILD_TOKENS_SUBJECT, { role: "build-tokens" });
    const last = "latest" in stored ? stored.confirmed : null;
    // A ticket's sessions can stand under the key it had before it moved, which its plan may still name.
    const earlier = new Map(this.#registry.connections().map(([connectionId]) => [connectionId,
      Map.groupBy([...this.#store.outsideTickets(connectionId)], ([, { answer }]) => answer?.ticket?.issueId)]));
    const pulls = buildSessionsOf(read.window.merged, ({ issueRef, key }) => [key, ...(earlier.get(issueRef.connectionId)?.get(issueRef.externalId) ?? []).map(([old]) => old)], sources, last?.snapshot ?? null);
    const snapshot = pulls === null ? null : await askBuildSessions(pulls, sources.ask, this.#now, this.#shutdown.signal, this.#diagnostics);
    if (this.#shutdown.signal.aborted) return;
    if (snapshot === null) this.#diagnostics("Tracked work: build tokens of merged pull requests: the session table could not be read.");
    else if ("latest" in stored && stored.latest.outcome === "read" && isDeepStrictEqual(snapshot, last?.snapshot) && read.evaluatedAt - Date.parse(stored.latest.startedAt) < BUILD_TOKENS_INTERVAL_MS) return;
    const readAt = this.#now().toISOString();
    const begun = this.#begin(BUILD_TOKENS_SUBJECT, { role: "build-tokens" }, new Date(read.evaluatedAt).toISOString());
    if (begun.kind === "begun") this.#commit(begun.ticket, snapshot === null ? { outcome: "failed", failure: "session-table-not-read", readAt } : { outcome: "read", snapshot, readAt, sourceChangedAt: null });
  }

  /** Asks what the reviews of the window's merged pull requests took, when that is due. Like the read of the rounds, `stop` does not wait for it. */
  async #refreshReviewTokens(read: HostReviewRead): Promise<void> {
    const found = await this.#mergedWindow();
    if (found === undefined) return;
    const { evaluatedAt, window: { start, merged } } = found;
    const stored = this.#store.readObservation(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" });
    if (!reviewTokensDue(stored, merged, evaluatedAt)) return;
    const asked = { pullRequests: merged.map(({ repository, number }) => ({ repository, number })), since: new Date(start).toISOString() };
    const result = await readReviewTokens(read, asked, "latest" in stored ? stored.confirmed?.snapshot ?? null : null, this.#shutdown.signal, this.#now,
      storedRepositoryNames(this.#store).first);
    if (this.#shutdown.signal.aborted) return;
    const failure = result.outcome === "failed" ? result.failure : result.outcome === "read" ? result.snapshot.failure : undefined;
    if (failure !== undefined) this.#diagnostics(`Tracked work: review tokens of merged pull requests: ${failure}.`);
    const begun = this.#begin(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" }, new Date(evaluatedAt).toISOString());
    if (begun.kind === "begun") this.#commit(begun.ticket, result);
  }

  /** Not among the reads `stop` waits for: an answer after the stop is dropped before the store is touched. */
  async #refreshReviews(read: HostReviewRead, atStart: boolean): Promise<void> {
    // A read that waited its turn may start after the stop has closed the store.
    if (this.#shutdown.signal.aborted) return;
    // Asked even with nothing to ask for: the answer carries the repository links, and an empty list removes them.
    const asked = await this.#reviewsToRead();
    if (this.#shutdown.signal.aborted) return;
    const linksBefore = this.#storedLinks();
    const startedAt = this.#now().toISOString();
    const result = await readReviews(read, asked, this.#now);
    if (this.#shutdown.signal.aborted) return;
    if (result.outcome === "failed") {
      this.#diagnostics(`Tracked work: review rounds and approach checks: ${result.failure}.`);
      // At start the data host is usually not connected yet, so the last answer stands.
      if (atStart) return;
    }
    const begun = this.#begin(REVIEWS_SUBJECT, { role: "reviews" }, startedAt);
    if (begun.kind === "begun") this.#commit(begun.ticket, result);
    this.#onReviewsStored();
    this.#forgetNameFailures(linksBefore, this.#storedLinks());
    // Queued behind the connection's pass, so one connection never has two of these reads at once.
    for (const [connectionId] of this.#registry.connections()) void this.#enqueue(connectionId, () => this.#readTicketRequirements(connectionId));
  }

  #storedLinks(): readonly RepositoryLink[] {
    const row = this.#store.readObservation(REVIEWS_SUBJECT, { role: "reviews" });
    return "latest" in row && row.confirmed?.outcome === "read" ? row.confirmed.snapshot.links ?? [] : [];
  }

  /** A read that failed because of a repository's old name does not keep waiting once the links change. */
  #forgetNameFailures(before: readonly RepositoryLink[], after: readonly RepositoryLink[]): void {
    if (isDeepStrictEqual(before, after)) return;
    const lower = ({ names }: RepositoryLink) => names.map((name) => name.toLowerCase());
    const named = new Set([...before, ...after].flatMap(lower));
    // Whoever has a removed name now must not get a status read for the link, and a merged one is never read again.
    const kept = new Set(after.flatMap(lower));
    const lost = new Set(before.flatMap(lower).filter((name) => !kept.has(name)));
    if (lost.size > 0) this.#dropFiledUnder(lost);
    for (const failures of [this.#mergeFailures, this.#statusTicks]) {
      for (const key of failures.keys()) {
        const [, externalId] = JSON.parse(key) as [string, string];
        if (named.has(externalId.split("#")[0]!.toLowerCase())) failures.delete(key);
      }
    }
  }

  #dropFiledUnder(repositories: ReadonlySet<string>): void {
    const dropped = this.#store.dropFiledUnder(repositories);
    if (dropped.kind === "busy") return this.#diagnostics("Tracked work: what a removed repository name was stored under was not dropped: the store was busy.");
    // The links are due again at once, before any status is asked.
    for (const ticket of dropped.tickets) this.#linkTicks.delete(refKey(ticket));
  }

  #latestTick(): number {
    const now = this.#now().getTime();
    return this.#gridTick = this.#gridTick === undefined ? now : statusSlotAt(this.#gridTick, now);
  }

  #armStatus(): void {
    if (this.#shutdown.signal.aborted || this.#merges === undefined) return;
    if (!this.#store.listItems().some((item) => this.#isActive(item))) {
      this.#tickCancel?.();
      this.#tickCancel = undefined;
      this.#nextStatusRead = undefined;
      this.#statusRead?.abort();
    } else if (this.#tickCancel === undefined) this.#armTick(this.#latestTick() + PR_STATUS_INTERVAL_MS);
  }

  #armTick(scheduledAt: number): void {
    this.#tickCancel = this.#schedule(scheduledAt - this.#now().getTime(), () => {
      const tickAt = statusSlotAt(scheduledAt, this.#now().getTime());
      this.#gridTick = tickAt;
      this.#armTick(tickAt + PR_STATUS_INTERVAL_MS);
      this.#queueStatusRead({ tickAt });
      this.#spawn(this.#sweepLinks(tickAt));
    });
  }

  /** Reads every active item's due links, then asks once for the pull requests they found, unless a newer tick already covers them. */
  async #sweepLinks(tickAt: number): Promise<void> {
    const active = this.#store.listItems().filter((item) => this.#isActive(item));
    const found = await Promise.all(active.map(({ itemId }) => {
      const sweep = this.#linkSweeps.get(itemId) ?? this.#sweepItemLinks(itemId).finally(() => this.#linkSweeps.delete(itemId));
      this.#linkSweeps.set(itemId, sweep);
      return sweep;
    }));
    if (!this.#shutdown.signal.aborted) this.#pruneCheckEpisodes();
    await this.#judgeWaits();
    if (this.#gridTick === tickAt && this.#nextStatusRead === undefined) this.#queueStatusRead({ tickAt, found: new Set(found.flat()) });
  }

  /** Waits for the item's read in flight, then checks the item again, since that read may have ended it. Returns the pull requests its links gained. */
  async #sweepItemLinks(itemId: string): Promise<readonly string[]> {
    for (let running = this.#inFlight.get(itemId); running !== undefined; running = this.#inFlight.get(itemId)) await running.done;
    const item = this.#shutdown.signal.aborted ? undefined : this.#store.item(itemId);
    const driver = item === undefined || !this.#isActive(item) ? undefined : this.#driverOf(item.projectRef.connectionId);
    if (item === undefined || driver === undefined) return [];
    const known = this.#linkedPrs([item]);
    await this.#track(itemId, true, async (signal) => void await this.#readOpenLinks(item, driver, signal, true));
    return this.#shutdown.signal.aborted ? [] : [...this.#linkedPrs([item]).keys()].filter((key) => !known.has(key));
  }

  /** One shared read runs at a time; a tick that arrives while one runs replaces whatever waits. */
  #queueStatusRead(read: StatusRead): void {
    if (this.#shutdown.signal.aborted || this.#tickCancel === undefined) return;
    this.#nextStatusRead = read;
    if (this.#statusRead === undefined) this.#spawn(this.#readQueuedStatuses());
  }

  async #readQueuedStatuses(): Promise<void> {
    try {
      for (let read = this.#nextStatusRead; read !== undefined; read = this.#nextStatusRead) {
        this.#nextStatusRead = undefined;
        this.#statusRead = new AbortController();
        await this.#readSharedStatuses(read, AbortSignal.any([this.#shutdown.signal, this.#statusRead.signal]));
      }
    } finally {
      this.#statusRead = undefined;
    }
  }

  /** One read for each address owner, so no owner uses another's sends. Within an owner, pull requests that failed before go last. */
  async #readSharedStatuses({ tickAt, found }: StatusRead, signal: AbortSignal): Promise<void> {
    const reader = this.#merges;
    if (reader === undefined || signal.aborted) return;
    const failures = (key: string) => this.#statusTicks.get(key)?.failures ?? 0;
    const due = [...this.#linkedPrs(this.#store.listItems().filter((item) => this.#isActive(item)))].filter(([key, { ref }]) => {
      const state = confirmedPrStatus(this.#store.readObservation(ref, { role: "pr-status" }))?.snapshot.state;
      return state !== "merged" && state !== "closed" && this.#statusDue(key, tickAt) && (found === undefined || found.has(key));
    }).sort(([left], [right]) => failures(left) - failures(right));
    const startedAt = this.#now().toISOString();
    const names = storedRepositoryNames(this.#store);
    await Promise.all([...Map.groupBy(due, ([, { ref }]) => ownerOf(ref, names))].map(async ([, asked]) => {
      const { reads } = await reader.readPrStatuses(asked.map(([, { ref }]) => ref), signal);
      if (signal.aborted) return;
      // An item can end or drop the link while the read waits, so each answer goes under an item that links it now.
      const linked = this.#linkedPrs(this.#store.listItems().filter((item) => this.#isActive(item)));
      for (const [key, { ref }] of asked) {
        const [read, link] = [reads.get(key), linked.get(key)];
        if (read !== undefined && link !== undefined) this.#storeStatus(ref, read, { startedAt, itemId: link.itemId, tickAt, confirmAt: tickAt });
      }
    }).map((read) => read.catch(this.#diagnostics)));
    if (due.length > 0) await this.#judgeWaits();
  }

  #statusDue(key: string, at: number): boolean {
    const last = this.#statusTicks.get(key);
    return dueOnTick(at, last?.scheduledAt, Math.min(PR_STATUS_MAX_BACKOFF_MS, PR_STATUS_INTERVAL_MS * 2 ** (last?.failures ?? 0)));
  }

  /** Reads the due links of started and ready tickets, or in a pass only those never read. The `named` ones are always due. */
  async #readOpenLinks(item: TrackedItem, driver: TrackerDriver, signal: AbortSignal, sweep = false, named?: ReadonlySet<string>): Promise<ReadCost> {
    let spent = NO_COST;
    if (this.#quota === undefined || this.#linksBlocked(item)) return spent;
    let refusal: string | null = null;
    const tickAt = this.#latestTick();
    const started = new Set(startedMembers(this.#store.readObservation(item.projectRef, { role: "membership" })).map(refKey));
    const intervalOf = (issue: ExternalRef) => started.has(refKey(issue)) ? OPEN_LINKS_INTERVAL_MS : READY_LINKS_INTERVAL_MS;
    const due = this.#ticketsToRead(item.projectRef).filter((issue) => named?.has(issue.externalId) === true || (dueOnTick(tickAt, this.#linkTicks.get(refKey(issue)), intervalOf(issue))
      && (sweep || this.#linksNeverRead(issue))));
    let names: RepositoryNames | undefined;
    for (let index = 0; index < due.length; index += LIGHT_BATCH) {
      if (signal.aborted) return spent;
      const batch = due.slice(index, index + LIGHT_BATCH);
      const startedAt = this.#now().toISOString();
      const asked = batch.map(({ externalId }) => externalId);
      refusal ??= this.#quota.headroom();
      const reads = refusal === null ? await driver.readLinks(asked, signal) : await yieldToEventLoop(refusedLinks(asked, refusal, startedAt));
      spent = addCost(spent, reads.cost);
      if (signal.aborted) return spent;
      for (const issue of batch) {
        const read = reads.get(issue.externalId);
        const joined = read === undefined ? undefined : await this.#joinNames(issue, names ??= storedRepositoryNames(this.#store), read, signal);
        if (signal.aborted) return spent;
        this.#storeOpenLinks(issue, joined, { startedAt, itemId: item.itemId, tickAt, sent: reads.cost.requests > 0 });
      }
    }
    return spent;
  }

  /**
   * Only a sent answer advances the ticket's tick. A refusal is written once and never over a failed send, so a
   * missing read can be told from "no pull request".
   */
  #storeOpenLinks(issue: ExternalRef, result: RefreshResult<"links"> | undefined, at: Readonly<{ startedAt: string; itemId: string; tickAt: number; sent: boolean }>): void {
    if (result === undefined) return;
    if (result.outcome === "failed" && OPEN_LINKS_REFUSALS.has(result.failure)) {
      const row = this.#store.readObservation(issue, { role: "open-links" });
      if ("latest" in row && row.latest.outcome === "failed") return;
    } else {
      if (!at.sent) return;
      this.#linkTicks.set(refKey(issue), at.tickAt);
      if (result.outcome === "failed") this.#diagnostics(`Tracked work: open links of ${issue.externalId}: ${result.failure}.`);
    }
    const begun = this.#begin(issue, { role: "open-links" }, at.startedAt, at.itemId);
    if (begun.kind === "begun") this.#commit(begun.ticket, result);
  }

  /** A refusal alone does not count, since nothing was sent. */
  #linksNeverRead(issue: ExternalRef): boolean {
    const row = this.#store.readObservation(issue, { role: "open-links" });
    return !("latest" in row) || (row.confirmed === null && OPEN_LINKS_REFUSALS.has(row.latest.failure ?? ""));
  }

  /** Pull requests of unfinished tickets that no tick reads any more: never answered, or last read as open or absent and old enough that no other project's tick covers them. */
  #leftOpenPrs(item: TrackedItem, linked: ReadonlyMap<string, unknown>): [string, Readonly<{ ref: ExternalRef }>][] {
    const left = this.#unfinishedPulls(item.projectRef);
    const never: [string, Readonly<{ ref: ExternalRef }>][] = [];
    const old = [...left].filter(([key, entry]) => {
      if (linked.has(key)) return false;
      const row = this.#store.readObservation(entry.ref, { role: "pr-status" });
      const confirmed = "latest" in row ? row.confirmed : null;
      if (confirmed === null) never.push([key, entry]);
      return confirmed !== null && (confirmed.snapshot?.state ?? "open") === "open" && this.#now().getTime() - Date.parse(confirmed.readAt) > PR_STATUS_MAX_AGE_MS;
    });
    // A shared read in flight may be asking for them now, so they wait for the next pass.
    if (never.length === 0 || this.#statusRead !== undefined) return old;
    const ticked = this.#linkedPrs(this.#store.listItems().filter((other) => this.#isActive(other)));
    return [...old, ...never.filter(([key]) => !ticked.has(key))];
  }

  #unfinishedPulls(projectRef: ExternalRef): Map<string, Readonly<{ ref: ExternalRef }>> {
    const unfinished = presentMembers(this.#store.readObservation(projectRef, { role: "membership" })).filter(({ category }) => category !== "completed");
    return new Map(unfinished.flatMap(({ issueRef }) => openLinksFor(this.#store, issueRef).map(({ prRef }) => [refKey(prRef), { ref: prRef }] as const)));
  }

  /** A pass asks again about its closed pull requests, since one can be reopened, and about the open ones that no tick reads. */
  async #readClosedStatuses(item: TrackedItem, signal: AbortSignal, passAt: number, catchUp = false, pending?: CatchUp): Promise<void> {
    if (this.#merges === undefined || signal.aborted) return;
    const startedAt = this.#now().toISOString();
    const linked = this.#linkedPrs([item]);
    const closed = [...linked].filter(([, { ref }]) => confirmedPrStatus(this.#store.readObservation(ref, { role: "pr-status" }))?.snapshot.state === "closed");
    const completed = catchUp ? [...this.#mergeGroups(item.projectRef)].filter(([, group]) => !this.#finalMerge(group)).map(([key, group]) => [key, { ref: group.prRef }] as const) : [];
    const due = [...new Map([...closed, ...this.#leftOpenPrs(item, linked), ...(catchUp ? linked : []), ...completed])]
      .filter(([key, { ref }]) => !(catchUp && pending?.statuses.has(key)) && confirmedPrStatus(this.#store.readObservation(ref, { role: "pr-status" }))?.snapshot.state !== "merged"
        && (catchUp || !this.#statusTicks.get(key)?.failures || this.#statusDue(key, passAt)));
    if (due.length === 0) return;
    const { reads } = await this.#merges.readPrStatuses(due.map(([, { ref }]) => ref), signal);
    if (signal.aborted) return;
    const progress = catchUp ? pending : undefined;
    for (const [key, { ref }] of due) {
      const read = reads.get(key);
      if (read === undefined) { markCatchUp(progress, "statuses", key, read); continue; }
      // A reopened pull request joins the grid, so the next tick reads it.
      const reopened = read.result.outcome === "read" && read.result.snapshot.state === "open";
      const stored = this.#storeStatus(ref, read, { startedAt, itemId: item.itemId, tickAt: reopened ? this.#latestTick() : passAt });
      markCatchUp(progress, "statuses", key, read, stored);
    }
  }

  /**
   * Reads what the target branches of one connection's open pull requests require, hourly per repository. Tracked
   * under its own key, so a hold or a stop ends it and no other connection's requests delay one.
   */
  #readRequiredChecks(connectionId: string): Promise<void> {
    const reader = this.#merges;
    if (reader === undefined || this.#held.has(connectionId) || this.#shutdown.signal.aborted) return Promise.resolve();
    return this.#track(requiredChecksRead(connectionId), true, (signal) => this.#askRequiredChecks(connectionId, reader, signal));
  }

  async #openNumbersByRepository(connectionId: string): Promise<Map<string, Set<number>>> {
    const open = new Map<string, Set<number>>();
    const statusOf = this.#statusOf();
    for (const item of this.#store.listItems().filter((each) => each.projectRef.connectionId === connectionId)) {
      await yieldToEventLoop();
      for (const ref of this.#openPullRequests(item, statusOf)) {
        const parsed = PULL_REQUEST_REF.exec(ref.externalId);
        if (parsed === null) continue;
        const repository = `${parsed[1]}/${parsed[2]}`.toLowerCase();
        open.set(repository, (open.get(repository) ?? new Set<number>()).add(Number(parsed[3])));
      }
    }
    return open;
  }

  async #askRequiredChecks(connectionId: string, reader: MergePhase, signal: AbortSignal): Promise<void> {
    const open = await this.#openNumbersByRepository(connectionId);
    for (const [repository, numbers] of open) {
      if (signal.aborted) return;
      const now = this.#now().getTime();
      const mark = `${connectionId} ${repository}`;
      if (!dueOnTick(now, this.#requiredChecksAt.get(mark), REQUIRED_CHECKS_INTERVAL_MS)) continue;
      // Set before the read, so an overlapping pass does not ask meanwhile.
      this.#requiredChecksAt.set(mark, now);
      // GitHub answers under a renamed repository's present name; the list stays under the name the links carry.
      const asked = storedRepositoryNames(this.#store).present(repository).toLowerCase();
      const read = await readRequiredChecks(reader, asked, [...numbers], signal);
      if (signal.aborted) return void this.#requiredChecksAt.delete(mark);
      const saved = read === null ? null : this.#store.saveRequiredChecks(repository, read, this.#now().toISOString());
      if (saved?.kind === "busy") this.#diagnostics(`Tracked work: the required checks of ${repository} were not stored: the store was busy.`);
      if (saved === null || saved.kind === "busy") this.#requiredChecksAt.delete(mark);
      else for (const change of saved.changes) this.#diagnostics(`Tracked work: required checks of ${repository}${change}.`);
    }
  }

  /** Stores a sent answer, or an owner's first refusal. Only a stored answer that was sent advances the pull request's tick. */
  #storeStatus(ref: ExternalRef, { result, sent }: StatusAnswer, at: Readonly<{ startedAt: string; itemId: string; tickAt: number; confirmAt?: number }>): boolean {
    const row = this.#store.readObservation(ref, { role: "pr-status" });
    if (!sent && (result.outcome !== "failed" || result.failure !== GITHUB_NO_ACCESS || ("latest" in row && row.latest.failure === GITHUB_NO_ACCESS))) return true;
    if (result.outcome === "failed") this.#diagnostics(`Tracked work: PR status ${ref.externalId}: ${result.failure}.`);
    const begun = this.#begin(ref, { role: "pr-status" }, at.startedAt, at.itemId);
    if (begun.kind !== "begun") return false;
    const stored = this.#commit(begun.ticket, confirmFailure(result, row, at.confirmAt), { checkTick: at.tickAt });
    if (stored === "dropped") return false;
    if (!sent || (stored !== "accepted" && stored !== "snapshot-rejected")) return true;
    const key = refKey(ref);
    const failures = result.outcome === "failed" ? Math.min(PR_STATUS_MAX_FAILURES, (this.#statusTicks.get(key)?.failures ?? 0) + 1) : 0;
    this.#statusTicks.set(key, { scheduledAt: at.tickAt, failures });
    return true;
  }

  /** What the store did with the result; a busy store answers `dropped`, and a schema-rejected snapshot lands as failed and answers `snapshot-rejected`. */
  #commit<Role extends EvidenceRole>(ticket: RefreshTicket<Role>, result: RefreshResult<Role>, options: CommitOptions = {}): Exclude<CommitResult["kind"], "busy"> | "dropped" | "snapshot-rejected" {
    try {
      const settled = this.#settle(ticket, result, options);
      return settled.kind === "busy" ? "dropped" : settled.kind;
    } catch (error) {
      // The store refuses a snapshot its schema rejects; the read still happened, so it lands as failed on the same ticket.
      if (result.outcome !== "read") throw error;
      this.#settle(ticket, { outcome: "failed", failure: "snapshot-rejected", readAt: result.readAt }, options);
      return "snapshot-rejected";
    }
  }

  /** A busy store skips the read with nothing written, so each busy begin is the only trace the read leaves. */
  #begin<Scope extends RefreshScope>(subject: ExternalRef, scope: Scope, startedAt: string, itemId?: string): BeginResult<Scope["role"]> {
    const begun = this.#store.beginRefresh(subject, scope, startedAt, itemId);
    if (begun.kind === "busy") this.#diagnostics(`Tracked work: ${subject.connectionId}/${subject.externalId} ${scope.role}: the store was busy at begin, so the read was skipped.`);
    return begun;
  }

  #settle<Role extends EvidenceRole>(ticket: RefreshTicket<Role>, result: RefreshResult<Role>, options: CommitOptions = {}): CommitResult {
    const committed = this.#store.commitRefresh(ticket, result, options);
    const subject = `${ticket.subject.connectionId}/${ticket.subject.externalId}`;
    if (committed.kind === "busy") this.#diagnostics(`Tracked work: ${subject} ${ticket.role}: the store was busy at commit, so the read was dropped.`);
    if (committed.kind === "accepted" && committed.filled === true) this.#diagnostics(`Tracked work: ${subject} stored its Linear project ID ${options.canonicalProjectId}.`);
    if (committed.kind === "accepted" && "checkError" in committed) {
      this.#diagnostics(`Tracked work: PR check wake write failed for ${subject}: ${String(committed.checkError)}`);
    }
    if (committed.kind === "accepted" && committed.checkEvent !== undefined) {
      const event = committed.checkEvent;
      switch (event.kind) {
        case "wake": this.#logCheckWake(event); break;
        case "restarted":
          this.#diagnostics(`Tracked work: PR checks restarted ${event.address} ${event.head.slice(0, 7)} (episode ${event.episode}).`);
          break;
      }
    }
    return committed;
  }

  #logCheckWake({ address, head, result, waiting }: Extract<Extract<CommitResult, { kind: "accepted" }>["checkEvent"], { kind: "wake" }>): void {
    const pull = parsePullRequestRef(address);
    let agent: string | undefined;
    let reason: string | undefined;
    try {
      const workers = pull === undefined ? undefined : this.#checkWakeAgents?.()?.(pull);
      agent = workers?.agents.length === 1 ? workers.agents[0]?.name : undefined;
      reason = (workers?.agents.length ?? 0) > 1 ? "multiple agents" : workers?.reason;
    } catch (error) {
      reason = error instanceof Error ? `agent lookup failed (${error.name})` : "agent lookup failed";
    }
    const details = ["log only", ...waiting ? ["checks still running after 15 minutes"] : [], ...reason === undefined ? [] : [reason.replace(/[\r\n]+/gu, " ")]];
    this.#diagnostics(`Tracked work: PR check wake ${address} ${head.slice(0, 7)} ${result}, ${agent === undefined ? "no agent" : JSON.stringify(agent)} (${details.join(", ")}).`);
  }
}

type KeelNoticeReaders = Pick<KeelNoticeOptions, "reports" | "fleet" | "director"> & Readonly<{ ready?: Omit<NonNullable<KeelNoticeOptions["ready"]>, "answer"> }>;

function keelNoticesFor(store: TrackedWorkStore | undefined, readers: KeelNoticeReaders | undefined, waits: ReadyWaits | undefined, diagnostics: (message: unknown) => void,
  staleAfterFor: NonNullable<KeelNoticeOptions["staleAfterFor"]>): KeelNotices | undefined {
  if (store === undefined || readers === undefined) return undefined;
  const { ready, ...others } = readers;
  return new KeelNotices({ ...others, store, diagnostics, staleAfterFor,
    ...ready === undefined || waits === undefined ? {} : { ready: { ...ready, answer: (item, staleAfterMs) => waits.answer(item, staleAfterMs) } } });
}

const boardPassesFor = (store: TrackedWorkStore | undefined, readers: BoardPassReaders | undefined, teamKeys: LinearTeamKeys, diagnostics: (message: unknown) => void): BoardPasses | undefined =>
  store === undefined || readers === undefined ? undefined
    : new BoardPasses({ ...readers, store, diagnostics, hasTeam: (connectionId, prefix) => teamKeys.holds(connectionId, prefix) });

function directorSweepFor(store: TrackedWorkStore | undefined, waits: ReadyWaits | undefined, board: BoardPassReaders | undefined,
  readers: DirectorSweepReaders | undefined, teamKeys: LinearTeamKeys, policy: (connectionId: string, itemId?: string) => ConnectionPolicy | undefined,
  diagnostics: (message: unknown) => void): DirectorSweep | undefined {
  if (readers === undefined) return undefined;
  if (store === undefined || waits === undefined || board === undefined) {
    diagnostics("Tracked work director check unavailable: its store or readers did not open.");
    return undefined;
  }
  return new DirectorSweep({ ...readers, store, board, waits, diagnostics, policy, hasTeam: (connectionId, prefix) => teamKeys.holds(connectionId, prefix) });
}

function reportMissingSweep(readers: DirectorSweepReaders | undefined, diagnostics: (message: unknown) => void): void {
  if (readers !== undefined) diagnostics("Tracked work director check unavailable: tracked work is not configured.");
}

/** How long `stop` waits for a vault read still running: the Keychain call's own ceiling. */
const VAULT_STOP_WAIT_MS = 5_000;
/** Delay before asking again a vault that did not answer. */
const DISCOVERY_RETRY_MS = 60_000;
/** How long a start waits to hear of a team made since the last read. */
const TEAM_RECHECK_MS = 3_000;
const LINEAR_WORKSPACE_URL = /^https:\/\/linear\.app\/([^/]+)\//u;

function configuredPullCompliance({ pullDecisions, decisionCompliance, diagnostics, github }: Parameters<typeof startTrackedWork>[0]) {
  return pullDecisions && decisionCompliance && pullDesignDecisionReader({ ...pullDecisions, diagnostics, github, compliance: decisionCompliance });
}
/**
 * Opens the tracked-work store when Linear is configured or a Settings vault exists; a store that cannot open leaves reads off.
 * Config connections are read immediately; the vault is read after startup returns and retried until it responds.
 * `stop` hides the store from the routes, stops webhooks and the refresher, then closes the store and drops the hold.
 */
export async function startTrackedWork(options: Readonly<{
  afterOpen?: (start: () => void) => void;
  catchUpOnStart?: boolean;
  decisionCompliance?: TrackedWorkRefresherOptions["decisionCompliance"];
  decisionNotices?: TrackedWorkRefresherOptions["decisionNotices"];
  pullDecisions?: Pick<Parameters<typeof pullDesignDecisionReader>[0], "decisions" | "cache" | "authors">;
  lifts?: Pick<LiftedStopStore, "list"> | undefined;
  onPullReading?: ((repository: string, number: number, reading: FreshPullReading) => void) | undefined;
  verificationPackets?: Parameters<typeof createReadPullNow>[0]["verificationPackets"];
  config: CairnConfig;
  statePath: string;
  diagnostics: (message: unknown) => void;
  /** The host's one GitHub reader; without it no GitHub read runs and merge state stays not set up. */
  github?: GitHubMergeReader | undefined;
  /** The one Linear ledger, built where the sidecar is composed; Linear counts the hour per user, not per connection. */
  quota: LinearQuota;
  /** The Settings vault of Linear connections, where the platform has one. */
  linearVault?: CredentialVault | undefined;
  /** The vault of Linear webhooks, on the same platforms; read only when the host config has a webhook block. */
  linearWebhookVault?: CredentialVault | undefined;
  schedule?: LeaseScheduler;
  fetchRequest?: typeof fetch;
  /** The fleet, director, questions and pane transport for the notices about tickets; without them none is sent. */
  keelNotices?: KeelNoticeReaders & Readonly<{ onLaneList?: (listener: () => void) => () => void }> | undefined;
  onKeelSource?: ((repository: string) => void) | undefined;
  /** Called once a review answer, with its repository links, is stored. */
  onReviewsStored?: (() => void) | undefined;
  readReviewHistory?: HostReviewRead | undefined;
  buildTokens?: BuildTokenSources | undefined;
  /** What the pass over the board's next steps reads; without it no next step is written down. */
  board?: BoardPassReaders | undefined;
  checkWakeAgents?: BoardPassReaders["agents"];
  directorSweep?: DirectorSweepReaders | undefined;
}>): Promise<Readonly<{ stop: () => Promise<void>; access: TrackedWorkAccess | undefined; linear: LinearConnectionsControl | undefined; teamKeys: () => LinearTeamKeysResponse; lookUpTicket: LookUpTicket; pullCompliance: ReturnType<typeof pullDesignDecisionReader> | undefined; stopLookups: () => void; lacksTeam: (teamKey: string) => Promise<boolean> }>> {
  const { quota, linearVault: vault, diagnostics } = options;
  const pullCompliance = configuredPullCompliance(options);
  const configured = options.config.sidecar.linear?.connections;
  // Configured webhooks still report why they stay off.
  if (configured === undefined && vault === undefined) {
    reportMissingSweep(options.directorSweep, diagnostics);
    let stopped = false;
    let stopWebhooks: (() => Promise<void>) | undefined;
    (options.afterOpen ?? (start => start()))(() => { if (!stopped) stopWebhooks = startWebhooks({ ...options, tracked: () => undefined }); });
    return { pullCompliance, stop: async () => { stopped = true; await stopWebhooks?.(); }, access: undefined, linear: undefined, teamKeys: () => ({ teams: [], incomplete: null }), lookUpTicket: ticketsUnavailable, stopLookups: () => {}, lacksTeam: () => Promise.resolve(false) };
  }
  const connections = configured ?? {};
  const tuning = options.fetchRequest === undefined ? {} : { fetchRequest: options.fetchRequest };
  const { settingsRefreshIntervalSeconds, githubBudgetFloorMs } = settingsPolling(hostInstallMode(options.config) === "local", connections);
  const build = (rows: LinearVaultRows | undefined) => reconcileLinearConnections({
    config: connections, settings: vault === undefined || rows === undefined ? undefined : { vault, rows },
    settingsRefreshIntervalSeconds, quota, tuning,
  });
  let snapshot = build(undefined).snapshot;
  const path = trackedWorkStorePath(options.statePath);
  const attempt = await tryTakeRunLock(trackedWorkHoldPath(path));
  const hold = attempt.kind === "held" ? attempt.lock : undefined;
  let store: TrackedWorkStore | undefined;
  try {
    if (attempt.kind !== "held") throw new Error(describeLockRefusal(attempt));
    const opened = TrackedWorkStore.open(path);
    if (opened.kind !== "opened") throw new Error("the store is busy");
    store = opened.store;
  } catch (error) {
    hold?.release();
    if (Object.keys(connections).length > 0) diagnostics(`Tracked work reads are off: the store at ${path} could not open (${error instanceof Error ? error.message : String(error)}).`);
  }
  const schedule = options.schedule ?? scheduleUnref;
  const intervalMs = () => {
    const intervals = snapshot.registry.connections().map(([, driver]) => driver.refreshIntervalMs);
    return intervals.length === 0 ? settingsRefreshIntervalSeconds * 1000 : Math.min(...intervals);
  };
  options.github?.followRefreshInterval(intervalMs, githubBudgetFloorMs);
  const merges = store === undefined ? undefined : options.github;
  let open = true;
  let settled = vault === undefined;
  let discovering: Promise<void> | undefined;
  let lastFailure: string | undefined;
  let retryCancel: (() => void) | undefined;
  let logged = "";
  // A connection gets its no-send pass whether Remove or a vault reread after a failed write drops it.
  const swap = (next: ReturnType<typeof build>, replaced: readonly string[] = []) => {
    const gone = [...snapshot.policies.keys()].filter((name) => !next.snapshot.policies.has(name));
    snapshot = next.snapshot;
    if (next.diagnostics.join("\n") !== logged) for (const message of next.diagnostics) diagnostics(message);
    logged = next.diagnostics.join("\n");
    webhooks?.connect(snapshot);
    refresher?.reconcile(snapshot.registry, snapshot.policies, replaced);
    return Promise.all(gone.map(async (name) => { await Promise.all([mayStarts.forget(name), freshTicketReads.forget(name), refresher?.passConnection(name)]); }));
  };
  const discover = () => {
    if (settled || discovering !== undefined || !open || vault === undefined) return;
    discovering = readCredentialVault(vault, linearVaultRowsSchema).then((reading) => {
      discovering = undefined;
      if (!open || settled) return;
      if (reading.kind === "rows" || reading.kind === "missing") {
        settle();
        void swap(build(reading.kind === "rows" ? reading.rows : []));
        return;
      }
      if (reading.reason !== lastFailure) diagnostics(`Linear connections from Settings are off: ${reading.reason}.`);
      lastFailure = reading.reason;
      // With no connection armed, no poll would ask again, so the retry has its own timer.
      retryCancel ??= schedule(DISCOVERY_RETRY_MS, () => {
        retryCancel = undefined;
        discover();
      });
    }).catch(diagnostics);
  };
  const settle = () => {
    settled = true;
    retryCancel?.();
    retryCancel = undefined;
  };
  const teamKeys = new LinearTeamKeys(diagnostics);
  const waits: ReadyWaits | undefined = store === undefined || options.keelNotices === undefined ? undefined
    : new ReadyWaits({ store, fleet: options.keelNotices.fleet, diagnostics, hasTeam: (connectionId, prefix) => teamKeys.holds(connectionId, prefix),
      staleAfterFor: (item, scope) => snapshot.policies.has(item.projectRef.connectionId) ? refresher?.policyFor(item.projectRef.connectionId, scope === "connection" ? undefined : item.itemId).staleAfterMs ?? snapshot.policies.get(item.projectRef.connectionId)!.staleAfterMs : undefined });
  const notices = keelNoticesFor(store, options.keelNotices, waits, diagnostics,
    (connectionId, itemId) => refresher?.policyFor(connectionId, itemId).staleAfterMs ?? (snapshot.policies.get(connectionId) ?? unconfigured).staleAfterMs);
  const directorSweep = directorSweepFor(store, waits, options.board, options.directorSweep, teamKeys, (connectionId, itemId) => snapshot.policies.has(connectionId) ? refresher?.policyFor(connectionId, itemId) ?? snapshot.policies.get(connectionId) : undefined, diagnostics);
  const ticketReads = new KeptReads<TicketRead>(LOOKUP_ANSWER_KEPT_MS);
  const mayStarts = new KeptReads<MayStartAnswer>(0);
  const freshTicketReads = new KeptReads<TicketRead>(0);
  const lookups = new AbortController();
  const webhooks = options.linearWebhookVault === undefined || options.config.sidecar.webhooks === undefined ? undefined : new LinearWebhookRegistry({
    vault: options.linearWebhookVault, retryMs: DISCOVERY_RETRY_MS, schedule, diagnostics,
    onLoaded: () => { for (const [connectionId] of snapshot.registry.connections()) refresher?.readWebhook(connectionId, "poll"); },
  }, snapshot);
  const refresher: TrackedWorkRefresher | undefined = store === undefined ? undefined : new TrackedWorkRefresher({ store, decisionCompliance: options.decisionCompliance, decisionNotices: options.decisionNotices, registry: snapshot.registry, policies: snapshot.policies, quota, diagnostics,
    schedule, awaitingConnections: !settled, discover, catchUpOnStart: options.catchUpOnStart, ...(merges === undefined ? {} : { merges }), notices, waits, teamKeys, webhooks, ticketReads, onKeelSource: options.onKeelSource, onReviewsStored: options.onReviewsStored, readReviewHistory: options.readReviewHistory, buildTokens: options.buildTokens, board: boardPassesFor(store, options.board, teamKeys, diagnostics), checkWakeAgents: options.checkWakeAgents, directorSweep });
  let stopLaneLists: (() => void) | undefined;
  const linear: LinearConnectionsControl = {
    configured: connections,
    webhooks,
    configKey: (tokenPath) => keyFileSource(tokenPath)(),
    storedWorkspaces: (name) => new Set((open ? store?.listItems() ?? [] : []).filter((item) => item.projectRef.connectionId === name).flatMap((item) => {
      const project = store!.readObservation(item.projectRef, { role: "project" });
      const url = "confirmed" in project && project.confirmed?.outcome === "read" ? project.confirmed.snapshot.url : "";
      return LINEAR_WORKSPACE_URL.exec(url)?.[1] ?? [];
    })),
    loading: () => !settled,
    async change(prior, next, write) {
      const planned = build(next);
      const kept = new Set(planned.snapshot.policies.keys());
      const removed = [...snapshot.policies.keys()].filter((name) => !kept.has(name));
      const generations = new Map(prior.map((row) => [row.name, row.generation]));
      const replaced = next.filter((row) => kept.has(row.name) && !Object.hasOwn(connections, row.name) && generations.has(row.name) && generations.get(row.name) !== row.generation).map((row) => row.name);
      const retiring = [...removed, ...replaced];
      for (const name of retiring) await Promise.all([refresher?.hold(name), mayStarts.forget(name), freshTicketReads.forget(name)]);
      try {
        await write();
      } catch (error) {
        // A rejected write may still have changed the vault, so it is read again; until that read finishes, another Settings change is refused as still loading.
        settled = false;
        discover();
        throw error;
      } finally {
        for (const name of retiring) {
          refresher?.release(name);
          // A rejected write leaves the connection in place with its keys and webhook state dropped and no pass coming.
          if (settled) continue;
          refresher?.readTeamKeys(name, "poll");
          refresher?.readWebhook(name, "poll");
        }
      }
      await swap(planned, replaced);
    },
  };
  // Until the vault answers, a Settings name is not known yet: the listener binds and its deliveries get 503.
  let stopWebhooks: (() => Promise<void>) | undefined;
  (options.afterOpen ?? (start => start()))(() => {
    if (!open) return;
    stopLaneLists = options.keelNotices?.onLaneList?.(() => refresher?.lanesListed());
    void refresher?.start();
    discover();
    webhooks?.load();
    stopWebhooks = startWebhooks({ ...options, stored: webhooks === undefined ? undefined : { signers: () => webhooks.signers(), loading: () => webhooks.loading || !settled, observe: (headers, status) => webhooks.observe(headers, status) }, onPending: (signals) => refresher?.readSignals(signals), connected: (name) => Object.hasOwn(connections, name) || (settled ? snapshot.policies.has(name) : undefined), tracked: () => (open && store !== undefined ? store.listItems().map((item) => {
    const observation = store.readObservation(item.projectRef, { role: "membership" });
    return { item, members: "confirmed" in observation && observation.confirmed?.outcome === "read" ? observation.confirmed.snapshot.members : [] };
    }) : undefined) });
  });
  const choose = (teamKey: string) => chooseTicketConnection(snapshot.registry.connections(), settled, teamKeys, teamKey);
  const readDecisionStart: NonNullable<TrackedWorkAccess["readDecisionStart"]> = async (key, caller) => {
    const signal = AbortSignal.any([caller, lookups.signal]);
    const team = key.slice(0, key.lastIndexOf("-")), chosen = choose(team);
    const compliance = options.decisionCompliance;
    if (compliance === undefined || !compliance.hasDecisions()) return { kind: "clear" };
    if ("refusal" in chosen) return { kind: "not-read", cause: chosen.refusal };
    const read = await chosen.reader.readTicket(key, signal, "text");
    if (read.kind !== "read" || read.issueId === undefined)
      return { kind: "not-read", cause: "reason" in read ? read.reason : "Ticket text could not be read" };
    const ticket = { connectionId: chosen.scope.holder, issueId: read.issueId, ...read.ticket, description: read.description };
    const result = await compliance.read(ticket, signal);
    return compliance.startResult(ticket, result, () => {
      const latest = choose(team);
      return open && "reader" in latest && latest.reader === chosen.reader;
    });
  };
  const cachedDecisionAdvice = (key: string): string[] => {
    if (!open || store === undefined || options.decisionCompliance === undefined) return [];
    const tickets = new Map<string, { connectionId: string; issueId: string; updatedAt: string }>();
    const add = (connectionId: string, issueId: string, updatedAt: string) => {
      const id = refKey({ connectionId, externalId: issueId });
      if (!tickets.has(id) || updatedAt > tickets.get(id)!.updatedAt) tickets.set(id, { connectionId, issueId, updatedAt });
    };
    for (const { projectRef } of store.listItems()) for (const member of presentMembers(store.readObservation(projectRef, { role: "membership" }))) {
      if (isOpen(member.category) && (member.identifier === key || member.previousIdentifiers?.includes(key)))
        add(member.issueRef.connectionId, member.issueRef.externalId, member.sourceChangedAt);
    }
    for (const connectionId of store.outsideTicketConnections()) {
      const ticket = store.outsideTickets(connectionId).get(key)?.answer?.ticket;
      if (ticket?.updatedAt !== undefined && isOpen(ticket.category)) add(connectionId, ticket.issueId, ticket.updatedAt);
    }
    return tickets.size === 1 ? options.decisionCompliance.cachedAdvice([...tickets.values()][0]!) : [];
  };
  return {
    pullCompliance,
    linear,
    lookUpTicket: createTicketLookUp({ reads: ticketReads, diagnostics, shutdown: refresher?.shutdownSignal, stopping: lookups.signal, choose }),
    stopLookups: () => lookups.abort(),
    // While the vault has not answered, a connection may still arrive.
    lacksTeam: (teamKey) => !settled || refresher === undefined ? Promise.resolve(false)
      : teamKeys.lacks(teamKey, snapshot.registry.connections(), refresher.shutdownSignal, AbortSignal.timeout(TEAM_RECHECK_MS)),
    teamKeys: () => {
      if (refresher === undefined) return { teams: [], incomplete: "unavailable" };
      const { teams, unread } = teamKeys.list(snapshot.registry.connections().map(([connectionId]) => connectionId));
      return { teams, incomplete: !settled ? "loading" : unread ? "unread" : null };
    },
    access: {
      store: () => (open ? store : undefined),
      get connections() { return snapshot.connections; },
      get connectionsUnread() { return !settled; },
      policyFor: (connectionId, itemId) => refresher?.policyFor(connectionId, itemId) ?? snapshot.policies.get(connectionId) ?? unconfigured,
      refreshItem: (itemId) => refresher?.refreshAdded(itemId),
      refreshInitiative: (initiativeId) => refresher?.refreshInitiative(initiativeId),
      cancelItem: (itemId) => refresher?.cancelItem(itemId),
      mergeReader: merges !== undefined,
      ...merges === undefined ? {} : { hasGitHubOwner: () => merges.hasReadyOwner() },
      readPullNow: createReadPullNow({ github: merges, reviews: options.readReviewHistory, store: () => (open ? store : undefined),
        lifts: options.lifts, onReading: options.onPullReading, designDecision: pullCompliance?.read, verificationPackets: options.verificationPackets,
        linkScopesToRead: (project) => refresher?.linkScopesToRead(project) ?? [], ticketReads: freshTicketReads,
        choose, schedule, shutdown: lookups.signal, diagnostics }),
      readRepositoryNames: () => refresher?.readRepositoryNames(),
      linearUpdatesPaused: () => webhooks?.paused() ?? [],
      // A removed connection reads no team; while the vault has not answered, a connection may still arrive.
      readsTeam: (connectionId, teamKey) => settled && !snapshot.policies.has(connectionId) ? false
        : teamKeys.list([connectionId]).unread || teamKeys.holds(connectionId, teamKey),
      boardTeamsRead: (connectionId) => !teamKeys.list([connectionId]).unread,
      boardHasTeam: (connectionId, teamKey) => teamKeys.holds(connectionId, teamKey),
      readyWaits: waits,
      readDecisionStart,
      ...refresher === undefined ? {} : { readyTickets: () => refresher.readyTickets(), mayStart: createMayStart({ store: () => (open ? store : undefined), choose, github: merges, reads: mayStarts, schedule, diagnostics, lifts: options.lifts,
        hasTeam: (connectionId, prefix) => teamKeys.holds(connectionId, prefix), staleAfterMs: (connectionId) => (snapshot.policies.get(connectionId) ?? unconfigured).staleAfterMs,
        decisionStops: options.decisionCompliance?.stops, shutdown: AbortSignal.any([refresher.shutdownSignal, lookups.signal]) }),
        startReasons: createStartReasons({ store: () => (open ? store : undefined), choose, github: merges, diagnostics, cachedDecisionAdvice, decisionStops: options.decisionCompliance?.stops }),
        startPulls: linkedPullsBefore(() => (open ? store : undefined), (connectionId) => {
          const driver = snapshot.registry.driverFor(connectionId);
          return "readLinks" in driver ? driver : undefined;
        }) },
    },
    stop: async () => {
      open = false;
      stopLaneLists?.();
      retryCancel?.();
      // A vault read past the wait finishes alone, and `open` drops what it returns.
      const vaultSettled = new Promise<void>((settle) => {
        const cancel = schedule(VAULT_STOP_WAIT_MS, settle);
        void Promise.all([discovering, webhooks?.stop()]).then(() => { cancel(); settle(); });
      });
      try { await stopWebhooks?.().catch(diagnostics); await vaultSettled; notices?.stop(); await refresher?.stop(); }
      finally { store?.close(); hold?.release(); }
    },
  };
}
