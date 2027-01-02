import { PRODUCT_NAME } from "./config-values.ts";

export const PERSON_CHECK_FILE_NAME = "local-person-check.json";
export const PERSON_CHECK_LATCH_FILE_NAME = "local-person-check.active";
export const PERSON_CHECK_WEB_LATCH_PREFIX = `${PERSON_CHECK_LATCH_FILE_NAME}.`;
const WEB_LATCH_SUFFIX = /^[0-9a-f]{64}(?:\.\d+\.[0-9a-f-]{36}\.tmp)?$/u;
export function isPersonCheckWebLatchFile(name: string): boolean {
  return name.startsWith(PERSON_CHECK_WEB_LATCH_PREFIX) && WEB_LATCH_SUFFIX.test(name.slice(PERSON_CHECK_WEB_LATCH_PREFIX.length));
}
export const PERSON_CHECK_RECOVERY_FILE_NAME = "local-person-check.recovery";
export const PERSON_CHECK_RECOVERY_LOCK_FILE_NAME = `${PERSON_CHECK_RECOVERY_FILE_NAME}.sqlite`;
export const PERSON_CHECK_RECOVERY_FLAG = "--recover-key";
export const PERSON_CHECK_PATH = "/cairn/person-check";
export const PERSON_CHECK_PROOF_HEADER = "x-cairn-person-proof";
export const PERSON_CHECK_PROOF_MAX = 4_096;
export const SAVE_PROVIDER_KEY = "save-provider-key";
export const SWITCH_CORPUS_APPROVAL = "switch-corpus-approval";
export const LIFT_STOP = "lift-stop";
export const TAKE_BACK_LIFT = "take-back-lift";
export const SWITCH_MERGE_STOPS = "switch-merge-stops";
export const SWITCH_START_STOPS = "switch-start-stops";
export const CHANGE_GITHUB_APP = "change-github-app";
export const SEND_WORKFLOW_CHANGE = "send-workflow-change";
export const END_DESIGN_DECISION = "end-design-decision";
export const CHANGE_APP_SECTION = "change-app-section";
export const CHANGE_APP_DEFINITION = "change-app-definition";
export const IMPORT_APP_DEFINITION = "import-app-definition";
export const MINT_APP_KEY = "mint-app-key";
export const EDIT_APP_KEY = "edit-app-key";
export const REVOKE_APP_KEY = "revoke-app-key";
export const STOP_APP_CONVERSATION = "stop-app-conversation";
export const PURGE_APP_CONVERSATIONS = "purge-app-conversations";
export const PERSON_CHECK_WEB_KEY_MISSING = "No device key is active for this web address.";
export const PERSON_CHECK_NO_AUTHENTICATOR = `This computer has no device key, so ${PRODUCT_NAME} uses your sign-in alone.`;
export const PERSON_CHECK_FIRST_KEY_SAVED = "Device key saved. Run cairn open to sign in.";
export const PERSON_CHECK_REFUSED = "person-check-refused";
export const PERSON_CHECK_KEY_SAVED_SAVE_CANCELLED = "Device key saved. Change cancelled.";
export const PERSON_CHECK_UNCHANGED = "Confirmation stopped. Nothing changed.";

export type PersonCheckAnswer = Readonly<{ id: string; response: object }>;
type PersonCheckRequest = { action: string; content: string } | { action: "register-web-key"; proof?: PersonCheckAnswer } | { permit: string; proof?: PersonCheckAnswer };
export type PersonCheckReply = { outcome: string; pending?: { activatesAt: number }; id?: unknown; options?: unknown; message?: string };

export async function requestPersonCheck(request: PersonCheckRequest, signal?: AbortSignal): Promise<PersonCheckReply> {
  const timeout = AbortSignal.timeout(7_000);
  const response = await fetch(PERSON_CHECK_PATH, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
    mode: "same-origin", cache: "no-store", redirect: "manual", signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
  });
  if (response.type === "opaqueredirect" || response.status === 401) return { outcome: "refused", message: "Sign in again" };
  if (!response.ok && response.status !== 403 && response.status !== 503) throw new Error(`Person check request failed (${response.status})`);
  return await response.json() as PersonCheckReply;
}

export function personCheckContent(fields: object): string {
  return JSON.stringify(Object.entries(fields).sort(([left], [right]) => left < right ? -1 : left === right ? 0 : 1));
}
const HOUR_MS = 60 * 60_000;
export const PERSON_CHECK_WAIT_MS = 24 * HOUR_MS;
export const PERSON_CHECK_SETUP_MS = 5 * 60_000;
export const PERSON_CHECK_CHALLENGE_MS = 2 * 60_000;
export const PERSON_CHECK_DAMAGED = `Move damaged ${PERSON_CHECK_FILE_NAME} aside, then run cairn host-state restore <saved folder>.`;
export const PERSON_CHECK_REPAIR = `Restore access to ${PERSON_CHECK_FILE_NAME}, then try again.`;
export const PERSON_CHECK_SIGN_IN_RECOVERY = `You can sign in ${String(PERSON_CHECK_WAIT_MS / HOUR_MS)} hours after you register a replacement key.`;
export const PERSON_CHECK_RECOVERY_PENDING = "A replacement key is waiting to activate.";
export const PERSON_CHECK_RECOVERY_OPEN = "Key recovery is open.";
export const PERSON_CHECK_RECOVERY_SAVED = "Replacement key saved.";

export const PERSON_CHECK_HELP = {
  safari: "Safari needs iCloud Keychain to save a key here.",
  windows: "Set up a Windows Hello PIN to save a key here.",
  recovery: `If you lose your key, register a replacement. The new key works after ${String(PERSON_CHECK_WAIT_MS / HOUR_MS)} hours.`,
};
