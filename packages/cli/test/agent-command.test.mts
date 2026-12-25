import assert from "node:assert/strict";
import test from "node:test";
import type { AgentCommandResultMessage, ClientMessage } from "@cairn/contract";
import { AGENT_COMMAND_USAGE, runAgentCommandCommand } from "../src/agent-command.ts";
import { agent, fakePlane, HERE } from "./fake-lane-plane.mts";


async function run(args: readonly string[], reply: Partial<AgentCommandResultMessage> | "lost" | "old-host" = { outcome: "done" }, environment: NodeJS.ProcessEnv = { HERDR_PANE_ID: "w1:p1" }, offline = false) {
  const fake = fakePlane({ roster: [agent("lane", HERE, "lane", { occurrenceId: "occurrence-lane" })] }, message => {
    if (message.type !== "agent.command.request") return [];
    if (reply === "lost") throw new Error("connection closed");
    if (reply === "old-host") return [{ type: "error", requestId: message.requestId, code: "unknown-message-type", message: "unknown" }];
    return [{ type: "agent.command.result", requestId: message.requestId, outcome: "done", ...reply }];
  });
  const printed: string[] = [];
  const warned: string[] = [];
  const code = await runAgentCommandCommand(args, { print: line => printed.push(line), warn: line => warned.push(line), environment,
    progress: { write: () => undefined, isTerminal: false },
    connect: () => (offline ? Promise.reject(new Error("no connection")) : Promise.resolve({ plane: fake.plane, nodeId: HERE })) });
  return { code, printed, warned, sent: fake.sent.filter((message: ClientMessage) => message.type === "agent.command.request") };
}

const ARGS = ["lane", "reconnect-tools", "--send-id", "send-1"];

void test("agent command sends the caller's pane and prints done, refused or not confirmed with its exit code", async () => {
  for (const [reply, code, line] of [
    [{ outcome: "done" }, 0, "done (send ID send-1)"],
    [{ outcome: "refused", reason: "you do not direct this agent" }, 1, "refused: you do not direct this agent (send ID send-1)"],
    [{ outcome: "not-confirmed", reason: "no output in time" }, 4, "not-confirmed: no output in time (send ID send-1)"],
  ] as const) {
    const result = await run(ARGS, reply);
    assert.deepEqual([result.code, result.printed], [code, [line]]);
    assert.deepEqual(result.sent, [{ type: "agent.command.request", requestId: "send-1", nodeId: HERE, occurrenceId: "occurrence-lane",
      command: "reconnect-tools", senderRef: { kind: "pane", value: "w1:p1" } }]);
  }
});

void test("agent command reads a lost answer as not confirmed, and sends nothing for a bad command, name or caller", async () => {
  const lost = await run(ARGS, "lost");
  assert.deepEqual([lost.code, lost.printed], [4, ["not-confirmed: connection closed (send ID send-1)"]]);
  for (const [args, environment, code] of [
    [["lane", "/clear"], { HERDR_PANE_ID: "w1:p1" }, 2],
    [["lane"], { HERDR_PANE_ID: "w1:p1" }, 2],
    [["nobody", "reconnect-tools"], { HERDR_PANE_ID: "w1:p1" }, 1],
    [ARGS, {}, 4],
  ] as const) {
    const result = await run(args, { outcome: "done" }, environment);
    assert.deepEqual([result.code, result.sent], [code, []], args.join(" "));
  }
  assert.deepEqual((await run(["nobody", "reconnect-tools"])).warned, [`cairn: refused: no agent is named nobody on ${HERE}; nothing typed`]);
  const repeat = await run(["nobody", "reconnect-tools", "--send-id", "send-1"]);
  assert.deepEqual([repeat.code, repeat.sent.map(message => (message as { requestId: string }).requestId)], [0, ["send-1"]]);
  assert.deepEqual((await run(["--help"])).printed, [AGENT_COMMAND_USAGE]);
});

void test("with a send ID only the host's own answer reads refused; without one an unsent command still does", async () => {
  const pane = { HERDR_PANE_ID: "w1:p1" };
  for (const [name, reply, environment, offline, why] of [
    ["no connection", { outcome: "done" }, pane, true, "no connection"],
    ["a host too old", "old-host", pane, false, "update Cairn on the host"],
    ["no pane", { outcome: "done" }, {}, false, "run this from an agent's Herdr pane"],
  ] as const) {
    const repeat = await run(ARGS, reply, environment, offline);
    assert.deepEqual([repeat.code, repeat.printed, repeat.warned], [4, [`not-confirmed: ${why} (send ID send-1)`], []], name);
    const first = await run(["lane", "reconnect-tools"], reply, environment, offline);
    assert.deepEqual([first.code, first.printed, first.warned.at(-1)?.includes(why)], [1, [], true], name);
  }
  const refused = await run(ARGS, { outcome: "refused", reason: "you do not direct this agent" });
  assert.deepEqual([refused.code, refused.printed], [1, ["refused: you do not direct this agent (send ID send-1)"]]);
});
