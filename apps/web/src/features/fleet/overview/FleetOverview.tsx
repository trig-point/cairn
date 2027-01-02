import { useEffect, useRef } from "react";

import { OneShotMark } from "../../../shared/ui/OneShotMark.tsx";
import { SwitchNote } from "../components/SwitchNote.tsx";
import { showsSwitch } from "../switchWords.ts";
import { PaidKeyMark } from "../../../shared/ui/PaidKeyMark.tsx";
import { launchPartsForRow, launchTitleForRow } from "../../../shared/fleet/launchText.ts";
import { inputUnknownShortReason } from "../../../shared/fleet/inputUnknownCopy.ts";
import type { AgentRow, MachineFeed } from "../../../shared/fleet/model.ts";
import { selectionForRow, type AgentSelection } from "../../../shared/fleet/selection.ts";
import { LastOutputLine } from "../components/LastOutputLine.tsx";
import { cardStatus } from "../dashboard/dashboardModel.ts";
import { preSessionTarget } from "../preSessionTarget.ts";
import { countNoun } from "../rollup.ts";
import { RAIL_GROUPS_STATUS_TEXT, railGroupsDocument, railGroupsStatus, type RailGroupsSnapshot } from "../state/railGroupsStore.ts";
import { directoryText, laneStatus, overviewBoard, overviewCardTree, type LaneStatus, type LaneStatusCounts, type OverviewCard, type OverviewGroup } from "./overviewModel.ts";
// The last line is the rail's own element, and its styles live with the rail.
import "../components/FleetRail.css";
import "../../../shared/components/statusDot.css";
import "./FleetOverview.css";

export interface FleetOverviewProps {
  readonly canReadOutput?: (row: AgentRow) => boolean;
  /** The fleet rows with machine feeds already applied, as the rail receives them. */
  readonly rows: readonly AgentRow[];
  readonly machineFeeds: readonly MachineFeed[];
  /** The rail's named groups; the page shows them and never changes them. */
  readonly railGroups: RailGroupsSnapshot;
  /** The address's fragment as the router reads it; the card whose anchor equals it is scrolled to and highlighted. */
  readonly fragment: string;
  readonly onAgentSelect: (selection: AgentSelection) => void;
  readonly onPreSessionSelect: (row: AgentRow) => void;
  /** Shown above the cards: notices that outlive a row. */
  readonly notices?: React.ReactNode;
  /** A link that spawns a lane under this orchestrator; the page owns the route. */
  readonly renderNewLane?: (orchestrator: AgentRow) => React.ReactNode;
  /** Shown when the fleet has no agents. */
  readonly empty?: React.ReactNode;
}

const COLUMNS = [
  ["agent", "Agent"],
  ["status", "Status"],
  ["harness", "Harness"],
  ["model", "Model"],
  ["effort", "Effort"],
  ["computer", "Computer"],
  ["directory", "Directory"],
] as const;

const ROLLUP_ORDER: readonly LaneStatus[] = ["question", "blocked", "working", "idle", "unknown"];

function waitsOnYou(status: LaneStatus): boolean {
  return status === "question" || status === "blocked";
}

interface RowContext {
  readonly canReadOutput: ((row: AgentRow) => boolean) | undefined;
  readonly feedFor: (machine: string) => MachineFeed | undefined;
  readonly open: (row: AgentRow) => void;
  readonly renderNewLane: ((orchestrator: AgentRow) => React.ReactNode) | undefined;
}

function opensAgent(row: AgentRow): boolean {
  return row.isParentStub !== true && (row.sessionId !== null || preSessionTarget(row) !== null);
}

function Chevron(): React.JSX.Element {
  return (
    <svg className="fleet-overview__chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

function Rollup({ counts }: { readonly counts: LaneStatusCounts }): React.JSX.Element {
  return (
    <span className="fleet-overview__rollup">
      {ROLLUP_ORDER.filter((status) => counts[status] > 0).map((status) => (
        <span key={status} className="fleet-overview__rollup-count" title={`${String(counts[status])} ${status}`}>
          <span aria-hidden="true" className={`overview-dot overview-dot--${status}`} />
          {counts[status]}
        </span>
      ))}
    </span>
  );
}

function LastLine({ row, status, context }: { readonly row: AgentRow; readonly status: LaneStatus; readonly context: RowContext }): React.JSX.Element {
  let content: React.ReactNode;
  if (waitsOnYou(status)) {
    content = <span className={`fleet-overview__wait fleet-overview__wait--${status}`} data-card-waiting="">Waiting on you</span>;
  } else if (row.feed !== "live") {
    content = <span className="fleet-overview__notice">{context.feedFor(row.machine)?.machineName ?? row.machine} not answering</span>;
  } else if (row.assignment === "unknown") {
    content = <span className="fleet-overview__notice">{inputUnknownShortReason(row.inputUnknownReason)}</span>;
  } else {
    content = <LastOutputLine row={row} machineFeed={context.feedFor(row.machine)} canRead={() => context.canReadOutput?.(row) ?? true} />;
  }
  return <span className="fleet-overview__last-line" data-overview-last-line="">{content}</span>;
}

function AgentRowView({
  row,
  head,
  rollup,
  context,
}: {
  readonly row: AgentRow;
  readonly head?: { readonly label: string; readonly lanes: readonly AgentRow[] };
  readonly rollup?: LaneStatusCounts;
  readonly context: RowContext;
}): React.JSX.Element {
  const status = laneStatus(row);
  const shown = cardStatus({ row, needsYou: null }, head?.lanes);
  const launch = launchPartsForRow(row);
  const needsYou = waitsOnYou(status);
  const cells = (
    <>
      <span className="fleet-overview__cell fleet-overview__cell--agent" data-overview-cell="agent">
        <span aria-hidden="true" className={`overview-dot ${needsYou ? `overview-dot--${status}` : `overview-dot--tone-${shown.tone}`}`} />
        <span className="fleet-overview__name-stack">
          <span className="fleet-overview__name-line">
            <span className="fleet-overview__name" title={head?.label ?? row.name}>{head?.label ?? row.name}</span>
            <OneShotMark row={row} />
            <PaidKeyMark row={row} />
          </span>
          {head === undefined ? null : (
            <span className="fleet-overview__sub">
              <span>{countNoun(head.lanes.length, "lane")}</span>
              {rollup === undefined ? null : <Rollup counts={rollup} />}
            </span>
          )}
        </span>
      </span>
      <span className="fleet-overview__cell" data-overview-cell="status">
        {shown.word.length === 0 ? null : (
          <span className={`fleet-overview__state fleet-overview__state--${shown.tone}`} data-status-word="" title={shown.title}>
            {shown.word}
            {shown.unsaid === null ? null : <span className="sr-only">{`: ${shown.unsaid}`}</span>}
            {shown.time.length === 0 ? null : (
              <>{" "}<span className={shown.stale ? "fleet-overview__time fleet-overview__time--stale" : "fleet-overview__time"}>{shown.time}</span></>
            )}
          </span>
        )}
        {shown.lanesText === "" ? null : <>{" "}<span className="fleet-overview__lanes-working" data-lanes-working="">{shown.lanesText}</span></>}
      </span>
      <span className="fleet-overview__cell fleet-overview__mono" data-overview-cell="harness" title={launchTitleForRow(row)}>{launch.harness}</span>
      <span className="fleet-overview__cell fleet-overview__mono" data-overview-cell="model" title={row.model}>{launch.model}</span>
      <span className="fleet-overview__cell fleet-overview__mono" data-overview-cell="effort">{launch.effort}</span>
      <span className={row.feed === "live" ? "fleet-overview__cell" : "fleet-overview__cell fleet-overview__cell--down"} data-overview-cell="computer" title={row.machine}>
        {context.feedFor(row.machine)?.machineName ?? row.machine}
      </span>
      <span className="fleet-overview__cell fleet-overview__mono fleet-overview__dim" data-overview-cell="directory" title={row.cwd}>
        {directoryText(row.cwd)}
      </span>
      <span className="fleet-overview__end">{needsYou ? <Chevron /> : null}</span>
      <LastLine row={row} status={status} context={context} />
    </>
  );
  const className = [
    "fleet-overview__row",
    head === undefined ? "" : "fleet-overview__row--head",
    row.feed === "live" ? "" : "fleet-overview__row--down",
  ].filter((part) => part.length > 0).join(" ");
  const data = {
    "data-lane-status": status,
    ...(head === undefined ? { "data-overview-lane": row.name } : { "data-overview-head": row.name }),
  };
  const line = opensAgent(row)
    ? <button className={className} type="button" {...data} onClick={() => context.open(row)}>{cells}</button>
    : <div className={className} {...data}>{cells}</div>;
  // The wrapper frames the row and its switch as one, so the line cannot read as the next agent's.
  return !showsSwitch(row) ? line : <div className="fleet-overview__switched">{line}<SwitchNote row={row} /></div>;
}

function LabelRow({ card }: { readonly card: OverviewCard }): React.JSX.Element {
  return (
    <div className="fleet-overview__row fleet-overview__row--label">
      <span className="fleet-overview__label-line">
        <span className="fleet-overview__label">{card.label}</span>
        <span className="fleet-overview__sub-count">{countNoun(card.lanes.length, "agent")}</span>
        <Rollup counts={card.rollup} />
      </span>
    </div>
  );
}

function CardView({
  card,
  targetKey,
  context,
  grouped = false,
}: {
  readonly card: OverviewCard;
  readonly targetKey: string | undefined;
  readonly context: RowContext;
  /** A named group's own heading stands for the "no orchestrator" label. */
  readonly grouped?: boolean;
}): React.JSX.Element {
  return (
    <section
      // A group's heading already names a card with no head, so it is no region of its own.
      aria-label={grouped && card.head === null ? undefined : card.label}
      className="fleet-overview__card"
      data-highlighted={card.key === targetKey}
      data-overview-anchor={card.anchor}
      data-overview-card={card.key}
    >
      {card.head === null ? (grouped ? null : <LabelRow card={card} />) : (
        <div className="fleet-overview__head-line">
          <AgentRowView row={card.head} head={{ label: card.label, lanes: card.descendantLanes }} rollup={card.rollup} context={context} />
          {context.renderNewLane === undefined || !opensAgent(card.head)
            ? null
            : <span className="fleet-overview__head-action">{context.renderNewLane(card.head)}</span>}
        </div>
      )}
      {card.lanes.length === 0 ? null : (
        <div className="fleet-overview__lanes">
          {card.lanes.map((lane) => <AgentRowView key={`${lane.machine}\u0000${lane.id}`} row={lane} context={context} />)}
        </div>
      )}
      {card.childGroups?.map((child) => <CardView key={child.key} card={child} targetKey={targetKey} context={context} />)}
    </section>
  );
}

function GroupView({
  group,
  targetKey,
  context,
}: {
  readonly group: OverviewGroup;
  readonly targetKey: string | undefined;
  readonly context: RowContext;
}): React.JSX.Element {
  return (
    <section aria-label={group.name} className="fleet-overview__group" data-overview-group={group.id}>
      <h2 className="fleet-overview__group-name">{group.name}</h2>
      {group.cards.length === 0 ? <p className="fleet-overview__group-empty">No agents</p> : null}
      {group.cards.map((card) => <CardView key={card.key} card={card} targetKey={targetKey} context={context} grouped />)}
    </section>
  );
}

const READER_INPUT = ["wheel", "touchmove", "pointerdown", "keydown"] as const;

/**
 * Scrolls to the named card. Until the groups are read they can still move it, so it scrolls again
 * when they arrive. The link is done once the reader has used the page, or the groups are read.
 */
function useScrollToCard(fragment: string, targetKey: string | undefined, groupsRead: boolean): void {
  const scrolledFor = useRef<string | null>(null);
  const settledFor = useRef<string | null>(null);
  useEffect(() => {
    if (fragment.length === 0 || settledFor.current === fragment) {
      return undefined;
    }
    if (targetKey !== undefined) {
      document.querySelector(`[data-overview-card="${CSS.escape(targetKey)}"]`)?.scrollIntoView({ block: "start" });
      scrolledFor.current = fragment;
    }
    const settle = (): void => { settledFor.current = fragment; };
    // A card never yet seen can still come with a late machine feed.
    if (groupsRead && scrolledFor.current === fragment) {
      settle();
      return undefined;
    }
    for (const type of READER_INPUT) window.addEventListener(type, settle, { capture: true, passive: true });
    return () => {
      for (const type of READER_INPUT) window.removeEventListener(type, settle, { capture: true });
    };
  }, [fragment, targetKey, groupsRead]);
}

/** The desktop home: every orchestrator as a card of lanes in aligned columns, across the full width. */
export function FleetOverview({
  canReadOutput,
  rows,
  machineFeeds,
  railGroups,
  fragment,
  onAgentSelect,
  onPreSessionSelect,
  notices,
  renderNewLane,
  empty,
}: FleetOverviewProps): React.JSX.Element {
  const board = overviewBoard(rows, railGroupsDocument(railGroups));
  const groupsStatus = railGroupsStatus(railGroups);
  const cards = [...board.groups.flatMap((group) => group.cards), ...board.ungrouped];
  const target = fragment.length === 0 ? undefined : overviewCardTree(cards).find((card) => card.anchor === fragment);
  useScrollToCard(fragment, target?.key, railGroups.read.kind !== "unreadable");
  const context: RowContext = {
    canReadOutput,
    renderNewLane,
    feedFor: (machine) => machineFeeds.find((machineFeed) => machineFeed.machine === machine),
    open: (row) => {
      if (row.sessionId !== null) {
        onAgentSelect(selectionForRow({ ...row, sessionId: row.sessionId }));
        return;
      }
      onPreSessionSelect(row);
    },
  };
  return (
    <div className="fleet-overview" data-fleet-overview="">
      {groupsStatus === null ? null : (
        <p className="fleet-overview__groups-status" role="status" data-rail-groups-status={groupsStatus}>
          {RAIL_GROUPS_STATUS_TEXT[groupsStatus]}
        </p>
      )}
      {notices}
      {rows.length === 0 ? empty : null}
      <div className="fleet-overview__board">
        <div aria-hidden="true" className="fleet-overview__columns">
          {COLUMNS.map(([key, label]) => <span key={key} data-overview-column={key}>{label}</span>)}
          <span />
        </div>
        {board.groups.map((group) => <GroupView key={group.id} group={group} targetKey={target?.key} context={context} />)}
        {board.ungrouped.map((card) => <CardView key={card.key} card={card} targetKey={target?.key} context={context} />)}
      </div>
    </div>
  );
}

