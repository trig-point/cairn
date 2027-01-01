import assert from "node:assert/strict";
import test from "node:test";
import {
  PROMPT_DELIVERY_MODES,
  codexPasteMarker,
  promptDeliveryChoices,
  promptDeliveryDefault,
  resolvePromptDelivery,
  stripControlsForPaste,
  wrapBracketedPaste,
  type PromptDeliveryAgentKind,
  type PromptDeliveryWay,
} from "../src/fleet/prompt-delivery.ts";
import { parseSidecarFrame, parseConnectorFrame, serializeFrame, type ConnectorActionRequestFrame } from "../src/fleet.ts";
import { agentFeedStatusSchema, inputLineRows, sessionPromptSchema, errorSchema } from "../src/index.ts";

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
      now: { keys: ["enter"], submit: "enter", takenAt: "immediately", provenOn: ["win32", "darwin"], photosProvenOn: ["win32"] },
      queue: { keys: ["tab"], submit: "keys", takenAt: "turn-end", provenOn: ["win32", "darwin"], photosProvenOn: ["win32"] },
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
  if (claudeLinux.kind === "refused") {
    assert.match(claudeLinux.reason, /not proven/u);
    assert.ok(claudeLinux.reason.trim().split(/\s+/u).length <= 12);
  }

  const codexLinux = resolvePromptDelivery("codex", "queue", "linux", false);
  assert.equal(codexLinux.kind, "refused");
  if (codexLinux.kind === "refused") {
    assert.match(codexLinux.reason, /not proven/u);
    assert.ok(codexLinux.reason.trim().split(/\s+/u).length <= 12);
  }

  const unknownKind = resolvePromptDelivery("other", "now", "win32", false);
  assert.equal(unknownKind.kind, "refused");
  if (unknownKind.kind === "refused") {
    assert.match(unknownKind.reason, /not proven/u);
    assert.ok(unknownKind.reason.trim().split(/\s+/u).length <= 12);
  }

  const codexPhoto = resolvePromptDelivery("codex", "now", "darwin", true);
  assert.equal(codexPhoto.kind, "refused");
  if (codexPhoto.kind === "refused") {
    assert.match(codexPhoto.reason, /not proven/u);
    assert.ok(codexPhoto.reason.trim().split(/\s+/u).length <= 12);
  }

  const geminiPhoto = resolvePromptDelivery("gemini", "now", "win32", true);
  assert.equal(geminiPhoto.kind, "refused");
  if (geminiPhoto.kind === "refused") {
    assert.match(geminiPhoto.reason, /not proven/u);
    assert.ok(geminiPhoto.reason.trim().split(/\s+/u).length <= 12);
  }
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

void test("wrapBracketedPaste strips unsafe controls, normalizes newlines, and computes Codex paste marker length", () => {
  const dirty = "/slashLead\r\nline2\tcol2\r!bang\u001b[201~spoof\u0007\u009b201~end";
  const cleaned = "/slashLead\nline2\tcol2\n!bang[201~spoof201~end";
  assert.equal(stripControlsForPaste(dirty), cleaned);
  assert.equal(wrapBracketedPaste(dirty), `\u001b[200~${cleaned}\u001b[201~`);

  const fiveThousand = `${"a".repeat(4980)}\nEND5K`;
  assert.equal(codexPasteMarker(fiveThousand), "[Pasted Content 4986 chars]");
});

void test("inputLineRows and wire schemas preserve clearable false for non-Claude refusals", () => {
  assert.deepEqual(inputLineRows(["first line"]), { rows: ["first line"] });
  assert.deepEqual(inputLineRows(["first line"], false), { rows: ["first line"], clearable: false });

  const reply = parseConnectorFrame(serializeFrame({
    type: "connector.action.reply",
    requestId: "draft-1",
    action: "agent.prompt",
    outcome: "refused",
    reason: { code: "prompt-draft-present", inputLine: { rows: ["line 1"], clearable: false } },
  }));
  assert.equal(reply.type, "connector.action.reply");
  if (reply.type === "connector.action.reply" && reply.outcome === "refused"
    && reply.reason.code === "prompt-draft-present" && "inputLine" in reply.reason) {
    assert.deepEqual(reply.reason.inputLine, { rows: ["line 1"], clearable: false });
  }

  const parsedError = errorSchema.parse({
    type: "error",
    requestId: "err-1",
    code: "operator-session-required",
    message: "Prompt not typed: Input line has text",
    inputLine: { rows: ["line 1"], clearable: false },
  });
  assert.deepEqual(parsedError.inputLine, { rows: ["line 1"], clearable: false });
});

void test("promptDeliveryDefault and promptDeliveryChoices derive Enter defaults and choices from the table", () => {
  assert.equal(promptDeliveryDefault("claude"), "queue");
  assert.equal(promptDeliveryDefault("codex"), "now");
  assert.equal(promptDeliveryDefault("gemini"), "queue");
  assert.equal(promptDeliveryDefault("muse"), undefined);
  assert.equal(promptDeliveryDefault(undefined), undefined);

  assert.deepEqual(promptDeliveryChoices("claude", "win32", false), {
    ways: ["queue", "now"],
    defaultWay: "queue",
    takenAt: { now: "immediately", queue: "after-command" },
  });
  assert.deepEqual(promptDeliveryChoices("claude", "darwin", true), {
    ways: ["queue", "now"],
    defaultWay: "queue",
    takenAt: { now: "immediately", queue: "after-command" },
  });
  assert.deepEqual(promptDeliveryChoices("codex", "win32", false), {
    ways: ["queue", "now"],
    defaultWay: "now",
    takenAt: { now: "immediately", queue: "turn-end" },
  });
  assert.deepEqual(promptDeliveryChoices("gemini", "darwin", false), {
    ways: ["queue", "now"],
    defaultWay: "queue",
    takenAt: { now: "immediately", queue: "turn-end" },
  });
  assert.deepEqual(promptDeliveryChoices("codex", "win32", true), promptDeliveryChoices("codex", "win32", false));
  assert.equal(promptDeliveryChoices("gemini", "darwin", true), undefined);
  assert.equal(promptDeliveryChoices("claude", "linux", false), undefined);
  assert.equal(promptDeliveryChoices("claude", undefined, false), undefined);
  assert.equal(promptDeliveryChoices("muse", "win32", false), undefined);

  assert.equal(agentFeedStatusSchema.parse({ type: "agent.feed.status", nodeId: "node-a", status: "feed-available", os: "win32" }).os, "win32");
  assert.equal(agentFeedStatusSchema.parse({ type: "agent.feed.status", nodeId: "node-a", status: "feed-available" }).os, undefined);
});
