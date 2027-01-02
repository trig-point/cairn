import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { parseLinearTarget } from "@cairn/contract";
import type { ExternalRef, WorkflowOverride } from "@cairn/contract/tracked-work";
import { failedReadText, workflowProblemLines, type NamedOrchestrator, type NotReportingReason, type PageActor, type ProjectDetail, type ProjectStatus, type RailEntry, type SummaryDetail, type TrackedWorkPage, type TrackedWorkSection } from "@cairn/contract/tracked-work-page";
import { formatEasternDate } from "../../shared/easternTime.ts";
import { refKey } from "./issuesBottomModel.ts";
import type { TrackedWorkRegisterOutcome } from "../transport/index.ts";

/** Sections the read marks as having no producer yet; a page that does not say marks none. */
export const sectionsNotSetUp = (page: TrackedWorkPage): ReadonlySet<TrackedWorkSection> => new Set(page.notSetUp ?? []);

export const SECTION_LABELS: Readonly<Record<TrackedWorkSection, string>> = {
  lanes: "Lanes", assignments: "Assignments", asks: "Asks", keel: "Keel", mirror: "Mirror", reviewRounds: "Review rounds", merge: "Merge state", directors: "Directors",
};

/** The dot class for a status; project tones reuse the Fleet dots but never the Fleet words. */
type StatusTone = "tone-ok" | "tone-caution" | "tone-needs-human" | "tone-ink-2" | "tone-ink-3";

export interface StatusView {
  readonly word: string;
  readonly tone: StatusTone;
  /** The reason, or the nonzero counts for In progress. */
  readonly detail: string | null;
  /** Set when the project is past its tier's neglect window. */
  readonly stale?: string;
}

const countWord = (count: number, singular: string, plural: string) => `${count} ${count === 1 ? singular : plural}`;
export const needYouText = (count: number) => (count > 0 ? countWord(count, "needs you", "need you") : null);

/** The wording for a stale project, or nothing for a fresh or unconfigured one. */
const staleText = ({ status, anchorAt }: RailEntry["staleness"]) => (status === "stale" ? { stale: `· no progress since ${formatEasternDate(anchorAt)}` } : {});

/**
 * Project status words. A project is never In review; review is a ticket row state. The need-you count comes from
 * question lanes and asks, so it shows even while asks are not set up; the blocked count comes from Linear.
 */
export function statusText(status: ProjectStatus, staleness?: RailEntry["staleness"]): StatusView {
  const note = staleness === undefined ? {} : staleText(staleness);
  switch (status.word) {
    case "abandoned": return { word: "Abandoned", tone: "tone-ink-3", detail: null };
    case "not-read-yet": return { word: "Not read yet", tone: "tone-ink-2", detail: null };
    case "missing": return { word: "Missing", tone: "tone-needs-human", detail: status.reason };
    case "done": return { word: "Done", tone: "tone-ok", detail: null };
    case "blocked": {
      const machines = status.notConnected === undefined ? null : `${status.notConnected.join(", ")} not connected`;
      return { word: "Blocked", tone: "tone-needs-human", detail: [status.reason, needYouText(status.needYou ?? 0), machines].filter((part) => part !== null).join(" · "), ...note };
    }
    case "in-progress": {
      const counts = [
        status.blocked > 0 ? `${status.blocked} blocked` : null,
        needYouText(status.needYou),
      ].filter((part) => part !== null);
      return { word: "In progress", tone: "tone-ok", detail: counts.length === 0 ? null : counts.join(", "), ...note };
    }
    case "idle": {
      const machines = status.notConnected === undefined ? null : `${status.notConnected.join(", ")} not connected`;
      const parts = [status.reason, ...(status.blocked === undefined || status.blocked === 0 ? [] : [`${status.blocked} blocked`]), needYouText(status.needYou ?? 0), machines].filter((part) => part !== null);
      return { word: "Idle", tone: "tone-caution", detail: parts.join(" · "), ...note };
    }
    case "ready-to-deploy": return { word: "Ready to deploy", tone: "tone-ok", detail: needYouText(status.needYou ?? 0), ...note };
    case "not-started": return { word: "Not started", tone: "tone-ink-2", detail: needYouText(status.needYou ?? 0), ...note };
  }
}

/** "2 of 5 lanes", or "2 lanes" until the admission owner supplies the limit. */
export function lanesText(lanes: RailEntry["lanes"], setUp = true): string {
  if (!setUp) return "Lanes not set up";
  const lanesWord = (count: number) => countWord(count, "lane", "lanes");
  return lanes.limit === null ? lanesWord(lanes.inUse) : `${lanes.inUse} of ${lanesWord(lanes.limit)}`;
}

const NOT_REPORTING_TEXT = {
  "offline": `Offline. Start the machine or its ${PRODUCT_NAME} connector.`,
  "never-connected": "Never connected. Finish setup on this machine.",
  "connector-too-old": `${PRODUCT_NAME} is too old here to report lanes. Update ${PRODUCT_NAME} on this machine.`,
  "roster-not-sent": `Has not sent its lane list. If this lasts, check Herdr and ${PRODUCT_NAME} there.`,
  "roster-stale": "Lane list is out of date. Check the machine's connection.",
  "host-not-set-up": "This host has no connector set up.",
} as const satisfies Readonly<Record<NotReportingReason, string>>;

/** The line for a machine that gave no lanes, chosen by its reason code and never by parsing a sentence. */
export const notReportingText = (reason: NotReportingReason): string => NOT_REPORTING_TEXT[reason];

/** Why the named orchestrator is not shown with a machine; a running one shows its machine instead. */
export const ORCHESTRATOR_STATE_TEXT = {
  ambiguous: "More than one running", unknown: "Status unknown", "not-running": "Not running",
} as const satisfies Readonly<Record<Exclude<NamedOrchestrator["state"], "running">, string>>;

/** What the menu says when a choice was not stored, may not have been, or saved without the Orchestrator role. */
export const SAVE_TEXT = {
  refused: "Could not save",
  unknown: "Not known if saved",
  "saved-role-missing": "Saved, but its role isn't Orchestrator",
} as const;

/** The stored name comes first, so a project never shows the lanes' guess while the operator has named someone, and the guess is marked. */
export function orchestratorText({ namedOrchestrator: named, orchestrator }: Pick<RailEntry, "namedOrchestrator" | "orchestrator">): string {
  if (named !== undefined && named.state !== "running") return `${named.name} · ${ORCHESTRATOR_STATE_TEXT[named.state]}`;
  return orchestrator === null ? "No orchestrator" : `${orchestrator.name}${named === undefined ? " (from lanes)" : ""} · ${orchestrator.node}`;
}

const actorText = (actor: PageActor): string => actor.kind === "director" ? actor.name ?? "director" : actor.kind;

/** Who added the project and who last set its orchestrator. A part that was never recorded is left out. */
export function recordText({ addedBy, orchestratorSetBy }: Pick<ProjectDetail, "addedBy" | "orchestratorSetBy">): string | undefined {
  const parts = [
    ...(addedBy === undefined ? [] : [`Added by: ${actorText(addedBy)}`]),
    ...(orchestratorSetBy === undefined ? [] : [`Orchestrator set by: ${actorText(orchestratorSetBy)}`]),
  ];
  return parts.length === 0 ? undefined : parts.join(" · ");
}

/** The Linear workspace in a project's URL, or null if the project has not been read yet. */
export function workspaceName(project: RailEntry["project"]): string | null {
  return project === null ? null : parseLinearTarget(project.url)?.workspace ?? null;
}

/** The project's name, or its registered words until a read confirms the project. */
export function projectName(entry: RailEntry): string {
  return entry.project?.name ?? entry.words;
}

/** The form's one line for a register outcome, chosen by outcome kind and error code, never by message text. */
export function registerText(outcome: TrackedWorkRegisterOutcome): string {
  switch (outcome.kind) {
    case "registered": return outcome.created ? "Tracking" : "Already tracked, nothing changed";
    case "invalid-input": return "Not a Linear project or initiative";
    case "unknown": return "Not known if saved";
    case "failed": return "Not saved";
    case "refused": break;
  }
  switch (outcome.code) {
    case "validation-failed":
      if (outcome.fieldPath === "registration.workspace") return "Paste the URL from a connected Linear workspace";
      return outcome.fieldPath === "registration.projectRef.connectionId" ? "No single Linear connection" : "Not a Linear project or initiative";
    case "unauthorized": return "Access denied";
    case "not-configured": return "Linear not set up";
    case "unknown-message-type":
    case "not-implemented": return "Tracked work not available";
    default: return "Not saved";
  }
}

type ProjectNote = ProjectDetail["notes"][number] | SummaryDetail["notes"][number];
type KeelCheckNote = Extract<ProjectNote, { code: "keel-check-unavailable" }>;

const KEEL_CHECK_READS = { keel: "keel", membership: "issue list" } as const satisfies Readonly<Record<KeelCheckNote["read"], string>>;
const KEEL_CHECK_REASONS = {
  unread: "not read yet", absent: "not found", failed: "not read", stale: "out of date", "behind-membership": "older than the issue list",
} as const satisfies Readonly<Record<KeelCheckNote["reason"], string>>;
const withFailure = (line: string, failure: string | null) => (failure === null ? line : `${line}: ${failure}`);

/** The line for one note; `name` gives a ticket's identifier from its ref. */
export function noteText(note: ProjectNote, name: (ref: ExternalRef) => string): string {
  switch (note.code) {
    case "review-state-not-set": return `Review state not set for ${"members" in note ? countWord(note.members, "issue", "issues") : name(note.subject)}`;
    case "linked-pr-missing": return `PR ${note.subject.externalId} not found`;
    case "keel-check-unavailable": return withFailure(`Keel check skipped: ${KEEL_CHECK_READS[note.read]} ${KEEL_CHECK_REASONS[note.reason]}`, note.failure);
    case "ticket-not-in-keel": return `${name(note.subject)} is not in the keel`;
    case "task-without-ticket": return `Task ${note.task} has no ticket`;
    case "keel-ticket-not-member": return `Task ${note.task} names ${note.ticket}, not a project issue`;
    case "task-state-disagrees": return `Task ${note.task} is ${note.checked ? `ticked but ${name(note.subject)} is not done` : `not ticked but ${name(note.subject)} is closed`}`;
    case "wait-missing-from-keel": return note.trigger ? `Task ${note.task} (${note.ticket}) is trigger-gated and belongs in Known issues` : `Task ${note.task} omits ${note.ticket}'s wait`;
    case "dependency-disagrees": return `${note.blocker} blocks ${note.ticket} ${note.planHasReverse ? "in Linear, the plan has the reverse" : "only in Linear"}`;
  }
}

/**
 * The selected project's owners without access, failed reads and notes, as separate lists; a summary's notes replace the page's. A keel
 * check skipped for a failed read is left out when that read is listed, so its reason shows once.
 */
export function projectNoteLines(detail: ProjectDetail, summary: SummaryDetail | null): Readonly<{ noAccess: string[]; failedReads: string[]; notes: string[] }> {
  const identifiers = new Map((detail.members ?? []).map((member) => [refKey(member.issueRef), member.identifier]));
  const name = (ref: ExternalRef) => identifiers.get(refKey(ref)) ?? ref.externalId;
  const failed = detail.failedReads ?? [];
  const listed = (note: ProjectNote) => note.code === "keel-check-unavailable" && note.reason === "failed" && failed.some(({ read }) => read === note.read);
  const noAccess = (detail.noAccess ?? []).map((owner) => `No access to ${owner} on GitHub`);
  const problems = workflowProblemLines((summary ?? detail).workflow, detail.noAccess);
  return { noAccess, failedReads: [...failed.map(failedReadText), ...problems.failedReads],
    notes: [...(summary?.notes ?? detail.notes).filter((note) => !listed(note)).map((note) => noteText(note, name)), ...problems.notes] };
}

const unreadProblem = (workflow: ProjectDetail["workflow"]) =>
  workflow?.problems.some((problem) => problem.kind === "access" || (problem.kind === "read" && problem.absent !== true)) ?? false;

/** Short label saying where a project's post-merge statuses come from. */
export function workflowSourceText(workflow: ProjectDetail["workflow"]): string {
  const source = workflow?.source;
  const empty = (workflow?.statuses.length ?? 0) === 0;
  if (source?.kind === "repository") return empty ? `${source.repository} (${unreadProblem(workflow) ? "not read" : "none"})` : source.repository;
  if (source?.kind === "statuses") return "Project list";
  if (workflow === undefined) return "Not read";
  if (empty) return unreadProblem(workflow) ? "Not read" : "None";
  return "Project repository";
}

export type WorkflowSaveState =
  | { readonly kind: "none" | "saving" }
  | { readonly kind: "saved" | "unknown"; readonly value: WorkflowOverride | null; readonly over: ProjectDetail["workflow"] }
  | { readonly kind: "refused"; readonly reason: string; readonly fieldPath: string | null };

/** Shows a saved override immediately until a newer page arrives, matching OrchestratorPicker. */
export function effectiveWorkflow(workflow: ProjectDetail["workflow"], save: WorkflowSaveState): ProjectDetail["workflow"] {
  if (save.kind !== "saved" || save.over !== workflow) return workflow;
  if (save.value === null) return undefined;
  if (save.value.kind === "statuses") return { statuses: [], problems: [], source: save.value };
  return { statuses: [], problems: [{ kind: "read", text: "Not read" }], source: save.value };
}

/** Builds a workflow override from form fields, trimming names and omitting blank optional fields. */
export function workflowDraftValue(draft: Readonly<{ mode: "repository" | "statuses"; repository: string; onMerge: string; statuses: string; onDeploy: string; onVerify: string }>): WorkflowOverride {
  if (draft.mode === "repository") return { kind: "repository", repository: draft.repository.trim() };
  const list = draft.statuses.split(/\r?\n/u).map((part) => part.trim()).filter((part) => part !== "");
  const onDeploy = draft.onDeploy.trim();
  const onVerify = draft.onVerify.trim();
  return { kind: "statuses", postMerge: { ...(list.length === 0 ? {} : { statuses: list }), onMerge: draft.onMerge.trim(),
    ...(onDeploy === "" ? {} : { onDeploy }), ...(onVerify === "" ? {} : { onVerify }) } };
}
