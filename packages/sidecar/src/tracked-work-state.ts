import {
  postMergeStatusNames,
  scopeKey,
  type ConfirmedResult,
  type DerivePolicy,
  type DerivedResult,
  type EvidenceNote,
  type EvidenceRole,
  type ExternalRef,
  type KeelSource,
  type Observation,
  type RefreshRequest,
  type ScopeFor,
  type StoredSnapshot,
  type TrackedItem,
  type TrackedState,
  type WorkflowCategory,
} from "@cairn/contract/tracked-work";
import type { ProjectDetail } from "@cairn/contract/tracked-work-page";
import { issueKeyOf, refKey, requestKey, type IssueKey } from "./tracked-work-keys.ts";
import type { StoredObservation } from "./tracked-work-store.ts";

export { refKey, requestKey };

type MergeMoveState = Readonly<{ id: string; category: WorkflowCategory }>;
type MergeMoveChange = Readonly<{ toStateId: string | null; at: number; sourceActor: Readonly<{ type: string; subType: string | null }> | null }>;
export function decideMergeMove(
  state: MergeMoveState, history: readonly MergeMoveChange[], mergedAt: number, targetId: string | undefined, expired = false, sentAt?: number,
): "target" | "left" | "pending" | "cannot-tell" | Readonly<{ kind: "write" | "target"; at: number }> {
  const [latest, previous] = history.filter(({ toStateId }) => toStateId !== null).sort((left, right) => right.at - left.at);
  if (latest?.at === undefined || latest.at === previous?.at || latest.toStateId !== state.id) return expired ? "cannot-tell" : "pending";
  if (latest.at < mergedAt && !expired) return "pending";
  if (state.id === targetId) return sentAt !== undefined && latest.at > sentAt ? { kind: "target", at: latest.at } : expired ? "target" : "pending";
  return latest.at >= mergedAt && state.category === "completed" && latest.sourceActor?.type === "integration" && latest.sourceActor.subType === "github"
    ? { kind: "write", at: latest.at } : "left";
}

/** The item's keel source: the stored one where an operator set it, otherwise the Keel link on the newest confirmed project read. */
export function keelSourceOf(item: TrackedItem, project: ConfirmedResult<"project"> | null): KeelSource | null {
  return item.keelSource ?? (project?.outcome === "read" ? project.snapshot.keelSource ?? null : null);
}

export function workflowRepository(item: TrackedItem, project: ConfirmedResult<"project"> | null, fallback?: string | null): string | null | undefined {
  return item.workflowOverride?.kind === "repository" ? item.workflowOverride.repository : keelSourceOf(item, project)?.repository ?? fallback;
}

function workflowRead(rows: readonly StoredObservation<"workflow">[], repository: string | null | undefined, repositories: readonly string[]) {
  const latest = rows.find((row) => repository === undefined ? row.scope.repository !== null || row.latest.outcome !== "absent"
    : repository === null ? row.scope.repository === null : row.scope.repository?.toLowerCase() === repository.toLowerCase());
  const workflow = latest?.latest.failure === "workflow-multiple-repositories" ? rows.find((row) => row.confirmed?.outcome === "read"
    && ((repository === undefined && repositories.length === 0) || row.scope.repository === null || repositories.includes(row.scope.repository.toLowerCase()))) : latest;
  return { latest, workflow };
}

/** The Keel link does not name a change and no stored source overrides it. */
export function keelLinkUnreadable(item: TrackedItem, project: ConfirmedResult<"project"> | null): boolean {
  return item.keelSource == null && project?.outcome === "read" && project.snapshot.keelLinkUnreadable === true;
}

/** One subject's rows, as `listObservations(role, subject)` returns them. */
type SubjectRows<Role extends EvidenceRole> = Readonly<{ subject: ExternalRef; rows: readonly StoredObservation<Role>[] }>;

/**
 * Every stored row the item can reach. The loader follows member refs from the latest confirmed membership and PR refs
 * from confirmed link rows; subjects with no rows may be left out.
 */
export type ItemEvidence = Readonly<{
  project: readonly StoredObservation<"project">[];
  membership: readonly StoredObservation<"membership">[];
  links: readonly SubjectRows<"links">[];
  merges: readonly SubjectRows<"merge">[];
  /** The item's keel reads, every scope; none when it has no keel source or none was read. */
  keel?: readonly StoredObservation<"keel">[];
  workflow?: readonly StoredObservation<"workflow">[];
  workflowRepositories?: readonly string[];
  clearedWorkflowRepository?: boolean;
  workflowTeams?: readonly StoredObservation<"workflow-teams">[];
  ticketMoveProblems?: NonNullable<ProjectDetail["failedReads"]>;
  releaseProblem?: string | null;
}>;

export function resolvePostMerge(item: TrackedItem, evidence: Pick<ItemEvidence, "project" | "workflow" | "workflowRepositories" | "clearedWorkflowRepository">) {
  const repositories = evidence.workflowRepositories ?? [];
  const inferred = repositories.length === 0 && evidence.clearedWorkflowRepository !== true ? undefined : repositories.length === 1 ? repositories[0] : null;
  const repository = workflowRepository(item, newestConfirmed(evidence.project), inferred);
  const { latest, workflow } = workflowRead(evidence.workflow ?? [], repository, repositories);
  const own = item.workflowOverride?.kind === "statuses" ? item.workflowOverride.postMerge : undefined;
  const postMerge = own ?? workflow?.confirmed?.snapshot?.postMerge;
  const declared = postMerge === undefined ? [] : postMergeStatusNames(postMerge);
  const final = postMerge?.onVerify ?? postMerge?.onDeploy ?? postMerge?.onMerge;
  const failure = own === undefined ? (latest?.latest.failure === "workflow-multiple-repositories" ? latest : workflow)?.latest.failure ?? null : null;
  return { repository, latest, workflow, postMerge, declared, waiting: declared.filter((name) => name !== final), failure };
}

export const waitsAfterMerge = (member: Pick<Member, "category" | "workflowStateName">, waiting: readonly string[]): boolean =>
  member.category === "completed" && waiting.includes(member.workflowStateName);

export function confirmedPostMerge(
  member: Pick<Member, "category" | "workflowStateName">, workflow: Pick<ReturnType<typeof resolvePostMerge>, "declared" | "waiting">, merged: boolean,
): boolean {
  return merged && (waitsAfterMerge(member, workflow.waiting) || (member.category === "started" && workflow.declared.includes(member.workflowStateName)));
}

/** `evaluatedAt` is epoch milliseconds from the caller; the reducer reads no clock. */
export type DeriveInput = Readonly<{
  item: TrackedItem;
  evidence: ItemEvidence;
  evaluatedAt: number;
  policy: DerivePolicy;
}>;

type Member = Extract<StoredSnapshot<"membership">["members"][number], { presence: "present" }>;
type Blocked = "unread" | "stale" | "failed";
/** `confirmed` decides state; `request` is set when the latest attempt is unread, stale or failed. */
type Check<Role extends EvidenceRole> = Readonly<{ confirmed: ConfirmedResult<Role> | null; request: RefreshRequest | null }>;
type Decision = Readonly<{ state: TrackedState; step: DerivedResult["decidedAtStep"] }>;
type PrVerdict = "pending" | "absent" | "open" | "closed" | "merged";

/**
 * Derives one item's board result from its stored rows. Pure: equal inputs in any order give deep-equal results. Each
 * current scope's latest confirmed result decides the state; latest attempts and the refresh policy decide the requests;
 * notes follow the newest authoritative reads.
 */
export function deriveTrackedWork(input: DeriveInput): DerivedResult {
  const { item, evidence, evaluatedAt, policy } = input;
  const linkRows = bySubject(evidence.links);
  const mergeRows = bySubject(evidence.merges);
  const requests: RefreshRequest[] = [];
  const need = <Role extends EvidenceRole>(subject: ExternalRef, scope: ScopeFor<Role>, rows: readonly StoredObservation<Role>[], intervalMs: number | null): Check<Role> => {
    const found = check(subject, scope, rows, evaluatedAt, intervalMs);
    if (found.request !== null) requests.push(found.request);
    return found;
  };

  const decision = decide();
  return {
    itemId: item.itemId,
    inputVersion: item.version,
    evaluatedAt,
    state: decision.state,
    decidedAtStep: decision.step,
    notes: sortByKey(evidenceNotes(evidence, linkRows, mergeRows), (note) => JSON.stringify(note)),
    refreshRequests: sortByKey(dedupe(requests), requestKey),
  };

  function decide(): Decision {
    if (item.abandonment !== null) return { state: "abandoned", step: 1 };
    const project = need(item.projectRef, { role: "project" }, evidence.project, policy.refreshIntervalMs.project);
    const membership = need(item.projectRef, { role: "membership" }, evidence.membership, policy.refreshIntervalMs.membership);
    const unconfirmed = confirmedStep(2, [project, membership], "not-read-yet");
    if (unconfirmed !== null) return unconfirmed;
    const members = membership.confirmed?.snapshot?.members ?? [];
    if (members.some((member) => member.presence === "absent")) return { state: "missing", step: 2 };
    const present = members.filter((member): member is Member => member.presence === "present");
    const linear = decideLinear(present);
    if (linear !== null) return linear;
    const completed = present.filter((member) => member.category === "completed");
    const delivery = decideDelivery(completed);
    if (delivery.state !== "done") return delivery;
    const { waiting } = resolvePostMerge(item, evidence);
    return completed.some((member) => waitsAfterMerge(member, waiting)) ? { ...delivery, state: "in-progress" } : delivery;
  }

  /** Step 3: Linear states. Null continues with completed members only. */
  function decideLinear(present: readonly Member[]): Decision | null {
    if (present.length === 0) return { state: "not-started", step: 2 };
    const open = present.filter((member) => isOpen(member.category));
    if (open.some((member) => isReviewState(policy, member.teamId, member.workflowStateId, member.workflowStateName))) return { state: "in-review", step: 3 };
    if (open.length > 0) return { state: present.some((member) => hasProgress(member, policy)) ? "in-progress" : "not-started", step: 3 };
    return present.some((member) => member.category === "completed") ? null : { state: "abandoned", step: 3 };
  }

  /** Steps 4 and 5: Done needs every completed member's links confirmed and every linked PR confirmed, none open, one merged. */
  function decideDelivery(completed: readonly Member[]): Decision {
    const links = completed.map((member) => {
      const scope: ScopeFor<"links"> = { role: "links", completion: completionOf(member) };
      return { member, scope, ...need(member.issueRef, scope, linkRows.get(refKey(member.issueRef))?.rows ?? [], null) };
    });
    const linked = confirmedStep(4, links, "in-review");
    if (linked !== null) return linked;

    const scopes = new Map<string, { prRef: ExternalRef; scopes: ScopeFor<"merge">[] }>();
    for (const { member, scope, confirmed } of links) {
      for (const link of confirmed?.snapshot?.links ?? []) {
        const entry = scopes.get(refKey(link.prRef)) ?? { prRef: link.prRef, scopes: [] };
        entry.scopes.push({ role: "merge", memberRef: member.issueRef, completion: scope.completion, linkGeneration: link.linkGeneration });
        scopes.set(refKey(link.prRef), entry);
      }
    }
    if (scopes.size === 0) return { state: "done", step: 4 };
    const verdicts = [...scopes.values()].map(({ prRef, scopes: memberScopes }) => {
      const rows = mergeRows.get(refKey(prRef))?.rows ?? [];
      return prVerdict(memberScopes.map((scope) => ({ scope, ...need(prRef, scope, rows.filter((row) => sameRef(row.scope.memberRef, scope.memberRef)), null) })), prRef);
    });
    if (verdicts.includes("absent")) return { state: "missing", step: 5 };
    // Deploy status (the former step 6) returns from release tags in CAI-5451.
    if (verdicts.every((verdict) => verdict === "closed")) return { state: "in-progress", step: 5 };
    return { state: verdicts.every((verdict) => verdict === "closed" || verdict === "merged") ? "done" : "in-review", step: 5 };
  }

  /**
   * A shared PR needs a confirmed result from each linking member, and those results must agree on presence, repository
   * and delivered revision; disagreement asks every member's scope to be read again.
   */
  function prVerdict(checks: readonly (Check<"merge"> & Readonly<{ scope: ScopeFor<"merge"> }>)[], prRef: ExternalRef): PrVerdict {
    if (checks.some((entry) => entry.confirmed === null)) return "pending";
    if (new Set(checks.map((entry) => mergeIdentity(entry.confirmed))).size > 1) {
      for (const { scope } of checks) requests.push({ role: "merge", subject: prRef, scope, reason: "inconsistent" });
      return "pending";
    }
    const snapshot = checks[0]?.confirmed?.snapshot ?? null;
    if (snapshot === null) return "absent";
    return !isClosedByArchive(snapshot) && (snapshot.state === "open" || snapshot.state === "merged") ? snapshot.state : "closed";
  }
}

/** An open pull request of an archived repository can never merge, so whoever reads the stored state takes it as closed. */
export const isClosedByArchive = (snapshot: Readonly<{ state: string; archived?: true | undefined }> | null): boolean => snapshot?.archived === true && snapshot.state === "open";

/**
 * Notes follow the newest authoritative read of each subject across all its scopes, never the scope that decides
 * state: the newest confirmed membership, each completed member's newest confirmed link read, and each linked PR's
 * newest confirmation from any member.
 */
function evidenceNotes(
  evidence: ItemEvidence,
  linkRows: ReadonlyMap<string, SubjectRows<"links">>,
  mergeRows: ReadonlyMap<string, SubjectRows<"merge">>,
): EvidenceNote[] {
  const members = newestConfirmed(evidence.membership)?.snapshot?.members ?? [];
  const present = members.filter((member): member is Member => member.presence === "present");
  const notes: EvidenceNote[] = [];
  const linkReads = present.filter((member) => member.category === "completed").map((member) => newestConfirmed(linkRows.get(refKey(member.issueRef))?.rows ?? []));
  const prRefs = new Map(linkReads.flatMap((read) => read?.snapshot?.links.map((link) => [refKey(link.prRef), link.prRef] as const) ?? []));
  for (const prRef of prRefs.values()) {
    if (newestConfirmed(mergeRows.get(refKey(prRef))?.rows ?? [])?.outcome === "absent") notes.push({ code: "linked-pr-missing", prRef });
  }
  return notes;
}

/** The last read of a project's tickets succeeded and is within the stale limit. */
export const isCurrentRead = (read: Observation<"membership"> | undefined, now: number, staleAfterMs: number | null): boolean =>
  read !== undefined && "latest" in read && read.latest.outcome === "read" && (staleAfterMs === null || now - Date.parse(read.latest.readAt) <= staleAfterMs);

export function newestConfirmed<Role extends EvidenceRole>(rows: readonly StoredObservation<Role>[]): ConfirmedResult<Role> | null {
  let best: ConfirmedResult<Role> | null = null;
  for (const { confirmed } of rows) {
    if (confirmed !== null && (best === null || confirmed.sequence > best.sequence)) best = confirmed;
  }
  return best;
}

/** A confirmed absence in any required read gives Missing, then any read never confirmed gives `pending`. */
function confirmedStep(step: Decision["step"], required: readonly Check<EvidenceRole>[], pending: TrackedState): Decision | null {
  if (required.some((entry) => entry.confirmed?.outcome === "absent")) return { state: "missing", step };
  return required.some((entry) => entry.confirmed === null) ? { state: pending, step } : null;
}

/** The exact scope's row: its confirmed result, and a request when its latest attempt is unread, stale or failed. */
function check<Role extends EvidenceRole>(
  subject: ExternalRef,
  scope: ScopeFor<Role>,
  rows: readonly StoredObservation<Role>[],
  evaluatedAt: number,
  intervalMs: number | null,
): Check<Role> {
  const key = scopeKey(scope);
  const matching = newest(rows.filter((row) => scopeKey(row.scope) === key));
  const reason = blockedReason(matching, rows.length > 0, evaluatedAt, intervalMs);
  return { confirmed: matching?.confirmed ?? null, request: reason === null ? null : { role: scope.role, subject, scope, reason } };
}

function blockedReason(matching: StoredObservation<EvidenceRole> | null, anyRows: boolean, evaluatedAt: number, intervalMs: number | null): Blocked | null {
  if (matching === null) return anyRows ? "stale" : "unread";
  const { outcome, readAt } = matching.latest;
  if (outcome === "failed") return "failed";
  return intervalMs !== null && evaluatedAt - Date.parse(readAt) > intervalMs ? "stale" : null;
}

function newest<Row extends StoredObservation<EvidenceRole>>(rows: readonly Row[]): Row | null {
  let best: Row | null = null;
  for (const row of rows) {
    if (best === null || row.latest.sequence > best.latest.sequence) best = row;
  }
  return best;
}

function completionOf(member: Member): NonNullable<Member["completion"]> {
  if (member.completion === null) throw new Error("Completed member without a completion observation");
  return member.completion;
}

function mergeIdentity(confirmed: ConfirmedResult<"merge"> | null): string {
  const snapshot = confirmed?.snapshot ?? null;
  if (snapshot === null) return "absent";
  return JSON.stringify([isClosedByArchive(snapshot) ? "closed-by-archive" : snapshot.state, refKey(snapshot.repositoryRef), snapshot.state === "merged" ? snapshot.deliveredRevision : null]);
}

/**
 * If a team has configured review state IDs, only those apply. A team with none configured falls back to Linear's
 * "In Review" name (CAI-5907); a transition stored before its state names were read passes null, so only configured IDs count.
 */
export function isReviewState(policy: DerivePolicy, teamId: string, stateId: string, stateName: string | null): boolean {
  const configured = policy.reviewStates.get(teamId);
  if (configured !== undefined) return configured.has(stateId);
  return stateName?.trim().toLowerCase() === "in review";
}

export function isOpen(category: WorkflowCategory): boolean {
  switch (category) {
    case "completed":
    case "canceled":
      return false;
    case "triage":
    case "backlog":
    case "unstarted":
    case "started":
      return true;
  }
}

/** Starting, review, completing or reopening on either side of a recorded transition counts; truncated history falls back to the current category. */
function hasProgress(member: Member, policy: DerivePolicy): boolean {
  const progressed = (category: WorkflowCategory | null, stateId: string | null, stateName: string | null): boolean =>
    category === "started" || category === "completed" || (stateId !== null && isReviewState(policy, member.teamId, stateId, stateName));
  return progressed(member.category, member.workflowStateId, null)
    || member.transitions.some((transition) => progressed(transition.toCategory, transition.toStateId, transition.toStateName ?? null)
    || progressed(transition.fromCategory, transition.fromStateId, transition.fromStateName ?? null)
    || (transition.fromCategory !== null && !isOpen(transition.fromCategory) && isOpen(transition.toCategory)));
}

function bySubject<Role extends EvidenceRole>(entries: readonly SubjectRows<Role>[]): Map<string, SubjectRows<Role>> {
  const rows = new Map<string, SubjectRows<Role>>();
  for (const entry of entries) {
    const key = refKey(entry.subject);
    rows.set(key, { subject: entry.subject, rows: [...(rows.get(key)?.rows ?? []), ...entry.rows] });
  }
  return rows;
}

function sameRef(left: ExternalRef, right: ExternalRef): boolean {
  return left.connectionId === right.connectionId && left.externalId === right.externalId;
}

function dedupe(requests: readonly RefreshRequest[]): RefreshRequest[] {
  return [...new Map(requests.map((request) => [requestKey(request), request])).values()];
}

function sortByKey<Value>(values: readonly Value[], key: (value: Value) => string): Value[] {
  return values.map((value) => [key(value), value] as const)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([, value]) => value);
}

declare const resolved: unique symbol;
/**
 * A task's ticket as the plan writes it (`name`, for texts and for asking about a name nobody resolved) and the `issue` it
 * stands for, which is what readers match by. `key` is for showing and asking; a name without one issue has none.
 */
export type ResolvedTask = Omit<StoredSnapshot<"keel">["tasks"][number], "ticket"> & Readonly<{ name: string | null; issue: ExternalRef | null; key: string | null;
  /** Another task of the plan is the same ticket. `issue` stays, so the plan still names it; no `key`, and no reader matches it. */
  doubled?: true }>;
export { issueKeyOf, type IssueKey };

/** Has no `ticket` field, so a reader that decides by the plan's own name does not compile. Only `resolvePlan` makes one. */
export type ResolvedPlan = Omit<StoredSnapshot<"keel">, "tasks"> & Readonly<{ [resolved]: true; tasks: readonly ResolvedTask[]; unknown: readonly string[] }>;

/** Resolves a plan against the member list its reader matches with. */
export type ResolvePlan = (snapshot: StoredSnapshot<"keel">, listed: readonly Readonly<{ issueRef: ExternalRef; identifier: string }>[] | null) => ResolvedPlan;
