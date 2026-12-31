import { useState } from "react";
import { readyWaitsLines, type RailEntry, type TrackedWorkPage } from "@cairn/contract/tracked-work-page";

import { formatEastern } from "../../shared/easternTime.ts";
import { GroupBox, GroupHeader, GroupLanes } from "../fleet/index.ts";
import { RemoveProject } from "./RemoveProject.tsx";
import { initiativeName, initiativeReading, initiatives, partitionDoneProjects, type Initiative } from "./initiativeModel.ts";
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

const foldedKey = (initiativeId: string) => `tracked-work.initiative-folded.${initiativeId}`;

/** Storage that refuses leaves the choice in this view only. */
function reportStorageRefused(error: unknown): void {
  console.warn("The browser refused to keep the folded choice", error);
}

/** Open until this browser folded it. */
function useFolded(initiativeId: string): readonly [boolean, () => void] {
  const [folded, setFolded] = useState(() => {
    try {
      return localStorage.getItem(foldedKey(initiativeId)) !== null;
    } catch (error) {
      reportStorageRefused(error);
      return false;
    }
  });
  return [folded, () => {
    try {
      if (folded) localStorage.removeItem(foldedKey(initiativeId));
      else localStorage.setItem(foldedKey(initiativeId), "1");
    } catch (error) {
      reportStorageRefused(error);
    }
    setFolded(!folded);
  }];
}

interface InitiativeGroupProps {
  readonly initiative: Initiative;
  readonly selected: boolean;
  /** The selected project is one of this group's. */
  readonly holdsSelection: boolean;
  readonly onSelect: (() => void) | undefined;
  readonly children: React.ReactNode;
}

/** An initiative as the fleet draws an orchestrator: one head row, its projects under it on the guide line. */
function InitiativeGroup({ initiative, selected, holdsSelection, onSelect, children }: InitiativeGroupProps): React.JSX.Element {
  const [folded, toggle] = useFolded(initiative.id);
  const name = initiativeName(initiative);
  const { status, line } = initiativeReading(initiative);
  const contentId = `tracked-work-initiative-${initiative.id.replace(/[^A-Za-z0-9_-]/gu, "-")}`;
  const hasProjects = initiative.projects.length > 0;
  const marked = selected || (folded && holdsSelection);
  return (
    <GroupBox className="fleet-rail__group fleet-rail-scope" label={name} data-initiative={initiative.id}>
      <GroupHeader toggle={hasProjects ? { expanded: !folded, controls: contentId, label: name, onToggle: toggle } : null}>
        <button
          type="button"
          className={`fleet-rail__row fleet-rail__group-row tracked-work-rail__initiative-head${marked ? " sel" : ""}`}
          aria-current={marked ? "true" : undefined}
          data-initiative-head={initiative.id}
          onClick={onSelect}
        >
          <span className="fleet-rail__row-primary"><span className="name fleet-rail__row-name" title={name}>{name}</span></span>
          {status === null ? null : <StatusLine status={status} />}
          <span className="tracked-work-rail__meta">{line}</span>
        </button>
      </GroupHeader>
      {hasProjects && !folded ? <GroupLanes className="fleet-rail__lane-tree" id={contentId}>{children}</GroupLanes> : null}
    </GroupBox>
  );
}

interface DoneGroupProps {
  readonly initiativeId: string;
  readonly count: number;
  /** The selected project when it is one of this group's Done ones, else null. */
  readonly selectedDoneId: string | null;
  readonly children: React.ReactNode;
}

/** An initiative's Done projects at its foot, folded until opened or until one of them is selected. */
function DoneGroup({ initiativeId, count, selectedDoneId, children }: DoneGroupProps): React.JSX.Element {
  // A manual fold holds while the selection stays put; a new Done selection opens the group again.
  const [manual, setManual] = useState<Readonly<{ selectedDoneId: string | null; open: boolean }>>(() => ({ selectedDoneId, open: selectedDoneId !== null }));
  if (manual.selectedDoneId !== selectedDoneId) {
    setManual({ selectedDoneId, open: selectedDoneId !== null });
  }
  const open = manual.selectedDoneId === selectedDoneId ? manual.open : selectedDoneId !== null;
  const contentId = `tracked-work-done-${initiativeId.replace(/[^A-Za-z0-9_-]/gu, "-")}`;
  return (
    <div data-done-group={initiativeId}>
      <button
        type="button"
        className="tracked-work-rail__done-toggle"
        aria-expanded={open}
        aria-controls={open ? contentId : undefined}
        data-done-toggle={initiativeId}
        onClick={() => setManual({ selectedDoneId, open: !open })}
      >
        <span aria-hidden="true" className="fleet-rail__group-disclosure">{open ? "⌄" : "›"}</span>
        {`Done (${count})`}
      </button>
      {open ? <div id={contentId}>{children}</div> : null}
    </div>
  );
}

export interface ProjectRailProps {
  readonly page: TrackedWorkPage;
  readonly selectedId: string | null;
  readonly onSelect: (itemId: string) => void;
  /** Without it the rail has no Remove action. */
  readonly onRemove?: ((itemId: string) => Promise<boolean>) | undefined;
  readonly selectedInitiativeId?: string | undefined;
  readonly onSelectInitiative?: ((initiativeId: string) => void) | undefined;
}

/** The director's projects, one group per tier, in the order the read gives them. An initiative stands once, in its first project's tier. */
export function ProjectRail({ page, selectedId, onSelect, onRemove, selectedInitiativeId, onSelectInitiative }: ProjectRailProps): React.JSX.Element {
  const notSetUp = sectionsNotSetUp(page);
  const severalWorkspaces = new Set(page.rail.map((entry) => workspaceName(entry.project)).filter((workspace) => workspace !== null)).size > 1;
  const tierLabels = new Map(page.tiers.map((tier) => [tier.tier, tier.label]));
  const tracked = initiatives(page);
  const row = (entry: RailEntry, groupTier: string) => (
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
        <span className="tracked-work-rail__meta">
          {entry.tier === groupTier ? null : `${tierLabels.get(entry.tier) ?? entry.tier} · `}{orchestratorText(entry)} · {lanesText(entry.lanes, !notSetUp.has("lanes"))}
        </span>
        <StatusLine status={statusText(entry.status)} />
        {Object.values(readyWaitsLines(entry.readyWaits, formatEastern)).flat().map((line) => <span key={line} className="tracked-work-rail__meta">{line}</span>)}
      </button>
      {/* A project of an initiative comes back on the next read, so only the initiative is removed, in its summary. */}
      {onRemove === undefined || entry.initiative !== undefined ? null : <RemoveProject name={projectName(entry)} onRemove={() => onRemove(entry.itemId)} />}
    </div>
  );
  const group = (initiative: Initiative) => {
    const { active, done } = partitionDoneProjects(initiative.projects);
    const selectedDoneId = done.find((entry) => entry.itemId === selectedId)?.itemId ?? null;
    return (
      <InitiativeGroup
        key={initiative.id}
        initiative={initiative}
        selected={initiative.id === selectedInitiativeId}
        holdsSelection={initiative.projects.some((entry) => entry.itemId === selectedId)}
        onSelect={onSelectInitiative === undefined ? undefined : () => onSelectInitiative(initiative.id)}
      >
        {active.map((entry) => row(entry, initiative.projects[0]!.tier))}
        {done.length === 0 ? null : (
          <DoneGroup initiativeId={initiative.id} count={done.length} selectedDoneId={selectedDoneId}>
            {done.map((entry) => row(entry, initiative.projects[0]!.tier))}
          </DoneGroup>
        )}
      </InitiativeGroup>
    );
  };
  /** What stands in a tier: its own projects, and each initiative whose first project is one of the tier's. */
  const inTier = (entry: RailEntry, tier: string) => {
    if (entry.initiative === undefined) return row(entry, tier);
    const initiative = tracked.find(({ id }) => id === entry.initiative?.id)!;
    return initiative.projects[0] === entry ? group(initiative) : null;
  };
  return (
    <nav aria-label="Projects" className="tracked-work-rail">
      <h2 className="tracked-work-rail__heading">
        Projects <span className="tracked-work-rail__count">{page.rail.length}</span>
      </h2>
      {tierGroups(page).map((tier) => {
        const shown = tier.entries.map((entry) => inTier(entry, tier.tier)).filter((element) => element !== null);
        return shown.length === 0 ? null : (
          <GroupBox key={tier.tier} label={tier.label} className="tracked-work-rail__tier" data-tier={tier.tier}>
            <h3 className="tracked-work-rail__tier-label">{tier.label}</h3>
            <GroupLanes>{shown}</GroupLanes>
          </GroupBox>
        );
      })}
      {tracked.filter(({ projects }) => projects.length === 0).map(group)}
    </nav>
  );
}
