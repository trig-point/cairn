import assert from "node:assert/strict";
import test from "node:test";

import { sendKeysForAgent, sendInputForAgent, sendPromptForAgent, sendPromptForStartingAgent } from "../src/app/pages/agentSend.ts";
import { SendStateStore } from "../src/features/send/state.ts";
import { KeyboardStateStore } from "../src/features/keyboard/state.ts";
import type { SendTransportContextValue } from "../src/features/send/hooks/useSendState.ts";
import type { LeaseState } from "../src/features/lease/state.ts";
import { sendDisabledReason } from "../src/features/agent/surfaceState.ts";
import { chatSentPrompts } from "../src/features/chat/echo.ts";

const agent = {
  machine: "machine-a",
  sessionId: "session-a",
};
const currentUser = "operator";
const leaseState: LeaseState = {
  kind: "yours",
  ownerId: "operator",
  epoch: 7,
  expiresAt: "2099-01-01T00:00:00.000Z",
  reason: null,
  requestId: null,
  asOf: null,
};

void test("agent page send callbacks return transport results with the selected session key", () => {
  const observedInputs: string[] = [];
  const observedPrompts: string[] = [];
  const sendTransport: SendTransportContextValue = {
    store: new SendStateStore(),
    keyboardStore: new KeyboardStateStore(),
    sendInput: (key, epoch, input) => {
      observedInputs.push(`${key.nodeId}/${key.sessionId}/${epoch}/${input}`);
      return false;
    },
    sendKeys: () => false,
    sendPrompt: (key, epoch, prompt) => {
      observedPrompts.push(`${key.nodeId}/${key.sessionId}/${epoch}/${prompt}`);
      return true;
    },
  };

  assert.equal(sendInputForAgent(agent, "live", leaseState, sendTransport, "input text"), false);
  assert.equal(sendPromptForAgent(agent, "live", leaseState, sendTransport, "prompt text"), true);
  assert.deepEqual(observedInputs, ["machine-a/session-a/7/input text"]);
  assert.deepEqual(observedPrompts, ["machine-a/session-a/7/prompt text"]);
});

void test("slash commands refuse embedded newlines before transport", () => {
  const observedKeys: string[] = [];
  const observedPrompts: string[] = [];
  const sendTransport: SendTransportContextValue = {
    store: new SendStateStore(),
    keyboardStore: new KeyboardStateStore(),
    sendInput: () => false,
    sendKeys: (_key, _epoch, input) => {
      observedKeys.push(input);
      return true;
    },
    sendPrompt: (_key, _epoch, prompt) => {
      observedPrompts.push(prompt);
      return true;
    },
  };

  assert.equal(
    sendPromptForAgent(agent, "live", leaseState, sendTransport, "/model\nnext"),
    "slash commands must contain one line",
  );
  assert.deepEqual(observedKeys, []);
  assert.deepEqual(observedPrompts, []);
});

void test("a starting agent refuses its message until the occurrence is ready for input", () => {
  const observedKeys: string[] = [];
  const sendTransport: SendTransportContextValue = {
    store: new SendStateStore(),
    keyboardStore: new KeyboardStateStore(),
    sendInput: () => false,
    sendKeys: (key, epoch, data) => {
      observedKeys.push(`${key.nodeId}/${key.sessionId}/${key.occurrenceId ?? "none"}/${key.agentId ?? "none"}/${epoch}/${data}`);
      return true;
    },
    sendPrompt: () => false,
  };

  assert.equal(
    sendPromptForStartingAgent(
      {
        machine: "machine-a",
        id: "agent-starting",
        occurrenceId: "occurrence-starting",
        inputReady: false,
      },
      "live",
      leaseState,
      sendTransport,
      "start from the page",
    ),
    false,
  );
  assert.deepEqual(observedKeys, []);

  assert.equal(
    sendPromptForStartingAgent(
      {
        machine: "machine-a",
        id: "agent-starting",
        occurrenceId: "occurrence-starting",
        inputReady: true,
      },
      "live",
      leaseState,
      sendTransport,
      "start from the page",
    ),
    true,
  );
  assert.deepEqual(observedKeys, [
    "machine-a/occurrence/occurrence-starting/occurrence-starting/agent-starting/7/start from the page\r",
  ]);
});

void test("agent page send callbacks reject a lease race without reporting success", () => {
  const sendTransport: SendTransportContextValue = {
    store: new SendStateStore(),
    keyboardStore: new KeyboardStateStore(),
    sendInput: () => true,
    sendKeys: () => true,
    sendPrompt: () => true,
  };
  const leaseRaceState: LeaseState = {
    ...leaseState,
    kind: "lease-unknown",
    reason: "connection-lost",
  };

  assert.equal(sendInputForAgent(agent, "live", leaseRaceState, sendTransport, "input text"), false);
  assert.equal(sendPromptForAgent(agent, "live", leaseRaceState, sendTransport, "prompt text"), false);
});

void test("forwards terminal key bytes unchanged through session.keys", () => {
  const observedInputs: string[] = [];
  const sendTransport: SendTransportContextValue = {
    store: new SendStateStore(),
    keyboardStore: new KeyboardStateStore(),
    sendInput: (_key, _epoch, input) => {
      observedInputs.push(input);
      return true;
    },
    sendKeys: (_key, _epoch, input) => {
      observedInputs.push(input);
      return true;
    },
    sendPrompt: () => true,
  };
  const terminalInputs = ["\r", "\x1b[B", "\x03"];

  for (const terminalInput of terminalInputs) {
    assert.equal(sendKeysForAgent(agent, "live", leaseState, sendTransport, terminalInput), true);
  }

  const heldLeaseState: LeaseState = {
    ...leaseState,
    kind: "held-by-someone-else",
    ownerId: "another-operator",
  };
  assert.equal(sendKeysForAgent(agent, "live", heldLeaseState, sendTransport, "\r"), false);
  assert.equal(
    sendDisabledReason({
      feed: "live",
      leaseOwner: heldLeaseState.ownerId,
      currentUser: currentUser,
      leaseState: heldLeaseState,
    }),
    // Test contract corrected because: the operator vocabulary replaced the lease state words (CAI-1850).
    "input unavailable",
  );
  assert.deepEqual(observedInputs, terminalInputs);
});

const heldElsewhere: LeaseState = {
  kind: "held-by-someone-else",
  ownerId: "other-tab",
  epoch: 4,
  expiresAt: "2099-01-01T00:00:00.000Z",
  reason: null,
  requestId: null,
  asOf: null,
};
const neverHeld: LeaseState = { ...heldElsewhere, kind: "unclaimed", ownerId: null, epoch: 0 };

function recordingTransport(takeover: boolean | undefined): { sendTransport: SendTransportContextValue; sent: string[] } {
  const sent: string[] = [];
  const record = (kind: string) => (key: { sessionId: string }, epoch: number, data: string): boolean => {
    sent.push(`${kind} ${key.sessionId} ${String(epoch)} ${data}`);
    return true;
  };
  return {
    sent,
    sendTransport: {
      store: new SendStateStore(),
      keyboardStore: new KeyboardStateStore(),
      sendInput: record("input"),
      sendKeys: record("keys"),
      sendPrompt: record("prompt"),
      sendTerminalReply: record("reply"),
      ...(takeover === undefined ? {} : { takeoverAvailable: () => takeover }),
    },
  };
}

const startingAgent = { machine: "machine-a", id: "agent-a", occurrenceId: "occurrence-a", inputReady: true };

void test("operator input from a tab that does not hold the agent is sent when the connection takes control with input", () => {
  for (const lease of [heldElsewhere, neverHeld]) {
    const { sendTransport, sent } = recordingTransport(true);
    assert.equal(sendKeysForAgent(agent, "live", lease, sendTransport, "k"), true);
    assert.equal(sendInputForAgent(agent, "live", lease, sendTransport, "pasted"), true);
    assert.equal(sendPromptForAgent(agent, "live", lease, sendTransport, "prompt"), true);
    assert.equal(sendPromptForStartingAgent(startingAgent, "live", lease, sendTransport, "go"), true);
    const epoch = String(Math.max(1, lease.epoch));
    assert.deepEqual(sent, [
      `keys session-a ${epoch} k`,
      `input session-a ${epoch} pasted`,
      `prompt session-a ${epoch} prompt`,
      `keys occurrence/occurrence-a ${epoch} go\r`,
    ]);
  }
});

void test("without that, or with the feed down, a tab that does not hold the agent sends nothing", () => {
  for (const [takeover, feed] of [[undefined, "live"], [false, "live"], [true, "dropped"]] as const) {
    const { sendTransport, sent } = recordingTransport(takeover);
    assert.equal(sendKeysForAgent(agent, feed, heldElsewhere, sendTransport, "k"), false);
    assert.equal(sendInputForAgent(agent, feed, heldElsewhere, sendTransport, "pasted"), false);
    assert.equal(sendPromptForAgent(agent, feed, heldElsewhere, sendTransport, "prompt"), false);
    assert.equal(sendPromptForStartingAgent(startingAgent, feed, heldElsewhere, sendTransport, "go"), false);
    assert.deepEqual(sent, [], `takeover ${String(takeover)}, feed ${feed}`);
  }
});

void test("a terminal reply goes out only from the holder, on the reply path, whatever the connection offers", () => {
  const { sendTransport, sent } = recordingTransport(true);
  assert.equal(sendKeysForAgent(agent, "live", heldElsewhere, sendTransport, "\u001b[1;1R", "reply"), false);
  assert.equal(sendKeysForAgent(agent, "live", leaseState, sendTransport, "\u001b[1;1R", "reply"), true);
  assert.deepEqual(sent, ["reply session-a 7 \u001b[1;1R"]);
});

function attachmentTransport(): { transport: SendTransportContextValue; attachmentCounts: (number | undefined)[] } {
  const attachmentCounts: (number | undefined)[] = [];
  const transport: SendTransportContextValue = {
    store: new SendStateStore(),
    keyboardStore: new KeyboardStateStore(),
    sendInput: () => false,
    sendKeys: () => false,
    sendPrompt: (_key, _epoch, _prompt, attachments) => {
      attachmentCounts.push(attachments?.length);
      return true;
    },
  };
  return { transport, attachmentCounts };
}

void test("sendPromptForAgent passes delivery only when working and proven, and drops it to plain when idle or unproven", () => {
  const sent: Array<{ prompt: string; attachments: unknown; delivery: unknown }> = [];
  const transport: SendTransportContextValue = {
    store: new SendStateStore(),
    keyboardStore: new KeyboardStateStore(),
    sendInput: () => false,
    sendKeys: () => false,
    sendPrompt: (_key, _epoch, prompt, attachments, delivery) => {
      sent.push({ prompt, attachments, delivery });
      return true;
    },
  };
  const workingClaude = { ...agent, agentKind: "claude" as const, assignment: "working" as const };
  const backgroundClaude = { ...agent, agentKind: "claude" as const, assignment: "working" as const, background: true as const };
  const idleClaude = { ...agent, agentKind: "claude" as const, assignment: "waiting" as const };
  const workingCodex = { ...agent, agentKind: "codex" as const, assignment: "working" as const };

  assert.equal(sendPromptForAgent(workingClaude, "live", leaseState, transport, "hi", undefined, "queue", "win32"), true);
  assert.equal(sendPromptForAgent(workingClaude, "live", leaseState, transport, "/model", undefined, "queue", "win32"), true);
  assert.equal(sendPromptForAgent(backgroundClaude, "live", leaseState, transport, "bg", undefined, "queue", "win32"), true);
  assert.equal(sendPromptForAgent(idleClaude, "live", leaseState, transport, "now idle", undefined, "queue", "win32"), true);
  assert.equal(sendPromptForAgent(workingCodex, "live", leaseState, transport, "started working", undefined, undefined, "win32"), true);
  assert.equal(sendPromptForAgent(workingCodex, "live", leaseState, transport, "linux", undefined, "now", "linux"), true);
  assert.equal(sendPromptForAgent(workingCodex, "live", leaseState, transport, "photo", [{ data: "a" }], "now", "win32"), true);
  assert.equal(sendPromptForAgent(workingCodex, "live", leaseState, transport, "photo", [{ data: "a" }], "now", "darwin"), true);

  assert.deepEqual(sent, [
    { prompt: "hi", attachments: undefined, delivery: "queue" },
    { prompt: "/model", attachments: undefined, delivery: undefined },
    { prompt: "bg", attachments: undefined, delivery: undefined },
    { prompt: "now idle", attachments: undefined, delivery: undefined },
    { prompt: "started working", attachments: undefined, delivery: undefined },
    { prompt: "linux", attachments: undefined, delivery: undefined },
    { prompt: "photo", attachments: [{ data: "a" }], delivery: "now" },
    { prompt: "photo", attachments: [{ data: "a" }], delivery: undefined },
  ]);
});

function pendingRecord(text: string): { deliveryNote: string | undefined; receiptTimers: number; echoed: boolean } {
  let receiptTimers = 0;
  const store = new SendStateStore({ schedule: () => {
    receiptTimers += 1;
    return () => undefined;
  } });
  store.begin({ requestId: "request-path", kind: "prompt", nodeId: "machine-a", sessionId: "session-a", text });
  store.receive({ type: "prompt.pending", requestId: "request-path", sessionId: "session-a", epoch: 7, waitedMs: 8_000 });
  const record = store.get("request-path");
  return {
    deliveryNote: record?.deliveryNote,
    receiptTimers,
    echoed: chatSentPrompts(store.list("machine-a", "session-a")).length === 1,
  };
}

void test("a message that starts with a pasted path sends as a normal message", () => {
  const attachment = [{ data: "iVBORw0KGgo=" }];
  for (const text of ["/opt/cairn/x.txt", "/tmp/a b", "/var/log/build.log:12\nerror: missing file\n"]) {
    const { transport, attachmentCounts } = attachmentTransport();
    assert.equal(sendPromptForAgent(agent, "live", leaseState, transport, text, attachment), true, text);
    assert.deepEqual(attachmentCounts, [1], text);
    assert.deepEqual(pendingRecord(text), { deliveryNote: undefined, receiptTimers: 1, echoed: true }, text);
  }
});

void test("/review and /model are still sent as slash commands", () => {
  for (const text of ["/review", "/model"]) {
    const { transport, attachmentCounts } = attachmentTransport();
    assert.equal(
      sendPromptForAgent(agent, "live", leaseState, transport, text, [{ data: "iVBORw0KGgo=" }]),
      "Slash commands can't carry images.",
    );
    assert.deepEqual(attachmentCounts, []);
    assert.deepEqual(pendingRecord(text), {
      deliveryNote: "slash command delivered; only a change to working shows it started",
      receiptTimers: 0,
      echoed: false,
    }, text);
  }
});
