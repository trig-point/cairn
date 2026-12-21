import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { MachineCredential } from "@cairn/contract/fleet";
import { PendingJoinStore } from "../src/connector-uplink/pending-joins.ts";
import {
  MemoryRevocationStore,
  RevocableMachineRegistry,
  machineSecretHash,
  type RegistrySnapshot,
  type RevocationStore,
} from "../src/connector-uplink/registry.ts";
import {
  MachineRegistryReloader,
  readMachineRegistryCredential,
  type FleetReloadEffects,
  type MachineRegistryRow,
} from "../src/connector-uplink/registry-reload.ts";
import { TEST_HANG_CEILING_MILLISECONDS, withTestDeadline as awaitWithDeadline } from "./helpers.mts";
const A_SECRET = "node-a-secret-value-here";
const B_SECRET = "node-b-secret-value-here";
const B_SECOND_SECRET = "node-b-second-secret-here";

type RecordedEffect =
  | Readonly<{ kind: "removed"; nodeId: string }>
  | Readonly<{ kind: "closed"; generations: readonly (readonly [string, number])[] }>
  | Readonly<{ kind: "added"; nodeId: string }>;

/** The live effects as a list, so a test can assert the order the apply phase ran them in. */
function recordingEffects(): Readonly<{
  effects: FleetReloadEffects;
  recorded: RecordedEffect[];
}> {
  const recorded: RecordedEffect[] = [];
  return {
    recorded,
    effects: {
      removeMachine: (nodeId) => {
        recorded.push({ kind: "removed", nodeId });
      },
      closeRevokedLegs: (admittedGenerations) => {
        recorded.push({ kind: "closed", generations: [...admittedGenerations].sort() });
      },
      addMachine: (nodeId) => {
        recorded.push({ kind: "added", nodeId });
      },
    },
  };
}

function credentialWorld(
  credentials: Readonly<Record<string, MachineCredential>>,
): (credentialPath: string) => Promise<MachineCredential> {
  return (credentialPath) => {
    const credential = credentials[credentialPath];
    if (credential === undefined) {
      return Promise.reject(new Error(`no credential file at ${credentialPath}`));
    }
    return Promise.resolve(credential);
  };
}

function reloaderFor(
  options: Readonly<{
    credentials: Readonly<Record<string, MachineCredential>>;
    registry?: RevocableMachineRegistry;
    store?: RevocationStore;
    effects?: FleetReloadEffects;
    diagnostics?: string[];
    allowManagementRoles?: boolean;
  }>,
): MachineRegistryReloader {
  const diagnostics = options.diagnostics ?? [];
  return new MachineRegistryReloader({
    registry: options.registry ?? new RevocableMachineRegistry(),
    store: options.store ?? new MemoryRevocationStore(),
    effects: options.effects ?? recordingEffects().effects,
    readCredential: credentialWorld(options.credentials),
    onDiagnostic: (message) => {
      diagnostics.push(message);
    },
    ...(options.allowManagementRoles === undefined ? {} : { allowManagementRoles: options.allowManagementRoles }),
  });
}

const A_ROW: MachineRegistryRow = { nodeId: "node-a", credentialPath: "/credentials/a.json" };
const B_ROW: MachineRegistryRow = { nodeId: "node-b", credentialPath: "/credentials/b.json" };

const TWO_MACHINE_CREDENTIALS = {
  "/credentials/a.json": { nodeId: "node-a", secret: A_SECRET },
  "/credentials/b.json": { nodeId: "node-b", secret: B_SECRET },
} as const;

for (const role of ["director", "orchestrator"] as const) {
  void test(`a row with role ${role} is refused while management roles are off and admitted with its crew when they are on`, async () => {
    const row: MachineRegistryRow = { ...B_ROW, role, crew: "ops" };
    const offStore = new MemoryRevocationStore();
    const before = await offStore.read();
    const refused = await reloaderFor({ credentials: TWO_MACHINE_CREDENTIALS, store: offStore }).reload([A_ROW, row]);
    assert.deepEqual(refused, { kind: "refused", cause: "validation", reason: `fleet row node-b has role ${role}, which is turned off` });
    assert.deepEqual(await offStore.read(), before);

    const onStore = new MemoryRevocationStore();
    const applied = await reloaderFor({ credentials: TWO_MACHINE_CREDENTIALS, store: onStore, allowManagementRoles: true }).reload([A_ROW, row]);
    assert.equal(applied.kind, "applied");
    assert.deepEqual((await onStore.read()).admitted.map(({ nodeId, role: stored, crew }) => ({ nodeId, stored, crew })), [
      { nodeId: "node-a", stored: undefined, crew: undefined },
      { nodeId: "node-b", stored: role, crew: "ops" },
    ]);
  });
}

void test("a role or crew change requires revoke, reprovision and approval", async () => {
  const store = new MemoryRevocationStore();
  const freshRow = { nodeId: "node-b", credentialPath: "/fresh-credentials/b.json", role: "member" } as const;
  const credentials = { ...TWO_MACHINE_CREDENTIALS, [freshRow.credentialPath]: { nodeId: "node-b", secret: B_SECOND_SECRET } };
  const registry = new RevocableMachineRegistry();
  const reloader = reloaderFor({ credentials, registry, store, allowManagementRoles: true });
  assert.equal((await reloader.reload([A_ROW, { ...B_ROW, role: "director", crew: "ops" }])).kind, "applied");
  const admitted = await store.read();
  for (const [label, changed] of [
    ["a new role", { ...B_ROW, role: "orchestrator", crew: "ops" }],
    ["a new crew", { ...B_ROW, role: "director", crew: "build" }],
    ["back to member", B_ROW],
  ] as const) {
    assert.deepEqual(await reloader.reload([A_ROW, changed]),
      { kind: "refused", cause: "validation", reason: "fleet row node-b must be revoked before changing role or crew" }, label);
    assert.deepEqual(await store.read(), admitted, label);
  }
  assert.deepEqual(await reloader.reload([A_ROW, freshRow]),
    { kind: "refused", cause: "validation", reason: "fleet row node-b must be revoked before changing role or crew" });
  assert.deepEqual(await store.read(), admitted);
  assert.equal((await reloader.reload([A_ROW])).kind, "applied");
  const join = new PendingJoinStore(registry, undefined, undefined, async (request) => {
    assert.equal(request.nodeId, freshRow.nodeId);
    assert.equal((await reloader.reload([A_ROW, freshRow])).kind, "applied");
    return { status: "admitted" };
  });
  const frame = { type: "connector.join", protocolVersion: 29, nodeId: "node-b", machineName: "Node B", os: "linux" } as const;
  const oldHash = machineSecretHash(B_SECRET);
  const freshHash = machineSecretHash(B_SECOND_SECRET);
  assert.deepEqual(await join.submit(oldHash, frame), { kind: "join-refused" });
  const request = await join.submit(freshHash, frame);
  assert.equal(request.kind, "pending");
  assert.equal(registry.resolveHash(freshHash).kind, "unknown");
  assert.ok("request" in request);
  assert.deepEqual(await join.answer(request.request.requestId, "approve"), { status: "approved" });
  assert.equal((await join.submit(freshHash, frame)).kind, "approved");
  await join.admit(request.request.requestId, B_SECOND_SECRET);
  const fresh = (await store.read()).admitted.find(({ nodeId }) => nodeId === frame.nodeId);
  assert.deepEqual(fresh, { nodeId: frame.nodeId, secretHash: freshHash, credentialGeneration: admitted.generation + 2 });
  assert.equal(registry.resolveHash(oldHash).kind, "revoked");
});

void test("A queued rename refuses a host credential revoked by the preceding reload", async () => {
  const registry = new RevocableMachineRegistry();
  const store = new MemoryRevocationStore();
  const reloader = reloaderFor({ credentials: TWO_MACHINE_CREDENTIALS, registry, store });
  assert.equal((await reloader.reload([A_ROW, B_ROW])).kind, "applied");
  const hostCurrent = () => registry.resolve(A_SECRET).kind === "admitted";
  const reload = reloader.reload([B_ROW]);
  assert.equal(hostCurrent(), true);
  const rename = reloader.setOperatorMachineName(B_ROW.nodeId, "Workshop", hostCurrent);
  assert.equal((await reload).kind, "applied");
  assert.equal(await rename, "unauthorized");
  assert.equal((await store.read()).admitted.find(member => member.nodeId === B_ROW.nodeId)?.operatorMachineName, undefined);
});

void test("two rows admit both machines and register both feed sources", async () => {
  const registry = new RevocableMachineRegistry();
  const world = recordingEffects();
  const reloader = reloaderFor({
    credentials: TWO_MACHINE_CREDENTIALS,
    registry,
    effects: world.effects,
  });

  const outcome = await awaitWithDeadline(
    reloader.reload([A_ROW, B_ROW]),
    "two-machine initial reload",
    TEST_HANG_CEILING_MILLISECONDS,
  );

  assert.deepEqual(outcome, {
    kind: "applied",
    generation: 1,
    added: ["node-a", "node-b"],
    removed: [],
    rotated: [],
  });
  assert.equal(registry.resolve(A_SECRET).kind, "admitted");
  assert.equal(registry.resolve(B_SECRET).kind, "admitted");
  assert.deepEqual(world.recorded, [
    { kind: "closed", generations: [["node-a", 1], ["node-b", 1]] },
    { kind: "added", nodeId: "node-a" },
    { kind: "added", nodeId: "node-b" },
  ]);
});

void test("Fleet reload preserves shared display names and credential generations", async () => {
  const registry = new RevocableMachineRegistry();
  const store = new MemoryRevocationStore();
  const reloader = reloaderFor({ credentials: TWO_MACHINE_CREDENTIALS, registry, store });
  await reloader.reload([A_ROW, B_ROW]);
  await Promise.all([A_ROW, B_ROW].map(row => reloader.setMachineName(row.nodeId, 1, "Shared Name")));
  assert.equal((await store.read()).generation, 1);
  assert.equal((await reloader.reload([A_ROW, B_ROW])).kind, "applied");
  assert.deepEqual((await store.read()).admitted.map(({ nodeId, credentialGeneration, machineName }) => [nodeId, credentialGeneration, machineName]),
    [[A_ROW.nodeId, 1, "Shared Name"], [B_ROW.nodeId, 1, "Shared Name"]]);
});

void test("removing a row revokes its secret and runs the removal effects in order", async () => {
  const registry = new RevocableMachineRegistry();
  const store = new MemoryRevocationStore();
  const world = recordingEffects();
  const reloader = reloaderFor({
    credentials: TWO_MACHINE_CREDENTIALS,
    registry,
    store,
    effects: world.effects,
  });
  await awaitWithDeadline(
    reloader.reload([A_ROW, B_ROW]),
    "removal test initial reload",
    TEST_HANG_CEILING_MILLISECONDS,
  );
  world.recorded.length = 0;

  const outcome = await awaitWithDeadline(
    reloader.reload([A_ROW]),
    "removal test second reload",
    TEST_HANG_CEILING_MILLISECONDS,
  );

  assert.deepEqual(outcome, {
    kind: "applied",
    generation: 2,
    added: [],
    removed: ["node-b"],
    rotated: [],
  });
  assert.deepEqual(registry.resolve(B_SECRET), { kind: "revoked" });
  assert.equal(registry.resolve(A_SECRET).kind, "admitted");
  assert.deepEqual(world.recorded, [
    { kind: "removed", nodeId: "node-b" },
    { kind: "closed", generations: [["node-a", 1]] },
  ]);
  const snapshotAfterRemoval = await awaitWithDeadline(
    store.read(),
    "removal test revoked snapshot read",
    TEST_HANG_CEILING_MILLISECONDS,
  );
  assert.deepEqual(snapshotAfterRemoval.revokedHashes, [machineSecretHash(B_SECRET)]);
});

void test("a rotated row admits the new secret, revokes the old one and leaves the feed alone", async () => {
  const registry = new RevocableMachineRegistry();
  const world = recordingEffects();
  const reloader = reloaderFor({
    credentials: {
      ...TWO_MACHINE_CREDENTIALS,
      "/credentials/b2.json": { nodeId: "node-b", secret: B_SECOND_SECRET },
    },
    registry,
    effects: world.effects,
  });
  await awaitWithDeadline(
    reloader.reload([A_ROW, B_ROW]),
    "rotation test initial reload",
    TEST_HANG_CEILING_MILLISECONDS,
  );
  world.recorded.length = 0;

  const outcome = await awaitWithDeadline(
    reloader.reload([
      A_ROW,
      { nodeId: "node-b", credentialPath: "/credentials/b2.json" },
    ]),
    "rotation test second reload",
    TEST_HANG_CEILING_MILLISECONDS,
  );

  assert.deepEqual(outcome, {
    kind: "applied",
    generation: 2,
    added: [],
    removed: [],
    rotated: ["node-b"],
  });
  assert.deepEqual(registry.resolve(B_SECRET), { kind: "revoked" });
  assert.deepEqual(registry.resolve(B_SECOND_SECRET), {
    kind: "admitted",
    nodeId: "node-b",
    credentialGeneration: 2,
  });
  assert.deepEqual(
    world.recorded,
    [{ kind: "closed", generations: [["node-a", 1], ["node-b", 2]] }],
    "a rotation touches no feed source: only the legs of the old credential generation go",
  );
});

void test("a missing credential file keeps the previous registry and revokes nothing", async () => {
  const registry = new RevocableMachineRegistry();
  const world = recordingEffects();
  const diagnostics: string[] = [];
  const reloader = reloaderFor({
    credentials: TWO_MACHINE_CREDENTIALS,
    registry,
    effects: world.effects,
    diagnostics,
  });
  await awaitWithDeadline(
    reloader.reload([A_ROW, B_ROW]),
    "missing-file test initial reload",
    TEST_HANG_CEILING_MILLISECONDS,
  );
  const beforeSnapshot = registry.snapshot;
  world.recorded.length = 0;

  const outcome = await awaitWithDeadline(
    reloader.reload([
      A_ROW,
      { nodeId: "node-c", credentialPath: "/credentials/absent.json" },
    ]),
    "missing-file refusal reload",
    TEST_HANG_CEILING_MILLISECONDS,
  );

  assert.equal(outcome.kind, "refused");
  assert.match(outcome.kind === "refused" ? outcome.reason : "", /absent\.json/u);
  assert.equal(registry.snapshot, beforeSnapshot, "the previous registry is still the live one");
  assert.equal(registry.resolve(B_SECRET).kind, "admitted");
  assert.deepEqual(world.recorded, []);
  assert.ok(
    diagnostics.some((line) => line.includes("refused")),
    "a refused reload is loud rather than silent",
  );
});

void test("reusing a revoked secret is refused, so a removed machine cannot be readmitted by it", async () => {
  const registry = new RevocableMachineRegistry();
  const reloader = reloaderFor({
    credentials: {
      ...TWO_MACHINE_CREDENTIALS,
      "/credentials/b-again.json": { nodeId: "node-b", secret: B_SECRET },
    },
    registry,
  });
  await awaitWithDeadline(
    reloader.reload([A_ROW, B_ROW]),
    "revoked-secret test initial reload",
    TEST_HANG_CEILING_MILLISECONDS,
  );
  await awaitWithDeadline(
    reloader.reload([A_ROW]),
    "revoked-secret test removal reload",
    TEST_HANG_CEILING_MILLISECONDS,
  );

  const outcome = await awaitWithDeadline(
    reloader.reload([
      A_ROW,
      { nodeId: "node-b", credentialPath: "/credentials/b-again.json" },
    ]),
    "revoked-secret refusal reload",
    TEST_HANG_CEILING_MILLISECONDS,
  );

  assert.equal(outcome.kind, "refused");
  assert.match(outcome.kind === "refused" ? outcome.reason : "", /revoked/u);
  assert.deepEqual(registry.resolve(B_SECRET), { kind: "revoked" });
});

void test("a dial during a delayed commit resolves against the old snapshot and its leg is then closed", async () => {
  const registry = new RevocableMachineRegistry();
  const world = recordingEffects();
  const backing = new MemoryRevocationStore();
  let committed: RegistrySnapshot | undefined;
  let holdNextCommit = false;
  let announceCommitEntered: (() => void) | undefined;
  let allowCommit: (() => void) | undefined;
  const store: RevocationStore = {
    read: () => backing.read(),
    commit: async (snapshot) => {
      if (holdNextCommit) {
        holdNextCommit = false;
        announceCommitEntered?.();
        await new Promise<void>((resolve) => {
          allowCommit = resolve;
        });
      }
      committed = snapshot;
      await backing.commit(snapshot);
    },
  };
  const reloader = reloaderFor({
    credentials: TWO_MACHINE_CREDENTIALS,
    registry,
    store,
    effects: world.effects,
  });
  await awaitWithDeadline(
    reloader.reload([A_ROW, B_ROW]),
    "delayed-commit test initial reload",
    TEST_HANG_CEILING_MILLISECONDS,
  );
  world.recorded.length = 0;

  const commitEntered = new Promise<void>((resolve) => {
    announceCommitEntered = resolve;
  });
  holdNextCommit = true;
  const reloading = awaitWithDeadline(
    reloader.reload([A_ROW]),
    "delayed-commit second reload",
    TEST_HANG_CEILING_MILLISECONDS,
  );
  await awaitWithDeadline(
    commitEntered,
    "delayed-commit entry callback",
    TEST_HANG_CEILING_MILLISECONDS,
  );
  const duringCommit = registry.resolve(B_SECRET);
  allowCommit?.();
  const outcome = await reloading;

  assert.equal(outcome.kind, "applied");
  assert.deepEqual(
    duringCommit,
    { kind: "admitted", nodeId: "node-b", credentialGeneration: 1 },
    "before the commit lands the old snapshot is still live, so a dial in that window is admitted",
  );
  assert.deepEqual(committed?.revokedHashes, [machineSecretHash(B_SECRET)]);
  assert.deepEqual(registry.resolve(B_SECRET), { kind: "revoked" });
  assert.deepEqual(
    world.recorded,
    [
      { kind: "removed", nodeId: "node-b" },
      { kind: "closed", generations: [["node-a", 1]] },
    ],
    "the apply phase closes the leg admitted under a generation that is no longer admitted",
  );
});

void test("reloads serialize, so a reload during a reload is queued rather than interleaved", async () => {
  const registry = new RevocableMachineRegistry();
  const order: string[] = [];
  const backing = new MemoryRevocationStore();
  let announceCommitEntered!: () => void;
  let allowCommit!: () => void;
  const commitEntered = new Promise<void>((resolve) => { announceCommitEntered = resolve; });
  const commitAllowed = new Promise<void>((resolve) => { allowCommit = resolve; });
  const store: RevocationStore = {
    read: () => backing.read(),
    commit: async (snapshot) => {
      order.push(`commit ${snapshot.generation}`);
      announceCommitEntered();
      await commitAllowed;
      order.push(`committed ${snapshot.generation}`);
      await backing.commit(snapshot);
    },
  };
  const reloader = reloaderFor({ credentials: TWO_MACHINE_CREDENTIALS, registry, store });

  const firstReload = reloader.reload([A_ROW, B_ROW]);
  await awaitWithDeadline(commitEntered, "serialized first commit entry", TEST_HANG_CEILING_MILLISECONDS);
  const secondReload = reloader.reload([A_ROW]);
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  allowCommit();

  const [firstOutcome, secondOutcome] = await awaitWithDeadline(
    Promise.all([
      awaitWithDeadline(
        firstReload,
        "serialized first reload",
        TEST_HANG_CEILING_MILLISECONDS,
      ),
      awaitWithDeadline(
        secondReload,
        "serialized second reload",
        TEST_HANG_CEILING_MILLISECONDS,
      ),
    ]),
    "serialized reload pair",
    TEST_HANG_CEILING_MILLISECONDS,
  );

  assert.equal(firstOutcome.kind, "applied");
  assert.equal(secondOutcome.kind, "applied");
  assert.deepEqual(order, ["commit 1", "committed 1", "commit 2", "committed 2"]);
  assert.deepEqual(registry.resolve(B_SECRET), { kind: "revoked" });
});

void test("the credential reader parses a real file, and a reload admits the machine it names", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-registry-reload-"));
  try {
    const goodPath = join(directory, "node-a.json");
    await writeFile(goodPath, JSON.stringify({ nodeId: "node-a", secret: A_SECRET }), "utf8");

    assert.deepEqual(await readMachineRegistryCredential(goodPath), {
      nodeId: "node-a",
      secret: A_SECRET,
    });

    const registry = new RevocableMachineRegistry();
    const reloader = new MachineRegistryReloader({
      registry,
      store: new MemoryRevocationStore(),
      effects: recordingEffects().effects,
      readCredential: readMachineRegistryCredential,
      onDiagnostic: () => undefined,
    });
    const outcome = await awaitWithDeadline(
      reloader.reload([{ nodeId: "node-a", credentialPath: goodPath }]),
      "real-file admission reload",
      TEST_HANG_CEILING_MILLISECONDS,
    );
    assert.equal(outcome.kind, "applied");
    assert.equal(registry.resolve(A_SECRET).kind, "admitted");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

/**
 * Panel R1 finding F1, astra's input verbatim: a row may not take over a secret another machine is
 * admitted under. Without this the removed machine keeps authenticating, as the door resolves a
 * secret alone and would answer with the new machine's node id.
 */
void test("a secret already admitted under another machine cannot be reassigned", async () => {
  const registry = new RevocableMachineRegistry();
  const store = new MemoryRevocationStore();
  const world = recordingEffects();
  const reloader = reloaderFor({
    credentials: {
      "/credentials/a.json": { nodeId: "node-a", secret: A_SECRET },
      "/credentials/b-with-a-secret.json": { nodeId: "node-b", secret: A_SECRET },
    },
    registry,
    store,
    effects: world.effects,
  });
  await awaitWithDeadline(
    reloader.reload([A_ROW]),
    "reassignment test initial reload",
    TEST_HANG_CEILING_MILLISECONDS,
  );
  world.recorded.length = 0;

  const outcome = await awaitWithDeadline(
    reloader.reload([
      { nodeId: "node-b", credentialPath: "/credentials/b-with-a-secret.json" },
    ]),
    "reassignment refusal reload",
    TEST_HANG_CEILING_MILLISECONDS,
  );

  assert.equal(outcome.kind, "refused");
  const reason = outcome.kind === "refused" ? outcome.reason : "";
  assert.match(reason, /node-a/u, "the refusal names the machine that holds the secret");
  assert.match(reason, /node-b/u, "and the machine that tried to take it");
  assert.ok(!reason.includes(A_SECRET), "and never the secret itself");
  assert.deepEqual(registry.resolve(A_SECRET), {
    kind: "admitted",
    nodeId: "node-a",
    credentialGeneration: 1,
  });
  const snapshotAfterReassignment = await awaitWithDeadline(
    store.read(),
    "reassignment snapshot read",
    TEST_HANG_CEILING_MILLISECONDS,
  );
  assert.deepEqual(snapshotAfterReassignment.revokedHashes, [], "nothing was revoked");
  assert.deepEqual(world.recorded, [], "and nothing was applied");
});

/**
 * Panel R1 finding F3: a credential file's own bytes must not reach a diagnostic or a refusal. The
 * marker below stands in for an unquoted secret pasted into the file.
 */
void test("a credential that does not parse leaks none of its content", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-registry-leak-"));
  try {
    const markerPath = join(directory, "marker.json");
    const marker = "LIVE_SECRET_12345678901234567890";
    await writeFile(markerPath, marker, "utf8");
    const diagnostics: string[] = [];
    const reloader = new MachineRegistryReloader({
      registry: new RevocableMachineRegistry(),
      store: new MemoryRevocationStore(),
      effects: recordingEffects().effects,
      readCredential: readMachineRegistryCredential,
      onDiagnostic: (message, error) => {
        diagnostics.push(`${message} ${error instanceof Error ? error.message : ""}`);
      },
    });

    const outcome = await awaitWithDeadline(
      reloader.reload([{ nodeId: "node-a", credentialPath: markerPath }]),
      "credential-content refusal reload",
      TEST_HANG_CEILING_MILLISECONDS,
    );

    assert.equal(outcome.kind, "refused");
    const reason = outcome.kind === "refused" ? outcome.reason : "";
    assert.ok(!reason.includes(marker), `the refusal carried the file content: ${reason}`);
    assert.ok(!reason.includes(marker.slice(0, 10)), "not even a prefix of it");
    assert.ok(!reason.includes("JSON"), "and no parser message");
    const diagnosticText = diagnostics.join("\n");
    assert.ok(!diagnosticText.includes(marker.slice(0, 10)), `a diagnostic carried it: ${diagnosticText}`);
    assert.match(reason, /node-a/u, "the refusal still names the row");
    assert.ok(reason.includes(markerPath), "and the file it could not use");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
