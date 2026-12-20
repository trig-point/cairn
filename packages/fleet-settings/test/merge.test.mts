import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeRegistries, parseInstallRecord, parseRegistry, type InstallRecord, type Mode } from "../src/index.ts";

const OLD_TEMPLATE = ["# Mechanical tier.", "MODEL_MECHANICAL=qwen/qwen3-coder-next", "EFFORT_MECHANICAL=default", "POOL_MECHANICAL=dollars", ""].join("\n");
const NEW_TEMPLATE = [
  "# Mechanical tier.",
  "MODEL_MECHANICAL=qwen/qwen3-coder-next",
  "EFFORT_MECHANICAL=default",
  "POOL_MECHANICAL=dollars",
  "# Lane tier.",
  "MODEL_LANE_X=gpt-6-luna",
  "EFFORT_LANE_X=max",
  "POOL_LANE_X=codex-cap",
  "",
].join("\n");

void test("ported merge fixtures add missing keys and preserve local-only values", async () => {
  const { mergeRegistries, parseRegistry } = await import("../src/index.ts");
  const merged = mergeRegistries(NEW_TEMPLATE, parseRegistry(NEW_TEMPLATE, "template"), parseRegistry(`${OLD_TEMPLATE}MACHINE_NOTE=lab-box\n`, "local"));
  assert.match(merged.text, /LOCAL-ONLY KEYS[^\n]*\n\nMACHINE_NOTE=lab-box\n$/);
  assert.deepEqual(merged.changes, [
    { kind: "added", key: "MODEL_LANE_X", value: "gpt-6-luna" },
    { kind: "added", key: "EFFORT_LANE_X", value: "max" },
    { kind: "added", key: "POOL_LANE_X", value: "codex-cap" },
    { kind: "local-only", key: "MACHINE_NOTE", value: "lab-box" },
  ]);
  assert.deepEqual(merged.notices, []);
});

function baseline(text: string): InstallRecord {
  return parseInstallRecord({ version: 1, template: "upstream-template", templateCommit: null,
    writtenAt: "2026-08-13T12:00:00.000Z", values: Object.fromEntries([...parseRegistry(text, "baseline").entries].map(([key, entry]) => [key, entry.value])) });
}

void test("reset one or all pins updates unrelated stale defaults without creating pins on reapply", () => {
  const changed = OLD_TEMPLATE.replace("EFFORT_MECHANICAL=default", "EFFORT_MECHANICAL=high");
  const customized = OLD_TEMPLATE.replace("POOL_MECHANICAL=dollars", "POOL_MECHANICAL=claude-cap");
  const modes: readonly Mode[] = ["reset-all", { kind: "reset", key: "POOL_MECHANICAL" }];
  for (const mode of modes) {
    const merged = mergeRegistries(changed, parseRegistry(changed, "template"), parseRegistry(customized, "local"), baseline(OLD_TEMPLATE), mode);
    assert.equal(merged.text, changed);
    assert.deepEqual(merged.changes, [
      { kind: "updated", key: "EFFORT_MECHANICAL", from: "default", to: "high" },
      { kind: "reset", key: "POOL_MECHANICAL", from: "claude-cap", to: "dollars" },
    ]);
    const reapplied = mergeRegistries(changed, parseRegistry(changed, "template"), parseRegistry(merged.text, "local"), baseline(changed));
    assert.equal(reapplied.text, changed);
    assert.deepEqual(reapplied.changes, []);
  }
  const twoPins = customized.replace("EFFORT_MECHANICAL=default", "EFFORT_MECHANICAL=high");
  const selected = mergeRegistries(OLD_TEMPLATE, parseRegistry(OLD_TEMPLATE, "template"), parseRegistry(twoPins, "local"), baseline(OLD_TEMPLATE), { kind: "reset", key: "POOL_MECHANICAL" });
  assert.equal(selected.text, OLD_TEMPLATE.replace("EFFORT_MECHANICAL=default", "EFFORT_MECHANICAL=high"));
  assert.deepEqual(selected.changes, [
    { kind: "pinned", key: "EFFORT_MECHANICAL", local: "high", default: "default" },
    { kind: "reset", key: "POOL_MECHANICAL", from: "claude-cap", to: "dollars" },
  ]);
  const all = mergeRegistries(OLD_TEMPLATE, parseRegistry(OLD_TEMPLATE, "template"), parseRegistry(twoPins, "local"), baseline(OLD_TEMPLATE), "reset-all");
  assert.equal(all.text, OLD_TEMPLATE);
  const current = mergeRegistries(OLD_TEMPLATE, parseRegistry(OLD_TEMPLATE, "template"), parseRegistry(OLD_TEMPLATE, "local"), baseline(OLD_TEMPLATE), "reset-all");
  assert.deepEqual(current.changes, []);
});

void test("unknown baselines preserve values and notice uncertainty until explicit reset", () => {
  const customized = OLD_TEMPLATE.replace("POOL_MECHANICAL=dollars", "POOL_MECHANICAL=claude-cap");
  const partial = parseInstallRecord({ ...baseline(OLD_TEMPLATE), values: { MODEL_MECHANICAL: "qwen/qwen3-coder-next" } });
  for (const record of [undefined, partial]) {
    const merged = mergeRegistries(OLD_TEMPLATE, parseRegistry(OLD_TEMPLATE, "template"), parseRegistry(customized, "local"), record);
    assert.equal(merged.text, customized);
    assert.deepEqual(merged.changes, [{ kind: "kept", key: "POOL_MECHANICAL", local: "claude-cap", template: "dollars" }]);
    assert.deepEqual(merged.notices, ["no install record; pins cannot be told from stale defaults"]);
    const modes: readonly Mode[] = ["reset-all", { kind: "reset", key: "POOL_MECHANICAL" }];
    for (const mode of modes) {
      const reset = mergeRegistries(OLD_TEMPLATE, parseRegistry(OLD_TEMPLATE, "template"), parseRegistry(customized, "local"), record, mode);
      assert.equal(reset.text, OLD_TEMPLATE);
      assert.deepEqual(reset.changes, [{ kind: "reset", key: "POOL_MECHANICAL", from: "claude-cap", to: "dollars" }]);
    }
    assert.deepEqual(mergeRegistries(OLD_TEMPLATE, parseRegistry(OLD_TEMPLATE, "template"), parseRegistry(OLD_TEMPLATE, "local"), record).notices, []);
  }
});

void test("interrupted record commits heal at the same template and remain visible pins after a template change", () => {
  const original = OLD_TEMPLATE + "MODEL_LANE_JUDGMENT_1=gpt-6.1-sol\nEFFORT_LANE_JUDGMENT_1=high\nPOOL_LANE_JUDGMENT_1=dollars\n";
  const intermediate = original.replace("POOL_LANE_JUDGMENT_1=dollars", "POOL_LANE_JUDGMENT_1=codex-cap");
  const newer = original.replace("POOL_LANE_JUDGMENT_1=dollars", "POOL_LANE_JUDGMENT_1=claude-cap");
  const record = baseline(original);
  const retry = mergeRegistries(intermediate, parseRegistry(intermediate, "template"), parseRegistry(intermediate, "local"), record);
  assert.equal(retry.text, intermediate);
  assert.deepEqual(retry.changes, []);
  const resumed = mergeRegistries(newer, parseRegistry(newer, "template"), parseRegistry(intermediate, "local"), record);
  assert.equal(resumed.text, intermediate);
  assert.deepEqual(resumed.changes, [{ kind: "pinned", key: "POOL_LANE_JUDGMENT_1", local: "codex-cap", default: "claude-cap" }]);
  const reset = mergeRegistries(newer, parseRegistry(newer, "template"), parseRegistry(intermediate, "local"), record, { kind: "reset", key: "POOL_LANE_JUDGMENT_1" });
  assert.equal(reset.text, newer);
});

void test("merge property follows the independent decision table and reapply preserves bytes", () => {
  const decisions: readonly [string | undefined, string | undefined, string, string, string | undefined][] = [
    [undefined, undefined, "new", "new", "added"],
    [undefined, "new", "new", "new", undefined],
    ["old", "new", "new", "new", undefined],
    [undefined, "old", "new", "old", "kept"],
    ["old", "old", "new", "new", "updated"],
    ["old", "pin", "new", "pin", "pinned"],
    ["old", undefined, "new", "new", "added"],
    ["new", "pin", "new", "pin", "pinned"],
  ];
  for (const [previous, local, current, expected, kind] of decisions) {
    const templateText = `MODEL_ROLE=${current}\n`;
    const localText = local === undefined ? "" : `MODEL_ROLE=${local}\n`;
    const record = previous === undefined ? undefined : baseline(`MODEL_ROLE=${previous}\n`);
    const merged = mergeRegistries(templateText, parseRegistry(templateText, "template"), parseRegistry(localText, "local"), record);
    assert.equal(merged.text, `MODEL_ROLE=${expected}\n`);
    assert.deepEqual(merged.changes.map((change) => change.kind), kind === undefined ? [] : [kind]);
    const following = mergeRegistries(templateText, parseRegistry(templateText, "template"), parseRegistry(merged.text, "local"), baseline(templateText));
    assert.equal(following.text, merged.text);
  }
});
