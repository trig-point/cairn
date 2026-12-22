import assert from "node:assert/strict";
import test from "node:test";

import { codeBlockCopyText } from "../src/codeBlockCopyText.ts";

void test("copied code loses its trailing line breaks and nothing else", () => {
  assert.equal(codeBlockCopyText("\n  cd /tmp\r\nls  \n\r\n\n"), "\n  cd /tmp\r\nls  ");
});
