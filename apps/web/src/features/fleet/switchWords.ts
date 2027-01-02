import { AGENT_SWITCH_REFUSALS, SWITCH_ASKS_ABOUT_BACKGROUND_WORK, type AgentSwitchReason } from "@cairn/contract";

import type { AgentRow, RowSwitch } from "../../shared/fleet/model.ts";

export type SwitchStartState = { readonly kind: "idle" } | { readonly kind: "starting"; readonly switchId: string };
export type SwitchStartEvent = { readonly kind: "starting" | "settled"; readonly switchId: string };

/** The machine's own words that may reach a row, and how a person reads them. */
const DETAIL_WORDS: ReadonlyMap<string, string> = new Map([
  ["Pane busy", "terminal busy"],
  [AGENT_SWITCH_REFUSALS.otherSpeed, "Codex started at another speed"],
  ["Prompt not proved", "terminal not ready, start it in a new pane"],
  ["Pane taken", "terminal in use"],
  ["another session", "terminal in use"],
  ["Pane unread", "terminal unread"],
  ["Terminal changed", "terminal changed"],
  ["no pane", "pane gone"],
  ["held by two panes", "open in two terminals"],
  ["Conversation open elsewhere", "open elsewhere"],
  ["folder gone", "folder gone"],
  ["another folder", "terminal in another folder"],
  ["bypass not allowed", "bypass not allowed"],
  ["pinned profile", "pinned profile"],
  ["no login route", "not signed in"],
  ["paid key", "paid key unavailable"],
  ["waiting for you", "waiting for you"],
  ["no saved conversation for its folder", "no saved conversation"],
  ["no name or settings recorded", "no saved settings"],
]);

/** A detail this page does not know, for the line's tooltip only. */
export const switchTooltip = ({ reason, detail }: RowSwitch): string | undefined =>
  reason === "start-refused" && detail !== undefined && !DETAIL_WORDS.has(detail) ? detail : undefined;

function reasonWords(reason: AgentSwitchReason | undefined, detail: string | undefined): string | undefined {
  switch (reason) {
    case "not-stopped": return "the agent did not stop";
    case "conversation-changed": return "conversation changed";
    case "no-home-pane": return "pane gone";
    case "start-unconfirmed": return "start not confirmed";
    case "start-refused": return DETAIL_WORDS.get(detail ?? "") ?? "start refused";
    case "other-process": return "open elsewhere";
    case "other-mode": return "running in another mode";
    case "other-model": return "running another model";
    case "mode-unread": return "mode unread";
    case "cancelled":
    case undefined: return undefined;
  }
}

function switchVerbs({ permissionMode, forRole, codexSpeed, launch }: RowSwitch): readonly [string, string] {
  if (launch !== undefined) {
    const targetModel = launch.next === "from" && launch.from !== undefined ? launch.from.model : launch.to.model;
    return [`Switching to ${targetModel}`, "switched"];
  }
  return forRole === true || codexSpeed !== undefined ? ["Restarting", "restarted"] : [`Switching to ${permissionMode}`, "switched"];
}

/**
 * The line about a saved switch and whether Start goes with it, so that the two cannot differ.
 * Nothing once it is done or cancelled. `running` is true where an agent is on the row.
 */
export function switchReading(saved: RowSwitch,
  { running = false, paneGone = false }: Readonly<{ running?: boolean; paneGone?: boolean }> = {}):
  Readonly<{ line: string; start: boolean }> | undefined {
  const { state, reason, detail } = saved;
  const still = (line: string) => ({ line, start: false });
  const [going, done] = switchVerbs(saved);
  if (state === "switched") return undefined;
  if (state === "waiting" && detail === SWITCH_ASKS_ABOUT_BACKGROUND_WORK) return still("Claude is asking in the terminal");
  if ((state === "waiting" || state === "starting") && detail === AGENT_SWITCH_REFUSALS.geminiElsewhere) return still(AGENT_SWITCH_REFUSALS.geminiElsewhere);
  if (state === "waiting" || state === "starting") return still(going);
  const why = reasonWords(paneGone && state === "stopped" ? "no-home-pane" : reason, detail);
  if (state === "closed") {
    if (why === undefined) return undefined;
    return still(reason === "conversation-changed" ? "Conversation changed" : `Not ${done}: ${why}`);
  }
  // The machine gives mode-unread only after it found a process on the conversation.
  if (reason === "mode-unread") return still("Running, mode unread");
  if (running) return still(`Running, not ${done}`);
  const gone = paneGone || reason === "no-home-pane";
  // An unconfirmed start may have worked, so the words claim neither way.
  if (reason === "start-unconfirmed" && !gone) return { line: "Start not confirmed", start: true };
  return { line: why === undefined ? "Did not come back" : `Did not come back: ${why}`, start: !gone };
}

/**
 * Whether a row shows its switch itself. A row with no session has no running agent, so its switch is
 * left to the not-back list, which offers Start.
 */
export const showsSwitch = ({ agentSwitch, sessionId }: Pick<AgentRow, "agentSwitch" | "sessionId">): boolean =>
  sessionId !== null && agentSwitch !== undefined && switchReading(agentSwitch) !== undefined;

/** An agent away for its switch is kept on its row but is not running, so its switch offers Start. */
export const runsOnRow = ({ away }: Pick<AgentRow, "away">): boolean => away !== true;

/** A switch that can still take effect, or still waits for the person. */
export const isOpenSwitch = (saved: RowSwitch | undefined): boolean =>
  saved !== undefined && saved.state !== "closed" && saved.state !== "switched";

export function showsCodexSpeed({ agentKind, agentSwitch, codexSpeed, paidKey, paidRecord }:
  Pick<AgentRow, "agentKind" | "agentSwitch" | "codexSpeed" | "paidKey" | "paidRecord">): boolean {
  return agentKind === "codex" && paidKey === undefined && paidRecord === undefined
    && (codexSpeed !== undefined || (agentSwitch?.codexSpeed !== undefined && isOpenSwitch(agentSwitch)));
}

/** What a switch ends besides the turn, said before the click. */
export function restartCosts({ agentKind, assignment }: Pick<AgentRow, "agentKind" | "assignment">): string[] {
  if (agentKind !== "claude" && agentKind !== "gemini" && agentKind !== "muse" && agentKind !== "codex") return [];
  const costs = ["Background commands and scheduled tasks will stop."];
  // Only Claude's question is declined; a Gemini one refuses the switch.
  return agentKind === "claude" && (assignment === "question" || assignment === "blocked") ? [...costs, "The open question will be declined"] : costs;
}
