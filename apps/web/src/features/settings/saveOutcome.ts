export const NOT_SAVED = "Not saved";
export const SAVE_UNCONFIRMED = "Save unconfirmed";
export const RELOAD_BEFORE_SAVING = "Reload before saving again";

/** The sidecar's two 503 bodies for a failed file write: refused keeps the old file; unconfirmed may have replaced it. */
export type SaveOutcomeErrors = Readonly<{ refused: string; unconfirmed: string }>;

export function saveOutcome(error: string, errors: SaveOutcomeErrors): typeof NOT_SAVED | typeof SAVE_UNCONFIRMED | undefined {
  return error === errors.refused ? NOT_SAVED : error === errors.unconfirmed ? SAVE_UNCONFIRMED : undefined;
}
