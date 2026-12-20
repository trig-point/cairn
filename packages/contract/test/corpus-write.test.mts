import assert from "node:assert/strict";
import test from "node:test";
import { ZodError } from "zod";
import { parseServerMessage, wireMessageTable } from "../src/index.ts";
import type { FieldDefinition } from "../src/index.ts";

// The publisher's CorpusWriteRefusalCode names, written out here instead of imported: the
// publisher lives in another repository, so an import would collapse both into a single set and
// make the comparison vacuous.
const publisherRefusalCodes = [
  "NO_CANONICAL_CONFIG",
  "NOT_CANONICAL_HOST",
  "ROOT_IS_SNAPSHOT",
  "NOT_AUTHORING_ROOT",
  "SNAPSHOT_MARKER_PRESENT",
  "ROOT_UNRESOLVABLE",
  "AUTHORING_ROOT_UNRESOLVABLE",
  "DESTINATION_IS_SNAPSHOT",
  "DESTINATION_ESCAPES_AUTHORING_ROOT",
  "DESTINATION_UNRESOLVABLE",
  "DESTINATION_DANGLING_SYMLINK",
] as const;

const wireRefusalCodes = [
  "no-canonical-config",
  "not-canonical-host",
  "root-is-snapshot",
  "not-authoring-root",
  "snapshot-marker-present",
  "root-unresolvable",
  "authoring-root-unresolvable",
  "destination-is-snapshot",
  "destination-escapes-authoring-root",
  "destination-unresolvable",
  "destination-dangling-symlink",
] as const;

function enumValues(fieldDefinition: FieldDefinition | undefined): readonly string[] {
  if (fieldDefinition === undefined || fieldDefinition.kind !== "enum") {
    return [];
  }
  return fieldDefinition.values;
}

function parseIssuePaths(parseMessage: () => unknown): ReadonlyArray<readonly (string | number)[]> {
  try {
    parseMessage();
  } catch (error) {
    if (error instanceof ZodError) {
      return error.issues.map((issue) => issue.path as readonly (string | number)[]);
    }
    throw error;
  }
  throw new Error("expected message parsing to fail");
}

void test("every refusal reason round trips on the shared error envelope", () => {
  for (const refusalCode of wireRefusalCodes) {
    const parsedMessage = parseServerMessage({
      type: "error",
      requestId: "request-1",
      code: "corpus-write-refused",
      message: "the write destination is not the canonical authoring root",
      corpusWriteRefusal: refusalCode,
    });
    assert.equal(parsedMessage.type, "error");
    if (parsedMessage.type !== "error") {
      throw new Error("expected an error message");
    }
    assert.equal(parsedMessage.corpusWriteRefusal, refusalCode);
  }
});

void test("a corpus write refusal without its reason is rejected", () => {
  assert.deepEqual(
    parseIssuePaths(() =>
      parseServerMessage({
        type: "error",
        code: "corpus-write-refused",
        message: "refused",
      }),
    ),
    [["corpusWriteRefusal"]],
    "expected a corpus write refusal to name which check fired",
  );
});

void test("the wire refusal set equals the publisher's refusal set in both directions", () => {
  const toWire = (publisherCode: string): string => publisherCode.toLowerCase().replaceAll("_", "-");
  const toPublisher = (wireCode: string): string => wireCode.toUpperCase().replaceAll("-", "_");

  assert.deepEqual(publisherRefusalCodes.map(toWire), [...wireRefusalCodes]);
  assert.deepEqual(wireRefusalCodes.map(toPublisher), [...publisherRefusalCodes]);
  assert.equal(new Set(wireRefusalCodes).size, publisherRefusalCodes.length);

  assert.deepEqual(
    [...enumValues(wireMessageTable.error.fields.corpusWriteRefusal)].sort(),
    [...wireRefusalCodes].sort(),
    "the table's refusal reasons must be exactly the publisher's eleven",
  );
  assert.ok(
    enumValues(wireMessageTable.error.fields.code).includes("corpus-write-refused"),
    "the shared error envelope must carry the corpus write refusal code",
  );
});

// The reason names which corpus write check fired, so it is meaningless for any other code. The
// refinement runs both ways: presence demands the corpus code, and every other code demands absence.
void test("a refusal reason cannot ride an error that is not a corpus write refusal", () => {
  assert.deepEqual(
    parseIssuePaths(() =>
      parseServerMessage({
        type: "error",
        requestId: "request-1",
        code: "validation-failed",
        message: "a validation failure carrying a corpus refusal reason",
        corpusWriteRefusal: "no-canonical-config",
      }),
    ),
    [["corpusWriteRefusal"]],
    "expected a non-corpus error code to refuse a corpus write refusal reason",
  );

  const withoutReason = parseServerMessage({
    type: "error",
    requestId: "request-1",
    code: "validation-failed",
    message: "an ordinary validation failure",
  });
  assert.equal(withoutReason.type, "error");
  if (withoutReason.type !== "error") {
    throw new Error("expected an error message");
  }
  assert.equal(withoutReason.corpusWriteRefusal, undefined);
});
