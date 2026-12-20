import assert from "node:assert/strict";
import test from "node:test";
import { DIRECTOR_REPORT_RULE, validateDirectorReport, validateDirectorStatus } from "../src/index.ts";

const postedAt = new Date("2026-12-03T07:00:00.000Z");
const decision = { kind: "decision", ticket: "Other_2-9", need: "Pick a release date", evidence: "docs/release.md" };
const blocked = { ...decision, kind: "blocked", blockedSince: "2026-12-03T06:30:00.000Z" };
const named = { ...decision, kind: "named-result", askedAs: "Give me the package totals" };
const status = { ticket: decision.ticket, whatChanged: "Checks passed", timestamp: postedAt.toISOString() };

function refusal(value: unknown, field: string, validate: (entry: unknown) => ReturnType<typeof validateDirectorReport | typeof validateDirectorStatus> = (entry: unknown) => validateDirectorReport(entry, postedAt)): void {
  const result = validate(value);
  assert.equal(result.ok, false);
  assert.equal(result.field, field);
  assert.ok(result.reason.includes(JSON.stringify(DIRECTOR_REPORT_RULE)));
}

await test("accepts a decision with options", () => {
  const entry = { ...decision, operatorBound: true, deadline: postedAt.toISOString(), options: ["Today", "Tomorrow"] };
  assert.deepEqual(validateDirectorReport(entry, postedAt), { ok: true, entry });
});
await test("accepts a block at 30 minutes", () => {
  const entry = { ...blocked, evidence: "owner/repo#123" };
  assert.deepEqual(validateDirectorReport(entry, postedAt), { ok: true, entry });
});
await test("accepts a result asked for by name", () => {
  const entry = { ...named, evidence: "https://localhost/results" };
  assert.deepEqual(validateDirectorReport(entry, postedAt), { ok: true, entry });
});
await test("refuses an unknown kind", () => refusal({ ...decision, kind: "status" }, "kind"));
await test("refuses a missing need", () => refusal({ ...decision, need: undefined }, "need"));
await test("refuses a malformed ticket key", () => {
  for (const ticket of ["1ABC-2", "ABCDEFGHIJKLMNOPQ-2", "A-1234567890", "A B-1"]) {
    refusal({ ...decision, ticket }, "ticket");
  }
});
await test("refuses empty need text", () => refusal({ ...decision, need: "" }, "need"));
await test("refuses whitespace-only required text", () => {
  for (const field of ["ticket", "kind", "need", "evidence"]) refusal({ ...decision, [field]: " " }, field);
  refusal({ ...blocked, blockedSince: " " }, "blockedSince");
  refusal({ ...named, askedAs: " \n " }, "askedAs");
  for (const field of ["ticket", "whatChanged", "timestamp"]) refusal({ ...status, [field]: " " }, field, validateDirectorStatus);
});
await test("refuses need text over 200 characters", () => refusal({ ...decision, need: "a".repeat(201) }, "need"));
await test("refuses control characters in need", () => {
  for (const separator of ["\n", "\r", "\t", "\u0085", "\u2028", "\u2029"]) {
    refusal({ ...decision, need: `first${separator}second` }, "need");
  }
});
await test("refuses empty evidence", () => refusal({ ...decision, evidence: "" }, "evidence"));
await test("refuses evidence over 512 characters", () => refusal({ ...decision, evidence: "a".repeat(513) }, "evidence"));
await test("accepts the supported evidence references", () => {
  for (const evidence of ["https://localhost/results#summary", "docs/results", "results.md", "PR #123", "#123", "commit abc1234", "abc1234"]) {
    const entry = { ...decision, evidence };
    assert.deepEqual(validateDirectorReport(entry, postedAt), { ok: true, entry });
  }
});
await test("refuses evidence outside the reference forms", () => {
  for (const evidence of ["docs/../outside", "http://localhost/result", "../outside", "https://", "look at the logs", "logs", "docs/Release Notes.md"]) {
    refusal({ ...decision, evidence }, "evidence");
  }
});
await test("refuses absolute local paths", () => {
  for (const evidence of ["/tmp/output", "~operator/output", "C:/output"]) refusal({ ...decision, evidence }, "evidence");
});
await test("refuses a malformed deadline", () => refusal({ ...decision, deadline: "2026-12-03T07:00:00Z" }, "deadline"));
await test("refuses an impossible calendar date", () => refusal({ ...decision, deadline: "2026-02-30T07:00:00.000Z" }, "deadline"));
await test("refuses a missing block time", () => refusal({ ...blocked, blockedSince: undefined }, "blockedSince"));
await test("refuses a block younger than 30 minutes", () => {
  refusal({ ...blocked, blockedSince: "2026-12-03T06:30:00.001Z" }, "blockedSince");
});
await test("refuses an invalid post time for a block", () => {
  refusal(blocked, "postedAt", (entry) => validateDirectorReport(entry, new Date(NaN)));
});
await test("refuses missing operator wording", () => refusal({ ...named, askedAs: undefined }, "askedAs"));
await test("refuses empty operator wording", () => refusal({ ...named, askedAs: "" }, "askedAs"));
await test("refuses operator wording over 120 characters", () => refusal({ ...named, askedAs: "a".repeat(121) }, "askedAs"));
await test("accepts multiline operator wording", () => {
  const entry = { ...named, askedAs: "one\ntwo" };
  assert.deepEqual(validateDirectorReport(entry, postedAt), { ok: true, entry });
  for (const control of ["\r", "\t", "\u0085"]) refusal({ ...named, askedAs: `one${control}two` }, "askedAs");
});
await test("refuses a nonboolean operatorBound", () => refusal({ ...decision, operatorBound: "yes" }, "operatorBound"));
await test("refuses more than 12 options", () => refusal({ ...decision, options: Array(13).fill("Yes") }, "options"));
await test("refuses invalid option labels", () => {
  for (const label of ["", " ", "a".repeat(121)]) refusal({ ...decision, options: [label] }, "options.0");
});
await test("refuses fields belonging to another kind", () => {
  refusal({ ...decision, blockedSince: blocked.blockedSince }, "blockedSince");
  refusal({ ...blocked, askedAs: named.askedAs }, "askedAs");
  refusal({ ...named, operatorBound: false }, "operatorBound");
  refusal({ ...named, options: [] }, "options");
});
await test("refuses an extra body field", () => refusal({ ...decision, body: "Details" }, "body"));
await test("limits serialized UTF-8 bytes", () => {
  const entry = { ...decision, options: Array(6).fill("界".repeat(103)) };
  const size = Buffer.byteLength(JSON.stringify(entry));
  entry.options.push("a".repeat(2048 - size - 3));
  assert.equal(Buffer.byteLength(JSON.stringify(entry)), 2048);
  assert.deepEqual(validateDirectorReport(entry, postedAt), { ok: true, entry });
  entry.options[6] += "a";
  refusal(entry, "entry");
});
await test("accepts a separate status entry", () => {
  assert.deepEqual(validateDirectorStatus(status), { ok: true, entry: status });
});
await test("refuses a kind in a status entry", () => refusal({ ...status, kind: "status" }, "kind", validateDirectorStatus));
