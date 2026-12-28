import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { columnsPreset, Diagram, useMeasuredCards } from "../../../shared/diagram/index.tsx";
import type { FreeLanes } from "@cairn/contract/tracked-work-page";

import { chooseView, mapKeel, mapViews, reasonSaysWaiting, ticketState, unreadNotes, type KeelMapView, type MapInput, type MapTask } from "../../../shared/keel-map/keelMap.ts";
import { MAP_STYLE } from "../../../shared/keel-map/mapStyle.ts";
import { useLayoutRange } from "../../../shared/layoutRange.ts";
import { useUiZoom } from "../../settings/index.ts";
import { keelLine } from "../issues/issuesModel.ts";
import "./MapView.css";

export interface MapViewProps {
  readonly input: MapInput;
  /** The tickets missing from the keel; a summary supplies the count. */
  readonly notInKeel: number;
  /** Absent reads as unknown. */
  readonly freeLanes?: FreeLanes | undefined;
  readonly onOpenTask: (task: string) => void;
  /** The view shown first; everything folded when absent. */
  readonly initialView?: KeelMapView;
}

export const MAP_PRESET = {
  ...columnsPreset,
  elkOptions: {
    ...columnsPreset.elkOptions,
    "elk.layered.spacing.nodeNodeBetweenLayers": String(MAP_STYLE.spacing.betweenColumns),
    "elk.spacing.nodeNode": String(MAP_STYLE.spacing.betweenNodes),
  },
};

/** A box that names its open tasks is wider. */
const NAMING_BOX = { width: 300, margin: 8 };

/** The type scales with the app's zoom setting, so the boxes do too; each box's height is measured from its content. */
export function mapPreset(zoomPercent: number, naming = false, stackedIn?: number) {
  const stacked = stackedIn !== undefined;
  const scale = zoomPercent / 100;
  return {
    ...MAP_PRESET,
    // A phone has room for one box across, so the waves run downwards there.
    // Simple placement keeps a stacked box under the others; the default shifts it aside to keep a long line straight.
    elkOptions: { ...MAP_PRESET.elkOptions, "elk.direction": stacked ? "DOWN" : "RIGHT", "elk.layered.nodePlacement.strategy": stacked ? "SIMPLE" : "BRANDES_KOEPF" },
    // At the zoom a focused box opens at, a stacked box still leaves a margin inside the canvas.
    nodeWidth: Math.min(Math.round((naming ? NAMING_BOX.width : MAP_PRESET.nodeWidth) * scale), stacked ? Math.floor((stackedIn - 2 * NAMING_BOX.margin) / MAP_PRESET.focusZoom) : Infinity),
    nodeHeight: Math.round(MAP_PRESET.nodeHeight * scale),
  };
}

/** One string per view; the diagram is keyed by it so each view fits its own layout on mount. */
export const viewKey = (view: KeelMapView): string => JSON.stringify(view);

/** A section title can start with "Wave N", so the list names which kind each choice is by heading, not by its label. */
const CHOICE_GROUPS = [
  { kind: "folded", heading: "" },
  { kind: "section", heading: MAP_STYLE.sectionsHeading },
  { kind: "wave", heading: MAP_STYLE.wavesHeading },
] as const;

const allDoneOf = (input: MapInput, view: KeelMapView): boolean => view.kind === "folded" && input.tasks.length > 0 && input.tasks.every((task) => task.state === "done");

/** Keeps the previous value while a refresh reads the same content, so the diagram does not lay out again. */
function useStable<Value>(next: Value): Value {
  const [kept, setKept] = useState(next);
  if (kept !== next && JSON.stringify(kept) !== JSON.stringify(next)) setKept(next);
  return kept;
}

function TrayTask({ task, onOpenTask }: { readonly task: MapTask; readonly onOpenTask: (task: string) => void }): React.JSX.Element {
  const state = MAP_STYLE.states[task.state];
  const label = <><code>{task.task}</code>{task.ticket === null ? null : ` ${task.ticket}`}{task.title === undefined ? null : ` ${task.title}`}</>;
  return (
    <li className="tracked-map__tray-task" data-state={task.state}>
      {task.ticket === null ? label : <button type="button" onClick={() => { onOpenTask(task.task); }}>{label}</button>}
      {task.title === undefined ? null : <span className="tracked-map__state">{MAP_STYLE.noTicket}</span>}
      {task.elsewhere === undefined ? null : <span className="tracked-map__state">{task.elsewhere.owner}</span>}
      {reasonSaysWaiting(task) ? null : <span className="tracked-map__state" data-tone={state.tone}>{state.label}</span>}
      {ticketState(task) === null ? null : <span className="tracked-map__state">{ticketState(task)}</span>}
      {task.warning === undefined ? null : <span className="tracked-map__state" data-tone={MAP_STYLE.stalled.tone} title={MAP_STYLE.stalledReason(task.warning)}>{MAP_STYLE.stalled.label}</span>}
      {task.waitsFor === undefined ? null : <span className="tracked-map__state">{MAP_STYLE.waitsFor(task.waitsFor)}</span>}
      {unreadNotes(task).map((note) => <span key={note} className="tracked-map__state">{note}</span>)}
      {task.part === undefined ? null : <span className="tracked-map__state" data-part="">{MAP_STYLE.waveLabel(task.wave, task.part)}</span>}
    </li>
  );
}

/** The keel drawn folded by section and wave, or one section or wave on request, centered on the next critical-path step. */
export function MapView({ input, notInKeel, freeLanes, onOpenTask, initialView = { kind: "folded" } }: MapViewProps): React.JSX.Element {
  const [requested, setRequested] = useState<KeelMapView>(initialView);
  const [finishedOpen, setFinishedOpen] = useState(false);
  const [trayOpen, setTrayOpen] = useState(false);
  const trayId = useId();
  const choices = useMemo(() => mapViews(input), [input]);
  const chosen = chooseView(choices, requested);
  const map = useMemo(() => mapKeel(input, choices[chosen]!.view, finishedOpen), [input, choices, chosen, finishedOpen]);
  const { nodes, edges } = useStable({ nodes: map.nodes, edges: map.edges });
  const { targets } = map;
  const { percent } = useUiZoom();
  const naming = nodes.some(({ description }) => description !== undefined);
  // Only the view that names the open tasks turns; a section or wave view reads the same on every screen.
  const stacked = useLayoutRange() === "phone" && choices[chosen]!.view.kind === "folded";
  const [width, setWidth] = useState(0);
  const measure = useCallback((element: HTMLDivElement | null) => {
    if (element === null) return undefined;
    const observer = new ResizeObserver(() => { setWidth(element.clientWidth); });
    observer.observe(element);
    return () => { observer.disconnect(); };
  }, []);
  // A stacked box is sized from the map's width, so its diagram waits for the first measure.
  const stackedIn = stacked && width > 0 ? width : undefined;
  const preset = useMemo(() => mapPreset(percent, naming, stackedIn), [percent, naming, stackedIn]);
  // Keyed on all done too, so a refresh that finishes the last open work fits what is left.
  const diagramKey = `${viewKey(choices[chosen]!.view)} ${finishedOpen} ${stacked} ${allDoneOf(input, choices[chosen]!.view)}`;
  const { measured, layer } = useMeasuredCards(diagramKey, nodes, edges, stacked && width === 0 ? null : preset.nodeWidth);
  // Opening or folding remounts the diagram, which would leave the keyboard on the page body.
  const moveFocus = useRef(false);
  const foldButton = useRef<HTMLButtonElement>(null);
  const chooser = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    (finishedOpen ? foldButton : chooser).current?.focus();
  }, [finishedOpen]);
  const allDone = allDoneOf(input, choices[chosen]!.view);
  if (trayOpen && map.tray.length === 0) setTrayOpen(false);
  const open = useCallback((id: string) => {
    const target = targets.get(id);
    if (target === undefined) return;
    if (target.kind === "finished") { moveFocus.current = true; setFinishedOpen(true); }
    else if (target.kind === "section") setRequested({ kind: "section", section: target.section });
    else onOpenTask(target.task);
  }, [targets, onOpenTask]);
  const line = keelLine(notInKeel);
  return (
    <div className="tracked-map">
      <div className="tracked-map__controls">
        <label className="tracked-map__choose">
          Show
          <select ref={chooser} value={chosen} onChange={(event) => { setRequested(choices[Number(event.target.value)]!.view); }}>
            {CHOICE_GROUPS.map(({ kind, heading }) => {
              const options = choices.flatMap((choice, index) => choice.view.kind === kind
                ? [<option key={viewKey(choice.view)} value={index}>{choice.label}</option>] : []);
              return kind === "folded" ? options : <optgroup key={kind} label={heading}>{options}</optgroup>;
            })}
          </select>
        </label>
        {finishedOpen && map.finished > 0 && (
          <button ref={foldButton} type="button" className="tracked-map__tray-toggle" onClick={() => { moveFocus.current = true; setFinishedOpen(false); }}>{MAP_STYLE.foldFinished(map.finished)}</button>
        )}
        <p className="tracked-map__lanes" role="status" title={MAP_STYLE.freeLanesHint}>{MAP_STYLE.freeLanes(freeLanes?.kind === "known" ? freeLanes.count : null)}</p>
        {line !== null && <p className="tracked-map__keel-line" data-keel-line="">{line}</p>}
        {map.tray.length > 0 && (
          <>
            <button type="button" className="tracked-map__tray-toggle" aria-expanded={trayOpen} aria-controls={trayId} onClick={() => { setTrayOpen(!trayOpen); }}>
              Not linked ({map.tray.length})
            </button>
            <section id={trayId} aria-label="Not linked" className="tracked-map__tray" hidden={!trayOpen}>
              <h3 className="tracked-map__tray-heading">Not linked to other tasks <span>{map.tray.length}</span></h3>
              <ul>{map.tray.map((task) => <TrayTask key={task.task} task={task} onOpenTask={onOpenTask} />)}</ul>
            </section>
          </>
        )}
      </div>
      {allDone && <p className="tracked-map__lanes">{MAP_STYLE.allDone(input.tasks.length)}</p>}
      {nodes.length === 0
        ? <p className="tracked-map__empty">Nothing linked to draw</p>
        : (
          <div ref={measure} className="tracked-map__canvas">
            {layer}
            {measured === null ? null : <Diagram key={diagramKey} nodes={measured.nodes} edges={measured.edges} preset={preset} label="Keel map" onOpen={open} {...(map.focus === null ? {} : { focusId: map.focus })} />}
          </div>
        )}
    </div>
  );
}
