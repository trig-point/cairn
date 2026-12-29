import assert from "node:assert/strict";
import test, { before } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { WorkflowChangeView } from "@cairn/contract/workflow-change-view";

import type { ChangeDetails, ChangeDetailsProps, sendBlock } from "../src/features/workflow-changes/change.tsx";
import type { ExactText, exactLine, textRows } from "../src/features/workflow-changes/exact-text.tsx";
import type { WorkflowChangeRows } from "../src/features/workflow-changes/list.tsx";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

let page: { ChangeDetails: typeof ChangeDetails; sendBlock: typeof sendBlock };
let exact: { ExactText: typeof ExactText; exactLine: typeof exactLine; textRows: typeof textRows };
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
  { view, sending: { state: "ready" }, lastPress: null, stale: false, busy: false, onSend: nothing, onRemoved: nothing, onHandBack: nothing, ...over }));
const words = (markup: string) => markup.replace(/<[^>]+>/gu, "\n");

void test("the change page compares each file with both branches, shows other differences and names three limits", () => {
  const shown = words(render());
  const lines = ["on-the-branch", "on-main", "sent", "older-branch", "newer-main", "Send can run the workflow with repository keys, before review.",
    "Agents can reuse any workflow text already in the repository.",
    "Other differences from the default branch under .github/workflows and .github/actions", "A program controlling your browser could press Send."];
  assert.deepEqual(lines.filter((line) => !shown.includes(line)), []);
});

void test("a removed line shows its old number and every other line its new one, the message's too", () => {
  const file = { ...view.files[0]!, head: text("a\nb\nold\nc\n"), default: { kind: "absent" } as const, newText: "a\nc\n" };
  const markup = render({ view: { ...view, commitMessage: "Say goodbye\n", files: [file], otherFiles: [] } });
  // The message's two lines, the branch comparison (context, two removed, context), then two added lines.
  assert.deepEqual([...markup.matchAll(/data-line-number="" [^>]*>(\d+)</gu)].map((match) => Number(match[1])), [1, 2, 1, 2, 3, 2, 1, 2]);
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
  const markup = renderToStaticMarkup(createElement(exact.ExactText, { text: "a\u202Eb\u200Bc\td\u00A0e\uFEFF\u3164\u2800\u{16FE4}\u{1D159}  \r" }));
  const marks = renderToStaticMarkup(createElement(exact.ExactText, { text: "e\u0301 \uFFFC\u{13441}\u{13442} p\u0430y" }));
  assert.deepEqual([...marks.matchAll(/data-hidden-character="" [^>]*>([^<]*)</gu)].map((match) => match[1]), ["U+0301", "U+FFFC", "U+13441", "U+13442"]);
  assert.match(marks, /<span data-non-ascii="" class="text-caution">\u0430<\/span>/u);
  assert.deepEqual([...markup.matchAll(/data-hidden-character="" [^>]*>([^<]*)</gu)].map((match) => match[1]),
    ["U+202E", "U+200B", "tab", "U+00A0", "U+FEFF", "U+3164", "U+2800", "U+16FE4", "U+1D159", "··", "CR"]);
  assert.doesNotMatch(markup, /[\u202E\u200B\u00A0\uFEFF\u3164\u2800\r\t]/u);
});

void test("repeated and leading spaces are kept wherever a value is shown", () => {
  const markup = renderToStaticMarkup(createElement(exact.ExactText, { text: "  a  b\n  c" }));
  assert.equal([...markup.matchAll(/white-space:pre-wrap/gu)].length, 2);
});

// A search that backtracks over the run takes hours here, so the file's hang ceiling fails it.
void test("a very long run of spaces inside a line is searched once", () => {
  assert.ok(exact.exactLine(`${" ".repeat(2_000_000)}x`));
});

void test("a side that could not be read leaves the other side's text on screen", () => {
  const unreadable = { kind: "unreadable" } as const;
  const file = { ...view.files[0]!, head: unreadable, default: unreadable };
  const shown = words(render({ view: { ...view, files: [file], otherFiles: [{ ...view.otherFiles[0]!, texts: { head: unreadable, default: text("kept-main\n") } }] } }));
  assert.deepEqual(["sent", "kept-main", "Could not be read"].filter((line) => !shown.includes(line)), []);
  assert.equal(shown.includes("No text"), false);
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
  const settingsUrl = "http://127.0.0.1/settings/applications";
  const markup = render({ sending: { state: "unproven", pressId: "press-1", settingsUrl }, lastPress: { outcome: "sent", reason: null, commit: "c".repeat(40), handedBack: false } });
  const shown = words(markup);
  assert.deepEqual(["\nSent\n", "c".repeat(40), "Handing back not proven", "Hand access back", "I removed it"].filter((line) => !shown.includes(line)), []);
  assert.ok(markup.includes(`href="${settingsUrl}"`));
  assert.match(words(render({ lastPress: { outcome: "not-sent", reason: "The branch moved", commit: null, handedBack: true } })),
    /Not sent\n+The branch moved[\s\S]*No commit[\s\S]*Access handed back/u);
  const unknown = words(render({ lastPress: { outcome: "unknown", reason: "GitHub did not answer", commit: null, handedBack: true } }));
  assert.match(unknown, /Not known whether it was sent\.\n+GitHub did not answer[\s\S]*Access handed back/u);
  assert.equal(unknown.includes("No commit"), false);
});

void test("a page that can't send shows no button for it and says so once", () => {
  const settingsUrl = "http://127.0.0.1/settings/applications";
  const sentence = "Sending to GitHub doesn&#x27;t work on this page yet.";
  const local = { onSend: undefined, onHandBack: undefined };
  const shown = [render(local), render({ ...local, sending: { state: "unproven", pressId: "press-1", settingsUrl } }), render({ ...local, stale: true })];
  assert.deepEqual(shown.map((markup) => markup.split(sentence).length - 1), [1, 1, 1]);
  assert.doesNotMatch(shown.join(""), /Send to GitHub<|Hand access back|Out of date/u);
  assert.match(shown[1]!, /I removed it/u);
  assert.doesNotMatch(render(), /doesn&#x27;t work on this page/u);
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

void test("a sent change offers neither Send nor Discard and says nothing about its branch", () => {
  const moved = { ...view, complete: false, digest: null, missing: ["The branch has moved."] };
  const lastPress = { outcome: "sent", reason: null, commit: "c".repeat(40), handedBack: true } as const;
  const shown = words(render({ view: moved, lastPress, children: "Discard" }));
  assert.deepEqual(["Send to GitHub", "Discard", "The branch has moved."].filter((line) => shown.includes(line)), []);
  assert.match(words(render({ lastPress: { ...lastPress, handedBack: false, cleared: true } })), /Access cleared/u);
});
