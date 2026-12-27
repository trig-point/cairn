import assert from "node:assert/strict";
import test from "node:test";
import type { DirectorCrewResultMessage } from "@cairn/contract";
import { runDirectorCrewCommand } from "../src/director-crew-command.ts";
import { fakePlane, HERE } from "./fake-lane-plane.mts";

async function run(args: readonly string[], reply: Partial<DirectorCrewResultMessage> = {}) {
  const fake = fakePlane({ roster: [] }, message =>
    message.type === "director.crew.request" ? [{ type: "director.crew.result", requestId: message.requestId, outcome: "done", ...reply }] : []);
  const printed: string[] = [];
  const warned: string[] = [];
  const code = await runDirectorCrewCommand(args, { print: line => printed.push(line), warn: line => warned.push(line),
    environment: { HERDR_PANE_ID: "w1:p1" }, checkPane: () => Promise.resolve(undefined),
    connect: () => Promise.resolve({ plane: fake.plane, nodeId: HERE }) });
  return { code, printed, warned, sent: fake.sent.filter(message => message.type === "director.crew.request") };
}

void test("director crew sends the caller's pane and the crew's name, and reports the host's answer", async () => {
  const added = await run(["add", "crew-orch"]);
  assert.deepEqual([added.code, added.printed], [0, ["Added crew-orch."]]);
  assert.partialDeepStrictEqual(added.sent, [{ paneId: "w1:p1", operation: { action: "add", crew: "crew-orch" } }]);
  const refusal = await run(["remove", "crew-orch"], { outcome: "refused", reason: "the operator added this crew" });
  assert.deepEqual([refusal.code, refusal.warned], [5, ["cairn director: refused: the operator added this crew"]]);
  assert.partialDeepStrictEqual(refusal.sent, [{ operation: { action: "remove", crew: "crew-orch" } }]);
  const wrong = await run(["drop", "crew-orch"]);
  assert.deepEqual([wrong.code, wrong.sent], [2, []]);
});
