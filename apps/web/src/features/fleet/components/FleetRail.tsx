import { machineUpdateStanding } from "@cairn/contract";
import { OneShotMark } from "../../../shared/ui/OneShotMark.tsx";
import { machineNamesFromFeeds } from "../../../shared/fleet/derive.ts";
import { permissionLabel } from "../../../shared/fleet/permissionMode.ts";
import { cloneElement, Fragment, useContext, useEffect, useMemo, useRef, useState } from "react";

import {
  formatQuietAge,
  machineRemedyInstruction,
  machineUnavailableText,
} from "../../../shared/chromeFormat.js";
import { railWidthBand, railWidthBounds, type RailWidthBand } from "../../../shared/railWidth.js";
import { useRailEffectiveWidth } from "../../../shared/railEffectiveWidth.js";
import { driftedMachines, type DriftBadge } from "../../../shared/fleet/harness.ts";
import { UpdateCairn } from "../../../shared/components/UpdateCairn.tsx";
import { useMachineUpdateView, useShownUpdates } from "../../../shared/fleet/machine-updates.ts";
import { fleetGroupExpansionId, groupAgents } from "../rollup.js";
import {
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
import { RailGroupsContext, type RailGroupsControls } from "../state/useRailGroups.ts";
import { GroupBox, GroupLanes } from "./GroupBox.tsx";
import { GroupHeader } from "./GroupHeader.tsx";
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
import { RoleMark } from "../../../shared/ui/RoleMark.tsx";
import { markedRole, ROLE_MARKS } from "../../../shared/fleet/roleMarks.ts";
import { agentWord, asksAbove, laneLineParts, unsaidText, type AgentWord, type LinePart } from "../railCardWords.ts";
import { RailFittedLine, RailLaneLine } from "./RailFittedLine.tsx";
import type {
  AgentGroup,
  AgentRow,
  FleetRailProps,
  MachineFeed,
} from "../types.js";
import { paidKeyText } from "../../../shared/ui/PaidKeyMark.tsx";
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
    // What a screen reader alone gets stays out of the hover, unless it was only fitted away.
    .filter((part) => !part.classList.contains("fleet-rail__hidden-text")
      || part.hasAttribute("title") || part.hasAttribute("data-fit-hidden"))
    .map((part) => part.getAttribute("title") ?? part.textContent?.trim())
    .filter(Boolean)
    .join(" · ");
  const tip = line.closest<HTMLElement>(".fleet-rail__row-tip");
  if (tip !== null) tip.title = [hoverTitle, line.title].filter(Boolean).join("\n");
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

/** What the word's hover adds, such as why a screen is unread, so a screen reader gets it as text. */
function renderUnsaid(status: AgentWord): React.JSX.Element | null {
  const unsaid = unsaidText(status);
  return unsaid === null ? null : <span className="fleet-rail__hidden-text">{`: ${unsaid}`}</span>;
}

function renderStatus(row: AgentRow, status: AgentWord = agentWord(row, false)): React.JSX.Element {
  const { run } = status;
  if (run !== undefined) {
    const text = [run.label, run.age].filter(Boolean).join(", ");
    return (
      <span className="fleet-rail__row-status">
        <span className={`state status--${status.tone}`} title={status.title}>{status.word}</span>
        <span data-drop={1}> · <span className="num quieter">{text}</span></span>
      </span>
    );
  }
  const detail = renderActivity(row);
  return (
    <span className="fleet-rail__row-status">
      <span className={`state status--${status.tone}`} title={status.title}>{status.word}</span>
      {renderUnsaid(status)}
      {/* A time with no room leaves whole, never cut to dots. */}
      {detail === null ? null : <span data-drop={1}> · {detail}</span>}
    </span>
  );
}

function renderBypassMark(row: AgentRow): React.JSX.Element | null {
  const label = permissionLabel(row);
  return label === null ? null : <span className="fleet-rail__bypass-mark" data-drop="0">{label}</span>;
}

/** Paid key and shared conversation are rare, and need the operator: they lead the second line at every width. */
function rowMarks(row: AgentRow, context: RailRenderContext): readonly LinePart[] {
  const paid = paidKeyText(row);
  const shared = context.sharedConversations.get(sharedConversationRowKey(row));
  return [
    ...(paid === undefined ? [] : [{ key: "paid", text: "paid", title: paid, tone: "caution" as const }]),
    ...(shared === undefined ? [] : [{ key: "shared", text: "shared", title: shared, tone: "caution" as const }]),
  ];
}

function renderMarks(row: AgentRow, context: RailRenderContext): React.ReactNode {
  return rowMarks(row, context).map((mark) => (
    <span className="caution fleet-rail__mark" data-part={mark.key} key={mark.key} title={mark.title}>
      {mark.text}
      <span className="fleet-rail__hidden-text">{`: ${mark.title ?? mark.text}`}</span>
    </span>
  ));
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

/** Every lane below a card, at any depth; an orchestrator under a director is not itself a lane. */
function lanesBelow(group: AgentGroup): readonly AgentRow[] {
  return group.lanes.concat((group.childGroups ?? []).flatMap(lanesBelow))
    .filter((lane) => lane.isParentStub !== true && lane.role !== "director");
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

/** What both lines of an orchestrator's card are drawn from. */
interface CardReading {
  readonly group: AgentGroup;
  readonly isExpanded: boolean;
  readonly context: RailRenderContext;
  readonly behavior: ReturnType<typeof getGroupRowBehavior>;
  readonly label: string;
  readonly hover: ReturnType<typeof rowHover>;
  /** Null for a group with no orchestrator of its own, a stub included. */
  readonly orchestrator: AgentRow | null;
  readonly own: AgentWord | null;
  readonly permission: string | null;
  readonly lanes: readonly AgentRow[];
  /** The orchestrators a closed card hides that ask or are blocked. */
  readonly waiting: readonly AgentRow[];
}

/** True when the card's second line counts what is below it, rather than showing its own state. */
function showsCounts({ lanes, waiting }: CardReading): boolean {
  return lanes.length > 0 || waiting.length > 0;
}

/** An orchestrator's own word as a dot in the gap. `spare` stays hidden while the word has room. */
function renderCardDot(word: AgentWord, spare: boolean): React.JSX.Element {
  return (
    <span className={`fleet-rail__card-dot status--${word.tone}${spare ? " fleet-rail__card-dot--spare" : ""}`}
      title={word.title} aria-hidden={spare ? "true" : undefined}>
      <span className="fleet-rail__state-dot" aria-hidden="true" />
      {spare ? null : (
        <span className="fleet-rail__hidden-text">
          {word.title === word.word ? word.word : [word.word, unsaidText(word)].filter(Boolean).join(": ")}
        </span>
      )}
    </span>
  );
}

function renderCardHead(card: CardReading): React.JSX.Element {
  const { isExpanded, context, behavior, label, hover, orchestrator, own } = card;
  const full = context.band === "full";
  const role = markedRole(orchestrator?.role);
  // Over a line of counts, the orchestrator's own word is a dot, or a word on the widest rail.
  const word = showsCounts(card) ? own : null;
  return (
    <RailFittedLine className="fleet-rail__row-primary fleet-rail__card-head">
      {renderRowName(label, context.band, "name", hover.title)}
      {/* After the name, so that they are read after it; both stand in the gap before the name. */}
      {role === undefined ? null : <RoleMark role={role} hiddenClassName="fleet-rail__hidden-text" />}
      {word === null || orchestrator === null ? null : renderCardDot(word, full)}
      {behavior.isNavigable ? null : (
        <span aria-hidden="true" className="fleet-rail__group-disclosure">
          {isExpanded ? "⌄" : "›"}
        </span>
      )}
      {word !== null && orchestrator !== null && full ? (
        <span data-drop="2" className={`state status--${word.tone}`} title={word.title}>{word.word}{renderUnsaid(word)}</span>
      ) : null}
      {orchestrator !== null && full ? renderBypassMark(orchestrator) : null}
    </RailFittedLine>
  );
}

/** The second line of a card with no lanes: the orchestrator's marks and its own state. */
function renderOwnState(orchestrator: AgentRow, own: AgentWord, permission: string | null, context: RailRenderContext): React.JSX.Element {
  return (
    <>
      {renderMarks(orchestrator, context)}
      {isStartingAgentStuck(orchestrator) ? renderStuckSentence(orchestrator) : renderStatus(orchestrator, own)}
      {context.band !== "full" && permission !== null
        ? <span className="fleet-rail__hidden-text" title={permission}>{permission}</span>
        : null}
    </>
  );
}

/** The second line of a card with lanes: what they are doing. */
function renderLaneCounts({ context, orchestrator, own, permission, lanes, waiting }: CardReading): React.JSX.Element {
  const stuck: LinePart | undefined = orchestrator !== null && isStartingAgentStuck(orchestrator)
    ? { key: "stuck", text: stuckStartingText, tone: "caution" }
    : undefined;
  return (
    <>
      {/* The hover keeps what line 1 shows as a dot or leaves out. */}
      {own === null ? null : (
        <span className="fleet-rail__hidden-text" title={[own.title, permission].filter(Boolean).join(" · ")}>
          {context.band === "full" ? null : permission}
        </span>
      )}
      <RailLaneLine parts={laneLineParts(lanes, orchestrator === null ? [] : rowMarks(orchestrator, context), stuck, waiting)} />
    </>
  );
}

function renderCardMeta(card: CardReading): React.JSX.Element {
  const { behavior, context, hover, orchestrator, own, permission } = card;
  const titled = (line: HTMLSpanElement | null): void => setRailMetaTitle(line, hover.title);
  const details = behavior.disabled && hover.details !== undefined
    ? <span className="fleet-rail__hidden-text">{hover.details}</span>
    : null;
  // The line of counts fits itself; a second fit around it would give back what it hid.
  if (showsCounts(card)) {
    return <span className="fleet-rail__row-meta" ref={titled}>{renderLaneCounts(card)}{details}</span>;
  }
  return (
    <RailFittedLine className="fleet-rail__row-meta" onLine={titled}>
      {orchestrator === null || own === null ? null : renderOwnState(orchestrator, own, permission, context)}
      {details}
    </RailFittedLine>
  );
}

/** The orchestrators anywhere below a group that a closed card has to show. */
function orchestratorsWaiting(group: AgentGroup): readonly AgentRow[] {
  return (group.childGroups ?? []).flatMap((child) => {
    const row = child.orchestrator;
    return [...(row !== null && row.isParentStub !== true && asksAbove(row) ? [row] : []), ...orchestratorsWaiting(child)];
  });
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
  const lanes = lanesBelow(group);
  const groupRowBehavior = getGroupRowBehavior(
    group,
    isExpanded,
    groupDomId,
    expansionId,
    onGroupToggle,
    context,
    topLevel,
  );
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
  const orchestrator = group.orchestrator === null || group.orchestrator.isParentStub === true ? null : group.orchestrator;
  const own = orchestrator === null ? null : agentWord(orchestrator, true);
  const permission = orchestrator === null ? null : permissionLabel(orchestrator);
  const named = rowHover(group.orchestrator, groupLabel, context, groupRowBehavior.preSessionOpens);
  // The symbol is in the gap, outside the button's own hover, so the hover says the word too.
  const role = markedRole(orchestrator?.role);
  const hover = role !== undefined && named.title !== undefined
    ? { ...named, title: `${named.title}\n${ROLE_MARKS[role].word}` }
    : named;
  const card: CardReading = {
    group, isExpanded, context, behavior: groupRowBehavior, label: groupLabel, hover, orchestrator, own, permission, lanes,
    waiting: isExpanded ? [] : orchestratorsWaiting(group),
  };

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
      {renderCardHead(card)}
      {renderCardMeta(card)}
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
      <RailFittedLine className="fleet-rail__row-primary">
        {renderRowName(lane.name, context.band, "", hover.title)}
        <OneShotMark row={lane} />
        {/* An agent with no card of its own carries its permission beside its name, when there is room. */}
        {topLevel && context.band === "full" ? renderBypassMark(lane) : null}
      </RailFittedLine>
      <RailFittedLine className="fleet-rail__row-meta" onLine={(line) => setRailMetaTitle(line, hover.title)}>
        {renderMarks(lane, context)}
        {renderStatus(lane)}
        {!topLevel && context.band !== "narrow" ? renderBypassMark(lane) : null}
        {renderGroupingCaution(lane)}
        {permissionLabel(lane) !== null && (context.band === "narrow" || (topLevel && context.band !== "full"))
          ? <span className="fleet-rail__hidden-text" title={permissionLabel(lane) ?? undefined}>{permissionLabel(lane)}</span>
          : null}
        {disabled ? <span className="fleet-rail__hidden-text">{hover.details}</span> : null}
        {renderStuckSentence(lane)}
      </RailFittedLine>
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
      <GroupHeader toggle={hasGroupToggle ? {
        expanded: isExpanded, controls: groupDomId, label: orchestrator.name, onToggle: () => onGroupToggle?.(expansionId, !isExpanded),
      } : null}>
        {renderGroupRow(group, isExpanded, groupDomId, expansionId, onGroupToggle, context, topLevel)}
      </GroupHeader>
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
  const store = useContext(RailGroupsContext);
  const [unsavedExpansion, setUnsavedExpansion] = useState<ReadonlyMap<string, { stored: boolean; expanded: boolean }>>(new Map());
  const snapshot = railGroups?.snapshot;
  const document = snapshot === undefined ? null : railGroupsDocument(snapshot);
  const writable = snapshot !== undefined && railGroupsWritable(snapshot);
  useEffect(() => {
    if (document === null) return;
    setUnsavedExpansion((current) => {
      const kept = new Map([...current].filter(([id, choice]) =>
        document.groups.some((group) => group.id === id && group.expanded === choice.stored)));
      return kept.size === current.size ? current : kept;
    });
  }, [document]);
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
    isExpanded: (groupId, stored) => {
      const choice = unsavedExpansion.get(groupId);
      return choice?.stored === stored ? choice.expanded : stored;
    },
    setExpanded: (groupId, expanded) => {
      if (store === undefined ? writable : railGroupsWritable(store.getSnapshot())) {
        setUnsavedExpansion((current) => {
          const next = new Map(current);
          next.delete(groupId);
          return next;
        });
        apply({ kind: "set-expanded", groupId, expanded });
        return;
      }
      const stored = document?.groups.find((group) => group.id === groupId)?.expanded;
      if (stored !== undefined) setUnsavedExpansion((current) => new Map(current).set(groupId, { stored, expanded }));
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

function FeedFoot({ machineFeeds, band, drifted }: Readonly<{
  machineFeeds: readonly MachineFeed[];
  band: RailWidthBand;
  drifted: ReadonlyMap<string, DriftBadge>;
}>): React.JSX.Element | null {
  const view = useMachineUpdateView();
  const updates = useShownUpdates(machineFeeds);
  // The bottom strip already shows healthy machines, including idle ones.
  const feedsToShow = machineFeeds.filter((machineFeed) => (
    machineFeed.feed !== "live" || drifted.has(machineFeed.machine) || updates.has(machineFeed.machine)
  ));
  if (feedsToShow.length === 0) {
    return null;
  }

  return (
    <footer className="fleet-rail__foot" aria-label="Machine feeds">
      {feedsToShow.map((machineFeed) => {
        const remedy = machineRemedyInstruction(machineFeed);
        const badge = machineFeed.feed === "live" ? drifted.get(machineFeed.machine) : undefined;
        const run = view?.runs.find(({ nodeId }) => nodeId === machineFeed.machine);
        const healthyUpdated = machineFeed.feed === "live"
          && badge === undefined
          && machineUpdateStanding(machineFeed, run)?.kind === "updated";
        return (
          <div
            className={healthyUpdated ? "fleet-rail__foot-line fleet-rail__foot-line--ok" : "fleet-rail__foot-line"}
            key={machineFeed.machine}
          >
            <span title={badge?.summary ?? machineFeed.reason}>
              {machineFeed.machineName ?? machineFeed.machine}{badge !== undefined
                ? `: ${badge.headline}`
                : machineFeed.feed === "live" ? "" : `: ${getFeedDescription(machineFeed)}`}
              {machineFeed.feed !== "live"
                  && machineFeed.unavailable !== "never-connected"
                  && band !== "narrow"
                ? ` since ${formatClockTime(machineFeed.since)}`
                : ""}
              {remedy === null ? "" : ` · ${remedy}`}
            </span>
            <UpdateCairn machine={machineFeed} />
          </div>
        );
      })}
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
          held={!named.writable}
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
      <FeedFoot machineFeeds={machineFeeds} band={band} drifted={drifted} />
    </aside>
  );
}
