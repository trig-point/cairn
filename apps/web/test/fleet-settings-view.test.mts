import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULTS_SOURCE_LABELS,
  FLEET_SETTINGS_ERROR_LABELS,
  RECORD_STATE_LABELS,
  RECORD_STATE_UNPINNED_ROW,
  fleetDefaultRows,
  fleetSettingsView,
  machineSettingRows,
  machineValuesKnown,
  pinnedCountLabel,
  pinningMachinesByKey,
  type FleetSettingsReading,
} from "../src/features/settings/fleet/model.ts";

function reading(overrides: Partial<FleetSettingsReading> = {}): FleetSettingsReading {
  return {
    family: "models",
    appliedVersion: "v1",
    pinned: [],
    recordState: "present",
    freshness: "current",
    ...overrides,
  };
}

const defaults = [
  { key: "MODEL_LANE", value: "claude-opus-5-5" },
  { key: "EFFORT_LANE", value: "medium" },
];

void test("known pin values replace the placeholder for that machine only", () => {
  const view = fleetSettingsView(
    [
      { machine: "jetliner", fleetSettings: reading({ pinned: ["MODEL_LANE"] }) },
      { machine: "mac", fleetSettings: reading({ pinned: ["MODEL_LANE"] }) },
    ],
    {
      defaults,
      pinValues: new Map([
        ["jetliner", [{ key: "MODEL_LANE", local: "claude-sonnet-5-5", default: "claude-opus-5-5" }]],
      ]),
    },
  );
  assert.deepEqual(view.machines.map((machine) => machine.pins), [
    [{ key: "MODEL_LANE", local: "claude-sonnet-5-5", default: "claude-opus-5-5" }],
    [{ key: "MODEL_LANE", local: null, default: "claude-opus-5-5" }],
  ]);
});

void test("the badge counts the machines pinning a key, in fleet order", () => {
  const view = fleetSettingsView(
    [
      { machine: "jetliner", fleetSettings: reading({ pinned: ["MODEL_LANE", "EFFORT_LANE"] }) },
      { machine: "mac", fleetSettings: reading() },
      { machine: "fedora", fleetSettings: reading({ pinned: ["MODEL_LANE"] }) },
    ],
    { defaults },
  );
  const byKey = pinningMachinesByKey(view.machines);
  assert.deepEqual(byKey.get("MODEL_LANE"), ["jetliner", "fedora"]);
  assert.deepEqual(byKey.get("EFFORT_LANE"), ["jetliner"]);
  assert.equal(pinnedCountLabel(2), "2 pinned");
  assert.deepEqual(fleetDefaultRows(view), [
    { key: "MODEL_LANE", value: "claude-opus-5-5", pinnedBy: ["jetliner", "fedora"] },
    { key: "EFFORT_LANE", value: "medium", pinnedBy: ["jetliner"] },
  ]);
});

void test("machine rows show the pin as effective and the default it differs from", () => {
  const view = fleetSettingsView(
    [{ machine: "jetliner", fleetSettings: reading({ pinned: ["MODEL_LANE"] }) }],
    {
      defaults,
      pinValues: new Map([
        ["jetliner", [{ key: "MODEL_LANE", local: "claude-sonnet-5-5", default: "claude-opus-5-5" }]],
      ]),
    },
  );
  const machine = view.machines[0];
  assert.ok(machine !== undefined);
  assert.deepEqual(machineSettingRows(view, machine), [
    { key: "MODEL_LANE", effective: "claude-sonnet-5-5", default: "claude-opus-5-5", state: "pinned" },
    { key: "EFFORT_LANE", effective: "medium", default: "medium", state: "default" },
  ]);
});

void test("the record state label table covers every record state, and nothing else", () => {
  const expected = {
    present: null,
    absent: "No record",
    unreadable: "Unreadable",
    malformed: "Malformed",
    failed: "Failed",
  };
  assert.deepEqual(Object.keys(RECORD_STATE_LABELS).sort(), Object.keys(expected).sort());
  assert.deepEqual({ ...RECORD_STATE_LABELS }, expected);
});

void test("the defaults source label table covers every source state, and nothing else", () => {
  const expected = {
    ready: null,
    missing: "Defaults missing",
    unreadable: "Defaults unreadable",
    malformed: "Defaults malformed",
  };
  assert.deepEqual(Object.keys(DEFAULTS_SOURCE_LABELS).sort(), Object.keys(expected).sort());
  assert.deepEqual({ ...DEFAULTS_SOURCE_LABELS }, expected);
});

void test("the fleet settings error label table covers every error, and nothing else", () => {
  const expected = {
    "apply-failed": "Apply failed",
    "file-incomplete": "File incomplete",
    "file-malformed": "File malformed",
    "file-missing": "File missing",
    "file-unreadable": "File unreadable",
    "observation-failed": "Observation failed",
    "record-foreign": "Foreign record",
    "record-malformed": "Record malformed",
    "record-unreadable": "Record unreadable",
  };
  assert.deepEqual(Object.keys(FLEET_SETTINGS_ERROR_LABELS).sort(), Object.keys(expected).sort());
  assert.deepEqual({ ...FLEET_SETTINGS_ERROR_LABELS }, expected);
});

void test("only a present record classifies an unpinned key as default, and the table holds nothing else", () => {
  const expected = {
    present: "default",
    absent: "unknown",
    unreadable: "unknown",
    malformed: "unknown",
    failed: "unknown",
  };
  assert.deepEqual(Object.keys(RECORD_STATE_UNPINNED_ROW).sort(), Object.keys(expected).sort());
  assert.deepEqual({ ...RECORD_STATE_UNPINNED_ROW }, expected);
  assert.equal(machineValuesKnown(null), false);
  assert.equal(machineValuesKnown(reading({ freshness: "stale" })), true);
});

void test("every record state other than present yields only unknown rows, and stale keeps its rows", () => {
  for (const recordState of ["absent", "unreadable", "malformed", "failed"] as const) {
    const view = fleetSettingsView(
      [{ machine: "jetliner", fleetSettings: reading({ recordState }) }],
      { defaults },
    );
    const machine = view.machines[0];
    assert.ok(machine !== undefined);
    assert.deepEqual(
      machineSettingRows(view, machine).map((row) => [row.state, row.effective]),
      [["unknown", null], ["unknown", null]],
      recordState,
    );
  }
  const staleView = fleetSettingsView(
    [{ machine: "jetliner", fleetSettings: reading({ freshness: "stale" }) }],
    { defaults },
  );
  const staleMachine = staleView.machines[0];
  assert.ok(staleMachine !== undefined);
  assert.deepEqual(
    machineSettingRows(staleView, staleMachine).map((row) => row.state),
    ["default", "default"],
  );
});
