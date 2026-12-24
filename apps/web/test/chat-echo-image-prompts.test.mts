import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { splitImageWords } from "@cairn/chat-view/sentImageWords";
import { parsePromptSenderHeaders } from "@cairn/contract";

import { ChatEchoStore, chatSentPrompts, echoAnchor, matchEchoes, type ChatSentPrompt } from "../src/features/chat/echo.ts";
import type { TranscriptItem } from "../src/features/chat/merge.ts";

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

function youItem(itemId: string, text: string, recordedAt: string): Extract<TranscriptItem, { kind: "you" }> {
  return { kind: "you", itemId, revision: 1, recordedAt, text, clip: { clipped: false }, abandoned: false };
}

function sentPrompt(text: string, recordedAt: string): ChatSentPrompt {
  const sentAt = new Date(Date.parse(recordedAt) - 2_000).toISOString();
  return { sendId: "send-1", text, sentAt };
}

/** The turn without its sender lines, as the sidecar serves it when every send has one sender. */
function withoutSenderLines(text: string): Readonly<{ deliveryIds: readonly string[]; text: string }> {
  const parsed = parsePromptSenderHeaders(text);
  assert.ok(parsed !== undefined);
  const found = [parsed.leading, ...parsed.later];
  const stripped = found.toReversed().reduce((rest, header) => rest.slice(0, header.start) + header.imagePrefix + rest.slice(header.end), text);
  return { deliveryIds: found.map((header) => header.deliveryId), text: stripped };
}

/** The pairing after one poll: the send was anchored on an empty thread, then the record arrived. */
function pairAfterRecord(send: ChatSentPrompt, item: TranscriptItem): string | undefined {
  const anchors = new Map([[send.sendId, echoAnchor([])]]);
  return matchEchoes(new Map(), [send], anchors, [item]).get(send.sendId);
}

void test("a Claude Code record of a prompt with one image clears its echo", () => {
  const record = claudeRecord("pass");
  const item = youItem("claude-one", claudeReaderText(record), record.timestamp);
  assert.equal(item.kind === "you" && item.text, "[Image #180]pass\nAttached image:\n[image]");
  assert.equal(pairAfterRecord(sentPrompt("pass", record.timestamp), item), "claude-one");
});

void test("a Codex record of a prompt with one image clears its echo", () => {
  const [message] = fixture.codex;
  assert.ok(message !== undefined);
  const item = youItem("codex-one", message.content.map((part) => part.text).join("\n"), message.timestamp);
  assert.equal(pairAfterRecord(sentPrompt(message.sent, message.timestamp), item), "codex-one");
});

void test("an image record with different text leaves the echo pending", () => {
  const record = claudeRecord("pass");
  const item = youItem("claude-other", claudeReaderText(record), record.timestamp);
  assert.equal(pairAfterRecord(sentPrompt("just did it again", record.timestamp), item), undefined);
  assert.equal(pairAfterRecord(sentPrompt("pass the tests", record.timestamp), item), undefined);
});

void test("a merged turn clears each complete line once", () => {
  const recordedAt = "2026-11-27T07:11:31Z";
  const sends = ["did you check? ", "Please check now.", "Please check now.", "check now."].map((text, index) =>
    ({ ...sentPrompt(text, recordedAt), sendId: `send-${index}` }));
  const anchors = new Map(sends.map((send) => [send.sendId, echoAnchor([])]));
  const turn = youItem("merged", "did you check? \nPlease check now.", recordedAt);
  assert.deepEqual([...matchEchoes(new Map(), sends, anchors, [turn])], [["send-0", "merged"], ["send-1", "merged"]]);
});

void test("a checklist cannot clear an echo for one matching line", () => {
  const turn = youItem("checklist", "Review release notes\nPlease check now.", "2026-11-27T07:11:31Z");
  assert.equal(pairAfterRecord(sentPrompt("Please check now.", "2026-11-27T07:11:31Z"), turn), undefined);
});

void test("non-operator and ask-answer records do not clear a pending composer echo", () => {
  const at = "2026-11-27T07:11:31Z";
  const send = sentPrompt("continue", at);
  const blockedSenders = [
    { kind: "lane", name: "audit", machine: "orbit" },
    { kind: "orchestrator", relation: "your", name: "orch", machine: "orbit" },
    { kind: "automation", machine: "orbit" },
    { kind: "operator", via: "ask" },
  ] as const;
  for (const sender of blockedSenders) {
    assert.equal(pairAfterRecord(send, { ...youItem(`blocked-${sender.kind}`, "continue", at), sender }), undefined);
  }
  const merged = { ...youItem("merged-lane", "first\nsecond", at), sender: { kind: "lane", name: "audit", machine: "orbit" } as const };
  const pairSends = [{ ...sentPrompt("first", at), sendId: "s-0" }, { ...sentPrompt("second", at), sendId: "s-1" }];
  const anchors = new Map(pairSends.map((entry) => [entry.sendId, echoAnchor([])]));
  assert.deepEqual([...matchEchoes(new Map(), pairSends, anchors, [merged])], []);
  assert.equal(pairAfterRecord(send, { ...youItem("op-web", "continue", at), sender: { kind: "operator", via: "web" } }), "op-web");
});

void test("a Claude image prefix without a space before a sender stamp clears the echo", () => {
  const at = "2026-12-12T22:40:02Z";

  const item = youItem("image-stamp", "[Image #180][cairn-sender: operator id=0123456789abcdef]\nContinue.\nAttached image:\n[image]", at);
  const send = sentPrompt("Continue.", at);
  assert.equal(pairAfterRecord(send, item), undefined);
  const stripped = withoutSenderLines(item.text);
  assert.deepEqual(stripped.deliveryIds, ["0123456789abcdef"]);
  const annotated = { ...item, text: stripped.text, sender: { kind: "operator", via: "web" } as const };
  assert.equal(pairAfterRecord(send, annotated), item.itemId);
});

void test("two stamped prompts combined in one Claude record clear both echoes", () => {
  const at = "2026-12-12T22:40:02Z";
  const sends = ["First.", "Second."].map((promptText, index) => ({ ...sentPrompt(promptText, at), sendId: `send-${index}` }));
  const anchors = new Map(sends.map((send) => [send.sendId, echoAnchor([])]));
  const recorded = youItem("combined", "[cairn-sender: operator id=0123456789abcdef]\nFirst.\n[cairn-sender: operator id=fedcba9876543210]\nSecond.", at);
  const stripped = withoutSenderLines(recorded.text);
  assert.deepEqual(stripped.deliveryIds, ["0123456789abcdef", "fedcba9876543210"]);
  const annotated = { ...recorded, text: stripped.text, sender: { kind: "operator", via: "web" } as const };
  assert.deepEqual([...matchEchoes(new Map(), sends, anchors, [annotated])], [["send-0", "combined"], ["send-1", "combined"]]);
});

void test("pasted prompts after blank lines clear their echoes, alone and in one record", () => {
  const at = "2026-12-24T03:25:00Z";
  const operator = { kind: "operator", via: "web" } as const;
  const pasted = (deliveryId: string, text: string) => `\n\n\n[cairn-sender: operator id=${deliveryId}]\n${text}\n`;
  const alone = pasted("0123456789abcdef", "First.");
  assert.equal(pairAfterRecord(sentPrompt("First.", at), { ...youItem("alone", withoutSenderLines(alone).text, at), sender: operator }), "alone");
  const sends = ["First.", "Second."].map((promptText, index) => ({ ...sentPrompt(promptText, at), sendId: `send-${index}` }));
  const anchors = new Map(sends.map((send) => [send.sendId, echoAnchor([])]));
  const merged = youItem("both", withoutSenderLines(alone + pasted("fedcba9876543210", "Second.")).text, at);
  assert.deepEqual([...matchEchoes(new Map(), sends, anchors, [{ ...merged, sender: operator }])], [["send-0", "both"], ["send-1", "both"]]);
});

void test("a merged Claude record whose second send carried an image clears both echoes", () => {
  const at = "2026-12-12T22:40:02Z";
  const sends = ["First.", "Second."].map((promptText, index) => ({ ...sentPrompt(promptText, at), sendId: `send-${index}` }));
  const anchors = new Map(sends.map((send) => [send.sendId, echoAnchor([])]));
  const recorded = youItem("combined-image", "[cairn-sender: operator id=0123456789abcdef]\nFirst.\n[Image #180][cairn-sender: operator id=fedcba9876543210]\nSecond.", at);
  const annotated = { ...recorded, text: withoutSenderLines(recorded.text).text, sender: { kind: "operator", via: "web" } as const };
  assert.deepEqual([...matchEchoes(new Map(), sends, anchors, [annotated])], [["send-0", "combined-image"], ["send-1", "combined-image"]]);
});

function splitTurn(at: string, texts: readonly [string, string, string]): TranscriptItem[] {
  const operator = { kind: "operator", via: "web" } as const;
  return [
    { ...youItem("turn", texts[0], at), sender: operator },
    { ...youItem("turn#bbbbbbbbbbbbbbbb", texts[1], at), sender: { kind: "automation" } },
    { ...youItem("turn#cccccccccccccccc", texts[2], at), sender: operator },
  ];
}

void test("a merged operator, automation, operator turn clears both sends", () => {
  const at = "2026-12-21T12:00:00Z";
  const sends = ["First.", "Second."].map((promptText, index) => ({ ...sentPrompt(promptText, at), sendId: `send-${index}` }));
  const anchors = new Map(sends.map((send) => [send.sendId, echoAnchor([])]));
  assert.deepEqual([...matchEchoes(new Map(), sends, anchors, splitTurn(at, ["First.", "Notice.", "Second."]))],
    [["send-0", "turn"], ["send-1", "turn#cccccccccccccccc"]]);
});

void test("identical sends pair one to one with split pieces and a later identical one stays pending", () => {
  const at = "2026-12-21T12:00:00Z";
  const sends = [0, 1, 2].map((index) => ({ ...sentPrompt("go", at), sendId: `send-${index}` }));
  const anchors = new Map(sends.map((send) => [send.sendId, echoAnchor([])]));
  assert.deepEqual([...matchEchoes(new Map(), sends, anchors, splitTurn(at, ["go", "go", "go"]))],
    [["send-0", "turn"], ["send-1", "turn#cccccccccccccccc"]]);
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

void test("a record takes the copies of one send only, and only for the images the host kept", () => {
  const scope = { nodeId: "orbit", vendor: "claude" as const, paneId: "pane" };
  const image = (id: string, state: "kept" | "not-kept") => id === "one"
    ? { id, type: "png" as const, sizeBytes: 8, state }
    : { id, type: "jpeg" as const, sizeBytes: 4, state };
  const handed = (texts: readonly string[], record: Partial<Extract<TranscriptItem, { kind: "you" }>>) => {
    const store = new ChatEchoStore();
    const sends = chatSentPrompts(texts.map((text, index) => ({ id: `send-${String(index)}`, kind: "prompt" as const, text, sentAt: "2026-01-01T00:00:00Z", status: "sent" })),
      () => [{ data: "iVBORw0KGgo=" }, { data: "/9j/4A==" }]);
    store.pending(scope, [], [], "session");
    store.pending(scope, sends, [], "session");
    store.pending(scope, sends, [{ ...youItem("turn", texts.join("\n"), "2026-01-01T00:00:01Z"), ...record }], "session");
    return store.copiesOf(scope, "turn");
  };
  const kept = [image("one", "kept"), image("two", "kept")];
  const copies = ["data:image/png;base64,iVBORw0KGgo=", "data:image/jpeg;base64,/9j/4A=="];
  assert.deepEqual(handed(["go"], { images: kept }), copies);
  assert.deepEqual(handed(["go"], { images: [image("one", "not-kept"), image("two", "kept")] }), [undefined, copies[1]]);
  assert.equal(handed(["go"], {}), undefined);
  assert.equal(handed(["go", "on"], { images: kept }), undefined);
});

void test("a record's box takes a copy only when the copy is that image", () => {
  const scope = { nodeId: "orbit", vendor: "claude" as const, paneId: "pane" };
  const sentAt = "2026-01-01T00:00:00Z";
  const first = "iVBORw0KGgo=";
  const handed = (second: string, recorded: readonly (readonly ["png" | "jpeg", number])[]) => {
    const store = new ChatEchoStore();
    const sends = chatSentPrompts(["send-0", "send-1"].map((id) => ({ id, kind: "prompt" as const, text: "", sentAt, status: "sent" })),
      (sendId) => [{ data: sendId === "send-0" ? first : second }]);
    const items = recorded.map(([type, sizeBytes], index) => ({
      ...youItem(`turn-${String(index)}`, "", "2026-01-01T00:00:01Z"),
      images: [{ id: `image-${String(index)}`, type, sizeBytes, state: "kept" as const }],
    }));
    store.pending(scope, [], [], "session");
    store.pending(scope, sends, [], "session");
    store.pending(scope, sends, items, "session");
    return recorded.map((_, index) => store.copiesOf(scope, `turn-${String(index)}`));
  };
  // The first send never reached the agent, so the only record is the second one's.
  assert.deepEqual(handed("iVBORw0KGgoA", [["png", 9]]), [undefined], "another size");
  assert.deepEqual(handed("/9j/4AAQSkY=", [["jpeg", 8]]), [undefined], "another type");
  assert.deepEqual(handed("iVBORw0KGgoA", [["png", 8], ["png", 9]]),
    [[`data:image/png;base64,${first}`], ["data:image/png;base64,iVBORw0KGgoA"]]);
});
