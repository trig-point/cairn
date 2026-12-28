import assert from "node:assert/strict";
import { RELEASE_BUILD_NOT_REPORTED } from "@cairn/contract/fleet";
import { test } from "node:test";
import { type MachineUpdateRun } from "@cairn/contract";
import { directorMachines } from "../src/director-machines.ts";
import type { AttributedAgentFeedStatusMessage } from "../src/feed/types.ts";

const BUILD = "abc1234def";
const run = (fields: Partial<MachineUpdateRun>): MachineUpdateRun =>
  ({ id: "run-1", terminalId: "terminal-1", nodeId: "node", state: "running", wantedBuild: BUILD, ...fields });
const status = (nodeId: string, fields: object): AttributedAgentFeedStatusMessage =>
  ({ nodeId, message: { type: "agent.feed.status", status: "feed-available", machineName: "desk", ...fields } });
const noBuild = (): undefined => undefined;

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
    ["failed, then held back by a move", { ...member, updateBlocked: "moving" }, run({ state: "not-started", note: "Folder is invalid" }), "Update did not start, A move is running"],
    ["going", member, run({}), "Updating"],
    ["waiting", member, ended, "Updating"],
    ["waiting on a refused machine", { ...member, unavailable: "version-mismatch" }, ended, "Update available"],
    ["done", {}, run({ state: "exited", exitCode: 0, reportedBuild: BUILD }), "Updated"],
    ["failed", member, run({ state: "exited", exitCode: 7 }), "Update failed (code 7)"],
    ["failed with a reason", member, run({ state: "not-started", note: "Folder is invalid" }), "Update did not start, Copy the command and run it on that machine"],
    ["failed, since updated by hand", {}, run({ state: "exited", exitCode: 7 }), undefined],
    ["host", { hostUpdate: { build: BUILD } }, undefined, "Update available abc1234"],
    ["host held back", { hostUpdate: { build: BUILD, updateFirst: ["one"], unchecked: ["two"] } }, undefined, "Update one first, two not checked"],
  ];
  for (const [name, fields, latest, update] of cases) {
    assert.deepEqual(directorMachines([status("node", fields)], latest === undefined ? [] : [latest], noBuild),
      [{ name: "desk", connected: true, ...(update === undefined ? {} : { update }) }], name);
  }
  assert.equal(directorMachines([], undefined, noBuild), undefined, "runs that cannot be read are not reported as none");
});

void test("each machine has its own build, connection and run, and a shared name carries the node ID", () => {
  const report = { cairn: { status: "read", value: { build: "live" } } };
  const live = { harness: { freshness: "current", report } };
  const saved = new Map([["on", "older"], ["off", "saved"], ["silent", RELEASE_BUILD_NOT_REPORTED]]);
  assert.deepEqual(directorMachines(
    [status("on", live), status("off", { status: "feed-unavailable", harness: { freshness: "stale", report } }), status("silent", { machineName: "laptop" })],
    [run({ nodeId: "off" })], nodeId => saved.get(nodeId)), [
    { name: "desk", nodeId: "on", connected: true, build: "live" },
    { name: "desk", nodeId: "off", connected: false, build: "saved", update: "Updating" },
    { name: "laptop", connected: true },
  ]);
});
