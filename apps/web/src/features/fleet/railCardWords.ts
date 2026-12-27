import { waitingOnRun } from "@cairn/contract";

import { isInReview, statusWord, type StatusTone, type StatusWord, type StatusWordRow } from "../../shared/fleet/statusWord.ts";
import type { AgentRow } from "./types.ts";

/** The word for an agent in the rail: its row, its card and the card's counts all read it here. */
export function railWord(row: StatusWordRow): StatusWord {
  if (row.feed !== "live") {
    return { word: "stale", tone: "caution", title: "stale: the feed stopped" };
  }
  if (isInReview(row)) {
    return { word: "in PR", tone: "ink-2", title: `pull request #${String(row.reviewPullRequest)}` };
  }
  const read = statusWord(row);
  return waitingOnRun(read.word === "idle", row.activeRun) === undefined
    ? read
    : { word: "waiting on run", tone: read.tone, title: "waiting on run" };
}

/** An orchestrator's card speaks only of itself: a turn or a shell of its own is "working". */
export function ownWord(row: StatusWordRow): StatusWord {
  const read = railWord(row);
  if (read.word === "working") return { word: "working", tone: "ok", title: "working: a turn is running" };
  if (read.word === "background") return { word: "working", tone: "ok", title: "working: its own shell is running" };
  // A pull request is a lane's work; the orchestrator itself is at rest.
  if (read.word === "in PR") return { word: "idle", tone: "ink-2", title: "idle" };
  return read;
}

/** One part of a card's second line. A part with no drop rank never leaves. */
export interface LinePart {
  readonly key: string;
  readonly text: string;
  readonly title?: string;
  readonly tone?: StatusTone;
  readonly drop?: number;
}

const leadingWords = ["question", "blocked", "stale"];
const countedWords = ["live", "idle", "in PR", "starting"];

function countedWord(lane: AgentRow): string {
  const word = railWord(lane).word;
  // A run goes on by itself, so a lane waiting on one is live.
  return word === "working" || word === "background" || word === "waiting on run" ? "live" : word;
}

function toneOf(word: string): { readonly tone?: StatusTone } {
  if (word === "question" || word === "stale") return { tone: "caution" };
  return word === "blocked" ? { tone: "needs-human" } : {};
}

function counted(words: readonly string[], ordered: readonly string[], keyPrefix = ""): LinePart[] {
  return ordered.flatMap((word): LinePart[] => {
    const count = words.filter((other) => other === word).length;
    return count === 0 ? [] : [{ key: `${keyPrefix}${word}`, text: `${String(count)} ${word}`, ...toneOf(word) }];
  });
}

/** An unread screen may hide a blocked lane, so it stays like the states that need the operator. */
function alwaysStays(word: string): boolean {
  return leadingWords.includes(word) || word.startsWith("input unknown");
}

/**
 * The second line of a card with lanes. Each lane counts once, by the word its own row shows.
 * Ahead of "N lanes:" stands what does not speak of the lanes: `marks`, the orchestrators below
 * that ask or are blocked, and `stuck`. Cut order: "N lanes:" first, then the counts from the end.
 */
export function laneLineParts(
  below: readonly AgentRow[],
  marks: readonly LinePart[] = [],
  stuck: LinePart | undefined = undefined,
  orchestratorsBelow: readonly AgentRow[] = [],
): readonly LinePart[] {
  const words = below.filter((lane) => lane.isParentStub !== true && lane.role !== "director").map(countedWord);
  const known = [...leadingWords, ...countedWords];
  const ordered = [...leadingWords, ...countedWords, ...new Set(words.filter((word) => !known.includes(word)))];
  const counts = counted(words, ordered);
  const lead = counts.filter((part) => part.key === "question" || part.key === "blocked");
  const rest = counts.filter((part) => !lead.includes(part));
  const prefix: LinePart[] = words.length === 0 ? []
    : [{ key: "lanes", text: `${String(words.length)} ${words.length === 1 ? "lane" : "lanes"}:`, drop: 0 }];
  const ranked = rest.map((part, index) => alwaysStays(part.key) ? part : { ...part, drop: rest.length - index });
  const above = counted(orchestratorsBelow.map((row) => railWord(row).word), ["question", "blocked"], "orchestrator-");
  return [...marks, ...above, ...(stuck === undefined ? [] : [stuck]), ...prefix, ...lead, ...ranked];
}

interface Droppable {
  readonly classList: { add(name: string): void; remove(name: string): void };
  readonly dataset: { drop?: string | undefined; fitHidden?: string | undefined };
}

/** What the fitting hides leaves the screen only: a screen reader still has it. */
const HIDDEN_CLASS = "fleet-rail__hidden-text";

/**
 * Hides ranked parts, lowest rank first, until the line no longer overflows. It first gives back
 * what an earlier fit hid, so a part that has since lost its rank shows again.
 */
export function fitParts(parts: readonly Droppable[], overflows: () => boolean): void {
  for (const part of parts) {
    if (part.dataset.fitHidden === undefined) continue;
    delete part.dataset.fitHidden;
    part.classList.remove(HIDDEN_CLASS);
  }
  const ranked = parts.filter((part) => part.dataset.drop !== undefined)
    .sort((left, right) => Number(left.dataset.drop) - Number(right.dataset.drop));
  for (const part of ranked) {
    if (!overflows()) return;
    part.dataset.fitHidden = "";
    part.classList.add(HIDDEN_CLASS);
  }
}
