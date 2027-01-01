import { PRODUCT_NAME } from "@cairn/contract/config-values";
/**
 * The fleet's harness versions as read by the rail badge and the machine's field list (CAI-2440).
 * A status with no harness key comes from a plane that judges none: its fields read not reported and
 * carry no badge. Unknown readings remain visible in Settings without implying outdated software.
 */

import { formatEastern } from "../easternTime.ts";
import type { MachineFeed } from "./model.ts";

type HarnessStatus = NonNullable<MachineFeed["harness"]>;
type HarnessReport = NonNullable<HarnessStatus["report"]>;
type DriftEntry = HarnessStatus["drift"]["cairn"];
type DriftState = DriftEntry["state"];
type DriftField = keyof HarnessStatus["drift"];

export const HARNESS_FIELD_LABELS = {
  cairn: PRODUCT_NAME,
  agentConfig: "Agent config",
  claudeCode: "Claude Code",
  codex: "Codex",
} as const satisfies Record<DriftField, string>;

export const HARNESS_STATE_LABELS = {
  current: "Current",
  behind: "Behind",
  ahead: "Ahead",
  differs: "Differs",
  unknown: "Unknown",
  failed: "Failed",
} as const satisfies Record<DriftState, string>;

/** Reason codes stay strings on the wire; one this build does not know shows as Unknown. */
export const HARNESS_REASON_LABELS: ReadonlyMap<string, string> = new Map([
  ["not-installed", "Not installed"],
  ["not-a-release", "Not a release"],
  ["command-failed", "Could not read"],
  ["timed-out", "Timed out"],
  ["unparsed", "Unreadable"],
  ["not-reported", "Not reported"],
  ["reference-unknown", "Host not reported"],
  ["local-changes", "Local changes"],
  ["report-stale", "Report is stale"],
  ["head-unknown", "Master not read"],
  ["head-older", "Synced after master was read"],
  ["sync-old", "Last sync is old"],
]);

const DRIFT_FIELDS = ["cairn", "agentConfig", "claudeCode", "codex"] as const satisfies readonly DriftField[];
const ROUTING_LABEL = "Routing";
const NOT_REPORTED: DriftEntry = { state: "unknown", reason: "not-reported" };
const VERSIONS_NOT_REPORTED = "Versions not reported";

interface HarnessRow {
  readonly label: string;
  readonly value: string;
  /** Null for routing, which is shown but not compared. */
  readonly state: DriftState | null;
  readonly stateLabel: string | null;
  readonly cli?: CliDetails;
}

type CliReading = HarnessReport["codex"];

interface CliDetails {
  readonly source: string;
  readonly path: string | undefined;
  readonly alternatesLabel: string;
  readonly alternates: readonly { path: string; origin: string; version: string }[];
}

export interface DriftBadge {
  readonly headline: string;
  readonly summary: string;
}

export interface HarnessView {
  readonly rows: readonly HarnessRow[];
  readonly drifted: boolean;
  /** One phrase per outdated field, for the badge's tooltip. */
  readonly summary: string;
  /** The badge's own words. */
  readonly headline: string;
  readonly stale: boolean;
}

function reasonLabel(reason: string | undefined): string {
  return reason === undefined ? HARNESS_STATE_LABELS.unknown : HARNESS_REASON_LABELS.get(reason) ?? HARNESS_STATE_LABELS.unknown;
}

type Reading<Value> = Readonly<{ status: "read"; value: Value }> | Readonly<{ status: "unknown"; reason: string }>;

function readingText<Value>(reading: Reading<Value> | undefined, text: (value: Value) => string): string {
  if (reading === undefined) return reasonLabel("not-reported");
  return reading.status === "read" ? text(reading.value) : reasonLabel(reading.reason);
}

export const COPY_ORIGIN = { pane: "Pane", service: "Service", both: "Pane and service" } as const;

function cliDetails(reading: CliReading): CliDetails {
  const { alternates, alternatesTruncated } = reading;
  let alternatesLabel = "Other copies";
  if (alternates === undefined) alternatesLabel = "Other copies: Not checked";
  else if (alternatesTruncated !== undefined) alternatesLabel = `Other copies (${String(alternatesTruncated.total)} total)`;
  else if (alternates.length === 0) alternatesLabel = "Other copies: None";
  return {
    source: reading.source === "pane" ? "Pane" : "Service reading",
    path: reading.path,
    alternatesLabel,
    alternates: (alternates ?? []).map((copy) => ({
      path: copy.path,
      origin: COPY_ORIGIN[copy.origin],
      version: readingText(copy.version, (value) => value.version),
    })),
  };
}

type AgentConfigRun = Extract<HarnessReport["agentConfig"], { status: "read" }>["value"];

/** A failed run's commit may not be installed, so it is only ever named as the sync that failed. */
function agentConfigText({ result, commit, time, reason }: AgentConfigRun): string {
  if (result === "success") return `${commit?.slice(0, 7) ?? ""}, synced ${formatEastern(time)}`;
  const what = commit === null ? "Sync" : `Sync of ${commit.slice(0, 7)}`;
  return `${what} failed ${formatEastern(time)}: ${reason}`;
}

type RouteReading = HarnessReport["routing"]["claude"];

function routeText(reading: RouteReading | undefined): string {
  return readingText(reading, (route) => route.kind === "endpoint" ? `${route.host}:${String(route.port)}` : "not set");
}

function fieldValue(field: DriftField, report: HarnessReport | null): string {
  if (report === null) return reasonLabel("not-reported");
  switch (field) {
    case "cairn":
      return readingText(report.cairn, (value) => `${value.version} (${value.build.slice(0, 7)})`);
    case "agentConfig":
      return readingText(report.agentConfig, agentConfigText);
    case "claudeCode":
      return readingText(report.claudeCode, (value) => value.version);
    case "codex":
      return readingText(report.codex, (value) => value.version);
  }
}

const RELATION_TO_HOST: Partial<Record<DriftState, string>> = { behind: "behind the host", differs: "differs from the host" };
const AGENT_CONFIG_FAILED = "agent config sync failed";
const BEHIND_MASTER = "behind master";
const OUT_OF_DATE = "software out of date";

/** The source appears separately so the version comparison stays visible. */
function shownReason(entry: DriftEntry): string | undefined {
  return entry.reason === "service-sourced" ? undefined : entry.reason;
}

function driftPhrase(field: DriftField, entry: DriftEntry, report: HarnessReport): string {
  if (field === "agentConfig") {
    if (entry.state === "failed") return AGENT_CONFIG_FAILED;
    const commit = report.agentConfig.status === "read" ? report.agentConfig.value.commit?.slice(0, 7) : undefined;
    return `${HARNESS_FIELD_LABELS.agentConfig} ${commit ?? ""}, ${BEHIND_MASTER}`;
  }
  const reason = shownReason(entry);
  const relation = reason === undefined ? RELATION_TO_HOST[entry.state] ?? HARNESS_STATE_LABELS[entry.state].toLowerCase() : reasonLabel(reason).toLowerCase();
  return `${HARNESS_FIELD_LABELS[field]} ${fieldValue(field, report)}, ${relation}`;
}

/** A CLI whose version is shown but not compared with the host's. */
function uncomparedRow(label: string, reading: CliReading | undefined): HarnessRow {
  return {
    label,
    value: readingText(reading, (value) => value.version),
    state: null,
    stateLabel: null,
    ...(reading === undefined ? {} : { cli: cliDetails(reading) }),
  };
}

export function harnessView(feed: Readonly<{ harness?: MachineFeed["harness"] | undefined }>): HarnessView {
  const status = feed.harness;
  const report = status?.report ?? null;
  const driftOf = (field: DriftField): DriftEntry => status?.drift[field] ?? NOT_REPORTED;
  const rows: HarnessRow[] = DRIFT_FIELDS.map((field) => {
    const entry = driftOf(field);
    const cli = field === "claudeCode" || field === "codex" ? report?.[field] : undefined;
    return {
      label: HARNESS_FIELD_LABELS[field],
      value: fieldValue(field, report),
      state: entry.state,
      stateLabel: shownReason(entry) === undefined ? HARNESS_STATE_LABELS[entry.state] : reasonLabel(entry.reason),
      ...(cli === undefined ? {} : { cli: cliDetails(cli) }),
    };
  });
  if (report?.muse !== undefined) rows.push(uncomparedRow("Muse", report.muse));
  // A connector that predates agy sends none, which reads as not reported rather than absent.
  rows.push(uncomparedRow("Gemini", report?.agy));
  const routingUnknown = report === null || report.routing.claude.status === "unknown" || report.routing.codex.status === "unknown";
  rows.push({
    label: ROUTING_LABEL,
    value: `Claude ${routeText(report?.routing.claude)}, Codex ${routeText(report?.routing.codex)}`,
    state: routingUnknown ? "unknown" : null,
    stateLabel: routingUnknown ? HARNESS_STATE_LABELS.unknown : null,
  });
  const outdated = DRIFT_FIELDS.filter((field) => {
    const entry = driftOf(field);
    return entry.state === "behind" || entry.state === "failed" || (entry.state === "differs" && entry.reason !== "local-changes");
  });
  const agentConfig = driftOf("agentConfig").state;
  // Agent config names what is wrong with it; every other field shares one phrase.
  const headline = [
    ...(outdated.includes("agentConfig") ? [agentConfig === "failed" ? AGENT_CONFIG_FAILED : BEHIND_MASTER] : []),
    ...(outdated.some((field) => field !== "agentConfig") ? [OUT_OF_DATE] : []),
  ].join(", ");
  return {
    headline,
    rows,
    drifted: status !== undefined && outdated.length > 0,
    summary: report === null ? VERSIONS_NOT_REPORTED : outdated.map((field) => driftPhrase(field, driftOf(field), report)).join("; "),
    stale: status?.freshness === "stale",
  };
}

/** Each drifted machine with its badge words and tooltip, for every place the fleet names a machine. */
export function driftedMachines(feeds: readonly Readonly<{ machine: string; harness?: MachineFeed["harness"] | undefined }>[]): ReadonlyMap<string, DriftBadge> {
  const drifted = new Map<string, DriftBadge>();
  for (const feed of feeds) {
    const view = harnessView(feed);
    if (view.drifted) drifted.set(feed.machine, { headline: view.headline, summary: view.summary });
  }
  return drifted;
}
