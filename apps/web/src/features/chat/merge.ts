import type { TranscriptItem } from "@cairn/chat-view/chatTypes";

export type { TranscriptItem };

/**
 * Every page merged so far for one session, kept as parts that each merge the same way in any
 * order: the highest revision seen per item id, the "comes before" pairs proven so far, and which
 * of those pairs are proven neighbours. The ordered list and its gaps are derived from them, so a
 * repeated or late page cannot change the result.
 */
export interface TranscriptThread {
  readonly items: ReadonlyMap<string, TranscriptItem>;
  readonly successors: ReadonlyMap<string, ReadonlySet<string>>;
  readonly neighbours: ReadonlySet<string>;
}

export const emptyTranscriptThread: TranscriptThread = {
  items: new Map(),
  successors: new Map(),
  neighbours: new Set(),
};

/** One order fact; `adjacent` says nothing lies between the two items. */
export interface TranscriptLink {
  readonly earlierId: string;
  readonly laterId: string;
  readonly adjacent: boolean;
}

/** A page's items and the order facts placed for them; an item with no link only updates. */
export interface TranscriptRun {
  readonly items: readonly TranscriptItem[];
  readonly links: readonly TranscriptLink[];
}

export interface OrderedTranscript {
  readonly items: readonly TranscriptItem[];
  /** Items after which messages are missing: the next item shown is not a proven neighbour. */
  readonly gapsAfter: readonly string[];
  /**
   * Items whose next shown item no link places after them. Always empty when every page was
   * placed against the thread; anything here is a placement bug, and it shows as a gap.
   */
  readonly unlinkedAfter: readonly string[];
}

function neighbourKey(earlierId: string, laterId: string): string {
  return `${earlierId}\u0000${laterId}`;
}

/** What the host proved about a prompt: the sends it holds count more than its sender. */
function verifiedRank(item: TranscriptItem): number {
  if (item.kind !== "you") return 0;
  return (item.sends === undefined ? 0 : 2) + (item.sender === undefined ? 0 : 1);
}

// Revisions tie only when the connector repeats the same item; prefer what the host verified over an
// unverified copy before breaking any remaining tie deterministically by serialized form.
function newerItem(current: TranscriptItem | undefined, incoming: TranscriptItem): TranscriptItem {
  if (current === undefined || incoming.revision > current.revision) {
    return incoming;
  }
  if (incoming.revision < current.revision) {
    return current;
  }
  const rankDelta = verifiedRank(incoming) - verifiedRank(current);
  if (rankDelta !== 0) {
    return rankDelta > 0 ? incoming : current;
  }
  return JSON.stringify(incoming) > JSON.stringify(current) ? incoming : current;
}

export function mergeTranscriptRun(thread: TranscriptThread, run: TranscriptRun): TranscriptThread {
  const items = new Map(thread.items);
  for (const item of run.items) {
    items.set(item.itemId, newerItem(items.get(item.itemId), item));
  }
  const successors = new Map<string, ReadonlySet<string>>(thread.successors);
  const neighbours = new Set(thread.neighbours);
  for (const link of run.links) {
    if (link.earlierId === link.laterId) {
      continue;
    }
    const known = successors.get(link.earlierId);
    if (known?.has(link.laterId) !== true) {
      successors.set(link.earlierId, new Set([...(known ?? []), link.laterId]));
    }
    if (link.adjacent) {
      neighbours.add(neighbourKey(link.earlierId, link.laterId));
    }
  }
  return { items, successors, neighbours };
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** How many proven predecessors each known item has; pairs naming an unknown item are ignored. */
function predecessorCounts(thread: TranscriptThread): Map<string, number> {
  const counts = new Map<string, number>();
  for (const itemId of thread.items.keys()) {
    counts.set(itemId, 0);
  }
  for (const [earlierId, laterIds] of thread.successors) {
    if (!counts.has(earlierId)) {
      continue;
    }
    for (const laterId of laterIds) {
      const count = counts.get(laterId);
      if (count !== undefined) {
        counts.set(laterId, count + 1);
      }
    }
  }
  return counts;
}

function insertInArrivalOrder(ready: string[], itemId: string, arrival: ReadonlyMap<string, number>): void {
  const rank = arrival.get(itemId) as number;
  const insertAt = ready.findIndex((candidate) => rank < (arrival.get(candidate) as number));
  ready.splice(insertAt === -1 ? ready.length : insertAt, 0, itemId);
}

/**
 * The items in session order: a topological sort of the proven pairs. When every page was placed
 * against the thread the pairs leave no choice. If they ever do, the item that arrived first goes
 * first and `unlinkedAfter` reports the boundary, so a placement bug is visible rather than sorted.
 */
function orderedTranscriptItems(thread: TranscriptThread): readonly TranscriptItem[] {
  const counts = predecessorCounts(thread);
  const arrival = new Map([...thread.items.keys()].map((itemId, index) => [itemId, index]));
  const ready = [...counts].filter(([, count]) => count === 0).map(([itemId]) => itemId);
  const placed = new Set<string>();
  const ordered: TranscriptItem[] = [];
  while (ready.length > 0) {
    const itemId = ready.shift() as string;
    placed.add(itemId);
    ordered.push(thread.items.get(itemId) as TranscriptItem);
    for (const laterId of thread.successors.get(itemId) ?? []) {
      const count = counts.get(laterId);
      if (count !== undefined) {
        counts.set(laterId, count - 1);
        if (count === 1) {
          insertInArrivalOrder(ready, laterId, arrival);
        }
      }
    }
  }
  // A cycle means two pages disagreed on order; its items still show, after the rest, by id.
  const unplaced = [...thread.items.keys()].filter((itemId) => !placed.has(itemId)).sort(compareIds);
  return [...ordered, ...unplaced.map((itemId) => thread.items.get(itemId) as TranscriptItem)];
}

export function orderedTranscript(thread: TranscriptThread): OrderedTranscript {
  const items = orderedTranscriptItems(thread);
  const gapsAfter: string[] = [];
  const unlinkedAfter: string[] = [];
  for (let index = 1; index < items.length; index += 1) {
    const earlierId = (items[index - 1] as TranscriptItem).itemId;
    const laterId = (items[index] as TranscriptItem).itemId;
    if (!thread.neighbours.has(neighbourKey(earlierId, laterId))) {
      gapsAfter.push(earlierId);
    }
    // A sorted list is the only one the links allow exactly when each shown pair is linked directly.
    if (thread.successors.get(earlierId)?.has(laterId) !== true) {
      unlinkedAfter.push(earlierId);
    }
  }
  return { items, gapsAfter, unlinkedAfter };
}

export interface PlacedPage {
  readonly run: TranscriptRun;
  /** The last item the walk reached in its direction, which the next page of that walk continues from. */
  readonly reached: string | undefined;
}

function rankOf(ordered: readonly TranscriptItem[]): Map<string, number> {
  return new Map(ordered.map((item, index) => [item.itemId, index]));
}

/**
 * Places a page read forward from `fromId` (items oldest first). An item already in the thread and
 * behind the walk, such as a re-sent anchor or a tool still running, only updates its revision and
 * never moves. A known item ahead of the walk moves the walk to it. New items follow the walk as its
 * neighbours, because a follow page never skips an item (reader rule 4 on `transcript.read`); a run
 * of them that ends before the next known item is bounded by it, with a gap until proven.
 */
export function placeForwardPage(
  ordered: readonly TranscriptItem[],
  page: readonly TranscriptItem[],
  fromId: string | undefined,
): PlacedPage {
  const ranks = rankOf(ordered);
  const links: TranscriptLink[] = [];
  let walkRank = fromId === undefined ? -1 : ranks.get(fromId) ?? -1;
  let previousId = fromId;
  let newRunEnd: string | undefined;
  for (const item of page) {
    const rank = ranks.get(item.itemId);
    if (rank !== undefined && rank <= walkRank) {
      continue;
    }
    if (previousId !== undefined) {
      links.push({ earlierId: previousId, laterId: item.itemId, adjacent: true });
    }
    previousId = item.itemId;
    if (rank === undefined) {
      newRunEnd = item.itemId;
    } else {
      walkRank = rank;
      newRunEnd = undefined;
    }
  }
  const nextKnown = ordered[walkRank + 1];
  if (newRunEnd !== undefined && nextKnown !== undefined) {
    links.push({ earlierId: newRunEnd, laterId: nextKnown.itemId, adjacent: false });
  }
  return { run: { items: page, links }, reached: previousId };
}

/** The mirror of placeForwardPage for a page read backward from `fromId` (items newest first). */
export function placeBackwardPage(
  ordered: readonly TranscriptItem[],
  page: readonly TranscriptItem[],
  fromId: string | undefined,
): PlacedPage {
  const ranks = rankOf(ordered);
  const links: TranscriptLink[] = [];
  let walkRank = fromId === undefined ? ordered.length : ranks.get(fromId) ?? ordered.length;
  let laterId = fromId;
  let newRunStart: string | undefined;
  for (const item of page) {
    const rank = ranks.get(item.itemId);
    if (rank !== undefined && rank >= walkRank) {
      continue;
    }
    if (laterId !== undefined) {
      links.push({ earlierId: item.itemId, laterId, adjacent: true });
    }
    laterId = item.itemId;
    if (rank === undefined) {
      newRunStart = item.itemId;
    } else {
      walkRank = rank;
      newRunStart = undefined;
    }
  }
  const previousKnown = ordered[walkRank - 1];
  if (newRunStart !== undefined && previousKnown !== undefined) {
    links.push({ earlierId: previousKnown.itemId, laterId: newRunStart, adjacent: false });
  }
  return { run: { items: page, links }, reached: laterId };
}
