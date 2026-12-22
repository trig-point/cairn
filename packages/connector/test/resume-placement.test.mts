import assert from "node:assert/strict";
import test from "node:test";
import { resolveResumePlacement, type SavedPlacement, type WirePlacement } from "../src/resume-placement.ts";

const SAVED_ID = "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d";
const WIRE_ID = "3c9a1f2e-5b6d-4e7f-8a9b-0c1d2e3f4a5b";
const savedOrch: SavedPlacement = { kind: "saved", fields: { agentRole: "orchestrator", parentName: "orch", parentNode: null, parentAgentId: SAVED_ID } };
const noSettings: SavedPlacement = { kind: "unknown", reason: "no settings" };

// Written by hand from the CAI-6301 placement table: [row, wire, saved, expected placement, expected diagnostics].
const rows: ReadonlyArray<readonly [string, WirePlacement, SavedPlacement, Readonly<Record<string, unknown>>, readonly string[]]> = [
  ["R1 a wire role wins", { agentRole: "director", parentAgentId: null }, savedOrch,
    { agentRole: "director", parentName: null, parentNode: null, parentAgentId: null, roster: "clear" }, []],
  ["R2 a null role is none", { agentRole: null, parentAgentId: null }, savedOrch,
    { agentRole: null, parentName: null, parentNode: null, parentAgentId: null, roster: "clear" }, []],
  ["R4 a saved none role needs no diagnostic", { parentAgentId: null }, { kind: "saved", fields: { agentRole: null } },
    { agentRole: null, parentName: null, parentNode: null, parentAgentId: null, roster: "clear" }, []],
  ["R5 an unreadable store names its reason", { parentAgentId: null }, { kind: "unknown", reason: "store unreadable" },
    { parentName: null, parentNode: null, parentAgentId: null, roster: "clear" },
    ["Saved role unavailable for lane-a (store unreadable). Using the role its name implies."]],
  ["P1b an ID with no name keeps the roster and omits the name", { agentRole: "lane", parentAgentId: WIRE_ID }, savedOrch,
    { agentRole: "lane", parentAgentId: WIRE_ID, roster: "keep" }, []],
  ["P1c nothing on the wire uses the saved parent", {}, savedOrch,
    { agentRole: "orchestrator", parentName: "orch", parentNode: null, parentAgentId: SAVED_ID, roster: "keep" }, []],
  ["P1c an ambiguous record keeps the roster and says so", { agentRole: "lane" }, { kind: "unknown", reason: "ambiguous record" },
    { agentRole: "lane", roster: "keep" }, ["Parent of lane-a unknown (ambiguous record); its roster entry is kept."]],
  ["P2 a wire ID wins over the saved one", { parentName: "orch", parentAgentId: WIRE_ID }, savedOrch,
    { agentRole: "orchestrator", parentName: "orch", parentNode: null, parentAgentId: WIRE_ID, roster: "set" }, []],
  ["P3 a null ID is a parent without one", { parentName: "orch", parentAgentId: null }, savedOrch,
    { agentRole: "orchestrator", parentName: "orch", parentNode: null, parentAgentId: null, roster: "set" }, []],
  ["P4 the same parent keeps the saved ID", { parentName: "orch" }, savedOrch,
    { agentRole: "orchestrator", parentName: "orch", parentNode: null, parentAgentId: SAVED_ID, roster: "set" }, []],
  ["P5 the same parent keeps a saved none ID", { parentName: "orch" },
    { kind: "saved", fields: { agentRole: "lane", parentName: "orch", parentNode: null, parentAgentId: null } },
    { agentRole: "lane", parentName: "orch", parentNode: null, parentAgentId: null, roster: "set" }, []],
  ["P6 a renamed parent loses the saved ID", { parentName: "new-orch" }, savedOrch,
    { agentRole: "orchestrator", parentName: "new-orch", parentNode: null, roster: "set" },
    ["Parent of lane-a changed to new-orch; its Cairn ID is unknown."]],
  ["P6 a namesake on another node loses the saved ID", { parentName: "orch", parentNode: "node-b" }, savedOrch,
    { agentRole: "orchestrator", parentName: "orch", parentNode: "node-b", roster: "set" },
    ["Parent of lane-a changed to orch on node-b; its Cairn ID is unknown."]],
  ["P7 a record without settings cannot compare parents", { agentRole: "lane", parentName: "orch" }, noSettings,
    { agentRole: "lane", parentName: "orch", parentNode: null, roster: "set" },
    ["Saved parent unavailable for lane-a (no settings); orch has no known Cairn ID."]],
  ["a new conversation has nothing saved and reports nothing", { parentName: "orch" }, { kind: "new" },
    { parentName: "orch", parentNode: null, roster: "set" }, []],
  ["a new conversation with no parent sent clears the roster and saves no parent", {}, { kind: "new" }, { roster: "clear" }, []],
  ["a new conversation with only a parent ID clears the roster and saves the ID alone", { parentAgentId: WIRE_ID }, { kind: "new" },
    { parentAgentId: WIRE_ID, roster: "clear" }, []],
];

for (const [row, wire, saved, placement, diagnostics] of rows) {
  void test(`resume placement table: ${row}`, () => {
    assert.deepEqual(resolveResumePlacement("lane-a", wire, saved), { placement, diagnostics });
  });
}
