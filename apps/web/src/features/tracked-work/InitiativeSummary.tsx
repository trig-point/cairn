import type { RailEntry, TrackedWorkPage } from "@cairn/contract/tracked-work-page";

import { attentionNote, initiativeName, initiativeReading, initiatives, needsAttention, readyNote } from "./initiativeModel.ts";
import { RemoveProject } from "./RemoveProject.tsx";
import { projectName, sectionsNotSetUp } from "./railText.ts";
import "./TrackedWork.css";

export interface InitiativeSummaryProps {
  readonly page: TrackedWorkPage;
  readonly initiativeId: string;
  readonly onSelect: (itemId: string) => void;
  /** Without it the summary has no Remove action. */
  readonly onRemove?: ((initiativeId: string) => Promise<boolean>) | undefined;
}

/** A titled list of projects, each a link with its own note; left out when no project belongs in it. */
function ProjectLines({ title, lines, onSelect }: {
  readonly title: string; readonly lines: readonly { readonly entry: RailEntry; readonly note: string | null }[]; readonly onSelect: (itemId: string) => void;
}): React.JSX.Element | null {
  if (lines.length === 0) return null;
  return (
    <section aria-label={title} className="tracked-work-initiative__section">
      <h3 className="tracked-work-initiative__title">{title}</h3>
      <ul>
        {lines.map(({ entry, note }) => (
          <li key={entry.itemId}>
            <button type="button" className="tracked-work-initiative__link" onClick={() => onSelect(entry.itemId)}>{projectName(entry)}</button>
            {note === null ? null : <span className="tracked-work-rail__meta"> {note}</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The center for a selected initiative, built from what the rail already holds. */
export function InitiativeSummary({ page, initiativeId, onSelect, onRemove }: InitiativeSummaryProps): React.JSX.Element {
  const initiative = initiatives(page).find(({ id }) => id === initiativeId);
  if (initiative === undefined) return <p className="tracked-work__empty">This initiative is not tracked</p>;
  const { projects } = initiative;
  const reading = initiativeReading(initiative);
  const done = projects.filter(({ status }) => status.word === "done").length;
  const unread = projects.filter(({ status }) => status.word === "not-read-yet").length;
  const lanesSetUp = !sectionsNotSetUp(page).has("lanes");
  const waiting = projects.filter(({ status }) => status.word !== "done" && status.word !== "abandoned").flatMap((entry) => {
    const note = readyNote(entry);
    return note === null ? [] : [{ entry, note }];
  });
  const attention = projects.filter(needsAttention).map((entry) => ({ entry, note: attentionNote(entry) }));
  const unled = lanesSetUp ? projects.filter((entry) => entry.orchestrator === null && entry.namedOrchestrator === undefined).map((entry) => ({ entry, note: null })) : [];
  return (
    <div className="tracked-work-initiative">
      <h2 className="tracked-work-initiative__name">{initiativeName(initiative)}</h2>
      {projects.length === 0 ? <p className="tracked-work__empty">{reading.line}</p> : (
        <>
          <p>{projects.length} {projects.length === 1 ? "project" : "projects"} on the board · {done} done{unread === 0 ? "" : ` · ${unread} not read yet`}</p>
          <ProjectLines title="Needs attention" lines={attention} onSelect={onSelect} />
          {lanesSetUp ? <ProjectLines title="Ready with no lane" lines={waiting} onSelect={onSelect} /> : <p>Lanes not set up</p>}
          <ProjectLines title="No orchestrator" lines={unled} onSelect={onSelect} />
        </>
      )}
      {onRemove === undefined ? null : <RemoveProject key={initiative.id} name={initiativeName(initiative)} onRemove={() => onRemove(initiative.id)} />}
    </div>
  );
}
