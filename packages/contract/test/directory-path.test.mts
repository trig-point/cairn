import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { parseDirectoryRelativePath } from "../src/directory-path.ts";

void test("directory path grammar accepts relative slash segments and rejects escapes", () => {
  assert.deepEqual(parseDirectoryRelativePath(""), []);
  assert.deepEqual(parseDirectoryRelativePath("a/b"), ["a", "b"]);
  for (const invalidPath of ["../x", "/abs", "C:/x", "a\\b", "a/../b", "a//b"]) {
    assert.equal(parseDirectoryRelativePath(invalidPath), null, invalidPath);
  }
});

void test("directory path canonicalization is idempotent and rejects parent segments", () => {
  const acceptedSegmentArbitrary = fc.oneof(
    fc.stringMatching(/^[A-Za-z0-9_-]{1,8}$/u),
    fc.constant("."),
  );
  const acceptedPathArbitrary = fc.oneof(
    fc.constantFrom("", ".", "./", "././"),
    fc.tuple(
      fc.array(acceptedSegmentArbitrary, { minLength: 1, maxLength: 8 }),
      fc.constantFrom("", "/", "/."),
    ).map(([segments, suffix]) => `${segments.join("/")}${suffix}`),
  );
  const parentSegmentPathArbitrary = fc.tuple(
    fc.array(acceptedSegmentArbitrary, { maxLength: 8 }),
    fc.array(acceptedSegmentArbitrary, { maxLength: 8 }),
  ).map(([beforeSegments, afterSegments]) => [
    ...beforeSegments,
    "..",
    ...afterSegments,
  ].join("/"));

  fc.assert(fc.property(
    fc.oneof(
      acceptedPathArbitrary.map((path) => ({ kind: "accepted" as const, path })),
      parentSegmentPathArbitrary.map((path) => ({ kind: "parent-segment" as const, path })),
    ),
    (pathCase) => {
      if (pathCase.kind === "parent-segment") {
        assert.equal(parseDirectoryRelativePath(pathCase.path), null, pathCase.path);
        return;
      }
      const parsedSegments = parseDirectoryRelativePath(pathCase.path);
      if (parsedSegments === null) {
        throw new Error(`generated accepted path was rejected: ${pathCase.path}`);
      }
      const canonicalPath = parsedSegments.join("/");
      assert.deepEqual(parseDirectoryRelativePath(canonicalPath), parsedSegments, pathCase.path);
      const trailingAliases = canonicalPath.length === 0
        ? [".", "./"]
        : [`${canonicalPath}/`, `${canonicalPath}/.`];
      for (const trailingAlias of trailingAliases) {
        assert.deepEqual(parseDirectoryRelativePath(trailingAlias), parsedSegments, trailingAlias);
      }
    },
  ));
});
