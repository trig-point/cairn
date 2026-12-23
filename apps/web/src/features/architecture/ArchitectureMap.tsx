import { useCallback, useEffect, useMemo, useRef } from "react";

import { Diagram, type DiagramNode } from "../../shared/diagram/index.tsx";
import { toNode, useArchitecturePreset } from "./architectureDiagram.ts";
import { ArchitectureSections } from "./ArchitectureSections.tsx";
import { DetailsPanel, type OutdatedLinks } from "./DetailsPanel.tsx";
import { crumbSearch, hasChildren, layoutLevel, openParts, searchOf, selectBox, trail, viewOf, type ArchitectureSearch } from "./levels.ts";
import type { GroupedArchitectureModel } from "@cairn/contract/architecture";
import type { RepositoryLayout } from "@cairn/contract";

export interface ArchitectureMapProps {
  readonly model: GroupedArchitectureModel;
  readonly search: ArchitectureSearch;
  readonly onNavigate: (search: ArchitectureSearch) => void;
  readonly fileHref: (path: string) => string;
  readonly outdated?: OutdatedLinks | undefined;
  readonly layout: RepositoryLayout;
  /** Drawn at the end of the map's header. */
  readonly controls: React.ReactNode;
}

/** One level of the model on the shared diagram, as one screen or as scrolling sections, a breadcrumb above it and the shown box's details beside it. */
export function ArchitectureMap({ model, search, onNavigate, fileHref, outdated, layout: setting, controls }: ArchitectureMapProps): React.JSX.Element {
  const view = useMemo(() => viewOf(model, search), [model, search]);
  const { level, selected } = view;
  const preset = useArchitecturePreset(setting);
  const layout = useMemo(() => layoutLevel(model, level), [model, level]);
  const nodes = useMemo((): DiagramNode[] => (layout.kind === "screen"
    ? layout.drawn.boxes.map((box) => toNode(model, box, box.parent !== (level?.id ?? null)))
    : []), [layout, model, level]);
  const opening = useRef<string | null>(null);
  const select = useCallback((id: string) => {
    // A later choice drops an open still waiting for its selection.
    opening.current = null;
    if (selected?.id !== id) onNavigate(searchOf(selectBox(model, view, id)));
  }, [model, view, selected, onNavigate]);
  // Opening an unselected box selects it first, so that going back lands on this level with the box selected.
  const open = useCallback((id: string) => {
    if (selected?.id === id) {
      onNavigate(searchOf(openParts(model, view, id)));
      return;
    }
    opening.current = id;
    onNavigate(searchOf(selectBox(model, view, id)));
  }, [model, view, selected, onNavigate]);
  useEffect(() => {
    const id = opening.current;
    opening.current = null;
    if (id !== null && view.selected?.id === id) onNavigate(searchOf(openParts(model, view, id)));
  }, [model, view, onNavigate]);
  const crumbs = trail(model, level);
  const shownId = (selected ?? level)?.id;
  const shown = model.boxes.find((box) => (shownId === undefined ? box.kind === "system" : box.id === shownId));
  return (
    <div className="grid gap-3" data-architecture-map="">
      {/* A style rule marks the selected card without rebuilding nodes; the ring sits outside the card so muting does not fade it. */}
      {selected === null ? null : <style>{`[data-architecture-map] .react-flow__node[data-id=${JSON.stringify(selected.id)}] .diagram-card { border-color: var(--color-accent); } [data-architecture-map] .react-flow__node[data-id=${JSON.stringify(selected.id)}] { border-radius: 6px; box-shadow: 0 0 0 2px var(--color-accent); }`}</style>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <nav aria-label="Levels">
          <ol className="m-0 flex list-none flex-wrap gap-2 p-0">
            <li>{level === null ? <span aria-current="page">System</span> : <button type="button" onClick={() => { onNavigate(crumbSearch(crumbs, -1)); }}>System</button>}</li>
            {crumbs.map((box, index) => (
              <li key={box.id}>
                {"/ "}
                {index === crumbs.length - 1
                  ? <span aria-current="page">{box.name}</span>
                  : <button type="button" onClick={() => { onNavigate(crumbSearch(crumbs, index)); }}>{box.name}</button>}
              </li>
            ))}
          </ol>
        </nav>
        {controls}
      </div>
      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="h-[calc(100vh-10rem)] min-h-80 min-w-0">
          {layout.kind === "screen"
            ? <Diagram key={`${level?.id ?? "system"} ${setting}`} nodes={nodes} edges={layout.drawn.lines} preset={preset} refit label="Architecture map" onOpen={select} onAction={open} />
            : <ArchitectureSections key={level?.id} model={model} sections={layout.sections} layout={setting} onSelect={select} onViewParts={open} />}
        </div>
        {shown === undefined ? null : <DetailsPanel model={model} box={shown} fileHref={fileHref} outdated={outdated} onViewParts={shown.id !== level?.id && hasChildren(model, shown.id) ? open : undefined} />}
      </div>
    </div>
  );
}
