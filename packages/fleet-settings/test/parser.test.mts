import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseRegistry, RegistryError } from "../src/index.ts";

void test("shared parser fixtures preserve values and line numbers independently of role resolution", () => {
  const accepted: readonly [string, readonly [string, string, number][]][] = [
    ["absent.env", [["MODEL_LANE_X", "gpt-6-luna", 2], ["POOL_LANE_X", "codex-cap", 3]]],
    ["omit.env", [["MODEL_LANE_X", "gpt-6.1-sol", 2], ["EFFORT_LANE_X", "default", 3], ["POOL_LANE_X", "default", 4]]],
    ["shared-slug.env", [
      ["MODEL_APPROACH_MUSE", "muse-spark-1.3-contributor", 2], ["EFFORT_APPROACH_MUSE", "high", 3], ["POOL_APPROACH_MUSE", "default", 4],
      ["MODEL_REVIEW_MUSE", "muse-spark-1.3-contributor", 5], ["EFFORT_REVIEW_MUSE", "default", 6], ["POOL_REVIEW_MUSE", "default", 7],
    ]],
  ];
  for (const [filename, expected] of accepted) {
    const parsed = parseRegistry(readFileSync(new URL(`./fixtures/model-registry/${filename}`, import.meta.url), "utf8"), filename);
    assert.deepEqual([...parsed.entries].map(([key, entry]) => [key, entry.value, entry.line]), expected, filename);
    assert.equal(parsed.source, filename);
  }
  const rejected: readonly [string, readonly string[]][] = [
    ["empty.env", ["EFFORT_LANE_X", ":3", "is empty"]],
    ["nbsp-comment.env", [":2"]],
    ["nbsp-blank.env", [":2"]],
    ["malformed.env", ["EFFORT_LANE_X", ":3"]],
    ["duplicate.env", ["EFFORT_LANE_X", ":5", "line 3"]],
  ];
  for (const [filename, mentions] of rejected) {
    const text = readFileSync(new URL(`./fixtures/model-registry/${filename}`, import.meta.url), "utf8");
    assert.throws(() => parseRegistry(text, filename), (error: unknown) => {
      assert.ok(error instanceof RegistryError);
      for (const mention of mentions) assert.ok(error.message.includes(mention), error.message);
      return true;
    });
  }
});

void test("registry grammar accepts empty documents and refuses unsafe assignments as a whole", () => {
  for (const text of ["", "\n", " \t\n\t# comment\n"]) assert.equal(parseRegistry(text, "empty").entries.size, 0);
  assert.equal(parseRegistry("MODEL_ROLE=vendor/model:version@tag+,=-\n", "safe").entries.get("MODEL_ROLE")?.value, "vendor/model:version@tag+,=-");
  for (const text of ["MODEL_ROLE=model\r\n", "# comment\r\n", "export MODEL_ROLE=model", " MODEL_ROLE=model", "model_role=model",
    "MODEL_ROLE='model'", "MODEL_ROLE=$MODEL", "MODEL_ROLE=~model", "MODEL_ROLE=model#note", "MODEL_ROLE=model*", "MODEL_ROLE=`command`", "MODEL_ROLE=model name"]) {
    assert.throws(() => parseRegistry(text, "invalid"), RegistryError, text);
  }
});
