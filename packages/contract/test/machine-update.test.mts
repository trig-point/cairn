import assert from "node:assert/strict";
import test from "node:test";
import { machineUpdateOutcome } from "@cairn/contract";

const wantedBuild = "new";

void test("CAI-7075: an update is done once the machine reports the wanted build, however the run ended", () => {
  for (const [name, run, expected] of [
    ["running, although the new connector is back", { state: "running", reportedBuild: "new" }, "unfinished"],
    ["exit code 0, no report yet", { state: "exited", exitCode: 0 }, "waiting"],
    ["both agree", { state: "exited", exitCode: 0, reportedBuild: "new" }, "updated"],
    ["still on the old build", { state: "exited", exitCode: 0, reportedBuild: "old" }, "failed"],
    ["a failure on a machine that then reports the wanted build", { state: "exited", exitCode: 1, reportedBuild: "new" }, "updated"],
    ["the terminal was closed before the exit code was read", { state: "ended", reportedBuild: "new" }, "updated"],
    ["the terminal went away, and the machine is still on the old build", { state: "ended", reportedBuild: "old" }, "failed"],
    ["the terminal went away, no report yet", { state: "ended" }, "failed"],
    ["nothing was typed", { state: "not-started" }, "failed"],
    ["nothing was typed, and somebody updated the machine by hand", { state: "not-started", reportedBuild: "new" }, "updated"],
  ] as const) {
    assert.equal(machineUpdateOutcome({ wantedBuild, ...run }), expected, name);
  }
});
