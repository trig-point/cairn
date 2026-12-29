import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { currentEnvelopeVersion } from "@cairn/contract/review-panel";
import type { NoPanelRecord, PanelRunWrite, RiskReadReply } from "@cairn/contract/review-history-tools";
import { atomicWriteReviewText, resolveReviewRunsRoot } from "./run-state.ts";

/** What the risk answer said. "none" for code stays "none" here, although the quick panel runs for it. */
type RiskSaid = Omit<NonNullable<PanelRunWrite["panelChoice"]>, "panel">;
type Said = Readonly<{ said?: RiskSaid }>;
export type PanelDecision = Said & Readonly<{ why: string }> & (
  | Readonly<{ panel: "none"; said: RiskSaid }>
  | Readonly<{ panel: "quick"; seats: readonly string[]; said: RiskSaid }>
  | Readonly<{ panel: "full" }>);
/** The decision one request ID keeps, with the printed result where no panel runs. */
export type PanelChoice = Readonly<{ version: 1; fingerprint: string; result?: string }> & PanelDecision;

/** Not a review: no reader that looks for a passed or failed panel finds one here. */
export type NoPanelEnvelope = Readonly<{ version: typeof currentEnvelopeVersion; panelStatus: "not-needed"; headSha: string }>
  & Omit<NoPanelRecord, "commit"> & Pick<RiskSaid, "level" | "reasons">;

export function noPanelEnvelope({ commit, ...change }: NoPanelRecord, { level, reasons }: RiskSaid): NoPanelEnvelope {
  return { version: currentEnvelopeVersion, panelStatus: "not-needed", headSha: commit, ...change, level, reasons };
}

export const fullPanel = (why: string, said?: RiskSaid): PanelDecision => ({ panel: "full", why, ...(said && { said }) });

/** The panel for the host's answer. Everything but a clear none or quick for exactly this change gets the full one. */
export function decidePanel(answer: RiskReadReply, mergeBase: string, missingSeat: (seats: readonly string[]) => string | undefined): PanelDecision {
  if (!answer.picksPanel) return fullPanel("the host's switch is off");
  const { state, level, reasons, scoreVersion, rulesVersion, quickSeats } = answer;
  if (state !== "answered" || !level || !reasons || scoreVersion === undefined || rulesVersion === undefined) return fullPanel("the host could not decide");
  const said = { level, reasons, scoreVersion, rulesVersion };
  if (level === "full") return fullPanel("the risk level is full", said);
  if (answer.pr == null) return fullPanel("no pull request is known for the commit", said);
  if (answer.fromHead) return fullPanel("the risk level was read at another commit", said);
  if (answer.mergeBase !== mergeBase) return fullPanel("the risk level was read against another merge base", said);
  if (level === "none" && reasons.includes("harmless-text")) return { panel: "none", why: "only text changed", said };
  if (!quickSeats) return fullPanel("the host named no quick reviewers", said);
  const missing = missingSeat(quickSeats);
  if (missing !== undefined) return fullPanel(missing, said);
  return { panel: "quick", why: level === "none" ? "the risk level is none, and code still gets the quick panel" : "the risk level is quick", seats: quickSeats, said };
}

// Beside review-runs, not inside it: `activate` stops at an unknown folder there.
const choicePath = (requestId: string) => join(dirname(resolveReviewRunsRoot()), "review-choices", `${requestId}.json`);

/** Undefined only when none is stored; one that can't be read throws, so it is never taken for a new request. */
export function readPanelChoice(requestId: string): PanelChoice | undefined {
  let text: string;
  try { text = readFileSync(choicePath(requestId), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const choice = JSON.parse(text) as PanelChoice;
  const whole = choice.panel === "full" || (choice.panel === "quick" && Array.isArray(choice.seats)) || (choice.panel === "none" && typeof choice.result === "string");
  if (choice.version !== 1 || typeof choice.fingerprint !== "string" || !whole) throw new Error(`Stored panel choice of ${requestId} is not readable`);
  return choice;
}

/** Stores the first choice of a request ID and returns the one that is stored. */
export function keepPanelChoice(requestId: string, choice: PanelChoice): PanelChoice {
  const path = choicePath(requestId);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const draft = `${path}.${randomUUID()}`;
  atomicWriteReviewText(draft, JSON.stringify(choice), true);
  // A link fails where the name is taken, so two callers of one ID can't both win.
  try { linkSync(draft, path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  finally { rmSync(draft, { force: true }); }
  return readPanelChoice(requestId)!;
}
