import { useState, type ReactNode } from "react";
import { TRACKED_WORK_SECTIONS, type RailEntry, type TrackedWorkSection } from "@cairn/contract/tracked-work-page";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../shared/ui/tabs.tsx";
import { Badge } from "../fleet/index.ts";
import { OrchestratorPicker, type OrchestratorChoice } from "./OrchestratorPicker.tsx";
import { StatusLine } from "./ProjectRail.tsx";
import { lanesText, orchestratorText, projectName, SECTION_LABELS, statusText } from "./railText.ts";
import "./TrackedWork.css";

export interface ProjectViewProps {
  readonly entry: RailEntry;
  /** Lets the operator name the project's orchestrator; without it the header only shows it. */
  readonly orchestrators?: OrchestratorChoice | undefined;
  /** The Issues view, mounted by the page. */
  readonly issues?: ReactNode;
  /** The Map view, mounted by the page; it shows only while `mapUnavailable` is null. */
  readonly map?: ReactNode;
  /** The Next steps view, mounted by the page; without it there is no such tab. */
  readonly nextSteps?: ReactNode;
  /** Why the Map tab is disabled; null when it is not. */
  readonly mapUnavailable?: string | null;
  /** The task panel both views open, kept above the tabs so a task opens from either. */
  readonly taskPanel?: ReactNode;
  /** Who added the project and set its orchestrator. */
  readonly record?: string | undefined;
  /** Sections shown as not set up instead of empty. */
  readonly notSetUp?: ReadonlySet<TrackedWorkSection>;
  /** The selected project's owners without access, failed reads and notes, under the header's meta lines. */
  readonly notes?: Readonly<{ noAccess: readonly string[]; failedReads: readonly string[]; notes: readonly string[] }>;
}

type View = "issues" | "map" | "next";

const NO_NOTES = { noAccess: [], failedReads: [], notes: [] };

/** A titled list of one-line entries, or nothing when there are none. */
function NoteList({ title, lines, collapsible = false }: {
  readonly title: string;
  readonly lines: readonly string[];
  readonly collapsible?: boolean;
}): React.JSX.Element | null {
  const [expanded, setExpanded] = useState(false);
  if (lines.length === 0) return null;
  return (
    <section className="tracked-work-project__notes" aria-label={title}>
      <h3 className="tracked-work-project__notes-title">
        {collapsible ? (
          <button type="button" className="cursor-pointer hover:underline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {title} ({lines.length})
          </button>
        ) : title}
      </h3>
      {(!collapsible || expanded) && <ul>{lines.map((line, index) => <li key={`${index}:${line}`}>{line}</li>)}</ul>}
    </section>
  );
}

/** A project with no keel always shows Issues, so a Map choice cannot outlive its keel. */
export const shownView = (chosen: View, mapUnavailable: string | null): View => (chosen === "map" && mapUnavailable !== null ? "issues" : chosen);

/** The selected project: its name, status, orchestrator and lanes, and the Issues and Map switch. */
export function ProjectView({ entry, orchestrators, issues, map, nextSteps, mapUnavailable = "No keel", taskPanel, record, notSetUp = new Set(), notes = NO_NOTES }: ProjectViewProps): React.JSX.Element {
  const name = projectName(entry);
  const waiting = TRACKED_WORK_SECTIONS.filter((section) => section !== "lanes" && notSetUp.has(section));
  const [chosen, setChosen] = useState<View>("issues");
  return (
    <Tabs value={shownView(chosen, mapUnavailable)} onValueChange={(next) => { setChosen(next === "map" || next === "next" ? next : "issues"); }} className="tracked-work-project" aria-label={name}>
      <header className="tracked-work-project__header">
        <div className="tracked-work-project__title-line">
          <h2 className="tracked-work-project__name">
            {entry.project === null
              ? name
              : <a href={entry.project.url} target="_blank" rel="noreferrer">{name}</a>}
          </h2>
          <Badge className="tracked-work-project__status"><StatusLine status={statusText(entry.status, entry.staleness)} /></Badge>
        </div>
        <div className="tracked-work-project__meta">
          {orchestrators === undefined ? orchestratorText(entry) : <OrchestratorPicker key={entry.itemId} entry={entry} choice={orchestrators} />} · {lanesText(entry.lanes, !notSetUp.has("lanes"))}
        </div>
        {record === undefined ? null : <p className="tracked-work-project__meta">{record}</p>}
        {waiting.length === 0 ? null : (
          <p className="tracked-work-project__meta" data-not-set-up>
            Not set up: {waiting.map((section) => SECTION_LABELS[section]).join(", ")}
          </p>
        )}
        {notes.noAccess.map((line) => <p key={line} className="tracked-work-project__meta">{line}</p>)}
        <NoteList title="Failed reads in this project" lines={notes.failedReads} />
        <NoteList title="Notes" lines={notes.notes} collapsible />
        <TabsList className="tracked-work-project__views" aria-label="Project views">
          <TabsTrigger value="issues">Issues</TabsTrigger>
          <TabsTrigger value="map" disabled={mapUnavailable !== null}>Map</TabsTrigger>
          {nextSteps === undefined ? null : <TabsTrigger value="next">Next steps</TabsTrigger>}
        </TabsList>
        {mapUnavailable === null ? null : <p className="tracked-work-project__map-note" data-map-note="">{mapUnavailable}</p>}
      </header>
      <TabsContent value="issues">{issues}</TabsContent>
      <TabsContent value="map">{map}</TabsContent>
      <TabsContent value="next">{nextSteps}</TabsContent>
      {taskPanel}
    </Tabs>
  );
}
