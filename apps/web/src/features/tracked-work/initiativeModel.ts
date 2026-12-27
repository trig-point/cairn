import type { ProjectStatus, RailEntry, TrackedWorkPage } from "@cairn/contract/tracked-work-page";

import { statusText, type StatusView } from "./railText.ts";

/**
 * A project's states, the most urgent first. Someone waiting for the operator stands above an unread project, and an
 * unread one above every other state that reads as fine.
 */
export const INITIATIVE_STATE_ORDER = [
  "missing", "blocked", "needs-you", "not-read-yet", "in-progress", "not-started", "done", "abandoned",
] as const satisfies readonly (ProjectStatus["word"] | "needs-you")[];

const stateOf = (status: ProjectStatus): (typeof INITIATIVE_STATE_ORDER)[number] =>
  status.word === "in-progress" && status.needYou > 0 ? "needs-you" : status.word;

/** The word on the head. Finished projects beside unstarted ones are work under way, not "Not started". */
function headStatus(projects: readonly RailEntry[]): StatusView {
  const state = INITIATIVE_STATE_ORDER.find((candidate) => projects.some(({ status }) => stateOf(status) === candidate))!;
  if (state === "not-started" && projects.some(({ status }) => status.word === "done")) return statusText({ word: "in-progress", blocked: 0, needYou: 0 });
  return statusText(projects.find(({ status }) => stateOf(status) === state)!.status);
}

export interface Initiative {
  readonly id: string;
  /** Null before the initiative's first read. */
  readonly name: string | null;
  /** Its projects on the rail, in the rail's order. */
  readonly projects: readonly RailEntry[];
}

/** Every tracked initiative, the ones with projects in the rail's order and the empty ones after them. */
export function initiatives(page: TrackedWorkPage): readonly Initiative[] {
  const found = new Map<string, { id: string; name: string | null; projects: RailEntry[] }>();
  for (const entry of page.rail) {
    if (entry.initiative === undefined) continue;
    const known = found.get(entry.initiative.id);
    if (known === undefined) found.set(entry.initiative.id, { id: entry.initiative.id, name: entry.initiative.name, projects: [entry] });
    else known.projects.push(entry);
  }
  const empty = (page.initiatives ?? []).filter(({ id }) => !found.has(id)).map(({ id, name }) => ({ id, name, projects: [] }));
  return [...found.values(), ...empty];
}

export const needsAttention = ({ status }: RailEntry): boolean =>
  status.word === "missing" || status.word === "blocked" || ("needYou" in status && (status.needYou ?? 0) > 0);

export interface InitiativeReading {
  /** Null for an initiative without projects. */
  readonly status: StatusView | null;
  readonly line: string;
}

/** What the head says about its projects. */
export function initiativeReading({ name, projects }: Initiative): InitiativeReading {
  if (projects.length === 0) return { status: null, line: name === null ? "Not read yet" : "No projects yet" };
  const shown = headStatus(projects);
  const unread = projects.filter(({ status }) => status.word === "not-read-yet").length;
  const attention = projects.filter(needsAttention).length;
  return {
    // One project's reason or counts would read as the whole initiative's.
    status: { word: shown.word, tone: shown.tone, detail: unread > 0 && shown.word !== "Not read yet" ? `${unread} not read yet` : null },
    line: attention === 0 ? "Nothing needs attention" : `${attention} of ${projects.length} ${attention === 1 ? "needs" : "need"} attention`,
  };
}

/** The name on the head; an initiative has none before its first read. */
export const initiativeName = ({ name }: Initiative): string => name ?? "Initiative";

/** Ready tickets with no lane in one project; null when that is not known. */
export function readyWithNoLane({ readyWaits }: RailEntry): number | null {
  if (readyWaits === undefined || readyWaits.cannotTell > 0 || (readyWaits.judged !== "yes" && readyWaits.judged !== "no-plan")) return null;
  return readyWaits.waiting;
}
