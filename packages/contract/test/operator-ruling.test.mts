import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { operatorRulingRequestSchema, parseClientMessage, parseServerMessage } from "../src/index.ts";
import { cardDigest, cardMatches, legacyEntryProblem, v2EntryProblem, type CardFields, type OverrideEntry } from "../src/operator-ruling.ts";

const vectors = JSON.parse(readFileSync(new URL("ruling-card-vectors.json", import.meta.url), "utf8")) as
  Array<{ card: CardFields; v2: string; v1?: string; rejectedV1?: string }>;
const at = "2026-12-12T10:00:00-05:00";
const confirmation = { words: "Yes", at, session: "session-operator" };
const entries = vectors.map(({ card, v2 }) => ({ ...card, setAt: at, setBy: "operator", confirmed: { ...confirmation, card: v2 } }));
const standing = entries[0]!;
const temporary = entries[1]!;
const workBound = entries[2]!;
const legacy = { id: "legacy", text: "Keep this", until: temporary.until!, setAt: at, setBy: "operator" };
const migrated = { id: legacy.id, kind: "temporary", rule: legacy.text, until: legacy.until,
  raw: { words: "(recorded before raw words were kept)", at, session: null }, setAt: at, setBy: "operator", legacy: true };

void test("ruling cards match the shared v2 and v1 digests", () => {
  assert.equal(vectors.length, 5);
  for (const { card, v2, v1, rejectedV1 } of vectors) {
    assert.equal(cardDigest(card), v2);
    assert.equal(cardMatches(card, v2), true);
    if (v1 !== undefined) assert.equal(cardMatches(card, v1), true);
    if (rejectedV1 !== undefined) assert.equal(cardMatches(card, rejectedV1), false);
  }
});

void test("ruling validation accepts each entry kind and refuses invalid stored fields", () => {
  for (const valid of [standing, temporary, workBound, migrated]) assert.equal(v2EntryProblem(valid), undefined);
  assert.equal(v2EntryProblem({ ...standing, until: temporary.until }), "has an until on a standing entry");
  assert.equal(v2EntryProblem({ ...temporary, until: "2026-02-30T10:00:00-05:00" }), "has an invalid until");
  assert.equal(v2EntryProblem({ ...workBound, work: [] }), "has an invalid work list");
  assert.equal(v2EntryProblem({ ...migrated, legacy: false }), "is legacy but not temporary");
  assert.equal(v2EntryProblem({ ...standing, rule: "Changed after confirmation" }), "has a card that does not match its fields");
  assert.equal(v2EntryProblem({ ...standing, scope: ["global", "crew-a"] }), "has an invalid scope");
  assert.equal(v2EntryProblem(null), "is not an object");
  const earlier = { confirmed: standing.confirmed };
  const scope = ["crew-a"];
  const rescoped = { ...standing, scope, confirmed: { ...confirmation, card: cardDigest({ ...standing, scope }) }, earlierScopes: [earlier] };
  assert.equal(v2EntryProblem(rescoped), undefined);
  assert.equal(v2EntryProblem({ ...rescoped, earlierScopes: [{ ...earlier, scope: ["crew-b"] }] }), "has an invalid earlier scope list");
  assert.equal(v2EntryProblem({ ...migrated, earlierScopes: [] }), "has an invalid earlier scope list");
  assert.equal(legacyEntryProblem(legacy), undefined);
  assert.equal(legacyEntryProblem({ ...legacy, text: "" }), "has no text");
});

void test("a ruling answer needs typed words or a clicked option, and neither may be blank", () => {
  const [both, optionOnly] = [entries[3]!, entries[4]!];
  for (const valid of [both, optionOnly]) assert.equal(v2EntryProblem(valid), undefined);
  for (const raw of [
    { at, session: "session-2" }, { ...optionOnly.raw, words: "" }, { ...both.raw, option: " " }, { ...both.raw, option: "two\nlines" },
    { ...both.raw, words: "two\nlines" },
  ]) assert.equal(v2EntryProblem({ ...both, raw }), "has invalid raw words");
  assert.equal(v2EntryProblem({ ...migrated, raw: { ...migrated.raw, words: "two\nlines" } }), undefined);
  assert.equal(v2EntryProblem({ ...migrated, raw: { ...migrated.raw, option: "two\nlines" } }), "has invalid raw words");
  assert.equal(v2EntryProblem({ ...optionOnly, raw: { ...optionOnly.raw, option: "Drop it" } }), "has a card that does not match its fields");
});

void test("ruling wire messages round trip actions, paging, provenance and refusals", () => {
  const request = { type: "operator.ruling.request", requestId: "ruling-1" };
  const parsed = operatorRulingRequestSchema.parse({ ...request, operation: { action: "add", entry: standing } });
  assert.equal(parsed.operation.action, "add");
  const parsedEntry: OverrideEntry = parsed.operation.entry;
  assert.equal(cardDigest(parsed.operation.entry), parsedEntry.confirmed?.card);
  const origin = { machine: "member-a", receivedAt: at };
  const ended = { ...temporary, clearedAt: at, clearedReason: "Done" };
  const retired = { ...standing, retired: confirmation };
  const cursor = { storeId: "store-1", revision: 2, offset: 1 };
  for (const operation of [
    { action: "list", includeEnded: false }, { action: "list", includeEnded: true, cursor },
    { action: "add", entry: standing }, { action: "clear", id: temporary.id, setAt: at, clearedAt: at, clearedReason: "Done" },
    { action: "retire", id: standing.id, retired: confirmation }, { action: "scope", id: standing.id, scope: ["crew-a"] },
    { action: "scope", id: standing.id, scope: ["crew-a"], confirmed: standing.confirmed },
    { action: "import", entries: [migrated, ended, retired, workBound, { ...standing, earlierScopes: [{ confirmed: standing.confirmed }] }] },
  ]) assert.deepEqual(parseClientMessage({ ...request, operation }), { ...request, operation });
  assert.throws(() => parseClientMessage({ ...request, operation: { action: "list", includeEnded: true, cursor: { storeId: cursor.storeId, offset: 1 } } }));
  assert.throws(() => parseClientMessage({ ...request, operation: { action: "list", includeEnded: true, cursor: { ...cursor, offset: 0 } } }));
  const reply = { type: "operator.ruling.result", requestId: request.requestId };
  for (const result of [
    { kind: "list", storeId: cursor.storeId, revision: cursor.revision, entries: [{ entry: standing, origin }], nextOffset: 1 },
    { kind: "list", storeId: cursor.storeId, revision: cursor.revision, entries: [], nextOffset: null },
    { kind: "entry", entry: standing, origin, revision: cursor.revision, changed: false },
    { kind: "import", storeId: cursor.storeId, revision: cursor.revision, imported: 2, unchanged: 1 },
    { kind: "error", code: "invalid", detail: "has an invalid until" },
    { kind: "error", code: "invalid", detail: "a".repeat(300) },
    ...["not-host", "unauthenticated", "digest-mismatch", "conflict", "invalid", "too-large", "clock-skew", "not-found"]
      .map(code => ({ kind: "error", code })),
  ]) assert.deepEqual(parseServerMessage({ ...reply, result }), { ...reply, result });
  assert.throws(() => parseServerMessage({ ...reply, result: { kind: "error", code: "other" } }));
  assert.throws(() => parseServerMessage({ ...reply, result: { kind: "error", code: "invalid", detail: "a".repeat(301) } }));
  assert.throws(() => parseServerMessage({ ...reply, result: { kind: "error", code: "invalid", detail: "two\nlines" } }));
  assert.throws(() => parseServerMessage({ ...reply, result: { kind: "import", storeId: cursor.storeId, revision: cursor.revision, imported: -1, unchanged: 0 } }));
});

void test("ruling results accept busy and reject unknown codes", () => {
  const reply = { type: "operator.ruling.result", requestId: "busy-1" };
  const result = { kind: "error", code: "busy", detail: "Rulings store busy. Retry." };
  assert.deepEqual(parseServerMessage({ ...reply, result }), { ...reply, result });
  assert.throws(() => parseServerMessage({ ...reply, result: { ...result, code: "other" } }));
});
