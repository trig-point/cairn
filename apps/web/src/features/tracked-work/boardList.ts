import { focusManager, queryOptions } from "@tanstack/react-query";
import {
  BOARD_GROUP_WORDS, BOARD_NOT_NAMED_WORDS, BOARD_OVER_LIMIT_WORDS, BOARD_STOP_WORDS, BOARD_WINDOW_DAYS,
  boardClearText, boardEntryText, boardNotReadText, boardRecordedText, boardSeenText, boardStepText, boardWords, type BoardList,
} from "@cairn/contract/tracked-work-page";

import type { BoardReader } from "../transport/index.ts";

/** One read of a list is about half a second of the host's time, so no list is read more often. */
export const BOARD_READ_INTERVAL_MS = 60_000;

/** The list of one project, or of all for the line above them. `enabled` is false while the page itself has no current reading. */
export function boardQueryOptions(readBoard: BoardReader, project: string | undefined, enabled: boolean) {
  return queryOptions({
    queryKey: ["tracked-work", "board", project ?? null] as const,
    queryFn: async () => {
      const list = await readBoard(project);
      if (list === null) throw new Error("Board list read failed");
      return list;
    },
    // A function, so a page that loads or reconnects while hidden reads nothing.
    enabled: () => enabled && focusManager.isFocused(),
    retry: false,
    staleTime: BOARD_READ_INTERVAL_MS,
    refetchInterval: BOARD_READ_INTERVAL_MS,
    refetchIntervalInBackground: false,
  });
}

const STOP_LINE_TYPES = 3;

/** The stops line and its three groups, or null when the setting names no project, since the number then has no source. */
export function boardStopsText(list: BoardList): Readonly<{ line: string; detail: readonly string[] }> | null {
  const name = `Stops, ${BOARD_WINDOW_DAYS} days`;
  if (list.unreadable.includes("projects")) return { line: `${name}: not read`, detail: [] };
  if (!list.projects.some((project) => project.named)) return null;
  const words = ({ type, count }: BoardList["stops"][number]["types"][number]) => `${boardWords(BOARD_STOP_WORDS, type)} ${count}`;
  const top = list.stops.filter(({ group }) => group !== "waits").flatMap(({ types }) => types)
    .sort((left, right) => right.count - left.count || left.type.localeCompare(right.type)).slice(0, STOP_LINE_TYPES);
  return {
    line: `${name}: ${top.length === 0 ? "none need a decision or are broken" : top.map(words).join(", ")}`,
    detail: list.stops.map(({ group, types }) => `${boardWords(BOARD_GROUP_WORDS, group)}: ${types.length === 0 ? "none" : types.map(words).join(", ")}`),
  };
}

export interface BoardRow {
  readonly key: string;
  /** Null for a stop of the whole project. */
  readonly ticket: string | null;
  readonly what: string;
  readonly clear: string | null;
  readonly since: string;
}

export interface BoardStepView {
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
  readonly after: BoardAfterView | "not-read" | null;
}

function afterView(after: BoardList["after"], formatTime: (timestamp: string) => string): BoardTabView["after"] {
  if (after === undefined || after === "not-read") return after ?? null;
  const { steps, leftOut, damaged, damagedCommits, note } = after;
  return {
    count: steps.length + leftOut,
    note,
    steps: steps.map((step, index) => ({
      key: `${index}:${step.ticket}:${step.firstSeen}`,
      ticket: step.ticket,
      what: boardStepText(step, formatTime),
      seen: step.seen.length === 0 ? ["Nothing new seen"] : step.seen.map((seen) => boardSeenText(seen, formatTime)),
      notRead: step.notRead.map((source) => boardNotReadText(source, formatTime)),
    })),
    leftOut: [
      ...(steps.length + leftOut + damaged === 0 ? ["No step recorded"] : []),
      ...(leftOut === 0 ? [] : [`${leftOut} more steps left out`]),
      ...(damaged === 0 ? [] : [`Recorded steps that cannot be read: ${damaged}`]),
      ...(damagedCommits === 0 ? [] : [`Commits that cannot be read: ${damagedCommits}`]),
    ],
  };
}

/** What the Next steps tab of project `itemId` shows from its own list. */
export function boardTabView(list: BoardList, itemId: string, formatTime: (timestamp: string) => string): BoardTabView {
  const fellBack = list.unreadable.length === 0 ? [] : [`Board setting fields that fell back: ${list.unreadable.join(", ")}`];
  const none = (line: string): BoardTabView => ({ notes: [...fellBack, line], rows: null, after: null });
  // With the setting's projects unread, nothing can be said about which it names.
  if (list.unreadable.includes("projects")) return none("Named projects not read");
  const project = list.projects.find((candidate) => candidate.itemId === itemId);
  if (project === undefined) return none("Project not in the board's answer");
  if (!project.named) return none(project.overLimit ? BOARD_OVER_LIMIT_WORDS : BOARD_NOT_NAMED_WORDS);
  const damaged = list.damaged.length === 0 ? [] : [`Entries that cannot be read: ${list.damaged.join(", ")}${list.damagedLeftOut === 0 ? "" : ` and ${list.damagedLeftOut} more`}`];
  return {
    notes: [...fellBack, boardRecordedText(project), ...(project.leftOut === 0 ? [] : [`${project.leftOut} more left out`]), ...damaged],
    rows: project.entries.map((entry, index) => ({
      key: `${index}:${entry.ticket ?? ""}:${entry.name}`,
      ticket: entry.ticket,
      what: boardEntryText(entry),
      clear: entry.kind === "stop" ? boardClearText(entry) : null,
      since: `since ${formatTime(entry.since)}`,
    })),
    after: afterView(list.after, formatTime),
  };
}
