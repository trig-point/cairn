/// <reference types="node" />
import assert from "node:assert/strict";
import test from "node:test";

import type { ReaderTab } from "../src/features/corpus/adapters/shell-types.ts";
import {
  readerPathFromTabs,
  tabsWithReaderOpened,
  tabsWithReaderPopped,
} from "../src/features/corpus/adapters/reader-stack.ts";

const listView = "aidb" as const;

function openedFromList(path: string): ReaderTab[] {
  return tabsWithReaderOpened([], 0, path, undefined, listView);
}

void test("a wikilink pushes, and back walks the stack to the list", () => {
  let tabs = openedFromList("docs/architecture.md");
  tabs = tabsWithReaderOpened(tabs, 0, "notes/launch-plan.md", undefined, listView);
  assert.equal(readerPathFromTabs(tabs, 0), "notes/launch-plan.md");

  tabs = tabsWithReaderPopped(tabs, 0);
  assert.equal(readerPathFromTabs(tabs, 0), "docs/architecture.md", "back returns to the opener");

  tabs = tabsWithReaderPopped(tabs, 0);
  assert.equal(readerPathFromTabs(tabs, 0), null, "the last back returns to the document list");
});
