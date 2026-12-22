import { CAIRN_SOURCE_REPOSITORY, GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";

import type { ArchitectureModel, GroupedArchitectureModel } from "./model.ts";

type Box = ArchitectureModel["boxes"][number];
type Connection = ArchitectureModel["connections"][number];

/** The URL search: the box whose children are shown, and the selected box. Absent means the system level. */
export type ArchitectureSearch = { readonly level?: string; readonly box?: string };

export type ArchitectureView = { readonly level: Box | null; readonly selected: Box | null };

export type DrawnLevel = {
  readonly boxes: readonly Box[];
  readonly lines: readonly { readonly id: string; readonly source: string; readonly target: string }[];
};

/** A group drawn as one section: its own boxes, the outside boxes its lines reach as stand-ins, and those lines. */
export type DrawnSection = {
  readonly name: string;
  readonly own: readonly Box[];
  readonly standIns: readonly Box[];
  readonly lines: DrawnLevel["lines"];
};

/** One screen when the level draws no more boxes than a screen holds; otherwise one section per group. */
export type LevelLayout =
  | { readonly kind: "screen"; readonly drawn: DrawnLevel }
  | { readonly kind: "sections"; readonly sections: readonly DrawnSection[] };

export type ListedConnection = { readonly connection: Connection; readonly from: Box; readonly to: Box };

/** The most boxes any stretch of a level as tall as the canvas's visible area may show. */
export const MAX_BOXES_PER_SCREEN = 12;

export const GITHUB_MAIN = `${GITHUB_WEB_ORIGIN}/${CAIRN_SOURCE_REPOSITORY}/blob/main/`;

const childrenOf = (model: ArchitectureModel, parent: string | null) => model.boxes.filter((box) => box.parent === parent);

export const hasChildren = (model: ArchitectureModel, id: string): boolean => model.boxes.some((box) => box.parent === id);

function boxById(model: ArchitectureModel, id: string | undefined): Box | undefined {
  return id === undefined ? undefined : model.boxes.find((box) => box.id === id);
}

function ancestry(model: ArchitectureModel, box: Box): Box[] {
  const chain = [box];
  for (let parent = boxById(model, box.parent ?? undefined); parent !== undefined; parent = boxById(model, parent.parent ?? undefined)) chain.push(parent);
  return chain;
}

/** Boxes that can stand for a connection end on a level: the level's children, and the siblings of the level and of each box above it. */
function standIns(model: ArchitectureModel, level: Box | null): Set<string> {
  const ids = new Set(childrenOf(model, null).map((box) => box.id));
  // Top down, so a deeper open box is removed after its parent adds it back as a child.
  for (const open of level === null ? [] : ancestry(model, level).reverse()) {
    ids.delete(open.id);
    for (const child of childrenOf(model, open.id)) ids.add(child.id);
  }
  return ids;
}

/** One rule for every level: each end at its nearest visible ancestor, ends on one box dropped, one line per pair of boxes. */
export function drawLevel(model: ArchitectureModel, level: Box | null): DrawnLevel {
  const visible = standIns(model, level);
  const own = new Set(childrenOf(model, level?.id ?? null).map((box) => box.id));
  const shownAs = (id: string) => {
    const box = boxById(model, id);
    return box === undefined ? undefined : ancestry(model, box).find((step) => visible.has(step.id))?.id;
  };
  const lines = new Map<string, { id: string; source: string; target: string }>();
  for (const connection of model.connections) {
    const source = shownAs(connection.from);
    const target = shownAs(connection.to);
    if (source === undefined || target === undefined || source === target || !(own.has(source) || own.has(target))) continue;
    const pair = [source, target].sort().join(" ");
    if (!lines.has(pair)) lines.set(pair, { id: connection.id, source, target });
  }
  const reached = new Set([...lines.values()].flatMap((line) => [line.source, line.target]));
  return { boxes: model.boxes.filter((box) => own.has(box.id) || reached.has(box.id)), lines: [...lines.values()] };
}

/**
 * Draws a level as one screen when its drawn boxes fit, otherwise as its groups' sections. A level the model
 * lists no groups for stays one screen, since there is nothing to split it by.
 */
export function layoutLevel(model: GroupedArchitectureModel, level: Box | null): LevelLayout {
  const drawn = drawLevel(model, level);
  const groups = model.levels.find((entry) => entry.level === (level?.id ?? null))?.groups ?? [];
  if (drawn.boxes.length <= MAX_BOXES_PER_SCREEN || groups.length === 0) return { kind: "screen", drawn };
  const sections = groups.map((group): DrawnSection => {
    const own = new Set(group.boxes);
    const lines = drawn.lines.filter((line) => own.has(line.source) || own.has(line.target));
    const reached = new Set(lines.flatMap((line) => [line.source, line.target]));
    return {
      name: group.name,
      own: group.boxes.flatMap((id) => boxById(model, id) ?? []),
      standIns: drawn.boxes.filter((box) => !own.has(box.id) && reached.has(box.id)),
      lines,
    };
  });
  return { kind: "sections", sections };
}

/** The vertical extent of one drawn card, in pixels from the top of its section. */
export type CardSpan = { readonly top: number; readonly bottom: number };

const WINDOW_EDGE = 0.01;

/** The most cards any stretch of the given height can touch; it only changes where a stretch starts or ends at a card edge. */
function mostInWindow(spans: readonly CardSpan[], viewHeight: number): number {
  const starts = spans.flatMap((span) => [span.top - viewHeight + WINDOW_EDGE, span.bottom - WINDOW_EDGE]);
  return Math.max(0, ...starts.map((start) => spans.filter((span) => span.bottom > start && span.top < start + viewHeight).length));
}

/**
 * The space to leave above each section, the smallest that keeps every stretch as tall as the canvas's visible
 * area at or under the screen limit. The first section never takes space. A section that alone holds more
 * cards than the limit gets a full view of space, which is as far apart as it can be set.
 */
export function sectionGaps(sections: readonly { readonly height: number; readonly spans: readonly CardSpan[] }[], viewHeight: number): number[] {
  const placed: CardSpan[] = [];
  let origin = 0;
  return sections.map((section, index) => {
    const at = (gap: number) => section.spans.map((span) => ({ top: origin + gap + span.top, bottom: origin + gap + span.bottom }));
    const fits = (gap: number) => mostInWindow([...placed, ...at(gap)], viewHeight) <= MAX_BOXES_PER_SCREEN;
    let gap = 0;
    if (index > 0 && !fits(0)) {
      let high = Math.ceil(viewHeight + origin);
      while (gap + 1 < high) {
        const middle = Math.floor((gap + high) / 2);
        if (fits(middle)) high = middle; else gap = middle;
      }
      gap = fits(high) ? high : Math.ceil(viewHeight);
    }
    placed.push(...at(gap));
    origin += gap + section.height;
    return gap;
  });
}

/** Reads the URL. A level must be a box with children and a selection a box drawn on it; anything else is the system level. */
export function viewOf(model: ArchitectureModel, search: ArchitectureSearch): ArchitectureView {
  const level = search.level === undefined ? null : boxById(model, search.level);
  if (level === undefined || (level !== null && !hasChildren(model, level.id))) return { level: null, selected: null };
  if (search.box === undefined) return { level, selected: null };
  const selected = drawLevel(model, level).boxes.find((box) => box.id === search.box);
  return selected === undefined ? { level: null, selected: null } : { level, selected };
}

export function searchOf(view: ArchitectureView): ArchitectureSearch {
  return { ...(view.level === null ? {} : { level: view.level.id }), ...(view.selected === null ? {} : { box: view.selected.id }) };
}

/**
 * Types the route search as two optional strings. TanStack merges the root route's raw search over
 * this result, so it does not gate the URL; viewOf is the check that falls back.
 */
export function validateArchitectureSearch(search: Record<string, unknown>): ArchitectureSearch {
  const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);
  const level = text(search.level);
  const box = text(search.box);
  return { ...(level === undefined ? {} : { level }), ...(box === undefined ? {} : { box }) };
}

/** Choosing a box selects it on the current level, whether or not it has parts. */
export function selectBox(model: ArchitectureModel, view: ArchitectureView, id: string): ArchitectureView {
  const box = boxById(model, id);
  return box === undefined ? view : { level: view.level, selected: box };
}

/** The level showing a box's children; a box without any leaves the view as it is. */
export function openParts(model: ArchitectureModel, view: ArchitectureView, id: string): ArchitectureView {
  const box = boxById(model, id);
  return box === undefined || !hasChildren(model, id) ? view : { level: box, selected: null };
}

/** Every connection touching the box or anything inside it, each as stored, with the box's own side first. */
export function connectionsOf(model: ArchitectureModel, box: Box): { readonly outgoing: ListedConnection[]; readonly incoming: ListedConnection[] } {
  const inside = (id: string) => {
    const end = boxById(model, id);
    return end !== undefined && ancestry(model, end).some((step) => step.id === box.id);
  };
  const outgoing: ListedConnection[] = [];
  const incoming: ListedConnection[] = [];
  for (const connection of model.connections) {
    const from = boxById(model, connection.from);
    const to = boxById(model, connection.to);
    if (from === undefined || to === undefined) continue;
    if (inside(connection.from)) outgoing.push({ connection, from, to });
    else if (inside(connection.to)) incoming.push({ connection, from, to });
  }
  return { outgoing, incoming };
}

/** The open boxes from the system level down to this level, for the breadcrumb. */
export function trail(model: ArchitectureModel, level: Box | null): Box[] {
  return level === null ? [] : ancestry(model, level).reverse();
}

/** The coarser level at `index` of the trail (-1 is the system level), with the box that leads back down selected. */
export function crumbSearch(crumbs: readonly Box[], index: number): ArchitectureSearch {
  const level = crumbs[index];
  const box = crumbs[index + 1];
  return { ...(level === undefined ? {} : { level: level.id }), ...(box === undefined ? {} : { box: box.id }) };
}
