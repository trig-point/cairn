import assert from "node:assert/strict";
import test, { before } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AccountRow } from "../src/app/pages/UsagePage.tsx";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

let Row: typeof AccountRow;
before(async () => {
  const [page] = await loadWebSsrModules(["/src/app/pages/UsagePage.tsx"]);
  ({ AccountRow: Row } = page as { AccountRow: typeof AccountRow });
});

void test("the Usage page names each account state under the label and nothing for an active one", () => {
  const observedAt = "2026-11-22T06:00:00.000Z";
  const window = { status: "unavailable" } as const;
  for (const [accountState, line] of [
    ["active", undefined], ["sign-in-required", "Needs sign-in"], ["refused", "Access refused"],
    ["off", "Turned off"], ["unknown", "State unknown"],
  ] as const) {
    const markup = renderToStaticMarkup(createElement(Row, { account: {
      provider: "claude", displayLabel: "Work", observedAt, accountState, fiveHour: window, weekly: window } }));
    const lines = [...markup.matchAll(/<\/h3>(?:<p[^>]*>([^<]*)<\/p>)?<\/div>/gu)].map((match) => match[1]);
    assert.deepEqual(lines, [line], accountState);
  }
});
