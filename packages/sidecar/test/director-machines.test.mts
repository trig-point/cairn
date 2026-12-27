import assert from "node:assert/strict";
import { test } from "node:test";
import type { MachineUpdateRun } from "@cairn/contract";
import type { AttributedAgentFeedStatusMessage } from "../src/feed/types.ts";
import { directorMachines } from "../src/director-machines.ts";

const BUILD = "abc1234def";
const run = (fields: Partial<MachineUpdateRun>): MachineUpdateRun =>
  ({ id: "run-1", terminalId: "terminal-1", nodeId: "node", state: "running", wantedBuild: BUILD, ...fields });

void test("each machine's update line is the one its status and latest run stand for", () => {
  const member = { updateCommand: "install" };
  const cases: ReadonlyArray<readonly [string, object, MachineUpdateRun | undefined, string | undefined]> = [
    ["nothing to say", {}, undefined, undefined],
    ["offered", member, undefined, "Update available"],
    ["blocked", { ...member, updateBlocked: "mac-password" }, undefined, "Needs the Mac password"],
    ["going", member, run({}), "Updating"],
    ["done", {}, run({ state: "exited", exitCode: 0, reportedBuild: BUILD }), "Updated"],
    ["failed", member, run({ state: "exited", exitCode: 7 }), "Update failed (code 7)"],
    ["failed, since updated by hand", {}, run({ state: "exited", exitCode: 7 }), undefined],
    ["host", { hostUpdate: { build: BUILD } }, undefined, "Update available abc1234"],
    ["host held back", { hostUpdate: { build: BUILD, updateFirst: ["one"], unchecked: ["two"] } }, undefined, "Update one first, two not checked"],
  ];
  for (const [name, fields, latest, update] of cases) {
    const status = { nodeId: "node", message: { type: "agent.feed.status", status: "feed-available", machineName: "desk", ...fields } } as AttributedAgentFeedStatusMessage;
    assert.deepEqual(directorMachines([status], latest === undefined ? [] : [latest]),
      [{ name: "desk", connected: true, ...(update === undefined ? {} : { update }) }], name);
  }
  assert.equal(directorMachines([], undefined), undefined, "runs that cannot be read are not reported as none");
});
