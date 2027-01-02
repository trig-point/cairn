import {
  machineRevoked,
  machineUnavailableLabel,
  type MachineFeed,
  type MachineUnavailableState,
  type MachineVersionMismatch,
  type NeedsYouItem,
} from "./fleet/model.ts";
import { CONNECTOR_RESTART_COMMAND } from "@cairn/contract/config-values";
import {
  RELEASE_BUILD_NOT_REPORTED,
  RELEASE_BUILD_UNKNOWN,
  RELEASE_BUILD_UNREADABLE,
} from "@cairn/contract/fleet";

function normalizeSeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) {
    return 0;
  }
  return Math.max(0, Math.floor(seconds));
}

function formatClockTime(isoTimestamp: string | null): string {
  if (isoTimestamp === null) {
    return "unavailable";
  }

  const timestamp = new Date(isoTimestamp);
  if (Number.isNaN(timestamp.getTime())) {
    return "unavailable";
  }

  const hours = String(timestamp.getHours()).padStart(2, "0");
  const minutes = String(timestamp.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

function formatFeedSince(since: string | null): string {
  return formatClockTime(since);
}

function formatFeedCaveat(feed: MachineFeed): string | null {
  if (feed.feed === "live") {
    return null;
  }

  const remedy = machineRemedyInstruction(feed);
  const remedyText = remedy === null ? "" : `; ${remedy}`;
  if (feed.unavailable !== undefined) {
    const sinceText = feed.unavailable === "never-connected"
      ? ""
      : ` since ${formatFeedSince(feed.since)}`;
    return `${feed.machine} ${machineUnavailableText(feed, feed.unavailable)}${sinceText}${remedyText}`;
  }

  const sinceText = formatFeedSince(feed.since);
  if (feed.feed === "dropped") {
    return `${feed.machine} feed dropped since ${sinceText}`;
  }
  return `${feed.machine} unreachable since ${sinceText}${remedyText}`;
}

export function connectorRestartInstruction(machine: string): string {
  return `Run "${CONNECTOR_RESTART_COMMAND}" on ${machine} to restart its connector.`;
}

/** The state label, with both protocol versions when the state is a version mismatch. */
export function machineUnavailableText(
  feed: Pick<MachineFeed, "versionMismatch">,
  unavailable: MachineUnavailableState,
): string {
  const label = machineUnavailableLabel(unavailable);
  if (unavailable !== "version-mismatch") {
    return label;
  }
  const mismatch = feed.versionMismatch;
  if (mismatch === undefined) {
    return `${label} (versions not reported)`;
  }
  return `${label} (${releaseSideText("connector", mismatch.connector)}; `
    + `${releaseSideText("plane", mismatch.plane)})`;
}

/** The state as the predicate of a sentence that starts with the machine name. */
export function machineUnavailablePredicate(
  feed: Pick<MachineFeed, "versionMismatch">,
  unavailable: MachineUnavailableState,
): string {
  const text = machineUnavailableText(feed, unavailable);
  return unavailable === "version-mismatch" ? `has a ${text}` : `is ${text}`;
}

/**
 * What the operator can do about an unreachable machine, or null when nothing on that machine
 * helps. A restart cannot cure a version mismatch, so a mismatch names the side to upgrade instead.
 */
export function machineRemedyInstruction(feed: MachineFeed): string | null {
  if (feed.feed !== "unreachable" || machineRevoked(feed)) {
    return null;
  }
  if (feed.unavailable === "version-mismatch") {
    return versionMismatchRemedy(feed.machine, feed.versionMismatch);
  }
  return connectorRestartInstruction(feed.machine);
}

const UNKNOWN_RELEASE_BUILDS: ReadonlySet<string> = new Set([
  RELEASE_BUILD_UNKNOWN,
  RELEASE_BUILD_NOT_REPORTED,
  RELEASE_BUILD_UNREADABLE,
]);

function releaseSideText(
  side: "connector" | "plane",
  release: MachineVersionMismatch["connector"],
): string {
  const buildText = UNKNOWN_RELEASE_BUILDS.has(release.build) ? "" : `, build ${release.build}`;
  return `${side} on protocol ${String(release.protocolVersion)}${buildText}`;
}

// Protocol versions only ever increase, so the lower number is the side that is behind.
function versionMismatchRemedy(
  machine: string,
  mismatch: MachineVersionMismatch | undefined,
): string {
  if (mismatch === undefined) {
    return `Neither version was reported, so which side to upgrade is unknown; compare the releases on ${machine} and the plane.`;
  }
  const connectorVersion = mismatch.connector.protocolVersion;
  const planeVersion = mismatch.plane.protocolVersion;
  if (connectorVersion < planeVersion) {
    return `Upgrade the connector on ${machine}; it is behind the plane.`;
  }
  if (connectorVersion > planeVersion) {
    return `Upgrade the plane; it is behind the connector on ${machine}.`;
  }
  return `The protocol versions do not say which side is behind; compare the releases on ${machine} and the plane.`;
}

export function formatQuietAge(seconds: number): string {
  const normalizedSeconds = normalizeSeconds(seconds);
  if (normalizedSeconds < 60) {
    return `${normalizedSeconds}s`;
  }

  const minutes = Math.floor(normalizedSeconds / 60);
  if (minutes < 60) {
    return `${minutes}m`;
  }

  return `${Math.floor(minutes / 60)}h`;
}

/** A live row with no age reads as blank, never as a fault placeholder (CAI-1894). */
export function formatQuietAgeOrBlank(seconds: number | null): string {
  return seconds === null ? "" : formatQuietAge(seconds);
}

export function formatAsOf(isoTimestamp: string | null): string {
  return `as of ${formatClockTime(isoTimestamp)}`;
}

/** Machine-feed problems the needs-you strip must show even when no item needs the operator. */
export function needsYouFeedCaveats(feeds: readonly MachineFeed[]): string[] {
  return feeds
    .map(formatFeedCaveat)
    .filter((caveat): caveat is string => caveat !== null);
}

export function needsYouSummary(
  items: readonly NeedsYouItem[],
  feeds: readonly MachineFeed[],
): string {
  const itemCount = items.length;
  const itemSummary = itemCount === 0
    ? "nothing needs you"
    : itemCount === 1
      ? "1 item needs you"
      : `${itemCount} items need you`;
  const feedCaveats = needsYouFeedCaveats(feeds);

  return feedCaveats.length === 0
    ? itemSummary
    : `${itemSummary} · ${feedCaveats.join(" · ")}`;
}
