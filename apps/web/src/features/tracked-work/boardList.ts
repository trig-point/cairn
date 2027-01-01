import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { focusManager, queryOptions, useQuery } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import {
  BOARD_NO_OPEN_WORDS, BOARD_NO_STEP_WORDS, BOARD_NOTHING_SEEN_WORDS, boardAfterRestLines, boardDamagedText, boardFellBackText, boardLeftOutText, boardSkippedText,
  BOARD_GROUP_WORDS, BOARD_NOT_NAMED_WORDS, BOARD_OVER_LIMIT_WORDS, BOARD_STOP_WORDS, BOARD_WINDOW_DAYS,
  boardClearText, boardEntryText, boardWorkerLines, boardNotReadText, boardRecordedText, boardSeenText, boardStepText, boardWords, type BoardList,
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
  readonly skipped: number;
  /** Projects with no record at all, which the lowest share alone would hide. */
  readonly silent: number;
  readonly fellBack: boolean;
  readonly failed: boolean;
}

type NamedProject = Extract<BoardList["projects"][number], { named: true }>;

/** The only builder of a Basis. Without `project` it covers every named one; `steps` adds what the steps part could not show. */
function basisOf(list: BoardList, project: NamedProject | undefined, failed: boolean, steps?: Exclude<BoardList["after"], "not-read">): Basis {
  const covered = project === undefined ? list.projects.flatMap((candidate) => (candidate.named ? [candidate] : [])) : [project];
  return {
    // The share is the lowest of the projects'.
    recordedMs: Math.max(0, ...covered.map((each) => each.recordedMs)),
    recordedPercent: covered.length === 0 ? 0 : Math.min(...covered.map((each) => each.recordedPercent)),
    damaged: list.damaged.length + list.damagedLeftOut + (steps === undefined ? 0 : steps.damaged + steps.damagedCommits),
    // readBoardList counts stops before it cuts the list, so the stops line has nothing left out.
    leftOut: steps === undefined ? project?.leftOut ?? 0 : steps.leftOut,
    overLimit: list.projects.filter((candidate) => !candidate.named && candidate.overLimit).length,
    skipped: list.skipped.length,
    silent: covered.filter((each) => each.recordedMs === 0).length,
    fellBack: list.unreadable.length > 0,
    failed,
  };
}

/** Every such sentence: what was found, or `nothing`, and then how much that stands on. */
function standing(found: string | null, nothing: string, basis: Basis): string {
  const share = basis.recordedMs === 0 ? "nothing recorded yet" : basis.recordedPercent === 0 ? "under 1% recorded" : `${basis.recordedPercent}% recorded`;
  const on = [share,
    ...(basis.silent === 0 || basis.recordedMs === 0 ? [] : [`${basis.silent} with nothing recorded yet`]),
    ...(basis.damaged === 0 ? [] : [`${basis.damaged} cannot be read`]),
    ...(basis.leftOut === 0 ? [] : [`${basis.leftOut} left out`]),
    ...(basis.overLimit === 0 ? [] : [`${basis.overLimit} over the limit`]),
    ...(basis.skipped === 0 ? [] : [`${basis.skipped} no longer on the board`]),
    ...(basis.fellBack ? ["setting fell back"] : []),
    ...(basis.failed ? ["last read failed"] : [])];
  return `${found ?? nothing} (${on.join(", ")})`;
}

type StopType = BoardList["stops"][number]["types"][number];
const timesOf = (types: readonly StopType[]) => types.reduce((sum, { count }) => sum + count, 0);
const stopWords = ({ type, count }: StopType) => `${boardWords(BOARD_STOP_WORDS, type)} ${count}`;

/** The closed line's finds: the most frequent that need a decision or are broken, how many other stops there are, then the waits. */
function stopsFound(stops: BoardList["stops"]): string | null {
  const urgent = stops.filter(({ group }) => group !== "waits").flatMap(({ types }) => types)
    .sort((left, right) => right.count - left.count || left.type.localeCompare(right.type));
  const other = timesOf(urgent.slice(STOP_LINE_TYPES));
  const waits = timesOf(stops.filter(({ group }) => group === "waits").flatMap(({ types }) => types));
  const found = [
    ...urgent.slice(0, STOP_LINE_TYPES).map(stopWords),
    ...(other === 0 ? [] : [`${other} other`]),
    ...(waits === 0 ? [] : [`${waits} ${waits === 1 ? "wait" : "waits"}`]),
  ];
  return found.length === 0 ? null : found.join(", ");
}

/** The stops line and what opens under it; `detail` is null without a usable list, and null altogether when the setting names nothing. */
export function boardStopsText(list: BoardList | null, failed: boolean): Readonly<{ line: string; detail: readonly string[] | null; notRead?: true }> | null {
  const name = `Stops, ${BOARD_WINDOW_DAYS} days`;
  const notRead = { line: `${name}: not read`, detail: null, notRead: true as const };
  if (list === null) return failed ? notRead : null;
  if (list.unreadable.includes("projects")) return notRead;
  const named = list.projects.flatMap((project) => (project.named ? [project] : []));
  const over = list.projects.filter((project) => !project.named && project.overLimit);
  if (named.length + over.length + list.skipped.length === 0) return failed ? notRead : null;
  const basis = basisOf(list, undefined, failed);
  return {
    line: `${name}: ${standing(stopsFound(list.stops), "none seen", basis)}`,
    ...(failed ? { notRead: true as const } : {}),
    detail: [
      ...list.stops.map(({ group, types }) => `${boardWords(BOARD_GROUP_WORDS, group)}: ${standing(types.length === 0 ? null : types.map(stopWords).join(", "), "none seen", basis)}`),
      ...named.map((project) => `${project.name}: ${boardRecordedText(project)}`),
      ...(basis.fellBack ? [boardFellBackText(list.unreadable)] : []),
      ...(list.skipped.length === 0 ? [] : [boardSkippedText(list.skipped)]),
      ...(list.damaged.length + list.damagedLeftOut === 0 ? [] : [boardDamagedText(list)]),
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
  /** Who works on each open pull request of the ticket. */
  readonly workers: readonly string[];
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
const nothingSeenText = (unread: number, { damaged, failed }: Basis): string => `${BOARD_NOTHING_SEEN_WORDS} (${[
  unread === 0 ? `in what ${PRODUCT_NAME} stored` : `${unread} ${unread === 1 ? "source" : "sources"} not read`,
  ...(damaged === 0 ? [] : [`${damaged} cannot be read`]),
  ...(failed ? ["last read failed"] : []),
].join(", ")})`;

function afterView(list: BoardList, project: NamedProject, failed: boolean, after: Exclude<BoardList["after"], "not-read">, formatTime: (timestamp: string) => string): BoardTabView["after"] {
  if (after === undefined) return null;
  const { steps, leftOut, note } = after;
  const basis = basisOf(list, project, failed, after);
  const found = steps.length > 0 ? `${steps.length} ${steps.length === 1 ? "step" : "steps"} shown` : leftOut > 0 ? "No step shown" : null;
  return {
    // Under a failed read an empty sentence would read as an answer.
    summary: found === null && basis.failed ? null : standing(found, BOARD_NO_STEP_WORDS, basis),
    note,
    steps: steps.map((step, index) => ({
      key: `${index}:${step.ticket}:${step.firstSeen}`,
      ticket: step.ticket,
      what: boardStepText(step, formatTime),
      seen: step.seen.length === 0 ? [nothingSeenText(step.notRead.length, basis)] : step.seen.map((seen) => boardSeenText(seen, formatTime)),
      notRead: step.notRead.map((source) => boardNotReadText(source, formatTime)),
    })),
    leftOut: boardAfterRestLines(after),
  };
}

/** What the Next steps tab of project `itemId` shows from its own list. `failed` is true when the newest read gave none. */
export function boardTabView(list: BoardList, itemId: string, formatTime: (timestamp: string) => string, failed: boolean): BoardTabView {
  const fellBack = list.unreadable.length === 0 ? [] : [boardFellBackText(list.unreadable)];
  const none = (line: string, retry = false): BoardTabView => ({ notes: [...fellBack, line], rows: null, empty: null, retry, after: null });
  // With the setting's projects unread, nothing can be said about which it names.
  if (list.unreadable.includes("projects")) return none("Named projects not read", true);
  const project = list.projects.find((candidate) => candidate.itemId === itemId);
  if (project === undefined) return none("Project not in the board's answer");
  if (!project.named) return none(project.overLimit ? BOARD_OVER_LIMIT_WORDS : BOARD_NOT_NAMED_WORDS);
  const basis = basisOf(list, project, failed);
  return {
    notes: [...fellBack, boardRecordedText(project), ...(project.leftOut === 0 ? [] : [boardLeftOutText(project.leftOut)]), ...(list.damaged.length + list.damagedLeftOut === 0 ? [] : [boardDamagedText(list)])],
    rows: project.entries.map((entry, index) => ({
      key: `${index}:${entry.ticket ?? ""}:${entry.name}`,
      ticket: entry.ticket,
      what: boardEntryText(entry),
      clear: entry.kind === "stop" ? boardClearText(entry) : null,
      workers: boardWorkerLines(entry),
      since: `since ${formatTime(entry.since)}`,
    })),
    empty: project.entries.length > 0 || failed ? null : standing(null, basis.leftOut > 0 ? "No open step or stop shown" : BOARD_NO_OPEN_WORDS, basis),
    retry: false,
    after: list.after === "not-read" ? "not-read" : afterView(list, project, failed, list.after, formatTime),
  };
}
