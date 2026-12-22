import { useMemo } from "react";

import { layeredPreset, type DiagramNode } from "../../shared/diagram/index.tsx";
import { useUiZoom } from "../settings/index.ts";
import { hasChildren } from "./levels.ts";
import type { ArchitectureModel } from "@cairn/contract/architecture";
import type { RepositoryLayout } from "@cairn/contract";

type Box = ArchitectureModel["boxes"][number];

/** Stress places cards by their connections and can leave them overlapping, so a second run pushes them apart. */
function forceOptions(scale: number) {
  return {
    elkOptions: {
      "elk.algorithm": "stress",
      "elk.stress.desiredEdgeLength": String(Math.round(280 * scale)),
      "elk.randomSeed": "1",
    },
    secondPass: { "elk.algorithm": "sporeOverlap", "elk.spacing.nodeNode": String(Math.round(40 * scale)) },
  };
}

/**
 * Cards tall enough for the title, four lines of description and the kind chip, and narrow enough, with
 * tight layers, that a section of five layers still fits the canvas width at a readable zoom. The type
 * scales with the app's zoom setting, so the card does too.
 */
function architecturePreset(layout: RepositoryLayout, zoomPercent: number) {
  const scale = zoomPercent / 100;
  return {
    ...layeredPreset,
    ...(layout === "layered"
      ? { elkOptions: { ...layeredPreset.elkOptions, "elk.layered.spacing.nodeNodeBetweenLayers": "48" } }
      : forceOptions(scale)),
    nodeWidth: Math.round(230 * scale),
    nodeHeight: Math.round(120 * scale),
    // React Flow reads a number as pixels; the shared preset's 0.04 therefore pads nothing.
    fitPadding: 24,
  };
}

/** The preset for the current zoom, the same object until the layout or zoom changes so a diagram lays out once per change. */
export function useArchitecturePreset(layout: RepositoryLayout) {
  const { percent } = useUiZoom();
  return useMemo(() => architecturePreset(layout, percent), [layout, percent]);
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
