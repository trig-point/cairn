import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { machineSecretHash, type RegistrySnapshot } from "../src/connector-uplink/registry.ts";
import {
  DurableRevocationStore,
  createNodeRevocationStateFilesystem,
  parseRevocationDocument,
  type NodeRevocationStateFilesystemOptions,
} from "../src/connector-uplink/revocation-store.ts";

type RenameCall = Readonly<{ from: string; to: string }>;

type SteppedClock = Readonly<{
  wait: (milliseconds: number) => Promise<void>;
  /** Resolves with the requested delay once the store asks to wait, without unblocking it. */
  nextWait: () => Promise<number>;
  step: () => void;
  requested: () => readonly number[];
}>;

function steppedClock(): SteppedClock {
  const requested: number[] = [];
  const pendingSteps: (() => void)[] = [];
  let waitListener: ((milliseconds: number) => void) | undefined;
  return {
    wait: (milliseconds) => {
      requested.push(milliseconds);
      const stepped = new Promise<void>((resolve) => pendingSteps.push(resolve));
      waitListener?.(milliseconds);
      waitListener = undefined;
      return stepped;
    },
    nextWait: () => new Promise<number>((resolve) => {
      waitListener = resolve;
    }),
    step: () => {
      const release = pendingSteps.shift();
      assert.ok(release !== undefined, "the store was not waiting");
      release();
    },
    requested: () => [...requested],
  };
}

function refusal(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: operation refused, rename`), { code });
}

/** Refuses the first `refusals.length` renames with those errors, then renames for real. */
function renameRefusing(refusals: readonly NodeJS.ErrnoException[]): Readonly<{
  renameFile: (from: string, to: string) => Promise<void>;
  calls: RenameCall[];
}> {
  const calls: RenameCall[] = [];
  return {
    renameFile: async (from, to) => {
      calls.push({ from, to });
      const failure = refusals[calls.length - 1];
      if (failure !== undefined) {
        throw failure;
      }
      await rename(from, to);
    },
    calls,
  };
}

function snapshotOf(generation: number): RegistrySnapshot {
  return {
    generation,
    admitted: [{ nodeId: "machine-a", secretHash: machineSecretHash("machine-a-secret-value-here"), credentialGeneration: generation }],
    revokedHashes: [machineSecretHash("machine-b-secret-value-here")],
  };
}

async function withStore(
  options: NodeRevocationStateFilesystemOptions,
  body: (store: DurableRevocationStore, statePath: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cai2781-rename-"));
  const statePath = join(root, "state", "fleet-revocation.json");
  const store = new DurableRevocationStore({
    statePath,
    lockPath: `${statePath}.lock`,
    filesystem: createNodeRevocationStateFilesystem(options),
  });
  try {
    await body(store, statePath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function liveSnapshot(statePath: string): Promise<RegistrySnapshot> {
  return parseRevocationDocument(await readFile(statePath, "utf8"));
}

void test("on win32 a commit rename refused twice with EPERM, then accepted, publishes the snapshot", async () => {
  const clock = steppedClock();
  const renames = renameRefusing([refusal("EPERM"), refusal("EPERM")]);
  await withStore({ platform: "win32", renameFile: renames.renameFile, wait: clock.wait }, async (store, statePath) => {
    const firstWait = clock.nextWait();
    const committed = store.commit(snapshotOf(3));
    assert.equal(await Promise.race([firstWait, committed.then(() => "committed without a retry")]), 50);
    assert.equal(renames.calls.length, 1, "no second attempt before the clock steps");
    const secondWait = clock.nextWait();
    clock.step();
    assert.equal(await secondWait, 100);
    assert.equal(renames.calls.length, 2, "no third attempt before the clock steps");
    clock.step();
    await committed;
    assert.equal(renames.calls.length, 3);
    assert.deepEqual(renames.calls[2], { from: `${statePath}.next`, to: statePath });
    assert.deepEqual(await liveSnapshot(statePath), snapshotOf(3));
    assert.deepEqual(await store.read(), snapshotOf(3));
  });
});
