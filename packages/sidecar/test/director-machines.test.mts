import assert from "node:assert/strict";
import { RELEASE_BUILD_NOT_REPORTED } from "@cairn/contract/fleet";
import { test } from "node:test";
import type { MachineDisks, MachineUpdateRun } from "@cairn/contract";
import { directorMachines } from "../src/director-machines.ts";
import { diskLine, fleetDisks } from "../src/fleet-disks.ts";
import type { LoadObservation } from "../src/feed/lane-counts.ts";
import type { AttributedAgentFeedStatusMessage } from "../src/feed/types.ts";

const BUILD = "abc1234def";
const run = (fields: Partial<MachineUpdateRun>): MachineUpdateRun =>
  ({ id: "run-1", terminalId: "terminal-1", nodeId: "node", state: "running", wantedBuild: BUILD, ...fields });
const status = (nodeId: string, fields: object): AttributedAgentFeedStatusMessage =>
  ({ nodeId, message: { type: "agent.feed.status", status: "feed-available", machineName: "desk", ...fields } });
const noBuild = (): undefined => undefined;
const localHost = { nodeId: "host", webAddress: false };

void test("each machine's update line is the one its status and latest run stand for", () => {
  const member = { updateCommand: "install" };
  const ended = run({ state: "exited", exitCode: 0 });
  const cases: ReadonlyArray<readonly [string, object, MachineUpdateRun | undefined, string | undefined]> = [
    ["nothing to say", {}, undefined, undefined],
    ["offered", member, undefined, "Update available"],
    ["blocked", { ...member, updateBlocked: "mac-password" }, undefined, "Needs the Mac password"],
    ["no commands", { ...member, updateBlocked: "no-terminal" }, undefined, "Can't run commands"],
    ["no commands while away", { ...member, updateBlocked: "no-terminal", unavailable: "offline" }, undefined, "Update available"],
    ["held back by a move", { ...member, updateBlocked: "moving" }, undefined, "A move is running"],
    ["held back, nobody can tell", { ...member, updateBlocked: "move-unknown" }, undefined, "Can't tell whether a move is running"],
    ["failed, then held back by a move", { ...member, updateBlocked: "moving" }, run({ state: "not-started", note: "Folder is invalid" }), "Update did not start, A move is running"],
    ["going", member, run({}), "Updating"],
    ["waiting", member, ended, "Updating"],
    ["waiting on a refused machine", { ...member, unavailable: "version-mismatch" }, ended, "Update available"],
    ["done", {}, run({ state: "exited", exitCode: 0, reportedBuild: BUILD }), "Updated"],
    ["missing program", {}, run({ state: "exited", exitCode: 0, reportedBuild: BUILD, check: { state: "passed", reason: "Claude is missing" } }), "Updated. Claude is missing"],
    ["failed", member, run({ state: "exited", exitCode: 7 }), "Update failed (code 7)"],
    ["failed with a reason", member, run({ state: "not-started", note: "Folder is invalid" }), "Update did not start, Copy the command and run it on that machine"],
    ["failed, since updated by hand", {}, run({ state: "exited", exitCode: 7 }), undefined],
    ["host", { hostUpdate: { build: BUILD } }, undefined, "Update available abc1234"],
    ["host held back", { hostUpdate: { build: BUILD, updateFirst: ["one"], unchecked: ["two"] } }, undefined, "Update one first, two not checked"],
  ];
  for (const [name, fields, latest, update] of cases) {
    assert.deepEqual(directorMachines([status("node", fields)], latest === undefined ? [] : [latest], noBuild, [], localHost),
      [{ name: "desk", connected: true, ...(update === undefined ? {} : { update }), disk: "Not read" }], name);
  }
  assert.equal(directorMachines([], undefined, noBuild, [], localHost), undefined, "runs that cannot be read are not reported as none");
});

void test("each machine has its own build, connection and run, and a shared name carries the node ID", () => {
  const report = { cairn: { status: "read", value: { build: "live" } } };
  const live = { harness: { freshness: "current", report } };
  const saved = new Map([["on", "older"], ["off", "saved"], ["silent", RELEASE_BUILD_NOT_REPORTED]]);
  assert.deepEqual(directorMachines(
    [status("on", live), status("off", { status: "feed-unavailable", harness: { freshness: "stale", report } }), status("silent", { machineName: "laptop" })],
    [run({ nodeId: "off" })], nodeId => saved.get(nodeId), [], localHost), [
    { name: "desk", nodeId: "on", connected: true, build: "live", disk: "Not read" },
    { name: "desk", nodeId: "off", connected: false, build: "saved", update: "Updating", disk: "Not read" },
    { name: "laptop", connected: true, disk: "Not read" },
  ]);
});

void test("only the host row carries webAddress even when unique names omit node IDs", () => {
  const member = status("member", { machineName: "member" });
  const host = status(localHost.nodeId, { machineName: "desk" });
  const memberRow = { name: "member", connected: true, disk: "Not read" };
  for (const webAddress of [true, false]) {
    assert.deepEqual(directorMachines([member, host], [], noBuild, [], { ...localHost, webAddress }), [
      memberRow,
      { name: "desk", connected: true, disk: "Not read", webAddress },
    ]);
  }
  assert.deepEqual(directorMachines([member], [], noBuild, [], localHost), [memberRow]);
});

void test("each machine's disks are judged by the host's limit, and an old, missing or failed reading is not read", () => {
  const gigabyte = 1e9;
  const space = (free: number) => ({ freeBytes: free * gigabyte, totalBytes: 1000 * gigabyte });
  const load = (receivedAt: number, disks?: MachineDisks): LoadObservation => ({ sessionId: "session", receivedAt, sample: {
    sequence: 1, cpuBusy: null, cpuCount: null, loadAverage: null, loadAverageUnsupported: false, memory: null, ...(disks === undefined ? {} : { disks }) } });
  const loads = new Map([
    ["good", load(900, { state: space(300) })], ["low", load(900, { state: space(12), lanes: space(300) })],
    ["failed", load(900, { state: null, lanes: space(12) })], ["old reading", load(0, { state: space(300) })], ["old connector", load(900)],
  ]);
  const rows = fleetDisks([...loads.keys(), "away"], nodeId => loads.get(nodeId), { limit: { freeGigabytes: 20, freePercent: 1 }, ttlMs: 1_000, nameFor: nodeId => nodeId === "good" ? "desk" : undefined }, 1_000);
  assert.deepEqual([...loads.keys(), "away"].map(nodeId => diskLine(rows, nodeId)), [
    "300 GB free of 1000 GB", "12 GB free of 1000 GB, low; Lanes disk: 300 GB free of 1000 GB",
    "Not read; Lanes disk: 12 GB free of 1000 GB, low", "Not read", "Not read", "Not read"]);
  assert.deepEqual(rows[0], { nodeId: "good", name: "desk", use: "state", ageMs: 100, expiresInMs: 900,
    space: { ...space(300), limitBytes: 20 * gigabyte, low: false, recovered: true } });
  assert.deepEqual(rows.at(-1), { nodeId: "away", name: "away", use: "state", ageMs: 0, expiresInMs: 0 });
  assert.equal(directorMachines([status("low", {})], [], noBuild, rows, localHost)?.[0]?.disk, diskLine(rows, "low"));
});
