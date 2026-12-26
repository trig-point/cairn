import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  ATTACHMENT_PROMPT_DEADLINE_MILLISECONDS,
  MAX_CLIENT_FRAME_BYTES,
  MAX_PROMPT_ATTACHMENT_BYTES,
  SIDECAR_AUTH_SUBPROTOCOL,
  promptAttachmentProblemText,
  type EncodedPromptAttachment,
  type PromptSender,
  type ServerMessage,
  type SessionPromptMessage,
} from "@cairn/contract";
import type { UplinkActionName } from "@cairn/contract/fleet";
import {
  SessionInputHandler,
  type DaemonInputPort,
  type InputAdmissionValidator,
  type SessionInputHandlerOptions,
} from "../src/input/index.ts";
import { PromptAttachmentRefusal } from "../src/input/prompt-attachment-refusal.ts";
import { RemoteInputPort } from "../src/input/remote-port.ts";
import { LeaseRegistry, type LeaseScheduler } from "../src/lease/index.ts";
import { SenderIdentityStore } from "../src/sender-identity.ts";
import { SentImageStore } from "../src/sent-images.ts";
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
  public onSubmit: (prompt: string) => Promise<void> = () => Promise.resolve();

  public sendText(): Promise<void> {
    return Promise.resolve();
  }

  public sendKeys(): Promise<void> {
    return Promise.resolve();
  }

  public async submitPrompt(
    _nodeId: string,
    _paneId: string,
    prompt: string,
    _admission: InputAdmissionValidator,
    _onLateAccepted?: () => void,
    attachments?: readonly EncodedPromptAttachment[],
  ): Promise<void> {
    this.promptCalls.push({ prompt, attachments });
    await this.onSubmit(prompt);
    if (this.promptFailure !== undefined) throw this.promptFailure;
  }
}

type Harness = Readonly<{ handler: SessionInputHandler; port: RecordingPort; reads: string[] }>;

function harness(paneText = "", stores: Pick<SessionInputHandlerOptions, "promptSender" | "sentImages"> = {}): Harness {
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
    ...stores,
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

const OPERATOR: PromptSender = { kind: "operator", via: "web" };
const DELIVERY_ID = "0123456789abcdef";

/** An input handler over a real sender store and image store; `row` is the history item the next send leaves. */
async function keepingHarness(context: TestContext, { opened = true, notKeptOn = [] }: Readonly<{ opened?: boolean; notKeptOn?: readonly string[] }> = {}) {
  const root = await mkdtemp(join(tmpdir(), "sent-images-input-"));
  const directory = join(root, "images");
  const promptSender = new SenderIdentityStore({ path: join(root, "sender.sqlite"), mintDeliveryId: () => DELIVERY_ID });
  const sentImages = new SentImageStore({ directory, index: promptSender, notKeptOn, onDiagnostic: () => undefined, privateDirectory: { platform: "linux" } });
  context.after(async () => { await sentImages.close(); promptSender.close(); await rm(root, { recursive: true, force: true }); });
  if (opened) await sentImages.open();
  const world = harness("look", { promptSender, sentImages });
  const send = (attachments: readonly EncodedPromptAttachment[] | undefined, sender = OPERATOR, origin: "operator" | "automation" = "operator", requestId = "prompt-1", onPromptWriteIssued?: () => void) =>
    world.handler.handleClientMessage(promptMessage("look", attachments, requestId), OWNER_ID, undefined, undefined, undefined, origin, undefined, onPromptWriteIssued, undefined, { sender });
  const states = () => {
    const [row] = promptSender.annotateTranscriptItems(NODE_ID, SESSION_ID, [{ kind: "you", itemId: "row", revision: 0, recordedAt: null,
      text: world.port.promptCalls.at(-1)?.prompt ?? "", clip: { clipped: false }, abandoned: false }], "after", true);
    return row?.kind === "you" ? { recorded: row.sender !== undefined, images: row.images?.map(image => image.state) } : undefined;
  };
  return { ...world, directory, sentImages, send, states };
}

void test("the operator's images are on the disk before the prompt is typed", async (context) => {
  const { port, directory, send } = await keepingHarness(context);
  let onDisk: Buffer[] = [];
  port.onSubmit = async () => { onDisk = await Promise.all((await readdir(directory)).sort().map(name => readFile(join(directory, name)))); };
  assert.notEqual((await send([png(1), png(2)])).type, "error");
  assert.deepEqual(onDisk.map(bytes => bytes.toString("base64")), [png(1).data, png(2).data]);
});

void test("a prompt goes out with its image marked not kept when the store is not ready or the machine is on the list", async (context) => {
  for (const options of [{ opened: false }, { notKeptOn: [NODE_ID] }]) {
    const { port, directory, send, states } = await keepingHarness(context, options);
    assert.notEqual((await send([png(1)])).type, "error");
    assert.deepEqual(port.promptCalls.map(call => call.attachments), [[png(1)]]);
    assert.deepEqual(states(), { recorded: true, images: ["not-kept"] });
    assert.deepEqual(await readdir(directory).catch(() => []), []);
  }
});

void test("a lane's, an automation's and an ask's images are not kept", async (context) => {
  for (const [sender, origin] of [[{ kind: "lane", name: "build-a" }, "automation"], [{ kind: "automation" }, "automation"], [{ kind: "operator", via: "ask" }, "operator"]] as const) {
    const { directory, send, states } = await keepingHarness(context);
    assert.notEqual((await send([png(1)], sender, origin)).type, "error");
    assert.deepEqual(await readdir(directory), []);
    assert.deepEqual(states(), { recorded: true, images: undefined }, sender.kind);
  }
});

void test("a held and an unconfirmed prompt keep the image and its record, and a refusal proven before typing keeps neither", async (context) => {
  const refusal = (message: string, code: "delivery-unconfirmed" | "internal") => new PromptAttachmentRefusal(message, code);
  for (const [failure, kept] of [
    [refusal("Images are still in the input line.", "delivery-unconfirmed"), true],
    [refusal("Image delivery unconfirmed.", "delivery-unconfirmed"), true],
    [refusal("Images could not be saved on the machine.", "internal"), false],
    [Object.assign(new Error("a menu is open"), { nothingTyped: true }), false],
  ] as const) {
    const { port, directory, sentImages, send, states } = await keepingHarness(context);
    port.promptFailure = failure;
    assert.equal((await send([png(1)])).type, "error");
    await sentImages.close();
    assert.deepEqual(states(), kept ? { recorded: true, images: ["kept"] } : { recorded: false, images: undefined }, failure.message);
    assert.equal((await readdir(directory)).length, kept ? 1 : 0, failure.message);
  }
});

const PAGE_ID = "0123456789abcdef0123456789abcdef";

void test("the page's own ID is the delivery ID of its live operator's prompt, and any other sender's is made by the host", async (context) => {
  for (const [sender, origin, requestId, expected] of [
    [OPERATOR, "operator", PAGE_ID, PAGE_ID],
    [OPERATOR, "operator", "prompt-1", DELIVERY_ID],
    [{ kind: "operator", via: "ask" }, "operator", PAGE_ID, DELIVERY_ID],
    [{ kind: "lane", name: "build-a" }, "automation", PAGE_ID, DELIVERY_ID],
  ] as const) {
    const { port, send } = await keepingHarness(context);
    assert.notEqual((await send([png(1)], sender, origin, requestId)).type, "error");
    assert.ok(port.promptCalls[0]?.prompt.includes(` id=${expected}]`), `${sender.kind} ${requestId}`);
  }
});

void test("an ID sent a second time types nothing, reads as unconfirmed and keeps the first delivery's pictures", async (context) => {
  const { port, directory, sentImages, send, states } = await keepingHarness(context);
  port.promptFailure = new PromptAttachmentRefusal("Image delivery unconfirmed.", "delivery-unconfirmed");
  await send([png(1)], OPERATOR, "operator", PAGE_ID);
  port.promptFailure = undefined;
  assert.deepEqual(errorOf(await send([png(2)], OPERATOR, "operator", PAGE_ID)), { code: "delivery-unconfirmed", message: "Message already sent" });
  await sentImages.close();
  assert.equal(port.promptCalls.length, 1);
  assert.deepEqual(states(), { recorded: true, images: ["kept"] });
  assert.deepEqual(await readdir(directory), [`${PAGE_ID}-1`]);
  assert.equal((await readFile(join(directory, `${PAGE_ID}-1`))).toString("base64"), png(1).data);
});

void test("a send refused or broken off before typing shows its own reason and frees its ID", async (context) => {
  const stopped = () => { throw new Error("the page went away"); };
  for (const [failure, onWriteIssued, message] of [
    [new PromptAttachmentRefusal("Images could not be saved on the machine.", "internal"), undefined, "Images could not be saved on the machine."],
    [undefined, stopped, `Failed to deliver session prompt to pane ${PANE_ID}: the page went away`],
  ] as const) {
    const { port, send, states } = await keepingHarness(context);
    port.promptFailure = failure;
    assert.deepEqual(errorOf(await send([png(1)], OPERATOR, "operator", PAGE_ID, onWriteIssued)), { code: "internal", message });
    port.promptFailure = undefined;
    assert.notEqual((await send(undefined, OPERATOR, "operator", PAGE_ID)).type, "error", "the same ID can be sent again");
    assert.deepEqual(states(), { recorded: true, images: undefined }, message);
  }
});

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

void test("a cleared partial image paste says the message was not sent", async () => {
  const { remote } = remotePort({ promptAttachments: true, refusal: "attachment-paste-failed" });
  await assert.rejects(remote.submitPrompt(NODE_ID, PANE_ID, "look", admission(), undefined, [png(17)]),
    (failure: unknown) => failure instanceof PromptAttachmentRefusal && failure.message === "Image message was not sent.");
});

void test("a refusal for an earlier held image draft proves this prompt typed nothing", async () => {
  const { remote } = remotePort({ promptAttachments: true, refusal: "prompt-image-draft-held" });
  await assert.rejects(remote.submitPrompt(NODE_ID, PANE_ID, "look", admission(), undefined, [png(17)]),
    (failure: unknown) => failure instanceof PromptAttachmentRefusal && Reflect.get(failure, "nothingTyped") === true);
});

void test("an image prompt Claude Code still holds reads as still in its input box, unconfirmed, never as a failure", async () => {
  const result = { accepted: true, attachmentPaths: ["/s/a.png"] };
  const { remote: heldRemote } = remotePort({ promptAttachments: true, result: { ...result, submission: "held" } });
  await assert.rejects(
    heldRemote.submitPrompt(NODE_ID, PANE_ID, "look", admission(), undefined, [png(21)]),
    (failure: unknown) => failure instanceof PromptAttachmentRefusal
      && failure.message === "Images are still in the input line."
      && failure.routerCode === "delivery-unconfirmed",
  );
  const { remote: unconfirmedRemote } = remotePort({ promptAttachments: true, result: { ...result, submission: "unconfirmed" } });
  await assert.rejects(
    unconfirmedRemote.submitPrompt(NODE_ID, PANE_ID, "look", admission(), undefined, [png(22)]),
    (failure: unknown) => failure instanceof PromptAttachmentRefusal
      && failure.message === "Image delivery unconfirmed."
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
