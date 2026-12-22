import { useMemo } from "react";

import { layeredPreset, type DiagramNode } from "../../shared/diagram/index.tsx";
import { useUiZoom } from "../settings/index.ts";
import { hasChildren } from "./levels.ts";
import type { ArchitectureModel } from "@cairn/contract/architecture";

type Box = ArchitectureModel["boxes"][number];

/**
 * Cards tall enough for the title, four lines of description and the kind chip, and narrow enough, with
 * tight layers, that a section of five layers still fits the canvas width at a readable zoom. The type
 * scales with the app's zoom setting, so the card does too.
 */
function architecturePreset(zoomPercent: number) {
  const scale = zoomPercent / 100;
  return {
    ...layeredPreset,
    elkOptions: { ...layeredPreset.elkOptions, "elk.layered.spacing.nodeNodeBetweenLayers": "48" },
    nodeWidth: Math.round(230 * scale),
    nodeHeight: Math.round(120 * scale),
    // React Flow reads a number as pixels; the shared preset's 0.04 therefore pads nothing.
    fitPadding: 24,
  };
}

/** The preset for the current zoom, the same object until the zoom changes so a diagram lays out once per change. */
export function useArchitecturePreset() {
  const { percent } = useUiZoom();
  return useMemo(() => architecturePreset(percent), [percent]);
}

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
    ...(hasChildren(model, box.id) ? { action: { text: "Parts", label: `View ${box.name} parts` } } : {}),
  };
}
