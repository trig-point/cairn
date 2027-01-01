import assert from "node:assert/strict";
import test from "node:test";
import { checkOffered, machineUpdateLine, machineUpdateOutcome, updateOffered } from "../src/machine-update.ts";

const wantedBuild = "new";

void test("CAI-8288: an installer failure stays failed when the wanted build reports", () => {
  assert.equal(machineUpdateOutcome({ state: "exited", exitCode: 1, wantedBuild, reportedBuild: wantedBuild }), "failed");
  assert.equal(machineUpdateLine({}, { id: "1", nodeId: "node", state: "exited", exitCode: 1, wantedBuild, reportedBuild: wantedBuild }), "Update failed (code 1)");
});

void test("CAI-7075: an update needs the wanted build and no installer failure", () => {
  for (const [name, run, expected] of [
    ["running, although the new connector is back", { state: "running", reportedBuild: "new" }, "unfinished"],
    ["exit code 0, no report yet", { state: "exited", exitCode: 0 }, "waiting"],
    ["both agree", { state: "exited", exitCode: 0, reportedBuild: "new" }, "updated"],
    ["still on the old build", { state: "exited", exitCode: 0, reportedBuild: "old" }, "failed"],
    ["a failure on a machine that then reports the wanted build", { state: "exited", exitCode: 1, reportedBuild: "new" }, "failed"],
    ["the terminal was closed before the exit code was read", { state: "ended", reportedBuild: "new" }, "updated"],
    ["the terminal went away, and the machine is still on the old build", { state: "ended", reportedBuild: "old" }, "failed"],
    ["the terminal went away, no report yet", { state: "ended" }, "failed"],
    ["nothing was typed", { state: "not-started" }, "failed"],
    ["saved pass and failed exit", { state: "exited", exitCode: 1, reportedBuild: "new", check: { state: "passed" } }, "updated"],
    ["saved pass and running", { state: "running", check: { state: "passed" } }, "updated"],
    ["nothing was typed and there is no readiness pass", { state: "not-started", reportedBuild: "new" }, "failed"],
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
    ["the build, not installed again", failed("build"), {}, "Claude is signed out", true],
  ] as const) {
    assert.deepEqual([machineUpdateLine(machine, { ...run, check }), checkOffered({ ...run, check })], [line, again], name);
  }
  assert.equal(updateOffered({ updateCommand: "install" }, { ...run, check: { state: "checking" } }), false, "no update beside a check");
});
