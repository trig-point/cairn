import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readSharedRules, SHARED_RULES_CAP } from "../src/review-panel/shared-rules.ts";

function homeWith(context: test.TestContext, rules?: string) {
  const home = mkdtempSync(join(tmpdir(), "cairn-shared-rules-"));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  if (rules !== undefined) {
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "AGENTS.md"), rules);
  }
  return home;
}

void test("the installed shared rules are read once and recorded by digest", context => {
  const rules = "Never duplicate a constant.\n";
  const result = readSharedRules(true, homeWith(context, rules));
  assert.equal(result.text, rules);
  assert.deepEqual(result.notes, [`Shared agent rules read, sha256 ${createHash("sha256").update(rules).digest("hex")}`]);
});

void test("an absent, empty or oversized shared rules file is left out with one warning", context => {
  for (const rules of [undefined, " \n", "x".repeat(SHARED_RULES_CAP + 1)]) {
    const home = homeWith(context, rules);
    const result = readSharedRules(true, home);
    assert.equal(result.text, undefined);
    assert.deepEqual(result.notes, [`Shared agent rules not offered: ${join(home, ".claude", "AGENTS.md")} is missing, empty, too large or unreadable`]);
  }
});
