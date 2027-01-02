import type { CSSProperties } from "react";

import { OneShotMark } from "../../../shared/ui/OneShotMark.tsx";
import { PaidKeyMark } from "../../../shared/ui/PaidKeyMark.tsx";
import type { AgentRow, MachineFeed } from "../../../shared/fleet/model.ts";
import { selectionForRow, type AgentSelection } from "../../../shared/fleet/selection.ts";
import { GroupBox, GroupLanes } from "../components/GroupBox.tsx";
import { LastOutputLine } from "../components/LastOutputLine.tsx";
import { RailGroupNameField } from "../components/RailGroupNameField.tsx";
import { SwitchNote } from "../components/SwitchNote.tsx";
import { WAITING_ON_RUN_WORD } from "../railCardWords.ts";
import { showsSwitch } from "../switchWords.ts";
import { preSessionTarget } from "../preSessionTarget.ts";
import { groupHeaderName, stuckStartingText } from "../rowReadings.ts";
import { RAIL_GROUPS_STATUS_TEXT, railGroupsDocument, railGroupsStatus } from "../state/railGroupsStore.ts";
import type { RailGroupsControls } from "../state/useRailGroups.ts";
import {
  cardLaunch,
  cardStatus,
  dashboardLines,
  laneCountText,
  type DashboardBox,
  type DashboardCard,
  type DashboardLine,
  type OrchestratorBlock,
  type StandaloneBlock,
  needsYouTone,
} from "./dashboardModel.ts";
// The New group field and the restart notices are the rail's own, and their styles live with the rail.
import "../components/FleetRail.css";
import "../components/RailRowMenu.css";
import "./FleetDashboard.css";
import { RoleMark } from "../../../shared/ui/RoleMark.tsx";
import { markedRole, type MarkedRole } from "../../../shared/fleet/roleMarks.ts";

export interface FleetDashboardProps {
  readonly canReadOutput?: (row: AgentRow) => boolean;
  /** The fleet rows with machine feeds already applied, as the rail receives them. */
  readonly rows: readonly AgentRow[];
  readonly machineFeeds: readonly MachineFeed[];
  readonly railGroups: RailGroupsControls;
  /** Whether the New group name field is open. */
  readonly creatingGroup: boolean;
  readonly onCreatingGroupChange: (creating: boolean) => void;
  readonly onAgentSelect: (selection: AgentSelection) => void;
  readonly onPreSessionSelect: (row: AgentRow) => void;
  /** Shown above the boxes: notices that outlive a row, as the rail shows them under its header. */
  readonly notices?: React.ReactNode;
  /** Shown above the saved group boxes when the fleet has no agents. */
  readonly empty?: React.ReactNode;
  /** Shown after the boxes, where a phone, which has no rail, lists what the rail would. */
  readonly footer?: React.ReactNode;
  /** `list` puts every box on its own line with one card per line, for a phone. */
  readonly variant?: "board" | "list";
}

interface CardContext {
  readonly canReadOutput: ((row: AgentRow) => boolean) | undefined;
  readonly feedFor: (machine: string) => MachineFeed | undefined;
  readonly open: (row: AgentRow) => void;
  /** The board shows harness, model and effort beside the machine; the phone list shows the machine alone. */
  readonly launchValues: boolean;
}

/** A wide box lays cards on six columns: two waiting cards fill a line, three others fill one. */
const WIDE_COLUMNS = 6;

function opensAgent(row: AgentRow): boolean {
  return row.isParentStub !== true && (row.sessionId !== null || preSessionTarget(row) !== null);
}

function Chevron(): React.JSX.Element {
  return (
    <svg className="fleet-dashboard__chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

function Computer(): React.JSX.Element {
  return (
    <svg className="fleet-dashboard__computer" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4" y="5" width="16" height="11" rx="1" />
      <path d="M2 19h20" />
    </svg>
  );
}

function needsClass(base: string, card: DashboardCard): string {
  return card.needsYou === null ? base : `${base} ${base}--needs ${base}--${needsYouTone(card.needsYou)}`;
}

function StatusLine({ card, name, lanes, role }: {
  readonly card: DashboardCard;
  readonly name: string;
  readonly lanes?: readonly AgentRow[];
  readonly role?: MarkedRole | undefined;
}): React.JSX.Element {
  const status = cardStatus(card, lanes);
  const hasStatus = status.word.length > 0 || status.time.length > 0;
  return (
    <span className="fleet-dashboard__line">
      <span aria-hidden="true" className={`fleet-dashboard__dot fleet-dashboard__dot--${status.tone}`} />
      <span className="fleet-dashboard__name" title={name}>{name}</span>
      {/* Drawn before the name, read after it. */}
      {role === undefined ? null : <RoleMark role={role} />}
      <OneShotMark row={card.row} />
      <PaidKeyMark row={card.row} />
      {hasStatus ? (
        <span
          className={`fleet-dashboard__state fleet-dashboard__state--${status.tone}`}
          data-card-status=""
          title={status.word === WAITING_ON_RUN_WORD ? status.title : [status.title, status.time].filter(Boolean).join(" ")}
        >
          {status.word}
          {status.unsaid === null ? null : <span className="sr-only">{`: ${status.unsaid}`}</span>}
          {status.word.length > 0 && status.time.length > 0 ? " " : null}
          {status.time.length === 0 ? null : (
            <span className={status.stale ? "fleet-dashboard__time fleet-dashboard__time--stale" : "fleet-dashboard__time"}>
              {status.time}
            </span>
          )}
        </span>
      ) : null}
      {status.lanesText === "" ? null : <span className="fleet-dashboard__lanes-working" data-lanes-working="">{status.lanesText}</span>}
      {card.needsYou === null ? null : <Chevron />}
    </span>
  );
}

function LaunchLine({ card, context }: { readonly card: DashboardCard; readonly context: CardContext }): React.JSX.Element | null {
  const launch = cardLaunch(card);
  const parts = context.launchValues ? launch?.parts ?? [] : [];
  if (launch === null || (parts.length === 0 && launch.machine.length === 0)) {
    return null;
  }
  const machineName = context.feedFor(launch.machine)?.machineName ?? launch.machine;
  return (
    <span className="fleet-dashboard__launch" data-card-launch="">
      {parts.length === 0 ? null : (
        <span className="fleet-dashboard__launch-values" data-card-launch-values="" title={launch.title}>
          {parts.join(" \u00b7 ")}
        </span>
      )}
      {launch.machine.length === 0 ? null : (
        <span
          className={launch.machineStale ? "fleet-dashboard__machine fleet-dashboard__machine--stale" : "fleet-dashboard__machine"}
          data-card-machine=""
          title={machineName}
        >
          <Computer />
          <span className="fleet-dashboard__machine-name">{machineName}</span>
        </span>
      )}
    </span>
  );
}

/** A waiting card says so in its tone, where a resting card shows its last line. */
function SummaryLine({ card, context }: { readonly card: DashboardCard; readonly context: CardContext }): React.JSX.Element {
  const { row } = card;
  if (card.needsYou === null) {
    return <LastOutputLine row={row} machineFeed={context.feedFor(row.machine)} canRead={() => context.canReadOutput?.(row) ?? true} />;
  }
  return (
    <span className={`fleet-dashboard__waiting fleet-dashboard__waiting--${needsYouTone(card.needsYou)}`} data-card-waiting="">
      Waiting on you
    </span>
  );
}

function RoleLine({ laneCount }: { readonly laneCount: number }): React.JSX.Element | null {
  const lanes = laneCountText(laneCount);
  if (lanes.length === 0) {
    return null;
  }
  return (
    <span className="fleet-dashboard__role" data-head-role="">
      <span className="fleet-dashboard__role-lanes" data-head-lanes="">{lanes}</span>
    </span>
  );
}

function StuckLine({ card }: { readonly card: DashboardCard }): React.JSX.Element | null {
  return cardStatus(card).stuck
    ? <span className="fleet-dashboard__stuck" data-card-stuck="">{stuckStartingText}</span>
    : null;
}

/** A card with a switch is framed with it on its own line, so the line cannot read as the next agent's. */
function framed(row: AgentRow, card: React.JSX.Element): React.JSX.Element {
  return !showsSwitch(row) ? card : <div className="fleet-dashboard__switched">{card}<SwitchNote row={row} /></div>;
}

function AgentCard({
  card,
  context,
  span,
}: {
  readonly card: DashboardCard;
  readonly context: CardContext;
  readonly span: number;
}): React.JSX.Element {
  const { row } = card;
  const needs = card.needsYou !== null;
  const button = (
    <button
      className={needsClass("fleet-dashboard__card", card)}
      data-dashboard-card=""
      data-agent-id={row.id}
      data-agent-name={row.name}
      data-needs-you={needs ? card.needsYou?.kind : undefined}
      disabled={!opensAgent(row)}
      style={{ "--span": String(span) } as CSSProperties}
      type="button"
      onClick={() => context.open(row)}
    >
      <StatusLine card={card} name={row.name} role={markedRole(row.role)} />
      <SummaryLine card={card} context={context} />
      <StuckLine card={card} />
      <LaunchLine card={card} context={context} />
    </button>
  );
  return framed(row, button);
}

function HeadRow({
  head,
  lanes,
  context,
}: {
  readonly head: DashboardCard;
  readonly lanes: readonly DashboardCard[];
  readonly context: CardContext;
}): React.JSX.Element {
  const { row } = head;
  const content = (
    <>
      <StatusLine card={head} name={groupHeaderName(row)} lanes={lanes.map((lane) => lane.row)}
        role={row.isParentStub === true ? undefined : markedRole(row.role)} />
      <SummaryLine card={head} context={context} />
      <StuckLine card={head} />
      <LaunchLine card={head} context={context} />
      <RoleLine laneCount={lanes.length} />
    </>
  );
  const needs = head.needsYou !== null;
  const className = needsClass("fleet-dashboard__head", head);
  if (!opensAgent(row)) {
    return framed(row, <div className={className} data-agent-name={row.name}>{content}</div>);
  }
  return framed(row,
    <button
      className={className}
      data-dashboard-head=""
      data-agent-id={row.id}
      data-agent-name={row.name}
      data-needs-you={needs ? head.needsYou?.kind : undefined}
      type="button"
      onClick={() => context.open(row)}
    >
      {content}
    </button>,
  );
}

function CardGrid({
  cards,
  context,
  wide,
}: {
  readonly cards: readonly DashboardCard[];
  readonly context: CardContext;
  readonly wide: boolean;
}): React.JSX.Element | null {
  if (cards.length === 0) {
    return null;
  }
  const columns = wide ? WIDE_COLUMNS : cards.length;
  return (
    <div
      className={wide ? "fleet-dashboard__grid fleet-dashboard__grid--wide" : "fleet-dashboard__grid"}
      style={{ "--columns": String(columns) } as CSSProperties}
    >
      {cards.map((card) => (
        <AgentCard
          key={`${card.row.machine}\u0000${card.row.id}`}
          card={card}
          context={context}
          span={wide ? (card.needsYou === null ? 2 : 3) : 1}
        />
      ))}
    </div>
  );
}

function Lanes({ children }: { readonly children: React.ReactNode }): React.JSX.Element {
  return <GroupLanes className="fleet-dashboard__lanes">{children}</GroupLanes>;
}

function Label({ text }: { readonly text: string }): React.JSX.Element {
  return <div className="fleet-dashboard__head fleet-dashboard__head--label"><span className="fleet-dashboard__name">{text}</span></div>;
}

function OrchestratorContent({
  block,
  context,
  wide,
}: {
  readonly block: OrchestratorBlock;
  readonly context: CardContext;
  readonly wide: boolean;
}): React.JSX.Element {
  return (
    <>
      <HeadRow head={block.head} lanes={block.descendantLanes} context={context} />
      <Lanes><CardGrid cards={block.cards} context={context} wide={wide} /></Lanes>
      {block.childGroups?.map((child) => <NamedBlock key={child.key} block={child} context={context} />)}
    </>
  );
}

function NamedBlock({
  block,
  context,
}: {
  readonly block: OrchestratorBlock | StandaloneBlock;
  readonly context: CardContext;
}): React.JSX.Element {
  return block.kind === "orchestrator"
    ? <div className="fleet-dashboard__block"><OrchestratorContent block={block} context={context} wide /></div>
    : <Lanes><CardGrid cards={block.cards} context={context} wide /></Lanes>;
}

function Box({ box, context, wide }: { readonly box: DashboardBox; readonly context: CardContext; readonly wide: boolean }): React.JSX.Element {
  if (box.kind === "orchestrator") {
    return (
      <GroupBox className="fleet-dashboard__box" label={groupHeaderName(box.head.row)} data-dashboard-box={box.key}>
        <OrchestratorContent block={box} context={context} wide={wide} />
      </GroupBox>
    );
  }
  if (box.kind === "standalone") {
    return (
      <GroupBox className="fleet-dashboard__box" label={box.label} data-dashboard-box={box.key}>
        <Label text={box.label} />
        <Lanes><CardGrid cards={box.cards} context={context} wide /></Lanes>
      </GroupBox>
    );
  }
  return (
    <GroupBox className="fleet-dashboard__box" label={box.label} data-dashboard-box={box.key}>
      <Label text={box.label} />
      {box.blocks.map((block) => <NamedBlock key={block.key} block={block} context={context} />)}
    </GroupBox>
  );
}

function boxLaneWeight(box: DashboardBox): number {
  return box.kind === "orchestrator" ? Math.max(1, box.cards.length) : 1;
}

function Line({ line, context }: { readonly line: DashboardLine; readonly context: CardContext }): React.JSX.Element {
  if (line.length === 1) {
    return <div className="fleet-dashboard__row"><Box box={line[0]} context={context} wide /></div>;
  }
  const [first, second] = line;
  const columns = `minmax(0, ${String(boxLaneWeight(first))}fr) minmax(0, ${String(boxLaneWeight(second))}fr)`;
  return (
    <div className="fleet-dashboard__row fleet-dashboard__row--pair" style={{ "--pair-columns": columns } as CSSProperties}>
      <Box box={first} context={context} wide={false} />
      <Box box={second} context={context} wide={false} />
    </div>
  );
}

/** The inner screen's home: every agent as a card, grouped the way the rail groups them. */
export function FleetDashboard({
  canReadOutput,
  rows,
  machineFeeds,
  railGroups,
  creatingGroup,
  onCreatingGroupChange,
  onAgentSelect,
  onPreSessionSelect,
  notices,
  empty,
  footer,
  variant = "board",
}: FleetDashboardProps): React.JSX.Element {
  const groupsStatus = railGroupsStatus(railGroups.snapshot);
  const boardLines = dashboardLines(rows, machineFeeds, railGroupsDocument(railGroups.snapshot));
  const lines: readonly DashboardLine[] = variant === "list" ? boardLines.flatMap((line) => line.map((box) => [box] as const)) : boardLines;
  const context: CardContext = {
    canReadOutput,
    feedFor: (machine) => machineFeeds.find((machineFeed) => machineFeed.machine === machine),
    open: (row) => {
      if (row.sessionId !== null) {
        onAgentSelect(selectionForRow({ ...row, sessionId: row.sessionId }));
        return;
      }
      onPreSessionSelect(row);
    },
    launchValues: variant === "board",
  };

  return (
    <div className={variant === "list" ? "fleet-dashboard fleet-dashboard--list" : "fleet-dashboard"} data-fleet-dashboard={variant}>
      <div className="fleet-dashboard__board">
        {groupsStatus === null ? null : (
          <p className="fleet-dashboard__groups-status" role="status" data-rail-groups-status={groupsStatus}>
            {RAIL_GROUPS_STATUS_TEXT[groupsStatus]}
          </p>
        )}
        {notices}
        {rows.length === 0 ? empty : null}
        {creatingGroup ? (
          <div className="group-box fleet-dashboard__new-group">
            <RailGroupNameField
              initialName=""
              held={!railGroups.snapshot.writable}
              onCancel={() => onCreatingGroupChange(false)}
              onSubmit={(name) => {
                onCreatingGroupChange(false);
                void railGroups.apply({ kind: "create", groupId: crypto.randomUUID(), name });
              }}
            />
          </div>
        ) : null}
        {lines.map((line) => <Line key={line.map((box) => box.key).join("\u0000")} line={line} context={context} />)}
        {footer}
      </div>
    </div>
  );
}
