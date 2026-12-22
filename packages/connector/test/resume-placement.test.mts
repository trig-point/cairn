import assert from "node:assert/strict";
import test from "node:test";
import type { RestoredParent } from "../src/agent-parent-links.ts";
import { resolveResumePlacement, type SavedPlacement, type WirePlacement } from "../src/resume-placement.ts";

const KEPT_ID = "5d1c2b3a-6e7f-4a8b-9c0d-1e2f3a4b5c6d";
const WIRE_ID = "3c9a1f2e-5b6d-4e7f-8a9b-0c1d2e3f4a5b";
const OWNER_ID = "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d";
const savedLane: SavedPlacement = { kind: "saved", fields: { agentRole: "lane" }, cairnAgentId: KEPT_ID };
const created: SavedPlacement = { kind: "new" };
const unknownId = "Parent ID of lane-a unknown on this start; its environment names no parent.";

// Written by hand from the CAI-6301 table: [row, wire, saved, restored parent, expected placement, expected diagnostics].
const rows: ReadonlyArray<readonly [string, WirePlacement, SavedPlacement, RestoredParent | undefined, Readonly<Record<string, unknown>>, readonly string[]]> = [
  ["R1 a wire role wins", { agentRole: "director", parentAgentId: null }, savedLane, undefined,
    { agentRole: "director", parentAgentId: null, roster: "clear" }, []],
  ["R2 a null role is none", { agentRole: null, parentAgentId: null }, savedLane, undefined,
    { agentRole: null, parentAgentId: null, roster: "clear" }, []],
  ["R4 a saved none role needs no diagnostic", { parentAgentId: null }, { kind: "saved", fields: { agentRole: null }, cairnAgentId: KEPT_ID }, undefined,
    { agentRole: null, parentAgentId: null, roster: "clear" }, []],
  ["R5 an unreadable store names its reason", { parentAgentId: null }, { kind: "unknown", reason: "store unreadable" }, undefined,
    { parentAgentId: null, roster: "clear" }, ["Saved role unavailable for lane-a (store unreadable). Using the role its name implies."]],
  ["a named parent with an ID sets both", { parentName: "orch", parentAgentId: WIRE_ID }, savedLane, undefined,
    { agentRole: "lane", parentName: "orch", parentAgentId: WIRE_ID, roster: "set" }, []],
  ["a named parent with a null ID sets the name alone", { parentName: "orch", parentNode: "node-b", parentAgentId: null }, savedLane, undefined,
    { agentRole: "lane", parentName: "orch", parentNode: "node-b", parentAgentId: null, roster: "set" }, []],
  ["a resume naming a parent with no ID exports no parent and says so", { parentName: "orch" }, savedLane, undefined,
    { agentRole: "lane", parentName: "orch", roster: "set" }, [unknownId]],
  ["a new conversation naming a parent with no ID says nothing", { parentName: "orch" }, created, undefined,
    { parentName: "orch", roster: "set" }, []],
  ["no name and a null ID clears the roster", { parentAgentId: null }, savedLane, undefined,
    { agentRole: "lane", parentAgentId: null, roster: "clear" }, []],
  ["a resume with an ID and no name keeps its roster entry", { parentAgentId: WIRE_ID }, savedLane, undefined,
    { agentRole: "lane", parentAgentId: WIRE_ID, roster: "keep" }, []],
  ["a new conversation with an ID and no name clears the roster", { parentAgentId: WIRE_ID }, created, undefined,
    { parentAgentId: WIRE_ID, roster: "clear" }, []],
  ["a resume with nothing sent keeps its roster entry and exports no parent", {}, savedLane, undefined,
    { agentRole: "lane", roster: "keep" }, [unknownId]],
  ["a new conversation with nothing sent clears the roster", {}, created, undefined, { roster: "clear" }, []],
  ["a restore exports the parent its owners name", {}, savedLane, { kind: "known", parentAgentId: OWNER_ID },
    { agentRole: "lane", parentAgentId: OWNER_ID, roster: "keep" }, []],
  ["a restore whose owners prove no parent exports none", {}, savedLane, { kind: "none" },
    { agentRole: "lane", parentAgentId: null, roster: "keep" }, []],
  ["a restore whose parent is unknown exports none and says why", {}, savedLane, { kind: "unknown", reason: "parent assignments unreadable" },
    { agentRole: "lane", roster: "keep" }, ["Parent of lane-a unknown (parent assignments unreadable); its environment names no parent."]],
];

for (const [row, wire, saved, restored, placement, diagnostics] of rows) {
  void test(`resume placement table: ${row}`, () => {
    assert.deepEqual(resolveResumePlacement("lane-a", wire, saved, restored), { placement, diagnostics });
  });
}
