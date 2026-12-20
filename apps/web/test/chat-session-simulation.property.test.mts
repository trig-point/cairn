import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import {
  createChatSessionController,
  type ChatSessionController,
} from "../src/features/chat/controller.ts";
import type { TranscriptItem } from "../src/features/chat/merge.ts";
import type { TranscriptReadOutcome, TranscriptReadRequest } from "../src/features/chat/transport.ts";
import { SteppedClock } from "./support/transcript-test-support.mts";

const propertyRunCount = 150;
const intervalMs = 1_000;

// Ids are deliberately not in session order, so a sort by id cannot pass for session order.
function sessionItemId(position: number): string {
  return `item-${String((position * 7919) % 10_007).padStart(5, "0")}`;
}

interface SessionRecord {
  readonly position: number;
  /** A record of a kind the reader never shows; it still moves the cursor. */
  readonly dropped: boolean;
  revision: number;
  running: boolean;
  /** The revision any read last sent, so a follow page sends a changed item again. */
  sentRevision: number;
}

/**
 * A reader that honours the four cursor rules the chat relies on: a cursorless read returns the
 * newest items; a cursor continues in the direction it was read; a follow page that repeats
 * anything puts its repeats first and ends them with its anchor; a follow page never skips an item.
 * Codex style repeats the tools still running, which the web may never have loaded, and both
 * styles repeat a changed item. Forward reads scan a window of records, so a window of dropped
 * kinds gives an empty page whose cursor still moves; backward reads scan until they fill a page.
 */
class FakeSession {
  readonly records: SessionRecord[] = [];
  /** The next cursor read is refused as cursor-stale, as after a compaction. */
  staleNext = false;

  readonly #codexStyle: boolean;

  public constructor(codexStyle: boolean) {
    this.#codexStyle = codexStyle;
  }

  public append(count: number, runningEvery: number, dropped = false): void {
    for (let index = 0; index < count; index += 1) {
      const position = this.records.length;
      this.records.push({ position, dropped, revision: 1, running: !dropped && position % runningEvery === 1, sentRevision: 0 });
    }
  }

  public visible(): SessionRecord[] {
    return this.records.filter((record) => !record.dropped);
  }

  public finishRunning(ordinal: number): void {
    const running = this.visible().filter((record) => record.running);
    const record = running[ordinal % Math.max(1, running.length)];
    if (record !== undefined) {
      record.running = false;
      record.revision += 1;
    }
  }

  public item(record: SessionRecord): TranscriptItem {
    const itemId = sessionItemId(record.position);
    if (record.position % 3 === 1) {
      return {
        kind: "tool",
        itemId,
        revision: record.revision,
        recordedAt: null,
        toolName: "exec_command",
        inputSummary: `step ${String(record.position)}`,
        text: record.running ? null : `result ${String(record.revision)}`,
        clip: { clipped: false },
        abandoned: false,
      };
    }
    return {
      kind: record.position % 3 === 0 ? "you" : "agent",
      itemId,
      revision: record.revision,
      recordedAt: null,
      text: `${itemId} r${String(record.revision)}`,
      clip: { clipped: false },
      abandoned: false,
    };
  }

  public read(request: TranscriptReadRequest): TranscriptReadOutcome {
    const count = this.records.length;
    const cursorIndex = request.cursor === undefined ? undefined : Number(request.cursor.slice(2));
    if (cursorIndex !== undefined && this.staleNext) {
      this.staleNext = false;
      return { kind: "refused", code: "transcript-refused", message: "the cursor is stale", transcriptRefusal: "cursor-stale" };
    }
    if (request.direction === "before") {
      const collected: SessionRecord[] = [];
      let start = cursorIndex ?? count;
      while (start > 0 && collected.length < request.limit) {
        start -= 1;
        const record = this.records[start] as SessionRecord;
        if (!record.dropped) collected.push(record);
      }
      for (const record of collected) record.sentRevision = record.revision;
      return {
        kind: "page",
        items: collected.map((record) => this.item(record)),
        cursor: `b:${String(start)}`,
        reachedEnd: start === 0,
      };
    }
    const from = cursorIndex === undefined ? Math.max(0, count - request.limit) : cursorIndex + 1;
    const window = this.records.slice(from, from + request.limit);
    const fresh = window.filter((record) => !record.dropped);
    for (const record of fresh) record.sentRevision = record.revision;
    const repeats = cursorIndex === undefined ? [] : this.repeatsBefore(from, cursorIndex);
    const lastIndex = window.at(-1)?.position ?? cursorIndex ?? count - 1;
    const page = [...repeats, ...fresh];
    return {
      kind: "page",
      items: page.map((record) => this.item(record)),
      cursor: `f:${String(lastIndex)}`,
      reachedEnd: lastIndex === count - 1,
    };
  }

  private repeatsBefore(from: number, cursorIndex: number): SessionRecord[] {
    const repeats: SessionRecord[] = [];
    // The anchor is the last item the reader showed at or before the cursor.
    const anchor = this.records.slice(0, cursorIndex + 1).findLast((record) => !record.dropped);
    for (const record of this.records.slice(0, from)) {
      if (record.dropped) continue;
      const changed = record.sentRevision !== 0 && record.revision !== record.sentRevision;
      if (record !== anchor && ((this.#codexStyle && record.running) || changed)) {
        repeats.push(record);
        record.sentRevision = record.revision;
      }
    }
    // A page that carries any repeat always carries its anchor, last among the repeats; a changed
    // anchor is itself a repeat.
    const anchorChanged = anchor !== undefined && anchor.revision !== anchor.sentRevision;
    const anchorRepeated = anchor !== undefined && (this.#codexStyle || repeats.length > 0 || anchorChanged);
    if (anchorRepeated) {
      anchor.sentRevision = anchor.revision;
      return [...repeats, anchor];
    }
    return repeats;
  }
}

type Operation =
  | { readonly kind: "append"; readonly count: number }
  | { readonly kind: "append-dropped"; readonly count: number }
  | { readonly kind: "stale" }
  | { readonly kind: "finish"; readonly ordinal: number }
  | { readonly kind: "advance"; readonly stepMs: number }
  | { readonly kind: "older" }
  | { readonly kind: "missing" }
  | { readonly kind: "hide-and-show" };

const operationArbitrary: fc.Arbitrary<Operation> = fc.oneof(
  { weight: 3, arbitrary: fc.integer({ min: 1, max: 130 }).map((count) => ({ kind: "append" as const, count })) },
  { weight: 1, arbitrary: fc.integer({ min: 1, max: 70 }).map((count) => ({ kind: "append-dropped" as const, count })) },
  { weight: 1, arbitrary: fc.constant({ kind: "stale" as const }) },
  { weight: 2, arbitrary: fc.nat({ max: 20 }).map((ordinal) => ({ kind: "finish" as const, ordinal })) },
  { weight: 4, arbitrary: fc.constantFrom(100, 500, 1_000, 2_500).map((stepMs) => ({ kind: "advance" as const, stepMs })) },
  { weight: 2, arbitrary: fc.constant({ kind: "older" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "missing" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "hide-and-show" as const }) },
);

interface ChatView {
  readonly items: readonly TranscriptItem[];
  readonly gapsAfter: readonly string[];
  readonly unlinkedAfter: readonly string[];
}

function viewOf(controller: ChatSessionController): ChatView {
  const state = controller.getState() as ReturnType<ChatSessionController["getState"]> & { unlinkedAfter?: readonly string[] };
  return { items: state.items, gapsAfter: state.gapsAfter, unlinkedAfter: state.unlinkedAfter ?? [] };
}

function positionOf(itemId: string, positions: ReadonlyMap<string, number>): number {
  const position = positions.get(itemId);
  assert.notEqual(position, undefined, `${itemId} is not an item of the session`);
  return position as number;
}

/**
 * Shown items are in session order, every place where items are missing carries a marker, and the
 * links place every shown item after the one before it, so no order came from a fallback.
 */
function assertNoMisplacementOrSilentHole(view: ChatView, positions: ReadonlyMap<string, number>): void {
  assert.deepEqual(view.unlinkedAfter, [], "an item was shown after one no link places it after");
  const shown = view.items.map((item) => positionOf(item.itemId, positions));
  for (let index = 1; index < shown.length; index += 1) {
    const earlier = shown[index - 1] as number;
    const later = shown[index] as number;
    assert.ok(later > earlier, `visible item ${String(later)} is shown after ${String(earlier)}`);
    if (later !== earlier + 1) {
      assert.ok(
        view.gapsAfter.includes((view.items[index - 1] as TranscriptItem).itemId),
        `visible items ${String(earlier + 1)} to ${String(later - 1)} are missing with no marker`,
      );
    }
  }
}

void test("a chat following a live session never misplaces an item, never hides a hole, and ends with the whole session", () => {
  fc.assert(fc.property(
    fc.integer({ min: 0, max: 160 }),
    fc.integer({ min: 0, max: 70 }),
    fc.boolean(),
    fc.integer({ min: 2, max: 6 }),
    fc.array(operationArbitrary, { minLength: 1, maxLength: 40 }),
    (history, trailingDropped, codexStyle, runningEvery, operations) => {
      const clock = new SteppedClock();
      const session = new FakeSession(codexStyle);
      session.append(history, runningEvery);
      session.append(trailingDropped, runningEvery, true);
      const positions = new Map<string, number>();
      const reads: TranscriptReadRequest[] = [];
      const controller = createChatSessionController({
        nodeId: "orbit",
        sessionId: "session-a",
        vendor: codexStyle ? "codex" : "claude",
        clock,
        intervalMs,
        readTranscript: (request, onSettle) => {
          reads.push(request);
          onSettle(session.read(request));
          return `read-${String(reads.length)}`;
        },
        abandonRead: () => undefined,
      });
      const loadMissing = (controller as ChatSessionController & { loadMissing?: () => void }).loadMissing;
      const indexPositions = (): void => {
        session.visible().forEach((record, ordinal) => positions.set(sessionItemId(record.position), ordinal));
      };
      indexPositions();
      controller.setActive(true);
      for (const operation of operations) {
        if (operation.kind === "append") {
          session.append(operation.count, runningEvery);
          indexPositions();
        } else if (operation.kind === "append-dropped") {
          session.append(operation.count, runningEvery, true);
        } else if (operation.kind === "stale") {
          session.staleNext = true;
        } else if (operation.kind === "finish") {
          session.finishRunning(operation.ordinal);
        } else if (operation.kind === "advance") {
          clock.advance(operation.stepMs);
        } else if (operation.kind === "older") {
          controller.loadOlder();
        } else if (operation.kind === "missing") {
          loadMissing?.();
        } else {
          controller.setActive(false);
          clock.advance(3_000);
          controller.setActive(true);
        }
        assertNoMisplacementOrSilentHole(viewOf(controller), positions);
      }
      for (let round = 0; round < 400; round += 1) {
        const view = viewOf(controller);
        if (view.gapsAfter.length > 0) loadMissing?.();
        if (!controller.getState().reachedStart) controller.loadOlder();
        clock.advance(intervalMs);
        assertNoMisplacementOrSilentHole(viewOf(controller), positions);
      }
      const final = viewOf(controller);
      assert.deepEqual(final.gapsAfter, []);
      assert.deepEqual(
        final.items.map((item) => `${item.itemId}@${String(item.revision)}`),
        session.visible().map((record) => `${sessionItemId(record.position)}@${String(record.revision)}`),
      );
    },
  ), {
    numRuns: propertyRunCount,
    includeErrorInReport: true,
    // Shapes larger runs found: an empty session at the first read, a tail of dropped records at
    // the first read, and a tool finishing behind such a tail, older than the newest page.
    examples: [
      [0, 0, false, 2, [{ kind: "append", count: 51 }, { kind: "finish", ordinal: 0 }]],
      [4, 50, true, 2, [{ kind: "append", count: 48 }]],
      [1, 50, false, 2, [{ kind: "advance", stepMs: 1_000 }, { kind: "append", count: 1 }]],
      [52, 50, false, 2, [{ kind: "advance", stepMs: 2_500 }, { kind: "older" }, { kind: "advance", stepMs: 1_000 }, { kind: "finish", ordinal: 0 }]],
      [0, 0, false, 2, [{ kind: "append", count: 27 }, { kind: "hide-and-show" }, { kind: "append", count: 25 }, { kind: "append-dropped", count: 50 }, { kind: "finish", ordinal: 0 }]],
    ],
  });
});
