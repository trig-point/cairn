import assert from "node:assert/strict";
import test from "node:test";
import {


  rewrite,
  rewriteBytes,
} from "../src/index.ts";

void test("multi-line JSONL rewrites portable paths to escaped Windows targets", () => {
  const sourcePath = "/__cairn_bundle__/project-cwd";
  const targetPath = "D:\\work\\app";
  const note = 'A "quoted" value and a literal backslash pair: \\\\';
  const inputLines = [
    JSON.stringify({ cwd: sourcePath, note }),
    JSON.stringify({ cwd: sourcePath, kind: "tool-result" }),
    "",
  ];
  const expectedLines = [
    JSON.stringify({
      cwd: targetPath,
      note,
    }),
    JSON.stringify({ cwd: targetPath, kind: "tool-result" }),
    "",
  ];
  const input = inputLines.join("\n");
  const expected = expectedLines.join("\n");
  const rewritePlan = [{ from: sourcePath, to: targetPath }];
  const rewritten = rewrite(input, rewritePlan);

  assert.equal(rewritten, expected);
  assert.deepEqual(rewriteBytes(Buffer.from(input), rewritePlan), Buffer.from(expected));
  const rewrittenRecords = rewritten
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { cwd: string; note?: string });
  assert.equal(rewrittenRecords.length, 2);
  assert.equal(rewrittenRecords.every((record) => record.cwd === targetPath), true);
  assert.equal(rewrittenRecords[0]?.note, note);
});

void test("valid JSONL lines stay escaped when a truncated final line is raw-replaced", () => {
  const sourcePath = "/__cairn_bundle__/project-cwd";
  const targetPath = "D:\\new\\tools";
  const inputLines = [
    JSON.stringify({ cwd: sourcePath, kind: "user" }),
    JSON.stringify({ cwd: sourcePath, kind: "assistant" }),
    JSON.stringify({ message: "" }).slice(0, -2) + sourcePath,
  ];
  const expectedLines = [
    JSON.stringify({ cwd: targetPath, kind: "user" }),
    JSON.stringify({ cwd: targetPath, kind: "assistant" }),
    JSON.stringify({ message: "" }).slice(0, -2) + targetPath,
  ];
  const input = inputLines.join("\n");
  const expected = expectedLines.join("\n");
  const rewritePlan = [{ from: sourcePath, to: targetPath }];
  const rewritten = rewrite(input, rewritePlan);

  assert.equal(rewritten, expected);
  assert.deepEqual(rewriteBytes(Buffer.from(input), rewritePlan), Buffer.from(expected));
  assert.equal(
    (JSON.parse(rewrittenLines(rewritten)[0] ?? "{}") as { cwd: string }).cwd,
    targetPath,
  );
  assert.equal(
    (JSON.parse(rewrittenLines(rewritten)[1] ?? "{}") as { cwd: string }).cwd,
    targetPath,
  );
  assert.equal(rewrittenLines(rewritten)[2], expectedLines[2]);
});

function rewrittenLines(text: string): string[] {
  return text.split(/\r?\n/u);
}
