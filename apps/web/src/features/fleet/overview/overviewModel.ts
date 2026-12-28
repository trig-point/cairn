import { waitsOnYou } from "../../../shared/fleet/derive.ts";
import type { AgentRow, MachineFeed } from "../../../shared/fleet/model.ts";
import { isInReview, statusWord } from "../../../shared/fleet/statusWord.ts";
import type { RailGroupsDocument } from "../railGroups.ts";
import { placeRailGroups, type RailUnit } from "../railGroupsPlacement.ts";
import type { AgentGroup } from "../types.ts";
import { groupAgents } from "../rollup.ts";
import { groupHeaderName, NO_ORCHESTRATOR_LABEL } from "../rowReadings.ts";

/**
 * What a lane is doing, in the order the overview lists lanes: the ones waiting on the operator first.
 */
export type LaneStatus = "question" | "blocked" | "unknown" | "working" | "idle";

const LANE_STATUS_ORDER: readonly LaneStatus[] = ["question", "blocked", "unknown", "working", "idle"];

/** The app bar's four counts. Every visible agent lands in exactly one; Needs you holds the ones the strip lists. */
export interface StatusCounts {
  readonly needsYou: number;
  readonly working: number;
  readonly idle: number;
  readonly unknown: number;
}

/** A card's lane counts, with the waiting kinds kept apart because they take different colours. */
export type LaneStatusCounts = Readonly<Record<LaneStatus, number>>;

/** One card on the overview: an orchestrator with its lanes, or the agents with no orchestrator. */
export interface OverviewCard {
  readonly kind: "orchestrator" | "standalone";
  readonly key: string;
  readonly label: string;
  /** Where the home page's fragment points at this card; see `overviewAnchor`. */
  readonly anchor: string;
  /** The orchestrator's own row; null on the card for agents with no orchestrator. */
  readonly head: AgentRow | null;
  readonly lanes: readonly AgentRow[];
  readonly descendantLanes: readonly AgentRow[];
  readonly rollup: LaneStatusCounts;
  readonly childGroups?: readonly OverviewCard[];
}

const NO_ORCHESTRATOR_ANCHOR = "no-orchestrator";

// The router decodes a fragment except %25 and %5C, so a percent sign would read back differently.
// Writing "%" as "~" (after "~" itself is escaped) keeps the anchor in characters nothing rewrites.
// A lone surrogate makes encodeURIComponent throw, so the name is made well-formed first.
function anchorPart(text: string): string {
  return encodeURIComponent(text.toWellFormed()).replaceAll("~", "%7E").replaceAll("%", "~");
}

/** An orchestrator card's fragment, its name and machine: compared as it arrives, never decoded. */
function overviewAnchor(orchestrator: Pick<AgentRow, "name" | "machine">): string {
  return `${anchorPart(orchestrator.name)}@${anchorPart(orchestrator.machine)}`;
}

/** Waiting on you exactly when the strip lists the row; otherwise read through the status word it shows. */
export function laneStatus(row: AgentRow): LaneStatus {
  if (waitsOnYou(row)) {
    return row.assignment;
  }
  switch (statusWord(row).word) {
    case "working":
    case "background":
    case "running":
      return "working";
    case "idle":
    case "starting":
      return "idle";
    default:
      // "In review #N" is an idle lane with a label.
      return isInReview(row) ? "idle" : "unknown";
  }
}

function visibleRows(rows: readonly AgentRow[]): AgentRow[] {
  return rows.filter((row) => row.isParentStub !== true);
}

function laneStatusCounts(rows: readonly AgentRow[]): LaneStatusCounts {
  const counts = { question: 0, blocked: 0, unknown: 0, working: 0, idle: 0 };
  for (const row of visibleRows(rows)) {
    counts[laneStatus(row)] += 1;
  }
  return counts;
}

export function fleetStatusCounts(rows: readonly AgentRow[]): StatusCounts {
  const counts = laneStatusCounts(rows);
  return {
    needsYou: counts.question + counts.blocked,
    working: counts.working,
    idle: counts.idle,
    unknown: counts.unknown,
  };
}

function lanesByStatus(lanes: readonly AgentRow[]): AgentRow[] {
  return LANE_STATUS_ORDER.flatMap((status) => lanes.filter((lane) => laneStatus(lane) === status));
}

// Two cards can name one orchestrator on one machine (two missing parents with one label), so a card
// whose anchor is taken adds its key; "@" is escaped inside each part, so that can never collide.
function uniqueAnchorAssigner(): (card: OverviewCard) => OverviewCard {
  const taken = new Set<string>();
  const assign = (card: OverviewCard): OverviewCard => {
    const anchor = taken.has(card.anchor) ? `${card.anchor}@${anchorPart(card.key)}` : card.anchor;
    taken.add(anchor);
    if (card.childGroups !== undefined) return { ...card, anchor, childGroups: card.childGroups.map(assign) };
    return anchor === card.anchor ? card : { ...card, anchor };
  };
  return assign;
}

function toOverviewCard(group: AgentGroup): OverviewCard {
  const lanes = lanesByStatus(visibleRows(group.lanes));
  if (group.orchestrator === null) {
    return standaloneCard(group.id, NO_ORCHESTRATOR_ANCHOR, lanes);
  }
  const childGroups = group.childGroups?.map(toOverviewCard);
  const descendantLanes = [...lanes, ...(childGroups ?? []).flatMap((child) => child.descendantLanes)];
  return {
    kind: "orchestrator",
    key: group.id,
    label: groupHeaderName(group.orchestrator),
    anchor: overviewAnchor(group.orchestrator),
    head: group.orchestrator,
    lanes,
    descendantLanes,
    rollup: laneStatusCounts(descendantLanes),
    ...(childGroups === undefined ? {} : { childGroups }),
  };
}

function standaloneCard(key: string, anchor: string, lanes: readonly AgentRow[]): OverviewCard {
  return { kind: "standalone", key, label: NO_ORCHESTRATOR_LABEL, anchor, head: null, lanes, descendantLanes: lanes, rollup: laneStatusCounts(lanes) };
}

// Agents with no orchestrator that sit next to each other in a group share one card, in the group's own order.
function namedGroupCards(groupId: string, units: readonly RailUnit[]): OverviewCard[] {
  const cards: OverviewCard[] = [];
  let run: AgentRow[] = [];
  const flush = (): void => {
    const [first] = run;
    if (first !== undefined) {
      const key = `named-${groupId}:${first.machine}\u0000${first.id}`;
      cards.push(standaloneCard(key, `${NO_ORCHESTRATOR_ANCHOR}@${anchorPart(groupId)}`, run));
      run = [];
    }
  };
  for (const unit of units) {
    if (unit.kind === "standalone") {
      run.push(...visibleRows([unit.row]));
    } else {
      flush();
      cards.push(toOverviewCard(unit.group));
    }
  }
  flush();
  return cards;
}

/** One of the rail's named groups with the cards it holds. */
export interface OverviewGroup {
  readonly id: string;
  readonly name: string;
  readonly cards: readonly OverviewCard[];
}

export interface OverviewBoard {
  readonly groups: readonly OverviewGroup[];
  /** The cards in no named group, with the agents that have no orchestrator last. */
  readonly ungrouped: readonly OverviewCard[];
}

/** The overview's cards, placed in the rail's named groups and order. */
export function overviewBoard(rows: readonly AgentRow[], railGroups: RailGroupsDocument | null): OverviewBoard {
  const placement = placeRailGroups(groupAgents([...rows], true), railGroups);
  const assign = uniqueAnchorAssigner();
  return {
    groups: placement.named.map(({ group, units }) => ({ id: group.id, name: group.name, cards: namedGroupCards(group.id, units).map(assign) })),
    ungrouped: placement.ungrouped.map(toOverviewCard).map(assign),
  };
}

/** Every top-level card of the board, in the order the page draws them. */
export function overviewCards(rows: readonly AgentRow[], railGroups: RailGroupsDocument | null = null): OverviewCard[] {
  const board = overviewBoard(rows, railGroups);
  return [...board.groups.flatMap((group) => group.cards), ...board.ungrouped];
}

export function overviewCardTree(cards: readonly OverviewCard[]): OverviewCard[] {
  return cards.flatMap((card) => [card, ...overviewCardTree(card.childGroups ?? [])]);
}

function sameAgent(left: AgentRow, right: AgentRow): boolean {
  return left.machine === right.machine && left.id === right.id;
}

/**
 * The anchor of the card that shows this agent: its own card for an orchestrator, its orchestrator's
 * for a lane. `asHead` asks only for a card the agent heads that has lanes. Null when none does.
 */
export function overviewCardAnchor(
  rows: readonly AgentRow[],
  agent: AgentRow,
  { asHead = false, railGroups = null }: { readonly asHead?: boolean; readonly railGroups?: RailGroupsDocument | null } = {},
): string | null {
  const card = overviewCardTree(overviewCards(rows, railGroups)).find((candidate) => (
    candidate.head !== null && sameAgent(candidate.head, agent)
      ? !asHead || candidate.descendantLanes.length > 0
      : !asHead && candidate.lanes.some((lane) => sameAgent(lane, agent))
  ));
  return card?.anchor ?? null;
}

const DIRECTORY_WHOLE_LENGTH = 20;
const DIRECTORY_TAIL_LENGTH = 24;

/** A working directory short enough for its column: whole when short, else its last two folders, else its last. */
export function directoryText(cwd: string | undefined): string {
  if (cwd === undefined || cwd.length === 0) {
    return "-";
  }
  if (cwd.length <= DIRECTORY_WHOLE_LENGTH) {
    return cwd;
  }
  const folders = cwd.split("/").filter((folder) => folder.length > 0);
  const lastTwo = `…/${folders.slice(-2).join("/")}`;
  return lastTwo.length <= DIRECTORY_TAIL_LENGTH ? lastTwo : `…/${folders.at(-1) ?? ""}`;
}

/** How many agents each machine runs, in the feed order the machine strip draws. */
export function machineAgentCounts(rows: readonly AgentRow[], feeds: readonly MachineFeed[]): Map<string, number> {
  const counts = new Map<string, number>(feeds.map((feed) => [feed.machine, 0]));
  for (const row of visibleRows(rows)) {
    counts.set(row.machine, (counts.get(row.machine) ?? 0) + 1);
  }
  return counts;
}
