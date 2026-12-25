import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { findingClusterKey, projectReviewRound } from "../src/round/index.ts";
import type { ReviewRoundInput } from "../src/round/index.ts";

type Context = Parameters<typeof projectReviewRound>[1];
type Labels = Context["clusterLabels"] extends ReadonlyMap<string, infer Label> ? Label : never;
const captured = JSON.parse(readFileSync(new URL("./fixtures/old-round-writer.json", import.meta.url), "utf8")) as {
  fixtures: {
    input: ReviewRoundInput;
    context: Omit<Context, "clusterLabels"> & { labels: [string, Labels][] };
    expected: {
      roundKey: string; payloadJson: string; events: string[]; comparable: number; reason: string;
      findings: unknown[]; sources: unknown[];
    };
  }[];
  invalid: { input: ReviewRoundInput; expected: unknown };
};

void test("matches the old writer's payload and event bytes", () => {
  assert.equal(captured.fixtures.length, 3);
  for (const { input, context, expected } of captured.fixtures) {
    const result = projectReviewRound(input, { ...context, clusterLabels: new Map(context.labels) });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.roundKey, expected.roundKey);
    assert.equal(result.payloadJson, expected.payloadJson);
    assert.deepEqual(result.events.map((event) => JSON.stringify(event)), expected.events);
    assert.equal(Number(result.comparison.comparable), expected.comparable);
    assert.equal(result.comparison.reason, expected.reason);
    const orderedFindings = [...result.findings].sort((left, right) => left.id.localeCompare(right.id));
    assert.deepEqual(orderedFindings.map(({ id, assessment, warnedFamilyId }) => ({ id, assessment, warnedFamilyId })), expected.findings);
    assert.deepEqual(orderedFindings.flatMap(({ id, sources }) =>
      [...sources].sort((left, right) => left.seatId.localeCompare(right.seatId)).map((source) => ({ findingId: id, ...source }))), expected.sources);
  }
  const { labels } = captured.fixtures[0]!.context;
  assert.equal(findingClusterKey(captured.fixtures[0]!.input.findings[0]!), labels[0]?.[0]);
});

void test("refuses invalid rounds and timestamps before projection", () => {
  const { input, context, expected } = captured.fixtures[0]!;
  const resolved = { ...context, clusterLabels: new Map(context.labels) };
  assert.deepEqual(projectReviewRound(captured.invalid.input, resolved), captured.invalid.expected);
  assert.deepEqual(projectReviewRound({ ...input, supersedesRoundKey: expected.roundKey }, resolved), {
    ok: false, code: "INVALID_ROUND", problems: ["supersedesRoundKey cannot name the new round itself"],
  });
  const multipleFaults = { ...input, dispositionReason: "", verdictsBySeat: { CodeRabbit: "bogus" } };
  assert.deepEqual(projectReviewRound(multipleFaults as unknown as ReviewRoundInput, resolved), {
    ok: false, code: "INVALID_ROUND",
    problems: ["dispositionReason is required and cannot be blank for needs-rewrite", "verdictsBySeat.coderabbit has an unrecognized verdict 'bogus'"],
  });
  const invalidTimestamps = [undefined, 123, "", "2026-02-30T12:30:00Z", "2026-11-01T12:30:00", "2026-11-01T12:30:00+24:00"];
  for (const timestamp of invalidTimestamps) {
    assert.deepEqual(projectReviewRound(input, { ...resolved, timestamp: timestamp as string }), {
      ok: false, code: "INVALID_ROUND", problems: ["timestamp must be an ISO-8601 timestamp"],
    });
  }
  for (const timestamp of ["2024-02-29T12:30:00.1234-05:00", "2026-11-01T12:30Z"]) {
    assert.equal(projectReviewRound(input, { ...resolved, timestamp }).ok, true);
  }
  const marks: [object, string][] = [
    [{ critical: "yes" }, "has a 'critical' that is not a boolean"],
    ...["security", ["privacy"], [undefined]].map((touches): [object, string] => [{ touches }, "has 'touches' that is not a list of security, keys, money, concurrency, data-migration"]),
    [{ touches: ["keys", "keys"] }, "lists a touch more than once"],
  ];
  for (const [mark, problem] of marks) {
    const marked = { ...input, findings: [{ ...input.findings[0], ...mark }] } as unknown as ReviewRoundInput;
    assert.deepEqual(projectReviewRound(marked, resolved), { ok: false, code: "INVALID_ROUND", problems: [`finding 'site-z' ${problem}`] });
  }
  const malformed = { ...input, findings: [{ ...input.findings[0], corroboratedBy: "not-a-list" }] };
  assert.equal(projectReviewRound(malformed as unknown as ReviewRoundInput, resolved).ok, false);
});
