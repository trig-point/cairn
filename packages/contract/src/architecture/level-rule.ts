import type { ArchitectureModel } from "./model.ts";

export type Box = ArchitectureModel["boxes"][number];

export type DrawnLevel = {
  readonly boxes: readonly Box[];
  readonly lines: readonly { readonly id: string; readonly source: string; readonly target: string }[];
};

/** The most boxes any stretch of a level as tall as the canvas's visible area may show. */
export const MAX_BOXES_PER_SCREEN = 12;

export const childrenOf = (model: ArchitectureModel, parent: string | null) => model.boxes.filter((box) => box.parent === parent);

export function boxById(model: ArchitectureModel, id: string | undefined): Box | undefined {
  return id === undefined ? undefined : model.boxes.find((box) => box.id === id);
}

export function ancestry(model: ArchitectureModel, box: Box): Box[] {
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
