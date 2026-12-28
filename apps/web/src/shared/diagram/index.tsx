import { lazy, Suspense } from "react";

import type { DiagramProps } from "./model.ts";
import { DiagramStatus } from "./status.tsx";

export { useMeasuredCards } from "./measure.tsx";
export { columnsPreset, layeredPreset } from "./model.ts";
export type { DiagramEdge, DiagramNode } from "./model.ts";

const DiagramCanvas = lazy(() => import("./DiagramCanvas.tsx"));

/**
 * A node and edge diagram laid out by ELK in a Web Worker. React Flow, its styles and the layout
 * client load on first render; pass memoized nodes, edges and preset, since a change starts a layout.
 */
export function Diagram(props: DiagramProps) {
  return (
    <Suspense fallback={<DiagramStatus />}>
      <DiagramCanvas {...props} />
    </Suspense>
  );
}
