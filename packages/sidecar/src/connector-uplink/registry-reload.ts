import { readFile } from "node:fs/promises";
import { validateMachineRegistry, type MachineRegistryCredentialRow, type ValidatedMachineRegistryRow } from "./registry-validation.ts";
import { INDETERMINATE_COMMIT_MARKER } from "./revocation-store.ts";
import { parseMachineCredential, type FleetNodeRole, type MachineCredential } from "@cairn/contract/fleet";
import {
  type AdmittedCredential,
  type RegistrySnapshot,
  type RevocableMachineRegistry,
  type RevocationStore,
} from "./registry.ts";

/** One machine as the config names it: an identity and the file holding that machine's secret. */
export type MachineRegistryRow = Readonly<{
  nodeId: string;
  credentialPath: string;
  role?: FleetNodeRole | undefined;
  crew?: string | undefined;
}>;

export type RegistryReloadStep = "registryRead" | "registryValidate" | "registryCommit";
export type RecordStep<TStep> = (step: TStep, milliseconds: number) => void;

/**
 * The live effects a validated registry performs. They run in one serialized phase after the store
 * commit, so an implementation may assume the committed snapshot is already the admitting one.
 */
export interface FleetReloadEffects {
  reconcileLaunches?(): void;
  /** Publishes the machine's absence, unsubscribes its feed, cancels its timers and pending reads. */
  removeMachine(nodeId: string, reason: string): void;
  /** Terminates every leg whose credential is not the generation its node is now admitted under. */
  closeRevokedLegs(admittedGenerations: ReadonlyMap<string, number>): void;
  /**
   * Registers the machine's feed source; the duplicate-id check lives on the other side of this,
   * as does the one identity that already has a feed, the sidecar's own daemon.
   */
  addMachine(nodeId: string): void;
}

export type MachineRegistryReloaderOptions = Readonly<{
  registry: RevocableMachineRegistry;
  store: RevocationStore;
  effects: FleetReloadEffects;
  readCredential: (credentialPath: string) => Promise<MachineCredential>;
  onDiagnostic: (message: string, error?: unknown) => void;
  onPublished?: () => Promise<void>;
  onIndeterminateCommit?: () => void;
  nameWritesAvailable?: () => boolean;
  /** Off until director and orchestrator nodes can be admitted (CAI-4953). */
  allowManagementRoles?: boolean;
}>;

/**
 * How a reload ended. `applied-with-failed-effects` exists because the snapshot is already
 * committed by the time an effect can fail: the revocation stands, so calling that outcome
 * `applied` would report a half-finished apply phase as a success (F2).
 */
export type FleetReloadOutcome =
  | Readonly<{
      kind: "applied";
      generation: number;
      added: readonly string[];
      removed: readonly string[];
      rotated: readonly string[];
    }>
  | Readonly<{
      kind: "applied-with-failed-effects";
      generation: number;
      added: readonly string[];
      removed: readonly string[];
      rotated: readonly string[];
      failures: readonly string[];
    }>
  | Readonly<{ kind: "refused"; reason: string; cause: "validation" | "commit" | "indeterminate" | "unavailable" }>;

/**
 * Why a credential file could not be used, and deliberately nothing more. A parser message quotes
 * the text it choked on, so an unquoted secret in the file would land in a log line (F3).
 */
type MachineCredentialFileFailure = "could not be read" | "is not a machine credential";

class MachineCredentialFileError extends Error {
  public constructor(credentialPath: string, failure: MachineCredentialFileFailure) {
    super(`the credential file at ${credentialPath} ${failure}`);
    this.name = "MachineCredentialFileError";
  }
}

/**
 * The default reader: one credential file, parsed by the contract's own parser, and never a word of
 * the file itself on the way out.
 */
export async function readMachineRegistryCredential(
  credentialPath: string,
): Promise<MachineCredential> {
  let fileText: string;
  try {
    fileText = await readFile(credentialPath, "utf8");
  } catch {
    throw new MachineCredentialFileError(credentialPath, "could not be read");
  }
  try {
    return parseMachineCredential(JSON.parse(fileText) as unknown);
  } catch {
    throw new MachineCredentialFileError(credentialPath, "is not a machine credential");
  }
}

/**
 * Loads a machine registry and makes it live, in the one order that keeps a partly-applied reload
 * unreachable (decision-162): validate the whole candidate with no live mutation, commit the
 * complete next snapshot, publish admission, and only then run the live effects. A refused
 * validation or a refused commit leaves admission, feeds, legs and observations exactly as they
 * were, and the reload reports failure.
 */
export class MachineRegistryReloader {
  private readonly options: MachineRegistryReloaderOptions;
  /** The tail of the reload chain, which is what makes a reload during a reload queue behind it. */
  private tail: Promise<unknown> = Promise.resolve();

  public constructor(options: MachineRegistryReloaderOptions) {
    this.options = options;
  }

  public reload(rows: readonly MachineRegistryRow[]): Promise<FleetReloadOutcome> {
    return this.reloadFrom(() => Promise.resolve(rows));
  }

  /**
   * The form the sidecar uses: resolving the rows is itself part of the reload, so a registry the
   * config layer cannot produce is a refused reload rather than a rejection nobody caught (F4).
   */
  public reloadFrom(
    resolveRows: () => Promise<readonly MachineRegistryRow[]>,
    settled?: (outcome: FleetReloadOutcome) => void | Promise<void>,
    published?: (generation: number) => void,
    recordStep?: RecordStep<RegistryReloadStep>,
  ): Promise<FleetReloadOutcome> {
    // Chained off the settled tail rather than off `tail` itself, so one reload's rejection cannot
    // reject the next caller's promise.
    return this.enqueue(async () => {
      let notified = false;
      const notify = async (outcome: FleetReloadOutcome): Promise<void> => {
        notified = true;
        try { await settled?.(outcome); }
        catch (error) { this.options.onDiagnostic("the reload notification failed", error); }
      };
      const outcome = await this.runReload(resolveRows, notify, published, recordStep);
      if (!notified) await notify(outcome);
      return outcome;
    });
  }

  public setMachineName(nodeId: string, generation: number, name: string, isDefault = false): Promise<boolean> {
    return this.enqueue(async () => {
      const previous = await this.readNameSnapshot();
      const member = previous.admitted.find(row => row.nodeId === nodeId && row.credentialGeneration === generation);
      if (member === undefined) throw new Error("Machine credential changed.");
      const { machineNameIsDefault, ...credential } = member;
      if (member.machineName === name && (machineNameIsDefault === true) === isDefault) return false;
      const renamed: AdmittedCredential = { ...credential, machineName: name, ...(isDefault ? { machineNameIsDefault: true } : {}) };
      const next = { ...previous, admitted: previous.admitted.map(row => row === member ? renamed : row) };
      await this.commit(next);
      return true;
    });
  }

  public setOperatorMachineName(
    nodeId: string, name: string, callerCurrent?: () => boolean,
  ): Promise<"saved" | "not-found" | "unauthorized"> {
    return this.enqueue(async () => {
      const previous = await this.readNameSnapshot();
      if (callerCurrent?.() === false) return "unauthorized";
      const member = previous.admitted.find(row => row.nodeId === nodeId);
      if (member === undefined) return "not-found";
      if (member.operatorMachineName !== name) {
        const next = { ...previous, admitted: previous.admitted.map(row => row === member ? { ...row, operatorMachineName: name } : row) };
        await this.commit(next);
      }
      return "saved";
    });
  }

  private readNameSnapshot(): Promise<RegistrySnapshot> {
    // An indeterminate commit can advance the file before the registry publishes it.
    if (this.options.nameWritesAvailable?.() === false) throw new Error("Fleet registry is unavailable.");
    return this.options.store.read();
  }

  private enqueue<Result>(action: () => Promise<Result>): Promise<Result> {
    const run = this.tail.then(action);
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  private async runReload(
    resolveRows: () => Promise<readonly MachineRegistryRow[]>,
    settled: (outcome: FleetReloadOutcome) => Promise<void>,
    published: ((generation: number) => void) | undefined,
    recordStep: RecordStep<RegistryReloadStep> | undefined,
  ): Promise<FleetReloadOutcome> {
    let rows: readonly MachineRegistryRow[];
    try {
      rows = await resolveRows();
    } catch (error: unknown) {
      return this.refuse(`the fleet registry could not be resolved: ${describeFailure(error)}`, "validation");
    }
    const previous = await this.readPreviousSnapshot(recordStep);
    if (previous === undefined) {
      return this.refuse("the revocation store could not be read", "unavailable");
    }
    const validationStarted = performance.now();
    const validated = await this.validate(rows, previous);
    recordStep?.("registryValidate", performance.now() - validationStarted);
    if (typeof validated === "string") {
      return this.refuse(validated, "validation");
    }
    const next = nextSnapshot(previous, validated);
    try {
      await this.commit(next, recordStep);
    } catch (error: unknown) {
      const failure = describeFailure(error);
      return this.refuse(
        `the revocation store refused the commit: ${failure}`,
        failure.includes(INDETERMINATE_COMMIT_MARKER) ? "indeterminate" : "commit",
      );
    }
    // A redial may see the revoked snapshot as soon as publication yields.
    published?.(next.generation);
    const failures: string[] = [];
    this.runEffect(failures, "launch reconciliation", () => this.options.effects.reconcileLaunches?.());
    await this.options.onPublished?.();
    const change = describeChange(previous, next);
    const applied = {
      generation: next.generation,
      added: change.added,
      removed: change.removed,
      rotated: change.rotated,
    } as const;
    await settled({ kind: "applied", ...applied });
    this.applyEffects(change, failures);
    if (failures.length === 0) {
      return { kind: "applied", ...applied };
    }
    this.options.onDiagnostic(
      `the fleet registry reload applied generation ${next.generation} with ${failures.length} failed effect(s): ${failures.join("; ")}`,
    );
    return { kind: "applied-with-failed-effects", ...applied, failures };
  }

  private async commit(next: RegistrySnapshot, recordStep?: RecordStep<RegistryReloadStep>): Promise<void> {
    const started = performance.now();
    try {
      await this.options.store.commit(next);
    } catch (error: unknown) {
      if (describeFailure(error).includes(INDETERMINATE_COMMIT_MARKER)) this.options.onIndeterminateCommit?.();
      throw error;
    } finally { recordStep?.("registryCommit", performance.now() - started); }
    this.options.registry.applySnapshot(next);
  }

  private async readPreviousSnapshot(recordStep: RecordStep<RegistryReloadStep> | undefined): Promise<RegistrySnapshot | undefined> {
    const started = performance.now();
    try {
      try { return await this.options.store.read(); }
      finally { recordStep?.("registryRead", performance.now() - started); }
    } catch (error: unknown) {
      this.options.onDiagnostic("the revocation store could not be read", error);
      return undefined;
    }
  }

  /** The reason the reload was refused, or the rows that passed every check. */
  private async validate(
    rows: readonly MachineRegistryRow[],
    previous: RegistrySnapshot,
  ): Promise<string | readonly ValidatedMachineRegistryRow[]> {
    const credentialRows: MachineRegistryCredentialRow[] = [];
    for (const row of rows) {
      let credential: MachineCredential;
      try {
        credential = await this.options.readCredential(row.credentialPath);
      } catch (error: unknown) {
        return `fleet row ${row.nodeId} ${describeCredentialFailure(error, row.credentialPath)}`;
      }
      credentialRows.push({ nodeId: row.nodeId, credential, role: row.role, crew: row.crew });
    }
    const validated = validateMachineRegistry(credentialRows, previous, { allowManagementRoles: this.options.allowManagementRoles ?? false });
    return typeof validated === "string" ? validated : bindingRefusal(validated, previous) ?? validated;
  }

  /**
   * Every effect is isolated: one machine's feed refusing to let go must not leave the machines
   * after it holding a credential the store has already revoked.
   */
  private applyEffects(change: RegistryChange, failures: string[]): void {
    for (const nodeId of change.removed) {
      this.runEffect(failures, `the removal of machine ${nodeId}`, () => {
        this.options.effects.removeMachine(nodeId, "the machine was removed from the registry");
      });
    }
    this.runEffect(failures, "the close of every revoked leg", () => {
      this.options.effects.closeRevokedLegs(change.admittedGenerations);
    });
    for (const nodeId of change.added) {
      this.runEffect(failures, `the addition of machine ${nodeId}`, () => {
        this.options.effects.addMachine(nodeId);
      });
    }
  }

  private runEffect(failures: string[], description: string, effect: () => void): void {
    try {
      effect();
    } catch (error: unknown) {
      failures.push(`${description}: ${describeFailure(error)}`);
      this.options.onDiagnostic(`${description} threw while the registry was being applied`, error);
    }
  }

  private refuse(
    reason: string,
    cause: "validation" | "commit" | "indeterminate" | "unavailable",
  ): FleetReloadOutcome {
    this.options.onDiagnostic(`the fleet registry reload was refused: ${reason}`);
    return { kind: "refused", reason, cause };
  }
}

type RegistryChange = Readonly<{
  added: readonly string[];
  removed: readonly string[];
  rotated: readonly string[];
  admittedGenerations: ReadonlyMap<string, number>;
}>;

function describeFailure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A credential file's own failure carries the path and the class of failure; anything else is an
 * injected reader's error, which is named by class only in case its message quotes the file.
 */
function describeCredentialFailure(error: unknown, credentialPath: string): string {
  if (error instanceof MachineCredentialFileError) {
    return error.message;
  }
  return `could not use the credential file at ${credentialPath}`;
}

/** A role or crew is bound to the secret it was admitted with, so changing either takes a new secret. */
function bindingRefusal(rows: readonly ValidatedMachineRegistryRow[], previous: RegistrySnapshot): string | undefined {
  const previousByHash = new Map(previous.admitted.map((credential) => [credential.secretHash, credential]));
  for (const row of rows) {
    const admitted = previousByHash.get(row.secretHash);
    if (admitted !== undefined && ((admitted.role ?? "member") !== (row.role ?? "member") || admitted.crew !== row.crew)) {
      return `fleet row ${row.nodeId} changes role or crew without a new secret`;
    }
  }
  return undefined;
}

/**
 * The whole next document. A credential carried over unchanged keeps its generation, so only a
 * secret that is new to its node id advances one, and every secret this document drops joins the
 * revoked set for good.
 */
function nextSnapshot(
  previous: RegistrySnapshot,
  rows: readonly ValidatedMachineRegistryRow[],
): RegistrySnapshot {
  const generation = previous.generation + 1;
  const previousByHash = new Map(
    previous.admitted.map((credential) => [credential.secretHash, credential]),
  );
  const previousByNode = new Map(previous.admitted.map(row => [row.nodeId, row]));
  const admitted: AdmittedCredential[] = rows.map((row) => {
    // Looked up by secret hash alone: validate already refuses a row presenting a secret another
    // machine is admitted under, so a carried credential always names this row's own node id.
    const carried = previousByHash.get(row.secretHash);
    const { machineName, machineNameIsDefault, operatorMachineName } = previousByNode.get(row.nodeId) ?? {};
    return {
      ...(machineName === undefined ? {} : { machineName }),
      ...(machineNameIsDefault === true ? { machineNameIsDefault: true } : {}),
      ...(operatorMachineName === undefined ? {} : { operatorMachineName }),
      nodeId: row.nodeId,
      secretHash: row.secretHash,
      ...(row.role === undefined ? {} : { role: row.role }),
      ...(row.crew === undefined ? {} : { crew: row.crew }),
      credentialGeneration: carried === undefined ? generation : carried.credentialGeneration,
    };
  });
  const admittedHashes = new Set(admitted.map((credential) => credential.secretHash));
  const revokedHashes = [...previous.revokedHashes];
  for (const credential of previous.admitted) {
    if (!admittedHashes.has(credential.secretHash) && !revokedHashes.includes(credential.secretHash)) {
      revokedHashes.push(credential.secretHash);
    }
  }
  return { generation, admitted, revokedHashes };
}

function describeChange(previous: RegistrySnapshot, next: RegistrySnapshot): RegistryChange {
  const previousGenerations = generationsByNodeId(previous);
  const admittedGenerations = generationsByNodeId(next);
  const added: string[] = [];
  const rotated: string[] = [];
  for (const [nodeId, generation] of admittedGenerations) {
    const before = previousGenerations.get(nodeId);
    if (before === undefined) {
      added.push(nodeId);
      continue;
    }
    if (before !== generation) {
      rotated.push(nodeId);
    }
  }
  const removed = [...previousGenerations.keys()].filter(
    (nodeId) => !admittedGenerations.has(nodeId),
  );
  return { added, removed, rotated, admittedGenerations };
}

function generationsByNodeId(snapshot: RegistrySnapshot): ReadonlyMap<string, number> {
  return new Map(
    snapshot.admitted.map((credential) => [credential.nodeId, credential.credentialGeneration]),
  );
}
