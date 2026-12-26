import assert from "node:assert/strict";
import test from "node:test";
import { machineUpdateOutcome } from "@cairn/contract";

const wantedBuild = "new";

void test("CAI-7075: an update is done only with exit code 0 and a report of the wanted build", () => {
  for (const [name, run, expected] of [
    ["running, although the new connector is back", { state: "running", reportedBuild: "new" }, "unfinished"],
    ["exit code 0, no report yet", { state: "exited", exitCode: 0 }, "waiting"],
    ["both agree", { state: "exited", exitCode: 0, reportedBuild: "new" }, "updated"],
    ["still on the old build", { state: "exited", exitCode: 0, reportedBuild: "old" }, "failed"],
    ["a failure after the new connector reported", { state: "exited", exitCode: 1, reportedBuild: "new" }, "failed"],
    ["the terminal went away", { state: "ended", reportedBuild: "new" }, "failed"],
    ["nothing was typed", { state: "not-started" }, "failed"],
  ] as const) {
    assert.equal(machineUpdateOutcome({ wantedBuild, ...run }), expected, name);
  }
});
