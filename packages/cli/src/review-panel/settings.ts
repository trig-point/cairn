import { readReviewModelSettings } from "@cairn/connector";
import { REVIEW_MODEL_SETTINGS_UNSET, type ReviewModelSettingsAnswer, type ReviewSettingsUsed } from "@cairn/contract";
import { defaultReviewFastSeatIds, enabledReviewSeats, fallbackReviewRoster, resolveReviewRoster } from "@cairn/critic-harness";

export const defaultReviewSettingsUsed = (readAt: string) =>
  ({ source: "default", revision: REVIEW_MODEL_SETTINGS_UNSET, readAt } satisfies ReviewSettingsUsed);

export type ReviewRosterSettings = ReturnType<typeof resolveSettings>;

export function resolveSettings(answer: ReviewModelSettingsAnswer) {
  if (answer.status === "unreadable" || answer.status === "refused") {
    throw new Error(`Review model settings ${answer.status}: ${answer.error}`);
  }
  const reading = answer.status === "saved-copy" ? answer.copy : answer;
  const modelSettings: ReviewSettingsUsed = answer.status === "saved-copy"
    ? { source: "saved-copy", revision: answer.copy.revision, readAt: answer.copy.readAt }
    : answer.status === "fresh" ? { source: "host", revision: answer.revision, readAt: answer.readAt } : defaultReviewSettingsUsed(answer.readAt);
  if (reading.status !== "fresh") return { roster: fallbackReviewRoster, fastSeatIds: defaultReviewFastSeatIds, modelSettings,
    ...(answer.status !== "no-cairn" && { fastRoster: fallbackReviewRoster }) };
  const { full, fast, conventions } = reading.document;
  const fastRoster = resolveReviewRoster(fast, conventions);
  return { roster: resolveReviewRoster(full, conventions), fastRoster, fastSeatIds: enabledReviewSeats(fastRoster).map(seat => seat.id), modelSettings };
}

export async function readReviewRosterSettings(environment = process.env, read = readReviewModelSettings, report?: (line: string) => void) {
  return resolveSettings(await read(environment, report));
}
