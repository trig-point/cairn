import { useCallback, useMemo } from "react";

import { Diagram, type DiagramNode } from "../../shared/diagram/index.tsx";
import { kindText, toNode, useArchitecturePreset } from "./architectureDiagram.ts";
import { ArchitectureSections } from "./ArchitectureSections.tsx";
import {
  connectionsOf, GITHUB_MAIN, layoutLevel, openBox, searchOf, trail, viewOf, type ArchitectureSearch, type ListedConnection,
} from "./levels.ts";
import type { ArchitectureModel, GroupedArchitectureModel } from "./model.ts";

type Box = ArchitectureModel["boxes"][number];

export interface ArchitectureMapProps {
  readonly model: GroupedArchitectureModel;
  readonly search: ArchitectureSearch;
  readonly onNavigate: (search: ArchitectureSearch) => void;
}

function CodeLinks({ pointers }: { readonly pointers: Box["pointers"] }): React.JSX.Element {
  return (
    <ul className="m-0 grid list-none gap-1 p-0">
      {pointers.map((pointer) => (
        <li key={`${pointer.path} ${pointer.symbol}`} className="min-w-0 break-words">
          <a href={`${GITHUB_MAIN}${pointer.path}`} target="_blank" rel="noreferrer" title={pointer.symbol}>{pointer.path}</a>
        </li>
      ))}
    </ul>
  );
}

function ConnectionList({ title, rows }: { readonly title: string; readonly rows: readonly ListedConnection[] }): React.JSX.Element | null {
  if (rows.length === 0) return null;
  return (
    <section aria-label={title} className="grid gap-1">
      <h3 className="m-0 text-step-0 font-semibold">{title}</h3>
      <ul className="m-0 grid list-none gap-2 p-0">
        {rows.map(({ connection, from, to }) => (
          <li key={connection.id}>
            <div>{from.name} → {to.name} <span className="text-ink-2">({connection.kind})</span></div>
            <div className="text-ink-2">{connection.label}</div>
            <CodeLinks pointers={connection.pointers} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function Details({ model, box }: { readonly model: ArchitectureModel; readonly box: Box }): React.JSX.Element {
  const { outgoing, incoming } = connectionsOf(model, box);
  return (
    <aside aria-label="Details" className="grid min-w-0 content-start gap-3 rounded border border-border p-4 lg:max-h-[70vh] lg:overflow-auto">
      <h2 className="m-0 text-step-1 font-semibold">{box.name}</h2>
      <div className="text-ink-2">{kindText(box)} · {box.technology}</div>
      <p className="m-0">{box.description}</p>
      {box.libraries === undefined || box.libraries.length === 0 ? null : <div>Libraries: {box.libraries.join(", ")}</div>}
      <ConnectionList title="Out" rows={outgoing} />
      <ConnectionList title="In" rows={incoming} />
      <section aria-label="Code" className="grid gap-1">
        <h3 className="m-0 text-step-0 font-semibold">Code</h3>
        <CodeLinks pointers={box.pointers} />
      </section>
    </aside>
  );
}

/** One level of the model on the shared diagram, as one screen or as scrolling sections, a breadcrumb above it and the shown box's details beside it. */
export function ArchitectureMap({ model, search, onNavigate }: ArchitectureMapProps): React.JSX.Element {
  const view = useMemo(() => viewOf(model, search), [model, search]);
  const { level, selected } = view;
  const preset = useArchitecturePreset();
  const layout = useMemo(() => layoutLevel(model, level), [model, level]);
  const nodes = useMemo((): DiagramNode[] => (layout.kind === "screen"
    ? layout.drawn.boxes.map((box) => toNode(model, box, box.parent !== (level?.id ?? null)))
    : []), [layout, model, level]);
  const open = useCallback((id: string) => { onNavigate(searchOf(openBox(model, view, id))); }, [model, view, onNavigate]);
  const crumbs = trail(model, level);
  const shown = selected ?? level ?? model.boxes.find((box) => box.kind === "system");
  return (
    <div className="grid gap-3">
      <nav aria-label="Levels">
        <ol className="m-0 flex list-none flex-wrap gap-2 p-0">
          <li>{level === null ? <span aria-current="page">System</span> : <button type="button" onClick={() => { onNavigate({}); }}>System</button>}</li>
          {crumbs.map((box, index) => (
            <li key={box.id}>
              {"/ "}
              {index === crumbs.length - 1
                ? <span aria-current="page">{box.name}</span>
                : <button type="button" onClick={() => { onNavigate({ level: box.id }); }}>{box.name}</button>}
            </li>
          ))}
        </ol>
      </nav>
      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="h-[calc(100vh-10rem)] min-h-80 min-w-0">
          {layout.kind === "screen"
            ? <Diagram key={level?.id ?? "system"} nodes={nodes} edges={layout.drawn.lines} preset={preset} refit label="Architecture map" onOpen={open} />
            : <ArchitectureSections key={level?.id} model={model} sections={layout.sections} onOpen={open} />}
        </div>
        {shown === undefined ? null : <Details model={model} box={shown} />}
      </div>
    </div>
  );
}
