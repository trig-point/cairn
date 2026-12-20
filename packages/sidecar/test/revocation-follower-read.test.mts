import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readRegistrySnapshot } from "@cairn/contract/fleet-revocation";
import { machineSecretHash } from "../src/connector-uplink/registry.ts";
import { DurableRevocationStore, RevocationStateLockedError } from "../src/connector-uplink/revocation-store.ts";

// The model relay follows this document while the sidecar holds the writer's lock (CAI-2409).
void test("a follower reads every commit while the writer holds its lock, and never needs the lock", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "cai2409-follower-"));
  const statePath = join(root, "state", "fleet-revocation.json");
  const lockPath = `${statePath}.lock`;
  const writer = new DurableRevocationStore({ statePath, lockPath });
  try {
    await writer.open();
    await assert.rejects(new DurableRevocationStore({ statePath, lockPath }).open(), RevocationStateLockedError);
    const admitted = { nodeId: "fleet-node", secretHash: machineSecretHash("fleet-secret-0123456789"), credentialGeneration: 1 };
    await writer.commit({ generation: 1, admitted: [admitted], revokedHashes: [] });
    assert.deepEqual(await readRegistrySnapshot(statePath), { kind: "present", snapshot: { generation: 1, admitted: [admitted], revokedHashes: [] } });
    await writer.commit({ generation: 2, admitted: [], revokedHashes: [admitted.secretHash] });
    const revoked = await readRegistrySnapshot(statePath);
    assert.equal(revoked.kind, "present");
    if (revoked.kind === "present") assert.deepEqual(revoked.snapshot, { generation: 2, admitted: [], revokedHashes: [admitted.secretHash] });
  } finally {
    await writer.close();
    await rm(root, { recursive: true, force: true });
  }
});
