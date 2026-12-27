/**
 * What a machine reports about the harnesses its agents run on (CAI-2440), and how the host judges
 * it. Versions, revisions, host:port and CLI install paths travel: the primary's executable path and
 * each alternate's path, origin and version. A cwd, CLI home, PATH, raw output, query, environment
 * value or credential never does. The paths the agent-config sync left alone (`skipped`) travel. The one free text, the agent-config sync's reason, is one line of at
 * most 200 characters with keys removed by the connector before it is sent.
 *
 * The Claude, Codex, Muse and agy readings come from the default pane in the spawn root (the hourly
 * environment probe), not from the connector service's PATH. That pane stands for the machine; the
 * launch check in each lane's own pane is the per-lane authority. A reading with no `source` came
 * from the service: older connectors send none, and older sidecars rebuild a reading from `status` and `value` only, so they drop `source`,
 * `path` and `alternates` without a protocol bump.
 */

export const HARNESS_UNKNOWN_REASONS = [
  "not-installed",
  "not-a-release",
  "command-failed",
  "timed-out",
  "unparsed",
  "not-a-file",
] as const;
type HarnessUnknownReason = (typeof HARNESS_UNKNOWN_REASONS)[number];

export type HarnessReading<Value> =
  | Readonly<{ status: "read"; value: Value }>
  | Readonly<{ status: "unknown"; reason: HarnessUnknownReason }>;

/** What agent-config's last sync run recorded. A failed run can name a commit that is not installed. */
export type HarnessAgentConfig = Readonly<{
  result: "success" | "failed";
  commit: string | null;
  time: string;
  reason: string;
  /** Paths the run left as they were; absent means none. */
  skipped?: string[];
}>;
export const AGENT_CONFIG_REASON_MAX = 200;
/** The sync runs hourly, so a run this old means one was missed. */
const AGENT_CONFIG_RUN_MAX_AGE_MS = 2 * 60 * 60_000;
/** `generation` is the release's commit count, null when git could not count it. */
export type HarnessRelease = Readonly<{ version: string; build: string; generation: number | null }>;
export type HarnessVersion = Readonly<{ version: string }>;
export type HarnessRoute =
  | Readonly<{ kind: "endpoint"; host: string; port: number }>
  | Readonly<{ kind: "not-set" }>;

export const HARNESS_CLIS = ["claude", "codex", "muse", "agy"] as const;
export type HarnessCli = (typeof HARNESS_CLIS)[number];
type HarnessCliSource = "pane" | "service";
type HarnessCopyOrigin = "pane" | "service" | "both";
/** Copies past this many are counted in `alternatesTruncated`, not listed. */
export const HARNESS_ALTERNATES_CAP = 8;
const HARNESS_PATH_MAX = 1024;
export type HarnessCliCopy = Readonly<{ path: string; origin: HarnessCopyOrigin; version: HarnessReading<HarnessVersion> }>;
/** Absent `alternates` means not checked and `[]` means none; a primary that is not a file has no `path`. */
export type HarnessCliReading = HarnessReading<HarnessVersion> & Readonly<{
  source?: HarnessCliSource;
  path?: string;
  alternates?: HarnessCliCopy[];
  alternatesTruncated?: Readonly<{ total: number }>;
}>;

export type HarnessReport = Readonly<{
  cairn: HarnessReading<HarnessRelease>;
  agentConfig: HarnessReading<HarnessAgentConfig>;
  claudeCode: HarnessCliReading;
  codex: HarnessCliReading;
  muse?: HarnessCliReading;
  agy?: HarnessCliReading;
  routing: Readonly<{ claude: HarnessReading<HarnessRoute>; codex: HarnessReading<HarnessRoute> }>;
}>;

/** The fields the host compares. Routing is shown but not compared: machines route differently by design. */
export const HARNESS_DRIFT_FIELDS = ["cairn", "agentConfig", "claudeCode", "codex"] as const;
type HarnessDriftField = (typeof HARNESS_DRIFT_FIELDS)[number];
export const HARNESS_DRIFT_STATES = ["current", "behind", "ahead", "differs", "unknown", "failed"] as const;
type HarnessDriftState = (typeof HARNESS_DRIFT_STATES)[number];
type HarnessDriftReason = HarnessUnknownReason | "not-reported" | "reference-unknown" | "local-changes" | "service-sourced"
  | "report-stale" | "head-unknown" | "head-older" | "sync-old";
export type HarnessFieldDrift = Readonly<{ state: HarnessDriftState; reason?: HarnessDriftReason }>;
export type HarnessDrift = Readonly<Record<HarnessDriftField, HarnessFieldDrift>>;

const COMMIT_PATTERN = /^[0-9a-f]{40}$/u;
const VERSION_PATTERN = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:[-+][0-9A-Za-z.-]{1,32})?$/u;
const BUILD_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/u;
const HOST_LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
const HOST_PATTERN = new RegExp(`^(?:${HOST_LABEL}(?:\\.${HOST_LABEL})*|\\[[0-9A-Fa-f:.]{2,45}\\])$`, "u");
const VERSION_IN_TEXT = /(?:^|[^0-9A-Za-z.])(\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]{1,32})?)(?![0-9A-Za-z.])/u;

export function isHarnessVersion(value: unknown): value is string {
  return typeof value === "string" && VERSION_PATTERN.test(value);
}

/** The first x.y.z in a CLI's `--version` output, or undefined when it prints none. */
export function harnessVersionIn(text: string): string | undefined {
  const found = VERSION_IN_TEXT.exec(text)?.[1];
  return found !== undefined && isHarnessVersion(found) ? found : undefined;
}

function isHost(value: unknown): value is string {
  return typeof value === "string" && value.length <= 253 && HOST_PATTERN.test(value);
}

function isPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65_535;
}

const DEFAULT_PORTS: ReadonlyMap<string, number> = new Map([["http:", 80], ["https:", 443], ["ws:", 80], ["wss:", 443]]);

/** Reduces a base URL to its host and port; the user part, path and query never leave this function. */
export function harnessRouteFromUrl(text: string): HarnessReading<HarnessRoute> {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return { status: "unknown", reason: "unparsed" };
  }
  const port = url.port === "" ? DEFAULT_PORTS.get(url.protocol) : Number(url.port);
  const host = url.hostname;
  return isHost(host) && isPort(port)
    ? { status: "read", value: { kind: "endpoint", host, port } }
    : { status: "unknown", reason: "unparsed" };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isGeneration(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

const UNPARSED = { status: "unknown", reason: "unparsed" } as const;

/** A reading this build cannot parse becomes unknown, so a newer connector's field never costs the report. */
function readingOf<Value>(value: unknown, parseValue: (raw: Record<string, unknown>) => Value | undefined): HarnessReading<Value> {
  if (!isObject(value)) return UNPARSED;
  if (value.status === "unknown") {
    return HARNESS_UNKNOWN_REASONS.find((reason) => reason === value.reason) === undefined
      ? UNPARSED
      : { status: "unknown", reason: value.reason as HarnessUnknownReason };
  }
  if (value.status !== "read" || !isObject(value.value)) return UNPARSED;
  const parsed = parseValue(value.value);
  return parsed === undefined ? UNPARSED : { status: "read", value: parsed };
}

/** Undefined when the value is not a sync run; only a failed run may name no commit. */
export function parseHarnessAgentConfig(raw: Record<string, unknown>): HarnessAgentConfig | undefined {
  const { result, commit, time, reason, skipped } = raw;
  if (result !== "success" && result !== "failed") return undefined;
  if (!(commit === null && result === "failed") && !(typeof commit === "string" && COMMIT_PATTERN.test(commit))) return undefined;
  if (typeof time !== "string" || Number.isNaN(Date.parse(time))) return undefined;
  if (typeof reason !== "string" || reason.length > AGENT_CONFIG_REASON_MAX) return undefined;
  if (skipped !== undefined && !(Array.isArray(skipped) && skipped.every(path => typeof path === "string" && path !== ""))) return undefined;
  return { result, commit, time, reason, ...(skipped === undefined ? {} : { skipped: skipped as string[] }) };
}

function releaseOf(raw: Record<string, unknown>): HarnessRelease | undefined {
  return isHarnessVersion(raw.version) && typeof raw.build === "string" && BUILD_PATTERN.test(raw.build)
    && isGeneration(raw.generation)
    ? { version: raw.version, build: raw.build, generation: raw.generation }
    : undefined;
}

function versionOf(raw: Record<string, unknown>): HarnessVersion | undefined {
  return isHarnessVersion(raw.version) ? { version: raw.version } : undefined;
}

const CONTROL_CHARACTER = /\p{Cc}/u;
const WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:\\|\\\\[^\\/]+\\[^\\/]+\\)/u;

/**
 * An absolute install path naming the CLI, judged by the path's own shape and never by the host's
 * `path.isAbsolute`: a Windows member's path reaches a POSIX host and the other way round.
 */
export function isHarnessCliPath(path: unknown, cli: HarnessCli): path is string {
  if (typeof path !== "string" || path.length > HARNESS_PATH_MAX || CONTROL_CHARACTER.test(path)) return false;
  if (path.startsWith("/")) return path.slice(path.lastIndexOf("/") + 1) === cli;
  const name = path.split(/[\\/]/u).at(-1) ?? "";
  return WINDOWS_ABSOLUTE.test(path) && new RegExp(`^${cli}(?:\\.(?:exe|cmd|bat|ps1))?$`, "iu").test(name);
}

function copyOf(value: unknown, cli: HarnessCli): HarnessCliCopy | undefined {
  if (!isObject(value) || !isHarnessCliPath(value.path, cli)) return undefined;
  const origin = value.origin;
  return origin === "pane" || origin === "service" || origin === "both"
    ? { path: value.path, origin, version: readingOf(value.version, versionOf) }
    : undefined;
}

/** Rebuilds a CLI reading; one bad alternate voids the alternates and nothing else. */
export function parseHarnessCliReading(value: unknown, cli: HarnessCli): HarnessCliReading {
  const reading = readingOf(value, versionOf);
  if (!isObject(value)) return reading;
  const copies = Array.isArray(value.alternates) && value.alternates.length <= HARNESS_ALTERNATES_CAP
    ? value.alternates.map(entry => copyOf(entry, cli)) : undefined;
  const alternates = copies?.every(copy => copy !== undefined) === true ? copies as HarnessCliCopy[] : undefined;
  const total = isObject(value.alternatesTruncated) ? value.alternatesTruncated.total : undefined;
  const truncated = alternates !== undefined && typeof total === "number" && Number.isSafeInteger(total) && total > alternates.length;
  return {
    ...reading,
    ...(value.source === "pane" ? { source: "pane" as const } : {}),
    ...(isHarnessCliPath(value.path, cli) ? { path: value.path } : {}),
    ...(alternates === undefined ? {} : { alternates }),
    ...(truncated ? { alternatesTruncated: { total } } : {}),
  };
}

function routeOf(raw: Record<string, unknown>): HarnessRoute | undefined {
  if (raw.kind === "not-set") return { kind: "not-set" };
  return raw.kind === "endpoint" && isHost(raw.host) && isPort(raw.port)
    ? { kind: "endpoint", host: raw.host, port: raw.port }
    : undefined;
}

/**
 * Rebuilds a report from known keys only, so nothing a sender adds is passed on. Throws when the
 * value is not a report at all; a single bad field reads as unknown instead.
 */
export function parseHarnessReport(value: unknown): HarnessReport {
  if (!isObject(value) || !isObject(value.routing)) throw new Error("invalid harness report");
  return {
    cairn: readingOf(value.cairn, releaseOf),
    agentConfig: readingOf(value.agentConfig, parseHarnessAgentConfig),
    claudeCode: parseHarnessCliReading(value.claudeCode, "claude"),
    codex: parseHarnessCliReading(value.codex, "codex"),
    ...(value.muse === undefined ? {} : { muse: parseHarnessCliReading(value.muse, "muse") }),
    ...(value.agy === undefined ? {} : { agy: parseHarnessCliReading(value.agy, "agy") }),
    routing: { claude: readingOf(value.routing.claude, routeOf), codex: readingOf(value.routing.codex, routeOf) },
  };
}

function compareNumbers(reference: number, reported: number): HarnessFieldDrift {
  if (reported === reference) return { state: "current" };
  return { state: reported < reference ? "behind" : "ahead" };
}

function compareVersions(reference: string, reported: string): HarnessFieldDrift {
  if (reference === reported) return { state: "current" };
  const referenceParts = VERSION_PATTERN.exec(reference);
  const reportedParts = VERSION_PATTERN.exec(reported);
  if (referenceParts === null || reportedParts === null) return { state: "differs" };
  for (const index of [1, 2, 3]) {
    const order = compareNumbers(Number(referenceParts[index]), Number(reportedParts[index]));
    if (order.state !== "current") return order;
  }
  return { state: "differs" };
}

function compareReleases(reference: HarnessRelease, reported: HarnessRelease): HarnessFieldDrift {
  if (reference.build === reported.build) return { state: "current" };
  if (reference.generation === null || reported.generation === null || reference.generation === reported.generation) {
    return { state: "differs" };
  }
  return compareNumbers(reference.generation, reported.generation);
}

function compareReadings<Value>(
  reference: HarnessReading<Value> | undefined,
  reported: HarnessReading<Value> | undefined,
  compare: (referenceValue: Value, reportedValue: Value) => HarnessFieldDrift,
): HarnessFieldDrift {
  if (reported === undefined) return { state: "unknown", reason: "not-reported" };
  if (reported.status === "unknown") return { state: "unknown", reason: reported.reason };
  if (reference === undefined || reference.status === "unknown") return { state: "unknown", reason: "reference-unknown" };
  return compare(reference.value, reported.value);
}

/** A service-sourced reading keeps today's comparison under its own reason, since no lane may run that copy. */
function compareCli(reference: HarnessCliReading | undefined, reported: HarnessCliReading | undefined): HarnessFieldDrift {
  const drift = compareReadings(reference, reported, (referenceValue, reportedValue) =>
    compareVersions(referenceValue.version, reportedValue.version));
  return reported?.status === "read" && reported.source !== "pane" && drift.reason === undefined
    ? { ...drift, reason: "service-sourced" } : drift;
}

/**
 * Judges a machine's report against the host's. Pure: the answer depends on the pair alone. A side
 * that is missing or unreadable is unknown, never current.
 */
export function classifyHarness(reference: HarnessReport | undefined, reported: HarnessReport | undefined): Omit<HarnessDrift, "agentConfig"> {
  return {
    cairn: compareReadings(reference?.cairn, reported?.cairn, compareReleases),
    claudeCode: compareCli(reference?.claudeCode, reported?.claudeCode),
    codex: compareCli(reference?.codex, reported?.codex),
  };
}

/** The newest commit of agent-config's master, and when the request for it started. */
export type AgentConfigHead = Readonly<{ commit: string; requestedAt: number }>;

/** Judges a machine's installed agent-config against master, without the host's report. The first match wins. */
export function classifyAgentConfig(input: Readonly<{
  report: HarnessReport | undefined;
  fresh: boolean;
  head: AgentConfigHead | undefined;
  now: number;
}>): HarnessFieldDrift {
  const { report, fresh, head, now } = input;
  if (report === undefined) return { state: "unknown", reason: "not-reported" };
  if (!fresh) return { state: "unknown", reason: "report-stale" };
  const reading = report.agentConfig;
  if (reading.status === "unknown") return { state: "unknown", reason: reading.reason };
  const run = reading.value;
  if (run.result === "failed") return { state: "failed" };
  if (head === undefined) return { state: "unknown", reason: "head-unknown" };
  // A head asked for before the run may be older than what the run installed.
  if (run.commit !== head.commit) {
    return head.requestedAt < Date.parse(run.time) ? { state: "unknown", reason: "head-older" } : { state: "behind" };
  }
  if ((run.skipped?.length ?? 0) > 0) return { state: "differs", reason: "local-changes" };
  return now - Date.parse(run.time) > AGENT_CONFIG_RUN_MAX_AGE_MS ? { state: "unknown", reason: "sync-old" } : { state: "current" };
}
