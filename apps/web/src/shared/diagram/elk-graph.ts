import type { ElkNode } from "elkjs/lib/elk-api.js";

import type { DiagramEdge, DiagramNode, DiagramPreset, Point } from "./model.ts";

export type ElkGraphResult = { readonly ok: true; readonly graph: ElkNode } | { readonly ok: false; readonly reason: string };

export function toElkGraph(nodes: readonly DiagramNode[], edges: readonly DiagramEdge[], preset: DiagramPreset): ElkGraphResult {
  const children: ElkNode[] = [];
  for (const node of nodes) {
    if (preset.needsColumns && node.column === undefined) {
      return { ok: false, reason: `Node ${node.id} has no column` };
    }
    children.push({
      id: node.id,
      width: preset.nodeWidth,
      height: node.height ?? preset.nodeHeight,
      ...(node.column === undefined ? {} : { layoutOptions: { "elk.partitioning.partition": String(node.column) } }),
    });
  }
  return {
    ok: true,
    graph: {
      id: "root",
      layoutOptions: { ...preset.elkOptions },
      children,
      edges: edges.map((edge) => ({ id: edge.id, sources: [edge.source], targets: [edge.target] })),
    },
  };
}

/**
 * The points of each edge's line as ELK drew it around the nodes, in the same coordinates as the positions.
 * An edge whose route is missing or unreadable is left out, and is drawn as a direct curve instead.
 */
export function routesFromElkResult(result: ElkNode): Map<string, readonly Point[]> {
  const routes = new Map<string, readonly Point[]>();
  for (const edge of result.edges ?? []) {
    const [section, ...rest] = edge.sections ?? [];
    if (section === undefined || rest.length > 0) continue;
    const points = [section.startPoint, ...(section.bendPoints ?? []), section.endPoint];
    if (points.every((point) => Number.isFinite(point?.x) && Number.isFinite(point?.y))) routes.set(edge.id, points);
  }
  return routes;
}

/** Throws when ELK left any requested node without a position, so a partial layout is a failure. */
export function fromElkResult(result: ElkNode, request: ElkNode): Map<string, Point> {
  const positions = new Map<string, Point>();
  for (const child of result.children ?? []) {
    if (child.x !== undefined && child.y !== undefined) positions.set(child.id, { x: child.x, y: child.y });
  }
  const missing = (request.children ?? []).find((child) => !positions.has(child.id));
  if (missing !== undefined) throw new Error(`No position for ${missing.id}`);
  return positions;
}
