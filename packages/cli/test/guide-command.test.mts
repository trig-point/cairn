import assert from "node:assert/strict";
import test from "node:test";
import { GUIDES } from "@cairn/contract/guides";
import { runCliEntry } from "../src/cli-main.ts";
import { runGuideCommand } from "../src/guide-command.ts";

void test("cairn guide prints the guide, lists the names, and refuses another name", () => {
  const run = (...args: string[]) => {
    const printed: string[] = [], warned: string[] = [];
    const code = runGuideCommand(args, line => printed.push(line), line => warned.push(line));
    return { code, printed: printed.join("\n"), warned: warned.join("\n") };
  };
  for (const { name, text } of GUIDES) {
    assert.deepEqual(run(name), { code: 0, printed: text.trimEnd(), warned: "" }, name);
    assert.ok(run().printed.includes(`\n- ${name}: `), name);
  }
  const unknown = run("nothing");
  assert.equal(unknown.code, 2);
  assert.equal(unknown.printed, "");
  assert.match(unknown.warned, /^Unknown guide/u);
});

void test("cairn guide reaches each guide through the command dispatch", async context => {
  const saved = { argv: process.argv, exitCode: process.exitCode };
  context.after(() => { process.argv = saved.argv; process.exitCode = saved.exitCode; });
  let printed = "";
  const write = process.stdout.write.bind(process.stdout);
  // The test runner reports on stdout in buffers; the command writes strings.
  context.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => typeof chunk === "string" ? (printed += chunk, true) : write(chunk));
  for (const { name, text } of GUIDES) {
    process.argv = [process.execPath, "cairn", "guide", name];
    printed = "";
    await runCliEntry();
    assert.deepEqual([process.exitCode, printed], [0, `${text.trimEnd()}\n`], name);
  }
});
