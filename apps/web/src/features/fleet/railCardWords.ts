import { waitingOnRun } from "@cairn/contract";
import { WAITING_FOR_BATCH_WORD } from "@cairn/contract/tracked-work";

import { formatQuietAge } from "../../shared/chromeFormat.ts";
import { isInReview, statusWord, type StatusTone, type StatusWord, type StatusWordRow } from "../../shared/fleet/statusWord.ts";
import type { AgentRow } from "./types.ts";
import { needsHumanInputUnknown } from "../../shared/fleet/model.ts";

export const WAITING_ON_RUN_WORD = "waiting on run";

export interface AgentWord extends StatusWord {
  readonly run?: { readonly label: string; readonly age: string };
}

/**
 * The word every page shows for an agent. `ownCard` is true where the agent heads lanes of its own
 * (see `headsCard`): it then speaks only of itself.
 */
export function agentWord(row: StatusWordRow, ownCard: boolean): AgentWord {
  return ownCard ? ownWord(row) : railWord(row);
}

/** The detail a screen reader needs beside the visible status. */
export function unsaidText(status: AgentWord, runAgeShown = false): string | null {
  if (status.run !== undefined && runAgeShown) return status.run.label;
  if (status.title === status.word) return null;
  for (const separator of [": ", ", "]) {
    const prefix = status.word + separator;
    if (status.title.startsWith(prefix)) return status.title.slice(prefix.length);
  }
  return status.title;
}

/** The word for an agent in the rail: its row, its card and the card's counts all read it here. */
export function railWord(row: StatusWordRow): AgentWord {
  if (row.feed !== "live") {
    // A stopped feed must not hide what may still be waiting on the operator.
    const seen = statusWord({ ...row, feed: "live" }).word;
    return { word: "stale", tone: "caution", title: `stale: the feed stopped, last seen: ${seen}` };
  }
  const read = statusWord(row);
  const run = waitingOnRun(read.word === "idle", row.activeRun);
  if (run === undefined) return read;
  const age = run.elapsedSeconds === null ? "" : formatQuietAge(run.elapsedSeconds);
  const detail = [run.label, age].filter(Boolean).join(", ");
  return { word: WAITING_ON_RUN_WORD, tone: read.tone, title: `${WAITING_ON_RUN_WORD}: ${detail}`, run: { label: run.label, age } };
}

/** An orchestrator's card speaks only of itself: a turn or a background task of its own is "working". */
export function ownWord(row: StatusWordRow): AgentWord {
  const read = railWord(row);
  if (read.word === "working") return { word: "working", tone: "ok", title: "working: a turn is running" };
  if (read.word === "background") return { word: "working", tone: "ok", title: "working: its own background task is running" };
  // A pull request is a lane's work; the orchestrator itself is at rest.
  if (isInReview(row)) return { word: "idle", tone: "ink-2", title: "idle" };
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

const countOrder = ["question", "blocked", "stale", "live", "idle", "in PR", "starting"];

function countedWord(lane: AgentRow): string {
  const word = railWord(lane).word;
  if (word === WAITING_FOR_BATCH_WORD) return "in PR";
  // A run goes on by itself, so a lane waiting on one is live.
  return word === "working" || word === "background" || word === WAITING_ON_RUN_WORD ? "live" : word;
}

/** A state whose count never leaves a line: a lost feed, a question, a block, or a screen that may hide one. */
function stays(row: AgentRow): boolean {
  return row.feed !== "live" || row.assignment === "question" || row.assignment === "blocked" || row.assignment === "unknown";
}

/** True for a row a closed director has to show: its count stays, and it is not an unknown that can wait. */
export function asksAbove(row: AgentRow): boolean {
  return stays(row) && (row.feed !== "live" || row.assignment !== "unknown" || needsHumanInputUnknown(row));
}

/** Counts each state and the batch-wait subtotal. A count that stays takes its row's colour. */
function counted(rows: readonly AgentRow[], keyPrefix = ""): Array<LinePart & { readonly stays: boolean }> {
  const place = (word: string): number => (countOrder.includes(word) ? countOrder.indexOf(word) : countOrder.length);
  return [...new Set(rows.map(countedWord))].sort((left, right) => place(left) - place(right)).flatMap((word) => {
    const same = rows.filter((row) => countedWord(row) === word);
    const held = same.filter(stays);
    const tone = (held.find(needsHumanInputUnknown) ?? held[0]);
    const part = {
      key: `${keyPrefix}${word}`, text: `${String(same.length)} ${word}`, stays: held.length > 0,
      ...(tone === undefined ? {} : { tone: railWord(tone).tone }),
    };
    const waiting = word === "in PR" ? same.filter((row) => railWord(row).word === WAITING_FOR_BATCH_WORD).length : 0;
    return waiting === 0 ? [part] : [part, { key: `${keyPrefix}${WAITING_FOR_BATCH_WORD}`, text: `${String(waiting)} ${WAITING_FOR_BATCH_WORD}`, stays: false }];
  });
}

/**
 * The second line of a card counts each lane, with a subtotal for batch waits.
 * Ahead of "N lanes:" stands what does not speak of the lanes: `marks`, the orchestrators below
 * that ask, and `stuck`. Cut order: "N lanes:" first, then the counts from the end.
 */
export function laneLineParts(
  below: readonly AgentRow[],
  marks: readonly LinePart[] = [],
  stuck: LinePart | undefined = undefined,
  orchestratorsBelow: readonly AgentRow[] = [],
): readonly LinePart[] {
  const lanes = below.filter((lane) => lane.isParentStub !== true && lane.role !== "director");
  const counts = counted(lanes);
  // The operator's two come ahead of the rest, before the lost feeds too.
  const lead = counts.filter((part) => part.key === "question" || part.key === "blocked");
  const rest = counts.filter((part) => !lead.includes(part));
  const prefix: LinePart[] = lanes.length === 0 ? []
    : [{
      key: "lanes", text: `${String(lanes.length)} ${lanes.length === 1 ? "lane" : "lanes"}:`,
      // It tells an orchestrator's count from the lanes' own, so it stays while one stands.
      ...(orchestratorsBelow.length === 0 ? { drop: 0 } : {}),
    }];
  const ranked = [...lead, ...rest].map(({ stays: held, ...part }, index, all): LinePart =>
    held ? part : { ...part, drop: all.length - index });
  const above: readonly LinePart[] = counted(orchestratorsBelow, "orchestrator-");
  return [...marks, ...above, ...(stuck === undefined ? [] : [stuck]), ...prefix, ...ranked];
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
