import { KEEL_WAITS_FOR_MAX, type ExternalRef, type WorkflowCategory } from "@cairn/contract/tracked-work";
import { refKey } from "./tracked-work-keys.ts";
import type { OutsideBlocker } from "./tracked-work-outside-tickets.ts";
import { unmarked } from "./tracked-work-ticket-requirements.ts";

/** One read of a blocking issue, keyed by Linear's issue ID so renames still match. */
export type BlockerSnapshot = Readonly<{ issueRef: ExternalRef; identifier: string; category: WorkflowCategory }>;
/** Whether the newest read that knows a blocker (by issue ID) shows it open, its category, and the key that read saw. */
export type BlockerState = (blocker: BlockerSnapshot, since: number) => Readonly<{ open: boolean; identifier: string; category: WorkflowCategory }>;

/** Fixed words stored when a ticket description starts with "Waits for:" or "Trigger:" and gives no text after it. */
export const DESCRIPTION_WAIT_EMPTY = "no reason given";

/** A confirmed open earlier task in a plan. */
export type PlanTaskHold = Readonly<{ task: string; ticket: string | null }>;
/** What the start of a ticket's description says it waits for; undefined means not read, null means read with none. */
export type DescriptionWait = Readonly<{ words: string }> | null | undefined;
/** Open Linear blocker keys; undefined means blockers were not read. */
export type OpenBlockers = readonly string[] | undefined;

export type ReadinessFacts = Readonly<{
  planTasks: readonly PlanTaskHold[];
  planEvents: readonly string[];
  earlierTaskUnread: boolean;
  descriptionWait: DescriptionWait;
  blockers: OpenBlockers;
}>;

export type ReadinessVerdict =
  | Readonly<{ kind: "held"; by: "plan-task"; task: string; ticket: string | null }>
  | Readonly<{ kind: "held"; by: "plan-event"; event: string }>
  | Readonly<{ kind: "held"; by: "description"; wait: string }>
  | Readonly<{ kind: "held"; by: "blocker"; blockers: readonly string[] }>
  | Readonly<{ kind: "not-read"; missing: "earlier-task" | "description" | "blockers" }>
  | Readonly<{ kind: "ready" }>;

const WAIT_PREFIX = /^(?:waits for|trigger):(.*)$/iu;
const LEAD_MARKS = /^(?:(?:[>#]+|[-*+]|\d{1,9}[.)])[ \t]+)+/u;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/u;

const stripLine = (line: string): string => unmarked(line.trim().replace(LEAD_MARKS, "")).replace(LEAD_MARKS, "").trim();

function boundWords(raw: string): string {
  const singleLine = raw.replace(/\s+/gu, " ").trim().slice(0, KEEL_WAITS_FOR_MAX).replace(/[\uD800-\uDBFF]$/u, "").trim();
  return singleLine === "" ? DESCRIPTION_WAIT_EMPTY : singleLine;
}

function afterMetadata(lines: readonly string[]): number {
  let index = lines.findIndex((line) => line.trim() !== "");
  while (index !== -1 && /^(?:dedupe_key|searched):/iu.test(unmarked(lines[index]!))) {
    const next = lines.slice(index + 1).findIndex((line) => line.trim() !== "");
    index = next === -1 ? -1 : index + next + 1;
  }
  return index;
}

function waitSectionIndex(lines: readonly string[], start: number): number {
  let fence: string | null = null;
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (fence !== null) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(line)?.[1];
      if (close !== undefined && close[0] === fence[0] && close.length >= fence.length) fence = null;
      continue;
    }
    const marker = FENCE_OPEN.exec(line)?.[1];
    if (marker !== undefined) {
      fence = marker;
      continue;
    }
    if (/^ {0,3}#{1,6}[ \t]+/u.test(line) && WAIT_PREFIX.test(stripLine(line))) return index;
    if (/^(?:\*\*(?:waits for|trigger)(?::\*\*|\*\*:)(?:[ \t]+.*)?|(?:waits for|trigger):)[ \t]*$/iu.test(line)) return index;
  }
  return -1;
}

/**
 * Words after a leading wait or standalone wait label outside a code fence, or null when there is none.
 * Takes the next non-empty line when the label stops at the colon.
 */
function readDescriptionWait(description: string | null): Readonly<{ words: string; kind: "wait" | "trigger" }> | null {
  if (description === null) return null;
  const lines = description.split(/\r?\n/u);
  let firstIndex = afterMetadata(lines);
  if (firstIndex === -1) return null;
  let match = FENCE_OPEN.test(lines[firstIndex]!) ? null : WAIT_PREFIX.exec(stripLine(lines[firstIndex]!));
  if (match === null) {
    firstIndex = waitSectionIndex(lines, firstIndex);
    if (firstIndex === -1) return null;
    match = WAIT_PREFIX.exec(stripLine(lines[firstIndex]!));
  }
  if (match === null) return null;
  const kind = /^trigger:/iu.test(match[0]) ? "trigger" : "wait";
  const sameLine = match[1]!.trim();
  if (sameLine !== "") return { words: boundWords(sameLine), kind };
  for (const later of lines.slice(firstIndex + 1)) {
    if (FENCE_OPEN.test(later) || /^ {0,3}#{1,6}[ \t]/u.test(later)) break;
    const cleaned = stripLine(later);
    if (cleaned !== "") return { words: boundWords(cleaned), kind };
  }
  return { words: DESCRIPTION_WAIT_EMPTY, kind };
}

export function descriptionWaitFields(description: string | null): Readonly<{ descriptionWait: string | null; descriptionWaitKind?: "wait" | "trigger" }> {
  const wait = readDescriptionWait(description);
  return wait === null ? { descriptionWait: null } : { descriptionWait: wait.words, descriptionWaitKind: wait.kind };
}

export const parseDescriptionWait = (description: string | null): string | null => descriptionWaitFields(description).descriptionWait;

/** Wraps a stored optional wait text so no wait text can imitate unread. */
export const descriptionWaitOf = (stored: string | null | undefined): DescriptionWait =>
  stored === undefined ? undefined : stored === null ? null : { words: stored };

/** Maps stored outside blockers into snapshots on their connection for `openBlockers`. */
export const outsideBlockerSnapshots = (connectionId: string, blockers: readonly OutsideBlocker[]): BlockerSnapshot[] =>
  blockers.map(({ issueId, identifier, category }) => ({ issueRef: { connectionId, externalId: issueId }, identifier, category }));

/** The current keys of the blockers still open at the newest read that knows each one. */
export function openBlockers(
  blockers: readonly BlockerSnapshot[],
  members: ReadonlyMap<string, BlockerSnapshot> | null,
  blockerState: BlockerState,
  readMs: number,
): string[] {
  return blockers.flatMap((blocker) => {
    const state = blockerState(members?.get(refKey(blocker.issueRef)) ?? blocker, readMs);
    return state.open ? [state.identifier] : [];
  });
}

/**
 * Judges whether a not-started ticket is ready, held or not read, from plain facts alone.
 * Order: plan task, plan event, start of the description, blocker, unread, ready.
 */
export function judgeReadiness(facts: ReadinessFacts): ReadinessVerdict {
  const [firstTask] = facts.planTasks;
  if (firstTask !== undefined) return { kind: "held", by: "plan-task", task: firstTask.task, ticket: firstTask.ticket };
  const [firstEvent] = facts.planEvents;
  if (firstEvent !== undefined) return { kind: "held", by: "plan-event", event: firstEvent };
  if (facts.descriptionWait != null) return { kind: "held", by: "description", wait: facts.descriptionWait.words };
  if (facts.blockers !== undefined && facts.blockers.length > 0) return { kind: "held", by: "blocker", blockers: facts.blockers };
  if (facts.earlierTaskUnread) return { kind: "not-read", missing: "earlier-task" };
  if (facts.descriptionWait === undefined) return { kind: "not-read", missing: "description" };
  if (facts.blockers === undefined) return { kind: "not-read", missing: "blockers" };
  return { kind: "ready" };
}
