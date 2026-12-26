import { isInReview, statusWord, type StatusTone, type StatusWord, type StatusWordRow } from "../../shared/fleet/statusWord.ts";
import type { AgentRow } from "./types.ts";

/** The word an agent's own row shows in the rail: an open pull request and a lost feed have short words here. */
export function railWord(row: StatusWordRow): StatusWord {
  if (row.feed !== "live") {
    return { word: "stale", tone: "caution", title: "stale: the feed stopped" };
  }
  if (isInReview(row)) {
    return { word: "in PR", tone: "ink-2", title: `pull request #${String(row.reviewPullRequest)}` };
  }
  return statusWord(row);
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

/** One part of a card's second line. A part with no drop rank is never cut. */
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
  return word === "working" || word === "background" ? "live" : word;
}

/**
 * The second line of a card with lanes. Each lane counts once, by the word its own row shows.
 * `marks` are what needs the operator and is not a count; `stuck` sits after question and blocked.
 * Cut order: "N lanes:" first, then the counts from the end.
 */
export function laneLineParts(
  below: readonly AgentRow[],
  marks: readonly LinePart[] = [],
  stuck: LinePart | undefined = undefined,
): readonly LinePart[] {
  const words = below.filter((lane) => lane.isParentStub !== true && lane.role !== "director")
    // A lane not yet confirmed after a reconnect may have finished, so it is not counted as live.
    .filter((lane) => lane.rosterPending !== true || countedWord(lane) !== "live")
    .map(countedWord);
  const known = [...leadingWords, ...countedWords];
  const ordered = [...leadingWords, ...countedWords, ...new Set(words.filter((word) => !known.includes(word)))];
  const counts = ordered.flatMap((word): LinePart[] => {
    const count = words.filter((other) => other === word).length;
    if (count === 0) return [];
    const tone: StatusTone | undefined = word === "question" || word === "stale" ? "caution"
      : word === "blocked" ? "needs-human" : undefined;
    return [{ key: word, text: `${String(count)} ${word}`, ...(tone === undefined ? {} : { tone }) }];
  });
  const lead = counts.filter((part) => part.key === "question" || part.key === "blocked");
  const rest = counts.filter((part) => !lead.includes(part));
  const prefix: LinePart[] = words.length === 0 ? []
    : [{ key: "lanes", text: `${String(words.length)} ${words.length === 1 ? "lane" : "lanes"}:`, drop: 0 }];
  const ranked = rest.map((part, index) => leadingWords.includes(part.key) ? part : { ...part, drop: rest.length - index });
  return [...marks, ...prefix, ...lead, ...(stuck === undefined ? [] : [stuck]), ...ranked];
}

interface Droppable {
  hidden: boolean;
  readonly dataset: { readonly drop?: string | undefined };
}

/** Hides ranked parts, lowest rank first, until the line no longer overflows. */
export function fitParts(parts: readonly Droppable[], overflows: () => boolean): void {
  for (const part of parts) part.hidden = false;
  const ranked = parts.filter((part) => part.dataset.drop !== undefined)
    .sort((left, right) => Number(left.dataset.drop) - Number(right.dataset.drop));
  for (const part of ranked) {
    if (!overflows()) return;
    part.hidden = true;
  }
}
