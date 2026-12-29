export const MANAGED_CODEX_VERSION = "0.177.3";
const KNOWN_BAD_CODEX_VERSIONS: readonly string[] = [];
const CODEX_SEMVER = /^((?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8}))(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
/** The Codex a pinned profile start qualifies against; it moves only after a native profile check on the lane pin. */
export const CODEX_PROFILE_VERSION = "0.169.1";
/** The oldest Codex a review seat accepts. */
export const REVIEW_CODEX_FLOOR = "0.169.1";
/** The oldest Claude Code that setup and reviews accept: the one reviews were tested with. Registering Cairn's tools works from 2.1.302. */
export const MINIMUM_CLAUDE_VERSION = "2.1.330";
/** The oldest Codex app-server on which `thread/items/list` was measured. */
export const CODEX_APP_SERVER_FLOOR = "0.158.0";

/** A refusal's `found` is the pane's version, `none` (no `codex` on the shell's path) or `unreadable`. */
export const CODEX_VERSION_NONE = "none";
export const CODEX_VERSION_UNREADABLE = "unreadable";

/** Major, minor and patch as numbers; a pre-release or build suffix is ignored. */
export function cliVersionParts(version: string): readonly [number, number, number] {
  const [major = 0, minor = 0, patch = 0] = version.split(/[-+]/u)[0]!.split(".").map(Number);
  return [major, minor, patch];
}

export function cliVersionAtLeast(version: string, floor: string): boolean {
  const [have, need] = [cliVersionParts(version), cliVersionParts(floor)];
  const index = have.findIndex((part, position) => part !== need[position]);
  return index === -1 || have[index]! > need[index]!;
}

function parseCodexSemVer(version: string): RegExpExecArray | null {
  const match = CODEX_SEMVER.exec(version);
  if (match?.[0] !== version || match[2]?.split(".").some(part => /^0\d+$/u.test(part))) return null;
  return match;
}

export function isCodexSemVer(version: string): boolean {
  return parseCodexSemVer(version) !== null;
}

function isKnownBadCodexVersion(version: string): boolean {
  return KNOWN_BAD_CODEX_VERSIONS.includes(version.split("+", 1)[0]!);
}

export function isSupportedManagedCodexVersion(version: string): boolean {
  const match = parseCodexSemVer(version);
  return match !== null && cliVersionAtLeast(match[1]!, MANAGED_CODEX_VERSION)
    && !(match[1] === MANAGED_CODEX_VERSION && match[2] !== undefined)
    && !isKnownBadCodexVersion(version);
}

/** The one caller line for a Claude Code older than the minimum, or with no readable version; undefined when it is new enough. */
export function claudeVersionRefusalLine(found: string | undefined): string | undefined {
  if (found === undefined) return `Setup needs Claude Code ${MINIMUM_CLAUDE_VERSION} or newer`;
  return cliVersionAtLeast(found, MINIMUM_CLAUDE_VERSION) ? undefined : `Update Claude Code to ${MINIMUM_CLAUDE_VERSION} or newer`;
}

/** The one caller line for a Codex version refusal, shared by the lane start and the local resume. */
export function codexVersionRefusalLine(requiredVersion: string, found: string): string {
  if (isKnownBadCodexVersion(found)) return `Codex ${found} is a known-bad version.`;
  const shown = found === CODEX_VERSION_UNREADABLE ? "an unreadable version" : found;
  return `Codex ${requiredVersion} or newer required, found ${shown}.`;
}

/** The one caller line when agy reports running another model than the one asked for. */
export function geminiModelMismatchLine(
  requestedModel: string,
  actualModel: string,
  agentEnded: boolean,
  paneId?: string,
  closePane = false,
): string {
  if (agentEnded) return `agy ran ${actualModel} instead of ${requestedModel}.`;
  const action = closePane ? "close that pane" : "end it there";
  return paneId === undefined
    ? `agy ran ${actualModel} instead of ${requestedModel}. It still runs.`
    : `agy ran ${actualModel} instead of ${requestedModel}. It still runs in pane ${paneId}; ${action}.`;
}
