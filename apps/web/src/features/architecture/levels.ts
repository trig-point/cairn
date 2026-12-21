import { CAIRN_SOURCE_REPOSITORY, GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";

import type { ArchitectureModel } from "./model.ts";

type Box = ArchitectureModel["boxes"][number];
type Connection = ArchitectureModel["connections"][number];

/** The URL search: the box whose children are shown, and the selected box. Absent means the system level. */
export type ArchitectureSearch = { readonly level?: string; readonly box?: string };

export type ArchitectureView = { readonly level: Box | null; readonly selected: Box | null };

export type DrawnLevel = {
  readonly boxes: readonly Box[];
  readonly lines: readonly { readonly id: string; readonly source: string; readonly target: string }[];
};

export type ListedConnection = { readonly connection: Connection; readonly from: Box; readonly to: Box };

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

/** Opening a box with children shows them; opening any other box selects it. */
export function openBox(model: ArchitectureModel, view: ArchitectureView, id: string): ArchitectureView {
  const box = boxById(model, id);
  if (box === undefined) return view;
  return hasChildren(model, id) ? { level: box, selected: null } : { level: view.level, selected: box };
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
