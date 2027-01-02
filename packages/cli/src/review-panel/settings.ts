import { readReviewModelSettings } from "@cairn/connector";
import { REVIEW_MODEL_SETTINGS_UNSET, defaultReviewModelSettings, reviewSeatIdentity,
  type ReviewModelProvider, type ReviewModelSettings, type ReviewModelSettingsAnswer, type ReviewSettingsUsed } from "@cairn/contract";
import { geminiReviewAnswerTokenLimit, gatewayAnswerTokenLimit } from "@cairn/contract/review-panel";
import { approachSeats, defaultReviewFastSeatIds, enabledReviewSeats, fallbackReviewRoster, resolveReviewRoster,
  type ApproachSeat } from "@cairn/critic-harness";

export const defaultReviewSettingsUsed = (readAt: string) =>
  ({ source: "default", revision: REVIEW_MODEL_SETTINGS_UNSET, readAt } satisfies ReviewSettingsUsed);

export type ReviewRosterSettings = ReturnType<typeof resolveSettings>;

export type ResolvedApproachRow = Readonly<{
  seat: ApproachSeat;
  selection: "default" | "off";
  provider: ReviewModelProvider;
}>;

const approachBilling: Readonly<Record<ApproachSeat["kind"], string>> = {
  codex: "Codex standard subscription", claude: "Claude subscription", muse: "Muse Code plan",
  gemini: "Gemini gateway", gateway: "yo gateway",
};

export function resolveApproachList(rows: ReviewModelSettings["approach"]): readonly ResolvedApproachRow[] {
  return rows.map(({ provider, model, effort, on }) => {
    const { id } = reviewSeatIdentity("approach", provider, model, effort);
    const kind: ApproachSeat["kind"] = provider === "gateway" ? "gateway" : provider === "gemini" ? "gemini" : provider;
    const seat: ApproachSeat = { id, kind, model, effort, billing: approachBilling[kind],
      ...(kind === "gemini" ? { tokens: geminiReviewAnswerTokenLimit }
        : kind === "gateway" ? { tokens: gatewayAnswerTokenLimit } : {}) };
    return { seat, selection: on ? "default" as const : "off" as const, provider };
  });
}

const fallbackApproachRoster: readonly ResolvedApproachRow[] =
  approachSeats.map(seat => ({ seat, selection: "default" as const, provider: seat.kind }));
const fallbackCrucibleRoster = resolveApproachList(defaultReviewModelSettings().crucible);

export function resolveSettings(answer: ReviewModelSettingsAnswer) {
  if (answer.status === "unreadable" || answer.status === "refused") {
    throw new Error(`Review model settings ${answer.status}: ${answer.error}`);
  }
  const reading = answer.status === "saved-copy" ? answer.copy : answer;
  const modelSettings: ReviewSettingsUsed = answer.status === "saved-copy"
    ? { source: "saved-copy", revision: answer.copy.revision, readAt: answer.copy.readAt }
    : answer.status === "fresh" ? { source: "host", revision: answer.revision, readAt: answer.readAt } : defaultReviewSettingsUsed(answer.readAt);
  if (reading.status !== "fresh") return { roster: fallbackReviewRoster, fastSeatIds: defaultReviewFastSeatIds, modelSettings,
    approach: fallbackApproachRoster, crucible: fallbackCrucibleRoster,
    ...(answer.status !== "no-cairn" && { fastRoster: fallbackReviewRoster }) };
  const { full, fast, conventions } = reading.document;
  const fastRoster = resolveReviewRoster(fast, conventions);
  return { roster: resolveReviewRoster(full, conventions), fastRoster, fastSeatIds: enabledReviewSeats(fastRoster).map(seat => seat.id), modelSettings,
    approach: resolveApproachList(reading.document.approach), crucible: resolveApproachList(reading.document.crucible) };
}

export async function readReviewRosterSettings(environment = process.env, read = readReviewModelSettings, report?: (line: string) => void) {
  return resolveSettings(await read(environment, report));
}
