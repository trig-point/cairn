import assert from "node:assert/strict";
import test from "node:test";
import { runLanePullRequestCommand, type LanePullRequestRuntime } from "../src/lane-pull-request.ts";

type Asked = Parameters<NonNullable<LanePullRequestRuntime["ask"]>>[0];

async function run(args: readonly string[], environment: NodeJS.ProcessEnv = {}, lost = false) {
  const lines: string[] = [];
  const asked: Asked[] = [];
  const code = await runLanePullRequestCommand(args, { environment, print: line => lines.push(line), warn: line => lines.push(line),
    ask: request => {
      asked.push(request);
      if (lost) return Promise.reject(new Error("closed"));
      return Promise.resolve(request.operation.action === "read"
        ? { kind: "answer", repository: "Acme/Widgets", state: "worker", agents: [{ name: "builder", node: "m1", ticket: "CAI-1" }] }
        : { kind: "named", repository: "Acme/Widgets", name: "builder", node: "m1" });
    } });
  return { code, lines, sent: asked.map(({ operation, paneId, repository }) => [operation, paneId, repository]) };
}

const repository = ["--repository", "acme/widgets"];

void test("cairn lane pull-request reads without a pane and prints who works on it", async () => {
  assert.deepEqual(await run(["7", ...repository], { HERDR_PANE_ID: "p1" }), { code: 0,
    lines: ["Acme/Widgets#7: worker lane builder on m1 (through CAI-1)"], sent: [[{ action: "read" }, undefined, "acme/widgets"]] });
});

void test("cairn lane pull-request names an agent as the pane's session, or as the operator outside Herdr", async () => {
  assert.deepEqual((await run(["7", "--self", ...repository], { HERDR_PANE_ID: "p1" })).sent, [[{ action: "name" }, "p1", "acme/widgets"]]);
  assert.deepEqual((await run(["7", "builder", "--machine", "m1", ...repository])).sent,
    [[{ action: "name", agent: "builder", machine: "m1" }, undefined, "acme/widgets"]]);
  assert.deepEqual((await run(["7", "--opened", ...repository], { HERDR_PANE_ID: "p1" })).sent, [[{ action: "opened" }, "p1", "acme/widgets"]]);
  assert.deepEqual((await run(["7", "--self", ...repository], { HERDR_PANE_ID: "p1" }, true)).lines,
    ["cairn: The host did not confirm (closed); the same command is safe to run again"]);
  const background = await run(["7", "--self", ...repository], { CLAUDE_JOB_DIR: "/jobs/1" });
  assert.deepEqual([background.code, background.sent], [1, []]);
  for (const args of [[], ["seven"], ["7", "builder", "--self"], ["7", "--machine", "m1"]]) assert.equal((await run(args)).code, 2, args.join(" "));
});
