import assert from "node:assert/strict";
import test from "node:test";
import { ESLint } from "eslint";

const ruleId = "cairn/no-rounded-ino";
const samplePath = "packages/corpus-core/src/corpus.ts";

const rejectedSource = `import type { Stats, BigIntStats } from "node:fs";

export function readMembers(stats: Stats, mixed: Stats | BigIntStats): number[] {
  const { ino } = stats;
  const { ino: renamed } = stats;
  const { ["ino"]: literalDestructured } = stats;
  const { ino: withDefault = 0 } = stats;
  return [
    stats.ino,
    stats["ino"],
    stats[\`ino\`],
    mixed.ino,
    ino,
    renamed,
    literalDestructured,
    withDefault,
  ].map(Number);
}
`;

const acceptedSource = `import type { BigIntStats } from "node:fs";

export function readExact(stats: BigIntStats): bigint[] {
  const { ino } = stats;
  const { ino: renamed } = stats;
  const { ["ino"]: literalDestructured } = stats;
  const { ino: withDefault = 0n } = stats;
  return [
    stats.ino,
    stats["ino"],
    stats[\`ino\`],
    ino,
    renamed,
    literalDestructured,
    withDefault,
  ];
}
`;

void test("cairn/no-rounded-ino rejects number and union ino reads across member, literal key, and destructuring", async () => {
  const eslint = new ESLint({ cwd: process.cwd() });
  const results = await eslint.lintText(rejectedSource, { filePath: samplePath });
  const hits = results[0]?.messages.filter((message) => message.ruleId === ruleId) ?? [];
  assert.equal(hits.length, 8);
  assert.deepEqual(
    hits.map((message) => message.line),
    [4, 5, 6, 7, 9, 10, 11, 12],
  );
  assert.ok(hits.every((message) => message.severity === 2 && message.messageId === "roundedIno"));
});

void test("cairn/no-rounded-ino accepts bigint ino reads across member, literal key, and destructuring", async () => {
  const eslint = new ESLint({ cwd: process.cwd() });
  const results = await eslint.lintText(acceptedSource, { filePath: samplePath });
  const hits = results[0]?.messages.filter((message) => message.ruleId === ruleId) ?? [];
  assert.deepEqual(hits, []);
});

void test("repository config enables cairn/no-rounded-ino on product source and control disables it", async () => {
  const eslint = new ESLint({ cwd: process.cwd() });
  for (const file of [
    "packages/corpus-core/src/corpus.ts",
    "packages/connector/src/dispatch-roster.ts",
    "packages/cli/src/setup-answers.ts",
    "packages/sidecar/src/static-web.ts",
    "packages/contract/src/fleet-revocation-file.ts",
    "packages/review-store/src/history-path.ts",
    "apps/web/src/main.tsx",
    "scripts/ci-lint.mts",
  ]) {
    const config = await eslint.calculateConfigForFile(file) as { rules?: Record<string, unknown[]> };
    assert.equal(config.rules?.[ruleId]?.[0], 2, file);
  }
  const disabled = new ESLint({ cwd: process.cwd(), overrideConfig: { rules: { [ruleId]: "off" } } });
  const results = await disabled.lintText(rejectedSource, { filePath: samplePath });
  assert.deepEqual(results[0]?.messages.filter((message) => message.ruleId === ruleId) ?? [], []);
});
