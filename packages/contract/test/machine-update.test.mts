import assert from "node:assert/strict";
import test from "node:test";
import { checkOffered, machineUpdateLine, machineUpdateOutcome, updateOffered } from "@cairn/contract";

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

void test("CAI-7329: a run with a check says what the check says, and the director reads the same words", () => {
  const run = { id: "1", nodeId: "node", state: "exited", exitCode: 0, wantedBuild, reportedBuild: wantedBuild } as const;
  const failed = (fault: "build" | "outside" | "uncertain") => ({ state: "failed", fault, code: "c", reason: "Claude is signed out" }) as const;
  for (const [name, check, machine, line, again] of [
    ["going", { state: "checking" }, {}, "Checking", false],
    ["passed", { state: "passed" }, {}, "Updated", false],
    ["outside, with nothing to update to", failed("outside"), {}, "Claude is signed out", true],
    ["uncertain", failed("uncertain"), {}, "Claude is signed out", true],
    ["the build, offered again", failed("build"), { updateCommand: "install" }, "Claude is signed out", false],
  ] as const) {
    assert.deepEqual([machineUpdateLine(machine, { ...run, check }), checkOffered({ ...run, check })], [line, again], name);
  }
  assert.equal(updateOffered({ updateCommand: "install" }, { ...run, check: { state: "checking" } }), false, "no update beside a check");
});
