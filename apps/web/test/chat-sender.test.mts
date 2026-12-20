import assert from "node:assert/strict";
import test from "node:test";

import { PROMPT_SENDER_KINDS, type PromptSender } from "@cairn/contract";

import { emptyTranscriptThread, mergeTranscriptRun, orderedTranscript, type TranscriptItem } from "../src/features/chat/merge.ts";
import { describePromptSender, PROMPT_SENDER_ROLE_LABELS } from "../src/features/chat/sender.ts";

void test("PROMPT_SENDER_ROLE_LABELS covers every PromptSenderKind and nothing else", () => {
  const expected: Record<string, string> = {
    operator: "You",
    director: "Director",
    orchestrator: "Orchestrator",
    lane: "Lane",
    automation: "Automation",
  };
  assert.deepEqual(PROMPT_SENDER_ROLE_LABELS, expected);
  assert.deepEqual(Object.keys(PROMPT_SENDER_ROLE_LABELS).sort(), [...PROMPT_SENDER_KINDS].sort());
});

void test("describePromptSender maps verified operators, agents, automation, and unverified records", () => {
  const cases: readonly [PromptSender | undefined, string, ReturnType<typeof describePromptSender>][] = [
    [{ kind: "operator", via: "web" }, "orbit", { side: "right", label: "You", verified: true, kind: "operator" }],
    [{ kind: "operator" }, "orbit", { side: "right", label: "You", verified: true, kind: "operator" }],
    [{ kind: "operator", via: "ask" }, "orbit", { side: "right", label: "You · ask answer", verified: true, kind: "operator" }],
    [{ kind: "director", relation: "your", name: "cairn-director", machine: "orbit" }, "orbit", { side: "left", label: "Your director · cairn-director", verified: true, kind: "director" }],
    [{ kind: "director", relation: "other", name: "lead-dir", machine: "worker-b" }, "orbit", { side: "left", label: "Director · lead-dir · worker-b", verified: true, kind: "director" }],
    [{ kind: "orchestrator", relation: "your", name: "billing-orch", machine: "orbit" }, "orbit", { side: "left", label: "Your orchestrator · billing-orch", verified: true, kind: "orchestrator" }],
    [{ kind: "orchestrator", relation: "other", name: "review-orch", machine: "worker-b" }, "orbit", { side: "left", label: "Orchestrator · review-orch · worker-b", verified: true, kind: "orchestrator" }],
    [{ kind: "lane", name: "audit", machine: "orbit" }, "orbit", { side: "left", label: "Lane · audit", verified: true, kind: "lane" }],
    [{ kind: "lane", name: "audit", machine: "worker-b" }, "orbit", { side: "left", label: "Lane · audit · worker-b", verified: true, kind: "lane" }],
    [{ kind: "lane", name: "   ", machine: "orbit" }, "orbit", { side: "left", label: "Lane", verified: true, kind: "lane" }],
    [{ kind: "automation", machine: "orbit" }, "orbit", { side: "left", label: "Automation · orbit", verified: true, kind: "automation" }],
    [{ kind: "automation" }, "orbit", { side: "left", label: "Automation", verified: true, kind: "automation" }],
    [undefined, "orbit", { side: "left", label: "Unverified", verified: false, kind: "unverified" }],
  ];
  for (const [sender, machine, expected] of cases) {
    assert.deepEqual(describePromptSender(sender, machine), expected);
  }
});

void test("mergeTranscriptRun prefers a verified sender over an unverified copy at equal revision in either order", () => {
  const base: Extract<TranscriptItem, { kind: "you" }> = {
    kind: "you", itemId: "u-1", revision: 1, recordedAt: "2026-09-29T16:12:00.000Z", text: "Add retries.", clip: { clipped: false }, abandoned: false,
  };
  const verified: Extract<TranscriptItem, { kind: "you" }> = { ...base, sender: { kind: "operator", via: "web" } };
  const unverifiedFirst = mergeTranscriptRun(mergeTranscriptRun(emptyTranscriptThread, { items: [base], links: [] }), { items: [verified], links: [] });
  const verifiedFirst = mergeTranscriptRun(mergeTranscriptRun(emptyTranscriptThread, { items: [verified], links: [] }), { items: [base], links: [] });
  assert.deepEqual(orderedTranscript(unverifiedFirst).items, [verified]);
  assert.deepEqual(orderedTranscript(verifiedFirst).items, [verified]);
});
