import { layeredPreset, type DiagramNode } from "../../shared/diagram/index.tsx";
import { hasChildren } from "./levels.ts";
import type { ArchitectureModel } from "./model.ts";

type Box = ArchitectureModel["boxes"][number];

/** Cards tall enough for the title, three lines of description and the kind chip. */
export const ARCHITECTURE_PRESET = { ...layeredPreset, nodeWidth: 300, nodeHeight: 112 };

export const kindText = (box: Box) => box.kind.replace("-", " ");

/** A box as a card; an outside box standing in for a connection end is muted. */
export function toNode(model: ArchitectureModel, box: Box, standIn: boolean): DiagramNode {
  return {
    id: box.id,
    label: box.name,
    description: box.description,
    ariaLabel: `${box.name}, ${kindText(box)}${standIn ? ", outside this view" : ""}`,
    chips: [{ text: kindText(box), tone: hasChildren(model, box.id) ? "info" : "neutral" }],
    ...(standIn ? { muted: true } : {}),
  };
}
