import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ClientMessage, DirectorRoleResultMessage } from "@cairn/contract";
import { runDirectorCommand } from "../src/director-command.ts";
import { runDirectorRoleCommand } from "../src/director-role-command.ts";
import { agent, fakePlane, HERE } from "./fake-lane-plane.mts";

async function run(args: readonly string[], reply: Partial<DirectorRoleResultMessage> = {}, environment: NodeJS.ProcessEnv = { HERDR_PANE_ID: "w1:p1" },
  refused?: "not-in-pane") {
  const fake = fakePlane({ roster: [agent("crew-orch", HERE, "lane", { occurrenceId: "occurrence-crew" })] }, message =>
    message.type === "director.role.request" ? [{ type: "director.role.result", requestId: message.requestId, outcome: "done", ...reply }] : []);
  const printed: string[] = [];
  const warned: string[] = [];
  const code = await runDirectorRoleCommand(args, { print: line => printed.push(line), warn: line => warned.push(line), environment,
    checkPane: () => Promise.resolve(refused === undefined ? undefined : { refusal: refused }),
    connect: () => Promise.resolve({ plane: fake.plane, nodeId: HERE }) });
  return { code, printed, warned, sent: fake.sent.filter((message: ClientMessage) => message.type === "director.role.request") };
}

void test("director role sends the caller's pane and says rights change now and hooks and MCP tools wait for a restart", async () => {
  const done = await run(["set", "crew-orch"]);
  assert.deepEqual([done.code, done.printed], [0, ["crew-orch is an orchestrator. Its rights change now; its hooks and MCP tools wait for a restart."]]);
  assert.partialDeepStrictEqual(done.sent, [{ paneId: "w1:p1", operation: { action: "set", nodeId: HERE, occurrenceId: "occurrence-crew" } }]);
  assert.deepEqual((await run(["clear", "crew-orch"], { reason: "no role to take back" })).printed, ["No role to take back for crew-orch."]);
  const refusal = await run(["clear", "crew-orch"], { outcome: "refused", reason: "the operator set this role" });
  assert.deepEqual([refusal.code, refusal.warned], [5, ["cairn director: refused: the operator set this role"]]);
});

void test("director role exits 3 when Cairn is not configured", async context => {
  const home = await mkdtemp(join(tmpdir(), "cairn-director-role-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const warned: string[] = [];
  const code = await runDirectorCommand(["role", "set", "crew-orch"], { environment: { HOME: home, XDG_CONFIG_HOME: home, HERDR_PANE_ID: "w1:p1" },
    print: () => Promise.resolve(), warn: line => warned.push(line) });
  assert.deepEqual([code, warned.at(-1)], [3, "cairn director: Could not load the Cairn connection"]);
});

void test("director role sends nothing without a proven pane, a known agent or a valid command", async () => {
  for (const [args, environment, refused, code] of [
    [["set", "crew-orch"], {}, undefined, 2],
    [["set", "crew-orch"], { HERDR_PANE_ID: "w1:p1" }, "not-in-pane", 2],
    [["set", "nobody"], { HERDR_PANE_ID: "w1:p1" }, undefined, 6],
    [["director", "crew-orch"], { HERDR_PANE_ID: "w1:p1" }, undefined, 2],
  ] as const) {
    const result = await run(args, {}, environment, refused);
    assert.deepEqual([result.code, result.sent], [code, []], args.join(" "));
  }
});
