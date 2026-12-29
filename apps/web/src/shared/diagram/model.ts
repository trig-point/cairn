/** Layout and viewport settings for one kind of diagram, kept as plain data so a page can tune them. */
export type DiagramPreset = {
  readonly elkOptions: Readonly<Record<string, string>>;
  /** ELK options for a second run starting from the first run's positions. */
  readonly secondPass?: Readonly<Record<string, string>>;
  /** When true, every node must carry a column, and ELK keeps each column in its own partition. */
  readonly needsColumns: boolean;
  readonly nodeWidth: number;
  readonly nodeHeight: number;
  readonly minZoom: number;
  readonly maxZoom: number;
  readonly fitPadding: number;
  readonly focusZoom: number;
};

export const columnsPreset: DiagramPreset = {
  elkOptions: {
    "elk.algorithm": "layered",
    "elk.direction": "RIGHT",
    "elk.partitioning.activate": "true",
    "elk.separateConnectedComponents": "false",
    "elk.layered.spacing.nodeNodeBetweenLayers": "60",
    "elk.spacing.nodeNode": "16",
    "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
  },
  needsColumns: true,
  nodeWidth: 220,
  nodeHeight: 64,
  minZoom: 0.03,
  maxZoom: 2,
  fitPadding: 0.04,
  focusZoom: 0.9,
};

/** ELK layered without columns, for diagrams whose nodes have no fixed order. */
export const layeredPreset: DiagramPreset = {
  ...columnsPreset,
  elkOptions: {
    "elk.algorithm": "layered",
    "elk.direction": "RIGHT",
    "elk.layered.spacing.nodeNodeBetweenLayers": "80",
    "elk.spacing.nodeNode": "28",
  },
  needsColumns: false,
};

type ChipTone = "neutral" | "info" | "success" | "warning" | "critical";

export type DiagramNode = {
  readonly id: string;
  readonly label: string;
  /** Hover text for a label that may be truncated. */
  readonly title?: string;
  /** Hover text for the whole card. */
  readonly hover?: string;
  /** Drawn under the title, clamped to four lines unless a page restyles it; the card needs the height to show it. */
  readonly description?: string;
  /** Draws each line of the description as its own block, so a page can wrap them one by one. */
  readonly descriptionByLine?: boolean;
  /** This card's own height; the preset's nodeHeight when absent. */
  readonly height?: number;
  readonly ariaLabel: string;
  readonly column?: number;
  readonly kind?: "card" | "group";
  readonly chips?: readonly { readonly text: string; readonly tone: ChipTone; readonly title?: string }[];
  readonly muted?: boolean;
  /** A button on the title row, drawn only when the diagram has an onAction. `label` is its accessible name. */
  readonly action?: { readonly text: string; readonly label: string };
};

export type DiagramEdge = {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  readonly critical?: boolean;
};

export type DiagramProps = {
  readonly nodes: readonly DiagramNode[];
  readonly edges: readonly DiagramEdge[];
  readonly preset: DiagramPreset;
  readonly label: string;
  readonly onOpen: (id: string) => void;
  /** Runs when a node's action button is used; the node is not opened as well. */
  readonly onAction?: (id: string) => void;
  /** Centers this node on first layout instead of fitting the whole diagram. */
  readonly focusId?: string;
  /** Lays each card out at the height its content takes at nodeWidth, instead of the preset's nodeHeight. */
  readonly measureCards?: boolean;
  /**
   * Fits the diagram again when its pane changes size or a new layout arrives. Each finished fit sets data-fit on the
   * canvas to "<fit number> <width>x<height>"; the number never repeats for that canvas, and the attribute is
   * cleared while a fit is pending. Only the newest request marks it. Off by default.
   */
  readonly refit?: boolean;
  /** Fits a new layout when its cards are all outside the current viewport. */
  readonly refitIfOffscreen?: boolean;
};

export type Point = { readonly x: number; readonly y: number };
