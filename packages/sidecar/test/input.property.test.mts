import assert from "node:assert/strict";
import test from "node:test";
import * as fc from "fast-check";
import {
  errorSchema,
  inputAcceptedSchema,
  leaseGrantedSchema,
  leaseRejectedSchema,
  leaseReleasedSchema,
  promptAcceptedSchema,
  promptPendingSchema,
  type ServerMessage,
} from "@cairn/contract";
import {
  LeaseRegistry,
  type LeaseKey,
  type LeaseScheduler,
} from "../src/lease/index.ts";
import {
  SessionInputHandler,
  type DaemonInputPort,
  type PaneObserver,
  type SessionLocator,
} from "../src/input/index.ts";

type ObservationMode =
  | { readonly kind: "never" }
  | { readonly kind: "delayed"; readonly pollCount: number }
  | { readonly kind: "preexisting" }
  | { readonly kind: "redraw" }
  | { readonly kind: "scroll" };

interface ModelLease {
  epoch: number;
  ownerId: string | undefined;
}

interface LeaseOperation {
  readonly kind: "claim" | "release" | "delivery";
  readonly ownerIndex: number;
  readonly epochDelta: number;
  readonly messageKind: "input" | "prompt";
  readonly observationMode: ObservationMode;
}

const LEASE_KEY: LeaseKey = { nodeId: "node-property", sessionId: "session-property" };
const OWNER_IDS = ["owner-a", "owner-b"] as const;
const NO_EXPIRY_SCHEDULER: LeaseScheduler = (delayMs, callback) => {
  void delayMs;
  void callback;
  return () => undefined;
};

function countNonOverlappingOccurrences(text: string, searchText: string): number {
  if (searchText.length === 0) {
    return 0;
  }
  let occurrenceCount = 0;
  let searchStart = 0;
  while (true) {
    const occurrenceIndex = text.indexOf(searchText, searchStart);
    if (occurrenceIndex === -1) {
      return occurrenceCount;
    }
    occurrenceCount += 1;
    searchStart = occurrenceIndex + searchText.length;
  }
}

class PropertyObserver implements PaneObserver {
  public readonly reads: string[] = [];
  private deliveryText = "";
  private observationMode: ObservationMode = { kind: "never" };
  private readCount = 0;
  private delivered = false;

  public prepareDelivery(deliveryText: string, observationMode: ObservationMode): void {
    this.deliveryText = deliveryText;
    this.observationMode = observationMode;
    this.readCount = 0;
    this.delivered = false;
    this.reads.length = 0;
  }

  public markDelivered(): void {
    this.delivered = true;
  }

  public readRecent(nodeId: string, paneId: string, lines: number): Promise<string> {
    void nodeId;
    void paneId;
    void lines;
    this.readCount += 1;
    let readText = "";
    if (this.readCount === 1) {
      if (this.observationMode.kind === "preexisting") {
        readText = this.deliveryText;
      } else if (this.observationMode.kind === "redraw") {
        readText = `old output ${this.deliveryText}`;
      } else if (this.observationMode.kind === "scroll") {
        readText = `a ${this.deliveryText} b c d`;
      }
    } else if (
      this.observationMode.kind === "delayed" &&
      this.delivered &&
      this.readCount - 1 >= this.observationMode.pollCount
    ) {
      readText = `property tail ${this.deliveryText}`;
    } else if (this.observationMode.kind === "preexisting") {
      readText = this.deliveryText;
    } else if (this.observationMode.kind === "redraw") {
      readText = `* old output ${this.deliveryText}`;
    } else if (this.observationMode.kind === "scroll") {
      readText = `b c d ${this.deliveryText}`;
    }
    this.reads.push(readText);
    return Promise.resolve(readText);
  }
}

class PropertyPort implements DaemonInputPort {
  private readonly observer: PropertyObserver;

  public constructor(observer: PropertyObserver) {
    this.observer = observer;
  }

  public sendText(nodeId: string, paneId: string, text: string): Promise<void> {
    void nodeId;
    void paneId;
    void text;
    this.observer.markDelivered();
    return Promise.resolve();
  }

  public sendKeys(nodeId: string, paneId: string, keys: readonly string[]): Promise<void> {
    void nodeId;
    void paneId;
    void keys;
    this.observer.markDelivered();
    return Promise.resolve();
  }

  public submitPrompt(nodeId: string, paneId: string, prompt: string): Promise<void> {
    void nodeId;
    void paneId;
    void prompt;
    this.observer.markDelivered();
    return Promise.resolve();
  }
}

function createRegistry(): LeaseRegistry {
  return new LeaseRegistry({ ttlMs: 10_000, schedule: NO_EXPIRY_SCHEDULER });
}

function createHandler(
  registry: LeaseRegistry,
  port: PropertyPort,
  observer: PropertyObserver,
): SessionInputHandler {
  const locator: SessionLocator = {
    locate: () => ({ paneId: "pane-property" }),
  };
  return new SessionInputHandler({
    leases: registry,
    locator,
    port,
    observer,
    deliveryTimeoutMs: 50,
    pollIntervalMs: 1,
    observationLines: 40,
  });
}

function assertErrorResponse(response: ServerMessage): void {
  assert.equal(response.type, "error");
  errorSchema.parse(response);
}

type InputPropertyState = {
  registry: LeaseRegistry;
  observer: PropertyObserver;
  handler: SessionInputHandler;
  modelLease: ModelLease;
};

// Test contract corrected because: a prompt written under a valid lease and never seen acting
// settles as pending with the time waited, not as an error (remote-agent-control, CAI-2038).
function isUnobservedAuthorizedPrompt(
  response: ServerMessage,
  shouldAccept: boolean,
  authorizationSucceeded: boolean,
  operation: LeaseOperation,
): boolean {
  if (shouldAccept || !authorizationSucceeded || operation.messageKind !== "prompt") {
    return false;
  }
  assert.equal(response.type, "prompt.pending");
  promptPendingSchema.parse(response);
  return true;
}

async function applyInputOperation(
  state: InputPropertyState,
  operation: LeaseOperation,
  operationIndex: number,
): Promise<void> {
  const ownerId = OWNER_IDS[operation.ownerIndex]!;
  if (operation.kind === "claim") {
    const claimResult = state.registry.claim(
      LEASE_KEY,
      ownerId,
      `claim-${String(operationIndex)}`,
    );
    if (claimResult.type === "lease.granted") {
      leaseGrantedSchema.parse(claimResult);
      if (state.modelLease.ownerId === undefined) {
        assert.equal(claimResult.epoch, state.modelLease.epoch + 1);
        state.modelLease.epoch = claimResult.epoch;
        state.modelLease.ownerId = ownerId;
      } else {
        assert.equal(state.modelLease.ownerId, ownerId);
        assert.equal(claimResult.epoch, state.modelLease.epoch);
      }
    } else {
      leaseRejectedSchema.parse(claimResult);
      assert.notEqual(state.modelLease.ownerId, undefined);
      assert.notEqual(state.modelLease.ownerId, ownerId);
      assert.equal(claimResult.reason, "already-owned");
    }
    return;
  }

  const candidateEpoch = Math.max(1, state.modelLease.epoch + operation.epochDelta);
  if (operation.kind === "release") {
    const releaseResult = state.registry.release(
      LEASE_KEY,
      ownerId,
      candidateEpoch,
      `release-${String(operationIndex)}`,
    );
    if (releaseResult.type === "lease.released") {
      leaseReleasedSchema.parse(releaseResult);
      assert.equal(state.modelLease.ownerId, ownerId);
      assert.equal(candidateEpoch, state.modelLease.epoch);
      state.modelLease.ownerId = undefined;
    } else {
      leaseRejectedSchema.parse(releaseResult);
    }
    return;
  }

  const deliveryText = `property-delivery-${String(operationIndex)}`;
  state.observer.prepareDelivery(deliveryText, operation.observationMode);
  const response = operation.messageKind === "input"
    ? await state.handler.handleClientMessage({
        type: "session.input",
        requestId: `input-${String(operationIndex)}`,
        nodeId: LEASE_KEY.nodeId,
        sessionId: LEASE_KEY.sessionId,
        epoch: candidateEpoch,
        data: deliveryText,
      }, ownerId)
    : await state.handler.handleClientMessage({
        type: "session.prompt",
        requestId: `prompt-${String(operationIndex)}`,
        nodeId: LEASE_KEY.nodeId,
        sessionId: LEASE_KEY.sessionId,
        epoch: candidateEpoch,
        prompt: deliveryText,
      }, ownerId);
  const authorizationSucceeded = state.modelLease.ownerId === ownerId
    && candidateEpoch === state.modelLease.epoch;
  const baselineText = state.observer.reads[0] ?? "";
  const baselineCount = countNonOverlappingOccurrences(baselineText, deliveryText);
  const postCount = state.observer.reads.slice(1).reduce(
    (highestCount, readText) => Math.max(
      highestCount,
      countNonOverlappingOccurrences(readText, deliveryText),
    ),
    0,
  );
  const attributableObservation = postCount > baselineCount;
  const shouldAccept = authorizationSucceeded && attributableObservation;
  const accepted = response.type === "input.accepted" || response.type === "prompt.accepted";
  assert.equal(accepted, shouldAccept);
  if (isUnobservedAuthorizedPrompt(response, shouldAccept, authorizationSucceeded, operation)) {
    return;
  }
  if (shouldAccept) {
    assertAcceptedResponse(response, operation, state.modelLease.epoch, operationIndex);
  } else {
    assertErrorResponse(response);
  }
}

function assertAcceptedResponse(
  response: ServerMessage,
  operation: LeaseOperation,
  epoch: number,
  operationIndex: number,
): void {
  if (operation.messageKind === "input") {
    const acceptedMessage = inputAcceptedSchema.parse(response);
    assert.equal(acceptedMessage.epoch, epoch);
    assert.equal(acceptedMessage.requestId, `input-${String(operationIndex)}`);
    return;
  }
  const acceptedMessage = promptAcceptedSchema.parse(response);
  assert.equal(acceptedMessage.startedBy, "text");
  assert.equal(acceptedMessage.epoch, epoch);
  assert.equal(acceptedMessage.requestId, `prompt-${String(operationIndex)}`);
}

void test("property: accepted input and prompt require authorized attributable observation", async () => {
  const observationModeArbitrary: fc.Arbitrary<ObservationMode> = fc.oneof(
    fc.constant<ObservationMode>({ kind: "never" }),
    fc.integer({ min: 1, max: 3 }).map(
      (pollCount): ObservationMode => ({ kind: "delayed", pollCount }),
    ),
    fc.constant<ObservationMode>({ kind: "preexisting" }),
    fc.constant<ObservationMode>({ kind: "redraw" }),
    fc.constant<ObservationMode>({ kind: "scroll" }),
  );
  const operationArbitrary: fc.Arbitrary<LeaseOperation> = fc.record({
    kind: fc.constantFrom<LeaseOperation["kind"]>("claim", "release", "delivery"),
    ownerIndex: fc.integer({ min: 0, max: OWNER_IDS.length - 1 }),
    epochDelta: fc.integer({ min: 0, max: 1 }),
    messageKind: fc.constantFrom<LeaseOperation["messageKind"]>("input", "prompt"),
    observationMode: observationModeArbitrary,
  });

  await fc.assert(
    fc.asyncProperty(
      fc.array(operationArbitrary, { minLength: 1, maxLength: 24 }),
      async (operations) => {
        const registry = createRegistry();
        const observer = new PropertyObserver();
        const port = new PropertyPort(observer);
        const handler = createHandler(registry, port, observer);
        const state: InputPropertyState = {
          registry,
          observer,
          handler,
          modelLease: { epoch: 0, ownerId: undefined },
        };

        for (const [operationIndex, operation] of operations.entries()) {
          await applyInputOperation(state, operation, operationIndex);
        }
      },
    ),
    { numRuns: 100 },
  );
});
