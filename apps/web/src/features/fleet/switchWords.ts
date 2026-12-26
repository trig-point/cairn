import type { AgentSwitchReason } from "@cairn/contract";

import type { AgentRow, RowSwitch } from "../../shared/fleet/model.ts";

/** The machine's own words that may reach a row, and how a person reads them. */
const DETAIL_WORDS: ReadonlyMap<string, string> = new Map([
  ["Pane busy", "terminal busy"],
  ["Prompt not proved", "terminal not ready"],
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
    case "mode-unread": return "mode unread";
    case "cancelled":
    case undefined: return undefined;
  }
}

/** The row's one line about a saved switch, or nothing once it is done or cancelled. */
export function switchLine({ state, permissionMode, reason, detail }: RowSwitch, paneGone = false): string | undefined {
  if (state === "switched") return undefined;
  if (state === "waiting" || state === "starting") return `Switching to ${permissionMode}`;
  const why = reasonWords(paneGone && state === "stopped" ? "no-home-pane" : reason, detail);
  if (state === "stopped") return why === undefined ? "Did not come back" : `Did not come back: ${why}`;
  if (why === undefined) return undefined;
  return reason === "conversation-changed" ? "Conversation changed" : `Not switched: ${why}`;
}

/** Whether a row has a switch line to show, and so anything to frame. */
export const showsSwitch = ({ agentSwitch }: Pick<AgentRow, "agentSwitch">): boolean =>
  agentSwitch !== undefined && switchLine(agentSwitch) !== undefined;

/** A switch that can still take effect, or still waits for the person. */
export const isOpenSwitch = (saved: RowSwitch | undefined): boolean =>
  saved !== undefined && saved.state !== "closed" && saved.state !== "switched";

/** What a switch ends besides the turn, said before the click. */
export function restartCosts({ agentKind, background, assignment }: Pick<AgentRow, "agentKind" | "background" | "assignment">): string[] {
  if (agentKind !== "claude") return [];
  return [
    ...(background === true ? ["Background commands will stop"] : []),
    ...(assignment === "question" || assignment === "blocked" ? ["The open question will be declined"] : []),
  ];
}
