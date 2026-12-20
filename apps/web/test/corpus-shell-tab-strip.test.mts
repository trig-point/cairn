/// <reference types="node" />
import assert from "node:assert/strict";
import test from "node:test";

import type { ReaderTab } from "../src/features/corpus/adapters/shell-types.ts";
import {
  readerPathFromTabs,
  tabsWithReaderOpened,
  tabsWithTabClosed,
  tabsWithBlankTab,
  activeIndexAfterBlankTab,
  activeIndexAfterClose,
} from "../src/features/corpus/adapters/reader-stack.ts";


const listView = "aidb" as const;

function pathsOf(tabs: readonly ReaderTab[]): string[] {
  return tabs.map((tab) => (tab.content.kind === "doc" ? tab.content.path : ""));
}

void test("opening a document from the tree opens a tab", () => {
  const tabs = tabsWithReaderOpened([], 0, "docs/architecture.md", undefined, listView);
  assert.equal(tabs.length, 1);
  assert.deepEqual(pathsOf(tabs), ["docs/architecture.md"]);
  assert.equal(readerPathFromTabs(tabs, 0), "docs/architecture.md");
});

void test("a second document opens in the active tab, not a second one", () => {
  let tabs = tabsWithReaderOpened([], 0, "docs/architecture.md", undefined, listView);
  tabs = tabsWithReaderOpened(tabs, 0, "notes/launch-plan.md", undefined, listView);
  assert.equal(tabs.length, 1, "the desktop pushes onto the active tab's stack");
  assert.equal(readerPathFromTabs(tabs, 0), "notes/launch-plan.md");
});

void test("closing the last tab returns to the document list", () => {
  const tabs = tabsWithReaderOpened([], 0, "docs/architecture.md", undefined, listView);
  const closed = tabsWithTabClosed(tabs, 0);
  assert.equal(closed.length, 0);
  assert.equal(readerPathFromTabs(closed, 0), null, "no tab means the list renders");
});

void test("closing the selected tab keeps a neighbour selected and its document open", () => {
  const first = tabsWithReaderOpened([], 0, "docs/architecture.md", undefined, listView);
  const both = [...first, ...tabsWithBlankTab([], listView)];
  const second = tabsWithReaderOpened(both, 1, "notes/launch-plan.md", undefined, listView);

  const remaining = tabsWithTabClosed(second, 1);
  const nextActive = activeIndexAfterClose(second, 1, 1);

  assert.equal(remaining.length, 1);
  assert.equal(nextActive, 0, "the neighbour is selected, not nothing");
  assert.equal(readerPathFromTabs(remaining, nextActive), "docs/architecture.md");
});

void test("a new tab is appended and selected", () => {
  const first = tabsWithReaderOpened([], 0, "docs/architecture.md", undefined, listView);
  const withBlank = tabsWithBlankTab(first, listView);
  assert.equal(withBlank.length, 2);
  const blank = withBlank[1];
  assert.equal(blank?.content.kind === "doc" ? blank.content.backStack.length : -1, 0, "blank state");
  const focused = activeIndexAfterBlankTab(first);
  assert.equal(focused, 1, "the new tab is the one selected");
  assert.equal(readerPathFromTabs(withBlank, focused), null, "the selected new tab shows the list");
});
