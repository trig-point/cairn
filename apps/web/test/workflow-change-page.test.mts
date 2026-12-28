import assert from "node:assert/strict";
import test, { before } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { WorkflowChangeView } from "@cairn/contract/workflow-change-view";

import type { ChangeDetails, ChangeDetailsProps, sendBlock } from "../src/features/workflow-changes/change.tsx";
import type { ExactText, textRows } from "../src/features/workflow-changes/exact-text.tsx";
import type { WorkflowChangeRows } from "../src/features/workflow-changes/list.tsx";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

let page: { ChangeDetails: typeof ChangeDetails; sendBlock: typeof sendBlock };
let exact: { ExactText: typeof ExactText; textRows: typeof textRows };
let list: { WorkflowChangeRows: typeof WorkflowChangeRows };
before(async () => {
  [page, exact, list] = await loadWebSsrModules(["change", "exact-text", "list"]
    .map((name) => `/src/features/workflow-changes/${name}.tsx`)) as [typeof page, typeof exact, typeof list];
});

const text = (value: string) => ({ kind: "text", text: value }) as const;
const view: WorkflowChangeView = {
  id: "change-1", version: 1, repository: "acme/widgets", branch: "agent/proof", title: "Say goodbye", handedInAt: "2026-12-27T18:00:00.000Z",
  head: "a".repeat(40), repositoryNumber: 1, defaultBranch: { name: "main", commit: "b".repeat(40) }, commitMessage: "Say goodbye",
  files: [{ path: ".github/workflows/ci.yml", change: "changed", headMode: 0o100644, newText: "sent\n",
    head: text("on-the-branch\n"), default: text("on-main\n") }],
  otherFiles: [{ path: ".github/workflows/old.yml", change: "changed", folder: false, headMode: 0o100644, defaultMode: 0o100644,
    texts: { head: text("older-branch\n"), default: text("newer-main\n") } }],
  complete: true, missing: [], digest: "d".repeat(64),
};

const nothing = () => undefined;
const render = (over: Partial<ChangeDetailsProps> = {}) => renderToStaticMarkup(createElement(page.ChangeDetails,
  { view, sending: { state: "ready" }, lastPress: null, stale: false, busy: false, onSend: nothing, onRemoved: nothing, ...over }));
const words = (markup: string) => markup.replace(/<[^>]+>/gu, "\n");

void test("the change page compares each file with both branches, shows other differences and names three limits", () => {
  const shown = words(render());
  const lines = ["on-the-branch", "on-main", "sent", "older-branch", "newer-main", "Send can run the workflow with repository keys, before review.",
    "Agents can reuse any workflow text already in the repository.", "A program controlling your browser could press Send."];
  assert.deepEqual(lines.filter((line) => !shown.includes(line)), []);
});

void test("a changed line end and a missing last newline make a changed line", () => {
  assert.deepEqual(exact.textRows("same\nend\r\nlast\n", "same\nend\nlast").rows, [
    { type: "ctx", text: "same" },
    { type: "del", text: "end\r" }, { type: "del", text: "last" },
    { type: "add", text: "end" }, { type: "add", text: "last", unterminated: true },
  ]);
});

void test("two texts too different to compare are shown whole, one removed and one added", () => {
  const lines = (tag: string) => Array.from({ length: 2_500 }, (_, line) => `${tag} ${String(line)}\n`).join("");
  const { compared, rows } = exact.textRows(lines("old"), lines("new"));
  assert.deepEqual([compared, rows.length, rows[0], rows[2_499]?.type, rows[2_500]],
    [false, 5_000, { type: "del", text: "old 0" }, "del", { type: "add", text: "new 0" }]);
});

void test("hidden and direction-changing characters are drawn as their names", () => {
  const markup = renderToStaticMarkup(createElement(exact.ExactText, { text: "a\u202Eb\u200Bc\td\u00A0e\uFEFF\u3164  \r" }));
  assert.deepEqual([...markup.matchAll(/data-hidden-character="" [^>]*>([^<]*)</gu)].map((match) => match[1]),
    ["U+202E", "U+200B", "tab", "U+00A0", "U+FEFF", "U+3164", "··", "CR"]);
  assert.doesNotMatch(markup, /[\u202E\u200B\u00A0\uFEFF\u3164\r\t]/u);
});

void test("Send is off with one line for each reason", () => {
  const ready = { state: "ready" } as const;
  assert.deepEqual([
    page.sendBlock(view, ready, false),
    page.sendBlock(view, ready, true),
    page.sendBlock({ complete: false, digest: null }, ready, false),
    page.sendBlock(view, { state: "not-set-up" }, false),
    page.sendBlock(view, { state: "running" }, false),
  ], [undefined, "Out of date. Reload the page.", "The comparison is incomplete.", "Sending isn't set up.", "Another send is running."]);
  assert.match(render({ sending: { state: "not-set-up" } }), /<button[^>]*disabled=""[^>]*>Send to GitHub/u);
  assert.doesNotMatch(render(), /<button[^>]*disabled=""[^>]*>Send to GitHub/u);
});

void test("a press shows sending, commit and handing back apart, with GitHub's link while unproven", () => {
  const settingsUrl = "https://github.com/settings/applications";
  const markup = render({ sending: { state: "unproven", settingsUrl }, lastPress: { sent: true, reason: null, commit: "c".repeat(40), handedBack: false } });
  const shown = words(markup);
  assert.deepEqual(["\nSent\n", "c".repeat(40), "Handing back not proven", "I removed it"].filter((line) => !shown.includes(line)), []);
  assert.ok(markup.includes(`href="${settingsUrl}"`));
  assert.match(words(render({ lastPress: { sent: false, reason: "The branch moved", commit: null, handedBack: true } })),
    /Not sent\n*: \n*The branch moved[\s\S]*No commit[\s\S]*Access handed back/u);
});

void test("the list says when a newer change for the same branch is open", () => {
  const change = (id: string, handedInAt: string, branch = "agent/proof") =>
    ({ id, version: 1, repository: "acme/widgets", branch, title: id, handedInAt, files: [] });
  const markup = renderToStaticMarkup(createElement(list.WorkflowChangeRows, {
    changes: [change("older", "2026-12-27T10:00:00.000Z"), change("newer", "2026-12-27T11:00:00.000Z"), change("apart", "2026-12-27T09:00:00.000Z", "agent/other")],
    open: (_id, title) => title,
  }));
  assert.deepEqual(markup.split("<li").slice(1).map((row) => row.includes("A newer change")), [true, false, false]);
});
