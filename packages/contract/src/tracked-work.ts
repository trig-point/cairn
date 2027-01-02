import { z as zod } from "zod";
import { normalizeRepositoryKey } from "./repository-key.ts";
import { reviewSettingsUsedSchema } from "./review-model-settings.ts";

const SINGLE_LINE = /^[^\r\n]*$/u;
const label = (max: number) => zod.string().trim().min(1).max(max).regex(SINGLE_LINE);
const timestamp = zod.iso.datetime({ offset: true });
const sequence = zod.number().int().positive();
const nonNegative = zod.number().int().nonnegative();
const sourceUrl = zod.url({ protocol: /^https$/u });

/** Path matching modes shared by the risk map and first-review policy rules. */
export const PATH_MATCH_KINDS = ["path", "prefix", "component", "name"] as const;
export type PathMatchKind = (typeof PATH_MATCH_KINDS)[number];

export function isValidPathPattern(match: PathMatchKind, pattern: string): boolean {
  if (pattern !== pattern.trim() || pattern.includes("\\")) return false;
  if (Array.from(pattern).some((character) => character.charCodeAt(0) < 32)) return false;
  if (match === "prefix" && !pattern.endsWith("/")) return false;
  const parts = (match === "prefix" ? pattern.slice(0, -1) : pattern).split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return false;
  return (match !== "component" && match !== "name") || (parts.length === 1 && !/[![\]{}()#]/u.test(pattern));
}

const workflowFilePath = label(200).refine(
  (value) => !/^(?:[/\\]|[A-Za-z]:)/u.test(value) && !value.includes("\\") &&
    !value.split("/").some((segment) => segment === "" || segment === "." || segment === ".."),
  "repo-relative workflow file path",
);

export const firstReviewRequirementSchema = zod.discriminatedUnion("kind", [
  zod.object({ kind: zod.literal("any") }).strict(),
  zod.object({ kind: zod.literal("none") }).strict(),
  zod.object({
    kind: zod.literal("github"),
    workflowFile: workflowFilePath,
    repository: zod.string().refine((value) => normalizeRepositoryKey(value) === value.toLowerCase()).optional(),
    job: label(200).optional(),
    step: label(200).optional(),
  }).strict(),
]);
export const firstReviewRuleSchema = zod.object({
  match: zod.enum(PATH_MATCH_KINDS),
  pattern: zod.string().min(1).max(500),
  requirement: firstReviewRequirementSchema,
}).strict().refine((rule) => isValidPathPattern(rule.match, rule.pattern), { message: "invalid path pattern", path: ["pattern"] });
export const firstReviewSchema = zod.array(firstReviewRuleSchema);
export type FirstReviewRequirement = zod.output<typeof firstReviewRequirementSchema>;
export type FirstReviewRule = zod.output<typeof firstReviewRuleSchema>;
export type FirstReviewParseResult =
  | Readonly<{ status: "absent" }>
  | Readonly<{ status: "valid"; rules: readonly FirstReviewRule[] }>
  | Readonly<{ status: "invalid"; reason: string }>;

/** Parses `firstReview` apart from `postMerge` so a broken `firstReview` never blocks `postMerge`. */
export function parseFirstReviewPolicy(value: unknown): FirstReviewParseResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { status: "invalid", reason: "workflow is not an object" };
  }
  const workflow = value as Record<string, unknown>;
  if (workflow.version !== 1) return { status: "invalid", reason: "unsupported workflow version" };
  if (workflow.firstReview === undefined) return { status: "absent" };
  const parsed = firstReviewSchema.safeParse(workflow.firstReview);
  return parsed.success
    ? { status: "valid", rules: parsed.data }
    : { status: "invalid", reason: parsed.error.issues[0]?.message ?? "invalid firstReview" };
}

export const REPOSITORY_WORKFLOW_PATH = ".cairn/workflow.json";
const REPOSITORY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.+$)[A-Za-z0-9._-]{1,100}$/u;
const workflowStatus = zod.string().trim().min(1, "Enter a status").max(200, "Use 200 characters or fewer").regex(SINGLE_LINE, "Use one line");
export const repositoryWorkflowSchema = zod.object({
  version: zod.literal(1),
  postMerge: zod.object({
    statuses: zod.array(workflowStatus).optional(),
    onMerge: workflowStatus,
    onDeploy: workflowStatus.optional(),
    onVerify: workflowStatus.optional(),
  }).strict().optional(),
});
type RepositoryWorkflow = zod.output<typeof repositoryWorkflowSchema>;
export const postMergeStatusNames = (postMerge: NonNullable<RepositoryWorkflow["postMerge"]>): string[] =>
  [...new Set([...postMerge.statuses ?? [], postMerge.onMerge, ...postMerge.onDeploy === undefined ? [] : [postMerge.onDeploy],
    ...postMerge.onVerify === undefined ? [] : [postMerge.onVerify]])];

/** An opaque source ref; the connection names the configured account, so equal external IDs on two connections differ. */
export const externalRefSchema = zod.object({ connectionId: label(200), externalId: label(500) }).strict();
export type ExternalRef = zod.output<typeof externalRefSchema>;

/** The deploy record has no configured connection, so deploy subjects use this one with the target key as external ID. */
export const DEPLOY_RECORD_CONNECTION_ID = "host-deploy-record";

/** The one subject of the host's review store read, which covers every project's pull requests. */
export const REVIEWS_SUBJECT: ExternalRef = { connectionId: "host-review-history", externalId: "reviews" };
/** The one subject of the read of what the reviews of merged pull requests took, kept apart so neither read can lose the other's answer. */
export const REVIEW_TOKENS_SUBJECT: ExternalRef = { connectionId: "host-review-history", externalId: "review-tokens" };
/** The one subject of what the machines say about the sessions that built the merged pull requests. */
export const BUILD_TOKENS_SUBJECT: ExternalRef = { connectionId: "host-session-tokens", externalId: "build-tokens" };

/** The only V1 done check: every PR linked to the completed members is merged or closed, with at least one merged. */
export const doneCheckSchema = zod.object({ kind: zod.literal("merged-prs") }).strict();
export type DoneCheck = zod.output<typeof doneCheckSchema>;

const wordsSchema = zod.string().trim().min(1).max(4000);
const tierSchema = label(64);

/** The label of the Linear project link that names a project's keel, and the directory its changes live in. */
export const KEEL_LINK_LABEL = "Keel";
export const KEEL_CHANGES_PATH = "openspec/changes";

/**
 * The OpenSpec change that holds a project's keel: a GitHub repository and one change directory name, never a path.
 * `ref` is the branch (it may hold slashes) or commit a Keel link names; none reads the default branch.
 */
export const keelSourceSchema = zod.object({
  repository: zod.string().regex(REPOSITORY_PATTERN),
  changeId: zod.string().max(100).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  ref: zod.string().max(200).regex(/^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/u).optional(),
}).strict();
export type KeelSource = zod.output<typeof keelSourceSchema>;
export const workflowOverrideSchema = zod.discriminatedUnion("kind", [
  zod.object({ kind: zod.literal("statuses"), postMerge: repositoryWorkflowSchema.shape.postMerge.unwrap() }).strict(),
  zod.object({ kind: zod.literal("repository"), repository: zod.string().regex(REPOSITORY_PATTERN, "Use owner/name") }).strict(),
]);
export type WorkflowOverride = zod.output<typeof workflowOverrideSchema>;
export const workflowSettingRecordSchema = zod.object({ current: workflowOverrideSchema.nullable(), previous: workflowOverrideSchema.nullable() }).strict();

/** The longest task number, task title, task text and section title the page carries, so the keel snapshot and the page agree. */
export const KEEL_TASK_NUMBER_MAX = 32;
export const KEEL_TASK_TITLE_MAX = 1000;
export const KEEL_TASK_TEXT_MAX = 8000;
/** A task's title is the start of its text up to this length, so the page sends each row's full text once. */
export const KEEL_TASK_TITLE_CUT = 160;
export const KEEL_SECTION_TITLE_MAX = 500;
/** The longest text a keel task gives for the outside event it waits for. */
export const KEEL_WAITS_FOR_MAX = 200;
export const isTriggerWaitsFor = (value: string): boolean => /^(?:\*\*(?:its[ \t]+)?trigger(?::\*\*|\*\*:)|(?:its[ \t]+)?trigger:)/iu.test(value.trim());
/** A Linear issue key, as a keel task names its ticket. */
export const KEEL_TICKET_KEY = /^[A-Z][A-Z0-9]*-\d+$/u;
/** A ticket key as typed, trimmed and uppercased once; undefined when it is not a Linear issue key. */
export function normalizeTicketKey(raw: string): string | undefined {
  const key = raw.trim().toUpperCase();
  return key.length <= 64 && KEEL_TICKET_KEY.test(key) ? key : undefined;
}

/** A keel source left out keeps the stored one; null clears it. */
const keelSourceInput = keelSourceSchema.nullable().optional();

export const registrationSchema = zod.object({
  projectRef: externalRefSchema,
  words: wordsSchema,
  tier: tierSchema,
  doneCheck: doneCheckSchema,
  keelSource: keelSourceInput,
}).strict();
export type Registration = zod.output<typeof registrationSchema>;

/** A Linear initiative to track: every project under it is tracked as an item of its own, at this tier. */
export const initiativeRegistrationSchema = zod.object({ initiativeRef: externalRefSchema, tier: tierSchema }).strict();
export type InitiativeRegistration = zod.output<typeof initiativeRegistrationSchema>;

/** The operator inputs an update may change; the project ref and every derived field are absent on purpose. */
export const itemPatchSchema = zod.object({
  words: wordsSchema.optional(),
  tier: tierSchema.optional(),
  doneCheck: doneCheckSchema.optional(),
  abandoned: zod.boolean().optional(),
  keelSource: keelSourceInput,
}).strict();
export type ItemPatch = zod.output<typeof itemPatchSchema>;

/**
 * Who added a project or last set its orchestrator. The director's name is the one saved when they were named; a name
 * the page could not show is stored as none.
 */
const directorActorSchema = zod.object({
  kind: zod.literal("director"),
  ref: zod.object({ kind: zod.enum(["cairn", "session"]), node: zod.string().min(1), value: zod.string().min(1) }).strict(),
  name: label(200).nullable().catch(null),
}).strict();
export const trackedActorSchema = zod.discriminatedUnion("kind", [
  zod.object({ kind: zod.literal("operator") }).strict(),
  zod.object({ kind: zod.literal("initiative") }).strict(),
  directorActorSchema,
]);
export type TrackedActor = zod.output<typeof trackedActorSchema>;

/** The first value and the bounds of the board setting's numbers. The limit's upper bound only catches a typing error: it leaves room for every project on the board, so turning the setting up needs no deploy. */
export const BOARD_SETTING_LIMIT = { first: 1, min: 1, max: 50 } as const;
/** The review round from which every further round goes to the operator. The upper bound keeps a typing error from removing the operator's say. */
export const BOARD_SETTING_OPERATOR_FROM_ROUND = { first: 4, min: 1, max: 10 } as const;
export const BOARD_SETTING_FIELDS = ["projects", "limit", "operatorFromRound", "setAt", "setBy"] as const;
export const BOARD_SETTING_REFUSED = `Use a limit of ${BOARD_SETTING_LIMIT.min} to ${BOARD_SETTING_LIMIT.max}, a round of ${BOARD_SETTING_OPERATOR_FROM_ROUND.min} to ${BOARD_SETTING_OPERATOR_FROM_ROUND.max}, and each project once.`;

const boundedNumber = ({ min, max }: Readonly<{ min: number; max: number }>) => zod.number().int().min(min).max(max);
/** A change as the host's own command sends it. Bad values pass, so they get their named refusal after the sender check; an unknown field does not. */
export const boardSettingChangeRequestSchema = zod.object({
  projects: zod.array(zod.string().min(1)),
  limit: zod.number().int(),
  operatorFromRound: zod.number().int(),
}).partial().strict();
export type BoardSettingChangeRequest = zod.output<typeof boardSettingChangeRequestSchema>;
/** What one change may set. A field left out keeps its value. */
export const boardSettingChangeSchema = zod.object({
  projects: zod.array(zod.string().min(1).max(200)).refine((projects) => new Set(projects).size === projects.length, "each project once"),
  limit: boundedNumber(BOARD_SETTING_LIMIT),
  operatorFromRound: boundedNumber(BOARD_SETTING_OPERATOR_FROM_ROUND),
}).partial().strict().refine((change) => Object.values(change).some((value) => value !== undefined), "nothing to change");
/** The host's own connection proves the user account on the host and not a person, so its author is never the operator. */
export const boardSettingAuthorSchema = zod.discriminatedUnion("kind", [directorActorSchema, zod.object({ kind: zod.literal("host-command") }).strict()]);
export type BoardSettingAuthor = zod.output<typeof boardSettingAuthorSchema>;

/** The tracked initiative an item came from, by the host's own ID. Its projects are added and removed as Linear's list changes. */
export type TrackedInitiative = Readonly<{ initiativeId: string; name: string }>;

/**
 * `projectRef.externalId` holds the project's slug, as the pasted URL gives it. `canonicalProjectId` holds Linear's
 * lower-case project UUID, filled by the first accepted project read and null until then; registration and input
 * updates cannot set it, and filling it does not change `version`.
 */
export type TrackedItem = Readonly<Omit<Registration, "keelSource"> & {
  keelSource: KeelSource | null;
  workflowOverride?: WorkflowOverride | null;
  canonicalProjectId: string | null;
  /** Absent for a project tracked on its own. */
  initiative?: TrackedInitiative;
  /** The orchestrator the operator or the director named, a name and never a machine. Absent while none is stored; setting it does not change `version`. */
  orchestratorName?: string;
  /** Absent for a change made before Cairn recorded who made it. */
  addedBy?: TrackedActor;
  /** Kept when the name is cleared. Absent as above, or while nobody has set a name. */
  orchestratorSetBy?: TrackedActor;
  itemId: string;
  abandonment: Readonly<{ recordedAt: string }> | null;
  registeredAt: string;
  version: number;
}>;

export const evidenceRoleSchema = zod.enum(["project", "membership", "links", "merge", "deploy", "keel", "workflow", "workflow-teams", "open-links", "pr-status", "reviews", "review-tokens", "build-tokens"]);
export type EvidenceRole = zod.output<typeof evidenceRoleSchema>;

export const workflowCategorySchema = zod.enum(["triage", "backlog", "unstarted", "started", "completed", "canceled"]);
export type WorkflowCategory = zod.output<typeof workflowCategorySchema>;

export type TransitionKind = "start" | "complete" | "cancel" | "reopen" | "other";

const OPEN_CATEGORIES: ReadonlySet<WorkflowCategory | null> = new Set([null, "triage", "backlog", "unstarted", "started"]);

/**
 * Classifies one workflow move by its categories alone. A move within one category is `other`, and a
 * reopen needs a known terminal category on the way out; moves into review are the reducer's to name.
 */
export function classifyTransition(transition: Readonly<{ fromCategory: WorkflowCategory | null; toCategory: WorkflowCategory }>): TransitionKind {
  const { fromCategory, toCategory } = transition;
  if (fromCategory === toCategory) return "other";
  if (toCategory === "completed") return "complete";
  if (toCategory === "canceled") return "cancel";
  if (!OPEN_CATEGORIES.has(fromCategory)) return "reopen";
  return toCategory === "started" ? "start" : "other";
}

/** State names are absent on transitions stored before they were read, and null when the state no longer resolves. */
const workflowTransitionSchema = zod.object({
  fromStateId: label(200).nullable(),
  fromCategory: workflowCategorySchema.nullable(),
  fromStateName: label(200).nullable().optional(),
  toStateId: label(200),
  toCategory: workflowCategorySchema,
  toStateName: label(200).nullable().optional(),
  changedAt: timestamp,
}).strict();

/** The keel's ticket classes, which are also the Linear class labels. `clerical` is a helper-lane role label, not a class. */
export const TICKET_CLASSES = ["mechanical", "standard", "judgment"] as const;
export const ticketClassSchema = zod.enum(TICKET_CLASSES);
export type TicketClass = zod.output<typeof ticketClassSchema>;
/** One cap for who and why in storage and on the page, sized so the real-size project's summary stays under its cap. */
export const CLASS_CHANGE_ACTOR_MAX = 64;
export const CLASS_CHANGE_REASON_MAX = 400;
/** The page carries a member's latest class changes up to this many, and counts the rest. */
export const CLASS_CHANGES_SHOWN = 20;

const changeAt = { historyId: label(200), changedAt: timestamp };
const swap = { ...changeAt, from: ticketClassSchema, to: ticketClassSchema };

/**
 * One class label swap from Linear's history, with who and why from its matched reclassification comment. `none`
 * is a complete comment read that found no match; it is settled once that read started a day after the change.
 * `not-read` is retried on every read; `truncated` (too many comment pages) is not. `unreadable` is a history row
 * with two or more classes on one side, so it carries only its time.
 */
export const classChangeSchema = zod.discriminatedUnion("record", [
  zod.object({ record: zod.literal("matched"), ...swap, commentId: label(200), actor: label(CLASS_CHANGE_ACTOR_MAX), reason: label(CLASS_CHANGE_REASON_MAX) }).strict(),
  zod.object({ record: zod.literal("none"), ...swap, settled: zod.boolean() }).strict(),
  zod.object({ record: zod.literal("not-read"), ...swap }).strict(),
  zod.object({ record: zod.literal("truncated"), ...swap }).strict(),
  zod.object({ record: zod.literal("unreadable"), ...changeAt }).strict(),
]).refine((change) => change.record === "unreadable" || change.from !== change.to, { message: "a class change names two classes" });
export type ClassChange = zod.output<typeof classChangeSchema>;

const blockingIssueSchema = zod.object({
  issueRef: externalRefSchema,
  identifier: label(200),
  category: workflowCategorySchema,
  stateName: label(200),
}).strict();

const presentMemberShape = {
  issueRef: externalRefSchema,
  presence: zod.literal("present"),
  identifier: label(200),
  /** Keys the issue had before, which plans, lanes and sessions may still use; absent on rows stored before it, which are read again. */
  previousIdentifiers: zod.array(label(200)).optional(),
  title: label(1000),
  url: sourceUrl,
  teamId: label(200),
  workflowStateId: label(200),
  workflowStateName: label(200),
  category: workflowCategorySchema,
  /** Lower is sooner; null when the issue has no priority, so readers never see a vendor's numbering. */
  priorityRank: zod.number().int().nonnegative().nullable(),
  transitions: zod.array(workflowTransitionSchema),
  blockedBy: zod.array(blockingIssueSchema),
  sourceChangedAt: timestamp,
  completedAt: timestamp.nullable(),
  /** The issue's current class labels, sorted; absent on rows stored before class history, which are read again once. */
  classLabels: zod.array(ticketClassSchema).optional(),
  classChanges: zod.array(classChangeSchema).min(1).optional(),
  /** Reclassification comments on the issue whose fence could not be read. */
  classCommentsUnreadable: zod.number().int().positive().optional(),
  /** Words after a leading "Waits for:" or "Trigger:" in the description; null when read with none, absent when not read. */
  descriptionWait: label(KEEL_WAITS_FOR_MAX).nullable().optional(),
  descriptionWaitKind: zod.enum(["wait", "trigger"]).optional(),
};
const absentMemberSchema = zod.object({ issueRef: externalRefSchema, presence: zod.literal("absent") }).strict();

/**
 * History from a member's earlier accepted reads that its current read no longer carries, kept by the host so a read
 * whose history starts later (a cancellation, a deleted state) never erases progress already seen. Never empty.
 */
const retainedHistorySchema = zod.object({ transitions: zod.array(workflowTransitionSchema), completedAt: timestamp.nullable() }).strict()
  .refine((retained) => retained.transitions.length > 0 || retained.completedAt !== null, { message: "retained history is empty" });

/** Where the host first saw a member's completion: the source time plus the membership read that observed it. */
export const completionObservationSchema = zod.object({
  sourceChangedAt: timestamp,
  sequence,
  startedAt: timestamp,
}).strict();
export type CompletionObservation = zod.output<typeof completionObservationSchema>;

/** `addresses` are the ones a renamed repository's pull request was joined or refused under, as the tracker gave them. */
const linkInputSchema = zod.object({ prRef: externalRefSchema, addresses: zod.array(zod.string().min(1)).optional() }).strict();
const storedLinkSchema = zod.object({ prRef: externalRefSchema, linkGeneration: sequence, addresses: zod.array(zod.string().min(1)).optional() }).strict();

const unmergedSnapshot = zod.object({ repositoryRef: externalRefSchema, state: zod.enum(["open", "closed-unmerged", "superseded-unmerged"]) }).strict();
const mergedSnapshot = zod.object({ repositoryRef: externalRefSchema, state: zod.literal("merged"), deliveredRevision: label(200) }).strict();

/** The merge agreement: state, repository and delivered revision. The page's `merge` object is exactly this. */
export const mergeSnapshotSchema = zod.discriminatedUnion("state", [unmergedSnapshot, mergedSnapshot]);

/** The plan's ref does not exist, which says nothing about the file. */
export const KEEL_REF_NOT_FOUND = "keel-ref-not-found";
/** The keel read failure for a change whose tasks.md is not on the default branch yet; it is waiting, not broken. */
export const KEEL_NOT_FOUND = "keel-not-found";

/** A PR read as anything but open is never read again under the same scope, so the read is final. */
export const isFinalMergeSnapshot = (snapshot: Readonly<{ state: "open" | "closed-unmerged" | "superseded-unmerged" | "merged" }>): boolean => snapshot.state !== "open";
/** Closed without a merge, in the words of a merge read or of a status read. */
export const isClosedUnmerged = (state: string | null): boolean => state === "closed" || state === "closed-unmerged" || state === "superseded-unmerged";

const commitId = zod.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
/** Stored beside the agreement and never part of it: the PR title, when GitHub says the PR was opened, and the PR's own last commit, which is null when GitHub gave none. */
/** `archived`: the pull request's repository was archived when an open one was read, so it can never merge. */
const besideMerge = { archived: zod.literal(true).optional(), title: label(1000).optional(), openedAt: timestamp.optional(), headOid: commitId.nullable().optional() };
const storedMergeSchema = zod.discriminatedUnion("state", [unmergedSnapshot.extend(besideMerge), mergedSnapshot.extend(besideMerge)]);

/** Provisional until the host deploy record exists; ancestry is answered by the deploy reader and stored as `contained`. */
const deploySnapshotSchema = zod.object({
  targetKey: label(200),
  coverage: zod.array(zod.object({
    repositoryRef: externalRefSchema,
    deployedRevision: label(200),
    verifiedAt: timestamp,
    contains: zod.array(zod.object({ revision: label(200), contained: zod.boolean() }).strict()),
  }).strict()),
}).strict();

const keelTaskNumber = label(KEEL_TASK_NUMBER_MAX);

/** The facts one tasks.md holds. The plan (waves, state, ready) is not stored: the page derives it from current membership. */
const keelSnapshotSchema = zod.object({
  sections: zod.array(zod.object({ section: nonNegative, title: label(KEEL_SECTION_TITLE_MAX) }).strict()),
  tasks: zod.array(zod.object({
    task: keelTaskNumber,
    section: nonNegative,
    title: label(KEEL_TASK_TITLE_MAX),
    text: label(KEEL_TASK_TEXT_MAX),
    checked: zod.boolean(),
    ticket: zod.string().regex(KEEL_TICKET_KEY).nullable(),
    noPr: zod.enum(["OPS", "SPIKE"]).nullable(),
    dependsOn: zod.array(keelTaskNumber),
    complexity: ticketClassSchema.nullable(),
    /** The outside event the task waits for; absent when unset. */
    waitsFor: label(KEEL_WAITS_FOR_MAX).optional(),
  }).strict()),
  /** The tasks the plan says go first, in order; absent when it names none. */
  next: zod.array(keelTaskNumber).optional(),
}).strict();

/** The project's name and link, plus the OpenSpec change its Keel link names, or that the link does not name one; absent on reads stored before the link was read. */
const projectSnapshotSchema = zod.object({ name: label(500), url: sourceUrl, keelSource: keelSourceSchema.nullable().optional(), keelLinkUnreadable: zod.literal(true).optional() }).strict();

export const prStatusFields = zod.object({
  state: zod.enum(["open", "closed", "merged"]),
  draft: zod.boolean(),
  checks: zod.enum(["pending", "failed", "passed", "none", "unknown"]),
}).strict();
const QUEUE_STEPS = ["waiting", "testing", "blocked", "failed", "outside", "merged"] as const;
export type QueueStep = (typeof QUEUE_STEPS)[number];
export const WAITING_FOR_BATCH_WORD = "waiting for batch";
const prStatusSnapshotSchema = prStatusFields.extend({
  repositoryRef: externalRefSchema,
  headOid: commitId,
  checksActivity: zod.enum(["running", "idle", "unknown"]).optional(),
  wakeResult: zod.enum(["failed", "passed", "none", "unknown"]).optional(),
  queueStep: zod.enum(QUEUE_STEPS).optional(),
  baseBranch: zod.string().min(1).optional(),
  /** Why `checks` was decided without the commit's workflow runs. */
  checksUnread: label(200).optional(),
  archived: zod.literal(true).optional(),
  firstFailureAt: timestamp.optional(),
  openedAt: timestamp.optional(),
  mergedAt: timestamp.optional(),
}).strict();
/** What a review finding can touch, in the order every answer lists them. Words are only ever added: stored rounds and board rows parse strictly. */
export const REVIEW_TOUCHES = ["security", "keys", "money", "concurrency", "data-migration"] as const;
export type ReviewTouch = (typeof REVIEW_TOUCHES)[number];
const NOT_RECORDED = "not-recorded";
/** What the host's count of a commit's stored reviews can say. */
export const REVIEW_COUNT_RESULTS = ["passed", "held", "no-result", "findings-not-recorded", "not-recorded", "not-read"] as const;
export type ReviewCountResult = (typeof REVIEW_COUNT_RESULTS)[number];
/** How a round says each answer of the count. "not-read" is a failed read and never the result of a round. */
export const COUNTED_ROUND_RESULTS = { passed: "SHIP", held: "HOLD", "no-result": "no-result",
  "findings-not-recorded": "findings-not-recorded", "not-recorded": NOT_RECORDED } as const satisfies Readonly<Record<Exclude<ReviewCountResult, "not-read">, string>>;
/** How much of what a count is missing a round carries. */
export const REVIEW_MISSING_LIMITS = { entries: 20, characters: 200 } as const;
/**
 * `at` is when the round's first seat started, or when the round was recorded if no start is known; a correction without
 * a start takes it from the rounds it replaced. `worst` and `touches` describe the open findings of this one round at its
 * commit. A round counted from stored reviews carries its newest run's time and the findings of every round of its commit.
 * They clear nothing by themselves: "none" and an empty list mean checked and nothing found, and a round without a
 * recorded result never clears an earlier one.
 */
const reviewRoundSchema = zod.object({
  number: sequence,
  result: zod.enum(COUNTED_ROUND_RESULTS),
  commit: zod.string().min(1),
  at: timestamp,
  worst: zod.enum(["critical", "high", "medium", "low", "none", NOT_RECORDED]),
  touches: zod.array(zod.enum([...REVIEW_TOUCHES, NOT_RECORDED])),
  /** The reviewers or runs a count without a result still lacks. */
  missing: zod.array(zod.string().min(1).max(REVIEW_MISSING_LIMITS.characters)).max(REVIEW_MISSING_LIMITS.entries).optional(),
  /** Present when counted from a stored review run for the requested target branch; absent without a stored run. */
  targetBranch: zod.string().min(1).optional(),
}).strict();
export type ReviewRound = zod.output<typeof reviewRoundSchema>;
/** A row stored before the open findings were read says so for both. */
const storedReviewRoundSchema = reviewRoundSchema.extend({
  worst: reviewRoundSchema.shape.worst.default(NOT_RECORDED),
  touches: reviewRoundSchema.shape.touches.default([NOT_RECORDED]),
});
/** The word an approach check's seat ends with. */
export const APPROACH_WORDS = ["APPROVE", "APPROVE WITH REQUIREMENTS", "REVISE", "REJECT"] as const;
export const approachNoWordSchema = zod.enum(["unavailable", "no-verdict", "time-limit", "not-run", "left-out-for-author"]);
/** A ticket's last approach check. `approved` counts the asked seats that approved, with requirements or without. */
const approachCheckSchema = zod.object({
  runId: zod.string().min(1),
  result: zod.enum(["approved", "approved-with-requirements", "not-approved"]),
  approved: nonNegative,
  asked: nonNegative,
  at: timestamp,
  modelSettings: reviewSettingsUsedSchema.optional(),
  reviewers: zod.array(zod.object({ seatId: zod.string().min(1), askedModel: zod.string().min(1).optional(),
    askedEffort: zod.string().min(1).optional(), observedModel: zod.string().min(1).optional() }).strict()).optional(),
  missing: zod.array(zod.strictObject({ seatId: zod.string().min(1), noWord: approachNoWordSchema })).optional(),
  /** The seats that approved with requirements; absent when none did, and on reads stored before counts were kept. */
  requirements: zod.array(zod.object({ seatId: zod.string().min(1), count: zod.union([sequence, zod.enum(["not-numbered", "not-recorded"])]) }).strict()).optional(),
}).strict();
export type ApproachCheck = zod.output<typeof approachCheckSchema>;
export const noPanelHeadSchema = zod.object({ head: commitId, targetBranch: zod.string().min(1) }).strict();
const reviewedPullRequest = <Round extends zod.ZodType>(round: Round) =>
  zod.object({ repository: zod.string().min(1), number: sequence, round: round.nullable(),
    noPanel: noPanelHeadSchema.optional() }).strict();
/** A repository under the names it has had: GitHub's number and name now, and the first linked name, under which the host files. */
const repositoryLinkSchema = zod.object({ githubId: sequence, present: zod.string().min(1), first: zod.string().min(1), names: zod.array(zod.string().min(1)) }).strict();
export type RepositoryLink = zod.output<typeof repositoryLinkSchema>;
/** The review store's answer: every pull request and ticket it was asked for, with its last round or check, or null for none. */
const reviewsSnapshotSchema = zod.object({
  pullRequests: zod.array(reviewedPullRequest(reviewRoundSchema)),
  tickets: zod.array(zod.object({ ticket: zod.string().min(1), check: approachCheckSchema.nullable() }).strict()),
  /** Sent also when there are none; absent on answers stored before links were sent. */
  links: zod.array(repositoryLinkSchema).optional(),
}).strict();
/**
 * What the seats of one pull request's review rounds took. `rounds` is null when the store does not know the repository.
 * A count is null when no run has it, never 0. A run is `uncounted` without token counts, and `withoutPool` with counts
 * but no stored pool, so its new input is not known.
 */
export const reviewTokenCountsSchema = zod.object({
  repository: zod.string().min(1),
  number: sequence,
  rounds: nonNegative.nullable(),
  counted: nonNegative,
  uncounted: nonNegative,
  withoutPool: nonNegative,
  newInput: nonNegative.nullable(),
  cachedInput: nonNegative.nullable(),
  output: nonNegative.nullable(),
}).strict();
export type ReviewTokenCounts = zod.output<typeof reviewTokenCountsSchema>;
/** One pull request's rounds that no later record replaced: when each was recorded, the commit it judged, and whether its result was recorded. `startedAt` is absent when no start is known. */
const recordedRoundsSchema = zod.array(zod.object({ recordedAt: timestamp, startedAt: timestamp.optional(), commit: zod.string(), judged: zod.boolean() }).strict());
const reviewTokensSnapshotSchema = zod.object({
  /** `recorded` is absent on answers stored before it was read. */
  pullRequests: zod.array(reviewTokenCountsSchema.extend({ recorded: recordedRoundsSchema.optional() })),
  /** Rounds since the asked time that name no pull request, for each repository of the asked ones. */
  unnamedRounds: zod.array(zod.object({ repository: zod.string().min(1), rounds: nonNegative }).strict()),
  /** Set by the host when a part of the read failed; the pull requests of that part keep their last good answer. */
  failure: label(500).optional(),
}).strict();

/** Why a session has no count, or not all of it. The first five are a machine's own answers. */
export const BUILD_SESSION_GAPS = ["no-reader", "file-missing", "file-unreadable", "no-use", "not-reached", "machine-off", "no-session-id", "seen-once", "partial", "ticket-unknown"] as const;
export type BuildSessionGap = (typeof BUILD_SESSION_GAPS)[number];
/** Tokens of one session on one machine, inside its times on the ticket up to the merge, as [from, to] in epoch milliseconds. */
const buildSessionSchema = zod.object({
  nodeId: zod.string().min(1),
  agentKind: zod.string().nullable(),
  sessionId: zod.string().min(1).nullable(),
  spans: zod.array(zod.tuple([nonNegative, nonNegative])),
  /** The last good answer, which a later failed ask keeps; `gap` then says why the newest one has no count. */
  counts: zod.object({ newInput: nonNegative, cachedInput: nonNegative, output: nonNegative }).strict().nullable(),
  gap: zod.enum(BUILD_SESSION_GAPS).nullable(),
  /** The session also had times whose ticket is not known. They are in no span. */
  unknownTime: zod.boolean(),
  /** Counted in full by a request sent long enough after the last span ended, so it is not asked again for these spans. */
  final: zod.boolean(),
  /** When a request with this session was last sent. */
  askedAt: timestamp.nullable(),
}).strict();
export type BuildSession = zod.output<typeof buildSessionSchema>;
const buildTokensSnapshotSchema = zod.object({
  pullRequests: zod.array(zod.object({ repository: zod.string().min(1), number: sequence, sessions: zod.array(buildSessionSchema) }).strict()),
}).strict();
const openLinksSnapshotSchema = zod.object({ links: zod.array(linkInputSchema) }).strict().superRefine(checkLinks);

/** What a reader hands the store. Completion identity and link generations are the store's to set, so they are absent here. */
export const sourceSnapshotSchemas = {
  project: projectSnapshotSchema,
  membership: zod.object({
    members: zod.array(zod.union([zod.object(presentMemberShape).strict(), absentMemberSchema])),
  }).strict().superRefine(checkMembers),
  links: zod.object({ links: zod.array(linkInputSchema) }).strict().superRefine(checkLinks),
  merge: storedMergeSchema,
  deploy: deploySnapshotSchema,
  keel: keelSnapshotSchema,
  workflow: repositoryWorkflowSchema,
  "workflow-teams": zod.object({ teams: zod.array(zod.object({ id: label(200), name: label(200), states: zod.array(label(200)) }).strict()) }).strict(),
  "open-links": openLinksSnapshotSchema,
  "pr-status": prStatusSnapshotSchema,
  reviews: reviewsSnapshotSchema,
  "review-tokens": reviewTokensSnapshotSchema,
  "build-tokens": buildTokensSnapshotSchema,
} as const;

/** What the store holds and returns: membership members carry their completion observation and retained history, links their generation. */
export const storedSnapshotSchemas = {
  project: sourceSnapshotSchemas.project,
  membership: zod.object({
    members: zod.array(zod.union([
      zod.object({ ...presentMemberShape, completion: completionObservationSchema.nullable(), retainedHistory: retainedHistorySchema.optional() }).strict(),
      absentMemberSchema,
    ])),
  }).strict().superRefine(checkMembers),
  links: zod.object({ links: zod.array(storedLinkSchema) }).strict().superRefine(checkLinks),
  merge: storedMergeSchema,
  deploy: deploySnapshotSchema,
  keel: keelSnapshotSchema,
  workflow: repositoryWorkflowSchema,
  "workflow-teams": sourceSnapshotSchemas["workflow-teams"],
  "open-links": openLinksSnapshotSchema,
  "pr-status": prStatusSnapshotSchema,
  /** A row stored before approach checks were read has no tickets. */
  reviews: reviewsSnapshotSchema.partial({ tickets: true }).extend({ pullRequests: zod.array(reviewedPullRequest(storedReviewRoundSchema)) }),
  "review-tokens": reviewTokensSnapshotSchema,
  "build-tokens": buildTokensSnapshotSchema,
} as const;

export type SourceSnapshot<Role extends EvidenceRole> = zod.output<(typeof sourceSnapshotSchemas)[Role]>;
export type StoredSnapshot<Role extends EvidenceRole> = zod.output<(typeof storedSnapshotSchemas)[Role]>;

type CheckedMember = { issueRef: ExternalRef } & (
  | { presence: "absent" }
  | { presence: "present"; category: WorkflowCategory; completedAt: string | null; completion?: { sourceChangedAt: string } | null }
);

/**
 * A completion time exists exactly for a completed member, and a stored completion observation exactly
 * when it does, stamped with that same time so a reopened and recompleted member cannot keep its old one.
 * Times are compared as instants, as the store compares them, so one instant written two ways matches.
 * Retained history is exempt: its completion time belongs to an earlier read, so a member of any category may hold it.
 */
function checkMembers(snapshot: { members: readonly CheckedMember[] }, context: zod.RefinementCtx): void {
  checkDistinctRefs(snapshot.members.map((member) => member.issueRef), "members", context);
  snapshot.members.forEach((member, index) => {
    if (member.presence === "absent") return;
    const completed = member.completedAt !== null;
    if ((member.category === "completed") !== completed || (member.completion !== undefined && (member.completion !== null) !== completed)) {
      context.addIssue({ code: "custom", message: "completion does not match the member's category", path: ["members", index] });
    }
    if (member.completion && (member.completedAt === null || Date.parse(member.completion.sourceChangedAt) !== Date.parse(member.completedAt))) {
      context.addIssue({ code: "custom", message: "stored completion is from another completion", path: ["members", index] });
    }
  });
}

function checkLinks(snapshot: { links: readonly { prRef: ExternalRef }[] }, context: zod.RefinementCtx): void {
  checkDistinctRefs(snapshot.links.map((link) => link.prRef), "links", context);
}

/** A source page read while items move can repeat an entry; one ref listed twice makes the whole read unusable. */
function checkDistinctRefs(refs: readonly ExternalRef[], field: string, context: zod.RefinementCtx): void {
  const seen = new Set<string>();
  refs.forEach((ref, index) => {
    const key = JSON.stringify([ref.connectionId, ref.externalId]);
    if (seen.has(key)) context.addIssue({ code: "custom", message: "ref listed more than once", path: [field, index] });
    seen.add(key);
  });
}

const deployRevisionSchema = zod.object({ repositoryRef: externalRefSchema, revision: label(200) }).strict();

export const refreshScopeSchema = zod.discriminatedUnion("role", [
  zod.object({ role: zod.literal("project") }).strict(),
  zod.object({ role: zod.literal("membership") }).strict(),
  zod.object({ role: zod.literal("open-links") }).strict(),
  zod.object({ role: zod.literal("pr-status") }).strict(),
  zod.object({ role: zod.literal("reviews") }).strict(),
  zod.object({ role: zod.literal("review-tokens") }).strict(),
  zod.object({ role: zod.literal("build-tokens") }).strict(),
  zod.object({ role: zod.literal("links"), completion: completionObservationSchema }).strict(),
  zod.object({
    role: zod.literal("merge"),
    memberRef: externalRefSchema,
    completion: completionObservationSchema,
    linkGeneration: sequence,
  }).strict(),
  zod.object({ role: zod.literal("keel"), repository: keelSourceSchema.shape.repository, changeId: keelSourceSchema.shape.changeId, ref: keelSourceSchema.shape.ref }).strict(),
  zod.object({ role: zod.literal("workflow"), repository: keelSourceSchema.shape.repository.nullable() }).strict(),
  zod.object({ role: zod.literal("workflow-teams") }).strict(),
  zod.object({
    role: zod.literal("deploy"),
    targetKey: label(200),
    revisions: zod.array(deployRevisionSchema).min(1).superRefine((revisions, context) => {
      const keys = revisions.map(revisionOrderKey);
      if (new Set(keys).size !== keys.length) context.addIssue({ code: "custom", message: "duplicate deploy revision" });
    }),
  }).strict(),
]);
export type RefreshScope = zod.output<typeof refreshScopeSchema>;
export type ScopeFor<Role extends EvidenceRole> = Extract<RefreshScope, { role: Role }>;

function revisionOrderKey(entry: zod.output<typeof deployRevisionSchema>): string {
  return JSON.stringify([entry.repositoryRef.connectionId, entry.repositoryRef.externalId, entry.revision]);
}

/**
 * The one storage key for a refresh scope, used at begin, commit and readback. Parsing fixes object
 * key order to the schema's; deploy revisions are a set, so they are sorted. Throws on an invalid scope.
 */
export function scopeKey(scope: RefreshScope): string {
  const parsed = refreshScopeSchema.parse(scope);
  if (parsed.role !== "deploy") return JSON.stringify(parsed);
  const revisions = [...parsed.revisions].sort((left, right) => compareText(revisionOrderKey(left), revisionOrderKey(right)));
  return JSON.stringify({ ...parsed, revisions });
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** A reader's result for one begun refresh. A partial or unverifiable read is `failed`, never a short `read`. */
export type RefreshResult<Role extends EvidenceRole> =
  | Readonly<{ outcome: "read"; snapshot: SourceSnapshot<Role>; readAt: string; sourceChangedAt: string | null }>
  | Readonly<{ outcome: "absent"; readAt: string; sourceChangedAt: string | null }>
  | Readonly<{ outcome: "failed"; failure: string; readAt: string }>;

type ReadTimes = Readonly<{ sequence: number; startedAt: string; readAt: string; sourceChangedAt: string | null }>;

export type ObservationAttempt = ReadTimes & Readonly<{ outcome: "read" | "absent" | "failed"; failure: string | null }>;
export type ConfirmedResult<Role extends EvidenceRole> = ReadTimes & Readonly<
  { outcome: "read"; snapshot: StoredSnapshot<Role> } | { outcome: "absent"; snapshot: null }
>;
export type GoodResult<Role extends EvidenceRole> = ReadTimes & Readonly<{ snapshot: StoredSnapshot<Role> }>;

/** One scope row of a subject as stored: the latest attempt, the latest confirmed result and the last good read. */
export type Observation<Role extends EvidenceRole> =
  | Readonly<{ outcome: "unread" }>
  | Readonly<{
    scope: ScopeFor<Role>;
    latest: ObservationAttempt;
    confirmed: ConfirmedResult<Role> | null;
    lastGood: GoodResult<Role> | null;
  }>;

/** `lastGood` is null when no read has ever succeeded. */
type FromLastRead<Known> = Known | Readonly<{ state: "not-read" }>
  | Readonly<{ state: "failed"; failure: string; lastGood: Readonly<{ review: Known; ageMs: number }> | null }>;
type KnownReview = Readonly<{ state: "none" }> | Readonly<{ state: "not-needed" }> | Readonly<{ state: "round"; round: ReviewRound; judged: "current-commit" | "other-commit" | "current-commit-unknown" }>;
export type PullRequestReview = FromLastRead<KnownReview>;
export type TicketApproach = FromLastRead<Readonly<{ state: "none" }> | Readonly<{ state: "check"; check: ApproachCheck }>>;

/** What the last good read says through `find`, and whether a later read failed. What that read was not asked for is `not-read`, also while later reads fail. */
function fromLastRead<Known>(evidence: Observation<"reviews">, now: number, find: (snapshot: StoredSnapshot<"reviews">) => Known | undefined): FromLastRead<Known> {
  if (!("latest" in evidence)) return { state: "not-read" };
  const { latest, lastGood } = evidence;
  const failure = latest.outcome === "failed" ? latest.failure ?? "unknown" : null;
  if (lastGood === null) return failure === null ? { state: "not-read" } : { state: "failed", failure, lastGood: null };
  const review = find(lastGood.snapshot);
  if (review === undefined) return { state: "not-read" };
  return failure === null ? review : { state: "failed", failure, lastGood: { review, ageMs: Math.max(0, now - Date.parse(lastGood.readAt)) } };
}

/**
 * What the stored review read says about one pull request, for every surface that shows or acts on it. `head` is the
 * confirmed head commit, or null when none is known.
 */
export function pullRequestReview(evidence: Observation<"reviews">, pullRequest: Readonly<{ repository: string; number: number }>, head: string | null, now: number, baseBranch?: string): PullRequestReview {
  const repository = pullRequest.repository.toLowerCase();
  return fromLastRead<KnownReview>(evidence, now, ({ pullRequests }) => {
    const entry = pullRequests.find((asked) => asked.number === pullRequest.number && asked.repository.toLowerCase() === repository);
    if (entry === undefined) return undefined;
    const { round, noPanel } = entry;
    if (noPanel !== undefined && noPanel.head === head && noPanel.targetBranch === baseBranch && round?.commit !== head) {
      return { state: "not-needed" };
    }
    return round === null ? { state: "none" }
      : { state: "round", round, judged: head === null ? "current-commit-unknown" : round.commit === head ? "current-commit" : "other-commit" };
  });
}

/** What the stored review read says about one ticket's last approach check. A ticket whose class was not read as judgment was not asked for, so it is `not-read`, never `none`. */
export function ticketApproach(evidence: Observation<"reviews">, ticket: string, now: number): TicketApproach {
  return fromLastRead(evidence, now, ({ tickets }) => {
    const entry = tickets?.find((asked) => asked.ticket === ticket);
    if (entry === undefined) return undefined;
    return entry.check === null ? { state: "none" as const } : { state: "check" as const, check: entry.check };
  });
}

/** Board states. Missing is a confirmed absence; Not read yet means a required project or membership read was never confirmed. */
export const TRACKED_STATES = ["abandoned", "not-started", "in-progress", "in-review", "done", "missing", "not-read-yet"] as const;
export type TrackedState = (typeof TRACKED_STATES)[number];

/** Configured evaluation inputs. `reviewStates` maps a team ID to its review workflow state IDs. */
export type DerivePolicy = Readonly<{
  refreshIntervalMs: Readonly<{ project: number; membership: number }>;
  reviewStates: ReadonlyMap<string, ReadonlySet<string>>;
}>;

/** Evidence the board shows beside the state; codes with refs, so each surface renders its own words. */
export type EvidenceNote =
  | Readonly<{ code: "review-state-not-set"; issueRef: ExternalRef; teamId: string }>
  | Readonly<{ code: "linked-pr-missing"; prRef: ExternalRef }>;

/** Why a keel check could not run: its read was never confirmed, confirmed the source gone, failed last, aged out, or trails membership. */
export const KEEL_CHECK_UNAVAILABLE_REASONS = ["unread", "absent", "failed", "stale", "behind-membership"] as const;

/** Every keel note code; a reply to a client below the keel notes protocol leaves these out. */
export const KEEL_NOTE_CODES = ["keel-check-unavailable", "ticket-not-in-keel", "task-without-ticket", "keel-ticket-not-member", "task-state-disagrees", "wait-missing-from-keel", "dependency-disagrees"] as const satisfies readonly KeelNote["code"][];

/**
 * Where a project's keel and its Linear project disagree, in the EvidenceNote shape. Tasks are keel task numbers and
 * `ticket` and `blocker` are Linear identifiers. `dependency-disagrees` is a blocking link that only Linear has;
 * `planHasReverse` says whether the plan orders the two tickets the other way or not at all.
 */
export type KeelNote =
  | Readonly<{ code: "keel-check-unavailable"; read: "keel" | "membership"; reason: (typeof KEEL_CHECK_UNAVAILABLE_REASONS)[number]; failure: string | null }>
  | Readonly<{ code: "ticket-not-in-keel"; issueRef: ExternalRef }>
  | Readonly<{ code: "task-without-ticket"; task: string }>
  | Readonly<{ code: "keel-ticket-not-member"; task: string; ticket: string }>
  | Readonly<{ code: "task-state-disagrees"; task: string; issueRef: ExternalRef; checked: boolean }>
  | Readonly<{ code: "wait-missing-from-keel"; task: string; issueRef: ExternalRef; ticket: string; trigger?: true }>
  | Readonly<{ code: "dependency-disagrees"; task: string; ticket: string; blocker: string; planHasReverse: boolean }>;

/** A read the item needs. `inconsistent` means current rows exist but contradict each other. */
export type RefreshRequest = Readonly<{
  role: EvidenceRole;
  subject: ExternalRef;
  scope: RefreshScope;
  reason: "unread" | "stale" | "failed" | "inconsistent";
}>;

export type DerivedResult = Readonly<{
  itemId: string;
  inputVersion: number;
  evaluatedAt: number;
  state: TrackedState;
  decidedAtStep: 1 | 2 | 3 | 4 | 5;
  notes: readonly EvidenceNote[];
  refreshRequests: readonly RefreshRequest[];
}>;
