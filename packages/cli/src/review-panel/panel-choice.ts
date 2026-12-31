import { currentEnvelopeVersion } from "@cairn/contract/review-panel";
import { requiredReviewLevel, type NoPanelRecord, type PanelRunWrite, type RiskReadReply } from "@cairn/contract/review-history-tools";
import type { ReviewPanelSeat } from "@cairn/critic-harness";

/** What the risk answer said. "none" for code stays "none" here, although the quick panel runs for it. */
type RiskSaid = Omit<NonNullable<PanelRunWrite["panelChoice"]>, "panel">;
export type PanelDecision = Readonly<{ why: string; said?: RiskSaid }> & (
  | Readonly<{ panel: "none"; said: RiskSaid }>
  | Readonly<{ panel: "quick"; seats: readonly ReviewPanelSeat[]; said: RiskSaid }>
  | Readonly<{ panel: "full" }>);

export function noPanelEnvelope({ commit, ...change }: NoPanelRecord, { level, reasons }: RiskSaid) {
  return { version: currentEnvelopeVersion, panelStatus: "not-needed", headSha: commit, ...change, level, reasons };
}

export const fullPanel = (why: string, said?: RiskSaid): Extract<PanelDecision, { panel: "full" }> => ({ panel: "full", why, ...(said && { said }) });

/** The panel for the host's answer. Everything but a clear none or quick for exactly this change gets the full one. */
export function decidePanel(answer: RiskReadReply, mergeBase: string, resolveSeats: (ids: readonly string[]) => readonly ReviewPanelSeat[] | string): PanelDecision {
  if (!answer.picksPanel) return fullPanel("the host's switch is off");
  const { state, level, reasons, scoreVersion, rulesVersion, quickSeats } = answer;
  if (state !== "answered" || !level || !reasons || scoreVersion === undefined || rulesVersion === undefined) return fullPanel("the host could not decide");
  const said = { level, reasons, scoreVersion, rulesVersion };
  if (level === "full") return fullPanel(requiredReviewLevel(said).reason, said);
  if (answer.pr == null) return fullPanel("no pull request is known for the commit", said);
  if (answer.fromHead) return fullPanel("the risk level was read at another commit", said);
  if (answer.mergeBase !== mergeBase) return fullPanel("the risk level was read against another merge base", said);
  const { required, reason } = requiredReviewLevel(said);
  if (required === "full") return fullPanel(reason, said);
  if (required === "none") return { panel: "none", why: reason, said };
  if (!quickSeats) return fullPanel("the host named no quick reviewers", said);
  const seats = resolveSeats(quickSeats);
  if (typeof seats === "string") return fullPanel(seats, said);
  return { panel: "quick", why: reason, seats, said };
}
