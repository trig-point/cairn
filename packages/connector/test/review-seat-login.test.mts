import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { preProcessFile } from "typescript";

void test("The shared seat module imports only connector, contract, harness and Node modules", () => {
  const source = new URL("../src/review-seat-login.ts", import.meta.url);
  const imports = preProcessFile(readFileSync(source, "utf8"), true, true).importedFiles;
  assert.ok(imports.length > 0, "The parser must see the seat module's imports");
  for (const { fileName } of imports) {
    assert.ok(/^node:|^@cairn\/(?:contract|critic-harness)(?:\/|$)/u.test(fileName)
      || (fileName.startsWith("./") && new URL(fileName, source).href.startsWith(new URL("./", source).href)),
    `Disallowed seat module import: ${fileName}`);
  }
});
