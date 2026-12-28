import { UNRECORDED_LAUNCH_VALUE } from "@cairn/contract";

// Use a hyphen-minus: house style bans em dashes in rendered text too.
const LAUNCH_PLACEHOLDER = "-";

/** A recorded absence is as real as a value, so it gets a mark rather than an empty cell. */
function launchDisplayText(value: string | undefined): string {
  if (value === undefined || value.length === 0 || value === UNRECORDED_LAUNCH_VALUE) {
    return LAUNCH_PLACEHOLDER;
  }
  return value;
}

type LaunchValues = Readonly<{ harness?: string; model?: string; effort?: string }>;
type LaunchRow = Readonly<{ harness?: string; agentKind?: string; model?: string; effort?: string }>;
type SourcedRow = LaunchRow & Readonly<{ modelSource?: string; effortSource?: string }>;

/** Harness, model and effort as recorded, placeholders included: the hover text's full values. */
function launchLineText(launch: LaunchValues): string {
  return [launch.harness, launch.model, launch.effort]
    .map((value) => launchDisplayText(value))
    .join(" · ");
}

const CLAUDE_MODEL_PREFIX = "claude-";

function shortHarnessText(harness: string | undefined): string {
  const text = launchDisplayText(harness);
  return text === "claude" ? "CC" : text;
}

function shortModelText(model: string | undefined): string {
  const text = launchDisplayText(model);
  return text.startsWith(CLAUDE_MODEL_PREFIX) && text.length > CLAUDE_MODEL_PREFIX.length
    ? text.slice(CLAUDE_MODEL_PREFIX.length)
    : text;
}

/**
 * The harness falls back to the snapshot-derived kind, which is an observation rather than a
 * guess about what the spawn asked for.
 */
function recordedLaunch(row: LaunchRow): LaunchValues {
  const harness = row.harness ?? row.agentKind;
  return {
    ...harness === undefined ? {} : { harness },
    ...row.model === undefined ? {} : { model: row.model },
    ...row.effort === undefined ? {} : { effort: row.effort },
  };
}

/** Short names for a rail row or an agent header: `CC` for Claude Code, a model without `claude-`. */
export function launchPartsForRow(row: LaunchRow): Readonly<{ harness: string; model: string; effort: string }> {
  const launch = recordedLaunch(row);
  return {
    harness: shortHarnessText(launch.harness),
    model: shortModelText(launch.model),
    effort: launchDisplayText(launch.effort),
  };
}

/** One line for a rail row or an agent header: harness, model and effort, placeholders included. */
export function launchLineForRow(
  row: SourcedRow & Readonly<{ permissionMode?: "bypass" }>,
  options: Readonly<{ markBypass?: boolean; markEffortSource?: boolean }> = {},
): string {
  const parts = launchPartsForRow(row);
  const mark = row.effortSource === "at-start" ? " at start" : row.effortSource === "unconfirmed" ? ", changing" : "";
  const effort = options.markEffortSource === true && parts.effort !== LAUNCH_PLACEHOLDER
    ? `${parts.effort}${mark}`
    : parts.effort;
  const line = [parts.harness, parts.model, effort].join(" · ");
  return row.permissionMode === "bypass" && options.markBypass !== false ? `${line} · bypass` : line;
}

const LAUNCH_SOURCE_TEXT = {
  requested: "as launched",
  observed: "read from the process",
} as const;

/** The hover text: the full recorded values, plus where its values came from when the sidecar says. */
export function launchTitleForRow(
  row: SourcedRow & Readonly<{ launchSource?: string }>,
): string {
  const launch = recordedLaunch(row);
  const line = launchLineText(launch);
  const shown = [[launch.model, row.modelSource], [launch.effort, row.effortSource]]
    .filter(([value]) => launchDisplayText(value) !== LAUNCH_PLACEHOLDER);
  const live = shown.filter(([, from]) => from === "live").length;
  // A mix of the two has no one source to name.
  const source = live > 0 ? (live === shown.length ? "from the last answer" : undefined)
    : row.launchSource === "requested" || row.launchSource === "observed" ? LAUNCH_SOURCE_TEXT[row.launchSource]
      : undefined;
  return source === undefined ? line : `${line} (${source})`;
}
