/** Signing a browser in on a host without Cloudflare Access. */
export const LOCAL_SIGN_IN_COMMAND = "cairn open";

export const LOCAL_SIGN_IN_PATH = "/cairn/sign-in";
export const LOCAL_SIGN_IN_CODE_PATH = "/cairn/sign-in/code";
export const LOCAL_SIGN_IN_END_PATH = "/cairn/sign-in/end";

/** Its own header, never Authorization, so a sign-in and the passphrase cannot be mistaken for each other. */
export const LOCAL_SIGN_IN_HEADER = "x-cairn-sign-in";
export const LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX = "cairn.sign-in.";

/** In the hello when the host signs browsers in itself. */
export const LOCAL_SIGN_IN_CAPABILITY = "local-sign-in";

/** The one name shown for a local sign-in. */
export const LOCAL_OPERATOR_NAME = "local operator";
export const LOCAL_SIGN_IN_CODE_MS = 60_000;
/** Beside the other host state: the host writes it, uninstall removes it, a host update keeps it. */
export const LOCAL_SIGN_IN_FILE_NAME = "local-sign-ins.json";
