export const PERSON_CHECK_FILE_NAME = "local-person-check.json";
export const PERSON_CHECK_LATCH_FILE_NAME = "local-person-check.active";
export const PERSON_CHECK_RECOVERY_FILE_NAME = "local-person-check.recovery";
export const PERSON_CHECK_RECOVERY_FLAG = "--recover-key";
const HOUR_MS = 60 * 60_000;
export const PERSON_CHECK_WAIT_MS = 24 * HOUR_MS;
export const PERSON_CHECK_SETUP_MS = 5 * 60_000;
export const PERSON_CHECK_DAMAGED = `Move damaged ${PERSON_CHECK_FILE_NAME} aside, then run cairn host-state restore <saved folder>.`;
export const PERSON_CHECK_REPAIR = `Restore access to ${PERSON_CHECK_FILE_NAME}, then try again.`;
export const PERSON_CHECK_SIGN_IN_RECOVERY = `You can sign in ${String(PERSON_CHECK_WAIT_MS / HOUR_MS)} hours after you register a replacement key.`;
export const PERSON_CHECK_RECOVERY_PENDING = "A replacement key is waiting to activate.";
export const PERSON_CHECK_RECOVERY_SAVED = "Replacement saved. Sign-in is unavailable until it activates.";

export const PERSON_CHECK_HELP = {
  safari: "Safari needs iCloud Keychain to save a key here.",
  windows: "Set up a Windows Hello PIN to save a key here.",
  recovery: `If you lose your key, register a replacement. The new key works after ${String(PERSON_CHECK_WAIT_MS / HOUR_MS)} hours.`,
};
