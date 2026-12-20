import { timingSafeEqual } from "node:crypto";
import { machineSecretHash, type RegistrySnapshot } from "@cairn/contract/fleet-revocation";
import type { MachineCredential } from "@cairn/contract/fleet";

/**
 * What the door learned about a presented secret. Revoked and unknown are kept apart because they
 * are answered differently: a revoked machine is told so, and a stranger is told only that it was
 * refused.
 */
export type MachineAdmission =
  | Readonly<{ kind: "admitted"; nodeId: string; credentialGeneration: number }>
  | Readonly<{ kind: "revoked" }>
  | Readonly<{ kind: "unknown" }>
  | Readonly<{ kind: "unavailable" }>;

export interface MachineCredentialVerifier {
  availability(): "available" | "unavailable";
  resolve(secret: string): MachineAdmission;
  resolveHash(secretHash: string): MachineAdmission;
}

export type { AdmittedCredential, RegistrySnapshot } from "@cairn/contract/fleet-revocation";

/**
 * Where revocation memory lives. The reload commits the complete next snapshot here before any live
 * effect runs, so a store that refuses the commit leaves admission, feeds and legs untouched.
 */
export interface RevocationStore {
  read(): Promise<RegistrySnapshot>;
  commit(snapshot: RegistrySnapshot): Promise<void>;
}

export function emptyRegistrySnapshot(): RegistrySnapshot {
  return { generation: 0, admitted: [], revokedHashes: [] };
}

export { machineSecretHash };

/**
 * Constant-time so a rejected dial leaks no information about how much of a digest matched. Both
 * sides are hex of a fixed width, so a length difference is a different algorithm, not a near miss.
 */
function digestsEqual(expected: string, presented: string): boolean {
  const expectedBytes = Buffer.from(expected, "utf8");
  const presentedBytes = Buffer.from(presented, "utf8");
  return (
    expectedBytes.byteLength === presentedBytes.byteLength
    && timingSafeEqual(expectedBytes, presentedBytes)
  );
}

/**
 * A fixed set of rows with no revocation, which is what a test or a smoke wants when the registry
 * is not the thing under test. The revocable registry below is what the sidecar composes.
 */
export class StaticMachineRegistry implements MachineCredentialVerifier {
  private readonly machines: readonly MachineCredential[];

  public constructor(machines: readonly MachineCredential[]) {
    this.machines = machines;
  }

  public availability(): "available" {
    return "available";
  }

  public resolve(secret: string): MachineAdmission {
    return this.resolveHash(machineSecretHash(secret));
  }

  public resolveHash(presented: string): MachineAdmission {
    for (const machine of this.machines) {
      if (digestsEqual(machineSecretHash(machine.secret), presented)) {
        return { kind: "admitted", nodeId: machine.nodeId, credentialGeneration: 0 };
      }
    }
    return { kind: "unknown" };
  }
}

/**
 * The registry the sidecar admits dials against. It holds one committed snapshot and nothing else:
 * every change arrives as a whole snapshot, so there is no window where half a reload is live.
 */
export class RevocableMachineRegistry implements MachineCredentialVerifier {
  private current: RegistrySnapshot;

  public constructor(snapshot: RegistrySnapshot = emptyRegistrySnapshot()) {
    this.current = snapshot;
  }

  public get snapshot(): RegistrySnapshot {
    return this.current;
  }

  public applySnapshot(snapshot: RegistrySnapshot): void {
    this.current = snapshot;
  }

  /**
   * Admitted is searched first: a machine re-added with a new secret has its old secret in the
   * revoked set, so both halves name the same node and only the admitted answer is current.
   */
  public availability(): "available" {
    return "available";
  }

  public resolve(secret: string): MachineAdmission {
    return this.resolveHash(machineSecretHash(secret));
  }

  public resolveHash(presented: string): MachineAdmission {
    for (const credential of this.current.admitted) {
      if (digestsEqual(credential.secretHash, presented)) {
        return {
          kind: "admitted",
          nodeId: credential.nodeId,
          credentialGeneration: credential.credentialGeneration,
        };
      }
    }
    for (const revokedHash of this.current.revokedHashes) {
      if (digestsEqual(revokedHash, presented)) {
        return { kind: "revoked" };
      }
    }
    return { kind: "unknown" };
  }

  /** The generation each node id is currently admitted under, which is what fences a live leg. */
  public admittedGenerations(): ReadonlyMap<string, number> {
    const generations = new Map<string, number>();
    for (const credential of this.current.admitted) {
      generations.set(credential.nodeId, credential.credentialGeneration);
    }
    return generations;
  }
}

/**
 * Revocation memory for the sidecar's lifetime. A restart forgets it, which is why CAI-1672 replaces
 * this class and nothing else: the commit-before-publish ordering around it is already fixed.
 */
export class MemoryRevocationStore implements RevocationStore {
  private snapshot: RegistrySnapshot = emptyRegistrySnapshot();

  public read(): Promise<RegistrySnapshot> {
    return Promise.resolve(this.snapshot);
  }

  public commit(snapshot: RegistrySnapshot): Promise<void> {
    this.snapshot = snapshot;
    return Promise.resolve();
  }
}
