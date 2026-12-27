import assert from "node:assert/strict";
import test from "node:test";

import { chatFooterView, chatInputState, workingFooter, type ChatInputState, type WorkingBaseline } from "../src/features/chat/liveStatus.ts";
import type { TranscriptItem } from "../src/features/chat/merge.ts";

function reply(itemId: string, kind: "you" | "agent" = "agent"): TranscriptItem {
  return { kind, itemId, revision: 1, recordedAt: null, text: itemId, clip: { clipped: false }, abandoned: false };
}

function call(itemId: string, output: string | null): TranscriptItem {
  return { kind: "tool", itemId, revision: output === null ? 0 : 1, recordedAt: null, toolName: "Bash", inputSummary: "seq 1 20", text: output, clip: { clipped: false }, abandoned: false };
}

void test("the feed's assignment maps to the footer's input state, and a feed that is not live is unknown", () => {
  assert.equal(chatInputState({ feed: "live", assignment: "working" }), "working");
  assert.equal(chatInputState({ feed: "live", assignment: "blocked" }), "blocked");
  assert.equal(chatInputState({ feed: "live", assignment: "question" }), "question");
  assert.equal(chatInputState({ feed: "live", assignment: "waiting" }), "idle");
  assert.equal(chatInputState({ feed: "dropped", assignment: "working" }), "unknown");
  assert.equal(chatInputState({ feed: "unreachable", assignment: "question" }), "unknown");
});

void test("each input state has its footer, and unknown is never Working or waiting", () => {
  assert.equal(chatFooterView("working", false), "working");
  assert.equal(chatFooterView("working", true), "none");
  assert.equal(chatFooterView("blocked", false), "blocked");
  assert.equal(chatFooterView("question", true), "question");
  assert.equal(chatFooterView("idle", false), "none");
  assert.equal(chatFooterView("unknown", false), "unknown");
  assert.equal(chatFooterView("unknown", true), "unknown");
});

/** Renders the footer once per reading, carrying the baseline between renders as the chat does. */
function footerViews(readings: readonly (readonly [ChatInputState, readonly TranscriptItem[]])[], toolCalls: boolean): string[] {
  let baseline: WorkingBaseline | null = null;
  return readings.map(([inputState, items]) => {
    const footer = workingFooter(inputState, baseline, true, items, toolCalls);
    baseline = footer.baseline;
    return footer.view;
  });
}

void test("the final reply hides Working through feed lag and stays hidden once the agent waits", () => {
  const opened = [reply("you-1", "you"), call("tool-2", null)];
  const answered = [reply("you-1", "you"), call("tool-2", "20"), reply("agent-3")];
  assert.deepEqual(
    footerViews([["working", opened], ["working", answered], ["working", answered], ["idle", answered]], false),
    ["working", "none", "none", "none"],
  );
});

void test("a canceled message after the reply does not bring Working back", () => {
  const opened = [reply("you-1", "you")];
  const answered = [...opened, reply("agent-2")];
  const takenBack: TranscriptItem = { kind: "you", itemId: "you-3", revision: 1, recordedAt: null, text: "you-3", clip: { clipped: false }, abandoned: false, canceled: true };
  assert.deepEqual(footerViews([["working", opened], ["working", answered], ["working", [...answered, takenBack]]], false),
    ["working", "none", "none"]);
});
