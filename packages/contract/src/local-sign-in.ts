import { z } from "zod";
import { HOST_INSTALL_MODES } from "./config-values.ts";

/** Signing a browser in on a host without Cloudflare Access. */
export const LOCAL_SIGN_IN_COMMAND = "cairn open";
export const LOCAL_SIGN_IN_UNAVAILABLE = "Sign-in is unavailable";

/** The page's address that takes the code, behind a #, so no request carries it. */
export const LOCAL_SIGN_IN_PAGE_PATH = "/signin";
export const LOCAL_SIGN_IN_PATH = "/cairn/sign-in";
export const LOCAL_SIGN_IN_CODE_PATH = "/cairn/sign-in/code";
export const LOCAL_SIGN_IN_LIST_PATH = "/cairn/sign-in/list";
export const LOCAL_SIGN_IN_END_OTHER_PATH = "/cairn/sign-in/end-session";
export const UNKNOWN_LOCAL_BROWSER = "Unknown browser";

export type LocalSignInRow = Readonly<{
  ownerId: string;
  browser: string;
  createdAt: number;
  usedAt: number;
  endedAt?: number;
}>;

export type LocalSignInList = Readonly<{ currentOwnerId: string; signIns: readonly LocalSignInRow[]; recoveryAt?: number; replacementAt?: number }>;

export const LOCAL_SIGN_IN_END_PATH = "/cairn/sign-in/end";
export const LOCAL_SIGN_IN_ENDED_ERROR = "Signed out";
/** The page reports here that the person did something; nothing else moves a sign-in's end. */
export const LOCAL_SIGN_IN_USE_PATH = "/cairn/sign-in/use";

/** What every host answers at LOCAL_SIGN_IN_PATH: how it signs people in, and whether a sign-in shows that this request comes from the person. The passphrase never does: other programs hold it too. */
export const signInReadingSchema = z.object({
  mode: z.enum(["access", "local", "passphrase"]),
  person: z.boolean(),
  hostMode: z.enum(HOST_INSTALL_MODES).optional(),
});
export type SignInReading = Readonly<z.infer<typeof signInReadingSchema>>;

/** Its own header, never Authorization, so a sign-in and the passphrase cannot be mistaken for each other. */
export const LOCAL_SIGN_IN_HEADER = "x-cairn-sign-in";
export const LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX = "cairn.sign-in.";

/** In the hello when the host signs browsers in itself. */
export const LOCAL_SIGN_IN_LIST_CAPABILITY = "local-sign-in-list";
export const LOCAL_SIGN_IN_CAPABILITY = "local-sign-in";

/** The one name shown for a local sign-in. */
export const LOCAL_OPERATOR_NAME = "local operator";
export const LOCAL_SIGN_IN_CODE_MS = 60_000;
/** Beside the other host state: the host writes it, uninstall removes it, a host update keeps it. */
export const LOCAL_SIGN_IN_FILE_NAME = "local-sign-ins.json";
export const LOCAL_SIGN_IN_REPAIR = `Restore access to ${LOCAL_SIGN_IN_FILE_NAME}, then run ${LOCAL_SIGN_IN_COMMAND}.`;
