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

function page(text: string, sends: readonly string[]) {
  const item: TranscriptItem = { kind: "you", itemId: "record", revision: 1, recordedAt: null, text, clip: { clipped: false }, abandoned: false, sends: [...sends] };
  return { nodeId: scope.nodeId, sessionId, items: [item] };
}

/** An open chat with these prompts sent from it, each with the pictures `picturesOf` gives it. */
function openChat(sendIds: readonly string[], text: string, picturesOf?: (sendId: string) => readonly Readonly<{ data: string }>[]) {
  const sends = new SendStateStore({ schedule: () => () => undefined });
  const echoes = new ChatEchoStore();
  echoes.follow(sends);
  echoes.pending(scope, [], sessionId);
  for (const requestId of sendIds) {
    const attachments = picturesOf?.(requestId);
    sends.begin({ requestId, kind: "prompt", nodeId: scope.nodeId, sessionId, text, ...(attachments === undefined ? {} : { attachments }) });
  }
  const shown = () => echoes.pending(scope, chatSentPrompts(sends.list(scope.nodeId, sessionId), (sendId) => sends.attachmentsFor(sendId)), sessionId);
  shown();
  return { sends, echoes, shown };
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
  const pictures: Readonly<Record<string, readonly Readonly<{ data: string }>[]>> = {
    first: [{ data: "iVBORw0KGgoA" }, { data: "/9j/4AAA" }], second: [{ data: "iVBORw0KGgoB" }, { data: "/9j/4AAB" }],
  };
  const { sends, echoes, shown } = openChat(["first", "second"], "look", (sendId) => pictures[sendId]!);
  assert.deepEqual(shown().map(({ images }) => images),
    [["data:image/png;base64,iVBORw0KGgoA", "data:image/jpeg;base64,/9j/4AAA"], ["data:image/png;base64,iVBORw0KGgoB", "data:image/jpeg;base64,/9j/4AAB"]]);
  sends.receivePage(page("look", ["second"]));
  assert.equal(echoes.copyOf(scope, "second-1"), "data:image/png;base64,iVBORw0KGgoB");
  assert.equal(echoes.copyOf(scope, "second-2"), "data:image/jpeg;base64,/9j/4AAB");
  echoes.releaseCopy(scope, "second-1");
  assert.equal(echoes.copyOf(scope, "second-1"), undefined, "drawn");
  assert.equal(echoes.copyOf(scope, "second-2"), "data:image/jpeg;base64,/9j/4AAB");
  sends.receive({ type: "error", requestId: "first", code: "internal", message: "Images could not be saved on the machine." });
  assert.equal(echoes.copyOf(scope, "first-1"), undefined, "refused");
});
