import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import {
  emptyTranscriptThread,
  mergeTranscriptRun,
  orderedTranscript,
  type TranscriptItem,
  type TranscriptLink,
  type TranscriptRun,
} from "../src/features/chat/merge.ts";

const propertyRunCount = 300;

/**
 * The model: a session is a list of item ids in true order, and every copy of an item a page
 * carries is a pure function of its id and revision. Revision 0 of a tool call has no result yet.
 * The expected thread is written from the model alone: the union of the ids delivered, in true
 * order, each at the highest revision delivered.
 */
interface ModelPage {
  readonly start: number;
  readonly end: number;
  readonly revisions: readonly number[];
  readonly anchor: "after" | "before" | "after-gap" | "none";
}

function modelItemId(position: number): string {
  // Ids are deliberately not in true order, so a sort by id cannot pass for session order.
  return `item-${String((position * 7919) % 10_007).padStart(5, "0")}`;
}

function modelItem(position: number, revision: number): TranscriptItem {
  const itemId = modelItemId(position);
  if (position % 3 === 1) {
    return {
      kind: "tool",
      itemId,
      revision,
      recordedAt: null,
      toolName: "exec_command",
      inputSummary: `step ${String(position)}`,
      text: revision === 0 ? null : `result of ${itemId} at revision ${String(revision)}`,
      clip: { clipped: false },
      abandoned: false,
    };
  }
  return {
    kind: position % 3 === 0 ? "you" : "agent",
    itemId,
    revision,
    recordedAt: null,
    text: `${itemId} at revision ${String(revision)}`,
    clip: { clipped: false },
    abandoned: false,
  };
}

/**
 * A page as the chat merges it: its items are neighbours, and a cursor page is joined to the item
 * its cursor continues from. "after-gap" is the chat's own shape for a newest page that shares
 * nothing with the thread: it is after the thread's last item, maybe with items between.
 */
function runForPage(page: ModelPage, sessionLength: number): TranscriptRun {
  const items = page.revisions.map((revision, offset) => modelItem(page.start + offset, revision));
  const links: TranscriptLink[] = [];
  for (let offset = 1; offset < items.length; offset += 1) {
    links.push({ earlierId: modelItemId(page.start + offset - 1), laterId: modelItemId(page.start + offset), adjacent: true });
  }
  if ((page.anchor === "after" || page.anchor === "after-gap") && page.start > 0) {
    links.push({ earlierId: modelItemId(page.start - 1), laterId: modelItemId(page.start), adjacent: page.anchor === "after" });
  }
  if (page.anchor === "before" && page.end < sessionLength) {
    links.push({ earlierId: modelItemId(page.end - 1), laterId: modelItemId(page.end), adjacent: true });
  }
  return { items, links };
}

/** The model's gaps: a delivered position whose next delivered position is not a proven neighbour. */
function expectedGapsAfter(pages: readonly ModelPage[], sessionLength: number): readonly string[] {
  const delivered = new Set<number>();
  const proven = new Set<number>();
  for (const page of pages) {
    for (let position = page.start; position < page.end; position += 1) {
      delivered.add(position);
      if (position + 1 < page.end) proven.add(position);
    }
    if (page.anchor === "after" && page.start > 0) proven.add(page.start - 1);
    if (page.anchor === "before" && page.end < sessionLength) proven.add(page.end - 1);
  }
  const positions = [...delivered].sort((left, right) => left - right);
  return positions.slice(0, -1)
    .filter((position, index) => positions[index + 1] !== position + 1 || !proven.has(position))
    .map(modelItemId);
}

function expectedThread(pages: readonly ModelPage[]): readonly TranscriptItem[] {
  const highestRevision = new Map<number, number>();
  for (const page of pages) {
    page.revisions.forEach((revision, offset) => {
      const position = page.start + offset;
      highestRevision.set(position, Math.max(revision, highestRevision.get(position) ?? -1));
    });
  }
  return [...highestRevision.keys()]
    .sort((left, right) => left - right)
    .map((position) => modelItem(position, highestRevision.get(position) as number));
}

function mergeAllWithGaps(runs: readonly TranscriptRun[]): ReturnType<typeof orderedTranscript> {
  let thread = emptyTranscriptThread;
  for (const run of runs) {
    thread = mergeTranscriptRun(thread, run);
  }
  return orderedTranscript(thread);
}


/**
 * A session walked by cursor pages the way the chat reads it (each page joined to its neighbour by
 * an anchor, from either side), plus overlapping pages read without a cursor. Every page carries
 * each item at some revision, so the same item can arrive older or newer on different pages.
 */
const sessionPagesArbitrary = fc.integer({ min: 1, max: 40 }).chain((sessionLength) => fc.record({
  sessionLength: fc.constant(sessionLength),
  cuts: fc.uniqueArray(fc.integer({ min: 1, max: Math.max(1, sessionLength - 1) }), { maxLength: 8 })
    .map((cuts) => cuts.filter((cut) => cut < sessionLength).sort((left, right) => left - right)),
  anchorSides: fc.array(fc.constantFrom<"after" | "before" | "after-gap">("after", "before", "after-gap"), { minLength: 10, maxLength: 10 }),
  overlapping: fc.array(
    fc.tuple(fc.nat({ max: sessionLength - 1 }), fc.nat({ max: sessionLength - 1 }))
      .map(([first, second]) => ({ start: Math.min(first, second), end: Math.max(first, second) + 1 })),
    { maxLength: 6 },
  ),
  revisionSeed: fc.array(fc.nat({ max: 4 }), { minLength: 400, maxLength: 400 }),
})).map(({ sessionLength, cuts, anchorSides, overlapping, revisionSeed }) => {
  let seedIndex = 0;
  const revisionsFor = (start: number, end: number): number[] => Array.from({ length: end - start }, () => {
    seedIndex += 1;
    return revisionSeed[seedIndex % revisionSeed.length] as number;
  });
  const bounds = [0, ...cuts, sessionLength];
  const chunks: { start: number; end: number }[] = [];
  for (let index = 1; index < bounds.length; index += 1) {
    chunks.push({ start: bounds[index - 1] as number, end: bounds[index] as number });
  }
  const pages: ModelPage[] = chunks.map((chunk) => ({
    ...chunk,
    revisions: revisionsFor(chunk.start, chunk.end),
    anchor: "none",
  }));
  // Each join between neighbouring chunks is proven once, by the later chunk's after-anchor or the
  // earlier chunk's before-anchor, as a cursor read in either direction proves it. A chunk already
  // anchored on its other side is read again as its own page, as a repeated cursor read would be.
  const anchorChunk = (chunkIndex: number, anchor: "after" | "before" | "after-gap"): void => {
    const page = pages[chunkIndex] as ModelPage;
    if (page.anchor === "none") {
      pages[chunkIndex] = { ...page, anchor };
    } else {
      pages.push({ start: page.start, end: page.end, revisions: revisionsFor(page.start, page.end), anchor });
    }
  };
  for (let chunkIndex = 1; chunkIndex < chunks.length; chunkIndex += 1) {
    const side = anchorSides[chunkIndex % anchorSides.length] ?? "after";
    if (side !== "before") {
      anchorChunk(chunkIndex, side);
    } else {
      anchorChunk(chunkIndex - 1, "before");
    }
  }
  for (const range of overlapping) {
    pages.push({ ...range, revisions: revisionsFor(range.start, range.end), anchor: "none" });
  }
  return { sessionLength, pages };
});

function tidy(items: readonly TranscriptItem[]): readonly string[] {
  return items.map((item) => JSON.stringify(item));
}

void test("convergence: pages merged in any order give the session's items in session order, each at its highest revision", () => {
  fc.assert(fc.property(
    sessionPagesArbitrary.chain(({ sessionLength, pages }) => fc.record({
      sessionLength: fc.constant(sessionLength),
      pages: fc.constant(pages),
      arrival: fc.shuffledSubarray(pages, { minLength: pages.length, maxLength: pages.length }),
    })),
    ({ sessionLength, pages, arrival }) => {
      const merged = mergeAllWithGaps(arrival.map((page) => runForPage(page, sessionLength)));
      assert.deepEqual(tidy(merged.items), tidy(expectedThread(pages)));
      assert.deepEqual([...merged.gapsAfter].sort(), [...expectedGapsAfter(pages, sessionLength)].sort());
    },
  ), { numRuns: propertyRunCount });
});

void test("two runs no link joins are reported as unlinked and shown past a gap in arrival order, never sorted by id", () => {
  // modelItemId(3) sorts before modelItemId(1), so an id sort would put the later run first.
  const earlierRun = runForPage({ start: 0, end: 2, revisions: [1, 1], anchor: "none" }, 4);
  const laterRun = runForPage({ start: 2, end: 4, revisions: [1, 1], anchor: "none" }, 4);
  assert.ok(modelItemId(3) < modelItemId(1));
  const merged = mergeAllWithGaps([earlierRun, laterRun]);
  assert.deepEqual(merged.items.map((item) => item.itemId), [0, 1, 2, 3].map(modelItemId));
  assert.deepEqual(merged.unlinkedAfter, [modelItemId(1)]);
  assert.ok(merged.gapsAfter.includes(modelItemId(1)));
  const linked = mergeAllWithGaps([earlierRun, laterRun, runForPage({ start: 2, end: 4, revisions: [1, 1], anchor: "after" }, 4)]);
  assert.deepEqual(linked.unlinkedAfter, []);
});

void test("of two copies of one revision, the one naming its sends is kept, in either order", () => {
  const plain: TranscriptItem = { kind: "you", itemId: "prompt", revision: 1, recordedAt: null, text: "z", clip: { clipped: false }, abandoned: false };
  const labelled: TranscriptItem = { ...plain, sender: { kind: "operator", via: "web" } };
  const named: TranscriptItem = { ...plain, text: "a", sends: ["0123456789abcdef"] };
  for (const other of [plain, labelled]) {
    for (const arrival of [[named, other], [other, named]]) {
      const thread = arrival.reduce((merged, item) => mergeTranscriptRun(merged, { items: [item], links: [] }), emptyTranscriptThread);
      assert.deepEqual(orderedTranscript(thread).items, [named]);
    }
  }
});
