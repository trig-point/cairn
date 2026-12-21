import { layeredPreset, type DiagramNode } from "../../shared/diagram/index.tsx";
import { hasChildren } from "./levels.ts";
import type { ArchitectureModel } from "./model.ts";

type Box = ArchitectureModel["boxes"][number];

/**
 * Cards tall enough for the title, four lines of description and the kind chip, and narrow enough, with
 * tight layers, that a section of five layers still fits the canvas width at a readable zoom.
 */
export const ARCHITECTURE_PRESET = {
  ...layeredPreset,
  elkOptions: { ...layeredPreset.elkOptions, "elk.layered.spacing.nodeNodeBetweenLayers": "48" },
  nodeWidth: 230,
  nodeHeight: 120,
  // React Flow reads a number as pixels; the shared preset's 0.04 therefore pads nothing.
  fitPadding: 24,
};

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
