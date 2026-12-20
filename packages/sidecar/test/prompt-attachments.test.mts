import assert from "node:assert/strict";
import { once } from "node:events";
import type { Socket } from "node:net";
import test from "node:test";
import {
  ATTACHMENT_PROMPT_DEADLINE_MILLISECONDS,
  MAX_CLIENT_FRAME_BYTES,
  MAX_PROMPT_ATTACHMENT_BYTES,
  SIDECAR_AUTH_SUBPROTOCOL,
  promptAttachmentProblemText,
  type EncodedPromptAttachment,
  type ServerMessage,
  type SessionPromptMessage,
} from "@cairn/contract";
import type { UplinkActionName } from "@cairn/contract/fleet";
import {
  SessionInputHandler,
  type DaemonInputPort,
  type InputAdmissionValidator,
} from "../src/input/index.ts";
import { PromptAttachmentRefusal } from "../src/input/prompt-attachment-refusal.ts";
import { RemoteInputPort } from "../src/input/remote-port.ts";
import { LeaseRegistry, type LeaseScheduler } from "../src/lease/index.ts";
import {
  closeTestSidecar,
  openWebSocket,
  sidecarConfig,
  startTestSidecar,
  withTestDeadline,
} from "./helpers.mts";

const NODE_ID = "node-a";
const SESSION_ID = "session-a";
const PANE_ID = "pane-a";
const OWNER_ID = "owner-a";
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const NO_EXPIRY_SCHEDULER: LeaseScheduler = () => () => undefined;
const REMOTE_CAPABILITIES = ["pane.input", "agent.prompt", "pane.keys"] as const satisfies readonly UplinkActionName[];

function png(fill: number, length = 32): EncodedPromptAttachment {
  const bytes = Buffer.alloc(length, fill);
  Buffer.from(PNG_SIGNATURE).copy(bytes);
  return { data: bytes.toString("base64") };
}

type PromptCall = Readonly<{
  prompt: string;
  attachments: readonly EncodedPromptAttachment[] | undefined;
}>;

class RecordingPort implements DaemonInputPort {
  public readonly promptCalls: PromptCall[] = [];
  public promptFailure: Error | undefined;

  public sendText(): Promise<void> {
    return Promise.resolve();
  }

  public sendKeys(): Promise<void> {
    return Promise.resolve();
  }

  public submitPrompt(
    _nodeId: string,
    _paneId: string,
    prompt: string,
    _admission: InputAdmissionValidator,
    _onLateAccepted?: () => void,
    attachments?: readonly EncodedPromptAttachment[],
  ): Promise<void> {
    this.promptCalls.push({ prompt, attachments });
    return this.promptFailure === undefined ? Promise.resolve() : Promise.reject(this.promptFailure);
  }
}

type Harness = Readonly<{ handler: SessionInputHandler; port: RecordingPort; reads: string[] }>;

function harness(paneText = ""): Harness {
  const leases = new LeaseRegistry({ ttlMs: 10_000, schedule: NO_EXPIRY_SCHEDULER });
  const granted = leases.claim({ nodeId: NODE_ID, sessionId: SESSION_ID }, OWNER_ID, "claim-1");
  assert.equal(granted.type, "lease.granted");
  const port = new RecordingPort();
  const reads: string[] = [];
  const workingListeners: Array<(working: boolean) => void> = [];
  let sent = false;
  const handler = new SessionInputHandler({
    leases,
    locator: { locate: () => ({ paneId: PANE_ID }) },
    port: {
      sendText: () => port.sendText(),
      sendKeys: () => port.sendKeys(),
      submitPrompt: async (...callArguments) => {
        sent = true;
        await port.submitPrompt(...callArguments);
        // The agent goes to working on the feed, so the start is an event, not a wait.
        for (const listener of workingListeners) {
          listener(true);
        }
      },
    },
    observer: {
      readRecent: () => {
        reads.push(sent ? "after" : "before");
        return Promise.resolve(sent ? paneText : "");
      },
    },
    activity: {
      watchSession: (_nodeId, _sessionId, listener) => {
        workingListeners.push(listener);
        // The feed's last record before the prompt reads idle; only a change into working counts as a start.
        listener(false);
        return () => undefined;
      },
      watchAgent: () => () => undefined,
    },
    deliveryTimeoutMs: 60_000,
    pollIntervalMs: 1,
    observationLines: 40,
  });
  return { handler, port, reads };
}

function promptMessage(
  prompt: string,
  attachments?: readonly EncodedPromptAttachment[],
  requestId = "prompt-1",
): SessionPromptMessage {
  return {
    type: "session.prompt",
    requestId,
    nodeId: NODE_ID,
    sessionId: SESSION_ID,
    epoch: 1,
    prompt,
    ...(attachments === undefined ? {} : { attachments: [...attachments] }),
  };
}

function errorOf(message: ServerMessage): Readonly<{ code: string; message: string }> | undefined {
  return message.type === "error" ? { code: message.code, message: message.message } : undefined;
}

void test("a prompt's images reach the input port as the same batch, beside the same text", async () => {
  const { handler, port } = harness("what is this");
  const batch = [png(1), png(2)];
  const reply = await handler.handleClientMessage(promptMessage("what is this", batch), OWNER_ID);
  assert.notEqual(reply.type, "error");
  assert.deepEqual(port.promptCalls, [{ prompt: "what is this", attachments: batch }]);
});

void test("an image-only prompt is sent with empty text and reads no text baseline", async () => {
  const { handler, port, reads } = harness();
  const reply = await handler.handleClientMessage(promptMessage("", [png(3)]), OWNER_ID);
  assert.notEqual(reply.type, "error");
  assert.deepEqual(port.promptCalls, [{ prompt: "", attachments: [png(3)] }]);
  assert.deepEqual(reads.filter((read) => read === "before"), []);
});

void test("a slash command with an image is refused and types nothing", async () => {
  const { handler, port } = harness();
  const reply = await handler.handleClientMessage(promptMessage("/review", [png(4)]), OWNER_ID);
  assert.deepEqual(errorOf(reply), { code: "validation-failed", message: "Slash commands can't carry images." });
  assert.deepEqual(port.promptCalls, []);
});

void test("a pasted path with an image is forwarded, not refused as a slash command", async () => {
  const { handler, port } = harness("/opt/cairn/x.txt");
  const reply = await handler.handleClientMessage(promptMessage("/opt/cairn/x.txt", [png(5)]), OWNER_ID);
  assert.equal(errorOf(reply), undefined);
  assert.deepEqual(port.promptCalls, [{ prompt: "/opt/cairn/x.txt", attachments: [png(5)] }]);
});

void test("a pasted path without an image reads the text baseline like an ordinary prompt; a slash command does not", async () => {
  for (const [prompt, baselineReads] of [["/opt/cairn/x.txt", 1], ["hello", 1], ["/review", 0]] as const) {
    const { handler, port, reads } = harness(prompt);
    await handler.handleClientMessage(promptMessage(prompt), OWNER_ID);
    assert.deepEqual(port.promptCalls, [{ prompt, attachments: undefined }], prompt);
    assert.equal(reads.filter((read) => read === "before").length, baselineReads, prompt);
  }
});

void test("the sidecar refuses a batch over any limit with one short line, and types nothing", async () => {
  const oversizeLength = 4 * Math.ceil(MAX_PROMPT_ATTACHMENT_BYTES / 3) + 4;
  const eachBytes = Math.floor((32 * 1024 * 1024) / 3) + 3;
  const cases = [
    { attachments: [png(1), png(2), png(3), png(4), png(5)], problem: "count" },
    { attachments: [{ data: Buffer.from("GIF89a..").toString("base64") }], problem: "type" },
    { attachments: [{ data: "!".repeat(oversizeLength) }], problem: "image-size" },
    { attachments: [png(6, eachBytes), png(7, eachBytes), png(8, eachBytes)], problem: "total-size" },
    { attachments: [{ data: "not-base64" }], problem: "encoding" },
  ] as const;
  for (const { attachments, problem } of cases) {
    const { handler, port } = harness();
    const reply = await handler.handleClientMessage(promptMessage("x", attachments), OWNER_ID);
    assert.deepEqual(errorOf(reply), { code: "validation-failed", message: promptAttachmentProblemText(problem) }, problem);
    assert.deepEqual(port.promptCalls, [], problem);
  }
});

function admission(): InputAdmissionValidator {
  return {
    inputAdmission: { nodeId: NODE_ID, sessionId: SESSION_ID, paneId: PANE_ID, ownerId: OWNER_ID, epoch: 1 },
    admit: () => ({ kind: "ok" }),
  };
}

type Dispatched = Readonly<{
  action: string;
  payload: unknown;
  remainingMs: number;
  onLateOk: ((settlement: Readonly<{ outcome: string; result?: Readonly<Record<string, unknown>> }>) => void) | undefined;
}>;

function remotePort(
  options: Readonly<{
    promptAttachments: boolean | (() => boolean);
    result?: Readonly<Record<string, unknown>>;
    refusal?: string;
    fenceAcknowledged?: Promise<number>;
  }>,
): Readonly<{ remote: RemoteInputPort; dispatched: Dispatched[] }> {
  const dispatched: Dispatched[] = [];
  const remote = new RemoteInputPort({
    authority: {
      dispatch: (_nodeId, _caller, action, payload, dispatchOptions) => {
        dispatched.push({
          action,
          payload,
          remainingMs: dispatchOptions.deadline.remainingMs(),
          onLateOk: dispatchOptions.onLateOk as Dispatched["onLateOk"],
        });
        const settlement = options.refusal === undefined
          ? { requestId: "uplink-1", action, outcome: "ok" as const, cause: "reply", result: options.result ?? { accepted: true } }
          : { requestId: "uplink-1", action, outcome: "refused" as const, cause: "reply", reason: { code: options.refusal } };
        return {
          kind: "dispatched" as const,
          settled: Promise.resolve({ settlement, provenance: "not-applicable" as const }),
        } as never;
      },
      ...(options.fenceAcknowledged === undefined
        ? {}
        : {
            waitForCurrentFenceAcknowledgement: () => ({
              acknowledged: options.fenceAcknowledged as Promise<number>,
              currentFence: () => 2,
              cancel: () => undefined,
            }),
          }),
    },
    capabilitiesFor: () => REMOTE_CAPABILITIES,
    promptAttachmentsFor: typeof options.promptAttachments === "function"
      ? options.promptAttachments
      : () => options.promptAttachments as boolean,
    callDeadlineMs: 2_000,
    clock: () => 1_000,
  });
  return { remote, dispatched };
}

void test("an older connector without the capability refuses an image send before dispatch and still takes text", async () => {
  const { remote, dispatched } = remotePort({ promptAttachments: false });
  await assert.rejects(
    remote.submitPrompt(NODE_ID, PANE_ID, "x", admission(), undefined, [png(11)]),
    (failure: unknown) => failure instanceof PromptAttachmentRefusal
      && failure.message === "This machine can't take images yet."
      && failure.routerCode === "validation-failed",
  );
  assert.deepEqual(dispatched, []);
  await remote.submitPrompt(NODE_ID, PANE_ID, "plain text", admission());
  assert.deepEqual(dispatched.map((entry): unknown => entry.payload), [{ paneId: PANE_ID, text: "plain text" }]);
  assert.equal(dispatched[0]?.remainingMs, 2_000);
});

void test("an image send carries the batch on its own deadline and resolves on a full path list", async () => {
  const batch = [png(12), png(13)];
  const { remote, dispatched } = remotePort({
    promptAttachments: true,
    result: { accepted: true, attachmentPaths: ["/s/a.png", "/s/b.png"] },
  });
  await remote.submitPrompt(NODE_ID, PANE_ID, "look", admission(), undefined, batch);
  assert.deepEqual(dispatched[0]?.payload, { paneId: PANE_ID, text: "look", attachments: batch });
  assert.equal(dispatched[0]?.remainingMs, ATTACHMENT_PROMPT_DEADLINE_MILLISECONDS);
});

void test("a write the connector refused reads as one short line", async () => {
  const { remote } = remotePort({ promptAttachments: true, refusal: "attachment-write-failed" });
  await assert.rejects(
    remote.submitPrompt(NODE_ID, PANE_ID, "look", admission(), undefined, [png(17)]),
    (failure: unknown) => failure instanceof PromptAttachmentRefusal
      && failure.message === "Images could not be saved on the machine.",
  );
});

void test("an image prompt Claude Code still holds reads as still in its input box, unconfirmed, never as a failure", async () => {
  const result = { accepted: true, attachmentPaths: ["/s/a.png"] };
  const { remote: heldRemote } = remotePort({ promptAttachments: true, result: { ...result, submission: "held" } });
  await assert.rejects(
    heldRemote.submitPrompt(NODE_ID, PANE_ID, "look", admission(), undefined, [png(21)]),
    (failure: unknown) => failure instanceof PromptAttachmentRefusal
      && failure.message === "Still in the agent's input box"
      && failure.routerCode === "delivery-unconfirmed",
  );
  const { remote: unconfirmedRemote } = remotePort({ promptAttachments: true, result: { ...result, submission: "unconfirmed" } });
  await assert.rejects(
    unconfirmedRemote.submitPrompt(NODE_ID, PANE_ID, "look", admission(), undefined, [png(22)]),
    (failure: unknown) => failure instanceof PromptAttachmentRefusal
      && failure.message === "Images sent; delivery unconfirmed."
      && failure.routerCode === "delivery-unconfirmed",
  );
  const { remote: confirmedRemote } = remotePort({ promptAttachments: true, result: { ...result, submission: "confirmed" } });
  await confirmedRemote.submitPrompt(NODE_ID, PANE_ID, "look", admission(), undefined, [png(23)]);
});

void test("the browser socket refuses a frame one byte over the shared frame limit as too big", async () => {
  const handle = await startTestSidecar(sidecarConfig());
  const socket = await openWebSocket(handle, [SIDECAR_AUTH_SUBPROTOCOL]);
  try {
    const closed = once(socket, "close");
    // Only the header goes out: the length it claims is refused before any payload is read.
    const header = Buffer.alloc(14);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(MAX_CLIENT_FRAME_BYTES + 1), 2);
    (socket as unknown as Readonly<{ _socket: Socket }>)._socket.write(header);
    const [code] = await withTestDeadline(closed, "oversize frame close") as [number, Buffer];
    assert.equal(code, 1009);
  } finally {
    socket.terminate();
    await closeTestSidecar(handle);
  }
});
