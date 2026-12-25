import { CLIPROXY_GOOGLE_ACCOUNTS_PATH, CliproxyReadError, cliproxyHttpReadFailure, type CliproxyManagement } from "./cliproxy-management.ts";

type GoogleAccountState = "active" | "sign-in-required" | "refused" | "off" | "unknown";
/** `name` is the balancer's file name, which can hold an address: it never leaves the gateway machine. */
export type GoogleAccount = Readonly<{ name: string; state: GoogleAccountState; stamp: string }>;

const BAD_LIST = "Invalid Google account list response.";

function object(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new CliproxyReadError(message, "malformed-response");
  return value as Record<string, unknown>;
}

function parsed(body: string, message: string): unknown {
  try { return JSON.parse(body) as unknown; }
  catch (error) {
    // The parser's own words can quote the body, which holds raw keys.
    if (error instanceof SyntaxError) throw new CliproxyReadError(message, "malformed-response");
    throw error;
  }
}

export function googleAccountState(entry: Record<string, unknown>): GoogleAccountState {
  const message = typeof entry.status_message === "string" ? entry.status_message : "";
  if ((entry.tos_appeal_url ?? "") !== "" || (entry.tos_appeal_url_text ?? "") !== "" || message.includes("TOS_VIOLATION")) return "refused";
  if (entry.requires_sign_in === true) return "sign-in-required";
  if (entry.disabled === true) return "off";
  // A quota pause leaves the account signed in and not blocked.
  return entry.status === "active" || entry.status === "refreshing" || entry.quota_blocked === true ? "active" : "unknown";
}

/** The one order of the Google accounts, by file name, so a number stays with its account. The name stays on this machine. */
export function googleAccountOrder(left: Readonly<{ name?: unknown }>, right: Readonly<{ name?: unknown }>): number {
  const [first, second] = [String(left.name), String(right.name)];
  return first < second ? -1 : first > second ? 1 : 0;
}

/** The Google accounts alone: the balancer's list also holds raw Gemini keys, which are dropped here. */
export async function readGoogleAccounts(manage: CliproxyManagement, signal?: AbortSignal): Promise<readonly GoogleAccount[]> {
  const result = await manage({ method: "GET", path: CLIPROXY_GOOGLE_ACCOUNTS_PATH }, signal);
  if (result.status !== 200) throw new CliproxyReadError(`CLIProxyAPI refused the account list read (HTTP ${result.status}).`, cliproxyHttpReadFailure(result.status));
  const { files } = object(parsed(result.body, BAD_LIST), BAD_LIST);
  if (!Array.isArray(files)) throw new CliproxyReadError(BAD_LIST, "malformed-response");
  return files.map((file) => object(file, BAD_LIST)).filter((entry) => entry.provider === "antigravity").sort(googleAccountOrder).map((entry) => {
    if (typeof entry.name !== "string" || entry.name === "") throw new CliproxyReadError(BAD_LIST, "malformed-response");
    return { name: entry.name, state: googleAccountState(entry), stamp: [entry.updated_at, entry.last_refresh, entry.modtime].map((value) => String(value)).join("|") };
  });
}

