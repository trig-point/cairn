/**
 * The fleet's harness versions as read by the rail badge and the machine's field list (CAI-2440).
 * A status with no harness key comes from a plane that judges none: its fields read not reported and
 * carry no badge. Unknown readings remain visible in Settings without implying outdated software.
 */

import type { MachineFeed } from "./model.ts";

type HarnessStatus = NonNullable<MachineFeed["harness"]>;
type HarnessReport = NonNullable<HarnessStatus["report"]>;
type DriftEntry = HarnessStatus["drift"]["cairn"];
type DriftState = DriftEntry["state"];
type DriftField = keyof HarnessStatus["drift"];

export const HARNESS_FIELD_LABELS = {
  cairn: "Cairn",
  claudeConfig: "Claude config",
  claudeCode: "Claude Code",
  codex: "Codex",
} as const satisfies Record<DriftField, string>;

export const HARNESS_STATE_LABELS = {
  current: "Current",
  behind: "Behind",
  ahead: "Ahead",
  differs: "Differs",
  unknown: "Unknown",
} as const satisfies Record<DriftState, string>;

/** Reason codes stay strings on the wire; one this build does not know shows as Unknown. */
export const HARNESS_REASON_LABELS: ReadonlyMap<string, string> = new Map([
  ["not-installed", "Not installed"],
  ["not-a-checkout", "Not a checkout"],
  ["not-tracked", "Not tracked"],
  ["not-a-release", "Not a release"],
  ["git-missing", "Git missing"],
  ["command-failed", "Could not read"],
  ["timed-out", "Timed out"],
  ["unparsed", "Unreadable"],
  ["not-reported", "Not reported"],
  ["reference-unknown", "Host not reported"],
  ["local-changes", "Local changes"],
]);

const DRIFT_FIELDS = ["cairn", "claudeConfig", "claudeCode", "codex"] as const satisfies readonly DriftField[];
const ROUTING_LABEL = "Routing";
const CODEX_CONFIG_NOTE = "Revision of the config repository or linked instructions";
const NOT_REPORTED: DriftEntry = { state: "unknown", reason: "not-reported" };
const VERSIONS_NOT_REPORTED = "Versions not reported";

interface HarnessRow {
  readonly label: string;
  readonly value: string;
  /** Null for routing, which is shown but not compared. */
  readonly state: DriftState | null;
  readonly stateLabel: string | null;
  readonly note?: string;
  readonly cli?: CliDetails;
}

type CliReading = HarnessReport["codex"];

interface CliDetails {
  readonly source: string;
  readonly path: string | undefined;
  readonly alternatesLabel: string;
  readonly alternates: readonly { path: string; origin: string; version: string }[];
}

export interface HarnessView {
  readonly rows: readonly HarnessRow[];
  readonly drifted: boolean;
  /** One phrase per outdated field, for the badge's tooltip. */
  readonly summary: string;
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

function revisionText(value: Readonly<{ commit: string; dirty: boolean }>): string {
  return value.dirty ? `${value.commit.slice(0, 7)}, local changes` : value.commit.slice(0, 7);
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
    case "claudeConfig":
      return readingText(report.claudeConfig, revisionText);
    case "claudeCode":
      return readingText(report.claudeCode, (value) => value.version);
    case "codex":
      return `${readingText(report.codex, (value) => value.version)}; config ${readingText(report.codexConfig, revisionText)}`;
  }
}

/** The member's own value for the tooltip; the host's value is on the host's own row. */
function tooltipValue(field: DriftField, report: HarnessReport): string {
  switch (field) {
    case "claudeConfig":
      return readingText(report.claudeConfig, (value) => value.commit.slice(0, 7));
    case "codex": {
      // The verdict is the worse of version and config, so an unread version can sit beside a config that is behind.
      const config = report.codexConfig.status === "read" ? `config ${report.codexConfig.value.commit.slice(0, 7)}` : undefined;
      if (report.codex.status !== "read") return config ?? fieldValue(field, report);
      return config === undefined ? report.codex.value.version : `${report.codex.value.version} (${config})`;
    }
    default:
      return fieldValue(field, report);
  }
}

const RELATION_TO_HOST: Partial<Record<DriftState, string>> = { behind: "behind the host", differs: "differs from the host" };

/** The source appears separately so the version comparison stays visible. */
function shownReason(entry: DriftEntry): string | undefined {
  return entry.reason === "service-sourced" ? undefined : entry.reason;
}

function driftPhrase(field: DriftField, entry: DriftEntry, report: HarnessReport): string {
  const reason = shownReason(entry);
  const relation = reason === undefined ? RELATION_TO_HOST[entry.state] ?? HARNESS_STATE_LABELS[entry.state].toLowerCase() : reasonLabel(reason).toLowerCase();
  return `${HARNESS_FIELD_LABELS[field]} ${tooltipValue(field, report)}, ${relation}`;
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
      ...(field === "codex" ? { note: CODEX_CONFIG_NOTE } : {}),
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
    return entry.state === "behind" || (entry.state === "differs" && entry.reason !== "local-changes");
  });
  return {
    rows,
    drifted: status !== undefined && outdated.length > 0,
    summary: report === null ? VERSIONS_NOT_REPORTED : outdated.map((field) => driftPhrase(field, driftOf(field), report)).join("; "),
    stale: status?.freshness === "stale",
  };
}

/** Each drifted machine with its tooltip, for every place the fleet names a machine. */
export function driftedMachines(feeds: readonly Readonly<{ machine: string; harness?: MachineFeed["harness"] | undefined }>[]): ReadonlyMap<string, string> {
  const drifted = new Map<string, string>();
  for (const feed of feeds) {
    const view = harnessView(feed);
    if (view.drifted) drifted.set(feed.machine, view.summary);
  }
  return drifted;
}
