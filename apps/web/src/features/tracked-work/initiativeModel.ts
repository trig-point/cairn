import { readyWaitsLines, type ProjectStatus, type RailEntry, type TrackedWorkPage } from "@cairn/contract/tracked-work-page";

import { formatEastern } from "../../shared/easternTime.ts";
import { needYouText, statusText, type StatusView } from "./railText.ts";

/**
 * A project's states, the most urgent first. Someone waiting for the operator stands above an unread project, and an
 * unread one above every other state that reads as fine.
 */
export const INITIATIVE_STATE_ORDER = [
  "missing", "blocked", "needs-you", "not-read-yet", "in-progress", "ready-to-deploy", "idle", "not-started", "done", "abandoned",
] as const satisfies readonly (ProjectStatus["word"] | "needs-you")[];

const needYou = (status: ProjectStatus): number => ("needYou" in status ? status.needYou ?? 0 : 0);

/** Missing and blocked are more urgent than waiting for the operator; every other state is not. */
const stateOf = (status: ProjectStatus): (typeof INITIATIVE_STATE_ORDER)[number] =>
  status.word !== "missing" && status.word !== "blocked" && needYou(status) > 0 ? "needs-you" : status.word;

/** The word on the head. Finished projects beside unstarted ones are work under way, not "Not started". */
function headStatus(projects: readonly RailEntry[]): StatusView {
  const state = INITIATIVE_STATE_ORDER.find((candidate) => projects.some(({ status }) => stateOf(status) === candidate))!;
  if (state === "needs-you") return { word: "Needs you", tone: "tone-needs-human", detail: null };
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

export interface DoneSplit {
  /** Still under way, in rail order. */
  readonly active: readonly RailEntry[];
  /** Finished, in rail order. */
  readonly done: readonly RailEntry[];
}

/** One initiative's projects for the rail foot: its Done ones apart, each side in rail order. */
export function partitionDoneProjects(projects: readonly RailEntry[]): DoneSplit {
  const active: RailEntry[] = [];
  const done: RailEntry[] = [];
  for (const entry of projects) (entry.status.word === "done" ? done : active).push(entry);
  return { active, done };
}

export const needsAttention = ({ status }: RailEntry): boolean =>
  status.word === "missing" || status.word === "blocked" || needYou(status) > 0;

export interface InitiativeReading {
  /** Null for an initiative without projects. */
  readonly status: StatusView | null;
  readonly line: string;
}

/** What the head says about its projects. */
export function initiativeReading({ name, projects }: Initiative): InitiativeReading {
  if (projects.length === 0) return { status: null, line: name === null ? "Not read yet" : "No projects on the board" };
  const shown = headStatus(projects);
  const unread = projects.filter(({ status }) => status.word === "not-read-yet").length;
  const attention = projects.filter(needsAttention).length;
  // Nothing may be claimed about a project that was not read, so the line says that instead.
  const quiet = unread === 0 ? "Nothing needs attention" : `${unread} of ${projects.length} not read yet`;
  const unsaid = attention > 0 && unread > 0 && shown.word !== "Not read yet";
  return {
    // One project's reason or counts would read as the whole initiative's.
    status: { word: shown.word, tone: shown.tone, detail: unsaid ? `${unread} not read yet` : null },
    line: attention === 0 ? quiet : `${attention} of ${projects.length} ${attention === 1 ? "needs" : "need"} attention`,
  };
}

/** The name on the head; an initiative has none before its first read. */
export const initiativeName = ({ name }: Initiative): string => name ?? "Initiative";

/** Why a project needs attention: the reason of a missing or blocked one, and who it waits for. */
export function attentionNote({ status }: RailEntry): string {
  const detail = status.word === "missing" || status.word === "blocked" ? statusText(status).detail : needYouText(needYou(status));
  return detail ?? "";
}

/** What one project's ready tickets with no lane read as, or null when it has none and that is certain. */
export function readyNote({ readyWaits }: RailEntry): string | null {
  if (readyWaits === undefined) return "not known";
  const { waiting, longestSince } = readyWaits;
  const { counts, machines } = readyWaitsLines(readyWaits, formatEastern);
  // The first line counts the waiting tickets with their wait time; the summary states the count itself.
  const doubts = counts.slice(longestSince === null ? 0 : 1);
  const count = waiting > 0 ? [`${waiting} ${waiting === 1 ? "ticket" : "tickets"}`] : [];
  const parts = [...count, ...doubts, ...machines];
  return parts.length === 0 ? null : parts.join(" · ");
}
