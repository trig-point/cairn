import { useLayoutEffect, useMemo, useRef, useState } from "react";

import { DiagramCardFace } from "./DiagramCardFace.tsx";
import type { DiagramEdge, DiagramNode } from "./model.ts";

type Measured = Readonly<{ nodes: readonly DiagramNode[]; edges: readonly DiagramEdge[] }>;

/**
 * Gives each node the height its content takes at this width; with no width, hands the nodes back as they are.
 * `layer` must be rendered where the diagram's styles reach. `measured` is null until the first measure.
 */
export function useMeasuredCards(nodes: readonly DiagramNode[], edges: readonly DiagramEdge[], width: number | null): Readonly<{ measured: Measured | null; layer: React.JSX.Element | null }> {
  const root = useRef<HTMLDivElement>(null);
  const [kept, setKept] = useState<Measured | null>(null);
  const unmeasured = useMemo((): Measured => ({ nodes, edges }), [nodes, edges]);
  useLayoutEffect(() => {
    const cards = [...(root.current?.children ?? [])] as HTMLElement[];
    if (width === null || cards.length !== nodes.length) return undefined;
    const read = () => {
      const heights = cards.map((card) => card.offsetHeight);
      // A card that is not laid out reads 0, which is no height to lay a map out with.
      if (heights.includes(0)) return;
      const sized = nodes.map((node, index) => ({ ...node, height: heights[index]! }));
      // The same object while nothing changed, so the diagram does not lay out again.
      setKept((last) => (last !== null && last.edges === edges && JSON.stringify(last.nodes) === JSON.stringify(sized) ? last : { nodes: sized, edges }));
    };
    read();
    // A font that loads late changes a card's height without any change here.
    const observer = new ResizeObserver(read);
    for (const card of cards) observer.observe(card);
    return () => { observer.disconnect(); };
  }, [nodes, edges, width]);
  if (width === null) return { measured: unmeasured, layer: null };
  const layer = (
    <div ref={root} className="diagram-measure" aria-hidden="true" inert>
      {nodes.map((node) => <DiagramCardFace key={node.id} node={node} width={width} />)}
    </div>
  );
  return { measured: kept, layer };
}
