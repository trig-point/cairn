import {
  Background, BaseEdge, Controls, Handle, Panel, Position, ReactFlow, type Edge, type EdgeProps, type FitViewOptions, type Node, type NodeProps, type ReactFlowInstance,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef } from "react";

import { DiagramCardFace } from "./DiagramCardFace.tsx";
import type { LayoutOutcome } from "./layout-client.ts";
import type { DiagramEdge, DiagramNode, DiagramPreset, DiagramProps, Point } from "./model.ts";
import { DiagramStatus } from "./status.tsx";

/** A ready state carries the graph and preset its positions were computed for, so newer props wait for their own layout. */
export type LayoutState =
  | { readonly status: "ready"; readonly positions: ReadonlyMap<string, Point>; readonly routes?: ReadonlyMap<string, readonly Point[]>; readonly nodes: readonly DiagramNode[]; readonly edges: readonly DiagramEdge[]; readonly preset: DiagramPreset }
  | Extract<LayoutOutcome, { status: "failed" }>
  | { readonly status: "pending" };

type CardNode = Node<{ node: DiagramNode }, "card">;
type RoutedEdge = Edge<{ points: readonly Point[] }, "routed">;

// Context, not node data: a new callback must not rebuild the nodes.
const CardAction = createContext<((id: string) => void) | undefined>(undefined);

const DiagramCard = memo(function DiagramCard({ data: { node } }: NodeProps<CardNode>) {
  const onAction = useContext(CardAction);
  return (
    <DiagramCardFace
      node={node} onAction={onAction}
      before={<Handle type="target" position={Position.Left} isConnectable={false} />}
      after={<Handle type="source" position={Position.Right} isConnectable={false} />}
    />
  );
});
const nodeTypes = { card: DiagramCard };

/** Draws the layout's own route, which goes around the cards, rather than a curve between the handles. */
function RoutedLine({ data }: EdgeProps<RoutedEdge>) {
  const path = data?.points.map((point, index) => `${index === 0 ? "M" : "L"}${String(point.x)},${String(point.y)}`).join(" ") ?? "";
  return <BaseEdge path={path} />;
}
const edgeTypes = { routed: RoutedLine };
// React Flow reads this key when keyboard moves are on. Enter opens a card on one page and selects it on another.
const ariaLabels = { "node.a11yDescription.keyboardDisabled": "Enter chooses the card. Escape returns to the diagram." };

export type KeyTarget = { closest?: (selector: string) => { getAttribute(name: string): string | null } | null };

/** Enter on a focused node opens it; Escape moves focus back to the canvas. */
export function diagramKeyHandler(onOpen: (id: string) => void, focusCanvas: () => void) {
  return (event: { readonly key: string; readonly target: KeyTarget; preventDefault(): void }): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      focusCanvas();
      return;
    }
    // Preventing Enter on the action button would stop it being pressed.
    if (event.target.closest?.("[data-card-action]")) return;
    const id = event.key === "Enter" ? event.target.closest?.(".react-flow__node")?.getAttribute("data-id") : undefined;
    if (id === undefined || id === null) return;
    event.preventDefault();
    onOpen(id);
  };
}

function toFlow(nodes: readonly DiagramNode[], edges: DiagramProps["edges"], positions: ReadonlyMap<string, Point>, routes: ReadonlyMap<string, readonly Point[]> | undefined, preset: DiagramPreset) {
  const flowNodes = nodes.flatMap((node): CardNode[] => {
    const position = positions.get(node.id);
    const height = node.height ?? preset.nodeHeight;
    const middle = height / 2;
    return position === undefined ? [] : [{
      id: node.id, type: "card", data: { node }, position, ariaLabel: node.ariaLabel,
      width: preset.nodeWidth, height, draggable: false, connectable: false,
      domAttributes: { "data-touch-exempt": "diagram-node" } as NonNullable<CardNode["domAttributes"]>,
      handles: [
        { type: "target", position: Position.Left, x: 0, y: middle, width: 1, height: 1 },
        { type: "source", position: Position.Right, x: preset.nodeWidth, y: middle, width: 1, height: 1 },
      ],
    }];
  });
  const flowEdges = edges.map((edge): Edge => {
    const points = routes?.get(edge.id);
    const classes = [edge.critical === true ? "diagram-edge-critical" : "", points === undefined ? "diagram-edge-direct" : ""].filter(Boolean).join(" ");
    return {
      id: edge.id, source: edge.source, target: edge.target, focusable: false, className: classes,
      ...(points === undefined ? {} : { type: "routed", data: { points } }),
      ...(edge.critical === true ? { zIndex: 1 } : {}),
    };
  });
  return { flowNodes, flowEdges };
}

/**
 * The padding of a full fit, in screen pixels. The fit frames only the cards, so each side also gets the room the routes
 * need beyond them at the largest zoom the fit can choose.
 */
function fitPaddings(nodes: readonly DiagramNode[], positions: ReadonlyMap<string, Point>, routes: ReadonlyMap<string, readonly Point[]> | undefined, preset: DiagramPreset) {
  const heights = new Map(nodes.map((node) => [node.id, node.height ?? preset.nodeHeight]));
  const cards = [...positions.values()];
  const points = [...(routes?.values() ?? [])].flat();
  const side = (beyond: number) => `${String(Math.max(Math.floor(preset.fitPadding), Math.ceil(beyond * preset.maxZoom)))}px` as `${number}px`;
  return {
    top: side(Math.min(...cards.map((card) => card.y)) - Math.min(...points.map((point) => point.y))),
    bottom: side(Math.max(...points.map((point) => point.y)) - Math.max(...[...positions].map(([id, card]) => card.y + (heights.get(id) ?? preset.nodeHeight)))),
    left: side(Math.min(...cards.map((card) => card.x)) - Math.min(...points.map((point) => point.x))),
    right: side(Math.max(...points.map((point) => point.x)) - Math.max(...cards.map((card) => card.x + preset.nodeWidth))),
  };
}

function DiagramFlow({ nodes, edges, preset, label, onOpen, onAction, focusId, refit, refitIfOffscreen, positions, routes }: DiagramProps & { readonly positions: ReadonlyMap<string, Point>; readonly routes: ReadonlyMap<string, readonly Point[]> | undefined }) {
  const canvas = useRef<HTMLDivElement>(null);
  const { flowNodes, flowEdges } = useMemo(() => toFlow(nodes, edges, positions, routes, preset), [nodes, edges, positions, routes, preset]);
  const onKey = useMemo(() => diagramKeyHandler(onOpen, () => canvas.current?.focus()), [onOpen]);
  // React Flow applies this once the pane has a size; a focused node is framed alone at the preset's reading zoom.
  const fit = useMemo((): FitViewOptions<CardNode> => (focusId !== undefined && positions.has(focusId)
    ? { nodes: [{ id: focusId }], minZoom: preset.focusZoom, maxZoom: preset.focusZoom }
    : { padding: fitPaddings(nodes, positions, routes, preset) }), [focusId, nodes, positions, routes, preset]);
  const flow = useRef<ReactFlowInstance<CardNode, Edge> | null>(null);
  const requests = useRef(0);
  const fitAgain = useCallback(() => {
    const element = canvas.current;
    if (element === null || flow.current === null) return;
    requests.current += 1;
    const request = requests.current;
    const size = `${String(element.clientWidth)}x${String(element.clientHeight)}`;
    delete element.dataset.fit;
    // A fit that finishes after a newer request began must not mark the canvas for the older one.
    void flow.current.fitView(fit).then((done) => { if (done && request === requests.current) element.dataset.fit = `${String(request)} ${size}`; });
  }, [fit]);
  useEffect(() => {
    const element = canvas.current;
    if (refit !== true || element === null) return undefined;
    fitAgain();
    const observer = new ResizeObserver(fitAgain);
    observer.observe(element);
    return () => { observer.disconnect(); };
  }, [refit, positions, fitAgain]);
  const previousPositions = useRef(positions);
  useEffect(() => {
    const changed = previousPositions.current !== positions;
    previousPositions.current = positions;
    const element = canvas.current;
    const instance = flow.current;
    if (!changed || refitIfOffscreen !== true || element === null || instance === null) return;
    const { x, y, zoom } = instance.getViewport();
    const visible = flowNodes.some(({ position, width, height }) => {
      const left = position.x * zoom + x;
      const top = position.y * zoom + y;
      return left < element.clientWidth && top < element.clientHeight
        && left + (width ?? preset.nodeWidth) * zoom > 0 && top + (height ?? preset.nodeHeight) * zoom > 0;
    });
    if (!visible) fitAgain();
  }, [positions, flowNodes, preset, refitIfOffscreen, fitAgain]);
  return (
    <div ref={canvas} tabIndex={-1} role="group" aria-label={label} className="diagram" onKeyDown={(event) => { onKey({ key: event.key, target: event.target as Element, preventDefault: () => { event.preventDefault(); } }); }}>
      <CardAction.Provider value={onAction}>
        <ReactFlow
          nodes={flowNodes} edges={flowEdges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} minZoom={preset.minZoom} maxZoom={preset.maxZoom} fitView fitViewOptions={fit}
          onInit={(instance) => { flow.current = instance; if (refit === true) fitAgain(); }}
          onNodeClick={(_event, node) => { onOpen(node.id); }}
          ariaLabelConfig={ariaLabels}
          nodesConnectable={false} nodesDraggable={false} elementsSelectable={false} edgesFocusable={false} deleteKeyCode={null}
        >
          <Background />
          <Controls showInteractive={false} />
          <Panel position="bottom-right" className="diagram-notices"><a href="/third-party-notices.html" target="_blank" rel="noreferrer">Notices</a></Panel>
        </ReactFlow>
      </CardAction.Provider>
    </div>
  );
}

/** Renders one layout state, so tests can draw it without a worker. */
export function DiagramView({ state, onRetry, ...props }: DiagramProps & { readonly state: LayoutState; readonly onRetry: () => void }) {
  if (state.status === "pending") return <DiagramStatus />;
  if (state.status === "failed") return <DiagramStatus failure={{ reason: state.reason, onRetry }} />;
  return <DiagramFlow {...props} nodes={state.nodes} edges={state.edges} preset={state.preset} positions={state.positions} routes={state.routes} />;
}
