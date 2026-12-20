import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import type { MachineCredential } from "@cairn/contract/fleet";
import {
  MemoryRevocationStore,
  RevocableMachineRegistry,
} from "../src/connector-uplink/registry.ts";
import {
  MachineRegistryReloader,
  type FleetReloadEffects,
  type MachineRegistryRow,
} from "../src/connector-uplink/registry-reload.ts";

/** Deterministic runs, so a red control and its green exercise the same schedules. */
const PROPERTY_SEED = 1_419;
const PROPERTY_RUNS = 200;
const MAX_OPERATIONS_PER_RUN = 12;

const NODE_IDS = ["node-a", "node-b", "node-c"] as const;
/** Two credentials per machine, which is what makes a rotation a different secret for one id. */
const SECRET_SLOTS = [0, 1] as const;

type NodeId = (typeof NODE_IDS)[number];
type SecretSlot = (typeof SECRET_SLOTS)[number];

type RegistryOperation =
  | Readonly<{ kind: "admit"; nodeId: NodeId; slot: SecretSlot }>
  | Readonly<{ kind: "remove"; nodeId: NodeId }>
  | Readonly<{ kind: "reload-fail" }>;

function secretFor(nodeId: NodeId, slot: SecretSlot): string {
  return `${nodeId}-secret-slot-${slot}-padding`;
}

function credentialPathFor(nodeId: NodeId, slot: SecretSlot): string {
  return `/credentials/${nodeId}-${slot}.json`;
}

function rowFor(nodeId: NodeId, slot: SecretSlot): MachineRegistryRow {
  return { nodeId, credentialPath: credentialPathFor(nodeId, slot) };
}

const ABSENT_CREDENTIAL_PATH = "/credentials/absent.json";

/** Every credential file the model can name, so only the absent path can fail a read. */
function readCredential(credentialPath: string): Promise<MachineCredential> {
  for (const nodeId of NODE_IDS) {
    for (const slot of SECRET_SLOTS) {
      if (credentialPath === credentialPathFor(nodeId, slot)) {
        return Promise.resolve({ nodeId, secret: secretFor(nodeId, slot) });
      }
    }
  }
  return Promise.reject(new Error(`no credential file at ${credentialPath}`));
}

const operationArbitrary = fc.oneof(
  fc.record({
    kind: fc.constant("admit" as const),
    nodeId: fc.constantFrom(...NODE_IDS),
    slot: fc.constantFrom(...SECRET_SLOTS),
  }),
  fc.record({ kind: fc.constant("remove" as const), nodeId: fc.constantFrom(...NODE_IDS) }),
  fc.record({ kind: fc.constant("reload-fail" as const) }),
);

/**
 * The model: which secret each machine is admitted under, every secret ever withdrawn, the
 * generation each admitted machine is expected to carry, and how many reloads have committed. All
 * of it is written from the operations alone, so it never consults the registry it is checking.
 */
type FleetModel = {
  readonly admitted: Map<NodeId, SecretSlot>;
  readonly revoked: Set<string>;
  readonly expectedGeneration: Map<NodeId, number>;
  /** Which secret each machine held at the last commit, which is what makes a rotation visible. */
  readonly previousSlot: Map<NodeId, SecretSlot>;
  snapshotGeneration: number;
};

/**
 * What the model expects after a reload it believes will apply: the snapshot counter advances, a
 * machine whose secret is unchanged keeps the generation it was admitted under, and any other
 * admitted row takes the new one. A rotation therefore has to increment, which is the assertion
 * the old property could not make because it read the answer back out of the snapshot (F6).
 */
function commitToModel(model: FleetModel): void {
  model.snapshotGeneration += 1;
  for (const [nodeId, slot] of model.admitted) {
    const carried = model.expectedGeneration.get(nodeId);
    const unchanged = carried !== undefined && model.previousSlot.get(nodeId) === slot;
    model.expectedGeneration.set(nodeId, unchanged ? carried : model.snapshotGeneration);
  }
  for (const nodeId of [...model.expectedGeneration.keys()]) {
    if (!model.admitted.has(nodeId)) {
      model.expectedGeneration.delete(nodeId);
    }
  }
  model.previousSlot.clear();
  for (const [nodeId, slot] of model.admitted) {
    model.previousSlot.set(nodeId, slot);
  }
}

function applyToModel(model: FleetModel, operation: RegistryOperation): void {
  if (operation.kind === "reload-fail") {
    return;
  }
  if (operation.kind === "remove") {
    const slot = model.admitted.get(operation.nodeId);
    if (slot !== undefined) {
      model.revoked.add(secretFor(operation.nodeId, slot));
      model.admitted.delete(operation.nodeId);
    }
    return;
  }
  const previousSlot = model.admitted.get(operation.nodeId);
  if (previousSlot !== undefined && previousSlot !== operation.slot) {
    model.revoked.add(secretFor(operation.nodeId, previousSlot));
  }
  model.admitted.set(operation.nodeId, operation.slot);
}

/** The rows a reload is given for a model state, in a stable order. */
function rowsOf(model: FleetModel): readonly MachineRegistryRow[] {
  return [...model.admitted].map(([nodeId, slot]) => rowFor(nodeId, slot));
}

type RegistryPropertyState = {
  registry: RevocableMachineRegistry;
  reloader: MachineRegistryReloader;
  model: FleetModel;
};

function copyFleetModel(model: FleetModel): FleetModel {
  return {
    admitted: new Map(model.admitted),
    revoked: new Set(model.revoked),
    expectedGeneration: new Map(model.expectedGeneration),
    previousSlot: new Map(model.previousSlot),
    snapshotGeneration: model.snapshotGeneration,
  };
}

async function applyRegistryOperation(
  state: RegistryPropertyState,
  operation: RegistryOperation,
): Promise<void> {
  const candidate = copyFleetModel(state.model);
  applyToModel(candidate, operation);
  const rows = operation.kind === "reload-fail"
    ? [...rowsOf(state.model), { nodeId: "node-c", credentialPath: ABSENT_CREDENTIAL_PATH }]
    : rowsOf(candidate);
  const outcome = await state.reloader.reload(rows);
  if (operation.kind === "reload-fail") {
    assert.equal(outcome.kind, "refused");
    return;
  }

  const readmitsRevoked = rows.some((row) => state.model.revoked.has(secretOf(row)));
  assert.equal(
    outcome.kind,
    readmitsRevoked ? "refused" : "applied",
    `unexpected ${outcome.kind} for ${JSON.stringify(operation)}`,
  );
  if (outcome.kind !== "applied") {
    return;
  }
  state.model.admitted.clear();
  for (const [nodeId, slot] of candidate.admitted) {
    state.model.admitted.set(nodeId, slot);
  }
  for (const secret of candidate.revoked) {
    state.model.revoked.add(secret);
  }
  commitToModel(state.model);
  assert.equal(
    outcome.generation,
    state.model.snapshotGeneration,
    "the reload reports the generation the model counted",
  );
}

function assertRegistryState(state: RegistryPropertyState): void {
  const admittedGenerations = state.registry.admittedGenerations();
  assert.equal(
    admittedGenerations.size,
    state.model.admitted.size,
    "one node id is admitted by at most one secret at a time",
  );
  for (const nodeId of NODE_IDS) {
    for (const slot of SECRET_SLOTS) {
      const secret = secretFor(nodeId, slot);
      const admission = state.registry.resolve(secret);
      const expectedKind = state.model.admitted.get(nodeId) === slot
        ? "admitted"
        : state.model.revoked.has(secret)
          ? "revoked"
          : "unknown";
      assert.equal(admission.kind, expectedKind, `${secret} resolved as ${admission.kind}`);
      if (admission.kind !== "admitted") {
        continue;
      }
      assert.equal(admission.nodeId, nodeId, "an admitted secret names its own machine");
      assert.equal(
        admission.credentialGeneration,
        state.model.expectedGeneration.get(nodeId),
        `${nodeId} carries the generation the model computed, not one read back`,
      );
      assert.equal(
        admittedGenerations.get(nodeId),
        state.model.expectedGeneration.get(nodeId),
        "and a leg fenced against this machine is fenced on that same generation",
      );
    }
  }
}

void test("over add, remove, rotate and refused reloads the registry admits exactly the current rows", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(operationArbitrary, { minLength: 1, maxLength: MAX_OPERATIONS_PER_RUN }),
      async (operations) => {
        const registry = new RevocableMachineRegistry();
        const effects: FleetReloadEffects = {
          removeMachine: () => undefined,
          closeRevokedLegs: () => undefined,
          addMachine: () => undefined,
        };
        const reloader = new MachineRegistryReloader({
          registry,
          store: new MemoryRevocationStore(),
          effects,
          readCredential,
          onDiagnostic: () => undefined,
        });
        const state: RegistryPropertyState = {
          registry,
          reloader,
          model: {
            admitted: new Map(),
            revoked: new Set(),
            expectedGeneration: new Map(),
            previousSlot: new Map(),
            snapshotGeneration: 0,
          },
        };

        for (const operation of operations) {
          await applyRegistryOperation(state, operation);
          assertRegistryState(state);
        }
      },
    ),
    { numRuns: PROPERTY_RUNS, seed: PROPERTY_SEED, includeErrorInReport: true },
  );
});

function secretOf(row: MachineRegistryRow): string {
  for (const nodeId of NODE_IDS) {
    for (const slot of SECRET_SLOTS) {
      if (row.credentialPath === credentialPathFor(nodeId, slot)) {
        return secretFor(nodeId, slot);
      }
    }
  }
  return "";
}
