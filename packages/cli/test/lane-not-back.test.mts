import assert from "node:assert/strict";
import test from "node:test";
import type { AgentRestartsResultMessage, ClientMessage } from "@cairn/contract";
import { LANE_NOT_BACK_USAGE, runLaneNotBackCommand } from "../src/lane-not-back.ts";
import { fakePlane, HERE, THERE } from "./fake-lane-plane.mts";

type Machines = AgentRestartsResultMessage["machines"];
const ENTRY = { cairnAgentId: "agent-1", name: "build-1", kind: "claude", paneId: "w1:p1", reason: "folder gone", working: true,
  command: "cairn lane resume build-1" };

async function run(args: readonly string[], machines: Machines = [{ nodeId: HERE, state: "waiting" }]) {
  const fake = fakePlane({}, message => message.type === "agent.restarts.request"
    ? [{ type: "agent.restarts.result", requestId: message.requestId, machines }] : []);
  const printed: string[] = [];
  const warned: string[] = [];
  const code = await runLaneNotBackCommand(args, { print: line => printed.push(line), warn: line => warned.push(line), environment: {},
    progress: { write: () => undefined, isTerminal: false },
    connect: () => Promise.resolve({ plane: fake.plane, nodeId: HERE }) });
  const sent = fake.sent.map((message: ClientMessage) => ({ ...message, requestId: "" }));
  return { code, printed, warned, sent };
}

void test("not-back asks this machine, a named one or all of them, and a dismissal names its machine", async () => {
  for (const [args, target] of [
    [[], { nodeId: HERE }], [["--machine", THERE], { nodeId: THERE }], [["--all"], {}],
    [["dismiss", "agent-1"], { nodeId: HERE, dismiss: "agent-1" }],
    [["dismiss", "agent-1", "--machine", THERE], { nodeId: THERE, dismiss: "agent-1" }],
  ] as const) {
    assert.deepEqual((await run(args)).sent, [{ type: "agent.restarts.request", requestId: "", ...target }], args.join(" "));
  }
  for (const args of [["--all", "--machine", THERE], ["dismiss"], ["dismiss", "agent-1", "--all"], ["clear"], ["--machine", ""]]) {
    const usage = await run(args);
    assert.deepEqual([usage.code, usage.sent], [2, []], args.join(" "));
  }
  assert.deepEqual((await run(["--help"])).printed, [LANE_NOT_BACK_USAGE]);
});

void test("a refused dismissal is printed and exits 1", async () => {
  const refused = await run(["dismiss", "agent-1"], [{ nodeId: HERE, state: "waiting", refused: "still waiting for Herdr" }]);
  assert.deepEqual([refused.code, refused.warned], [1, [`cairn: ${HERE}: not dismissed: still waiting for Herdr`]]);
});

void test("not-back says None only for an empty list, and exits 1 when a machine did not answer", async () => {
  const since = "2026-12-23T12:00:00.000Z";
  const answered = await run(["--all"], [{ nodeId: "a", state: "listed", since, entries: [ENTRY] }, { nodeId: "b", state: "listed", since, entries: [] },
    { nodeId: "c", state: "off" }, { nodeId: "d", state: "waiting" }]);
  assert.equal(answered.code, 0);
  assert.match(answered.printed[0]!, /^a: Not back since Herdr restarted, \w/u);
  assert.deepEqual(answered.printed.slice(1), ["  build-1  folder gone  working  agent-1  pane w1:p1", "    cairn lane resume build-1",
    "b: None", "c: Off", "d: Waiting for Herdr"]);
  const silent = await run(["--all"], [{ nodeId: "b", state: "listed", since, entries: [] }, { nodeId: "e", state: "no-answer", reason: "not connected" }]);
  assert.deepEqual([silent.code, silent.printed], [1, ["b: None", "e: Did not answer (not connected)"]]);
});
