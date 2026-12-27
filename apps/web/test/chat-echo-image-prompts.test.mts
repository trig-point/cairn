import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { splitImageWords } from "@cairn/chat-view/sentImageWords";
import { findSentIds } from "@cairn/contract";

import { ChatEchoStore, chatSentPrompts } from "../src/features/chat/echo.ts";
import type { TranscriptItem } from "../src/features/chat/merge.ts";
import { SendStateStore } from "../src/features/send/state.ts";

interface CapturedClaudeRecord {
  readonly uuid: string;
  readonly timestamp: string;
  readonly message: { readonly content: readonly { readonly type: string; readonly text?: string }[] };
  readonly sent: string;
}

interface CapturedCodexMessage {
  readonly timestamp: string;
  readonly content: readonly { readonly type: string; readonly text: string }[];
  readonly sent: string;
}

interface CapturedFixture {
  readonly claude: readonly CapturedClaudeRecord[];
  readonly codex: readonly CapturedCodexMessage[];
  /** What each agent program records for a prompt with Cairn's sender line. */
  readonly sentRecords: readonly Readonly<{ name: string; text: string }>[];
}

const fixture = JSON.parse(
  await readFile(new URL("fixtures/chat-echo-image-prompts.json", import.meta.url), "utf8"),
) as CapturedFixture;

/** The Claude reader's prompt text: text blocks as written, each image block as "[image]", joined by newlines. */
function claudeReaderText(record: CapturedClaudeRecord): string {
  return record.message.content.map((block) => (block.type === "image" ? "[image]" : block.text ?? "")).join("\n");
}

function claudeRecord(sentText: string): CapturedClaudeRecord {
  const record = fixture.claude.find((candidate) => candidate.sent === sentText);
  assert.ok(record !== undefined, `the fixture holds the record sent as ${sentText}`);
  return record;
}

const sessionId = "session";
const scope = { nodeId: "orbit", vendor: "claude", paneId: "pane" } as const;

function page(text: string, sends: readonly string[], imageIds: readonly string[] = []) {
  const images = imageIds.map((id) => ({ id, type: "png" as const, sizeBytes: 9, state: "kept" as const }));
  const item: TranscriptItem = { kind: "you", itemId: "record", revision: 1, recordedAt: null, text, clip: { clipped: false }, abandoned: false, sends: [...sends], ...(images.length === 0 ? {} : { images }) };
  return { nodeId: scope.nodeId, sessionId, items: [item] };
}

/** An open chat with these prompts sent from it, each with the pictures `picturesOf` gives it. */
function openChat(sendIds: readonly string[], text: string, picturesOf?: (sendId: string) => readonly Readonly<{ data: string }>[]) {
  const waits: (() => void)[] = [];
  const sends = new SendStateStore({ schedule: (callback) => { waits.push(callback); return () => undefined; } });
  const echoes = new ChatEchoStore();
  echoes.follow(sends);
  echoes.pending(scope, [], sessionId);
  for (const requestId of sendIds) {
    const attachments = picturesOf?.(requestId);
    sends.begin({ requestId, kind: "prompt", nodeId: scope.nodeId, sessionId, text, ...(attachments === undefined ? {} : { attachments }) });
  }
  const shown = () => echoes.pending(scope, chatSentPrompts(sends.list(scope.nodeId, sessionId), (sendId) => sends.attachmentsFor(sendId)), sessionId);
  shown();
  return { sends, echoes, shown, endWaits: () => { for (const end of waits) end(); } };
}

void test("each captured record of every agent program clears the echoes of its own sends and no other", () => {
  const idsOf = (text: string) => findSentIds(text).ids.map(({ id }) => id);
  const everyId = fixture.sentRecords.flatMap(({ text }) => idsOf(text));
  assert.equal(new Set(everyId).size, 21);
  for (const { name, text } of fixture.sentRecords) {
    const { sends, shown } = openChat(everyId, "the same text in every send");
    sends.receivePage(page(text, idsOf(text)));
    assert.deepEqual(shown().map(({ sendId }) => sendId), everyId.filter((id) => !text.includes(`id=${id}`)), name);
  }
});

void test("each recorded form of an image's words leaves the prompt's text and goes with its image", () => {
  const [codex] = fixture.codex;
  assert.ok(codex !== undefined);
  const codexText = codex.content.map((part) => part.text).join("\n");
  const cases: readonly (readonly [string, number, string, readonly string[]])[] = [
    [claudeReaderText(claudeRecord("pass")), 1, "pass", ["[Image #180]\nAttached image:\n[image]"]],
    [claudeReaderText(claudeRecord("just did it again")), 2, "just did it again",
      ["[Image #186]\nAttached image:\n[image]", "[Image #187]\nAttached image:\n[image]"]],
    [codexText, 1, codex.sent, [codexText.slice(codexText.indexOf("Attached image:"))]],
    ["Look.\r\n\r\nAttached image: C:\\pictures\\one.png\r\n", 1, "Look.", ["Attached image: C:\\pictures\\one.png"]],
    ["Attached image: /tmp/one.png\nAttached image: /tmp/two.png", 2, "", ["Attached image: /tmp/one.png", "Attached image: /tmp/two.png"]],
    // A merged turn: the first send's line is in the middle, so it stays with the text.
    ["One.\n\nAttached image: /tmp/one.png\nTwo.\n\nAttached image: /tmp/two.png", 2, "One.\n\nAttached image: /tmp/one.png\nTwo.", ["", "Attached image: /tmp/two.png"]],
    ["Typed:\n[image]\nAttached image: mine\n\nAttached image: /tmp/one.png", 1, "Typed:\n[image]\nAttached image: mine", ["Attached image: /tmp/one.png"]],
    ["Typed:\n[image]\n\nAttached image: /tmp/one.png", 1, "Typed:\n[image]", ["Attached image: /tmp/one.png"]],
    ["[Image #1] No images.\n\nAttached image: /tmp/one.png\n", 0, "[Image #1] No images.\n\nAttached image: /tmp/one.png\n", []],
  ];
  for (const [recorded, imageCount, text, words] of cases) {
    assert.deepEqual(splitImageWords(recorded, imageCount), { text, words }, recorded);
  }
});

void test("a picture copy belongs to its send's id and the picture's number, whatever the pictures look like", () => {
  // Equal text, type and size: only the ID tells the two sends apart.
  const pictures = new Map([
    ["first", [{ data: "iVBORw0KGgoA" }, { data: "/9j/4AAA" }]], ["second", [{ data: "iVBORw0KGgoB" }, { data: "/9j/4AAB" }]],
  ]);
  const { sends, echoes, shown } = openChat(["first", "second"], "look", (sendId) => pictures.get(sendId)!);
  assert.deepEqual(shown().map(({ images }) => images),
    [["data:image/png;base64,iVBORw0KGgoA", "data:image/jpeg;base64,/9j/4AAA"], ["data:image/png;base64,iVBORw0KGgoB", "data:image/jpeg;base64,/9j/4AAB"]]);
  sends.receivePage(page("look", ["second"], ["second-1", "second-2"]));
  assert.equal(echoes.copyOf(scope, "second-1"), "data:image/png;base64,iVBORw0KGgoB");
  assert.equal(echoes.copyOf(scope, "second-2"), "data:image/jpeg;base64,/9j/4AAB");
  echoes.releaseCopy(scope, "second-1");
  assert.equal(echoes.copyOf(scope, "second-1"), undefined, "drawn");
  assert.equal(echoes.copyOf(scope, "second-2"), "data:image/jpeg;base64,/9j/4AAB");
  sends.receive({ type: "error", requestId: "first", code: "internal", message: "Images could not be saved on the machine." });
  assert.equal(echoes.copyOf(scope, "first-1"), undefined, "refused");
});

void test("a send named as waiting after its time limit comes back with its picture, though its chat was closed", () => {
  const { sends, shown, endWaits } = openChat(["held"], "look", () => [{ data: "iVBORw0KGgoA" }]);
  sends.receive({ type: "prompt.delivered", requestId: "held", nodeId: scope.nodeId, sessionId });
  endWaits();
  sends.receivePage({ nodeId: scope.nodeId, sessionId, items: [], waiting: ["held"] });
  assert.deepEqual(shown().map(({ images }) => images), [["data:image/png;base64,iVBORw0KGgoA"]]);
});

void test("the picture copies of a send without a receipt outlast its wait, and a late record marks it received and ends them", () => {
  const { sends, echoes, shown, endWaits } = openChat(["late"], "look", () => [{ data: "iVBORw0KGgoA" }]);
  assert.equal(echoes.copyOf(scope, "late-1"), "data:image/png;base64,iVBORw0KGgoA");
  endWaits();
  assert.deepEqual([sends.get("late")?.status, echoes.copyOf(scope, "late-1"), shown()], ["not-received", "data:image/png;base64,iVBORw0KGgoA", []]);
  sends.receivePage(page("look", ["late"]));
  assert.deepEqual([sends.get("late")?.status, echoes.copyOf(scope, "late-1")], ["seen", undefined]);
});

void test("an echo store that another one replaces on the same sends stops listening and keeps nothing", () => {
  const { sends, echoes, shown } = openChat(["one"], "look", () => [{ data: "iVBORw0KGgoA" }]);
  let listeners = 0;
  const feed = {
    get: (sendId: string) => sends.get(sendId),
    subscribe: (listener: () => void) => { listeners += 1; const stop = sends.subscribe(listener); return () => { listeners -= 1; stop(); }; },
  };
  echoes.follow(feed);
  shown();
  const next = new ChatEchoStore();
  next.follow(feed);
  assert.deepEqual([listeners, echoes.copyOf(scope, "one-1")], [1, undefined]);
  // One that moved on to other sends is not stopped by a new listener on the sends it left.
  const other = new SendStateStore({ schedule: () => () => undefined });
  let otherListeners = 0;
  next.follow({ get: (sendId) => other.get(sendId), subscribe: () => { otherListeners += 1; return () => { otherListeners -= 1; }; } });
  new ChatEchoStore().follow(feed);
  assert.deepEqual([listeners, otherListeners], [1, 1]);
});

void test("a received send keeps only the picture copies its page has a picture for", () => {
  const pictures = [{ data: "iVBORw0KGgoA" }, { data: "/9j/4AAA" }];
  for (const [name, imageIds, kept] of [
    ["the host recorded no picture, or the record was clipped before its ID", [], [false, false]],
    ["another send's picture", ["other-1"], [false, false]],
    ["one of two pictures", ["send-2"], [false, true]],
  ] as const) {
    const { sends, echoes } = openChat(["send"], "look", () => pictures);
    sends.receivePage(page("look", ["send"], imageIds));
    assert.deepEqual(["send-1", "send-2"].map((id) => echoes.copyOf(scope, id) !== undefined), kept, name);
  }
});
