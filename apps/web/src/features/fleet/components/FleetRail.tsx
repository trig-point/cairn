import { OneShotMark } from "../../../shared/ui/OneShotMark.tsx";
import { PaidKeyMark } from "../../../shared/ui/PaidKeyMark.tsx";
import { machineNamesFromFeeds } from "../../../shared/fleet/derive.ts";
import { livePermissionLabel } from "../../../shared/fleet/permissionMode.ts";
import { waitingOnRun } from "@cairn/contract";
import { cloneElement, Fragment, useEffect, useMemo, useRef, useState } from "react";

import {
  formatQuietAge,
  machineRemedyInstruction,
  machineUnavailableText,
} from "../../../shared/chromeFormat.js";
import { railWidthBand, railWidthBounds, type RailWidthBand } from "../../../shared/railWidth.js";
import { useRailEffectiveWidth } from "../../../shared/railEffectiveWidth.js";
import { driftedMachines } from "../../../shared/fleet/harness.ts";
import { updateCommands } from "../../../shared/fleet/updateCommand.ts";
import { DOWNLOAD_MISSING, UpdateCairn } from "../../../shared/components/UpdateCairn.tsx";
import { fleetGroupExpansionId, groupAgents, rollupGroup, workingLanesStatus } from "../rollup.js";
import {
  isReadyWithoutSession,
  isRunningWithoutSession,
  isStartingAgentStuck,
  startingAgeText,
} from "../startingAge.js";
import {
  groupHeaderName,
  NO_ORCHESTRATOR_LABEL,
  railClockTime as formatClockTime,
  stuckStartingText,
} from "../rowReadings.ts";
import { renderGroupingCaution } from "./groupingCaution.js";
import { rowMemberId, rowsByMemberId, type RailGroupsAction } from "../railGroups.ts";
import { groupRows, placeRailGroups, unitHead, type PlacedRailGroup, type RailUnit } from "../railGroupsPlacement.ts";
import {
  RAIL_GROUPS_STATUS_TEXT,
  railGroupsDocument,
  railGroupsStatus,
  railGroupsWritable,
} from "../state/railGroupsStore.ts";
import { useFleetUiStore } from "../state/useFleetUiStore.ts";
import type { RailGroupsControls } from "../state/useRailGroups.ts";
import { GroupBox, GroupLanes } from "./GroupBox.tsx";
import { RailGroupNameField } from "./RailGroupNameField.tsx";
import { RailNamedGroup } from "./RailNamedGroup.tsx";
import { railDragSourceProps, railOrderItems, RailUnitList, shownMemberIds, useRailDrag } from "./railUnitOrder.tsx";
import { railGroupMoveReason, railRowGroupItems } from "./railGroupMenu.ts";
import { preSessionTarget } from "../preSessionTarget.js";
import { railRowHoverTitle } from "./railRowTitle.js";
import { sharedConversationLabels, sharedConversationRowKey } from "./sharedConversation.ts";
import {
  rowMatchesSelection,
  selectionForRow,
  type AgentSelection,
} from "../../../shared/fleet/selection.js";
import { renderNarrowRowStatus, type NarrowMarker } from "./narrowRowStatus.js";
import { statusWord } from "../../../shared/fleet/statusWord.ts";
import type {
  AgentGroup,
  AgentRow,
  FleetRailProps,
  MachineFeed,
} from "../types.js";
import { FLEET_RAIL_TOUCH_EXEMPT_REASON, TOUCH_EXEMPT_ATTRIBUTE } from "../../../shared/touchTargets.ts";
import type { RailRowMenuItem } from "./RailRowMenu.tsx";
import "./FleetRail.css";

interface RailRenderContext {
  readonly band: RailWidthBand;
  readonly selection: AgentSelection | null | undefined;
  readonly onAgentSelect: ((selection: AgentSelection) => void) | undefined;
  readonly onPreSessionSelect: ((row: AgentRow) => void) | undefined;
  readonly selectedRowElement: React.RefObject<HTMLButtonElement | null>;
  readonly renderStuckActions: ((row: AgentRow) => React.ReactNode) | undefined;
  readonly renderRowShell: FleetRailProps["renderRowShell"];
  readonly pinnedMachines: ReadonlySet<string> | undefined;
  readonly machineNames: ReadonlyMap<string, string>;
  readonly sharedConversations: ReadonlyMap<string, string>;
  /** The named-group menu items for a top-level row; empty where the rail has no groups. */
  readonly groupItemsFor: (row: AgentRow) => readonly RailRowMenuItem[];
  readonly wrapUngroupedDrag: (row: AgentRow, child: React.JSX.Element) => React.JSX.Element;
}

function setRailMetaTitle(line: HTMLSpanElement | null, hoverTitle: string | undefined): void {
  if (line === null) return;
  line.title = Array.from(line.children)
    .filter((part) => !part.classList.contains("fleet-rail__hidden-text"))
    .map((part) => part.getAttribute("title") ?? part.textContent?.trim())
    .filter(Boolean)
    .join(" · ");
  const tip = line.closest<HTMLElement>(".fleet-rail__row-tip");
  if (tip !== null) tip.title = [hoverTitle, line.title].filter(Boolean).join("\n");
}

function renderSharedConversation(row: AgentRow, context: RailRenderContext): React.JSX.Element | null {
  const label = context.sharedConversations.get(sharedConversationRowKey(row));
  return label === undefined
    ? null
    : <span className="caution" data-shared-conversation="true">{label}</span>;
}

function isSelectedRow(row: AgentRow, selection: AgentSelection | null | undefined): boolean {
  return selection !== undefined && selection !== null && row.sessionId !== null
    && rowMatchesSelection(row, selection);
}

function selectionKey(selection: AgentSelection): string {
  return [selection.sessionId, selection.machine, selection.occurrenceId, selection.agentId]
    .map((part) => part ?? "")
    .join("\u0000");
}

function renderActivity(row: AgentRow): React.JSX.Element | null {
  if (row.liveness === "starting") {
    const ageText = startingAgeText(row);
    return ageText.length === 0 ? null : <span className="num quieter">{ageText}</span>;
  }

  if (row.feed !== "live") {
    return (
      <span className="tag tag--stale">
        as of {formatClockTime(row.asOf)}
      </span>
    );
  }

  // A live pane with no age shows none. The old placeholder read as a fault on a row that
  // was merely blocked, whose age the feed had not been asked for (CAI-1894).
  if (row.quietSeconds === null) {
    return null;
  }

  return <span className="num quieter">{formatQuietAge(row.quietSeconds)}</span>;
}

function renderStuckSentence(row: AgentRow | null): React.JSX.Element | null {
  if (row === null || !isStartingAgentStuck(row)) {
    return null;
  }
  return (
    <span className="fleet-rail__stuck-copy">
      {stuckStartingText}
    </span>
  );
}

/** The page's wrapper around a row (its menu, or the rename field in its place), keyed as the row was. */
function shellRow(
  row: AgentRow | null,
  rowElement: React.JSX.Element,
  context: RailRenderContext,
  rowKey?: string,
  topLevel = false,
): React.JSX.Element {
  if (row === null) return rowElement;
  const groupItems = topLevel ? context.groupItemsFor(row) : [];
  const child = topLevel ? context.wrapUngroupedDrag(row, rowElement) : rowElement;
  return context.renderRowShell === undefined
    ? child
    : <Fragment key={rowKey}>{context.renderRowShell(row, child, groupItems)}</Fragment>;
}

function renderStuckRow(
  row: AgentRow | null,
  rowElement: React.JSX.Element,
  context: RailRenderContext,
  rowKey?: string,
): React.JSX.Element {
  if (row === null || !isStartingAgentStuck(row)) {
    return rowElement;
  }
  return (
    <div className="fleet-rail__stuck-row" key={rowKey}>
      {rowElement}
      {context.renderStuckActions?.(row)}
    </div>
  );
}

function narrowMarker(row: AgentRow): NarrowMarker | null {
  if (row.isParentStub === true) {
    return null;
  }
  if (row.feed !== "live") {
    return { text: "stale", className: "tag tag--stale" };
  }
  if (row.liveness === "pending") {
    return { text: "starting", className: "tag tag--starting" };
  }
  if (row.liveness === "starting" && !isRunningWithoutSession(row) && !isReadyWithoutSession(row)) {
    return { text: "starting", className: "tag tag--starting" };
  }
  return null;
}

function renderStatus(row: AgentRow, context: RailRenderContext, lanes: readonly AgentRow[] = []): React.JSX.Element {
  const lanesStatus = workingLanesStatus(row, lanes);
  if (context.band === "narrow") {
    const marker = lanesStatus === null ? narrowMarker(row) : { text: lanesStatus.word, className: `state status--${lanesStatus.tone}` };
    return renderNarrowRowStatus(row, marker);
  }
  if (row.isParentStub === true) {
    return <span className="fleet-rail__row-status" />;
  }
  const status = statusWord(row);
  const run = waitingOnRun(lanesStatus === null && status.word === "idle", row.activeRun);
  if (run !== undefined) {
    const text = run.elapsedSeconds === null ? run.label : `${run.label}, ${formatQuietAge(run.elapsedSeconds)}`;
    return (
      <span className="fleet-rail__row-status">
        <span className={`state status--${status.tone}`} title={`waiting on run: ${text}`}>waiting on run</span>
        {" · "}<span className="num quieter">{text}</span>
      </span>
    );
  }
  const detail = lanesStatus === null ? renderActivity(row) : (
    <span className={`state status--${lanesStatus.tone}`} title={lanesStatus.title}>{lanesStatus.word}</span>
  );
  return (
    <span className="fleet-rail__row-status">
      <span className={`state status--${status.tone}`} title={status.title}>{status.word}</span>
      {detail === null ? null : <> · {detail}</>}
    </span>
  );
}

function renderBypassMark(row: AgentRow): React.JSX.Element | null {
  // A launch flag cannot prove the mode after an agent changes it.
  const label = livePermissionLabel(row);
  return label === null ? null : <span className="fleet-rail__bypass-mark">{label}</span>;
}

interface RowHover {
  /** What the row's hover shows: the full name first when the band truncates it. */
  readonly title: string | undefined;
  /** The same facts without the name, for a disabled row's screen-reader text. */
  readonly details: string | undefined;
}

function rowHover(
  row: AgentRow | null,
  name: string,
  context: RailRenderContext,
  opensWithoutSession: boolean,
): RowHover {
  if (row === null) {
    return { title: undefined, details: undefined };
  }
  const pinned = context.pinnedMachines?.has(row.machine) === true;
  const options = { pinned, opensWithoutSession, machineName: context.machineNames.get(row.machine) ?? row.machine };
  const details = railRowHoverTitle(row, options);
  const title = railRowHoverTitle(row, { ...options, name });
  return { title, details };
}

// Chromium paints no tooltip for a disabled button, so a disabled row's title sits on a box-less wrapper.
function withHoverTitle(rowElement: React.JSX.Element, hover: RowHover, disabled: boolean): React.JSX.Element {
  return disabled
    ? <span className="fleet-rail__row-tip" key={rowElement.key ?? undefined} title={hover.title}>{rowElement}</span>
    : rowElement;
}

function renderRowName(
  name: string,
  band: RailWidthBand,
  extraClassName = "",
  hoverTitle = name,
): React.JSX.Element {
  const nameClassName = `${extraClassName} fleet-rail__row-name`.trim();
  if (band !== "narrow") {
    return <span className={nameClassName} title={name}>{name}</span>;
  }
  return (
    <>
      <span aria-hidden="true" className={nameClassName} title={hoverTitle}>
        {name}
      </span>
      <span className="fleet-rail__hidden-text">{name}</span>
    </>
  );
}

function getGroupSummaryParts(
  rollup: ReturnType<typeof rollupGroup>,
  showQuietAge: boolean,
): string[] {
  const summaryParts: string[] = [];

  if (rollup.laneCount > 0) {
    summaryParts.push(
      `${rollup.laneCount} ${rollup.laneCount === 1 ? "lane" : "lanes"}`,
    );
  }

  if (rollup.liveCount > 0) {
    summaryParts.push(`${rollup.liveCount} live`);
  }
  if (rollup.idleCount > 0) {
    summaryParts.push(`${rollup.idleCount} idle`);
  }
  if (rollup.questionCount > 0) {
    summaryParts.push(`${rollup.questionCount} question`);
  }
  if (rollup.blockedCount > 0) {
    summaryParts.push(`${rollup.blockedCount} blocked`);
  }
  // A pending row reads starting, so the summary counts it there and never names a word no row shows.
  const startingCount = rollup.pendingCount + rollup.startingCount;
  if (startingCount > 0) {
    summaryParts.push(`${startingCount} starting`);
  }
  if (rollup.staleCount > 0) {
    // The machine stays off the rail, as on its rows; the row's hover title names it.
    summaryParts.push(`${rollup.staleCount} stale`);
  }
  if (showQuietAge && rollup.quietMaxSeconds !== null) {
    summaryParts.push(
      `${rollup.quietMaxCount} ${formatQuietAge(rollup.quietMaxSeconds)}`,
    );
  }

  return summaryParts;
}

function renderGroupSummary(
  rollup: ReturnType<typeof rollupGroup>,
  showQuietAge: boolean,
): React.JSX.Element {
  const parts = getGroupSummaryParts(rollup, showQuietAge);
  return (
    <span className="fleet-rail__summary" title={parts.join(" · ")}>
      {parts.map((summaryPart) => (
        <span className="fleet-rail__summary-part" key={summaryPart}>
          {summaryPart}
        </span>
      ))}
    </span>
  );
}

function isFrozenGroup(group: AgentGroup, staleCount: number): boolean {
  return (
    staleCount > 0 ||
    (group.orchestrator !== null
      && group.orchestrator.isParentStub !== true
      && group.orchestrator.feed !== "live")
  );
}

function getGroupDomId(groupId: string): string {
  return `fleet-group-${groupId.replace(/[^A-Za-z0-9_-]/gu, "-")}`;
}

function rowNavigation(row: AgentRow, context: RailRenderContext, allowPreSession = true) {
  const sessionId = row.sessionId;
  if (sessionId !== null) {
    return {
      preSessionOpens: false,
      onClick: () => context.onAgentSelect?.(selectionForRow({ ...row, sessionId })),
    };
  }

  const selectPreSession = allowPreSession ? context.onPreSessionSelect : undefined;
  // The occurrence ID identifies the launch before its first session arrives.
  const preSessionOpens = selectPreSession !== undefined && preSessionTarget(row) !== null;
  return {
    preSessionOpens,
    onClick: preSessionOpens ? () => selectPreSession(row) : undefined,
  };
}

interface GroupRowBehavior {
  readonly "data-walk": "agent-list-row" | undefined;
  readonly "data-agent-id": string | undefined;
  readonly "data-agent-name": string | undefined;
  readonly "data-fleet-orchestrator-row": "true" | undefined;
  readonly "aria-controls": string | undefined;
  readonly "aria-expanded": boolean | undefined;
  readonly disabled: boolean;
  readonly isNavigable: boolean;
  readonly preSessionOpens: boolean;
  readonly isSelected: boolean;
  readonly onClick: () => void;
}

function getGroupRowBehavior(
  group: AgentGroup,
  isExpanded: boolean,
  groupDomId: string,
  expansionId: string,
  onGroupToggle: ((groupId: string, isExpanded: boolean) => void) | undefined,
  context: RailRenderContext,
  topLevel: boolean,
): GroupRowBehavior {
  const orchestrator = group.orchestrator;
  const hasOrchestrator = orchestrator !== null && orchestrator.isParentStub !== true;
  const navigation = hasOrchestrator ? rowNavigation(orchestrator, context, !topLevel) : undefined;
  const isNavigable = navigation?.onClick !== undefined;
  const carriesGroupIdentity = isNavigable || !hasOrchestrator;
  const isSelected = orchestrator !== null && isSelectedRow(orchestrator, context.selection);

  return {
    "data-walk": isNavigable || !hasOrchestrator ? "agent-list-row" : undefined,
    "data-agent-id": carriesGroupIdentity ? orchestrator?.id : undefined,
    "data-agent-name": carriesGroupIdentity ? orchestrator?.name : undefined,
    "data-fleet-orchestrator-row": isNavigable ? "true" : undefined,
    "aria-controls": isNavigable ? undefined : groupDomId,
    "aria-expanded": isNavigable ? undefined : isExpanded,
    disabled: orchestrator !== null && orchestrator.sessionId === null && !isNavigable,
    isNavigable,
    isSelected,
    preSessionOpens: navigation?.preSessionOpens ?? false,
    onClick: navigation?.onClick ?? (() => onGroupToggle?.(expansionId, !isExpanded)),
  };
}

function renderGroupRow(
  group: AgentGroup,
  isExpanded: boolean,
  groupDomId: string,
  expansionId: string,
  onGroupToggle: ((groupId: string, isExpanded: boolean) => void) | undefined,
  context: RailRenderContext,
  topLevel: boolean,
): React.JSX.Element {
  const descendantRows = group.lanes.concat((group.childGroups ?? []).flatMap(groupRows));
  const collapsedLanes = isExpanded ? [] : descendantRows;
  const rollup = rollupGroup(descendantRows);
  const groupRowBehavior = getGroupRowBehavior(
    group,
    isExpanded,
    groupDomId,
    expansionId,
    onGroupToggle,
    context,
    topLevel,
  );
  const frozen = isFrozenGroup(group, rollup.staleCount);
  const showQuietAge =
    group.orchestrator === null || group.orchestrator.feed === "live";
  const groupLabel = group.orchestrator === null
    ? (context.band === "narrow" ? "no orc" : NO_ORCHESTRATOR_LABEL)
    : groupHeaderName(group.orchestrator);
  const rowClassName = [
    "fleet-rail__row",
    "fleet-rail__group-row",
    groupRowBehavior.isSelected ? "sel" : "",
    // A question or a block is the operator's to answer, so the whole row takes the needs-you tint.
    group.orchestrator?.assignment === "question" || group.orchestrator?.assignment === "blocked"
      ? "fleet-rail__row--needs"
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  const showSummary = !isExpanded && context.band === "full";
  const hover = rowHover(group.orchestrator, groupLabel, context, groupRowBehavior.preSessionOpens);

  const groupRow = (
    <button
      data-walk={groupRowBehavior["data-walk"]}
      data-agent-id={groupRowBehavior["data-agent-id"]}
      data-agent-name={groupRowBehavior["data-agent-name"]}
      data-fleet-orchestrator-row={groupRowBehavior["data-fleet-orchestrator-row"]}
      className={rowClassName}
      type="button"
      ref={groupRowBehavior.isSelected ? context.selectedRowElement : undefined}
      aria-current={groupRowBehavior.isSelected ? "true" : undefined}
      aria-controls={groupRowBehavior["aria-controls"]}
      aria-expanded={groupRowBehavior["aria-expanded"]}
      disabled={groupRowBehavior.disabled}
      title={groupRowBehavior.disabled ? undefined : hover.title}
      onClick={groupRowBehavior.onClick}
    >
      <span className="fleet-rail__row-primary">
        {renderRowName(groupLabel, context.band, "name", hover.title)}
        {group.orchestrator?.role === "director" ? <span className="quieter">Director</span> : null}
        {groupRowBehavior.isNavigable ? null : (
          <span aria-hidden="true" className="fleet-rail__group-disclosure">
            {isExpanded ? "⌄" : "›"}
          </span>
        )}
      </span>
      <span className="fleet-rail__row-meta" ref={(line) => setRailMetaTitle(line, hover.title)}>
        {group.orchestrator === null ? null : (
          <>
            {renderStatus(group.orchestrator, context, collapsedLanes)}
            {renderBypassMark(group.orchestrator)}
            <PaidKeyMark row={group.orchestrator} />
            {renderSharedConversation(group.orchestrator, context)}
          </>
        )}
        {frozen ? <span className="tag tag--frozen">frozen</span> : null}
        {groupRowBehavior.disabled && hover.details !== undefined
          ? <span className="fleet-rail__hidden-text">{hover.details}</span>
          : null}
        {renderStuckSentence(group.orchestrator)}
        {showSummary ? renderGroupSummary(rollup, showQuietAge) : null}
      </span>
    </button>
  );

  return renderStuckRow(
    group.orchestrator,
    shellRow(group.orchestrator, withHoverTitle(groupRow, hover, groupRowBehavior.disabled), context, undefined, topLevel),
    context,
  );
}

function renderLaneRow(lane: AgentRow, context: RailRenderContext, topLevel = false): React.JSX.Element {
  const { onClick, preSessionOpens } = rowNavigation(lane, context);
  const isSelected = isSelectedRow(lane, context.selection);
  const rowClassName = [
    "fleet-rail__row",
    "fleet-rail__lane-row",
    isSelected ? "sel" : "",
    lane.assignment === "question" || lane.assignment === "blocked" ? "fleet-rail__row--needs" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const disabled = onClick === undefined;
  const hover = rowHover(lane, lane.name, context, preSessionOpens);

  const laneRow = (
    <button
      data-walk="agent-list-row"
      data-agent-id={lane.id}
      data-agent-name={lane.name}
      key={`${lane.machine}\u0000${lane.id}`}
      className={rowClassName}
      type="button"
      ref={isSelected ? context.selectedRowElement : undefined}
      aria-current={isSelected ? "true" : undefined}
      disabled={disabled}
      title={disabled ? undefined : hover.title}
      onClick={onClick}
    >
      <span className="fleet-rail__row-primary">
        {renderRowName(lane.name, context.band, "", hover.title)}
        <OneShotMark row={lane} />
      </span>
      <span className="fleet-rail__row-meta" ref={(line) => setRailMetaTitle(line, hover.title)}>
        {renderStatus(lane, context)}
        {renderBypassMark(lane)}
        <PaidKeyMark row={lane} />
        {renderGroupingCaution(lane)}
        {renderSharedConversation(lane, context)}
        {disabled ? <span className="fleet-rail__hidden-text">{hover.details}</span> : null}
        {renderStuckSentence(lane)}
      </span>
    </button>
  );

  const rowKey = `${lane.machine}\u0000${lane.id}`;
  return renderStuckRow(lane, shellRow(lane, withHoverTitle(laneRow, hover, disabled), context, rowKey, topLevel), context, rowKey);
}

function renderGroup(
  group: AgentGroup,
  expandedGroupIds: Set<string>,
  onGroupToggle: ((groupId: string, isExpanded: boolean) => void) | undefined,
  context: RailRenderContext,
  topLevel = true,
): React.JSX.Element {
  const expansionId = fleetGroupExpansionId(group);
  const isExpanded = expandedGroupIds.has(expansionId);
  const groupDomId = getGroupDomId(group.id);
  const orchestrator = group.orchestrator;
  const childGroups = group.childGroups ?? [];
  const emptyDirector = orchestrator?.role === "director" && childGroups.length === 0 && group.lanes.length === 0;
  const hasGroupToggle = orchestrator !== null && orchestrator.isParentStub !== true && !emptyDirector;

  return (
    <GroupBox
      className="fleet-rail__group"
      key={group.id}
      label={group.orchestrator === null ? NO_ORCHESTRATOR_LABEL : groupHeaderName(group.orchestrator)}
    >
      <div className="fleet-rail__group-header">
        {renderGroupRow(group, isExpanded, groupDomId, expansionId, onGroupToggle, context, topLevel)}
        {hasGroupToggle ? (
          <button
            aria-controls={groupDomId}
            aria-expanded={isExpanded}
            aria-label={`${isExpanded ? "collapse" : "expand"} ${orchestrator.name}`}
            {...{ [TOUCH_EXEMPT_ATTRIBUTE]: FLEET_RAIL_TOUCH_EXEMPT_REASON }}
            className="fleet-rail__group-toggle"
            type="button"
            onClick={() => onGroupToggle?.(expansionId, !isExpanded)}
          >
            <span aria-hidden="true" className="fleet-rail__group-disclosure">
              {isExpanded ? "⌄" : "›"}
            </span>
          </button>
        ) : null}
      </div>
      {isExpanded && !emptyDirector ? (
        <GroupLanes className={orchestrator === null ? "fleet-rail__lane-tree fleet-rail__lane-tree--unparented" : "fleet-rail__lane-tree"} id={groupDomId}>
          {childGroups.map((child) => renderGroup(child, expandedGroupIds, onGroupToggle, context, false))}
          {group.lanes.map((lane) => renderLaneRow(lane, context, group.orchestrator === null))}
        </GroupLanes>
      ) : null}
    </GroupBox>
  );
}

function renderUnit(
  unit: RailUnit,
  expandedGroupIds: Set<string>,
  onGroupToggle: (groupId: string, isExpanded: boolean) => void,
  context: RailRenderContext,
): React.JSX.Element {
  return unit.kind === "orchestrator"
    ? renderGroup(unit.group, expandedGroupIds, onGroupToggle, context)
    : renderLaneRow(unit.row, context, true);
}

function renderRailGroupsStatus(railGroups: RailGroupsControls): React.JSX.Element | null {
  const status = railGroupsStatus(railGroups.snapshot);
  if (status === null) {
    return null;
  }
  return (
    <p className="fleet-rail__groups-status" role="status" data-rail-groups-status={status}>
      {RAIL_GROUPS_STATUS_TEXT[status]}
    </p>
  );
}

interface NamedGroupsState {
  readonly placedHeads: ReadonlyMap<AgentRow, PlacedRailGroup>;
  readonly movable: (memberId: string) => boolean;
  readonly placement: ReturnType<typeof placeRailGroups>;
  readonly writable: boolean;
  readonly apply: (action: RailGroupsAction) => void;
  readonly isExpanded: (groupId: string, stored: boolean) => boolean;
  readonly setExpanded: (groupId: string, expanded: boolean) => void;
  readonly groupItemsFor: (row: AgentRow) => readonly RailRowMenuItem[];
}

/** The stored groups laid over the rail, and the writes its controls make. */
function useNamedGroups(
  groups: readonly AgentGroup[],
  railGroups: RailGroupsControls | undefined,
): NamedGroupsState {
  // Local toggles apply only to the snapshot shown when the browser could not save them.
  const [unsavedExpansion, setUnsavedExpansion] = useState<{
    readonly snapshot: RailGroupsControls["snapshot"] | undefined;
    readonly groups: ReadonlyMap<string, boolean>;
  }>();
  const snapshot = railGroups?.snapshot;
  const document = snapshot === undefined ? null : railGroupsDocument(snapshot);
  const writable = snapshot !== undefined && railGroupsWritable(snapshot);
  const localExpansion = unsavedExpansion?.snapshot === snapshot ? unsavedExpansion?.groups : undefined;
  const placement = useMemo(() => placeRailGroups(groups, document), [groups, document]);
  const answers = useMemo(() => rowsByMemberId(groups.flatMap(groupRows)), [groups]);
  const placedHeads = new Map<AgentRow, PlacedRailGroup>();
  for (const placed of placement.named) {
    for (const unit of placed.units) {
      const head = unitHead(unit);
      if (head !== null) {
        placedHeads.set(head, placed);
      }
    }
  }
  const apply = (action: RailGroupsAction): void => {
    void railGroups?.apply(action);
  };
  return {
    placement,
    placedHeads,
    writable,
    movable: (memberId) => {
      const row = answers.get(memberId)?.[0];
      return row !== undefined && railGroupMoveReason(row, answers, writable) === null;
    },
    apply,
    isExpanded: (groupId, stored) => localExpansion?.get(groupId) ?? stored,
    setExpanded: (groupId, expanded) => {
      if (writable) {
        apply({ kind: "set-expanded", groupId, expanded });
        return;
      }
      setUnsavedExpansion((current) => ({
        snapshot,
        groups: new Map(current?.snapshot === snapshot ? current?.groups : undefined).set(groupId, expanded),
      }));
    },
    groupItemsFor: (row) => {
      if (railGroups === undefined) {
        return [];
      }
      const placed = placedHeads.get(row);
      const currentGroupId = placed?.group.id ?? null;
      return [
        ...(placed === undefined ? [] : railOrderItems({ row, placed, writable, apply })),
        ...railRowGroupItems({ row, currentGroupId, document, answers, writable, apply }),
      ];
    },
  };
}

function getFeedDescription(machineFeed: MachineFeed): string {
  if (machineFeed.unavailable !== undefined) {
    return machineUnavailableText(machineFeed, machineFeed.unavailable);
  }
  if (machineFeed.feed === "dropped") {
    return "feed dropped";
  }
  return "unreachable";
}

function renderFeedFoot(
  machineFeeds: readonly MachineFeed[],
  band: RailWidthBand,
  drifted: ReadonlyMap<string, string>,
): React.JSX.Element | null {
  // The bottom strip already shows healthy machines, including idle ones.
  const feedsToShow = machineFeeds.filter((machineFeed) => (
    machineFeed.feed !== "live" || drifted.has(machineFeed.machine)
  ));
  if (feedsToShow.length === 0) {
    return null;
  }
  const hostFeed = machineFeeds.find((machineFeed) => machineFeed.isHost === true);
  const lines = feedsToShow.map((machineFeed) => ({ machineFeed, commands: updateCommands(machineFeed, hostFeed) }));

  return (
    <footer className="fleet-rail__foot" aria-label="Machine feeds">
      {lines.map(({ machineFeed, commands }) => {
        const remedy = machineRemedyInstruction(machineFeed);
        const driftSummary = machineFeed.feed === "live" ? drifted.get(machineFeed.machine) : undefined;
        return (
          <p className="fleet-rail__foot-line" key={machineFeed.machine}>
            <span title={driftSummary ?? machineFeed.reason}>
              {machineFeed.machineName ?? machineFeed.machine}: {driftSummary !== undefined
                ? "software out of date"
                : getFeedDescription(machineFeed)}
              {machineFeed.feed !== "live"
                  && machineFeed.unavailable !== "never-connected"
                  && band !== "narrow"
                ? ` since ${formatClockTime(machineFeed.since)}`
                : ""}
              {remedy === null ? "" : ` · ${remedy}`}
            </span>
            {commands === null ? null : <UpdateCairn commands={commands} />}
          </p>
        );
      })}
      {lines.some(({ commands }) => commands !== null)
        ? <p className="fleet-rail__foot-line">{DOWNLOAD_MISSING}</p>
        : null}
    </footer>
  );
}

export function FleetRail({
  rows,
  machineFeeds,
  railWidth,
  selection,
  expandedGroupIds,
  defaultExpandedGroupIds,
  onAgentSelect,
  onPreSessionSelect,
  onGroupToggle,
  renderStuckActions,
  renderRowShell,
  pinnedMachines,
  railGroups,
  railNotices,
  overviewRow,
  terminals,
}: FleetRailProps): React.JSX.Element {
  const groups = useMemo(() => groupAgents([...rows], true), [rows]);
  const named = useNamedGroups(groups, railGroups);
  const drag = useRailDrag(named.placement.named, named.writable, named.apply, named.movable);
  const sharedConversations = useMemo(() => sharedConversationLabels(rows), [rows]);
  const drifted = useMemo(() => driftedMachines(machineFeeds), [machineFeeds]);
  const initialExpandedGroupIds = defaultExpandedGroupIds ?? groups.flatMap((group) => [group, ...(group.childGroups ?? [])]).map(fleetGroupExpansionId);
  const [uncontrolledExpandedGroupIds, setUncontrolledExpandedGroupIds] = useState<Set<string>>(
    () => new Set(initialExpandedGroupIds),
  );
  const resolvedExpandedGroupIds = new Set(
    expandedGroupIds ?? uncontrolledExpandedGroupIds,
  );
  const effectiveWidth = useRailEffectiveWidth();
  const band = railWidthBand(effectiveWidth ?? railWidth ?? railWidthBounds.default);
  const creatingGroup = useFleetUiStore((state) => state.creatingGroup);
  const setCreatingGroup = useFleetUiStore((state) => state.setCreatingGroup);
  const selectedRowElement = useRef<HTMLButtonElement | null>(null);
  const scrolledSelection = useRef<string | null>(null);
  const expandedSelection = useRef<string | null>(null);
  const selectedRowKey = selection === undefined || selection === null
    ? null
    : selectionKey(selection);
  const selectedChild = (group: AgentGroup): boolean => group.lanes.some((lane) => isSelectedRow(lane, selection));
  const selectedGroupPath = groups.flatMap((group) => {
    const child = group.childGroups?.find((childGroup) => groupRows(childGroup).some((row) => isSelectedRow(row, selection)));
    if (child !== undefined) {
      return selectedChild(child) ? [group, child] : [group];
    }
    return selectedChild(group) ? [group] : [];
  }).map(fleetGroupExpansionId);
  const context: RailRenderContext = {
    band,
    selection,
    onAgentSelect,
    onPreSessionSelect,
    selectedRowElement,
    renderStuckActions,
    renderRowShell,
    pinnedMachines,
    machineNames: machineNamesFromFeeds(machineFeeds),
    sharedConversations,
    groupItemsFor: named.groupItemsFor,
    wrapUngroupedDrag: (row, child) => {
      const memberId = rowMemberId(row);
      return named.placedHeads.has(row) ? child : cloneElement(child, railDragSourceProps(
        memberId, null, memberId !== undefined && named.placement.named.length > 0 && named.movable(memberId), drag.start,
      ));
    },
  };

  const handleGroupToggle = (groupId: string, isExpanded: boolean): void => {
    if (expandedGroupIds === undefined) {
      setUncontrolledExpandedGroupIds((currentGroupIds) => {
        const nextGroupIds = new Set(currentGroupIds);
        if (isExpanded) {
          nextGroupIds.add(groupId);
        } else {
          nextGroupIds.delete(groupId);
        }
        return nextGroupIds;
      });
    }
    onGroupToggle?.(groupId, isExpanded);
  };

  useEffect(() => {
    if (selectedRowKey === null || selectedGroupPath.length === 0) {
      return;
    }
    if (expandedSelection.current === selectedRowKey) {
      return;
    }
    expandedSelection.current = selectedRowKey;
    for (const expansionId of selectedGroupPath) {
      if (!resolvedExpandedGroupIds.has(expansionId)) {
        handleGroupToggle(expansionId, true);
      }
    }
  });

  useEffect(() => {
    const rowElement = selectedRowElement.current;
    if (rowElement === null || selectedRowKey === null) {
      return;
    }
    if (scrolledSelection.current === selectedRowKey) {
      return;
    }
    scrolledSelection.current = selectedRowKey;
    rowElement.scrollIntoView({ block: "nearest" });
  });

  return (
    <aside className={`fleet-rail fleet-rail--${band}`} aria-label="Fleet" data-rail-band={band} {...drag.handlers}>
      {overviewRow}
      {railGroups === undefined ? null : renderRailGroupsStatus(railGroups)}
      {railNotices}
      {railGroups !== undefined && creatingGroup ? (
        <RailGroupNameField
          initialName=""
          onCancel={() => setCreatingGroup(false)}
          onSubmit={(name) => {
            setCreatingGroup(false);
            named.apply({ kind: "create", groupId: crypto.randomUUID(), name });
          }}
        />
      ) : null}
      {named.placement.named.map((placed) => (
        <div key={placed.group.id} data-rail-drop={
          drag.landing?.groupId === placed.group.id && drag.landing.before === undefined ? "group" : undefined
        }>
          <RailNamedGroup
            placed={placed}
            expanded={named.isExpanded(placed.group.id, placed.group.expanded)}
            writable={named.writable}
            onToggle={(expanded) => named.setExpanded(placed.group.id, expanded)}
            onRename={(name) => named.apply({ kind: "rename", groupId: placed.group.id, name })}
            onDelete={() => named.apply({ kind: "delete", groupId: placed.group.id })}
            renderUnits={() => (
              <RailUnitList
                memberIds={shownMemberIds(placed)}
                enabled={named.writable}
                groupId={placed.group.id}
                destination={drag.landing}
                start={drag.start}
              >
                {placed.units.map((unit) => renderUnit(unit, resolvedExpandedGroupIds, handleGroupToggle, context))}
              </RailUnitList>
            )}
          />
        </div>
      ))}
      {named.placement.ungrouped.map((group) =>
        renderGroup(group, resolvedExpandedGroupIds, handleGroupToggle, context),
      )}
      {terminals}
      {renderFeedFoot(machineFeeds, band, drifted)}
    </aside>
  );
}
