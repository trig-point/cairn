export const PERSON_CHECK_FILE_NAME = "local-person-check.json";
export const PERSON_CHECK_SETUP_MS = 5 * 60_000;
export const PERSON_CHECK_DAMAGED = `Restore the latest valid copy of ${PERSON_CHECK_FILE_NAME}.`;
export const PERSON_CHECK_REPAIR = `Restore access to ${PERSON_CHECK_FILE_NAME}, then try again.`;

export const PERSON_CHECK_HELP = {
  safari: "Safari needs iCloud Keychain to save a key here.",
  windows: "Set up a Windows Hello PIN to save a key here.",
  recovery: "If you lose your key, register a replacement and sign in after 24 hours.",
};
