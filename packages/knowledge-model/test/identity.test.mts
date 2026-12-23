import assert from "node:assert/strict";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

import {
  ContractValidationError,
  findTopicByCorpusSlug,
  foldIdentityEvents,
  IdentityEventTooLargeError,
  IdentityStoreAppendError,
  IdentityStoreCorruptionError,
  IdentityStoreReadError,
  isTermId,
  isTopicId,
  JsonLinesIdentityStore,
  MAX_IDENTITY_EVENT_BYTES,
  mintTermId,
  mintTermInTopic,
  mintTopicId,
  normalizeSurfaceForm,
  parseIdentityEvent,
  parseTermId,
  parseTopicId,
  planIdentityEvents,
  resolveSurfaceForm,
  TopicNameHeldError,
  type IdentityEvent,
  type TermId,
  type TopicId,
} from "../src/index.ts";

const temporaryDirectories: string[] = [];

void test.after(async () => {
  for (const temporaryDirectory of temporaryDirectories) {
    await rm(temporaryDirectory, {recursive: true, force: true});
  }
});

async function createStore(): Promise<{
  readonly filePath: string;
  readonly store: JsonLinesIdentityStore;
}> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-knowledge-model-"));
  temporaryDirectories.push(temporaryDirectory);
  const filePath = join(temporaryDirectory, "identity.jsonl");
  return {filePath, store: new JsonLinesIdentityStore(filePath)};
}

function topicCreated(
  topicId: TopicId,
  displayName: string,
  corpusSlug: string | null = null,
  surfaceForms: readonly string[] = [],
): IdentityEvent {
  return {type: "topic-created", topicId, displayName, surfaceForms, corpusSlug};
}

function termCreated(
  termId: TermId,
  writtenForm: string,
  topicIds: readonly TopicId[],
): IdentityEvent {
  return {type: "term-created", termId, writtenForm, topicIds};
}

function assertValidationCode(action: () => unknown, expectedCode: string): void {
  assert.throws(action, (error: unknown) => {
    return error instanceof ContractValidationError
      && error.issues.some((issue) => issue.code === expectedCode);
  });
}

async function assertRejectsValidationCode(
  action: () => Promise<unknown>,
  expectedCode: string,
): Promise<void> {
  await assert.rejects(action, (error: unknown) => {
    return error instanceof ContractValidationError
      && error.issues.some((issue) => issue.code === expectedCode);
  });
}

void test("mints distinct opaque topic and term ids that survive serialization", () => {
  const topicId = mintTopicId();
  const termId = mintTermId();

  assert.equal(isTopicId(topicId), true);
  assert.equal(isTermId(termId), true);
  assert.notEqual(topicId, termId);
  assert.equal(parseTopicId(JSON.parse(JSON.stringify(topicId)) as unknown), topicId);
  assert.equal(parseTermId(JSON.parse(JSON.stringify(termId)) as unknown), termId);
  assertValidationCode(() => parseTopicId("topic-by-name"), "invalid-topic-id");
  assertValidationCode(() => parseTermId(undefined), "missing-term-id");
});

void test("normalizes composition, whitespace, and case without guessing", () => {
  const composed = "  CAF\u00c9\t au   lait  ";
  const decomposed = "cafe\u0301 au lait";

  assert.equal(normalizeSurfaceForm(composed), normalizeSurfaceForm(decomposed));
  assert.notEqual(normalizeSurfaceForm("projection"), normalizeSurfaceForm("projections"));
  assert.notEqual(normalizeSurfaceForm("color"), normalizeSurfaceForm("colour"));
});

void test("rejects an empty term topic list and accepts the one-topic boundary", () => {
  const topicId = mintTopicId();
  const termId = mintTermId();

  assertValidationCode(
    () => parseIdentityEvent(termCreated(termId, "projection", [])),
    "empty-topic-list",
  );
  assert.deepEqual(
    parseIdentityEvent(termCreated(termId, "projection", [topicId])),
    termCreated(termId, "projection", [topicId]),
  );
});

void test("keeps stored surface forms unchanged while resolving normalized forms", () => {
  const topicId = mintTopicId();
  const state = foldIdentityEvents([
    topicCreated(topicId, "Caf\u00e9 au Lait", null, ["  Coffee\tMilk  "]),
  ]);

  assert.equal(state.topics.get(topicId)?.displayName, "Caf\u00e9 au Lait");
  assert.deepEqual(state.topics.get(topicId)?.surfaceForms, ["  Coffee\tMilk  "]);
  assert.deepEqual(resolveSurfaceForm(state, "cafe\u0301   AU lait"), {
    status: "match",
    candidate: {kind: "topic", id: topicId},
  });
  assert.deepEqual(resolveSurfaceForm(state, " coffee milk "), {
    status: "match",
    candidate: {kind: "topic", id: topicId},
  });
});

void test("reports unknown, same-kind alias collisions, and topic-term collisions distinctly", () => {
  const firstTopicId = mintTopicId();
  const secondTopicId = mintTopicId();
  const termId = mintTermId();
  const state = foldIdentityEvents([
    topicCreated(firstTopicId, "Linear algebra", null, ["projection"]),
    topicCreated(secondTopicId, "Relational algebra", null, ["projection"]),
    termCreated(termId, "projection", [firstTopicId]),
    {type: "term-in-topic-asserted", termId, topicId: firstTopicId},
  ]);

  assert.deepEqual(resolveSurfaceForm(state, "unseen"), {status: "unknown"});
  assert.equal(state.topics.size, 2);
  assert.equal(state.terms.size, 1);
  assert.equal(state.memberships.size, 1);
  const resolution = resolveSurfaceForm(state, "projection", firstTopicId);
  assert.equal(resolution.status, "ambiguous");
  if (resolution.status !== "ambiguous") return;
  assert.deepEqual(resolution.candidates, [
    {kind: "topic", id: firstTopicId},
    {kind: "topic", id: secondTopicId},
    {kind: "term", id: termId, termInTopic: {termId, topicId: firstTopicId}},
  ]);
});

void test("scopes term resolution to a topic so familiarity cannot bleed across senses", () => {
  const firstTopicId = mintTopicId();
  const secondTopicId = mintTopicId();
  const termId = mintTermId();
  const state = foldIdentityEvents([
    topicCreated(firstTopicId, "Rendering"),
    topicCreated(secondTopicId, "Databases"),
    termCreated(termId, "projection", [firstTopicId, secondTopicId]),
    {type: "term-in-topic-asserted", termId, topicId: firstTopicId},
  ]);

  assert.deepEqual(resolveSurfaceForm(state, "projection", firstTopicId), {
    status: "match",
    candidate: {kind: "term", id: termId, termInTopic: {termId, topicId: firstTopicId}},
  });
  assert.deepEqual(resolveSurfaceForm(state, "projection", secondTopicId), {status: "unknown"});
});

void test("returns each active sense when context-free resolution is ambiguous", () => {
  const firstTopicId = mintTopicId();
  const secondTopicId = mintTopicId();
  const termId = mintTermId();
  const state = foldIdentityEvents([
    topicCreated(firstTopicId, "Rendering"),
    topicCreated(secondTopicId, "Databases"),
    termCreated(termId, "projection", [firstTopicId, secondTopicId]),
    {type: "term-in-topic-asserted", termId, topicId: firstTopicId},
    {type: "term-in-topic-asserted", termId, topicId: secondTopicId},
  ]);

  const resolution = resolveSurfaceForm(state, "projection");
  assert.equal(resolution.status, "ambiguous");
  if (resolution.status !== "ambiguous") return;
  assert.deepEqual(resolution.candidates.map((candidate) => candidate.kind === "term"
    ? candidate.termInTopic.topicId
    : candidate.id), [firstTopicId, secondTopicId]);
});

void test("mints a term-in-topic key only for a topic in the frozen list", () => {
  const namedTopicId = mintTopicId();
  const otherTopicId = mintTopicId();
  const termId = mintTermId();
  const state = foldIdentityEvents([
    topicCreated(namedTopicId, "Rendering"),
    topicCreated(otherTopicId, "Databases"),
    termCreated(termId, "projection", [namedTopicId]),
  ]);

  assert.deepEqual(mintTermInTopic(state, termId, namedTopicId), {termId, topicId: namedTopicId});
  assertValidationCode(
    () => mintTermInTopic(state, termId, otherTopicId),
    "term-topic-membership-mismatch",
  );
});

void test("makes a tombstone terminal for one pair while preserving other pairs", () => {
  const firstTopicId = mintTopicId();
  const secondTopicId = mintTopicId();
  const termId = mintTermId();
  const historicalKey = {termId, topicId: firstTopicId};
  const state = foldIdentityEvents([
    topicCreated(firstTopicId, "Rendering"),
    topicCreated(secondTopicId, "Databases"),
    termCreated(termId, "projection", [firstTopicId, secondTopicId]),
    {type: "term-in-topic-asserted", termId, topicId: firstTopicId},
    {type: "term-in-topic-asserted", termId, topicId: secondTopicId},
    {type: "term-in-topic-tombstoned", termId, topicId: firstTopicId},
  ]);

  assertValidationCode(
    () => mintTermInTopic(state, termId, firstTopicId),
    "term-in-topic-tombstoned",
  );
  assert.deepEqual(mintTermInTopic(state, termId, secondTopicId), {termId, topicId: secondTopicId});
  assert.deepEqual(resolveSurfaceForm(state, "projection", firstTopicId), {status: "unknown"});
  assert.equal(state.memberships.size, 2);
  assert.deepEqual(historicalKey, {termId, topicId: firstTopicId});
  assertValidationCode(
    () => foldIdentityEvents([
      topicCreated(firstTopicId, "Rendering"),
      termCreated(termId, "projection", [firstTopicId]),
      {type: "term-in-topic-tombstoned", termId, topicId: firstTopicId},
      {type: "term-in-topic-asserted", termId, topicId: firstTopicId},
    ]),
    "term-in-topic-tombstoned",
  );
});

void test("freezes a term topic list and folds repeated assertions as a union", () => {
  const firstTopicId = mintTopicId();
  const secondTopicId = mintTopicId();
  const termId = mintTermId();
  const sourceTopicIds: TopicId[] = [firstTopicId, secondTopicId];
  const state = foldIdentityEvents([
    topicCreated(firstTopicId, "Rendering"),
    topicCreated(secondTopicId, "Databases"),
    termCreated(termId, "projection", sourceTopicIds),
    {type: "term-in-topic-asserted", termId, topicId: firstTopicId},
    {type: "term-in-topic-asserted", termId, topicId: firstTopicId},
    {type: "term-in-topic-asserted", termId, topicId: secondTopicId},
  ]);
  sourceTopicIds.pop();

  assert.deepEqual(state.terms.get(termId)?.topicIds, [firstTopicId, secondTopicId]);
  assert.equal(Object.isFrozen(state.terms.get(termId)?.topicIds), true);
  assert.equal(state.memberships.size, 2);
});

void test("rejects duplicate ids within and across entity kinds", () => {
  const duplicateId = mintTopicId();
  const otherTopicId = mintTopicId();

  assertValidationCode(
    () => foldIdentityEvents([
      topicCreated(duplicateId, "First"),
      topicCreated(duplicateId, "Second"),
    ]),
    "duplicate-id",
  );
  assertValidationCode(
    () => foldIdentityEvents([
      topicCreated(duplicateId, "First"),
      topicCreated(otherTopicId, "Other"),
      termCreated(duplicateId as unknown as TermId, "First", [otherTopicId]),
    ]),
    "duplicate-id",
  );
});

void test("enforces a live corpus slug on append and while folding", async () => {
  const firstTopicId = mintTopicId();
  const secondTopicId = mintTopicId();
  const {store} = await createStore();
  await store.append(topicCreated(firstTopicId, "First", "shared-slug"));

  await assertRejectsValidationCode(
    () => store.append(topicCreated(secondTopicId, "Second", "shared-slug")),
    "duplicate-corpus-slug",
  );
  assertValidationCode(
    () => foldIdentityEvents([
      topicCreated(firstTopicId, "First", "shared-slug"),
      topicCreated(secondTopicId, "Second", "shared-slug"),
    ]),
    "duplicate-corpus-slug",
  );
});

void test("changes and clears a corpus slug without changing topic identity", () => {
  const firstTopicId = mintTopicId();
  const secondTopicId = mintTopicId();
  const state = foldIdentityEvents([
    topicCreated(firstTopicId, "First", "old-slug"),
    {type: "topic-joined", topicId: firstTopicId, corpusSlug: null},
    topicCreated(secondTopicId, "Second", "old-slug"),
    {type: "topic-joined", topicId: firstTopicId, corpusSlug: "future-corpus-slug"},
  ]);

  assert.equal(state.topics.get(firstTopicId)?.id, firstTopicId);
  assert.equal(state.topics.get(firstTopicId)?.corpusSlug, "future-corpus-slug");
  assert.equal(state.topics.get(secondTopicId)?.corpusSlug, "old-slug");
  assert.equal(findTopicByCorpusSlug(state, "future-corpus-slug")?.id, firstTopicId);
  assert.equal(findTopicByCorpusSlug(state, "missing-slug"), undefined);
});

void test("rejects unknown event types and extra fields", () => {
  assertValidationCode(
    () => parseIdentityEvent({type: "term-topics-replaced"}),
    "unknown-event-type",
  );
  assertValidationCode(
    () => parseIdentityEvent({...topicCreated(mintTopicId(), "Topic"), prerequisiteIds: []}),
    "unknown-event-field",
  );
});

void test("rejects identity events whose expected fields are inherited", () => {
  const prototypeEvent = topicCreated(mintTopicId(), "Topic");
  const inheritedEvent: unknown = Object.create(prototypeEvent);

  assertValidationCode(
    () => parseIdentityEvent(inheritedEvent),
    "missing-event-field",
  );
});

void test("returns empty state for an absent log but types other read failures", async () => {
  const {filePath, store} = await createStore();
  const emptyState = await store.load();

  assert.equal(emptyState.topics.size, 0);
  assert.equal(emptyState.terms.size, 0);
  const directoryStore = new JsonLinesIdentityStore(join(filePath, "child.jsonl"));
  await writeFile(filePath, "not a directory\n", "utf8");
  await assert.rejects(() => directoryStore.load(), IdentityStoreReadError);
});

void test("loads an empty identity state when the log and its parent folders do not exist", async () => {
  const {filePath} = await createStore();
  const state = await new JsonLinesIdentityStore(join(filePath, "..", "missing", "deeper", "identity.jsonl")).load();

  assert.equal(state.topics.size, 0);
  assert.equal(state.terms.size, 0);
});

void test("fails loudly on malformed and truncated trailing records", async () => {
  const first = await createStore();
  await writeFile(first.filePath, "{\"type\":\"topic-created\"", "utf8");
  await assert.rejects(() => first.store.load(), (error: unknown) => {
    return error instanceof IdentityStoreCorruptionError && error.lineNumber === 1;
  });

  const second = await createStore();
  await writeFile(second.filePath, "not-json\n", "utf8");
  await assert.rejects(() => second.store.load(), IdentityStoreCorruptionError);

  const third = await createStore();
  await writeFile(third.filePath, "{\"type\":\"term-topics-replaced\"}\n", "utf8");
  await assert.rejects(() => third.store.load(), (error: unknown) => {
    if (!(error instanceof IdentityStoreCorruptionError)) return false;
    if (!(error.cause instanceof ContractValidationError)) return false;
    return error.cause.issues.some((issue) => issue.code === "unknown-event-type");
  });
});

void test("rejects an oversized event before writing any bytes and accepts the cap boundary", async () => {
  const {filePath, store} = await createStore();
  const topicId = mintTopicId();
  const fixedEventBytes = Buffer.byteLength(JSON.stringify(topicCreated(topicId, "", null))) + 1;
  const exactDisplayName = "a".repeat(MAX_IDENTITY_EVENT_BYTES - fixedEventBytes);

  await store.append(topicCreated(topicId, exactDisplayName));
  assert.equal((await readFile(filePath)).byteLength, MAX_IDENTITY_EVENT_BYTES);

  const oversizedStoreData = await createStore();
  await assert.rejects(
    () => oversizedStoreData.store.append(topicCreated(mintTopicId(), `${exactDisplayName}a`)),
    IdentityEventTooLargeError,
  );
  await assert.rejects(() => readFile(oversizedStoreData.filePath), {code: "ENOENT"});
});

void test("writes compact single-line events and reloads the file on every call", async () => {
  const {filePath, store} = await createStore();
  const firstTopicId = mintTopicId();
  const secondTopicId = mintTopicId();
  await store.append(topicCreated(firstTopicId, "First"));
  const firstLoad = await store.load();
  assert.equal(firstLoad.topics.size, 1);

  await writeFile(
    filePath,
    `${await readFile(filePath, "utf8")}${JSON.stringify(topicCreated(secondTopicId, "Second"))}\n`,
    "utf8",
  );
  const secondLoad = await store.load();
  const contents = await readFile(filePath, "utf8");

  assert.equal(firstLoad.topics.size, 1);
  assert.equal(secondLoad.topics.size, 2);
  assert.equal(contents.split("\n").filter(Boolean).length, 2);
  assert.equal(contents.includes("\n  "), false);
});

void test("validates append semantics before changing the log", async () => {
  const {filePath, store} = await createStore();
  const topicId = mintTopicId();
  const termId = mintTermId();
  await store.append(topicCreated(topicId, "Topic"));
  const before = await readFile(filePath, "utf8");

  await assertRejectsValidationCode(
    () => store.append(termCreated(termId, "term", [])),
    "empty-topic-list",
  );
  assert.equal(await readFile(filePath, "utf8"), before);
});

void test("rejects sparse surface forms before writing", async () => {
  const {filePath, store} = await createStore();
  const sparseSurfaceForms = new Array<string>(1);

  await assertRejectsValidationCode(
    () => store.append(topicCreated(mintTopicId(), "Topic", null, sparseSurfaceForms)),
    "invalid-string-array",
  );
  await assert.rejects(() => readFile(filePath), {code: "ENOENT"});
});

void test("reports an append failure instead of claiming a missing-parent write succeeded", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-knowledge-model-"));
  temporaryDirectories.push(temporaryDirectory);
  const filePath = join(temporaryDirectory, "missing", "identity.jsonl");
  const store = new JsonLinesIdentityStore(filePath);

  await assert.rejects(
    () => store.append(topicCreated(mintTopicId(), "Topic")),
    IdentityStoreAppendError,
  );
  await assert.rejects(() => readFile(filePath), {code: "ENOENT"});
});

void test("planning refuses a new topic or name that another topic answers to", async (context) => {
  const holderId = mintTopicId();
  const otherId = mintTopicId();
  const state = foldIdentityEvents([topicCreated(holderId, "Raft", null, ["Raft consensus"])]);
  const other = topicCreated(otherId, "Paxos");
  const refused: readonly {readonly name: string; readonly events: readonly IdentityEvent[]}[] = [
    {name: "a display name", events: [topicCreated(otherId, "RAFT")]},
    {name: "a surface form", events: [topicCreated(otherId, "Paxos", null, ["raft  consensus"])]},
    {name: "a new name", events: [other, {type: "topic-named", topicId: otherId, surfaceForm: "raft"}]},
  ];

  for (const refusal of refused) {
    await context.test(refusal.name, () => {
      assert.throws(() => planIdentityEvents(state, refusal.events), (error: unknown) => {
        assert.ok(error instanceof TopicNameHeldError);
        assert.deepEqual([error.topicId, error.displayName], [holderId, "Raft"]);
        return true;
      });
    });
  }
  await context.test("a topic may be named what it already holds", () => {
    assert.doesNotThrow(() => planIdentityEvents(state, [{type: "topic-named", topicId: holderId, surfaceForm: "RAFT"}]));
  });
  await context.test("a new topic may repeat its own display name", () => {
    assert.equal(planIdentityEvents(state, [topicCreated(otherId, "Paxos", null, ["paxos"])]).topics.size, 2);
  });
});

void test("a log that already holds a shared name loads and reads as ambiguous", async () => {
  const firstId = mintTopicId();
  const secondId = mintTopicId();
  const {filePath, store} = await createStore();
  const events: readonly IdentityEvent[] = [
    topicCreated(firstId, "Raft"),
    topicCreated(secondId, "RAFT"),
    {type: "topic-named", topicId: secondId, surfaceForm: "raft"},
  ];
  await writeFile(filePath, events.map((event) => `${JSON.stringify(event)}\n`).join(""));

  assert.equal(resolveSurfaceForm(await store.load(), "raft").status, "ambiguous");
});

void test("a topic may take a name that a term holds", async () => {
  const topicId = mintTopicId();
  const termId = mintTermId();
  const {store} = await createStore();
  await store.append(topicCreated(topicId, "Raft"));
  const otherId = mintTopicId();
  await store.append(topicCreated(otherId, "Leases"));
  await store.append(termCreated(termId, "Leader lease", [otherId]));
  await store.append({type: "term-in-topic-asserted", termId, topicId: otherId});
  const held = resolveSurfaceForm(await store.load(), "Leader lease");
  assert.equal(held.status === "match" && held.candidate.kind, "term");

  await store.append({type: "topic-named", topicId, surfaceForm: "Leader lease"});

  assert.deepEqual((await store.load()).topics.get(topicId)?.surfaceForms, ["Leader lease"]);
});

void test("a topic name event needs an existing topic and a form that is not empty", () => {
  const topicId = mintTopicId();
  const state = foldIdentityEvents([]);

  assertValidationCode(() => planIdentityEvents(state, [{type: "topic-named", topicId, surfaceForm: "Raft"}]), "unknown-topic");
  assertValidationCode(() => parseIdentityEvent({type: "topic-named", topicId, surfaceForm: "  "}), "empty-surface-form");
});
