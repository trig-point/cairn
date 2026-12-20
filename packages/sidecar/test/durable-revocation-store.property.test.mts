import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import fc from "fast-check";
import type { MachineCredential } from "@cairn/contract/fleet";
import {
  MemoryRevocationStore,
  RevocableMachineRegistry,
  type MachineAdmission,
  type RevocationStore,
} from "../src/connector-uplink/registry.ts";
import { DurableRevocationStore } from "../src/connector-uplink/revocation-store.ts";
import {
  MachineRegistryReloader,
  type FleetReloadEffects,
  type MachineRegistryRow,
} from "../src/connector-uplink/registry-reload.ts";

/** Deterministic runs, so a red control and its green exercise the same schedules. */
const PROPERTY_SEED = 1_672;
const PROPERTY_RUNS = 20;
const MAX_OPERATIONS_PER_RUN = 10;

const NODE_IDS = ["node-a", "node-b", "node-c"] as const;
const SECRET_SLOTS = [0, 1] as const;

type NodeId = (typeof NODE_IDS)[number];
type SecretSlot = (typeof SECRET_SLOTS)[number];

/**
 * `restart` is the operation this property exists for: the durable side drops every object it holds
 * and reopens from the file, while the memory side simply carries on. Agreement across it is the
 * claim that the document, not the process, is where revocation lives.
 */
type RegistryOperation =
  | Readonly<{ kind: "admit"; nodeId: NodeId; slot: SecretSlot }>
  | Readonly<{ kind: "remove"; nodeId: NodeId }>
  | Readonly<{ kind: "reload-fail" }>
  | Readonly<{ kind: "restart" }>;

function secretFor(nodeId: NodeId, slot: SecretSlot): string {
  return `${nodeId}-secret-slot-${slot}-padding`;
}

function credentialPathFor(nodeId: NodeId, slot: SecretSlot): string {
  return `/credentials/${nodeId}-${slot}.json`;
}

const ABSENT_CREDENTIAL_PATH = "/credentials/absent.json";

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

const inertEffects: FleetReloadEffects = {
  removeMachine: () => undefined,
  closeRevokedLegs: () => undefined,
  addMachine: () => undefined,
};

/** One side of the comparison: a registry plus whichever store backs it, rebuildable on a restart. */
type RegistrySide = Readonly<{
  reload: (rows: readonly MachineRegistryRow[]) => Promise<void>;
  resolve: (secret: string) => MachineAdmission;
  restart: () => Promise<void>;
}>;

function sideBackedBy(makeStore: () => RevocationStore, storeSurvivesRestart: boolean): RegistrySide {
  let store = makeStore();
  let registry = new RevocableMachineRegistry();
  let reloader = buildReloader(registry, store);
  return {
    reload: async (rows) => {
      await reloader.reload(rows);
    },
    resolve: (secret) => registry.resolve(secret),
    restart: async () => {
      // A restart discards the registry either way. Only a durable store keeps the document, and
      // the reconciliation that follows is a reload of whatever rows are configured now.
      if (!storeSurvivesRestart) {
        store = makeStore();
      }
      registry = new RevocableMachineRegistry();
      reloader = buildReloader(registry, store);
      await Promise.resolve();
    },
  };
}

function buildReloader(
  registry: RevocableMachineRegistry,
  store: RevocationStore,
): MachineRegistryReloader {
  return new MachineRegistryReloader({
    registry,
    store,
    effects: inertEffects,
    readCredential,
    onDiagnostic: () => undefined,
  });
}

const operationArbitrary = fc.oneof(
  fc.record({
    kind: fc.constant("admit" as const),
    nodeId: fc.constantFrom(...NODE_IDS),
    slot: fc.constantFrom(...SECRET_SLOTS),
  }),
  fc.record({ kind: fc.constant("remove" as const), nodeId: fc.constantFrom(...NODE_IDS) }),
  fc.record({ kind: fc.constant("reload-fail" as const) }),
  fc.record({ kind: fc.constant("restart" as const) }),
);

/** The configured rows after an operation, which both sides then reload from identically. */
function applyOperation(
  rows: Map<NodeId, SecretSlot>,
  operation: RegistryOperation,
): readonly MachineRegistryRow[] | "reload-fail" | "restart" {
  if (operation.kind === "restart") {
    return "restart";
  }
  if (operation.kind === "reload-fail") {
    return "reload-fail";
  }
  if (operation.kind === "remove") {
    rows.delete(operation.nodeId);
  } else {
    rows.set(operation.nodeId, operation.slot);
  }
  return [...rows.entries()].map(([nodeId, slot]) => ({
    nodeId,
    credentialPath: credentialPathFor(nodeId, slot),
  }));
}

void test("the durable registry answers every secret exactly as the in-memory model does", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-revocation-property-"));
  try {
    let runIndex = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(operationArbitrary, { minLength: 1, maxLength: MAX_OPERATIONS_PER_RUN }),
        async (operations: readonly RegistryOperation[]) => {
          runIndex += 1;
          const statePath = join(root, `run-${runIndex}`, "fleet-revocation.json");
          const durable = sideBackedBy(
            () => new DurableRevocationStore({ statePath, lockPath: `${statePath}.lock` }),
            true,
          );
          const model = sideBackedBy(() => new MemoryRevocationStore(), true);
          const rows = new Map<NodeId, SecretSlot>();

          for (const operation of operations) {
            const next = applyOperation(rows, operation);
            if (next === "restart") {
              await durable.restart();
              await model.restart();
              // Startup reconciliation: both sides reload the rows that are configured now.
              const configured = [...rows.entries()].map(([nodeId, slot]) => ({
                nodeId,
                credentialPath: credentialPathFor(nodeId, slot),
              }));
              await durable.reload(configured);
              await model.reload(configured);
              continue;
            }
            const reloaded = next === "reload-fail"
              ? [{ nodeId: NODE_IDS[0], credentialPath: ABSENT_CREDENTIAL_PATH }]
              : next;
            await durable.reload(reloaded);
            await model.reload(reloaded);
          }

          for (const nodeId of NODE_IDS) {
            for (const slot of SECRET_SLOTS) {
              const secret = secretFor(nodeId, slot);
              assert.deepEqual(
                durable.resolve(secret),
                model.resolve(secret),
                `durable and model disagree on ${nodeId} slot ${slot}`,
              );
            }
          }
          assert.deepEqual(durable.resolve("a secret no row ever held"), { kind: "unknown" });
        },
      ),
      { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
