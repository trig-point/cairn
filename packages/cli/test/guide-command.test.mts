import assert from "node:assert/strict";
import test from "node:test";
import { GUIDES } from "@cairn/contract/guides";
import { runGuideCommand } from "../src/guide-command.ts";

void test("cairn guide prints the guide, lists the names, and refuses another name", () => {
  const run = (...args: string[]) => {
    const printed: string[] = [], warned: string[] = [];
    const code = runGuideCommand(args, line => printed.push(line), line => warned.push(line));
    return { code, printed: printed.join("\n"), warned: warned.join("\n") };
  };
  assert.deepEqual(run("ask"), { code: 0, printed: GUIDES[0].text.trimEnd(), warned: "" });
  assert.match(run().printed, /^- ask: /mu);
  const unknown = run("nothing");
  assert.equal(unknown.code, 2);
  assert.equal(unknown.printed, "");
  assert.match(unknown.warned, /^Unknown guide/u);
});
