import assert from "node:assert/strict";
import test from "node:test";

import { deliverTerminalInput } from "../src/features/terminal/userInput.ts";

void test("input with data goes to its path and reports what the path returned", () => {
  const sent: string[] = [];
  const keys = (data: string): boolean => {
    sent.push(`keys ${data}`);
    return true;
  };
  const paste = (data: string): boolean => {
    sent.push(`paste ${data}`);
    return false;
  };
  assert.equal(deliverTerminalInput({ kind: "keys", data: "a" }, keys, paste), true);
  assert.equal(deliverTerminalInput({ kind: "paste", data: "b" }, keys, paste), false);
  assert.equal(deliverTerminalInput({ kind: "paste", data: "c" }, keys, undefined), true);
  assert.deepEqual(sent, ["keys a", "paste b", "keys c"]);
});
