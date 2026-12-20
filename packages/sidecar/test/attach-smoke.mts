#!/usr/bin/env node

import assert from "node:assert/strict";
import {
  paneOutputSchema,
  paneResyncRequiredSchema,
  paneSnapshotSchema,
} from "@cairn/contract";
import {
  PaneFrameRing,
  type PaneAttachClient,
  type PaneAttachHandle,
  type PaneFrame,
  type PaneFrameListener,
  type PaneFrameSource,
  type PaneStreamMessage,
  attachPane,
} from "../src/attach/index.ts";

// The chunk count keeps the whole run inside the ring bound, so the fast clients' reconstruction
// is the snapshot plus every later frame with no re-baseline in the middle.
const TOTAL_CHUNK_COUNT = 2_000;
const MINIMUM_CHUNK_LENGTH = 256;
const CHUNK_LENGTH_RANGE = 257;
const HISTORY_CAPACITY_BYTES = 1024 * 1024;
const SMOKE_GEOMETRY = { width: 80, height: 24 } as const;
// Smoke values keep the slow client's queue small enough to trigger overflow.
const FAST_QUEUE_BYTES = 8 * 1024 * 1024;
const SLOW_QUEUE_BYTES = 32 * 1024;

function concatenateBytes(byteArrays: readonly Uint8Array[]): Uint8Array {
  const totalLength = byteArrays.reduce(
    (currentLength, byteArray) => currentLength + byteArray.byteLength,
    0,
  );
  const combinedBytes = new Uint8Array(totalLength);
  let writeOffset = 0;
  for (const byteArray of byteArrays) {
    combinedBytes.set(byteArray, writeOffset);
    writeOffset += byteArray.byteLength;
  }
  return combinedBytes;
}

class StreamingPaneSource implements PaneFrameSource {
  private readonly chunks: Uint8Array[] = [];
  private readonly listeners = new Set<PaneFrameListener>();
  private totalLength = 0;
  private observationEpoch = 0;
  private sequence = 0;

  public get emittedByteCount(): number {
    return this.totalLength;
  }

  public subscribe(listener: PaneFrameListener): () => void {
    this.listeners.add(listener);
    let unsubscribed = false;
    return () => {
      if (unsubscribed) {
        return;
      }
      unsubscribed = true;
      this.listeners.delete(listener);
    };
  }

  public readSnapshot(): Promise<PaneFrame> {
    this.observationEpoch += 1;
    const observationEpoch = this.observationEpoch;
    return new Promise<PaneFrame>((resolve) => {
      setImmediate(() => resolve({
        observationEpoch,
        sequence: this.sequence,
        full: true,
        geometry: { ...SMOKE_GEOMETRY },
        bytes: concatenateBytes(this.chunks),
      }));
    });
  }

  public currentBytes(): Uint8Array {
    return concatenateBytes(this.chunks);
  }

  public emit(chunk: Uint8Array): void {
    const copiedChunk = chunk.slice();
    this.chunks.push(copiedChunk);
    this.totalLength += copiedChunk.byteLength;
    this.sequence += 1;
    const frame: PaneFrame = {
      observationEpoch: Math.max(1, this.observationEpoch),
      sequence: this.sequence,
      full: false,
      geometry: { ...SMOKE_GEOMETRY },
      bytes: copiedChunk.slice(),
    };
    for (const listener of [...this.listeners]) {
      listener(frame);
    }
  }
}

class SmokeClient implements PaneAttachClient {
  public readonly messages: PaneStreamMessage[] = [];
  private readonly slow: boolean;
  private resyncResolve: (() => void) | undefined;
  private readonly resyncPromise: Promise<void>;

  public constructor(slow: boolean) {
    this.slow = slow;
    this.resyncPromise = new Promise<void>((resolve) => {
      this.resyncResolve = resolve;
    });
  }

  public send(message: PaneStreamMessage): void | Promise<void> {
    this.messages.push(message);
    if (message.type === "pane.resync-required") {
      this.resyncResolve?.();
      return;
    }
    if (!this.slow || message.type !== "pane.output") {
      return;
    }
    return new Promise<void>((resolve) => {
      setTimeout(resolve, 2);
    });
  }

  public close(reason: string): void {
    void reason;
  }

  public async waitForResync(): Promise<void> {
    await this.resyncPromise;
  }
}

function nextRandom(randomState: { value: number }): number {
  randomState.value = (randomState.value * 1_664_525 + 1_013_904_223) >>> 0;
  return randomState.value;
}

function makeChunk(randomState: { value: number }): Uint8Array {
  const chunkLength = MINIMUM_CHUNK_LENGTH + nextRandom(randomState) % CHUNK_LENGTH_RANGE;
  const chunk = new Uint8Array(chunkLength);
  for (let byteIndex = 0; byteIndex < chunk.length; byteIndex += 1) {
    chunk[byteIndex] = nextRandom(randomState) & 0xff;
  }
  return chunk;
}

function decodeClientBytes(messages: readonly PaneStreamMessage[]): Uint8Array {
  const payloads = messages
    .filter(
      (message): message is Extract<PaneStreamMessage, { type: "pane.snapshot" | "pane.output" }> =>
        message.type === "pane.snapshot" || message.type === "pane.output",
    )
    .map((message) => new Uint8Array(Buffer.from(message.data, "base64")));
  return concatenateBytes(payloads);
}

function validateMessages(messages: readonly PaneStreamMessage[]): void {
  for (const message of messages) {
    if (message.type === "pane.snapshot") {
      paneSnapshotSchema.parse(message);
    } else if (message.type === "pane.output") {
      paneOutputSchema.parse(message);
    } else {
      paneResyncRequiredSchema.parse(message);
    }
  }
}

function formatClientResult(
  clientName: string,
  client: SmokeClient,
  sourceBytes: Uint8Array,
  attachOffset: number,
): string {
  const snapshotMessage = client.messages.find(
    (message): message is Extract<PaneStreamMessage, { type: "pane.snapshot" }> =>
      message.type === "pane.snapshot",
  );
  const stampedMessage = client.messages.find(
    (message): message is Extract<PaneStreamMessage, { epoch: number }> =>
      "epoch" in message,
  );
  if (stampedMessage === undefined) {
    throw new Error(`${clientName} did not receive a stamped protocol message`);
  }
  const expectedPrefix = sourceBytes.subarray(
    Math.max(0, attachOffset - HISTORY_CAPACITY_BYTES),
    attachOffset,
  );
  const expectedBytes = concatenateBytes([
    expectedPrefix,
    sourceBytes.subarray(attachOffset),
  ]);
  const receivedBytes = decodeClientBytes(client.messages);
  const matches = snapshotMessage !== undefined &&
    receivedBytes.length === expectedBytes.length &&
    receivedBytes.every((byte, byteIndex) => byte === expectedBytes[byteIndex]);
  const resyncMessage = client.messages.find(
    (message): message is Extract<PaneStreamMessage, { type: "pane.resync-required" }> =>
      message.type === "pane.resync-required",
  );
  const lastMessage = client.messages[client.messages.length - 1];
  const epoch = stampedMessage.epoch;
  const lastSequence = lastMessage?.epoch === epoch
    ? lastMessage.sequence
    : stampedMessage.sequence;
  return [
    `client=${clientName}`,
    `bytes-received=${receivedBytes.byteLength}`,
    `match=${matches}`,
    `epoch=${epoch}`,
    `last-sequence=${lastSequence}`,
    `resync-required=${resyncMessage === undefined ? "false" : "true"}`,
    `reason=${resyncMessage?.reason ?? "none"}`,
  ].join(" ");
}

type SmokeClientState = {
  name: string;
  attachChunkIndex: number;
  attachOffset: number | undefined;
  client: SmokeClient;
  ready: Promise<PaneAttachHandle> | undefined;
};

async function streamSmokeClients(
  source: StreamingPaneSource,
  ring: PaneFrameRing,
  randomState: { value: number },
  clientStates: SmokeClientState[],
): Promise<void> {
  const attachmentPoints = new Set<number>();
  while (attachmentPoints.size < clientStates.length) {
    attachmentPoints.add(500 + nextRandom(randomState) % (TOTAL_CHUNK_COUNT - 1_000));
  }
  for (const clientState of clientStates) {
    const point = [...attachmentPoints][clientStates.indexOf(clientState)];
    if (point === undefined) {
      throw new Error(`No attach point for ${clientState.name}`);
    }
    clientState.attachChunkIndex = point;
  }

  for (let chunkIndex = 0; chunkIndex < TOTAL_CHUNK_COUNT; chunkIndex += 1) {
    for (const clientState of clientStates) {
      if (clientState.ready === undefined && clientState.attachChunkIndex === chunkIndex) {
        clientState.attachOffset = source.emittedByteCount;
        clientState.ready = attachPane(source, ring, clientState.client, {
          paneId: "smoke-pane",
          requestId: `${clientState.name}-request`,
          maxQueueBytes: clientState.name === "slow" ? SLOW_QUEUE_BYTES : FAST_QUEUE_BYTES,
          stalledSendTimeoutMs: 100,
          rebaselineTimeoutMs: 5_000,
        });
        void clientState.ready.then(() =>
          clientState.name === "slow" ? clientState.client.waitForResync() : undefined,
        );
      }
    }
    source.emit(makeChunk(randomState));
    if (chunkIndex % 100 === 0) {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }
  }
}

async function runSmoke(): Promise<void> {
  const source = new StreamingPaneSource();
  const ring = new PaneFrameRing(HISTORY_CAPACITY_BYTES);
  const randomState = { value: 0x1381cafe };
  const clientStates: SmokeClientState[] = [
    { name: "fast-1", attachChunkIndex: 0, attachOffset: undefined, client: new SmokeClient(false), ready: undefined },
    { name: "fast-2", attachChunkIndex: 0, attachOffset: undefined, client: new SmokeClient(false), ready: undefined },
    { name: "slow", attachChunkIndex: 0, attachOffset: undefined, client: new SmokeClient(true), ready: undefined },
  ];
  await streamSmokeClients(source, ring, randomState, clientStates);

  const handles = await Promise.all(
    clientStates.map((clientState) => {
      if (clientState.ready === undefined) {
        throw new Error(`Client ${clientState.name} was not attached`);
      }
      return clientState.ready;
    }),
  );
  await clientStates[2]!.client.waitForResync();
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 10);
  });
  const completedSourceBytes = source.currentBytes();
  assert.ok(completedSourceBytes.byteLength >= 256 * 1024);
  assert.ok(completedSourceBytes.byteLength <= HISTORY_CAPACITY_BYTES);
  for (const clientState of clientStates) {
    validateMessages(clientState.client.messages);
    if (clientState.attachOffset === undefined) {
      throw new Error(`Client ${clientState.name} has no attach offset`);
    }
    const attachOffset = clientState.attachOffset;
    console.log(formatClientResult(clientState.name, clientState.client, completedSourceBytes, attachOffset));
  }

  const fourthClient = new SmokeClient(false);
  const fourthHandle = await attachPane(source, ring, fourthClient, {
    paneId: "smoke-pane",
    requestId: "fourth-request",
    maxQueueBytes: FAST_QUEUE_BYTES,
    stalledSendTimeoutMs: 100,
    rebaselineTimeoutMs: 5_000,
  });
  validateMessages(fourthClient.messages);
  const fourthSnapshot = fourthClient.messages.find(
    (message): message is Extract<PaneStreamMessage, { type: "pane.snapshot" }> =>
      message.type === "pane.snapshot",
  );
  assert.notEqual(fourthSnapshot, undefined);
  if (fourthSnapshot === undefined) {
    throw new Error("Fourth client did not receive a snapshot");
  }
  const actualFourthBytes = new Uint8Array(Buffer.from(fourthSnapshot.data, "base64"));
  assert.deepEqual(actualFourthBytes, completedSourceBytes);
  console.log(
    `fourth-client truncated=${fourthSnapshot.truncated} full=${fourthSnapshot.full}`
    + ` epoch-reason=${fourthSnapshot.epochReason} bytes=${actualFourthBytes.byteLength}`,
  );
  assert.equal(fourthSnapshot.truncated, false);
  assert.equal(fourthSnapshot.full, true);

  for (const handle of handles) {
    handle.detach();
  }
  fourthHandle.detach();
}

await runSmoke();
