import assert from "node:assert/strict";
import test from "node:test";
import {
  ancestorDirectoryPaths,
  directoryPathLabel,
  directoryPathSegments,
  directoryTreeNodeName,
} from "../src/features/spawn/directory-tree.ts";
import {
  directoryPickerReducer,
  initialDirectoryPickerState,
} from "../src/features/spawn/picker-state.ts";

// Test contract corrected because: the picker no longer keeps a listing history stack. CAI-1888
// replaced it with the current path plus the tree's expanded set, so navigation is addressed by
// path rather than how many folders the operator walked through.
void test("picker navigation records the current path and expands its ancestors", () => {
  const opened = directoryPickerReducer(initialDirectoryPickerState, { type: "open", path: "" });
  const nested = directoryPickerReducer(opened, { type: "navigate", path: "Developer/cairn" });

  assert.equal(nested.currentPath, "Developer/cairn");
  assert.equal(nested.pathDraft, "Developer/cairn");
  assert.equal(nested.focusedItem, "Developer/cairn");
  assert.deepEqual([...nested.expandedItems], ["", "Developer", "Developer/cairn"]);
});

void test("path segments carry the full location and survive connector path aliases", () => {
  assert.deepEqual([...directoryPathSegments("Developer/cairn")], [
    { label: "root", path: "" },
    { label: "Developer", path: "Developer" },
    { label: "cairn", path: "Developer/cairn" },
  ]);
  assert.equal(directoryPathLabel("Developer/cairn"), "root / Developer / cairn");
  assert.equal(directoryPathLabel(""), "root");
  assert.deepEqual([...ancestorDirectoryPaths("a/b")], ["", "a", "a/b"]);
  assert.deepEqual([...directoryPathSegments("./a//b")].map((segment) => segment.path), ["", "a", "a/b"]);
  assert.equal(directoryTreeNodeName("Developer/cairn"), "cairn");
  assert.equal(directoryTreeNodeName(""), "root");
});
