import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { LinearConnectionRow } from "@cairn/contract";
import type { LinearUpdates as LinearUpdatesComponent } from "../src/features/settings/linear-access/LinearAccessSection.tsx";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

void test("each Linear connection says whether its updates are on, and offers Set up only where they are not", async () => {
  const [{ LinearUpdates }] = await loadWebSsrModules(["/src/features/settings/linear-access/LinearAccessSection.tsx"]) as [{ LinearUpdates: typeof LinearUpdatesComponent }];
  const shown = (webhook: LinearConnectionRow["webhook"], writable = true) => renderToStaticMarkup(createElement(LinearUpdates, {
    row: { name: "work", workspace: "acme", source: "config", checkedAt: null, webhook }, locked: false, onSetUp: writable ? () => {} : undefined,
  })).replace(/<[^>]*>/gu, " ").trim().split(/ {2,}/u);
  assert.deepEqual([shown("none"), shown("unknown"), shown("on"), shown("paused"), shown(null), shown("none", false)], [
    ["Linear updates not set up", "Set up"], ["Linear updates not confirmed", "Set up"], ["Linear updates on"], ["Linear updates paused"], [""], ["Linear updates not set up"],
  ]);
});
