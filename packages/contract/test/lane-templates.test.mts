import assert from "node:assert/strict";
import test from "node:test";
import { LaneTemplateError, laneTemplatesResponseSchema, parseLaneTemplatesText, savedLaneTemplateSchema, toSavedLaneTemplates } from "../src/index.ts";

void test("saved templates preserve a valid agent name and reject invalid agent names", () => {
  const read = (agentName: string) => parseLaneTemplatesText(JSON.stringify({ setup: { agentName, orchestrator: true } }), "templates.json");
  assert.deepEqual(toSavedLaneTemplates(read("twill")), [{ id: "setup", agentName: "twill", orchestrator: true }]);
  assert.deepEqual(toSavedLaneTemplates(parseLaneTemplatesText('{"legacy":{"kind":"codex"}}', "templates.json")), [{ id: "legacy", kind: "codex" }]);
  for (const agentName of ["", "two words", "twill\n", "Twill", "9twill", "a".repeat(33)]) {
    assert.equal(savedLaneTemplateSchema.safeParse({ id: "setup", agentName }).success, false);
    assert.throws(() => read(agentName), LaneTemplateError);
  }
});

void test("parseLaneTemplatesText parses valid templates, normalizes agy for API rows, keeps a saved bypass, and rejects malformed entries", () => {
  const filePath = "/work/cairn/lane-templates.json";
  const parsed = parseLaneTemplatesText(JSON.stringify({
    "box-a": { machine: "machine-a", kind: "claude", folder: "projects", model: "opus", effort: "medium" },
    "dev-agy": { machine: "machine-b", kind: "agy", folder: "C:\\work", effort: "high" },
    "risky": { kind: "codex", folder: "/dev", bypass: true },
  }), filePath);
  const rows = toSavedLaneTemplates(parsed);
  assert.deepEqual(laneTemplatesResponseSchema.parse({ templates: rows }), {
    templates: [
      { id: "box-a", machine: "machine-a", kind: "claude", folder: "projects", model: "opus", effort: "medium" },
      { id: "dev-agy", machine: "machine-b", kind: "gemini", folder: "C:\\work", effort: "high" },
      { id: "risky", kind: "codex", folder: "/dev", bypass: true },
    ],
  });
  assert.equal(laneTemplatesResponseSchema.safeParse({ templates: [{ id: "bad", bypass: false }] }).success, false);
  for (const [input, needle] of [
    ["{broken", "invalid JSON"],
    ["[]", "expected a JSON object"],
    [JSON.stringify({ empty: {} }), "has no fields"],
    [JSON.stringify({ bad: { machine: "machine-a", parent: "lead" } }), 'unknown field "parent"'],
    [JSON.stringify({ bad: { machine: "machine-a", bypass: false } }), 'field "bypass" must be true'],
    [JSON.stringify({ bad: { machine: "machine-a", bypass: "true" } }), 'field "bypass" must be true'],
    [JSON.stringify({ bad: { machine: "two words" } }), "invalid machine"],
    [JSON.stringify({ bad: { kind: "unknown" } }), "unknown kind"],
    [JSON.stringify({ bad: { kind: "claude", effort: "ultra" } }), "not supported for kind"],
  ] as const) {
    assert.throws(
      () => parseLaneTemplatesText(input, filePath),
      (error: unknown) => error instanceof LaneTemplateError && error.message.includes(filePath) && error.message.includes(needle),
    );
  }
});
