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
const NOTHING_RECORDED = "Nothing recorded yet";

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

/** The stops line and what opens under it, or null when the setting names no project, since the number then has no source. */
export function boardStopsText(list: BoardList): Readonly<{ line: string; detail: readonly string[] }> | null {
  const name = `Stops, ${BOARD_WINDOW_DAYS} days`;
  if (list.unreadable.includes("projects")) return { line: `${name}: not read`, detail: [] };
  const named = list.projects.flatMap((project) => (project.named ? [project] : []));
  if (named.length === 0) return null;
  const namesOf = (projects: readonly { name: string }[]) => projects.map((project) => project.name).join(", ");
  const silent = named.filter((project) => project.recordedMs === 0);
  const over = list.projects.filter((project) => !project.named && project.overLimit);
  const missing = [
    ...(list.damaged.length + list.damagedLeftOut === 0 ? [] : [boardDamagedText(list)]),
    ...(over.length === 0 ? [] : [`${BOARD_OVER_LIMIT_WORDS}: ${namesOf(over)}`]),
    ...(silent.length === 0 ? [] : [`${NOTHING_RECORDED}: ${namesOf(silent)}`]),
  ];
  if (silent.length === named.length) return { line: `${name}: nothing recorded yet`, detail: missing };
  const words = ({ type, count }: BoardList["stops"][number]["types"][number]) => `${boardWords(BOARD_STOP_WORDS, type)} ${count}`;
  const top = list.stops.filter(({ group }) => group !== "waits").flatMap(({ types }) => types)
    .sort((left, right) => right.count - left.count || left.type.localeCompare(right.type)).slice(0, STOP_LINE_TYPES);
  const found = top.length > 0 ? top.map(words).join(", ") : missing.length > 0 ? "none seen" : "none need a decision or are broken";
  return {
    line: `${name}: ${found}${missing.length === 0 ? "" : " (incomplete)"}`,
    detail: [...list.stops.map(({ group, types }) => `${boardWords(BOARD_GROUP_WORDS, group)}: ${types.length === 0 ? "none" : types.map(words).join(", ")}`), ...missing],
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

export type BoardAfterView = Readonly<{ count: number; note: string; steps: readonly BoardStepView[]; leftOut: readonly string[] }>;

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

function afterView(after: Exclude<BoardList["after"], "not-read">, recorded: boolean, formatTime: (timestamp: string) => string): BoardTabView["after"] {
  if (after === undefined) return null;
  const { steps, leftOut, damaged, note } = after;
  return {
    count: steps.length + leftOut,
    note,
    steps: steps.map((step, index) => ({
      key: `${index}:${step.ticket}:${step.firstSeen}`,
      ticket: step.ticket,
      what: boardStepText(step, formatTime),
      seen: step.seen.length === 0 ? [BOARD_NOTHING_SEEN_WORDS] : step.seen.map((seen) => boardSeenText(seen, formatTime)),
      notRead: step.notRead.map((source) => boardNotReadText(source, formatTime)),
    })),
    leftOut: [...(steps.length + leftOut + damaged === 0 ? [recorded ? BOARD_NO_STEP_WORDS : NOTHING_RECORDED] : []), ...boardAfterRestLines(after)],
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
  const damaged = list.damaged.length + list.damagedLeftOut > 0;
  const recorded = project.recordedMs > 0;
  const whole = recorded && project.leftOut === 0 && !damaged && !failed;
  return {
    notes: [...fellBack, boardRecordedText(project), ...(project.leftOut === 0 ? [] : [boardLeftOutText(project.leftOut)]), ...(damaged ? [boardDamagedText(list)] : [])],
    rows: project.entries.map((entry, index) => ({
      key: `${index}:${entry.ticket ?? ""}:${entry.name}`,
      ticket: entry.ticket,
      what: boardEntryText(entry),
      clear: entry.kind === "stop" ? boardClearText(entry) : null,
      since: `since ${formatTime(entry.since)}`,
    })),
    empty: project.entries.length > 0 ? null : !recorded ? NOTHING_RECORDED : whole ? BOARD_NO_OPEN_WORDS : null,
    retry: false,
    after: list.after === "not-read" ? "not-read" : afterView(list.after, recorded, formatTime),
  };
}
