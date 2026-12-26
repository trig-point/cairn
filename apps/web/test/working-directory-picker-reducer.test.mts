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
  filterEnterTarget,
  folderFilterView,
  initialDirectoryPickerState,
} from "../src/features/spawn/picker-state.ts";

// Test contract corrected because: the picker no longer keeps a listing history stack. CAI-1888
// replaced it with the current path plus the tree's expanded set, so navigation is addressed by
// path rather than how many folders the operator walked through.
void test("picker navigation records the current path and expands its ancestors", () => {
  const opened = directoryPickerReducer(initialDirectoryPickerState, { type: "open", path: "" });
  const nested = directoryPickerReducer(opened, { type: "navigate", path: "Developer/cairn" });

  assert.equal(nested.currentPath, "Developer/cairn");
  assert.equal(nested.pathDraft, "");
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

const listingOf = (absolutePath: string, ...names: string[]) => ({
  type: "directory.listing" as const,
  requestId: "listing",
  nodeId: "node",
  relativePath: "",
  absolutePath,
  directories: names.map((name) => ({ name, relativePath: name })),
  truncated: false,
});
const home = listingOf("/srv/op", ".docker", "Developer", "Desktop", "Documents", "Downloads", "Music");
const viewOf = (draft: string, listing = home, unavailable = false) => folderFilterView({ draft, listing, unavailable });
const namesOf = (draft: string) => viewOf(draft)?.matches.map((match) => match.name);

void test("typing keeps the folders whose names start with it, in either case", () => {
  assert.deepEqual(namesOf("d"), ["Developer", "Desktop", "Documents", "Downloads"]);
  assert.deepEqual(namesOf("DO"), ["Documents", "Downloads"]);
  assert.equal(viewOf("d")?.emptyNotice, null);
  assert.equal(viewOf(""), null);
});

void test("a filter with no match says so", () => {
  assert.deepEqual(namesOf("zz"), []);
  assert.equal(viewOf("zz")?.emptyNotice, 'No folders start with "zz"');
});

void test("text with a slash is a path and filters nothing", () => {
  assert.equal(viewOf("Developer/cairn"), null);
  assert.equal(viewOf("/home"), null);
});

void test("a backslash or a drive is a path on a Windows machine only", () => {
  const windows = listingOf("C:\\work\\op", "Developer");
  assert.equal(viewOf("Developer\\cairn", windows), null);
  assert.equal(viewOf("c:", windows), null);
  assert.notEqual(viewOf("Developer\\cairn"), null);
  assert.notEqual(viewOf("c:"), null);
  const { type, requestId, nodeId, relativePath, directories, truncated } = windows;
  const named = { type, requestId, nodeId, relativePath, directories, truncated, displayName: "op" };
  assert.equal(folderFilterView({ draft: "c:", listing: named, unavailable: false }), null);
});

void test("a folder still loading or unread keeps today's list", () => {
  assert.equal(viewOf("d", home, true), null);
  assert.equal(folderFilterView({ draft: "d", listing: undefined, unavailable: false }), null);
});

void test("Enter opens the only folder left, or the highlighted one of several", () => {
  const [first, second] = home.directories;
  assert.equal(filterEnterTarget([first!], null), first!.relativePath);
  assert.equal(filterEnterTarget([first!, second!], null), null);
  assert.equal(filterEnterTarget([first!, second!], 1), second!.relativePath);
  assert.equal(filterEnterTarget([], null), null);
});

void test("the arrow keys move the highlight inside the list, and typing drops it", () => {
  const press = (state: typeof initialDirectoryPickerState, step: 1 | -1) =>
    directoryPickerReducer(state, { type: "highlight", step, count: 3 });
  const down = press(initialDirectoryPickerState, 1);
  assert.equal(down.highlighted, 0);
  assert.equal(press(press(press(down, 1), 1), 1).highlighted, 2);
  assert.equal(press(down, -1).highlighted, 0);
  assert.equal(press(initialDirectoryPickerState, -1).highlighted, 2);
  assert.equal(directoryPickerReducer(down, { type: "draft", text: "d" }).highlighted, null);
  assert.equal(directoryPickerReducer(down, { type: "navigate", path: "Developer" }).highlighted, null);
});
