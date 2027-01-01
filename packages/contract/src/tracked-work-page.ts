import { PRODUCT_NAME } from "./config-values.ts";
import { z as zod } from "zod";
import { LINEAR_VAULT_MAX_ROWS, linearConnectionNameSchema } from "./linear-connections.ts";
import {
  CLASS_CHANGE_ACTOR_MAX,
  CLASS_CHANGE_REASON_MAX,
  CLASS_CHANGES_SHOWN,
  externalRefSchema,
  isFinalMergeSnapshot,
  keelSourceSchema,
  KEEL_CHECK_UNAVAILABLE_REASONS,
  KEEL_NOT_FOUND,
  KEEL_SECTION_TITLE_MAX,
  KEEL_TASK_NUMBER_MAX,
  KEEL_TASK_TEXT_MAX,
  KEEL_TASK_TITLE_MAX,
  KEEL_WAITS_FOR_MAX,
  mergeSnapshotSchema,
  prStatusFields,
  registrationSchema,
  BUILD_SESSION_GAPS,
  reviewTokenCountsSchema,
  type BuildSessionGap,
  scopeKey,
  workflowCategorySchema,
  workflowOverrideSchema,
  type EvidenceRole,
  type ExternalRef,
  type Observation,
  type PullRequestReview,
  type RefreshScope,
  type ScopeFor,
} from "./tracked-work.ts";

const SINGLE_LINE = /^[^\r\n]*$/u;
const label = (max: number) => zod.string().trim().min(1).max(max).regex(SINGLE_LINE);
const text = (max: number) => zod.string().trim().min(1).max(max);
const timestamp = zod.iso.datetime({ offset: true });
const count = zod.number().int().nonnegative();
const webLink = zod.url({ protocol: /^https$/u });
const itemIdSchema = label(200);
const taskNumber = label(KEEL_TASK_NUMBER_MAX);

/** The longest read failure a keel note or a failed read carries; the host cuts a longer one to this. */
export const KEEL_NOTE_FAILURE_MAX = 200;
const subjectNote = <Code extends string>(code: Code) => zod.object({ code: zod.literal(code), subject: externalRefSchema }).strict();
/** The keel notes, the same on the page and the summary; a subject is a member's issue ref. */
const keelNoteSchemas = [
  zod.object({
    code: zod.literal("keel-check-unavailable"),
    read: zod.enum(["keel", "membership"]),
    reason: zod.enum(KEEL_CHECK_UNAVAILABLE_REASONS),
    failure: label(KEEL_NOTE_FAILURE_MAX).nullable(),
  }).strict(),
  subjectNote("ticket-not-in-keel"),
  zod.object({ code: zod.literal("task-without-ticket"), task: taskNumber }).strict(),
  zod.object({ code: zod.literal("keel-ticket-not-member"), task: taskNumber, ticket: label(200) }).strict(),
  zod.object({ code: zod.literal("task-state-disagrees"), task: taskNumber, subject: externalRefSchema, checked: zod.boolean() }).strict(),
  zod.object({ code: zod.literal("wait-missing-from-keel"), task: taskNumber, subject: externalRefSchema, ticket: label(200), trigger: zod.literal(true).optional() }).strict(),
  zod.object({ code: zod.literal("dependency-disagrees"), task: taskNumber, ticket: label(200), blocker: label(200), planHasReverse: zod.boolean() }).strict(),
] as const;

/** The largest reply the route sends and the browser accepts, in UTF-8 bytes of the JSON text. */
export const TRACKED_WORK_PAGE_MAX_BYTES = 1.75 * 1024 * 1024;
/** The largest request JSON, in UTF-8 bytes; every valid request fits, even with each character escaped. */
export const TRACKED_WORK_REQUEST_MAX_BYTES = 4096;
/** Caps for the summary and slice replies: the inner JSON and the whole reply frame, both in UTF-8 bytes. */
export const TRACKED_WORK_SUMMARY_MAX_BYTES = 384 * 1024;
export const TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES = 480 * 1024;
export const MAX_RETAINED_CROSS_PROJECT_MEMBERS = 50;
export const TRACKED_WORK_SLICE_MAX_BYTES = 128 * 1024;
export const TRACKED_WORK_SLICE_FRAME_MAX_BYTES = 192 * 1024;
export const TRACKED_WORK_SLICE_MAX_ROWS = 50;
/** The lists a client reads in slices instead of in the summary. */
export const TRACKED_WORK_LISTS = ["completed", "pull-requests"] as const;

/**
 * Page sections that wait on a producer. A section leaves `notSetUp` when its producer's first real read lands.
 * `directors` is listed only on a page scoped to one director, since no item records a director yet.
 */
export const TRACKED_WORK_SECTIONS = ["lanes", "assignments", "asks", "keel", "mirror", "reviewRounds", "merge", "directors"] as const;
export type TrackedWorkSection = (typeof TRACKED_WORK_SECTIONS)[number];

/** Why a machine gives the page no lanes. The only owner of these codes; the page's text for each lives in the web app. */
export const TRACKED_WORK_NOT_REPORTING_REASONS = [
  "offline", "never-connected", "connector-too-old", "roster-not-sent", "roster-stale", "host-not-set-up",
] as const;
export const notReportingReasonSchema = zod.enum(TRACKED_WORK_NOT_REPORTING_REASONS);
export type NotReportingReason = zod.output<typeof notReportingReasonSchema>;

/** Why the host cannot tell whether a ready ticket waits for a lane, in the words the page and the command share. */
export const READY_DOUBT_TEXT = {
  "readiness-not-confirmed": "plan or tickets not up to date",
  "lanes-not-read": "lanes not read",
  "machine-list-not-current": "a machine's lane list is not up to date",
  "last-lane-machine-not-reporting": "its last lane's machine is not reporting",
  "lane-ticket-not-read": "a lane's ticket was not read",
  "host-just-started": `${PRODUCT_NAME} just started`,
  "pull-requests-not-read": "pull requests not read yet",
  "pull-requests-refused": "pull request read limit reached",
  "pull-requests-failed": "pull request read failed",
  "pull-requests-too-old": "pull requests not up to date",
} as const;
export type ReadyDoubt = keyof typeof READY_DOUBT_TEXT;

const readyDoubtSchema = zod.enum(Object.keys(READY_DOUBT_TEXT) as [ReadyDoubt, ...ReadyDoubt[]]);
/**
 * `longestSince` is null while `waiting` is 0. `notConnected` names machines, and is empty unless a ticket waits or cannot be judged.
 * `judged` is a reason when a ticket may be missing from both counts, so two zeros mean that nothing waits only beside "yes".
 */
const readyWaitsSchema = zod.object({ waiting: count, longestSince: timestamp.nullable(), cannotTell: count, notConnected: zod.array(label(200)),
  judged: zod.union([zod.enum(["yes", "no-plan"]), readyDoubtSchema]) }).strict();
export type ReadyWaitsCount = zod.output<typeof readyWaitsSchema>;

const readyTicketFields = { issueRef: externalRefSchema, identifier: label(200), task: taskNumber.nullable() };
/** A ready ticket with nobody on it, or one the host cannot judge. `task` is null when the plan on the page does not name it. */
const readyTicketSchema = zod.union([
  zod.object({ ...readyTicketFields, since: timestamp }).strict(),
  zod.object({ ...readyTicketFields, reason: readyDoubtSchema }).strict(),
]);
export type ReadyTicket = zod.output<typeof readyTicketSchema>;

/** `listed` when the plan's `next` list names the task, else the length of the longest chain of unfinished tasks behind it. */
export type NextWhy = "listed" | number;

/** Why the next step is next, in the words the page and the command share. */
export const nextStepText = (why: NextWhy): string =>
  why === "listed" ? "first in the plan's list" : why === 0 ? "next in the plan" : why === 1 ? "1 task waits behind it" : `${why} tasks wait behind it`;

export const noNextStepText = (none: NonNullable<ProjectDetail["noNextStep"]>): string => none.state === "not-read" ? `${none.ticket === undefined ? "" : `${none.ticket} `}not read`
  : `Nothing ready: ${none.task} waits for${none.event === undefined ? ` ${none.after.join(", ")}` : `: ${none.event}`}`;

export const readyTicketText = (ticket: ReadyTicket, formatTime: (timestamp: string) => string): string =>
  "since" in ticket ? `Ready, no lane, seen since ${formatTime(ticket.since)}` : `Cannot tell if waiting: ${READY_DOUBT_TEXT[ticket.reason]}`;

/** A project's waiting tickets, then those that cannot be judged, one line each; the machines are apart so the command can print them after the tickets. */
export function readyWaitsLines(waits: ReadyWaitsCount | undefined, formatTime: (timestamp: string) => string): Readonly<{ counts: string[]; machines: string[] }> {
  if (waits === undefined) return { counts: [], machines: [] };
  const counts = [
    ...(waits.longestSince === null ? [] : [`${waits.waiting} ready, no lane, oldest seen ${formatTime(waits.longestSince)}`]),
    ...(waits.cannotTell === 0 ? [] : [`Cannot tell if waiting: ${waits.cannotTell} ${waits.cannotTell === 1 ? "ticket" : "tickets"}`]),
  ];
  if (waits.judged !== "yes" && waits.judged !== "no-plan") counts.push(`Cannot tell if ${counts.length === 0 ? "" : "other "}tickets wait: ${READY_DOUBT_TEXT[waits.judged]}`);
  return { counts, machines: waits.notConnected.length === 0 ? [] : [`${waits.notConnected.join(", ")} not connected`] };
}

const FAILED_READ_WORDS = { project: "Project", membership: "Issue list", links: "PR links for", merge: "PR", keel: "Keel", checks: "Checks for" } as const;

/** The line for a read whose latest attempt failed: what was not read, then the reader's reason. */
export const failedReadText = (entry: NonNullable<ProjectDetail["failedReads"]>[number]): string => {
  const { read, subject, failure } = entry;
  if (read === "ticket-move") return `Merge status for ${entry.tickets.join(", ")}: ${failure}`;
  const line = `${subject === null ? FAILED_READ_WORDS[read] : `${FAILED_READ_WORDS[read]} ${subject}`} not read`;
  // Without a reason no try has failed yet.
  return failure === null ? `${line} yet` : `${line}: ${failure}`;
};

const freeLanesSchema = zod.discriminatedUnion("kind", [
  zod.object({ kind: zod.literal("known"), count: zod.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict(),
  zod.object({ kind: zod.literal("unknown") }).strict(),
]);
export type FreeLanes = zod.output<typeof freeLanesSchema>;

const notReportingMachineSchema = zod.object({ machine: label(200), reason: notReportingReasonSchema }).strict();
export type NotReportingMachine = zod.output<typeof notReportingMachineSchema>;

/** An agent's name exactly as Herdr holds it, so it still matches: one line, never blank, never trimmed. */
export const AGENT_NAME_PATTERN = "^(?=[^\\r\\n]*\\S)[^\\r\\n]{1,200}$";
const agentRefSchema = zod.object({ agentId: label(200), name: zod.string().regex(new RegExp(AGENT_NAME_PATTERN, "u")), node: label(200) }).strict();
/** The one bound on a named orchestrator, for the frame, the store, the rail and the picker. */
export const orchestratorNameSchema = agentRefSchema.shape.name;

export const NAMED_ORCHESTRATOR_STATES = ["running", "ambiguous", "unknown", "not-running"] as const;
/**
 * Whether the orchestrator the operator or the director named runs. `unknown` means the fleet could not be read, or a connected machine
 * that may hold it has no current roster; an offline machine's agents count as not running.
 */
const namedOrchestratorSchema = zod.object({
  name: orchestratorNameSchema,
  state: zod.enum(NAMED_ORCHESTRATOR_STATES),
}).strict();
export type NamedOrchestrator = zod.output<typeof namedOrchestratorSchema>;
/** Who made a recorded change, without the director's ref, which the page does not need. */
const pageActorSchema = zod.discriminatedUnion("kind", [
  zod.object({ kind: zod.literal("operator") }).strict(),
  zod.object({ kind: zod.literal("initiative") }).strict(),
  zod.object({ kind: zod.literal("director"), name: label(200).nullable() }).strict(),
]);
export type PageActor = zod.output<typeof pageActorSchema>;
const directorRefSchema = zod.object({ name: label(200), node: label(200) }).strict();

const directorsSchema = zod.discriminatedUnion("scope", [
  zod.object({ scope: zod.literal("all") }).strict(),
  zod.object({ scope: zod.literal("director"), director: directorRefSchema }).strict(),
  zod.object({ scope: zod.literal("unassigned") }).strict(),
]);

export const trackedWorkPageRequestSchema = zod.object({
  directors: directorsSchema,
  /** Null asks for the default selection, the first project in the rail. */
  project: itemIdSchema.nullable(),
}).strict();
export type TrackedWorkPageRequest = zod.output<typeof trackedWorkPageRequestSchema>;

const lastReadAtSchema = timestamp.nullable().optional();

/**
 * One source's standing across the page's current reads. `oldestConfirmedAt` is the oldest confirmation among the
 * reads that are not final (a PR read as merged or closed unmerged is never read again); `failedOrUnread` counts
 * current reads whose latest attempt failed or never ran. A source with failures is stale when any such read is past
 * its limit. A confirmed absence is a confirmation, never a failure. A read refused for access is not counted at all.
 * `lastReadAt` is the newest confirmation from an available source. A failed retry leaves its confirmation in place.
 */
export const sourceStatusSchema = zod.discriminatedUnion("state", [
  zod.object({ state: zod.literal("connected"), oldestConfirmedAt: timestamp, failedOrUnread: zod.literal(0), lastReadAt: lastReadAtSchema }).strict(),
  zod.object({ state: zod.literal("stale"), oldestConfirmedAt: timestamp, failedOrUnread: count, lastReadAt: lastReadAtSchema }).strict(),
  zod.object({ state: zod.literal("partial"), oldestConfirmedAt: timestamp.nullable(), failedOrUnread: zod.number().int().positive(), lastReadAt: lastReadAtSchema }).strict(),
  zod.object({ state: zod.literal("not-read-yet"), oldestConfirmedAt: zod.null(), failedOrUnread: count, lastReadAt: lastReadAtSchema }).strict(),
]);
export type SourceStatus = zod.output<typeof sourceStatusSchema>;

/** The failed-read reason stored for a GitHub read the host has no access for. */
export const GITHUB_NO_ACCESS = "no-access";

/** One status for each source the page relies on. */
const sourceStatusesSchema = zod.object({ linear: sourceStatusSchema, github: sourceStatusSchema }).strict();
export type SourceStatuses = zod.output<typeof sourceStatusesSchema>;
export type PageSource = keyof SourceStatuses;

/** Project status words in precedence order. A project is never in review; review is a row state. */
const statusReason = text(500);
export const projectStatusSchema = zod.discriminatedUnion("word", [
  zod.object({ word: zod.literal("abandoned") }).strict(),
  zod.object({ word: zod.literal("not-read-yet") }).strict(),
  zod.object({ word: zod.literal("missing"), reason: statusReason }).strict(),
  zod.object({ word: zod.literal("done") }).strict(),
  /** No open ticket can move. `notConnected` names the machines whose lanes this read could not see, sorted; absent when there are none. */
  zod.object({ word: zod.literal("blocked"), reason: statusReason, needYou: count.optional(), notConnected: zod.array(notReportingMachineSchema.shape.machine).min(1).optional() }).strict(),
  zod.object({ word: zod.literal("in-progress"), blocked: count, needYou: count }).strict(),
  /** No lane works and no pull request is open, and nothing waits only on a deploy. `reason` says why it is idle. */
  zod.object({ word: zod.literal("idle"), reason: statusReason, blocked: count.optional(), needYou: count.optional(), notConnected: zod.array(notReportingMachineSchema.shape.machine).min(1).optional() }).strict(),
  /** Every open ticket that can no longer be built waits only on its merged pull request reaching deploy or live verification. */
  zod.object({ word: zod.literal("ready-to-deploy"), needYou: count.optional() }).strict(),
  /** `needYou` is present only when a ticket in the project needs the operator. */
  zod.object({ word: zod.literal("not-started"), needYou: count.optional() }).strict(),
]);
export type ProjectStatus = zod.output<typeof projectStatusSchema>;

/** Ticket row states in precedence order. */
export const rowStateSchema = zod.enum(["needs-you", "blocked", "unknown", "in-review", "working", "waiting-on-run", "idle"]);
export type RowState = zod.output<typeof rowStateSchema>;

const stalenessSchema = zod.object({
  status: zod.enum(["fresh", "stale", "tier-not-configured"]),
  anchor: zod.enum(["registration", "progress"]),
  anchorAt: timestamp,
}).strict();

/** One project in the rail. It carries no tickets or keel; those come only with the selected project. */
export const railEntrySchema = zod.object({
  itemId: itemIdSchema,
  words: registrationSchema.shape.words,
  tier: registrationSchema.shape.tier,
  /** Null until a read confirms the project, and once a read confirms it gone. */
  project: zod.object({ name: label(500), url: webLink }).strict().nullable(),
  /** Present when the project is tracked through an initiative; the rail groups such projects under its name. */
  initiative: zod.object({ id: itemIdSchema, name: label(500) }).strict().optional(),
  status: projectStatusSchema,
  /** The named orchestrator while exactly one agent of that name runs; with no name stored, the one leading most of the project's lanes. */
  orchestrator: agentRefSchema.nullable(),
  /** The operator's or the director's choice. Absent while none is stored. */
  namedOrchestrator: namedOrchestratorSchema.optional(),
  lanes: zod.object({ inUse: count, limit: count.nullable(), openSlots: count.nullable() }).strict(),
  /** Order within the tier; null keeps the server's stable order. */
  priority: count.nullable(),
  staleness: stalenessSchema,
  /** The project's ready tickets with nobody on them. Absent when lanes were never set up. */
  readyWaits: readyWaitsSchema.optional(),
}).strict();
export type RailEntry = zod.output<typeof railEntrySchema>;

export const trackedWorkReadyAllSchema = zod.boolean();
export const DIRECTED_CREWS_READ_TIMEOUT_MS = 2_000;
export const unfilteredDirectorRefusalSchema = zod.enum(["not-the-director", "no-director-named", "pane-not-found"]);

export function filterDirectedProjects(rail: readonly RailEntry[], crews: readonly string[]) {
  const names = new Set(crews);
  const projects = rail.filter(entry => entry.namedOrchestrator !== undefined && names.has(entry.namedOrchestrator.name));
  const unassigned = rail.filter(entry => entry.namedOrchestrator === undefined).length;
  return { projects, omitted: { unassigned, assignedToOthers: rail.length - projects.length - unassigned } };
}

const pageSwap = { changedAt: timestamp, from: label(64), to: label(64) };
/**
 * A member's class changes, oldest first: the latest ones up to the cap, how many earlier ones were left out, and how
 * many reclassification comments could not be read. Class names are plain labels so a new class never breaks a tab.
 */
const classChangesSchema = zod.object({
  records: zod.array(zod.discriminatedUnion("record", [
    zod.object({ record: zod.literal("matched"), ...pageSwap, actor: label(CLASS_CHANGE_ACTOR_MAX), reason: label(CLASS_CHANGE_REASON_MAX) }).strict(),
    zod.object({ record: zod.literal("none"), ...pageSwap }).strict(),
    zod.object({ record: zod.literal("not-read"), ...pageSwap }).strict(),
    zod.object({ record: zod.literal("truncated"), ...pageSwap }).strict(),
    zod.object({ record: zod.literal("unreadable"), changedAt: timestamp }).strict(),
  ])).max(CLASS_CHANGES_SHOWN),
  earlier: count,
  unreadableComments: count,
}).strict();
export type PageClassChanges = zod.output<typeof classChangesSchema>;

const ROUND_RESULT_WORDS: Readonly<Record<Extract<PullRequestReview, { state: "round" }>["round"]["result"], string>> = {
  SHIP: "SHIP", HOLD: "HOLD", "no-result": "no result", "findings-not-recorded": "findings not recorded", "not-recorded": "result not recorded",
};

/** The words for a pull request's last review round, on the page and in the command. They hold no age, so a list's revision stays still. */
export function reviewRoundText(review: PullRequestReview): string {
  switch (review.state) {
    case "not-read": return "Not read yet";
    case "none": return "No review yet";
    case "not-needed": return "No review needed";
    case "failed": return review.lastGood === null ? "Could not be read" : `${reviewRoundText(review.lastGood.review)} (could not be read again)`;
    case "round": {
      const { number, result } = review.round;
      const judged = { "current-commit": "", "other-commit": ", not the current commit", "current-commit-unknown": ", current commit unknown" }[review.judged];
      return `Round ${number}: ${ROUND_RESULT_WORDS[result]}${judged}`;
    }
  }
}
/** Present only on an open pull request. */
const reviewRound = label(100).optional();

export const MAX_MEMBER_PULL_REQUESTS = 3;
const memberPullRequestSchema = prStatusFields.extend({
  prRef: externalRefSchema,
  name: label(200),
  url: webLink.nullable(),
  reviewRound,
  /** `#12`, with the repository's name in front when it is not the plan's. Beside `reviewRound` only. */
  shortName: label(120).optional(),
}).strict();

const memberSchema = zod.object({
  issueRef: externalRefSchema,
  identifier: label(200),
  title: label(1000),
  url: webLink,
  workflowStateName: label(200),
  category: workflowCategorySchema,
  priorityRank: count.nullable(),
  postMergeStatus: label(200).optional(),
  /** Pending: a read the stage needs has not confirmed yet. Unknown: a confirmed read left it unreadable. */
  stage: zod.enum(["not-done", "completed-not-merged", "merged", "done-without-pr", "pending", "unknown"]),
  completedAt: timestamp.nullable(),
  pullRequests: zod.array(memberPullRequestSchema).min(1).max(MAX_MEMBER_PULL_REQUESTS).optional(),
  /** Open blockers in input order. A blocker in another project may lack its title, project and link.
   * `projectItemId` names the tracked project holding it; `projectUrl` is an untracked Linear project's address. */
  blockedBy: zod.array(zod.object({
    issueRef: externalRefSchema,
    identifier: label(200),
    category: workflowCategorySchema,
    title: label(1000).nullable(),
    projectName: label(500).nullable(),
    url: webLink.nullable(),
    projectItemId: itemIdSchema.optional(),
    projectUrl: webLink.optional(),
  }).strict()),
  /** Absent when the issue has no class change and no unreadable reclassification comment. */
  classChanges: classChangesSchema.optional(),
  /** The open earlier tasks that hold this ticket in the plan, with their ticket's key when they have one. Absent when there are none. */
  earlierTasks: zod.array(zod.object({ task: taskNumber, ticket: label(200).optional() }).strict()).min(1).optional(),
  /** Set when a different project's keel names this open member. */
  inAnotherKeel: zod.literal(true).optional(),
  keelDrift: zod.literal(true).optional(),
}).strict();
export type PageMember = zod.output<typeof memberSchema>;

/** Why a task reads "Not read", in the words the page and the command show. The only owner of these codes. */
export const KEEL_NOT_READ_WORDS = {
  "never-read": "not read yet",
  "project-not-read": "project not read",
  "named-twice": "two tasks name this ticket",
  "no-connection": "connection doesn't read this team",
  "hourly-limit": "Linear's hourly limit reached",
  failed: "read failed",
  "too-old": "last answer too old",
} as const;
export type KeelNotReadReason = keyof typeof KEEL_NOT_READ_WORDS;
const UNREAD_TICKET_STATES = ["not-read", "not-found"] as const;

const keelTicketSchema = zod.discriminatedUnion("where", [
  memberSchema.pick({ identifier: true }).extend({ where: zod.literal("here") }).strict(),
  memberSchema.pick({ identifier: true, category: true, workflowStateName: true, url: true }).extend({
    where: zod.literal("tracked"), itemId: itemIdSchema, projectName: label(500).nullable(),
  }).strict(),
  /** `url` is the address Linear gave; absent until it has answered. */
  memberSchema.pick({ identifier: true }).extend({ where: zod.literal("external"), url: webLink.optional() }).strict(),
]);

export const taskReleasesDependents = (task: Readonly<{ state: string; releasesDependents?: true | undefined }>): boolean =>
  task.state === "done" || task.releasesDependents === true;

const keelSchema = zod.object({
  sections: zod.array(zod.object({ section: count, title: label(KEEL_SECTION_TITLE_MAX) }).strict()),
  tasks: zod.array(zod.object({
    task: taskNumber,
    section: count,
    wave: zod.number().int().positive(),
    line: label(KEEL_TASK_TEXT_MAX),
    title: label(KEEL_TASK_TITLE_MAX),
    flag: zod.enum(["ops", "spike"]).nullable(),
    complexity: label(64).nullable(),
    dependsOn: zod.array(taskNumber),
    /** `not-found` only when Linear answered that the ticket does not exist; every other unknown ticket is `not-read`. */
    state: zod.enum(["done", "in-flight", "ready", "waiting", ...UNREAD_TICKET_STATES]),
    releasesDependents: zod.literal(true).optional(),
    /** Present exactly on a `not-read` task. */
    notRead: zod.enum(Object.keys(KEEL_NOT_READ_WORDS) as KeelNotReadReason[]).optional(),
    /** The unread or missing tickets this task comes after, directly or through finished tasks. Absent when there are none, and on a done task. */
    afterUnread: zod.array(zod.object({ ticket: label(200), state: zod.enum(UNREAD_TICKET_STATES) }).strict()).min(1).optional(),
    /** What holds a task: the plan row's outside event, else the ticket's description wait or open blocker keys. Absent on a done task. */
    waitsFor: label(KEEL_WAITS_FOR_MAX).optional(),
    /** Null for a task with no ticket. Absent when membership is unread and the key could not be resolved. */
    ticket: keelTicketSchema.nullable().optional(),
    /** The part of a wave split by free lanes: A, B, ..., Z, AA. Only on a ready or waiting task of a split wave. */
    part: zod.string().regex(/^[A-Z]{1,6}$/u).optional(),
    /** Only on an in-flight task: a prerequisite is not done, or no live lane or open PR is on its ticket. */
    warning: zod.discriminatedUnion("reason", [
      zod.object({ reason: zod.literal("open-prerequisite"), tasks: zod.array(taskNumber).min(1) }).strict(),
      zod.object({ reason: zod.literal("no-lane-or-pr") }).strict(),
    ]).optional(),
  }).strict()),
  criticalPath: zod.array(taskNumber),
  /** The longest chain among tasks that are not finished; the map marks it. */
  openCriticalPath: zod.array(taskNumber),
}).strict();

/** One PR linked to one member; a shared PR has a row per member. `merge` is null until a merge read confirms anything. */
const pullRequestSchema = zod.object({
  prRef: externalRefSchema,
  issueRef: externalRefSchema,
  name: label(200),
  /** The PR's title from its validated merge read. Absent until one is read; an older page skips it. */
  title: label(1000).optional(),
  url: webLink.nullable(),
  merge: zod.union([mergeSnapshotSchema, zod.object({ state: zod.literal("missing") }).strict()]).nullable(),
  reviewRound,
}).strict();

/**
 * The selected project's body, from each read's last confirmed result. Members, lanes, next step, task mapping, PRs,
 * asks and keel notes join by issueRef. Without a confirmed membership, nothing built from members is shown.
 */
export const projectDetailSchema = zod.object({
  itemId: itemIdSchema,
  /** Who added the project, and who last set or cleared its orchestrator. Absent when not recorded. */
  addedBy: pageActorSchema.optional(),
  orchestratorSetBy: pageActorSchema.optional(),
  /** Null until a membership read is confirmed, and once a read confirms the project gone. */
  members: zod.array(memberSchema).nullable(),
  /** A lane's work: a member ticket, a keel task with no ticket, or both. */
  assignments: zod.array(zod.object({
    issueRef: externalRefSchema.nullable(),
    task: taskNumber.nullable(),
    lane: agentRefSchema,
    /** The lane's own orchestrator, whatever the project's is. Absent when none resolves. */
    orchestrator: agentRefSchema.optional(),
    rowState: rowStateSchema,
    since: timestamp.nullable(),
  }).strict()),
  nextStep: zod.object({ issueRef: externalRefSchema, identifier: label(200), why: zod.union([zod.literal("listed"), count]).optional() }).strict().nullable(),
  /** Why a project with a plan names no next step. Absent when it names one, or has none to name. */
  noNextStep: zod.discriminatedUnion("state", [
    /** `ticket` is the first in order that could not be judged, `why` the reason; absent when the plan itself is unread. */
    zod.object({ state: zod.literal("not-read"), ticket: label(200).optional(), why: label(200).optional() }).strict(),
    /** `after` is the open earlier tasks `task` waits for; `event` is its outside event when there are none. */
    zod.object({ state: zod.literal("nothing-ready"), task: taskNumber, after: zod.array(taskNumber), event: label(KEEL_WAITS_FOR_MAX).optional() }).strict(),
  ]).optional(),
  /** Null when the project has no keel the host could read. */
  keel: keelSchema.nullable(),
  workflow: zod.object({ statuses: zod.array(label(200)), problems: zod.array(zod.discriminatedUnion("kind", [
    zod.object({ kind: zod.literal("read"), text: label(1000), absent: zod.literal(true).optional() }).strict(),
    zod.object({ kind: zod.literal("status"), text: label(1000) }).strict(),
    zod.object({ kind: zod.literal("access"), text: label(1000), owner: label(200) }).strict(),
  ])), source: workflowOverrideSchema.optional() }).strict().optional(),
  /** The tickets the rail's `readyWaits` counts: the longest wait first, then those that cannot be judged. Absent with it. */
  readyTickets: zod.array(readyTicketSchema).optional(),
  /** The change whose keel is not on the default branch yet. Absent otherwise; an older open page skips it. */
  keelNotMerged: zod.object({ changeId: keelSourceSchema.shape.changeId }).strict().optional(),
  /** Members outside the keel; a member is never both here and in the task mapping. */
  keelNotes: zod.object({ notInKeel: zod.array(externalRefSchema) }).strict(),
  /** Only proven mappings, one per task; a keel task without one keeps its task number. */
  taskMapping: zod.array(zod.object({ task: taskNumber, issueRef: externalRefSchema }).strict()),
  pullRequests: zod.array(pullRequestSchema),
  /** GitHub owners of linked PRs or the plan that the host may not read, sorted; no other field counts those reads. Absent when there are none. */
  noAccess: zod.array(label(100)).optional(),
  /** The project has a Keel link that does not name an OpenSpec change. Absent otherwise. */
  keelLinkUnreadable: zod.literal(true).optional(),
  asks: zod.array(zod.object({
    askId: label(200),
    title: label(1000),
    issueRef: externalRefSchema.nullable(),
    createdAt: timestamp,
  }).strict()),
  notes: zod.array(zod.discriminatedUnion("code", [subjectNote("review-state-not-set"), subjectNote("linked-pr-missing"), ...keelNoteSchemas])),
  /** The project's reads whose latest attempt failed, without those refused for access, which `noAccess` names. */
  failedReads: zod.array(zod.discriminatedUnion("read", [zod.object({
    read: zod.enum(["project", "membership", "links", "merge", "keel", "checks"]),
    /** The ticket identifier for links, the PR for merge and checks, the change for keel; null for the project's own reads. */
    subject: label(200).nullable(),
    /** Null when the reader stored no reason. */
    failure: label(KEEL_NOTE_FAILURE_MAX).nullable(),
  }).strict(), zod.strictObject({
    read: zod.literal("ticket-move"), subject: zod.null(), tickets: zod.array(label(200)).min(1), failure: label(KEEL_NOTE_FAILURE_MAX),
  })])).optional(),
  /** Null until the mirror is set up. */
  mirror: zod.object({ state: zod.enum(["synced", "pending", "stale", "failed"]), at: timestamp }).strict().nullable(),
}).strict();
export type ProjectDetail = zod.output<typeof projectDetailSchema>;

export function workflowProblemLines(workflow: ProjectDetail["workflow"], noAccess: readonly string[] = []): { failedReads: string[]; notes: string[] } {
  const problems = workflow?.problems ?? [];
  return {
    failedReads: problems.filter((problem) => problem.kind !== "status" && (problem.kind !== "access" || !noAccess.includes(problem.owner))).map((problem) => problem.text),
    notes: problems.filter((problem) => problem.kind === "status").map((problem) => problem.text),
  };
}


/** Under this many durations a percentile says nothing, so none is given. */
export const NUMBER_MIN_DURATIONS = 10;
export const NUMBERS_WINDOW_DAYS = 7;
const milliseconds = zod.number().int().nonnegative();
/** `measured` of `total` pull requests have a duration; the four reasons add up to the rest. `oldestReadAt` leaves out reads that are final. */
const openToMergeFields = {
  measured: count, total: count, noOpeningTime: count, timesNotKnown: count, noAccess: count, notRead: count,
  incomplete: zod.boolean(), oldestReadAt: timestamp.nullable(),
};
const openToMergeSchema = zod.discriminatedUnion("state", [
  zod.object({ state: zod.literal("measured"), medianMs: milliseconds, slowestTenthMs: milliseconds, ...openToMergeFields }).strict(),
  zod.object({ state: zod.enum(["too-few", "none-merged", "not-read"]), ...openToMergeFields }).strict(),
]);
export type OpenToMerge = zod.output<typeof openToMergeSchema>;

const tokenMedianSchema = zod.object({ median: count, atLeast: zod.boolean() }).strict();
/** `measured` of `total` merged pull requests have all three counts; the five gaps add up to the rest. `runs` are the seat runs of them all. */
const reviewTokensFields = {
  measured: count, total: count, repositoryNotKnown: count, noRound: count, noCounts: count, noPool: count, notRead: count,
  runsCounted: count, runs: count, unnamedRounds: count,
  /** Linked pull requests that may have merged, but whose merge is not known, by reason; they are not in `total`. */
  mergeNoAccess: count, mergeNotRead: count, incomplete: zod.boolean(), readAt: timestamp.nullable(),
};
const reviewTokensSchema = zod.discriminatedUnion("state", [
  zod.object({ state: zod.literal("measured"), newInput: tokenMedianSchema, cachedInput: tokenMedianSchema, output: tokenMedianSchema, ...reviewTokensFields }).strict(),
  zod.object({ state: zod.enum(["too-few", "none-merged", "not-read"]), ...reviewTokensFields }).strict(),
]);
export type ReviewTokens = zod.output<typeof reviewTokensSchema>;

export const BUILD_TOKEN_GAPS = ["several-tickets", "several-pull-requests", "links-not-read", "merge-time-not-known", "no-session", "no-counts", "not-read"] as const;
export type BuildTokenGap = (typeof BUILD_TOKEN_GAPS)[number];
/** `measured` of `total` merged pull requests have a count, and `leftOut` holds the rest. `inFull` of `sessions` are counted in full; `notInFull` holds the rest. */
const buildTokensFields = {
  measured: count, total: count, leftOut: zod.array(zod.object({ gap: zod.enum(BUILD_TOKEN_GAPS), pullRequests: count }).strict()),
  sessions: count, inFull: count, notInFull: zod.array(zod.object({ gap: zod.enum(BUILD_SESSION_GAPS), sessions: count }).strict()),
  mergeNoAccess: count, mergeNotRead: count, incomplete: zod.boolean(), readAt: timestamp.nullable(),
};
const buildTokensSchema = zod.discriminatedUnion("state", [
  zod.object({ state: zod.literal("measured"), newInput: tokenMedianSchema, cachedInput: tokenMedianSchema, output: tokenMedianSchema, ...buildTokensFields }).strict(),
  zod.object({ state: zod.enum(["too-few", "none-merged", "not-read"]), ...buildTokensFields }).strict(),
]);
export type BuildTokens = zod.output<typeof buildTokensSchema>;
/** What the build sessions of one merged pull request took; a count is null when no session has it, never 0. */
const buildTokenRowSchema = zod.object({
  gap: zod.enum(BUILD_TOKEN_GAPS).nullable(), sessions: count, inFull: count, notInFull: zod.array(zod.enum(BUILD_SESSION_GAPS)),
  newInput: count.nullable(), cachedInput: count.nullable(), output: count.nullable(),
}).strict();
export type BuildTokenRow = zod.output<typeof buildTokenRowSchema>;

export const REVIEW_TOKEN_GAPS = ["repository-not-known", "no-round", "no-counts", "no-pool", "not-read"] as const;
export type ReviewTokenGap = (typeof REVIEW_TOKEN_GAPS)[number];
export const REVIEW_TOKENS_MAX_ROWS = 200;
/** Asks for the merged pull requests behind the review tokens, over every project. It goes the way of a project's longer lists. */
export const reviewTokensListRequestSchema = zod.object({ list: zod.literal("review-tokens") }).strict();
const reviewTokensListSchema = zod.object({
  readAt: timestamp,
  /** Newest merge first; one whose merge time is not known comes last. */
  rows: zod.array(reviewTokenCountsSchema.extend({ mergedAt: timestamp.nullable(), gap: zod.enum(REVIEW_TOKEN_GAPS).nullable(),
    /** Absent before the machines were ever asked. */
    build: buildTokenRowSchema.optional() })).max(REVIEW_TOKENS_MAX_ROWS),
  leftOut: count,
  /** True when linked pull requests may have merged without being seen, so an empty list does not mean that nothing merged. */
  mergesNotRead: zod.boolean(),
}).strict();
export type ReviewTokensList = zod.output<typeof reviewTokensListSchema>;
export type ReviewTokenRow = ReviewTokensList["rows"][number];

export const READINESS_STARTS_MAX_ROWS = 100;
/** Asks for the recorded agent starts, newest first. It goes the way of a project's longer lists. */
export const readinessStartsRequestSchema = zod.object({
  list: zod.literal("starts"),
  /** The host's start ID or the request's own, which a pending start still has. */
  startId: label(200).optional(),
  ticket: label(40).optional(),
  wouldRefuse: zod.literal(true).optional(),
}).strict();
const readinessStartSchema = zod.object({
  startId: zod.string(), requestId: zod.string().nullable(), startedAt: timestamp, endedAt: timestamp.nullable(),
  via: zod.enum(["web", "command", "host", "service", "setup", "unknown"]),
  requesterNode: zod.string().nullable(), requesterName: zod.string().nullable(),
  nodeId: zod.string(), agentName: zod.string(), agentKind: zod.string(), resumed: zod.boolean(),
  ticket: zod.string().nullable(), ticketFrom: zod.enum(["named", "session", "attempt"]).nullable(),
  /** Null while the start is still open. */
  outcome: zod.enum(["started", "not-sent", "failed", "unconfirmed"]).nullable(),
  answer: zod.enum(["no-ticket", "clear", "waits", "not-read"]).nullable(),
  wouldRefuse: zod.boolean().nullable(),
  reasons: zod.array(zod.object({ kind: zod.string() }).catchall(zod.string())),
  unreadCauses: zod.array(zod.object({ kind: zod.string() }).catchall(zod.string())),
  factsAt: timestamp.nullable(),
}).strict();
export type ReadinessStart = zod.output<typeof readinessStartSchema>;
export const readinessStartsSchema = zod.object({
  readAt: timestamp,
  /** "not-read" says nothing about whether any start was recorded. */
  state: zod.enum(["read", "not-read"]),
  rows: zod.array(readinessStartSchema).max(READINESS_STARTS_MAX_ROWS),
  leftOut: count,
  /** Starts counted as never written, and writes still waiting for the file. */
  lost: count, waiting: count,
  /** When each host start began to record, newest first, so a crash shows as a gap. */
  recordingSince: zod.array(timestamp),
}).strict();
export type ReadinessStarts = zod.output<typeof readinessStartsSchema>;

export const BOARD_WINDOW_DAYS = 7;
/** A project the setting lists but the limit cuts, in the words the setting and the answer share. */
export const BOARD_OVER_LIMIT_WORDS = "Over the limit";
export const BOARD_NOT_NAMED_WORDS = "The board setting does not name this project";
export const BOARD_NO_OPEN_WORDS = "No open step or stop recorded";
export const BOARD_NOTHING_SEEN_WORDS = "Nothing new seen";
export const BOARD_AFTER_NOT_READ_WORDS = "Could not read what happened";
export const BOARD_NO_STEP_WORDS = "No step recorded";
export const BOARD_WHOLE_PROJECT_WORDS = "Whole project";
export const BOARD_RECORD_LIMITS_TEXT = "A change between two passes a minute apart can go unseen. A stop shorter than 5 minutes is not counted.";

/** What the host saw on a ticket. A thing that it only saw says "seen": when it began is not known. */
export const BOARD_SEEN_WORDS = {
  "lane-first-seen": "Lane first seen",
  "lane-last-seen": "Lane last seen",
  "round-started": "Review round started",
  "round-recorded": "Review round recorded",
  "last-round": "Last review round, started or recorded",
  "check-ended": "Approach check ended",
  "commit-seen": "Commit first seen",
  "merged": "Merged",
  "merge-seen": "Seen merged",
} as const;
export const BOARD_SOURCE_WORDS = {
  "lanes": "Lanes",
  "pull-requests": "Pull requests",
  "rounds": "Review rounds",
  "checks": "Approach checks",
} as const;
export const BOARD_AFTER_LIMITS_TEXT = `Shows what ${PRODUCT_NAME} has stored. Something that was there only briefly, or while a machine or the host was away, can be missing. A lane stands only where it was first and last seen. Of an open pull request only the last review round is stored, and of a ticket only the last approach check.`;
/** An agent reads this part whole, so it stays small whichever limit comes first. */
export const BOARD_AFTER_MAX_STEPS = 50;
export const BOARD_AFTER_MAX_BYTES = 32 * 1024;

/** The host's step, stop and action names, which it checks against these three tables. */
export const BOARD_STEP_WORDS = {
  "approach-check": "Run the approach check",
  "copy-requirements": "Copy the check's requirements into the ticket",
  "start-build": "Start the build",
  "start-review-round": "Start a review round",
  "send-findings-back": "Send the findings back to the lane",
  "clear-to-merge": "Clear to merge",
  "clean-up": "Clean up after the merge",
  "nothing-to-do": "Nothing to do",
} as const;
export const BOARD_STOP_WORDS = {
  "tickets-not-read": "Ticket not read",
  "plan-not-read": "Plan not read",
  "earlier-task-not-read": "Earlier task not read",
  "questions-not-read": "Questions not read",
  "lanes-not-read": "Lanes not read",
  "lane-state-unknown": "Lane state unknown",
  "lane-not-visible": "Lane's machine not connected",
  "pull-requests-not-read": "Pull requests not read",
  "checks-not-read": "Checks not read",
  "review-not-read": "Review not read",
  "review-too-old": "Review read out of date",
  "review-result-not-recorded": "Review result not recorded",
  "review-worst-not-recorded": "Worst finding not recorded",
  "review-touches-not-recorded": "What the findings touch is not recorded",
  "review-findings-not-recorded": "Findings not recorded",
  "class-not-read": "Ticket class not read",
  "approach-not-read": "Approach check not read",
  "requirements-not-recorded": "Check requirements not looked for",
  "merge-not-read": "Merge not read",
  "start-not-confirmed": "Lane start not confirmed",
  "same-stop-again": "Same stop came back after clearing",
  "waits-for-task": "Waits for an earlier task",
  "waits-for-event": "Waits for an event",
  "waits-for-blocker": "Waits for a blocking ticket",
  "checks-pending": "Checks still running",
  "two-lanes": "Two lanes on one ticket",
  "two-pull-requests": "Two open pull requests",
  "operator-question": "Question for the operator",
  "lane-asks": "Lane asks a question",
  "lane-blocked": "Lane is blocked",
  "lane-without-pull-request": "Lane has no pull request",
  "started-without-work": "Started, but nobody is working",
  "pull-request-closed": "Pull request closed without merge",
  "no-lane": "No lane",
  "findings-without-lane": "Findings open and no lane",
  "failed-checks-without-lane": "Checks failed and no lane",
  "no-checks": "No checks ran",
  "hold-without-findings": "Review holds without findings",
  "head-not-reviewed": "New commits not reviewed",
  "round-needs-operator": "Next review round needs the operator",
  "step-needs-operator": "Next step needs the operator",
  "draft": "Pull request is a draft",
  "review-no-result": "Review has no result",
  "not-in-plan": "Not in the plan",
  "no-pull-request-task": "Task needs no pull request",
  "no-class": "No ticket class",
  "class-label-differs": "Class label differs from the plan",
  "approach-not-approved": "Approach not approved",
  "open-after-finish": "Pull request open on a finished ticket",
  "finished-without-merge": "Finished without a merge",
  "not-covered": "No rule covers this ticket",
  "waits-for-description": "Ticket description says it waits",
} as const;
export const BOARD_ACTION_WORDS = {
  "read-linear": "Get Linear read again",
  "read-plan": "Get the plan read again",
  "read-earlier-ticket": "Get the earlier ticket read",
  "read-questions": "Get the questions read again",
  "read-lanes": "Get the lanes read again",
  "look-at-lane": "Look at the lane",
  "connect-machine": "Connect the machine",
  "read-pull-requests": "Get the pull requests read again",
  "read-checks": "Get the checks read again",
  "read-reviews": "Get the reviews read again",
  "record-round": "Record the review round in full",
  "run-reviewers": "Run the missing reviewers",
  "look-for-requirements": "Look for the check's requirements",
  "read-merge": "Get the merge read again",
  "confirm-or-end-start": "Confirm the start or end it",
  "find-cause": "Find why the stop came back",
  "finish-earlier-task": "Finish the earlier task",
  "take-event-out-of-plan": "Take the event out of the plan",
  "finish-blocker": "Finish the blocking ticket",
  "wait-for-checks": "Wait for the checks",
  "close-one-lane": "Close one lane",
  "close-one-pull-request": "Close one pull request",
  "answer-question": "Answer the question",
  "answer-lane": "Answer the lane",
  "unblock-lane": "Unblock the lane",
  "look-at-ticket": "Look at the ticket",
  "start-fix-lane": "Name or start an agent",
  "start-checks": "Start the checks",
  "decide-on-hold": "Decide on the hold",
  "decide-on-new-commits": "Decide whether to review the new commits",
  "ask-operator": "Ask the operator",
  "mark-ready-or-close": "Mark it ready or close it",
  "add-to-plan": "Add it to the plan",
  "do-task-by-hand": "Do the task by hand",
  "set-class": "Set the ticket class",
  "correct-label": "Correct the class label",
  "run-new-check": "Run a new approach check",
  "merge-or-close": "Merge or close the pull request",
  "judge-ticket": "Judge the ticket yourself",
  "take-wait-out-of-ticket": "Take the wait out of the ticket",
} as const;

/** Asks for the board's next steps and stops, for every project the board setting names or for one. */
export const boardListRequestSchema = zod.object({ list: zod.literal("board"), project: itemIdSchema.optional() }).strict();
/** Who works on one open pull request. `state` is plain text for the same reason as the names below. */
export const boardPullRequestSchema = zod.object({
  pullRequest: label(500), state: label(200),
  agents: zod.array(zod.object({ name: label(500), node: label(500), ticket: label(200).optional() }).strict()),
  reason: label(1000).optional(),
}).strict();
/** Names are plain text: an old entry may hold one that this version no longer has. `ticket` is null for a whole project. */
const boardEntrySchema = zod.object({
  ticket: label(200).nullable(), kind: zod.enum(["step", "stop"]), name: label(200), action: label(200).nullable(), since: timestamp,
  /** The step stands although commits after the last review round were not reviewed. */
  laterCommits: zod.literal(true).optional(),
  pullRequests: zod.array(boardPullRequestSchema).optional(),
}).strict();
const boardProjectFields = { itemId: itemIdSchema, name: zod.string() };
/** Each step beside what the host saw on its ticket while the step was in force, open steps first and then the newest. It says nothing about whether the two belong together. */
export const boardAfterSchema = zod.object({
  /** `until` is null while the step is in force. */
  steps: zod.array(zod.object({ ticket: label(200), step: label(200), about: zod.string().max(1000), firstSeen: timestamp, until: timestamp.nullable(),
    laterCommits: zod.literal(true).optional(),
    /** The step ended in a gap of the record, so `until` is the latest it can have ended. */
    untilAtLatest: zod.boolean(),
    seen: zod.array(zod.object({ at: timestamp, what: label(200), about: label(1000) }).strict()),
    /** Sources without a good reading after the step's end, or whose newest reading failed while it is in force. `lastRead` is when the last good one began. */
    notRead: zod.array(zod.object({ source: label(200), on: label(1000).nullable(), lastRead: timestamp.nullable() }).strict()) }).strict()).max(BOARD_AFTER_MAX_STEPS),
  leftOut: count,
  /** Recorded steps that cannot be read, of any project. */
  damaged: count,
  /** Stored commits that cannot be read, of any pull request. */
  damagedCommits: count,
  /** What the reader must know before an empty list means anything. */
  note: label(500),
}).strict();
export type BoardAfter = zod.output<typeof boardAfterSchema>;
const boardListSchema = zod.object({
  readAt: timestamp,
  /** Board setting fields that could not be read and fell back. */
  unreadable: zod.array(label(200)),
  /** Item IDs the setting names that are no longer on the board. */
  skipped: zod.array(zod.string()),
  projects: zod.array(zod.discriminatedUnion("named", [
    zod.object({ ...boardProjectFields, named: zod.literal(false), overLimit: zod.boolean() }).strict(),
    zod.object({ ...boardProjectFields, named: zod.literal(true), recordedMs: milliseconds, recordedPercent: count, entries: zod.array(boardEntrySchema), leftOut: count }).strict(),
  ])),
  /** Stops of the window by group, the most frequent type first. */
  stops: zod.array(zod.object({ group: label(200), types: zod.array(zod.object({ type: label(200), count }).strict()) }).strict()),
  /** Damaged entries, each by its ticket or entry number. */
  damaged: zod.array(zod.string()),
  damagedLeftOut: count,
  /** Absent when the setting names no project of the answer. */
  after: zod.union([boardAfterSchema, zod.literal("not-read")]).optional(),
}).strict();
export type BoardList = zod.output<typeof boardListSchema>;

/** A name from a table above, or the name itself when no table has it. */
export const boardWords = (words: Readonly<Record<string, string>>, name: string): string => Object.hasOwn(words, name) ? words[name]! : name;
export const BOARD_GROUP_WORDS: Readonly<Record<string, string>> = { waits: "Waits", decision: "Needs a decision", broken: "Broken" };

type BoardEntryRow = Extract<BoardList["projects"][number], { named: true }>["entries"][number];
type BoardStepRow = BoardAfter["steps"][number];
type FormatTime = (timestamp: string) => string;

const boardStepName = (name: string, laterCommits: true | undefined): string =>
  `${boardWords(BOARD_STEP_WORDS, name)}${laterCommits ? ", later commits not reviewed" : ""}`;
export const boardEntryText = ({ kind, name, laterCommits }: BoardEntryRow): string =>
  kind === "step" ? `Step: ${boardStepName(name, laterCommits)}` : `Stop: ${boardWords(BOARD_STOP_WORDS, name)}`;
export const boardClearText = ({ action }: BoardEntryRow): string | null => action === null ? null : `To clear: ${boardWords(BOARD_ACTION_WORDS, action)}`;
function workersText({ state, agents }: NonNullable<BoardEntryRow["pullRequests"]>[number]): string {
  const names = agents.map(({ name, ticket }) => ticket === undefined ? name : `${name} (${ticket})`).join(", ");
  if (state === "worker") return `Lane ${names}`;
  if (state === "orchestrator") return `Orchestrator ${names}`;
  return state === "nobody" ? "No lane" : "Lane not known";
}
/** One line for each open pull request, named by its number when the ticket has more than one. */
export const boardWorkerLines = ({ action, pullRequests = [] }: BoardEntryRow): string[] => {
  // That action already says that there is no lane.
  if (pullRequests.length === 1 && pullRequests[0]!.state === "nobody" && action === "start-fix-lane") return [];
  return pullRequests.map((each) => pullRequests.length === 1 ? workersText(each) : `${each.pullRequest.slice(each.pullRequest.lastIndexOf("#"))}: ${workersText(each)}`);
};
export const boardRecordedText = ({ recordedMs, recordedPercent }: Readonly<{ recordedMs: number; recordedPercent: number }>): string =>
  `Recorded ${durationText(recordedMs, "down")} of the last ${BOARD_WINDOW_DAYS} days (${recordedPercent}%)`;
export const boardStepText = ({ step, about, firstSeen, until, untilAtLatest, laterCommits }: BoardStepRow, formatTime: FormatTime): string =>
  `${boardStepName(step, laterCommits)}${about === "" ? "" : ` (${about})`}, first seen ${formatTime(firstSeen)}, until ${until === null ? "now" : formatTime(until)}${untilAtLatest ? " at the latest" : ""}`;
export const boardSeenText = ({ at, what, about }: BoardStepRow["seen"][number], formatTime: FormatTime): string => `${formatTime(at)}  ${boardWords(BOARD_SEEN_WORDS, what)}: ${about}`;
export const boardNotReadText = ({ source, on, lastRead }: BoardStepRow["notRead"][number], formatTime: FormatTime): string =>
  `${boardWords(BOARD_SOURCE_WORDS, source)}${on === null ? "" : ` of ${on}`} not read${lastRead === null ? "" : ` since ${formatTime(lastRead)}`}`;

export const boardFellBackText = (fields: readonly string[]): string => `Board setting fields that fell back: ${fields.join(", ")}`;
export const boardSkippedText = (skipped: readonly string[]): string => `Named but no longer on the board: ${skipped.join(", ")}`;
export const boardLeftOutText = (leftOut: number): string => `${leftOut} more left out`;
export const boardDamagedText = ({ damaged, damagedLeftOut }: Readonly<{ damaged: readonly string[]; damagedLeftOut: number }>): string =>
  `Entries that cannot be read: ${damaged.join(", ")}${damagedLeftOut === 0 ? "" : ` and ${damagedLeftOut} more`}`;
/** What stands under the steps: how many are not among them, and why. */
export const boardAfterRestLines = ({ leftOut, damaged, damagedCommits }: BoardAfter): string[] => [
  ...(leftOut === 0 ? [] : [`${leftOut} more steps left out`]),
  ...(damaged === 0 ? [] : [`Recorded steps that cannot be read: ${damaged}`]),
  ...(damagedCommits === 0 ? [] : [`Commits that cannot be read: ${damagedCommits}`]),
];

function boardProjectLines(project: BoardList["projects"][number], formatTime: FormatTime): string[] {
  const title = `${project.name} (${project.itemId})`;
  if (!project.named) return [title, `  ${project.overLimit ? BOARD_OVER_LIMIT_WORDS : BOARD_NOT_NAMED_WORDS}`];
  const rows = project.entries.flatMap((entry) => {
    const clear = boardClearText(entry);
    return [`  ${entry.ticket ?? BOARD_WHOLE_PROJECT_WORDS}  ${boardEntryText(entry)}, since ${formatTime(entry.since)}${clear === null ? "" : `. ${clear}`}`,
      ...boardWorkerLines(entry).map((line) => `    ${line}`)];
  });
  return [
    title,
    `  ${boardRecordedText(project)}`,
    ...(rows.length === 0 && project.leftOut === 0 ? [`  ${BOARD_NO_OPEN_WORDS}`] : rows),
    ...(project.leftOut === 0 ? [] : [`  ${boardLeftOutText(project.leftOut)}`]),
  ];
}

function boardAfterLines(after: BoardAfter, formatTime: (timestamp: string) => string): string[] {
  const { steps, leftOut, damaged, note } = after;
  return [
    `What happened after each step of the last ${BOARD_WINDOW_DAYS} days:`,
    `  ${note}`,
    ...(steps.length + leftOut + damaged === 0 ? [`  ${BOARD_NO_STEP_WORDS}`] : []),
    ...steps.flatMap((step) => [
      `  ${step.ticket}  ${boardStepText(step, formatTime)}`,
      ...(step.seen.length === 0 ? [`    ${BOARD_NOTHING_SEEN_WORDS}`] : step.seen.map((seen) => `    ${boardSeenText(seen, formatTime)}`)),
      ...step.notRead.map((source) => `    ${boardNotReadText(source, formatTime)}`),
    ]),
    ...boardAfterRestLines(after).map((line) => `  ${line}`),
  ];
}

/** The answer as text. */
export function boardListLines(list: BoardList, formatTime: (timestamp: string) => string): string[] {
  const stops = list.stops.flatMap(({ group, types }) => [
    `  ${boardWords(BOARD_GROUP_WORDS, group)}${types.length === 0 ? ": none" : ""}`,
    ...types.map(({ type, count: times }) => `    ${times}  ${boardWords(BOARD_STOP_WORDS, type)}`),
  ]);
  return [
    ...(list.unreadable.length === 0 ? [] : [boardFellBackText(list.unreadable)]),
    ...(list.skipped.length === 0 ? [] : [boardSkippedText(list.skipped)]),
    // With the setting's projects unread, nothing can be said about which it names.
    ...(list.unreadable.includes("projects") ? [] : list.projects.length === 0 ? ["The board setting names no project"] : list.projects.flatMap((project) => boardProjectLines(project, formatTime))),
    ...(list.projects.some(({ named }) => named) ? [`Stops in the last ${BOARD_WINDOW_DAYS} days:`, ...stops, BOARD_RECORD_LIMITS_TEXT] : []),
    ...(list.after === undefined ? [] : list.after === "not-read" ? [BOARD_AFTER_NOT_READ_WORDS] : boardAfterLines(list.after, formatTime)),
    ...(list.damaged.length === 0 ? [] : [boardDamagedText(list)]),
  ];
}

/** One decimal at most: "812", "60k", "8.4M". */
function tokenText(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  return tokens < 999_950 ? `${Number((tokens / 1_000).toFixed(1))}k` : `${Number((tokens / 1_000_000).toFixed(1))}M`;
}

const atLeastText = (tokens: number | null, atLeast: boolean): string => tokens === null ? "unknown" : `${atLeast ? "at least " : ""}${tokenText(tokens)}`;

const GAP_WORDS: Readonly<Record<ReviewTokenGap, string>> = {
  "repository-not-known": "in a repository the review store does not know", "no-round": "with no review round",
  "no-counts": "with no token counts", "no-pool": "with new input not known", "not-read": "not read",
};

const BUILD_GAP_WORDS: Readonly<Record<BuildTokenGap, string>> = {
  "several-tickets": "with several tickets", "several-pull-requests": "with a ticket that has other pull requests", "links-not-read": "with a ticket whose pull requests are not read",
  "merge-time-not-known": "with no known merge time", "no-session": "with no session known", "no-counts": "with no token counts", "not-read": "not read",
};
const SESSION_GAP_WORDS: Readonly<Record<BuildSessionGap, string>> = {
  "no-reader": "of a kind without a reader", "file-missing": "with no session file", "file-unreadable": "with an unreadable file", "no-use": "with no use in the file",
  "not-reached": "not reached in time", "machine-off": "on a machine that is off or needs an update", "no-session-id": "that reported no session", "seen-once": "seen only once",
  partial: "with a part not read", "ticket-unknown": "with time on an unknown ticket",
};

/** One merged pull request of the list, in the words of the lines above the projects. */
export function reviewTokenRowText(row: ReviewTokenRow): string {
  return `${row.repository}#${row.number}  ${reviewCountsText(row)}${row.build === undefined ? "" : `. Build: ${buildCountsText(row.build)}`}`;
}

function reviewCountsText(row: ReviewTokenRow): string {
  if (row.gap !== null && row.gap !== "no-pool") return GAP_WORDS[row.gap].replace(/^with /u, "");
  return `${atLeastText(row.newInput, row.uncounted + row.withoutPool > 0)} new, ${atLeastText(row.cachedInput, row.uncounted > 0)} cached, ` +
    `${atLeastText(row.output, row.uncounted > 0)} out (${row.counted} of ${row.counted + row.uncounted} seat runs)`;
}

function buildCountsText(row: BuildTokenRow): string {
  const why = row.notInFull.length === 0 ? "" : `, ${row.notInFull.map((gap) => SESSION_GAP_WORDS[gap]).join(", ")}`;
  if (row.gap !== null) return `${BUILD_GAP_WORDS[row.gap].replace(/^with /u, "")}${why}`;
  const tokens = (counted: number | null) => atLeastText(counted, row.inFull < row.sessions);
  return `${tokens(row.newInput)} new, ${tokens(row.cachedInput)} cached, ${tokens(row.output)} out (${row.inFull} of ${row.sessions} sessions in full${why})`;
}

/** What the review line and the build line share; `counted` is what only one of them says. */
function tokensText(name: string, number: ReviewTokens | BuildTokens, rest: readonly string[], counted: readonly string[], formatTime: (timestamp: string) => string): BoardNumberText {
  const coverage = ` (${number.measured} of ${number.total}${number.incomplete ? ", incomplete" : ""})`;
  // New input is a lower bound whenever one of the others is, so the word stands once, before it.
  const value = number.state === "measured"
    ? `, median: ${atLeastText(number.newInput.median, number.newInput.atLeast)} new, ${tokenText(number.cachedInput.median)} cached, ${tokenText(number.output.median)} out${coverage}`
    : number.state === "too-few" ? `: too few to tell${coverage}` : number.state === "none-merged" ? ": none merged" : ": not read";
  const unknown = ([[number.mergeNoAccess, "in a repository without access"], [number.mergeNotRead, "not read"]] as const).flatMap(([left, reason]) => left === 0 ? [] : [`${left} ${reason}`]);
  return { line: `${name}${value}`, ...notReadMark(number.state), detail: [
    `Last ${NUMBERS_WINDOW_DAYS} days, merged pull requests linked to a ticket`,
    ...(rest.length === 0 ? [] : [`Left out: ${rest.join(", ")}`]),
    ...(unknown.length === 0 ? [] : [`Merge not known: ${unknown.join(", ")}`]),
    ...counted,
    ...(number.incomplete ? ["Some reads are missing or old"] : []),
    ...(number.readAt === null ? [] : [`Read ${formatTime(number.readAt)}`]),
  ].join(". ") };
}

function reviewTokensText(number: ReviewTokens, formatTime: (timestamp: string) => string): BoardNumberText {
  const counts = { "repository-not-known": number.repositoryNotKnown, "no-round": number.noRound, "no-counts": number.noCounts, "no-pool": number.noPool, "not-read": number.notRead };
  return tokensText("Review tokens", number, REVIEW_TOKEN_GAPS.flatMap((gap) => counts[gap] === 0 ? [] : [`${counts[gap]} ${GAP_WORDS[gap]}`]), [
    `Counted ${number.runsCounted} of ${number.runs} seat runs`,
    ...(number.unnamedRounds === 0 ? [] : [`Rounds that name no pull request: ${number.unnamedRounds}`]),
    "Not counted: the judge, Claude's cache writes, seats without a meter",
  ], formatTime);
}

function buildTokensText(number: BuildTokens, formatTime: (timestamp: string) => string): BoardNumberText {
  return tokensText("Build tokens", number, number.leftOut.map(({ gap, pullRequests }) => `${pullRequests} ${BUILD_GAP_WORDS[gap]}`), [
    `Counted in full: ${number.inFull} of ${number.sessions} sessions`,
    ...(number.notInFull.length === 0 ? [] : [`Not in full: ${number.notInFull.map(({ gap, sessions }) => `${sessions} ${SESSION_GAP_WORDS[gap]}`).join(", ")}`]),
    "Not counted: Codex sub-agents, codex exec runs, reviews",
  ], formatTime);
}
/** How long questions to the director waited. Durations are null when there is nothing to measure. */
const directorWaitSchema = zod.discriminatedUnion("state", [
  zod.object({ state: zod.literal("read"), markedSince: timestamp.nullable(), answered: count, medianMs: zod.number().nonnegative().nullable(), longestMs: zod.number().nonnegative().nullable(),
    open: count, oldestOpenMs: zod.number().nonnegative().nullable(), notJudged: count, detail: label(500) }).strict(),
  zod.object({ state: zod.enum(["no-director", "not-read"]) }).strict(),
]);
export type DirectorWait = zod.output<typeof directorWaitSchema>;

const mergeGaps = { noAccess: count, notRead: count, incomplete: zod.boolean() };
/** How the pull requests merged in the window stood against their last review round recorded before the merge. Each is in exactly one count. */
const reviewedAtMergeSchema = zod.discriminatedUnion("state", [
  zod.object({ state: zod.literal("read"), atReviewed: count, atOther: count, neverReviewed: count, commitNotKnown: count, resultNotRecorded: count, ...mergeGaps }).strict(),
  zod.object({ state: zod.literal("not-read"), ...mergeGaps }).strict(),
]);
export type ReviewedAtMerge = zod.output<typeof reviewedAtMergeSchema>;

/** The numbers above the projects, over every tracked project. One optional key for each; a number with no source has none. */
const boardNumbersSchema = zod.object({ openToMerge: openToMergeSchema.optional(), reviewTokens: reviewTokensSchema.optional(), buildTokens: buildTokensSchema.optional(), directorWait: directorWaitSchema.optional(), reviewedAtMerge: reviewedAtMergeSchema.optional() }).strict();
export type BoardNumbers = zod.output<typeof boardNumbersSchema>;

/** One decimal at most: "48 min", "3 h", "2.5 d". */
function durationText(duration: number, rounding: "nearest" | "down" = "nearest"): string {
  const minutes = (rounding === "down" ? Math.floor : Math.round)(duration / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = minutes / 60;
  const tenths = (value: number) => (rounding === "down" ? Math.floor(value * 10) / 10 : Number(value.toFixed(1)));
  return hours < 48 ? `${tenths(hours)} h` : `${tenths(hours / 24)} d`;
}

/** One number's words; `notRead` marks a number that could not be read, so a page can count those without reading the words. */
type BoardNumberText = Readonly<{ line: string; detail: string; notRead?: true }>;
const notReadMark = (state: string): Readonly<{ notRead?: true }> => (state === "not-read" ? { notRead: true } : {});

function openToMergeText(number: OpenToMerge, formatTime: (timestamp: string) => string): BoardNumberText {
  const coverage = ` (${number.measured} of ${number.total}${number.incomplete ? ", incomplete" : ""})`;
  const value = number.state === "measured" ? `${durationText(number.medianMs)} median, ${durationText(number.slowestTenthMs)} slowest tenth${coverage}`
    : number.state === "too-few" ? `too few to tell${coverage}` : number.state === "none-merged" ? "none merged" : "not read";
  const rest = ([[number.noOpeningTime, "with no opening time"], [number.timesNotKnown, "with times not known"], [number.noAccess, "in a repository without access"], [number.notRead, "not read"]] as const)
    .flatMap(([left, reason]) => left === 0 ? [] : [`${left} ${reason}`]);
  return { line: `Opening to merge: ${value}`, ...notReadMark(number.state), detail: [
    `Last ${NUMBERS_WINDOW_DAYS} days, pull requests linked to a ticket`,
    ...(rest.length === 0 ? [] : [`Left out: ${rest.join(", ")}`]),
    ...(number.incomplete ? ["Some reads are missing or old"] : []),
    ...(number.oldestReadAt === null ? [] : [`Oldest read ${formatTime(number.oldestReadAt)}`]),
  ].join(". ") };
}

function directorWaitText(number: DirectorWait, formatTime: FormatTime): BoardNumberText {
  const name = "Director waits";
  if (number.state !== "read") return number.state === "no-director" ? { line: `${name}: no director`, detail: "No director is named" }
    : { line: `${name}: not read`, ...notReadMark(number.state), detail: "The stored messages could not be read" };
  const { markedSince, answered, medianMs, longestMs, open, oldestOpenMs, notJudged } = number;
  const parts = [
    ...(answered === 0 ? [] : [`${answered} answered`]),
    ...(medianMs === null ? [] : [`median ${durationText(medianMs)}`]),
    ...(longestMs === null ? [] : [`longest ${durationText(longestMs)}`]),
    ...(open === 0 ? [] : [`${open} open${oldestOpenMs === null ? "" : `, oldest ${durationText(oldestOpenMs)}`}`])];
  // With no message ever marked, zeros would read as a director who was never asked.
  const none = markedSince === null ? "no question marked yet" : `none seen, marked since ${formatTime(markedSince)}`;
  const value = [...(parts.length === 0 ? [none] : parts), ...(notJudged === 0 ? [] : [`${notJudged} not judged`])].join(", ");
  return { line: `${name}: ${value}`, detail: [
    `Last ${NUMBERS_WINDOW_DAYS} days`,
    `Not judged: ${notJudged}`,
    markedSince === null ? "No question marked yet" : `Questions marked since ${formatTime(markedSince)}`,
    number.detail,
  ].join(". ") };
}

function reviewedAtMergeText(number: ReviewedAtMerge): BoardNumberText {
  const gaps = number.noAccess + number.notRead > 0 || number.incomplete;
  const rest = number.state === "read" ? [`Commit not known: ${number.commitNotKnown}`, `Result not recorded: ${number.resultNotRecorded}`] : [];
  const detail = [
    `Last ${NUMBERS_WINDOW_DAYS} days, merged pull requests linked to a ticket`,
    ...rest,
    ...(number.noAccess === 0 ? [] : [`In a repository without access: ${number.noAccess}`]),
    ...(number.notRead === 0 ? [] : [`Not read: ${number.notRead}`]),
    ...(number.incomplete ? ["Some reads are missing or old"] : []),
  ].join(". ");
  if (number.state === "not-read") return { line: "Reviewed at merge: not read", ...notReadMark(number.state), detail };
  const { atReviewed, atOther, neverReviewed, commitNotKnown, resultNotRecorded } = number;
  const unknown = commitNotKnown + resultNotRecorded;
  const total = atReviewed + atOther + neverReviewed + unknown;
  if (total === 0) return { line: `Reviewed at merge: ${gaps ? "none seen (incomplete)" : "none merged (all linked ones read)"}`, detail };
  // Three zeros beside pull requests that could not be judged would read as a measured zero.
  const value = total === unknown ? `not known for ${unknown}`
    : `${atReviewed} yes, ${atOther} other commit, ${neverReviewed} no round${unknown === 0 ? "" : `, ${unknown} not known`}`;
  return { line: `Reviewed at merge: ${value} (of ${total} seen${gaps ? ", incomplete" : ""})`, detail };
}

/** One line for each number, in the words the page and the command share; `detail` is what the page shows when the line is opened, and the command's second line. */
export const boardNumberLines = (numbers: BoardNumbers | undefined, formatTime: (timestamp: string) => string): readonly BoardNumberText[] =>
  [...(numbers?.openToMerge === undefined ? [] : [openToMergeText(numbers.openToMerge, formatTime)]),
    ...(numbers?.reviewTokens === undefined ? [] : [reviewTokensText(numbers.reviewTokens, formatTime)]),
    ...(numbers?.buildTokens === undefined ? [] : [buildTokensText(numbers.buildTokens, formatTime)]),
    ...(numbers?.directorWait === undefined ? [] : [directorWaitText(numbers.directorWait, formatTime)]),
    ...(numbers?.reviewedAtMerge === undefined ? [] : [reviewedAtMergeText(numbers.reviewedAtMerge)])];

const pageShape = <Detail extends zod.ZodType>(detail: Detail) => ({
  request: trackedWorkPageRequestSchema,
  readAt: timestamp,
  sources: sourceStatusesSchema,
  /** Tiers in display order; the rail lists projects tier by tier in this order. */
  tiers: zod.array(zod.object({ tier: registrationSchema.shape.tier, label: label(64) }).strict()),
  rail: zod.array(railEntrySchema),
  /** The tracked initiatives, first added first; the name is null before the first read. Absent when there are none. */
  initiatives: zod.array(zod.object({ id: itemIdSchema, name: label(500).nullable(), addedBy: pageActorSchema.optional() }).strict()).optional(),
  selection: zod.discriminatedUnion("kind", [
    zod.object({ kind: zod.literal("project"), detail }).strict(),
    zod.object({ kind: zod.literal("missing") }).strict(),
    zod.object({ kind: zod.literal("none") }).strict(),
    /** The selected project's body would push the reply over the size limit, so it is left out. */
    zod.object({ kind: zod.literal("too-large"), itemId: itemIdSchema }).strict(),
  ]),
  /** Sections with no producer yet. Absent means the server did not say, so no section is marked. */
  notSetUp: zod.array(zod.enum(TRACKED_WORK_SECTIONS)).optional(),
  /** Machines that gave no lanes, sorted by name. Absent when every machine reports or the server did not say. */
  notReporting: zod.array(notReportingMachineSchema).optional(),
  /** The connections whose webhook Linear has turned off, sorted by name; at most one per webhook vault row. Absent when there are none. */
  linearUpdatesPaused: zod.array(linearConnectionNameSchema).max(LINEAR_VAULT_MAX_ROWS).optional(),
  /** Lane admission headroom for planning across connected machines; each start still goes through placement. Absent reads as unknown. */
  freeLanes: freeLanesSchema.optional(),
  /** Absent when no number has a source yet; an older page skips it. */
  numbers: boardNumbersSchema.optional(),
});

export const trackedWorkPageSchema = zod.object(pageShape(projectDetailSchema)).strict();
export type TrackedWorkPage = zod.output<typeof trackedWorkPageSchema>;

const revisionSchema = zod.string().regex(/^[A-Za-z0-9_-]{22}$/u);
const cursorSchema = zod.string().regex(/^t1_[A-Za-z0-9_-]{1,200}$/u);
/** A list's length and its revision; a slice names the revision it continues, and a slice of a changed list is answered `stale`. */
const listSchema = zod.object({ rows: count, revision: revisionSchema }).strict();

/**
 * The selected project without its completed history. Members holds every member that is not completed, plus a
 * completed one named by a task mapping, lane, ask or next step. Up to MAX_RETAINED_CROSS_PROJECT_MEMBERS more completed
 * members stay for links from other keels. The web uses the loaded Completed row for class history missing from the summary.
 * Counts cover all confirmed evidence.
 */
export const summaryDetailSchema = projectDetailSchema.omit({ members: true, keelNotes: true, pullRequests: true, notes: true }).extend({
  members: zod.array(memberSchema).nullable(),
  stalled: zod.array(zod.object({ key: label(200), title: label(1000), reason: zod.enum(Object.keys(BOARD_STOP_WORDS) as (keyof typeof BOARD_STOP_WORDS)[]).optional() }).strict()).nullable().optional(),
  /** The open pull requests of finished tickets, each once, which the summary's lists otherwise leave to the slices. Absent when there are none. */
  openPullRequests: zod.array(zod.object({ name: label(200), reviewRound }).strict()).optional(),
  /** Null exactly when members is null. `count` is done keel tasks plus `list.rows`, the completed members outside the keel. */
  completed: zod.object({
    count,
    list: listSchema,
    /** The latest completion across every completed member; on a tie, the first in membership order. */
    latest: zod.object({ issueRef: externalRefSchema, identifier: label(200), completedAt: timestamp }).strict().nullable(),
  }).strict().nullable(),
  /** Null exactly when members is null. `distinct` counts PR refs; `list.rows` counts issue and PR associations. */
  pullRequests: zod.object({ distinct: count, list: listSchema }).strict().nullable(),
  keelNotes: zod.object({ notInKeel: count }).strict(),
  notes: zod.array(zod.discriminatedUnion("code", [
    zod.object({ code: zod.literal("review-state-not-set"), teamId: label(200), members: zod.number().int().positive() }).strict(),
    subjectNote("linked-pr-missing"),
    ...keelNoteSchemas,
  ])),
}).strict();
export type SummaryDetail = zod.output<typeof summaryDetailSchema>;

const trackedWorkSummarySchema = zod.object(pageShape(summaryDetailSchema)).strict();
export type TrackedWorkSummary = zod.output<typeof trackedWorkSummarySchema>;

export const trackedWorkSliceRequestSchema = zod.object({
  directors: directorsSchema,
  project: itemIdSchema,
  list: zod.enum(TRACKED_WORK_LISTS),
  /** The list's revision from the summary on screen. */
  revision: revisionSchema,
  /** Absent for the first slice. */
  cursor: cursorSchema.optional(),
}).strict();
export type TrackedWorkSliceRequest = zod.output<typeof trackedWorkSliceRequestSchema>;

/** One issue and PR association, with the issue's label and task number so the row can be read without the member. */
const pullRequestSliceRowSchema = pullRequestSchema.extend({ identifier: label(200), task: taskNumber.nullable() }).strict();
const rowsOf = <Row extends zod.ZodType>(row: Row) => zod.array(row).max(TRACKED_WORK_SLICE_MAX_ROWS);

export const trackedWorkSliceSchema = zod.object({
  request: trackedWorkSliceRequestSchema,
  readAt: timestamp,
  result: zod.discriminatedUnion("kind", [
    zod.object({ kind: zod.literal("completed"), rows: rowsOf(memberSchema), nextCursor: cursorSchema.nullable() }).strict(),
    zod.object({ kind: zod.literal("pull-requests"), rows: rowsOf(pullRequestSliceRowSchema), nextCursor: cursorSchema.nullable() }).strict(),
    /** The list or cursor no longer matches the project; read the summary and start the list again. */
    zod.object({ kind: zod.literal("stale") }).strict(),
    zod.object({ kind: zod.literal("missing") }).strict(),
  ]),
}).strict();
export type TrackedWorkSlice = zod.output<typeof trackedWorkSliceSchema>;

const refKey = (ref: ExternalRef) => JSON.stringify([ref.connectionId, ref.externalId]);

type PageRole = Exclude<EvidenceRole, "deploy" | "open-links" | "pr-status" | "reviews" | "review-tokens" | "build-tokens" | "workflow" | "workflow-teams">;
type StoredRow<Role extends EvidenceRole> = Exclude<Observation<Role>, { outcome: "unread" }>;
/** One stored scope row and the subject it was read for. */
export type SubjectRow<Role extends EvidenceRole> = Readonly<{ subject: ExternalRef; observation: StoredRow<Role> }>;

/** The host's stored reads for the page's items. Link and merge rows may include old scopes; only current ones count. */
export type SourceEvidence = Readonly<{
  /** `staleAfterMs`, when given, replaces the page-wide limit for that item's reads, so each connection keeps its own interval. */
  items: readonly Readonly<{
    project: Observation<"project">;
    membership: Observation<"membership">;
    linearCredentialsMissing?: boolean;
    staleAfterMs?: Readonly<{ project: number | null; membership: number | null; links?: number | null; keel?: number | null }>;
    /** Present only for an item with a keel source: the read of its current source. */
    keel?: Observation<"keel">;
  }>[];
  links: readonly SubjectRow<"links">[];
  merges: readonly SubjectRow<"merge">[];
}>;

/** `now` is epoch milliseconds from the caller; a null limit never makes that role's confirmations stale. */
export type SourceFreshness = Readonly<{ now: number; staleAfterMs: Readonly<Record<PageRole, number | null>> }>;

/** `subject` is set for link and merge reads; an item's own reads are about the item. */
type CurrentRead = Readonly<{ role: PageRole; observation: Observation<PageRole>; staleAfterMs?: number | null; subject?: ExternalRef; credentialsMissing?: boolean }>;

/**
 * Derives each source's status from the current reads only: each item's project and membership, the links read for
 * each completed member of the latest confirmed membership at its current completion, and the merge read for each
 * PR those links confirm. Rows under any other scope, such as a removed member's, are never counted. An item whose
 * project read confirmed it gone counts only that read.
 */
export function deriveSourceStatuses(evidence: SourceEvidence, freshness: SourceFreshness, prStatuses: readonly Observation<"pr-status">[] = []): SourceStatuses {
  const reads = currentReads(evidence);
  const statusFor = (source: PageSource) => statusOf(reads.filter((read) => sourceOf(read.role) === source), freshness, source === "github" && evidence.items.length > 0 ? prStatuses : []);
  return { linear: statusFor("linear"), github: statusFor("github") };
}

/** Linear answers project, membership and PR link reads; GitHub answers merge and keel reads. */
const sourceOf = (role: PageRole): PageSource => (role === "merge" || role === "keel" ? "github" : "linear");
const rowKey = (subject: ExternalRef, scope: RefreshScope) => JSON.stringify([refKey(subject), scopeKey(scope)]);
const confirmedSnapshot = <Role extends EvidenceRole>(observation: Observation<Role>) =>
  "latest" in observation && observation.confirmed?.outcome === "read" ? observation.confirmed.snapshot : null;

const limit = (staleAfterMs: number | null | undefined) => (staleAfterMs === undefined ? {} : { staleAfterMs });

function currentReads(evidence: SourceEvidence): CurrentRead[] {
  const byScope = <Role extends EvidenceRole>(rows: readonly SubjectRow<Role>[]) =>
    new Map(rows.map((row) => [rowKey(row.subject, row.observation.scope), row.observation]));
  const linkRows = byScope(evidence.links);
  const mergeRows = byScope(evidence.merges);
  const reads = new Map<string, CurrentRead>();
  const current = <Role extends "links" | "merge">(role: Role, rows: ReadonlyMap<string, StoredRow<Role>>, subject: ExternalRef, scope: ScopeFor<Role>, staleAfterMs?: number | null, credentialsMissing = false) => {
    const key = rowKey(subject, scope);
    const observation: Observation<Role> = rows.get(key) ?? { outcome: "unread" };
    reads.set(key, { role, observation, subject, credentialsMissing, ...limit(staleAfterMs) });
    return observation;
  };
  const itemReads = evidence.items.flatMap((item): CurrentRead[] => {
    const credentialsMissing = item.linearCredentialsMissing === true;
    const project: CurrentRead = { role: "project", observation: item.project, credentialsMissing, ...limit(item.staleAfterMs?.project) };
    if ("latest" in item.project && item.project.confirmed?.outcome === "absent") return [project];
    for (const member of confirmedSnapshot(item.membership)?.members ?? []) {
      if (member.presence !== "present" || member.completion === null) continue;
      const { issueRef: memberRef, completion } = member;
      const links = current("links", linkRows, memberRef, { role: "links", completion }, item.staleAfterMs?.links, credentialsMissing);
      for (const { prRef, linkGeneration } of confirmedSnapshot(links)?.links ?? []) {
        current("merge", mergeRows, prRef, { role: "merge", memberRef, completion, linkGeneration });
      }
    }
    const keel: CurrentRead[] = item.keel === undefined ? [] : [{ role: "keel", observation: item.keel, ...limit(item.staleAfterMs?.keel) }];
    return [project, { role: "membership", observation: item.membership, credentialsMissing, ...limit(item.staleAfterMs?.membership) }, ...keel];
  });
  // A refused read is neither failed nor unread, and its old copy cannot make a source stale.
  return [...itemReads, ...reads.values()].filter(({ observation }) => !isRefused(observation));
}

const isRefused = (observation: Observation<EvidenceRole>): boolean => "latest" in observation && observation.latest.failure === GITHUB_NO_ACCESS;

/** A read the footer counts as failed; `subject` is null for an item's project, membership and keel reads. */
export type FailedSourceRead = Readonly<{ role: PageRole; subject: ExternalRef | null; failure: string | null }>;

/** The current reads whose latest attempt failed, the same ones `deriveSourceStatuses` counts. */
export function failedSourceReads(evidence: SourceEvidence): FailedSourceRead[] {
  return currentReads(evidence).flatMap((read) => (isFailedRead(read) && "latest" in read.observation && read.observation.latest.outcome === "failed"
    ? [{ role: read.role, subject: read.subject ?? null, failure: read.observation.latest.failure }]
    : []));
}

/** A final merge read is never read again, so its age says nothing about how fresh the source is. */
function isFinalMerge({ role, observation }: CurrentRead): boolean {
  const snapshot = role === "merge" ? confirmedSnapshot(observation) : null;
  return snapshot !== null && "state" in snapshot && isFinalMergeSnapshot(snapshot);
}

/** A read whose latest attempt failed. A keel never accepted whose change has no tasks.md yet waits for a merge; an archived one is a failure. */
function isFailedRead({ role, observation }: CurrentRead): boolean {
  if (!("latest" in observation) || observation.latest.outcome !== "failed") return false;
  return role !== "keel" || observation.latest.failure !== KEEL_NOT_FOUND || observation.lastGood !== null;
}

function latestReadAt(confirmedAt: string, credentialsMissing: boolean, previous: string | null): string | null {
  if (credentialsMissing) return previous;
  return previous === null || Date.parse(confirmedAt) > Date.parse(previous) ? confirmedAt : previous;
}

function statusOf(reads: readonly CurrentRead[], freshness: SourceFreshness, prStatuses: readonly Observation<"pr-status">[]): SourceStatus {
  let failedOrUnread = 0;
  let failed = 0;
  let oldestAgingAt: string | null = null;
  let oldestConfirmedAt: string | null = null;
  let lastReadAt: string | null = null;
  let stale = false;
  const older = (candidate: string, current: string | null) => (current === null || Date.parse(candidate) < Date.parse(current) ? candidate : current);
  const pageReads = reads.map((read) => ({
    observation: read.observation,
    credentialsMissing: read.credentialsMissing === true,
    failed: isFailedRead(read), final: isFinalMerge(read),
    staleAfterMs: read.staleAfterMs === undefined ? freshness.staleAfterMs[read.role] : read.staleAfterMs,
  }));
  const statusReads = prStatuses.flatMap((observation) => "latest" in observation && !isRefused(observation)
    ? [{ observation, credentialsMissing: false, failed: observation.latest.outcome === "failed", final: observation.confirmed?.snapshot?.state === "merged", staleAfterMs: null }]
    : []);
  for (const { observation, credentialsMissing, failed: readFailed, final, staleAfterMs } of [...pageReads, ...statusReads]) {
    if (!("latest" in observation)) {
      failedOrUnread += 1;
      continue;
    }
    if (readFailed) {
      failedOrUnread += 1;
      failed += 1;
    }
    const confirmedAt = observation.confirmed?.readAt;
    if (confirmedAt === undefined) continue;
    lastReadAt = latestReadAt(confirmedAt, credentialsMissing, lastReadAt);
    oldestConfirmedAt = older(confirmedAt, oldestConfirmedAt);
    if (final) continue;
    oldestAgingAt = older(confirmedAt, oldestAgingAt);
    if (staleAfterMs !== null && freshness.now - Date.parse(confirmedAt) > staleAfterMs) stale = true;
  }
  if (oldestConfirmedAt === null) {
    return failed === 0
      ? { state: "not-read-yet", oldestConfirmedAt: null, failedOrUnread, lastReadAt }
      : { state: "partial", oldestConfirmedAt: null, failedOrUnread, lastReadAt };
  }
  if (stale && oldestAgingAt !== null) return { state: "stale", oldestConfirmedAt: oldestAgingAt, failedOrUnread, lastReadAt };
  // With a failure, no time beats a final read's date; with none, every read is confirmed and the page still needs one.
  if (failedOrUnread > 0) return { state: "partial", oldestConfirmedAt: oldestAgingAt, failedOrUnread, lastReadAt };
  return { state: "connected", oldestConfirmedAt: oldestAgingAt ?? oldestConfirmedAt, failedOrUnread: 0, lastReadAt };
}

export type PageCodecResult<Value> =
  | Readonly<{ ok: true; value: Value }>
  | Readonly<{ ok: false; failure: "too-large" | "not-json" | "invalid"; detail: string }>;

const byteLength = (json: string) => new TextEncoder().encode(json).byteLength;
const tooLarge = (size: number, limit: number) => ({ ok: false, failure: "too-large", detail: `${size} bytes, limit ${limit}` }) as const;

function encodeWith(schema: zod.ZodType, limit: number, value: unknown): PageCodecResult<string> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) return { ok: false, failure: "invalid", detail: zod.prettifyError(parsed.error) };
  const json = JSON.stringify(parsed.data);
  const size = byteLength(json);
  return size > limit ? tooLarge(size, limit) : { ok: true, value: json };
}

/**
 * Drops what a newer server added: keys the schema does not name and `notSetUp` entries that are not known sections.
 * Only these are dropped; the schema still validates every value it knows.
 */
function withoutUnknown(raw: unknown, issues: readonly zod.core.$ZodIssue[]): unknown {
  const nodeAt = (path: readonly PropertyKey[]) =>
    path.reduce<unknown>((node, key) => (typeof node === "object" && node !== null ? Reflect.get(node, key) : undefined), raw);
  for (const issue of issues) {
    if (issue.code !== "unrecognized_keys") continue;
    const node = nodeAt(issue.path);
    if (typeof node === "object" && node !== null) for (const key of issue.keys) Reflect.deleteProperty(node, key);
  }
  if (typeof raw === "object" && raw !== null && "notSetUp" in raw && Array.isArray(raw.notSetUp)) {
    const known: readonly unknown[] = TRACKED_WORK_SECTIONS;
    raw.notSetUp = raw.notSetUp.filter((entry: unknown) => typeof entry !== "string" || known.includes(entry));
  }
  return raw;
}

function decodeWith<Value>(schema: zod.ZodType<Value>, limit: number, json: string, tolerant = false): PageCodecResult<Value> {
  const size = byteLength(json);
  if (size > limit) return tooLarge(size, limit);
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    return { ok: false, failure: "not-json", detail: error instanceof Error ? error.message : String(error) };
  }
  let parsed = schema.safeParse(raw);
  if (!parsed.success && tolerant) parsed = schema.safeParse(withoutUnknown(raw, parsed.error.issues));
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, failure: "invalid", detail: zod.prettifyError(parsed.error) };
}

/** The route's side: validate, serialize and refuse a reply over the size limit. */
export const encodeTrackedWorkPage = (page: unknown) => encodeWith(trackedWorkPageSchema, TRACKED_WORK_PAGE_MAX_BYTES, page);

/** The browser's side: refuse an oversized reply before parsing it, then validate. */
export const decodeTrackedWorkPage = (json: string) => decodeWith(trackedWorkPageSchema, TRACKED_WORK_PAGE_MAX_BYTES, json);

/**
 * Browser-side when the server may be newer: like `decodeTrackedWorkPage`, except it skips only unknown keys and unknown `notSetUp` entries.
 * A new value in an existing enum or a new union variant still fails on an older open page until it reloads, so a PR that adds one says so in its body and deploy notes.
 */
export const decodeTrackedWorkPageTolerant = (json: string) => decodeWith(trackedWorkPageSchema, TRACKED_WORK_PAGE_MAX_BYTES, json, true);

/** The request's canonical JSON; the browser sends it and compares the reply's echoed request with it. */
export const encodeTrackedWorkPageRequest = (request: unknown) =>
  encodeWith(trackedWorkPageRequestSchema, TRACKED_WORK_REQUEST_MAX_BYTES, request);

export const decodeTrackedWorkPageRequest = (json: string) =>
  decodeWith(trackedWorkPageRequestSchema, TRACKED_WORK_REQUEST_MAX_BYTES, json);

/** The summary takes the page's request; its codecs refuse anything over the summary cap. */
export const encodeTrackedWorkSummary = (summary: unknown) => encodeWith(trackedWorkSummarySchema, TRACKED_WORK_SUMMARY_MAX_BYTES, summary);
export const decodeTrackedWorkSummary = (json: string) => decodeWith(trackedWorkSummarySchema, TRACKED_WORK_SUMMARY_MAX_BYTES, json);
/** The browser's side of the summary and slice, tolerant of a newer server, like `decodeTrackedWorkPageTolerant`. */
export const decodeTrackedWorkSummaryTolerant = (json: string) => decodeWith(trackedWorkSummarySchema, TRACKED_WORK_SUMMARY_MAX_BYTES, json, true);
export const decodeTrackedWorkSliceTolerant = (json: string) => decodeWith(trackedWorkSliceSchema, TRACKED_WORK_SLICE_MAX_BYTES, json, true);
export const encodeTrackedWorkSlice = (slice: unknown) => encodeWith(trackedWorkSliceSchema, TRACKED_WORK_SLICE_MAX_BYTES, slice);
export const decodeTrackedWorkSlice = (json: string) => decodeWith(trackedWorkSliceSchema, TRACKED_WORK_SLICE_MAX_BYTES, json);
const anySliceRequestSchema = zod.union([trackedWorkSliceRequestSchema, reviewTokensListRequestSchema, boardListRequestSchema, readinessStartsRequestSchema]);
export const encodeTrackedWorkSliceRequest = (request: unknown) =>
  encodeWith(anySliceRequestSchema, TRACKED_WORK_REQUEST_MAX_BYTES, request);
export const decodeTrackedWorkSliceRequest = (json: string) =>
  decodeWith(anySliceRequestSchema, TRACKED_WORK_REQUEST_MAX_BYTES, json);
/** The answer to the list request, in the slice's frame and under its caps. */
export const encodeReviewTokensList = (list: unknown) => encodeWith(reviewTokensListSchema, TRACKED_WORK_SLICE_MAX_BYTES, list);
export const decodeReviewTokensListTolerant = (json: string) => decodeWith(reviewTokensListSchema, TRACKED_WORK_SLICE_MAX_BYTES, json, true);
export const encodeReadinessStarts = (list: unknown) => encodeWith(readinessStartsSchema, TRACKED_WORK_SLICE_MAX_BYTES, list);
export const decodeReadinessStartsTolerant = (json: string) => decodeWith(readinessStartsSchema, TRACKED_WORK_SLICE_MAX_BYTES, json, true);
export const encodeBoardList = (list: unknown) => encodeWith(boardListSchema, TRACKED_WORK_SLICE_MAX_BYTES, list);
export const decodeBoardListTolerant = (json: string) => decodeWith(boardListSchema, TRACKED_WORK_SLICE_MAX_BYTES, json, true);
