/**
 * The fleet settings screen reads this view rather than the feed directly. The feed carries pinned key
 * names only; values and actions arrive through the view once read and write paths exist.
 */

import type { FleetSettings } from "@cairn/contract/fleet";

import { harnessView, type HarnessView } from "../../../shared/fleet/harness.ts";
import type { MachineFeed } from "../../../shared/fleet/model.ts";
import type { UpdatableMachine } from "../../../shared/fleet/machine-updates.ts";

export type FleetSettingsReading = Omit<FleetSettings, "error"> & { readonly error?: FleetSettings["error"] | undefined };
export type FleetSettingsRecordState = FleetSettings["recordState"];
type FleetSettingsError = NonNullable<FleetSettings["error"]>;
export type FleetDefaultsSourceState = "ready" | "missing" | "unreadable" | "malformed";

export interface FleetDefaultsSourceReading {
  readonly state: FleetDefaultsSourceState;
  readonly version: string | null;
}

/** The slice of a machine's feed status this screen reads; a MachineFeed satisfies it. */
export interface FleetSettingsFeedInput {
  readonly machine: string;
  readonly machineName?: string | undefined;
  readonly fleetSettings?: FleetSettingsReading;
  readonly fleetDefaultsSource?: FleetDefaultsSourceReading;
  readonly harness?: MachineFeed["harness"] | undefined;
  readonly feed?: MachineFeed["feed"] | undefined;
  readonly unavailable?: MachineFeed["unavailable"];
  readonly actionCapabilities?: MachineFeed["actionCapabilities"];
  readonly updateCommand?: MachineFeed["updateCommand"];
  readonly updateBuild?: MachineFeed["updateBuild"];
  readonly updateBlocked?: MachineFeed["updateBlocked"];
  readonly hostUpdate?: MachineFeed["hostUpdate"];
}

interface FleetSettingDefault {
  readonly key: string;
  readonly value: string;
}

/** A null value means the screen has not received it yet. */
interface MachinePin {
  readonly key: string;
  readonly local: string | null;
  readonly default: string | null;
}

/** An absent handler means the action is not wired; its control renders disabled. */
export interface FleetSettingsActions {
  readonly onPin?: (machine: string, key: string, value: string) => void;
  readonly onResetKey?: (machine: string, key: string) => void;
  readonly onResetMachine?: (machine: string) => void;
  readonly onEditDefault?: (key: string, value: string) => void;
}

export interface FleetSettingsMachine {
  readonly machine: string;
  readonly machineName?: string | undefined;
  /** Null when the machine has not reported its settings. */
  readonly settings: FleetSettingsReading | null;
  readonly pins: readonly MachinePin[];
  /** Caller-supplied local values: the only values shown for a machine with no readable record. */
  readonly knownValues: readonly MachinePin[];
  readonly harness: HarnessView;
  readonly update: UpdatableMachine;
}

export interface FleetSettingsView {
  /** Null when no read path has supplied the fleet defaults. */
  readonly defaults: readonly FleetSettingDefault[] | null;
  readonly defaultsSource: FleetDefaultsSourceReading | null;
  readonly machines: readonly FleetSettingsMachine[];
  readonly actions: FleetSettingsActions;
}

export interface FleetSettingsViewOptions {
  readonly defaults?: readonly FleetSettingDefault[] | null;
  /** Known pin values by machine; a pinned key missing here shows as not known. */
  readonly pinValues?: ReadonlyMap<string, readonly MachinePin[]>;
  readonly actions?: FleetSettingsActions;
}

function pinsFor(
  machine: string,
  settings: FleetSettingsReading | null,
  defaults: readonly FleetSettingDefault[] | null,
  pinValues: ReadonlyMap<string, readonly MachinePin[]> | undefined,
): MachinePin[] {
  if (settings === null) {
    return [];
  }
  const knownPins = pinValues?.get(machine) ?? [];
  return [...new Set(settings.pinned)].map((key) => {
    const knownPin = knownPins.find((pin) => pin.key === key);
    if (knownPin !== undefined) {
      return knownPin;
    }
    const defaultValue = defaults?.find((entry) => entry.key === key)?.value ?? null;
    return { key, local: null, default: defaultValue };
  });
}

export function fleetSettingsView(
  feeds: readonly FleetSettingsFeedInput[],
  options: FleetSettingsViewOptions = {},
): FleetSettingsView {
  const defaults = options.defaults ?? null;
  const defaultsSource = feeds.find((feed) => feed.fleetDefaultsSource !== undefined)
    ?.fleetDefaultsSource ?? null;
  const machines = feeds.map((feed) => {
    const settings = feed.fleetSettings ?? null;
    return {
      machine: feed.machine,
      ...(feed.machineName === undefined ? {} : { machineName: feed.machineName }),
      settings,
      pins: pinsFor(feed.machine, settings, defaults, options.pinValues),
      knownValues: options.pinValues?.get(feed.machine) ?? [],
      harness: harnessView(feed),
      update: feed,
    };
  });
  return { defaults, defaultsSource, machines, actions: options.actions ?? {} };
}

export function pinnedMachineNames(feeds: readonly FleetSettingsFeedInput[]): ReadonlySet<string> {
  return new Set(
    feeds
      .filter((feed) => (feed.fleetSettings?.pinned.length ?? 0) > 0)
      .map((feed) => feed.machine),
  );
}

/** Machines pinning each key, in fleet order. */
export function pinningMachinesByKey(
  machines: readonly FleetSettingsMachine[],
): ReadonlyMap<string, readonly string[]> {
  const byKey = new Map<string, string[]>();
  for (const machine of machines) {
    for (const pin of machine.pins) {
      byKey.set(pin.key, [...(byKey.get(pin.key) ?? []), machine.machine]);
    }
  }
  return byKey;
}

export function pinnedCountLabel(count: number): string {
  return `${count} pinned`;
}

export const RECORD_STATE_LABELS = {
  present: null,
  absent: "No record",
  unreadable: "Unreadable",
  malformed: "Malformed",
  failed: "Failed",
} as const satisfies Record<FleetSettingsRecordState, string | null>;

/** How an unpinned key reads under each record state. Only a present record proves it is on the default. */
export const RECORD_STATE_UNPINNED_ROW = {
  present: "default",
  absent: "unknown",
  unreadable: "unknown",
  malformed: "unknown",
  failed: "unknown",
} as const satisfies Record<FleetSettingsRecordState, MachineSettingRowState>;

export const FLEET_SETTINGS_ERROR_LABELS = {
  "file-missing": "File missing",
  "file-incomplete": "File incomplete",
  "file-unreadable": "File unreadable",
  "file-malformed": "File malformed",
  "record-unreadable": "Record unreadable",
  "record-malformed": "Record malformed",
  "record-foreign": "Foreign record",
  "apply-failed": "Apply failed",
  "observation-failed": "Observation failed",
} as const satisfies Record<FleetSettingsError, string>;

export function machineValuesKnown(settings: FleetSettingsReading | null): boolean {
  return settings !== null && RECORD_STATE_UNPINNED_ROW[settings.recordState] === "default";
}

export const DEFAULTS_SOURCE_LABELS = {
  ready: null,
  missing: "Defaults missing",
  unreadable: "Defaults unreadable",
  malformed: "Defaults malformed",
} as const satisfies Record<FleetDefaultsSourceState, string | null>;

const NOT_REPORTED_LABEL = "Not reported";
const STALE_LABEL = "Stale";

/** One short label per unusual machine state; empty for an ordinary machine. */
export function machineStateLabels(settings: FleetSettingsReading | null): string[] {
  if (settings === null) {
    return [NOT_REPORTED_LABEL];
  }
  const labels: string[] = [];
  const recordLabel = RECORD_STATE_LABELS[settings.recordState];
  if (recordLabel !== null) {
    labels.push(recordLabel);
  }
  if (settings.freshness === "stale") {
    labels.push(STALE_LABEL);
  }
  if (settings.error !== undefined) {
    labels.push(FLEET_SETTINGS_ERROR_LABELS[settings.error]);
  }
  return labels;
}

export function defaultsSourceLabel(source: FleetDefaultsSourceReading | null): string | null {
  return source === null ? null : DEFAULTS_SOURCE_LABELS[source.state];
}

const SETTING_ROLE_GROUPS = [
  { prefix: "MODEL_", label: "Model" },
  { prefix: "EFFORT_", label: "Effort" },
  { prefix: "POOL_", label: "Pool" },
] as const;
const OTHER_ROLE_GROUP_LABEL = "Other";

export interface SettingRoleGroup<Entry> {
  readonly label: string;
  readonly entries: readonly Entry[];
}

/** Groups by role prefix in a fixed order, sorting keys within a group; empty groups are dropped. */
export function groupByRole<Entry>(
  entries: readonly Entry[],
  keyOf: (entry: Entry) => string,
): SettingRoleGroup<Entry>[] {
  const sorted = [...entries].sort((left, right) => keyOf(left).localeCompare(keyOf(right)));
  const prefixed = SETTING_ROLE_GROUPS.map((group) => ({
    label: group.label,
    entries: sorted.filter((entry) => keyOf(entry).startsWith(group.prefix)),
  }));
  const other = sorted.filter((entry) => (
    !SETTING_ROLE_GROUPS.some((group) => keyOf(entry).startsWith(group.prefix))
  ));
  return [...prefixed, { label: OTHER_ROLE_GROUP_LABEL, entries: other }]
    .filter((group) => group.entries.length > 0);
}

export interface FleetDefaultRow {
  readonly key: string;
  readonly value: string | null;
  readonly pinnedBy: readonly string[];
}

/** Every default, plus any key a machine pins that the defaults do not list yet. */
export function fleetDefaultRows(view: FleetSettingsView): FleetDefaultRow[] {
  const pinnedBy = pinningMachinesByKey(view.machines);
  const keys = [...new Set([
    ...(view.defaults ?? []).map((entry) => entry.key),
    ...pinnedBy.keys(),
  ])];
  return keys.map((key) => ({
    key,
    value: view.defaults?.find((entry) => entry.key === key)?.value ?? null,
    pinnedBy: pinnedBy.get(key) ?? [],
  }));
}

type MachineSettingRowState = "default" | "pinned" | "unknown";

export interface MachineSettingRow {
  readonly key: string;
  readonly effective: string | null;
  readonly default: string | null;
  readonly state: MachineSettingRowState;
}

export function machineSettingRows(
  view: FleetSettingsView,
  machine: FleetSettingsMachine,
): MachineSettingRow[] {
  const valuesKnown = machineValuesKnown(machine.settings);
  const keys = [...new Set([
    ...(view.defaults ?? []).map((entry) => entry.key),
    ...machine.pins.map((pin) => pin.key),
    ...(valuesKnown ? [] : machine.knownValues.map((known) => known.key)),
  ])];
  return keys.map((key) => {
    const defaultValue = view.defaults?.find((entry) => entry.key === key)?.value ?? null;
    if (!valuesKnown) {
      const known = machine.knownValues.find((candidate) => candidate.key === key);
      return { key, effective: known?.local ?? null, default: defaultValue, state: "unknown" };
    }
    const pin = machine.pins.find((candidate) => candidate.key === key);
    return pin === undefined
      ? { key, effective: defaultValue, default: defaultValue, state: "default" }
      : { key, effective: pin.local, default: pin.default ?? defaultValue, state: "pinned" };
  });
}
