import assert from "node:assert/strict";
import { test } from "node:test";
import { runRepositoryCommand, type RepositoryCommandRuntime } from "../src/repository-command.ts";

function command(reply: Readonly<Record<string, unknown>>) {
  const sent: { requestId: string; operation: unknown }[] = [];
  const lines: string[] = [];
  const connect = (() => Promise.resolve({ nodeId: "member", plane: {
    history: () => [],
    send: (message: { requestId: string; operation: unknown }) => { sent.push(message); },
    waitFor: (match: (message: unknown) => unknown) => Promise.resolve(match({ ...reply, requestId: sent[0]!.requestId })),
    close: () => undefined,
  } })) as unknown as NonNullable<RepositoryCommandRuntime["connect"]>;
  const runtime = { environment: {}, connect, print: (line: string) => { lines.push(line); }, warn: (line: string) => { lines.push(line); } };
  return { sent, lines, run: (...args: string[]) => runRepositoryCommand(args, runtime) };
}

for (const [args, operation] of [
  [["renamed", "owner/old", "owner/new"], { action: "renamed", from: "owner/old", to: "owner/new" }],
  [["forget", "owner/old"], { action: "forget", name: "owner/old" }],
] as const) {
  void test(`cairn repository ${args[0]} asks the host and prints its words`, async () => {
    const { run, sent, lines } = command({ type: "repository.rename.result", outcome: "done", reason: "host words" });
    assert.equal(await run(...args), 0);
    assert.deepEqual(sent.map((message) => message.operation), [operation]);
    assert.deepEqual(lines, ["host words"]);
  });
}

void test("cairn repository fails on the host's refusal, and its help says when to run it", async () => {
  const refused = command({ type: "repository.rename.result", outcome: "refused", reason: "host words" });
  assert.equal(await refused.run("forget", "owner/old"), 5);
  const help = command({});
  assert.equal(await help.run("--help"), 0);
  assert.match(help.lines.join("\n"), /right after renaming.*before the old name is used again/su);
  assert.equal(await help.run("renamed", "owner/old"), 2);
  assert.deepEqual(help.sent, []);
});

void test("cairn repository says a rename that got no answer is not confirmed, and to run it again", async () => {
  const lines: string[] = [];
  const connect = (() => Promise.resolve({ nodeId: "member", plane: {
    history: () => [], send: () => undefined, close: () => undefined,
    waitFor: () => Promise.reject(new Error("timed out")),
  } })) as unknown as NonNullable<RepositoryCommandRuntime["connect"]>;
  const code = await runRepositoryCommand(["forget", "owner/old"], { environment: {}, connect, print: (line) => { lines.push(line); }, warn: (line) => { lines.push(line); } });
  assert.equal(code, 4);
  assert.match(lines.join(), /not confirmed; run it again/u);
});
