import type { Meta, StoryObj } from "@storybook/react-vite";

import { columnsPreset, Diagram, type DiagramEdge, type DiagramNode } from "./index.tsx";

// A seeded sample shaped like the Web V1 keel: 304 tasks in 15 columns, a crowded first column, some unlinked.
function seededSample(): { nodes: DiagramNode[]; edges: DiagramEdge[] } {
  let seed = 5398;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const nodes: DiagramNode[] = [];
  for (let index = 0; index < 304; index += 1) {
    const column = index < 122 ? 0 : 1 + (index % 14);
    nodes.push({
      id: `t${String(index)}`,
      label: `Task ${String(index + 1)}`,
      ariaLabel: `Task ${String(index + 1)}, column ${String(column + 1)}`,
      column,
      chips: [{ text: `W${String(column + 1)}`, tone: "neutral" }, index % 5 === 0 ? { text: "done", tone: "success" } : { text: "open", tone: "info" }],
    });
  }
  const edges: DiagramEdge[] = [];
  const seen = new Set<string>();
  while (edges.length < 363) {
    const target = nodes[122 + Math.floor(random() * 182)];
    const earlier = nodes.filter((node) => (node.column ?? 0) < (target?.column ?? 0));
    const source = earlier[Math.floor(random() * earlier.length)];
    const id = `${source?.id ?? ""}->${target?.id ?? ""}`;
    if (source === undefined || target === undefined || seen.has(id)) continue;
    seen.add(id);
    edges.push({ id, source: source.id, target: target.id, critical: edges.length % 26 === 0 });
  }
  return { nodes, edges };
}

const meta = {
  title: "Shared/Diagram",
  component: Diagram,
  args: { ...seededSample(), preset: columnsPreset, label: "Sample keel map", onOpen: () => undefined },
  decorators: [(Story) => <div className="h-[640px]"><Story /></div>],
  // Story scans start after play, so play ends once the laid-out canvas and its controls exist.
  play: ({ canvasElement }) => new Promise<void>((resolve) => {
    const placed = () => canvasElement.querySelector(".react-flow__controls") !== null;
    const observer = new MutationObserver(() => {
      if (placed()) {
        observer.disconnect();
        resolve();
      }
    });
    observer.observe(canvasElement, { childList: true, subtree: true });
    if (placed()) resolve();
  }),
} satisfies Meta<typeof Diagram>;

export default meta;

export const Columns: StoryObj<typeof meta> = {};
