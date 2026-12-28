import assert from "node:assert/strict";
import test from "node:test";
import type { ClientMessage, LaneCopiesResultMessage } from "@cairn/contract";
import { LANE_COPIES_USAGE, runLaneCopiesCommand } from "../src/lane-copies-command.ts";
import { fakePlane, HERE, THERE } from "./fake-lane-plane.mts";

type Machines = LaneCopiesResultMessage["machines"];

async function run(args: readonly string[], machines: Machines = []) {
  const fake = fakePlane({}, message => message.type === "lane.copies.request"
    ? [{ type: "lane.copies.result", requestId: message.requestId, machines }] : []);
  const printed: string[] = [];
  const warned: string[] = [];
  const code = await runLaneCopiesCommand(args, { print: line => printed.push(line), warn: line => warned.push(line), environment: {},
    progress: { write: () => undefined, isTerminal: false },
    connect: () => Promise.resolve({ plane: fake.plane, nodeId: HERE }) });
  const sent = fake.sent.map((message: ClientMessage) => ({ ...message, requestId: "" }));
  return { code, printed, warned, sent };
}

void test("lane copies asks every machine unless one is named", async () => {
  for (const [args, target] of [[[], {}], [["--machine", THERE], { nodeId: THERE }]] as const) {
    assert.deepEqual((await run(args)).sent, [{ type: "lane.copies.request", requestId: "", ...target }], args.join(" "));
  }
  for (const args of [["--all"], ["--machine", ""], ["extra"]]) {
    const usage = await run(args);
    assert.deepEqual([usage.code, usage.sent], [2, []], args.join(" "));
  }
  assert.deepEqual((await run(["--help"])).printed, [LANE_COPIES_USAGE]);
});

void test("an unread machine is named and exits 1, and never reads as one without copies", async () => {
  const copy = { folder: "/spawn/copy", agent: "lane-1", ticket: "ABC-1", branch: "agent/lane-1", why: "No agent runs there.",
    push: "git -C '/repo' push origin agent/lane-1" };
  const read: Machines = [{ nodeId: "a", state: "listed", copies: [copy] }, { nodeId: "b", state: "listed", copies: [] }];
  const answered = await run([], read);
  assert.deepEqual([answered.code, answered.warned, answered.printed], [0, [], ["a:", "  /spawn/copy",
    "    agent lane-1  ticket ABC-1  branch agent/lane-1", "    No agent runs there.",
    "    Push it with: git -C '/repo' push origin agent/lane-1", "b: None"]]);
  const silent = await run([], [...read.slice(1), { nodeId: "c", state: "no-answer", reason: "not connected" }]);
  assert.deepEqual([silent.code, silent.printed, silent.warned], [1, ["b: None", "c: Did not answer (not connected)"], ["cairn: not read: c"]]);
});

void test("a fleet that could not be read exits 1 and prints no machine", async () => {
  const fake = fakePlane({}, message => message.type === "lane.copies.request"
    ? [{ type: "lane.copies.result", requestId: message.requestId, fleetNotRead: true, machines: [] }] : []);
  const printed: string[] = [];
  const warned: string[] = [];
  const code = await runLaneCopiesCommand([], { print: line => printed.push(line), warn: line => warned.push(line), environment: {},
    progress: { write: () => undefined, isTerminal: false }, connect: () => Promise.resolve({ plane: fake.plane, nodeId: HERE }) });
  assert.deepEqual([code, printed, warned.at(-1)], [1, [], "cairn: The fleet could not be read"]);
});
