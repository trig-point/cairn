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
  filterKeyAction,
  folderFilterView,
  initialDirectoryPickerState,
  chooseRecentFolder,
  directoryResolutionError,
  visibleRecentFolders,
} from "../src/features/spawn/picker-state.ts";

// Test contract corrected because: the picker no longer keeps a listing history stack. CAI-1888
// replaced it with the current path plus the tree's expanded set, so navigation is addressed by
// path rather than how many folders the operator walked through.
void test("picker navigation records the current path and expands its ancestors", () => {
  const opened = directoryPickerReducer(initialDirectoryPickerState, { type: "open", path: "" });
  const typed = directoryPickerReducer(opened, { type: "draft", text: "dev" });
  const nested = directoryPickerReducer(typed, { type: "navigate", path: "Developer/cairn" });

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

const listingOf = (...names: string[]) => ({
  type: "directory.listing" as const,
  requestId: "listing",
  nodeId: "node",
  relativePath: "",
  displayName: "op",
  directories: names.map((name) => ({ name, relativePath: name })),
  truncated: false,
});
const home = listingOf(".docker", "Developer", "Desktop", "Documents", "Downloads", "Music");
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

void test("a backslash or a drive at the start is a path on every machine", () => {
  assert.equal(viewOf("Developer\\cairn"), null);
  assert.equal(viewOf("c:"), null);
  assert.notEqual(viewOf("dev:"), null);
});

void test("a folder still loading or unread keeps today's list", () => {
  assert.equal(viewOf("d", home, true), null);
  assert.equal(folderFilterView({ draft: "d", listing: undefined, unavailable: false }), null);
});

void test("Enter opens the only folder left, or the highlighted one of several", () => {
  const [first, second] = home.directories;
  assert.equal(filterEnterTarget([first!], null, "."), first!.relativePath);
  assert.equal(filterEnterTarget([first!, second!], null, "d"), null);
  assert.equal(filterEnterTarget([first!, second!], second!.relativePath, "d"), second!.relativePath);
  assert.equal(filterEnterTarget([], null, "zz"), null);
});

void test("Enter opens the folder with exactly the typed name among several", () => {
  const { directories } = listingOf("docs-old", "Docs", "docs");
  assert.equal(filterEnterTarget(directories, null, "docs"), "docs");
  assert.equal(filterEnterTarget(directories, null, "DOCS"), "Docs");
  assert.equal(filterEnterTarget(directories, "docs-old", "docs"), "docs-old");
});

void test("the arrow keys move the highlight inside the list, and typing drops it", () => {
  const press = (state: typeof initialDirectoryPickerState, step: 1 | -1) =>
    directoryPickerReducer(state, { type: "highlight", step, paths: ["a", "b", "c"] });
  const down = press(initialDirectoryPickerState, 1);
  assert.equal(down.highlighted, "a");
  assert.equal(press(press(press(down, 1), 1), 1).highlighted, "c");
  assert.equal(press(down, -1).highlighted, "a");
  assert.equal(press(initialDirectoryPickerState, -1).highlighted, "c");
  assert.equal(directoryPickerReducer(down, { type: "draft", text: "d" }).highlighted, null);
  assert.equal(directoryPickerReducer(down, { type: "navigate", path: "Developer" }).highlighted, null);
});

void test("the highlight stays on its folder when the list changes, and goes with it", () => {
  const before = listingOf("Desktop", "Developer").directories;
  const after = listingOf("Data", "Desktop", "Developer").directories;
  assert.equal(filterEnterTarget(after, before[1]!.relativePath, "d"), "Developer");
  assert.equal(filterEnterTarget(after.slice(0, 2), "Developer", "d"), null);
  const restarted = directoryPickerReducer({ ...initialDirectoryPickerState, highlighted: "gone" }, { type: "highlight", step: 1, paths: ["a", "b"] });
  assert.equal(restarted.highlighted, "a");
});

void test("a move or a close drops the path answer still awaited", () => {
  const waiting = directoryPickerReducer(initialDirectoryPickerState, { type: "await", requestId: "one" });
  assert.equal(waiting.awaitedRequestId, "one");
  assert.equal(directoryPickerReducer(waiting, { type: "navigate", path: "Developer" }).awaitedRequestId, null);
  assert.equal(directoryPickerReducer(waiting, { type: "open", path: "" }).awaitedRequestId, null);
  assert.equal(directoryPickerReducer(waiting, { type: "close" }).awaitedRequestId, null);
});

void test("keys do nothing while an input method is composing", () => {
  const filter = viewOf("dev");
  const press = (key: string, isComposing: boolean) => filterKeyAction({ key, isComposing, filter, highlighted: null, draft: "dev" });
  assert.deepEqual(press("Enter", false), { type: "navigate", path: "Developer" });
  assert.deepEqual(press("ArrowDown", false), { type: "highlight", step: 1, paths: ["Developer"] });
  assert.equal(press("Enter", true), null);
  assert.equal(press("ArrowDown", true), null);
});

void test("recent folders show only with an empty picker input", () => {
  const folders = ["/work/recent"];
  assert.deepEqual(visibleRecentFolders("", folders), folders);
  assert.deepEqual(visibleRecentFolders("recent", folders), []);
  assert.deepEqual(visibleRecentFolders("/work/", folders), []);
  assert.deepEqual(visibleRecentFolders("", []), []);
});

void test("a recent folder fills the field before validation answers", () => {
  const checkedPaths: string[] = [];
  let field = "";
  chooseRecentFolder(" /work/project ", path => { field = path; }, path => {
    assert.equal(field, path);
    checkedPaths.push(path);
  });
  assert.equal(field, "/work/project");
  assert.deepEqual(checkedPaths, ["/work/project"]);
});

void test("a folder check shows refusals only while its path is still in the field", () => {
  const missing = "Folder not found: /work/bad";
  const outside = "The directory is outside the machine spawn root.";
  assert.equal(directoryResolutionError("validate", "/work/bad", " /work/bad ", missing), missing);
  assert.equal(directoryResolutionError("validate", "/work/bad", "/work/good", missing), null);
  assert.equal(directoryResolutionError("validate", "/work/outside", "/work/good", outside), null);
  assert.equal(directoryResolutionError("validate", undefined, "/work/good", outside), null);
  assert.equal(directoryResolutionError("open", "/work/outside", "/work/good", outside), outside);
});
