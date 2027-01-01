import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_PROMPT_ATTACHMENT_BYTES,
  PROMPT_ATTACHMENTS_CAPABILITY,
  JOIN_REQUESTS_CAPABILITY,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  promptAttachmentProblemText,
  type EncodedPromptAttachment,
} from "@cairn/contract";

import { sendPromptForAgent, sendPromptForStartingAgent } from "../src/app/pages/agentSend.ts";
import { compactControl } from "../src/features/agent/commandRun.ts";
import { composerSubmitFor } from "../src/features/agent/surfaceState.ts";
import { LeaseStateStore } from "../src/features/lease/state.ts";
import {
  ANSWER_ATTACHMENT_TEXT,
  STARTING_ATTACHMENT_TEXT,
  draftAttachmentFrom,
  encodeBase64,
  type DraftAttachment,
} from "../src/features/send/attachments.ts";
import type { SendTransportContextValue } from "../src/features/send/hooks/useSendState.ts";
import { SendStateStore } from "../src/features/send/state.ts";
import { KeyboardStateStore } from "../src/features/keyboard/state.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";

const leaseKey = { nodeId: "machine-a", sessionId: "session-a" } as const;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff, 0xe0];

function pngBytes(fill: number, length = 32): Uint8Array {
  const bytes = new Uint8Array(length).fill(fill);
  bytes.set(PNG_SIGNATURE);
  return bytes;
}

function encodedPng(fill: number): EncodedPromptAttachment {
  return { data: Buffer.from(pngBytes(fill)).toString("base64") };
}

type BridgeFixture = Readonly<{
  bridge: ReturnType<typeof createLiveFleetSocketBridge>;
  sentPayloads: string[];
  sendStore: SendStateStore;
  source: LiveFleetSource;
  keyboardStore: KeyboardStateStore;
}>;

function deliver(fixture: BridgeFixture, message: Record<string, unknown>): void {
  fixture.bridge.callbacks.onMessage({ data: JSON.stringify(message) } as MessageEvent);
}

function bridgeFixture(sidecarCapabilities: readonly string[], sidecarProtocolVersion = PROTOCOL_VERSION_MAX, holdsLease = true): BridgeFixture {
  const sentPayloads: string[] = [];
  const source = new LiveFleetSource();
  const leaseStore = new LeaseStateStore();
  const sendStore = new SendStateStore({ now: () => "2026-10-06T12:00:00.000Z" });
  const keyboardStore = new KeyboardStateStore();
  const bridge = createLiveFleetSocketBridge(
    source,
    {
      sendRef: { current: (payload: string): boolean => {
        sentPayloads.push(payload);
        return true;
      } },
      closeForReconnectRef: { current: (): void => undefined },
    },
    leaseStore,
    undefined,
    undefined,
    undefined,
    sendStore,
    undefined,
    undefined,
    undefined,
    keyboardStore,
  );
  const fixture = { bridge, sentPayloads, sendStore, source, keyboardStore };
  bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
  const hello = JSON.parse(sentPayloads.at(-1) ?? "null") as { type: string; requestId: string; capabilities: string[] };
  assert.equal(hello.type, "hello");
  assert.deepEqual(hello.capabilities, [
    PROMPT_ATTACHMENTS_CAPABILITY, JOIN_REQUESTS_CAPABILITY, "fleet.join.answer", "fleet.join.answer.role",
    "agent.kind.gemini", "lease.renew", "update.notice", "local-sign-in-list", "transport.drop",
  ]);
  deliver(fixture, {
    type: "hello.ack",
    requestId: hello.requestId,
    protocolVersion: sidecarProtocolVersion,
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: sidecarProtocolVersion },
    capabilities: [...sidecarCapabilities],
    ownerId: "operator",
    nodeId: "machine-a",
  });
  if (holdsLease) {
    leaseStore.beginClaim(leaseKey, "claim-request");
    leaseStore.receive({
      type: "lease.granted",
      nodeId: leaseKey.nodeId,
      requestId: "claim-request",
      sessionId: leaseKey.sessionId,
      ownerId: "operator",
      epoch: 4,
      expiresAt: "2026-10-06T12:05:00.000Z",
    });
  }
  sentPayloads.length = 0;
  return fixture;
}

function machineOffersImages(fixture: BridgeFixture): boolean | undefined {
  return fixture.source.snapshot().feeds.find((feed) => feed.machine === "machine-a")?.promptAttachments;
}

void test("a sidecar that offered images passes each machine's mark through", () => {
  const fixture = bridgeFixture([PROMPT_ATTACHMENTS_CAPABILITY]);
  deliver(fixture, { type: "agent.feed.status", nodeId: "machine-a", status: "feed-available", promptAttachments: true });
  assert.equal(machineOffersImages(fixture), true);
  deliver(fixture, { type: "agent.feed.status", nodeId: "machine-a", status: "feed-available" });
  assert.equal(machineOffersImages(fixture), undefined);
});

function recordingTransport(): { transport: SendTransportContextValue; prompts: Array<Readonly<{ text: string; attachments: unknown }>>; keys: string[] } {
  const prompts: Array<Readonly<{ text: string; attachments: unknown }>> = [];
  const keys: string[] = [];
  return {
    prompts,
    keys,
    transport: {
      store: new SendStateStore(),
      keyboardStore: new KeyboardStateStore(),
      sendInput: () => true,
      sendKeys: (_key, _epoch, data) => {
        keys.push(data);
        return true;
      },
      sendPrompt: (_key, _epoch, text, attachments) => {
        prompts.push({ text, attachments });
        return true;
      },
      attachmentsNegotiated: () => true,
    },
  };
}

const heldLease = { kind: "yours", epoch: 4, ownerId: "operator" } as const;
const agent = { machine: "machine-a", sessionId: "session-a" } as const;

void test("question, startup and slash routes refuse images with one short line; an image-only prompt goes", () => {
  const { transport, prompts, keys } = recordingTransport();
  const batch = [encodedPng(5)];
  assert.equal(
    sendPromptForAgent(agent, "live", heldLease as never, transport, "/model", batch),
    "Slash commands can't carry images.",
  );
  assert.equal(
    sendPromptForStartingAgent(
      { machine: "machine-a", id: "agent-a", occurrenceId: "occurrence-a", inputReady: true },
      "live",
      heldLease as never,
      transport,
      "hello",
      batch,
    ),
    STARTING_ATTACHMENT_TEXT,
  );
  const answerSubmit = composerSubmitFor(
    { id: "question-1", acceptsText: true },
    () => null,
    () => true,
  );
  assert.equal(answerSubmit?.("an answer", batch), ANSWER_ATTACHMENT_TEXT);
  assert.deepEqual(prompts, []);
  assert.deepEqual(keys, []);
  assert.equal(sendPromptForAgent(agent, "live", heldLease as never, transport, "", batch), true);
  assert.deepEqual(prompts, [{ text: "", attachments: batch }]);
  assert.equal(sendPromptForAgent(agent, "live", heldLease as never, transport, "plain"), true);
  assert.deepEqual(prompts[1], { text: "plain", attachments: undefined });
});

function fileOf(bytes: Uint8Array, name: string): File {
  return new File([bytes], name);
}

void test("the composer refuses a wrong type, an oversize image, a fifth image and an overfull prompt before sending", async () => {
  const preview = (): string => "blob:preview";
  const accepted = await draftAttachmentFrom(fileOf(pngBytes(6), "shot.png"), [], preview);
  assert.equal(typeof accepted, "object");
  const draft = accepted as DraftAttachment;
  assert.equal(draft.data, Buffer.from(pngBytes(6)).toString("base64"));
  const jpeg = new Uint8Array(16).fill(1);
  jpeg.set(JPEG_SIGNATURE);
  assert.equal(typeof await draftAttachmentFrom(fileOf(jpeg, "photo.jpg"), [], preview), "object");

  const gif = new TextEncoder().encode("GIF89a........");
  assert.equal(await draftAttachmentFrom(fileOf(gif, "a.png"), [], preview), promptAttachmentProblemText("type"));
  const oversize = pngBytes(7, MAX_PROMPT_ATTACHMENT_BYTES + 1);
  assert.equal(await draftAttachmentFrom(fileOf(oversize, "big.png"), [], preview), promptAttachmentProblemText("image-size"));
  const four = [draft, draft, draft, draft];
  assert.equal(await draftAttachmentFrom(fileOf(pngBytes(8), "fifth.png"), four, preview), promptAttachmentProblemText("count"));
  const heavy = { ...draft, byteLength: 12 * 1024 * 1024 };
  const nearlyFull = [heavy, heavy];
  assert.equal(
    await draftAttachmentFrom(fileOf(pngBytes(9, 9 * 1024 * 1024), "third.png"), nearlyFull, preview),
    promptAttachmentProblemText("total-size"),
  );
});

void test("base64 encoding in the browser matches the bytes, across chunk boundaries", () => {
  for (const length of [0, 1, 2, 3, 32_767, 32_768, 32_769, 100_000]) {
    const bytes = new Uint8Array(length).map((_value, index) => (index * 31) % 256);
    assert.equal(encodeBase64(bytes), Buffer.from(bytes).toString("base64"), String(length));
  }
});

void test("a prompt to one of two panes sharing a session keeps its occurrence and its images", () => {
  const fixture = bridgeFixture([PROMPT_ATTACHMENTS_CAPABILITY]);
  const batch = [encodedPng(7)];
  const secondPane = { ...leaseKey, targetOccurrenceId: "occurrence-second" };
  assert.equal(fixture.bridge.sendPrompt(secondPane, 4, "this pane", batch), true);
  const first = JSON.parse(fixture.sentPayloads[0] ?? "null") as Record<string, unknown>;
  assert.equal(first.occurrenceId, "occurrence-second");
  assert.deepEqual(first.attachments, batch);
});

void test("a session command needs both capability reports and is never resent after disconnect", async () => {
  const capability = "agent.session-command";
  const key = { ...leaseKey, targetOccurrenceId: "occurrence-command" };
  const text = "/model  haiku ";
  const legacy = bridgeFixture([]);
  deliver(legacy, { type: "agent.feed.status", nodeId: key.nodeId, status: "feed-available", sessionCommands: true });
  assert.equal(legacy.bridge.sessionCommandsAvailable(key.nodeId), false);
  assert.deepEqual(legacy.sentPayloads, []);

  const fixture = bridgeFixture([capability]);
  deliver(fixture, { type: "agent.feed.status", nodeId: key.nodeId, status: "feed-available" });
  assert.equal((await fixture.bridge.sendSessionCommand(key, 4, text)).outcome, "refused");
  assert.deepEqual(fixture.sentPayloads, []);
  deliver(fixture, { type: "agent.feed.status", nodeId: key.nodeId, status: "feed-available", sessionCommands: true });
  assert.equal(fixture.bridge.sessionCommandsAvailable(key.nodeId), true);
  const result = fixture.bridge.sendSessionCommand(key, 4, text);
  const command = JSON.parse(fixture.sentPayloads[0] ?? "null") as Record<string, unknown>;
  assert.partialDeepStrictEqual(command, { type: "session.prompt", sessionCommand: true, prompt: text, occurrenceId: key.targetOccurrenceId });
  fixture.bridge.callbacks.onClose({} as CloseEvent);
  assert.equal((await result).outcome, "unknown");
  fixture.bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
  const reconnect = JSON.parse(fixture.sentPayloads.at(-1) ?? "null") as { type: string; requestId: string };
  assert.equal(reconnect.type, "hello");
  deliver(fixture, { type: "hello.ack", requestId: reconnect.requestId, protocolVersion: PROTOCOL_VERSION_MAX,
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [capability],
    ownerId: "operator", nodeId: key.nodeId });
  deliver(fixture, { type: "agent.feed.status", nodeId: key.nodeId, status: "feed-available", sessionCommands: true });
  assert.equal(fixture.bridge.sessionCommandsAvailable(key.nodeId), true);
  assert.equal(fixture.sentPayloads.filter((payload) => (JSON.parse(payload) as { sessionCommand?: unknown }).sessionCommand === true).length, 1);
  fixture.bridge.callbacks.onClose({} as CloseEvent);
});

void test("Compact sends only a host request and requires both capability reports", async () => {
  const fixture = bridgeFixture(["agent.compact"], PROTOCOL_VERSION_MAX, false);
  const legacy = bridgeFixture([], PROTOCOL_VERSION_MAX, false);
  const agent = { machine: leaseKey.nodeId, sessionId: leaseKey.sessionId };
  const live = { feed: "live" } as const;
  const supported = { ...live, actionCapabilities: ["agent.compact.proof"] };
  assert.equal(compactControl(agent, live, fixture.bridge.compact).kind, "unavailable");
  assert.equal(compactControl(agent, supported, legacy.bridge.compact).kind, "unavailable");
  assert.deepEqual(legacy.sentPayloads, []);
  const control = compactControl(agent, supported, fixture.bridge.compact);
  assert.equal(control.kind, "available");
  for (const step of ["start", "cancel", "anyway"] as const) {
    const reply = control.request(step);
    const [payload] = fixture.sentPayloads.splice(0);
    const frame = JSON.parse(payload ?? "null") as { requestId: string };
    assert.deepEqual(frame, { type: "agent.compact.request", requestId: frame.requestId, ...leaseKey, step });
    const responses = {
      start: [{ type: "agent.compact.result", outcome: "accepted" }, { outcome: "accepted" }],
      cancel: [{ type: "agent.compact.result", outcome: "refused", reason: "Already sent" }, { outcome: "refused", reason: "Already sent" }],
      anyway: [{ type: "error", code: "validation-failed", message: "Input line has text" }, { outcome: "refused", reason: "Input line has text" }],
    } as const;
    const [response, expected] = responses[step];
    deliver(fixture, { ...response, requestId: frame.requestId });
    assert.deepEqual(await reply, expected);
  }
  const pending = control.request("start");
  fixture.bridge.callbacks.onClose({} as CloseEvent);
  assert.deepEqual(await pending, { outcome: "unknown" });
  legacy.bridge.callbacks.onClose({} as CloseEvent);
});

void test("A fresh roster restores the current Compact step and clears it on expiry", () => {
  const fixture = bridgeFixture(["agent.compact"], PROTOCOL_VERSION_MAX, false);
  const state = { type: "agent.state", ...leaseKey, agentId: "agent-a", name: "agent-a", paneId: "pane-a",
    occurrenceId: "occurrence-a", agentKind: "claude", parentAgentId: null, questionId: null, state: "waiting" };
  deliver(fixture, { ...state, compactPress: { step: "compacting" } });
  const snapshot = () => fixture.source.snapshot().agents[0];
  assert.deepEqual(snapshot()?.compactPress, { step: "compacting" });
  deliver(fixture, { ...state, compactPress: { step: "ended", reason: "compacted" } });
  assert.deepEqual(snapshot()?.compactPress, { step: "ended", reason: "compacted" });
  deliver(fixture, state);
  assert.ok(snapshot());
  assert.equal(snapshot()?.compactPress, undefined);
  fixture.bridge.callbacks.onClose({} as CloseEvent);
});

void test("sendPrompt transmits optional delivery field on session.prompt and records it on SendStateStore", () => {
  const fixture = bridgeFixture([PROMPT_ATTACHMENTS_CAPABILITY]);
  const key = { ...leaseKey, targetOccurrenceId: "occurrence-delivery" };
  assert.equal(fixture.bridge.sendPrompt(key, 4, "queued msg", undefined, "queue"), true);
  const frame = JSON.parse(fixture.sentPayloads[0] ?? "null") as Record<string, unknown>;
  assert.equal(frame.delivery, "queue");
  assert.equal(fixture.sendStore.get(frame.requestId as string)?.delivery, "queue");
  fixture.bridge.callbacks.onClose({} as CloseEvent);
});
