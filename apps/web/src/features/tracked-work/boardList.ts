import { focusManager, queryOptions, useQuery } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import {
  BOARD_NO_OPEN_WORDS, BOARD_NO_STEP_WORDS, BOARD_NOTHING_SEEN_WORDS, boardAfterRestLines, boardDamagedText, boardFellBackText, boardLeftOutText,
  BOARD_GROUP_WORDS, BOARD_NOT_NAMED_WORDS, BOARD_OVER_LIMIT_WORDS, BOARD_STOP_WORDS, BOARD_WINDOW_DAYS,
  boardClearText, boardEntryText, boardNotReadText, boardRecordedText, boardSeenText, boardStepText, boardWords, type BoardList,
} from "@cairn/contract/tracked-work-page";

import type { BoardReader } from "../transport/index.ts";

/** One read of a list is about half a second of the host's time, so no list is read more often. */
const BOARD_READ_INTERVAL_MS = 60_000;

/** `list` is the newest answer, or after a failed read the last good one. */
export interface BoardReading {
  readonly failed: boolean;
  readonly list: BoardList | null;
}

/** The list of one project, or of all for the line above them. `current` is false while the page has no current reading, `focused` while it is hidden. */
export function boardQueryOptions(readBoard: BoardReader, project: string | undefined, current: boolean, focused: boolean) {
  const queryKey = ["tracked-work", "board", project ?? null] as const;
  return queryOptions({
    queryKey,
    // A failed read is an answer too, so it also stands for its minute.
    queryFn: async ({ client }): Promise<BoardReading> => {
      const list = await readBoard(project);
      return list === null ? { failed: true, list: client.getQueryData<BoardReading>(queryKey)?.list ?? null } : { failed: false, list };
    },
    enabled: current && focused,
    staleTime: BOARD_READ_INTERVAL_MS,
    refetchInterval: BOARD_READ_INTERVAL_MS,
  });
}

/** A plain boolean from the focus: the query library does not see a function's answer change over time. */
export function useBoardList(readBoard: BoardReader, project: string | undefined, enabled: boolean) {
  const focused = useSyncExternalStore((changed) => focusManager.subscribe(changed), () => focusManager.isFocused(), () => true);
  return useQuery(boardQueryOptions(readBoard, project, enabled, focused));
}

const STOP_LINE_TYPES = 3;

/** What a sentence about "how many" or "nothing" stands on. */
interface Basis {
  readonly recordedMs: number;
  readonly recordedPercent: number;
  readonly damaged: number;
  readonly leftOut: number;
  readonly overLimit: number;
  readonly fellBack: boolean;
  readonly failed: boolean;
}

/** Every such sentence: what was found, or `nothing`, and then how much that stands on. */
function standing(found: string | null, nothing: string, basis: Basis): string {
  const share = basis.recordedMs === 0 ? "nothing recorded yet" : basis.recordedPercent === 0 ? "under 1% recorded" : `${basis.recordedPercent}% recorded`;
  const on = [share,
    ...(basis.damaged === 0 ? [] : [`${basis.damaged} cannot be read`]),
    ...(basis.leftOut === 0 ? [] : [`${basis.leftOut} left out`]),
    ...(basis.overLimit === 0 ? [] : [`${basis.overLimit} over the limit`]),
    ...(basis.fellBack ? ["setting fell back"] : []),
    ...(basis.failed ? ["last read failed"] : [])];
  return `${found ?? nothing} (${on.join(", ")})`;
}

/** The stops line and what opens under it, or null when the setting names no project, since the number then has no source. */
export function boardStopsText(list: BoardList): Readonly<{ line: string; detail: readonly string[] }> | null {
  const name = `Stops, ${BOARD_WINDOW_DAYS} days`;
  if (list.unreadable.includes("projects")) return { line: `${name}: not read`, detail: [] };
  const named = list.projects.flatMap((project) => (project.named ? [project] : []));
  if (named.length === 0) return null;
  const over = list.projects.filter((project) => !project.named && project.overLimit);
  const basis: Basis = {
    // The share is the lowest of the named projects'.
    recordedMs: Math.max(...named.map((project) => project.recordedMs)), recordedPercent: Math.min(...named.map((project) => project.recordedPercent)),
    damaged: list.damaged.length + list.damagedLeftOut, leftOut: 0, overLimit: over.length, fellBack: list.unreadable.length > 0, failed: false,
  };
  const words = ({ type, count }: BoardList["stops"][number]["types"][number]) => `${boardWords(BOARD_STOP_WORDS, type)} ${count}`;
  const top = list.stops.filter(({ group }) => group !== "waits").flatMap(({ types }) => types)
    .sort((left, right) => right.count - left.count || left.type.localeCompare(right.type)).slice(0, STOP_LINE_TYPES);
  return {
    line: `${name}: ${standing(top.length === 0 ? null : top.map(words).join(", "), "none seen", basis)}`,
    detail: [
      ...list.stops.map(({ group, types }) => `${boardWords(BOARD_GROUP_WORDS, group)}: ${standing(types.length === 0 ? null : types.map(words).join(", "), "none seen", basis)}`),
      ...named.map((project) => `${project.name}: ${boardRecordedText(project)}`),
      ...(basis.fellBack ? [boardFellBackText(list.unreadable)] : []),
      ...(basis.damaged === 0 ? [] : [boardDamagedText(list)]),
      ...(over.length === 0 ? [] : [`${BOARD_OVER_LIMIT_WORDS}: ${over.map((project) => project.name).join(", ")}`]),
    ],
  };
}

interface BoardRow {
  readonly key: string;
  /** Null for a stop of the whole project. */
  readonly ticket: string | null;
  readonly what: string;
  readonly clear: string | null;
  readonly since: string;
}

interface BoardStepView {
  readonly key: string;
  readonly ticket: string;
  readonly what: string;
  readonly seen: readonly string[];
  readonly notRead: readonly string[];
}

export type BoardAfterView = Readonly<{ summary: string | null; note: string; steps: readonly BoardStepView[]; leftOut: readonly string[] }>;

export interface BoardTabView {
  readonly notes: readonly string[];
  /** Null when the project's entries are not in the answer; `notes` says why. */
  readonly rows: readonly BoardRow[] | null;
  /** What to say for no rows; null when the notes or a failed read already say what is missing. */
  readonly empty: string | null;
  /** Nothing could be said about the project, so reading again may help. */
  readonly retry: boolean;
  readonly after: BoardAfterView | "not-read" | null;
}

/** A step's empty list, with what it was looked for in. */
const nothingSeenText = (unread: number): string =>
  `${BOARD_NOTHING_SEEN_WORDS} (${unread === 0 ? "in what Cairn stored" : `${unread} ${unread === 1 ? "source" : "sources"} not read`})`;

function afterView(after: Exclude<BoardList["after"], "not-read">, project: Basis, formatTime: (timestamp: string) => string): BoardTabView["after"] {
  if (after === undefined) return null;
  const { steps, leftOut, damaged, damagedCommits, note } = after;
  const basis = { ...project, leftOut, damaged: project.damaged + damaged + damagedCommits };
  const found = steps.length > 0 ? `${steps.length} ${steps.length === 1 ? "step" : "steps"} shown` : leftOut > 0 ? "No step shown" : null;
  return {
    // Under a failed read an empty sentence would read as an answer.
    summary: found === null && basis.failed ? null : standing(found, BOARD_NO_STEP_WORDS, basis),
    note,
    steps: steps.map((step, index) => ({
      key: `${index}:${step.ticket}:${step.firstSeen}`,
      ticket: step.ticket,
      what: boardStepText(step, formatTime),
      seen: step.seen.length === 0 ? [nothingSeenText(step.notRead.length)] : step.seen.map((seen) => boardSeenText(seen, formatTime)),
      notRead: step.notRead.map((source) => boardNotReadText(source, formatTime)),
    })),
    leftOut: boardAfterRestLines(after),
  };
}

/** What the Next steps tab of project `itemId` shows from its own list. `failed` is true when the newest read gave none. */
export function boardTabView(list: BoardList, itemId: string, formatTime: (timestamp: string) => string, failed = false): BoardTabView {
  const fellBack = list.unreadable.length === 0 ? [] : [boardFellBackText(list.unreadable)];
  const none = (line: string, retry = false): BoardTabView => ({ notes: [...fellBack, line], rows: null, empty: null, retry, after: null });
  // With the setting's projects unread, nothing can be said about which it names.
  if (list.unreadable.includes("projects")) return none("Named projects not read", true);
  const project = list.projects.find((candidate) => candidate.itemId === itemId);
  if (project === undefined) return none("Project not in the board's answer");
  if (!project.named) return none(project.overLimit ? BOARD_OVER_LIMIT_WORDS : BOARD_NOT_NAMED_WORDS);
  const basis: Basis = { recordedMs: project.recordedMs, recordedPercent: project.recordedPercent, damaged: list.damaged.length + list.damagedLeftOut,
    leftOut: project.leftOut, overLimit: 0, fellBack: list.unreadable.length > 0, failed };
  return {
    notes: [...fellBack, boardRecordedText(project), ...(project.leftOut === 0 ? [] : [boardLeftOutText(project.leftOut)]), ...(basis.damaged === 0 ? [] : [boardDamagedText(list)])],
    rows: project.entries.map((entry, index) => ({
      key: `${index}:${entry.ticket ?? ""}:${entry.name}`,
      ticket: entry.ticket,
      what: boardEntryText(entry),
      clear: entry.kind === "stop" ? boardClearText(entry) : null,
      since: `since ${formatTime(entry.since)}`,
    })),
    empty: project.entries.length > 0 || failed ? null : standing(null, BOARD_NO_OPEN_WORDS, basis),
    retry: false,
    after: list.after === "not-read" ? "not-read" : afterView(list.after, basis, formatTime),
  };
}
