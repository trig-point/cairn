import assert from "node:assert/strict";
import test from "node:test";
import {
  GLOSSARY_CONTEXT_MAX_CHARS,
  GLOSSARY_TERM_MAX_CHARS,
  glossaryDefineSchema,
  glossaryDefinitionSchema,
  parseClientMessage,
} from "../src/index.ts";

const request = { type: "glossary.define", requestId: "web-glossary-1", version: "1", term: "EBUSY", context: "The rename failed with EBUSY." };
const reply = {
  type: "glossary.definition",
  requestId: "web-glossary-1",
  definition: "The file is open in another process.",
  learnMoreUrl: "https://localhost/docs/errors",
  learnMoreLabel: "Node.js errors",
};

void test("glossary.define decodes a term and its context, and refuses an oversized or empty term or an oversized context", () => {
  assert.equal(GLOSSARY_TERM_MAX_CHARS, 80);
  assert.equal(GLOSSARY_CONTEXT_MAX_CHARS, 500);
  assert.deepEqual(parseClientMessage(request), request);
  const longest = { ...request, term: "t".repeat(80), context: "c".repeat(500) };
  assert.deepEqual(parseClientMessage(longest), longest);
  assert.ok(glossaryDefineSchema.safeParse({ ...request, context: "" }).success, "an empty context is allowed");
  const refused: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ["term over 80", { ...request, term: "t".repeat(81) }],
    ["empty term", { ...request, term: "" }],
    ["context over 500", { ...request, context: "c".repeat(501) }],
    ["wrong version", { ...request, version: "2" }],
    ["missing request ID", { ...request, requestId: undefined }],
  ];
  for (const [name, frame] of refused) {
    assert.equal(glossaryDefineSchema.safeParse(frame).success, false, name);
    assert.throws(() => parseClientMessage(frame), name);
  }
});

void test("glossary.definition decodes with or without a definition, and refuses an oversized definition, link or label", () => {
  assert.ok(glossaryDefinitionSchema.safeParse(reply).success);
  const linkOnly: Record<string, unknown> = { ...reply };
  delete linkOnly["definition"];
  const noLabel: Record<string, unknown> = { ...reply };
  delete noLabel["learnMoreLabel"];
  assert.ok(glossaryDefinitionSchema.safeParse(linkOnly).success, "no definition means show the link only");
  assert.ok(glossaryDefinitionSchema.safeParse({ ...reply, definition: "d".repeat(600), learnMoreUrl: `https://localhost/${"u".repeat(2048 - 18)}`, learnMoreLabel: "l".repeat(80) }).success);
  const refused: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ["empty definition", { ...reply, definition: "" }],
    ["definition over 600", { ...reply, definition: "d".repeat(601) }],
    ["link over 2048", { ...reply, learnMoreUrl: `https://localhost/${"u".repeat(2048 - 17)}` }],
    ["empty link", { ...reply, learnMoreUrl: "" }],
    ["label over 80", { ...reply, learnMoreLabel: "l".repeat(81) }],
    ["empty label", { ...reply, learnMoreLabel: "" }],
    ["no label", noLabel],
  ];
  for (const [name, frame] of refused) assert.equal(glossaryDefinitionSchema.safeParse(frame).success, false, name);
});
