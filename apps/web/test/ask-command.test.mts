import assert from "node:assert/strict";
import test, { before } from "node:test";
import type { OperatorAsk } from "@cairn/contract";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

type Model = typeof import("../src/app/pages/askCommandModel.ts");
type Run = NonNullable<OperatorAsk["run"]>;
let model: Model;
before(async () => {
  const [loaded] = await loadWebSsrModules(["/src/app/pages/askCommandModel.ts"]);
  model = loaded as Model;
});

const run = (state: Run["state"], rest: Partial<Run> = {}): Run => ({ id: "run-1", state, ...rest });

void test("only a run the card showed as ended is named by the next click", () => {
  assert.equal(model.endedRunId(undefined), undefined);
  for (const state of ["opening", "sending", "running"] as const) assert.equal(model.endedRunId(run(state)), undefined, state);
  for (const state of ["exited", "ended", "not-started"] as const) assert.equal(model.endedRunId(run(state)), "run-1", state);
});

void test("each run state has its own words", () => {
  assert.equal(model.runLine(run("opening")), "Opening a terminal");
  assert.equal(model.runLine(run("sending")), "No exit code yet");
  assert.equal(model.runLine(run("running")), "No exit code yet");
  assert.equal(model.runLine(run("exited", { exitCode: 7 })), "Exited with code 7");
  assert.equal(model.runLine(run("exited", { exitCode: 0 })), "Exited with code 0");
  assert.equal(model.runLine(run("exited")), "Ended with no exit code");
  assert.equal(model.runLine(run("ended")), "Ended with no exit code");
  assert.equal(model.runLine(run("not-started")), "Not run");
});

void test("an exit code gives a prepared answer and no other end does", () => {
  assert.equal(model.preparedAnswer("mac", run("exited", { exitCode: 0 })), "Ran on mac: exit 0");
  assert.equal(model.preparedAnswer("mac", run("exited", { exitCode: 7 })), "Ran on mac: exit 7");
  assert.equal(model.preparedAnswer("mac", undefined), undefined);
  for (const state of ["opening", "running", "ended", "not-started"] as const) {
    assert.equal(model.preparedAnswer("mac", run(state)), undefined, state);
  }
});

void test("every character outside printable ASCII is marked with its code and spaces are left alone", () => {
  assert.deepEqual(model.markedParts("ls  -la ~"), [{ text: "ls  -la ~" }]);
  assert.deepEqual(model.markedParts("a\u18aa\u05d0b"), [
    { text: "a" }, { text: "\u18aa", code: "U+18AA" }, { text: "\u05d0", code: "U+05D0" }, { text: "b" },
  ]);
  assert.deepEqual(model.markedParts("\u{1d5ba}\u00a0e\u0301\t\u007f"), [
    { text: "\u{1d5ba}", code: "U+1D5BA" }, { text: "\u00a0", code: "U+00A0" }, { text: "e" },
    { text: "\u0301", code: "U+0301" }, { text: "\t", code: "U+0009" }, { text: "\u007f", code: "U+007F" },
  ]);
  assert.deepEqual(model.markedParts(""), []);
});
