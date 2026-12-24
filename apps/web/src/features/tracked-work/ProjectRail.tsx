import { Fragment, useState } from "react";
import { readyWaitsLines, type RailEntry, type TrackedWorkPage } from "@cairn/contract/tracked-work-page";

import { formatEastern } from "../../shared/easternTime.ts";
import { GroupBox, GroupLanes } from "../fleet/index.ts";
import { lanesText, orchestratorText, projectName, sectionsNotSetUp, statusText, workspaceName, type StatusView } from "./railText.ts";
import "../../shared/components/statusDot.css";
import "./TrackedWork.css";

interface TierGroup {
  readonly tier: string;
  readonly label: string;
  readonly entries: readonly RailEntry[];
}

/** Consecutive rail entries of one tier form a group; the read already orders tiers and projects. */
function tierGroups(page: TrackedWorkPage): TierGroup[] {
  const labels = new Map(page.tiers.map((tier) => [tier.tier, tier.label]));
  const groups: { tier: string; label: string; entries: RailEntry[] }[] = [];
  for (const entry of page.rail) {
    const current = groups.at(-1);
    if (current?.tier === entry.tier) current.entries.push(entry);
    else groups.push({ tier: entry.tier, label: labels.get(entry.tier) ?? entry.tier, entries: [entry] });
  }
  return groups;
}

interface ProjectBlock {
  readonly initiative: RailEntry["initiative"];
  readonly entries: RailEntry[];
}

/** Projects of one initiative sit together under its name; the blocks keep the order their first project appears in. */
function projectBlocks(entries: readonly RailEntry[]): ProjectBlock[] {
  const blocks: ProjectBlock[] = [];
  for (const entry of entries) {
    const block = entry.initiative === undefined ? undefined : blocks.find((candidate) => candidate.initiative?.id === entry.initiative?.id);
    if (block === undefined) blocks.push({ initiative: entry.initiative, entries: [entry] });
    else block.entries.push(entry);
  }
  return blocks;
}

export function StatusLine({ status }: { readonly status: StatusView }): React.JSX.Element {
  return (
    <span className="tracked-work__status" data-status-word={status.word}>
      <span aria-hidden="true" className={`overview-dot overview-dot--${status.tone}`} />
      <span>{status.word}</span>
      {status.detail === null ? null : <span className="tracked-work__status-detail">{status.detail}</span>}
      {status.stale === undefined ? null : <span className="tracked-work__status-detail">{status.stale}</span>}
    </span>
  );
}

/** The title carries the whole name when the label is cut. */
function WorkspaceLabel({ project }: { readonly project: RailEntry["project"] }): React.JSX.Element | null {
  const workspace = workspaceName(project);
  return workspace === null ? null : <span className="tracked-work-rail__meta block min-w-0 truncate" title={workspace}>{workspace}</span>;
}

/** Remove, then a one-clause confirm naming the project. */
function RemoveProject({ name, onRemove }: { readonly name: string; readonly onRemove: () => Promise<boolean> }): React.JSX.Element {
  const [step, setStep] = useState<"idle" | "confirm" | "removing">("idle");
  const [failed, setFailed] = useState(false);
  if (step === "idle") {
    return (
      <div className="tracked-work-rail__remove">
        <button type="button" aria-label={`Remove ${name}`} onClick={() => { setFailed(false); setStep("confirm"); }}>Remove</button>
        {failed ? <span role="status">Could not remove</span> : null}
      </div>
    );
  }
  return (
    <div role="group" aria-label={`Remove ${name}`} className="tracked-work-rail__remove">
      <span>Remove {name} from tracked work?</span>
      <button
        type="button"
        disabled={step === "removing"}
        onClick={() => {
          setStep("removing");
          void onRemove().then((removed) => { setFailed(!removed); setStep("idle"); });
        }}
      >
        Remove
      </button>
      <button type="button" disabled={step === "removing"} onClick={() => setStep("idle")}>Cancel</button>
    </div>
  );
}

export interface ProjectRailProps {
  readonly page: TrackedWorkPage;
  readonly selectedId: string | null;
  readonly onSelect: (itemId: string) => void;
  /** Without it the rail has no Remove action. */
  readonly onRemove?: ((itemId: string) => Promise<boolean>) | undefined;
}

/** The director's projects, one group per tier, in the order the read gives them. */
export function ProjectRail({ page, selectedId, onSelect, onRemove }: ProjectRailProps): React.JSX.Element {
  const notSetUp = sectionsNotSetUp(page);
  const severalWorkspaces = new Set(page.rail.map((entry) => workspaceName(entry.project)).filter((workspace) => workspace !== null)).size > 1;
  return (
    <nav aria-label="Projects" className="tracked-work-rail">
      <h2 className="tracked-work-rail__heading">
        Projects <span className="tracked-work-rail__count">{page.rail.length}</span>
      </h2>
      {tierGroups(page).map((group) => (
        <GroupBox key={group.tier} label={group.label} className="tracked-work-rail__tier" data-tier={group.tier}>
          <h3 className="tracked-work-rail__tier-label">{group.label}</h3>
          <GroupLanes>
            {projectBlocks(group.entries).map((block) => {
              const rows = block.entries.map((entry) => (
                <div key={entry.itemId}>
                  <button
                    type="button"
                    className="tracked-work-rail__project"
                    aria-current={entry.itemId === selectedId ? "true" : undefined}
                    data-project={entry.itemId}
                    onClick={() => onSelect(entry.itemId)}
                  >
                    <span className="tracked-work-rail__name">{projectName(entry)}</span>
                    {severalWorkspaces ? <WorkspaceLabel project={entry.project} /> : null}
                    <span className="tracked-work-rail__meta">{orchestratorText(entry)} · {lanesText(entry.lanes, !notSetUp.has("lanes"))}</span>
                    <StatusLine status={statusText(entry.status)} />
                    {Object.values(readyWaitsLines(entry.readyWaits, formatEastern)).flat().map((line) => <span key={line} className="tracked-work-rail__meta">{line}</span>)}
                  </button>
                  {onRemove === undefined || block.initiative !== undefined ? null : <RemoveProject name={projectName(entry)} onRemove={() => onRemove(entry.itemId)} />}
                </div>
              ));
              if (block.initiative === undefined) return <Fragment key={block.entries[0]?.itemId}>{rows}</Fragment>;
              const { id, name } = block.initiative;
              // A project of an initiative comes back on the next read, so only the initiative is removed.
              return (
                <div key={id} role="group" aria-label={name} className="tracked-work-rail__initiative" data-initiative={id}>
                  <h4 className="tracked-work-rail__initiative-label">{name}</h4>
                  {rows}
                  {onRemove === undefined ? null : <RemoveProject name={name} onRemove={() => onRemove(id)} />}
                </div>
              );
            })}
          </GroupLanes>
        </GroupBox>
      ))}
    </nav>
  );
}
