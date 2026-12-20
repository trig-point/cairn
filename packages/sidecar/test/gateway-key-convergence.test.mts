import { readTestTimeout } from "../../../scripts/run-package-tests.mts";
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  GATEWAY_KEY_PLACEHOLDER_PREFIX,
  gatewayKeyName,
  managedGatewayKeyOwner,
  type GatewayKeyReport,
} from "@cairn/contract/fleet";
import { GatewayKeyCoordinator, type GatewayKeyDispatch, type GatewayKeyTimer } from "../src/gateway-keys/coordinator.ts";
import {
  ALL_KINDS,
  apply,
  assertConverged,
  fingerprintOf,
  KeyWorld,
  quiesce,
  runArbitrary,
  seedArbitrary,
  turns,
  type Cleanup,
  type KeyProtocol,
  type KeySystem,
  type Operation,
  type Run,
  type WorldSeed,
} from "./support/gateway-key-world.mts";
const options = { timeout: readTestTimeout(undefined, "hangCeilingMs") };

/** A stepped clock shared by every sidecar: firing a timer moves `now` to its due time. */
class SteppedClock {
  public now = 0;
}

class ManualTimer implements GatewayKeyTimer {
  readonly #clock: SteppedClock;
  readonly #armed = new Map<number, Readonly<{ due: number; callback: () => void }>>();
  #next = 1;

  public constructor(clock: SteppedClock) {
    this.#clock = clock;
  }

  public setTimeout(callback: () => void, delayMilliseconds: number): unknown {
    const id = this.#next;
    this.#next += 1;
    this.#armed.set(id, { due: this.#clock.now + delayMilliseconds, callback });
    return id;
  }

  public clearTimeout(timer: unknown): void {
    this.#armed.delete(timer as number);
  }

  public now(): number {
    return this.#clock.now;
  }

  public fireAll(): void {
    const due = [...this.#armed.entries()].sort(([, left], [, right]) => left.due - right.due);
    this.#armed.clear();
    for (const [, armed] of due) {
      this.#clock.now = Math.max(this.#clock.now, armed.due);
      armed.callback();
    }
  }
}

/**
 * The gateway machine's cleanup rule, written out again here so the model does not borrow the
 * connector's code: an entry goes when its name certifies its own key for a machine not admitted.
 */
function doomed(admitted: readonly string[], name: string, fingerprint: string): boolean {
  const nodeId = managedGatewayKeyOwner(name, fingerprint);
  return nodeId !== undefined && !admitted.includes(nodeId);
}

function deleteFromTeamClaude(world: KeyWorld, cleanup: Cleanup): void {
  const going = world.claude.filter((entry) => doomed(cleanup.admitted, entry.name, fingerprintOf(entry.key)));
  if (going.length === 0) return;
  // As the script does, a placeholder goes in first when the removal would leave TeamClaude with no key.
  if (world.claude.length === going.length) {
    const placeholder = `fixture-placeholder:${String(world.operations.length)}:${String(world.claude.length)}`;
    world.putTeamClaude({ name: `${GATEWAY_KEY_PLACEHOLDER_PREFIX}${fingerprintOf(placeholder).slice(0, 12)}`, key: placeholder });
  }
  for (const entry of going) world.deleteTeamClaude(entry.name, cleanup);
}

function listing(world: KeyWorld): unknown {
  const claudeKeys = world.claude.flatMap((entry) => {
    const nodeId = managedGatewayKeyOwner(entry.name, fingerprintOf(entry.key));
    return nodeId === undefined ? [] : [{ nodeId, fingerprint: fingerprintOf(entry.key), accepted: true }];
  });
  const codexKeys = world.codex.flatMap((row) => {
    const nodeId = managedGatewayKeyOwner(row.name, row.hash);
    return nodeId === undefined ? [] : [{ nodeId, fingerprint: row.hash, accepted: world.codexAuth && row.active }];
  });
  return {
    kind: "ok",
    result: { claude: world.claudeDown ? { available: false } : { available: true, keys: claudeKeys }, codex: { available: true, keys: codexKeys } },
  };
}

/** How the gateway machine and every machine carry out each action, one write per step. */
const fingerprintProtocol: KeyProtocol = {
  plan(world: KeyWorld, operation: Operation) {
    const payload = operation.payload;
    if (operation.action === "gateway.key.issue") {
      const key = world.mint();
      const name = gatewayKeyName(String(payload["nodeId"]), fingerprintOf(key));
      operation.name = name;
      let refused = false;
      // A name another key holds is refused, and the codex-lb row this issue added goes with it.
      return {
        steps: [
          () => {
            if (world.codex.some((row) => row.name === name && row.hash !== fingerprintOf(key))) {
              refused = true;
              operation.steps = [];
            } else if (!world.codex.some((row) => row.name === name)) {
              world.putCodex({ name, hash: fingerprintOf(key), active: true });
            }
          },
          () => {
            if (world.claudeDown) {
              refused = true;
            } else if (world.claude.some((entry) => entry.name === name && entry.key !== key)) {
              refused = true;
              world.deleteCodex(name, "rollback");
            } else if (!world.claude.some((entry) => entry.name === name)) {
              world.putTeamClaude({ name, key });
            }
          },
        ],
        reply: () => {
          if (refused || !world.accepted(key)) return { kind: "failed", reason: "gateway-key-not-accepted" };
          world.issued.add(`${String(payload["nodeId"])} ${fingerprintOf(key)}`);
          return { kind: "ok", result: { key } };
        },
      };
    }
    if (operation.action === "gateway.key.store") {
      const key = String(payload["key"]);
      return {
        steps: [() => world.files.set(operation.nodeId, key)],
        reply: () => ({ kind: "ok", result: { stored: true, fingerprint: fingerprintOf(key) } }),
      };
    }
    const admitted = payload["admitted"] as readonly string[];
    const cleanup: Cleanup = { admitted };
    return {
      steps: [
        () => {
          for (const row of world.codex.filter((candidate) => doomed(admitted, candidate.name, candidate.hash))) world.deleteCodex(row.name, cleanup);
        },
        () => {
          if (!world.claudeDown) deleteFromTeamClaude(world, cleanup);
        },
      ],
      reply: () => listing(world),
    };
  },
  report(world: KeyWorld, nodeId: string): GatewayKeyReport {
    const key = world.files.get(nodeId);
    return key === undefined ? { state: "missing" } : { state: "present", fingerprint: fingerprintOf(key) };
  },
};

function fingerprintSystem(world: KeyWorld, clock: SteppedClock): KeySystem {
  const sidecar = world.sidecar;
  const timer = new ManualTimer(clock);
  const dispatch = (async (nodeId: string, action: string, payload: Readonly<Record<string, unknown>>) =>
    await world.dispatch(sidecar, nodeId, action, payload)) as GatewayKeyDispatch;
  const coordinator = new GatewayKeyCoordinator({
    gatewayNodeId: "gateway",
    dispatch,
    admittedNodeIds: () => world.admitted,
    isReady: (nodeId) => world.ready.has(nodeId),
    timer,
    onDiagnostic: () => undefined,
  });
  return {
    report: (nodeId, report, viaHello) => {
      if (viaHello) coordinator.helloReceived(nodeId, report as GatewayKeyReport);
      else coordinator.reportReceived(nodeId, report as GatewayKeyReport);
    },
    ready: () => coordinator.machineReady(),
    registryChanged: () => coordinator.registryChanged(),
    fireTimers: () => timer.fireAll(),
    restart: () => {
      coordinator.stop();
      return fingerprintSystem(world, clock);
    },
    // This build keeps no durable state, so a restore from a backup changes nothing.
    snapshotLedger: () => undefined,
    restoreLedger: () => undefined,
  };
}

function start(seed: WorldSeed): Run {
  const world = new KeyWorld(fingerprintProtocol, seed);
  return { world, system: fingerprintSystem(world, new SteppedClock()), delayed: [], ledgerCopies: [] };
}

void test("every admitted machine converges on a key both balancers accept, whatever crashes, restarts, restores and outages came first", options, async () => {
  await fc.assert(
    fc.asyncProperty(seedArbitrary, runArbitrary(ALL_KINDS), async (seed, commands) => {
      const run = start(seed);
      for (const command of commands) {
        apply(run, command);
        await turns(2);
      }
      await quiesce(run);
      assertConverged(run.world);
    }),
    { numRuns: 100, examples: [
      [{ operatorClaudeKey: false, operatorCodexKey: false, generationLookalike: false }, []],
      [
        { operatorClaudeKey: false, operatorCodexKey: false, generationLookalike: false },
        [
          { kind: "hello", nodeId: "gateway" },
          { kind: "hello", nodeId: "alpha" },
          { kind: "hello", nodeId: "beta" },
          { kind: "settle" },
          { kind: "settle" },
          { kind: "reset-launch-directory", nodeId: "alpha" },
          { kind: "revoke", nodeId: "alpha" },
          { kind: "settle" },
          { kind: "readmit-empty", nodeId: "alpha" },
          { kind: "lose-reply", index: 0 },
          { kind: "hello", nodeId: "gateway" },
          { kind: "spawn-claude", nodeId: "gateway" },
          { kind: "step", index: 0 },
          { kind: "crash-connector", nodeId: "gateway" },
          { kind: "reset-balancers" },
          { kind: "restart-sidecar" },
          { kind: "snapshot-ledger" },
          { kind: "release", index: 0 },
          { kind: "settle" },
          { kind: "readmit-empty", nodeId: "alpha" },
          { kind: "disconnect", nodeId: "gateway" },
          { kind: "disconnect", nodeId: "gateway" },
          { kind: "operator-copy", nodeId: "alpha" },
          { kind: "spawn-claude", nodeId: "gateway" },
          { kind: "spawn-claude", nodeId: "gateway" },
          { kind: "hello", nodeId: "gateway" },
          { kind: "interrupt", index: 0 },
          { kind: "spawn-codex", nodeId: "gateway" },
          { kind: "restart-connector", nodeId: "gateway" },
          { kind: "operator-same-name", index: 0 },
          { kind: "reset-launch-directory", nodeId: "gateway" },
          { kind: "spawn-claude", nodeId: "alpha" },
          { kind: "teamclaude-outage" },
          { kind: "hello", nodeId: "gateway" },
          { kind: "revoke", nodeId: "beta" },
          { kind: "spawn-codex", nodeId: "gateway" },
          { kind: "lose-reply", index: 0 },
          { kind: "lose-reply", index: 0 },
          { kind: "disconnect", nodeId: "gateway" },
        ],
      ],
    ] },
  );
});

/** Gives alpha a new key by deleting its current one from codex-lb, as an operator would, and runs to quiet. */
async function rotateAlpha(run: Run): Promise<string> {
  const current = run.world.files.get("alpha");
  if (current === undefined) throw new Error("alpha holds no key");
  run.world.deleteCodex(gatewayKeyName("alpha", fingerprintOf(current)));
  await quiesce(run);
  const next = run.world.files.get("alpha");
  if (next === undefined || next === current) throw new Error("alpha was not given a new key");
  return next;
}

const stillAccepted = (run: Run, key: string): boolean => run.world.claude.some((entry) => entry.key === key);

void test("RW2 trace 1: a launch directory rebuilt under five running agents deletes none of their keys", options, async () => {
  const run = start({ operatorClaudeKey: true, operatorCodexKey: true, generationLookalike: false });
  await quiesce(run);
  const held: string[] = [];
  for (let key = 0; key < 5; key += 1) {
    const current = key === 0 ? run.world.files.get("alpha") ?? "" : await rotateAlpha(run);
    apply(run, { kind: "spawn-claude", nodeId: "alpha" });
    held.push(current);
    await quiesce(run);
  }
  apply(run, { kind: "reset-launch-directory", nodeId: "alpha" });
  apply(run, { kind: "hello", nodeId: "alpha" });
  apply(run, { kind: "spawn-claude", nodeId: "alpha" });
  await quiesce(run);
  for (const [index, key] of held.entries()) assert.ok(stillAccepted(run, key), `the agent on alpha's key ${String(index)} is still accepted`);
  assertConverged(run.world);
});

void test("RW2 trace 4: revoking beta, which holds an operator copy of alpha's key, cuts off no agent of alpha's", options, async () => {
  const run = start({ operatorClaudeKey: true, operatorCodexKey: true, generationLookalike: false });
  await quiesce(run);
  const first = run.world.files.get("alpha") ?? "";
  apply(run, { kind: "operator-copy", nodeId: "alpha" });
  for (let key = 0; key < 4; key += 1) {
    await rotateAlpha(run);
    if (key === 0) apply(run, { kind: "spawn-claude", nodeId: "alpha" });
  }
  // A late store puts the first key back in alpha's file, and a Claude agent spawns on it.
  run.world.files.set("alpha", first);
  apply(run, { kind: "heartbeat", nodeId: "alpha" });
  apply(run, { kind: "spawn-claude", nodeId: "alpha" });
  await turns(8);
  apply(run, { kind: "revoke", nodeId: "beta" });
  await quiesce(run);
  assert.ok(stillAccepted(run, first), "the agent on alpha's first key is still accepted");
  assertConverged(run.world);
});
