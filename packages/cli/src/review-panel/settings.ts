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

const defaultModelSettings = defaultReviewModelSettings();

function resolveApproachList(rows: ReviewModelSettings["approach"], defaultRows: ReviewModelSettings["approach"]): readonly ResolvedApproachRow[] {
  // A seat the defaults ship switched off (the second Claude seat) stays namable; switching a default-on or added seat off refuses it.
  const offInDefaults = new Set(defaultRows.filter(row => !row.on).map(row => JSON.stringify([row.provider, row.model, row.effort])));
  return rows.map(({ provider, model, effort, on }) => {
    const { id, temperature } = reviewSeatIdentity("approach", provider, model, effort);
    const kind = provider;
    const seat: ApproachSeat = { id, kind, model, effort, billing: approachBilling[kind],
      ...(temperature !== undefined && { temperature }),
      ...(kind === "gemini" ? { tokens: geminiReviewAnswerTokenLimit }
        : kind === "gateway" ? { tokens: gatewayAnswerTokenLimit } : {}) };
    const selection = on || offInDefaults.has(JSON.stringify([provider, model, effort])) ? "default" as const : "off" as const;
    return { seat, selection, provider };
  });
}

const fallbackApproachRoster: readonly ResolvedApproachRow[] =
  approachSeats.map(seat => ({ seat, selection: "default" as const, provider: seat.kind }));
const fallbackCrucibleRoster = resolveApproachList(defaultModelSettings.crucible, defaultModelSettings.crucible);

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
    approach: resolveApproachList(reading.document.approach, defaultModelSettings.approach),
    crucible: resolveApproachList(reading.document.crucible, defaultModelSettings.crucible) };
}

export async function readReviewRosterSettings(environment = process.env, read = readReviewModelSettings, report?: (line: string) => void) {
  return resolveSettings(await read(environment, report));
}
