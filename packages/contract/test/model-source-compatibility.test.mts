import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseRegistry } from "@cairn/fleet-settings";
import { validateModelValues } from "../src/fleet/model-settings.ts";

void test("the pinned source registry's model, effort and pool entries satisfy the same family predicate", () => {
  const text = readFileSync(new URL("../../fleet-settings/test/fixtures/models.env.fixture", import.meta.url), "utf8");
  const parsed = parseRegistry(text, "pinned source");
  const values = Object.fromEntries([...parsed.entries].filter(([key]) => key.startsWith("MODEL_") || key.startsWith("EFFORT_") || key.startsWith("POOL_"))
    .map(([key, entry]) => [key, entry.value]));
  assert.equal(Object.keys(values).length, 108);
  assert.deepEqual(validateModelValues(values), values);
});
