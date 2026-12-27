import assert from "node:assert/strict";
import test from "node:test";
import {
  PROMPT_DELIVERY_MODES,
  resolvePromptDelivery,
  type PromptDeliveryAgentKind,
  type PromptDeliveryWay,
} from "../src/fleet/prompt-delivery.ts";
import { parseSidecarFrame, serializeFrame, type ConnectorActionRequestFrame } from "../src/fleet.ts";
import { sessionPromptSchema } from "../src/index.ts";

function promptActionFrame(payload: Readonly<Record<string, unknown>>): string {
  return serializeFrame({
    type: "connector.action.request",
    requestId: "prompt-delivery-1",
    nodeId: "node-a",
    budgetMs: 5_000,
    fence: 3,
    daemonGeneration: 2,
    action: "agent.prompt",
    payload,
  } as ConnectorActionRequestFrame);
}

void test("PROMPT_DELIVERY_MODES covers every supported kind and way with exact measured keys", () => {
  const expected = {
    claude: {
      now: { keys: ["ctrl+x", "ctrl+s"], submit: "keys", takenAt: "immediately", provenOn: ["win32", "darwin"], photosProvenOn: ["win32", "darwin"] },
      queue: { keys: ["ctrl+x", "enter"], submit: "keys", takenAt: "after-command", provenOn: ["win32", "darwin"], photosProvenOn: ["win32", "darwin"] },
    },
    codex: {
      now: { keys: ["enter"], submit: "enter", takenAt: "immediately", provenOn: ["win32", "darwin"], photosProvenOn: [] },
      queue: { keys: ["tab"], submit: "keys", takenAt: "turn-end", provenOn: ["win32", "darwin"], photosProvenOn: [] },
    },
    gemini: {
      now: { keys: ["alt+m"], submit: "keys", takenAt: "immediately", provenOn: ["win32", "darwin"], photosProvenOn: [] },
      queue: { keys: ["enter"], submit: "enter", takenAt: "turn-end", provenOn: ["win32", "darwin"], photosProvenOn: [] },
    },
  } as const;

  const actualKinds = Object.keys(PROMPT_DELIVERY_MODES).sort();
  assert.deepEqual(actualKinds, Object.keys(expected).sort());

  for (const kind of Object.keys(expected) as PromptDeliveryAgentKind[]) {
    const ways = Object.keys(PROMPT_DELIVERY_MODES[kind]).sort();
    assert.deepEqual(ways, ["now", "queue"]);
    for (const way of ways as PromptDeliveryWay[]) {
      assert.deepEqual(PROMPT_DELIVERY_MODES[kind][way], expected[kind][way]);
    }
  }
});

void test("resolvePromptDelivery refuses unproven OS, unknown kind, and unproven photos in plain words", () => {
  const claudeWin = resolvePromptDelivery("claude", "now", "win32", true);
  assert.equal(claudeWin.kind, "ok");

  const claudeQueueMac = resolvePromptDelivery("claude", "queue", "darwin", true);
  assert.equal(claudeQueueMac.kind, "ok");

  const claudeLinux = resolvePromptDelivery("claude", "now", "linux", false);
  assert.equal(claudeLinux.kind, "refused");
  if (claudeLinux.kind === "refused") assert.match(claudeLinux.reason, /not proven/u);

  const codexLinux = resolvePromptDelivery("codex", "queue", "linux", false);
  assert.equal(codexLinux.kind, "refused");
  if (codexLinux.kind === "refused") assert.match(codexLinux.reason, /not proven/u);

  const unknownKind = resolvePromptDelivery("other", "now", "win32", false);
  assert.equal(unknownKind.kind, "refused");
  if (unknownKind.kind === "refused") assert.match(unknownKind.reason, /not proven/u);

  const codexPhoto = resolvePromptDelivery("codex", "now", "darwin", true);
  assert.equal(codexPhoto.kind, "refused");
  if (codexPhoto.kind === "refused") assert.match(codexPhoto.reason, /not proven/u);

  const geminiPhoto = resolvePromptDelivery("gemini", "now", "win32", true);
  assert.equal(geminiPhoto.kind, "refused");
  if (geminiPhoto.kind === "refused") assert.match(geminiPhoto.reason, /not proven/u);
});

void test("session.prompt and agent.prompt accept optional delivery now or queue and reject others", () => {
  const baseSessionPrompt = {
    type: "session.prompt",
    requestId: "req-1",
    nodeId: "node-a",
    sessionId: "session-a",
    epoch: 1,
    prompt: "hello",
  };
  assert.equal(sessionPromptSchema.parse(baseSessionPrompt).delivery, undefined);
  assert.equal(sessionPromptSchema.parse({ ...baseSessionPrompt, delivery: "now" }).delivery, "now");
  assert.equal(sessionPromptSchema.parse({ ...baseSessionPrompt, delivery: "queue" }).delivery, "queue");
  assert.throws(() => sessionPromptSchema.parse({ ...baseSessionPrompt, delivery: "later" }));

  const plainAction = parseSidecarFrame(promptActionFrame({ paneId: "w1:p1", text: "hello" }));
  assert.equal(plainAction.type === "connector.action.request" && plainAction.action === "agent.prompt" ? plainAction.payload.delivery : "wrong", undefined);

  const queuedAction = parseSidecarFrame(promptActionFrame({ paneId: "w1:p1", text: "hello", delivery: "queue" }));
  assert.equal(queuedAction.type === "connector.action.request" && queuedAction.action === "agent.prompt" ? queuedAction.payload.delivery : "wrong", "queue");

  assert.throws(() => parseSidecarFrame(promptActionFrame({ paneId: "w1:p1", text: "hello", delivery: "later" })));
});
