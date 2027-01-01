import { UNRECORDED_LAUNCH_VALUE } from "@cairn/contract";
import { WAITING_FOR_BATCH_WORD } from "@cairn/contract/tracked-work";

import { formatQuietAge, formatQuietAgeOrBlank } from "../../../shared/chromeFormat.ts";
import { needsYouItems } from "../../../shared/fleet/derive.ts";
import { launchPartsForRow, launchSourceText } from "../../../shared/fleet/launchText.ts";
import type { AgentRow, MachineFeed, NeedsYouItem } from "../../../shared/fleet/model.ts";
import type { StatusTone } from "../../../shared/fleet/statusWord.ts";
import { agentWord, unsaidText } from "../railCardWords.ts";
import type { RailGroupsDocument } from "../railGroups.ts";
import { placeRailGroups, type RailUnit } from "../railGroupsPlacement.ts";
import { groupAgents, workingLanesStatus } from "../rollup.ts";
import type { AgentGroup } from "../types.ts";
import { feedAsOfText, NO_ORCHESTRATOR_LABEL } from "../rowReadings.ts";
import { isReadyWithoutSession, isRunningWithoutSession, isStartingAgentStuck, startingAgeText } from "../startingAge.ts";

export interface CardStatus {
  /** Empty for a stand-in parent, whose status the rail leaves blank too. */
  readonly word: string;
  readonly tone: StatusTone;
  /** The word's hover. */
  readonly title: string;
  /** What a screen reader hears beside the word, or null. */
  readonly unsaid: string | null;
  /** "N lanes working" beside an orchestrator that is at rest; otherwise empty. */
  readonly lanesText: string;
  /** How long the agent has been in that state, or the time its feed stopped; empty when unknown. */
  readonly time: string;
  readonly stale: boolean;
  /** Set on a starting agent that has had no terminal for too long. */
  readonly stuck: boolean;
}

/** One agent on the board, with the Needs you item it raises, if any. */
export interface DashboardCard {
  readonly row: AgentRow;
  readonly needsYou: NeedsYouItem | null;
}

/** An orchestrator and its lanes, waiting lanes first. */
export interface OrchestratorBlock {
  readonly kind: "orchestrator";
  readonly key: string;
  readonly head: DashboardCard;
  readonly cards: readonly DashboardCard[];
  readonly childGroups?: readonly OrchestratorBlock[];
  readonly descendantLanes: readonly DashboardCard[];
}

/** Agents with no orchestrator, shown together. */
export interface StandaloneBlock {
  readonly kind: "standalone";
  readonly key: string;
  readonly cards: readonly DashboardCard[];
}

export type DashboardBox =
  | OrchestratorBlock
  | (StandaloneBlock & { readonly label: string })
  | { readonly kind: "named"; readonly key: string; readonly label: string; readonly blocks: readonly (OrchestratorBlock | StandaloneBlock)[] };

/** One line of the board: a box across the full width, or two small boxes side by side. */
export type DashboardLine = readonly [DashboardBox] | readonly [OrchestratorBlock, OrchestratorBlock];

/** A box with this many lanes or fewer can share its line with another. */
const SMALL_GROUP_LANES = 2;

/**
 * The Needs you item a row raises, computed by the same derivation as the strip, so a card and the
 * strip never disagree about who is waiting.
 */
function needsYouItemFor(row: AgentRow, feeds: readonly MachineFeed[]): NeedsYouItem | null {
  const [item] = needsYouItems({
    agents: [row],
    feeds: [...feeds],
    departures: [],
    transport: { state: "live", since: null, reason: null },
  });
  return item ?? null;
}

/** The time beside the word, in the rail's order: the starting age, then a stopped feed, then the age. */
function activityTime(row: AgentRow): { time: string; stale: boolean } {
  if (row.liveness === "starting") {
    const seconds = row.startingSeconds;
    if (isRunningWithoutSession(row) || isReadyWithoutSession(row) || seconds === null || seconds === undefined) {
      return { time: startingAgeText(row), stale: false };
    }
    return { time: formatQuietAge(seconds), stale: false };
  }
  if (row.feed !== "live") {
    return { time: feedAsOfText(row.asOf), stale: true };
  }
  return { time: formatQuietAgeOrBlank(row.quietSeconds), stale: false };
}

/**
 * The status word and time a card shows, in the rail's words. `lanes` is given only for the head of
 * a card, which then speaks of itself.
 */
export function cardStatus(card: DashboardCard, lanes?: readonly AgentRow[]): CardStatus {
  const { row } = card;
  if (row.isParentStub === true) {
    return { word: "", tone: "ink-3", title: "", unsaid: null, lanesText: "", time: "", stale: false, stuck: false };
  }
  const status = agentWord(row, lanes !== undefined);
  const lanesText = workingLanesStatus(row, lanes ?? [])?.word ?? "";
  const { word, tone, title } = status;
  // A pull request and working lanes take no age, which leaves the name its room on a phone.
  const activity = status.run !== undefined ? { time: status.run.age, stale: false }
    : lanesText !== "" || word === "in PR" || word === WAITING_FOR_BATCH_WORD ? { time: "", stale: false }
    : activityTime(row);
  return { word, tone, title, unsaid: unsaidText(status, true), lanesText, ...activity, stuck: isStartingAgentStuck(row) };
}

/** How a board card was launched and where it runs; a value the row does not carry is left out. */
export interface CardLaunch {
  /** Harness, model and effort in their short forms, in that order, recorded values only. */
  readonly parts: readonly string[];
  /** The full recorded values and where they came from, for the hover text; empty when none are recorded. */
  readonly title: string;
  /** Empty when the row names no machine. */
  readonly machine: string;
  /** The machine's feed has stopped, so what the card says about it may be out of date. */
  readonly machineStale: boolean;
}

function isRecorded(value: string | undefined): boolean {
  return value !== undefined && value.length > 0 && value !== UNRECORDED_LAUNCH_VALUE;
}

/** Null for a stand-in parent, whose machine is already its name and which was never launched. */
export function cardLaunch(card: DashboardCard): CardLaunch | null {
  const { row } = card;
  if (row.isParentStub === true) {
    return null;
  }
  const short = launchPartsForRow(row);
  const recorded: readonly (readonly [string | undefined, string])[] = [
    [row.harness ?? row.agentKind, short.harness],
    [row.model, short.model],
    [row.effort, short.effort],
  ];
  const present = recorded.filter(([value]) => isRecorded(value));
  const full = present.map(([value]) => value as string).join(" \u00b7 ");
  const source = launchSourceText(row);
  return {
    parts: present.map(([, text]) => text),
    title: full.length === 0 || source === undefined ? full : `${full} (${source})`,
    machine: row.machine,
    machineStale: row.feed !== "live",
  };
}

/** Blank at zero: an orchestrator with no lanes left shows no count, as the rail shows none. */
export function laneCountText(count: number): string {
  if (count === 0) {
    return "";
  }
  return count === 1 ? "1 lane" : `${String(count)} lanes`;
}

function blocksOf(box: DashboardBox | StandaloneBlock): readonly (OrchestratorBlock | StandaloneBlock)[] {
  if (box.kind === "named") return box.blocks.flatMap(blocksOf);
  if (box.kind === "standalone") return [box];
  return [box, ...(box.childGroups ?? []).flatMap(blocksOf)];
}

/**
 * The page heading counts each group head and each independent agent shown on the board.
 */
export function fleetScopeText(lines: readonly DashboardLine[]): string {
  const blocks = lines.flatMap((line) => line.flatMap(blocksOf));
  let directors = 0;
  let orchestrators = 0;
  let independents = 0;
  for (const block of blocks) {
    if (block.kind === "standalone") independents += block.cards.length;
    else if (block.head.row.role === "director") directors++;
    else orchestrators++;
  }
  const parts = [
    directors === 0 ? "" : `${String(directors)} ${directors === 1 ? "director" : "directors"}`,
    orchestrators === 0 ? "" : `${String(orchestrators)} ${orchestrators === 1 ? "orchestrator" : "orchestrators"}`,
    independents === 0 ? "" : `${String(independents)} independent`,
  ];
  return parts.filter((part) => part.length > 0).join(" · ");
}

/** A question waits on an answer and reads yellow; a block or an unread state reads red. */
export function needsYouTone(item: NeedsYouItem): Extract<StatusTone, "caution" | "needs-human"> {
  return item.kind === "question" ? "caution" : "needs-human";
}

function cardsWaitingFirst(rows: readonly AgentRow[], feeds: readonly MachineFeed[]): DashboardCard[] {
  const cards = rows.map((row) => ({ row, needsYou: needsYouItemFor(row, feeds) }));
  return [...cards.filter((card) => card.needsYou !== null), ...cards.filter((card) => card.needsYou === null)];
}

function rowKey(row: AgentRow): string {
  return `${row.machine}\u0000${row.id}`;
}

function orchestratorBlock(group: AgentGroup, feeds: readonly MachineFeed[]): OrchestratorBlock | undefined {
  const head = group.orchestrator;
  if (head === null) return undefined;
  const childGroups = group.childGroups?.flatMap((child) => orchestratorBlock(child, feeds) ?? []);
  const cards = cardsWaitingFirst(group.lanes, feeds);
  return {
    kind: "orchestrator",
    key: group.id,
    head: { row: head, needsYou: needsYouItemFor(head, feeds) },
    cards,
    descendantLanes: [...cards, ...(childGroups ?? []).flatMap((child) => child.descendantLanes)],
    ...(childGroups === undefined ? {} : { childGroups }),
  };
}

function blocksFromUnits(units: readonly RailUnit[], feeds: readonly MachineFeed[]): (OrchestratorBlock | StandaloneBlock)[] {
  const blocks: (OrchestratorBlock | StandaloneBlock)[] = [];
  let standalone: AgentRow[] = [];
  const flushStandalone = (): void => {
    if (standalone.length > 0) {
      blocks.push({ kind: "standalone", key: `standalone-${rowKey(standalone[0] as AgentRow)}`, cards: cardsWaitingFirst(standalone, feeds) });
      standalone = [];
    }
  };
  for (const unit of units) {
    if (unit.kind === "standalone") {
      standalone.push(unit.row);
      continue;
    }
    const block = orchestratorBlock(unit.group, feeds);
    if (block === undefined) {
      standalone.push(...unit.group.lanes);
    } else {
      flushStandalone();
      blocks.push(block);
    }
  }
  flushStandalone();
  return blocks;
}

function isSmall(box: DashboardBox): box is OrchestratorBlock {
  return box.kind === "orchestrator" && box.childGroups === undefined && box.cards.length <= SMALL_GROUP_LANES;
}

/**
 * The board, grouped the way the rail groups it: the operator's named groups first, then each
 * orchestrator with its lanes, then the agents with no orchestrator. Two small orchestrator boxes
 * in a row share a line.
 */
export function dashboardLines(
  rows: readonly AgentRow[],
  feeds: readonly MachineFeed[],
  railGroups: RailGroupsDocument | null,
): DashboardLine[] {
  const placement = placeRailGroups(groupAgents([...rows], true), railGroups);
  const boxes: DashboardBox[] = placement.named.map((placed) => ({
    kind: "named",
    key: `named-${placed.group.id}`,
    label: placed.group.name,
    blocks: blocksFromUnits(placed.units, feeds),
  }));
  for (const group of placement.ungrouped) {
    boxes.push(orchestratorBlock(group, feeds)
      ?? { kind: "standalone", key: group.id, label: NO_ORCHESTRATOR_LABEL, cards: cardsWaitingFirst(group.lanes, feeds) });
  }

  const lines: DashboardLine[] = [];
  for (let index = 0; index < boxes.length; index += 1) {
    const box = boxes[index] as DashboardBox;
    const next = boxes[index + 1];
    if (isSmall(box) && next !== undefined && isSmall(next)) {
      lines.push([box, next]);
      index += 1;
      continue;
    }
    lines.push([box]);
  }
  return lines;
}
