import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { GatewayKeyReport, GatewayKeysReconcileActionResult } from "@cairn/contract/fleet";
import {
  GatewayKeyCoordinator,
  type GatewayKeyAction,
  type GatewayKeyDispatch,
  type GatewayKeyDispatchResult,
  type GatewayKeyTimer,
} from "../src/gateway-keys/coordinator.ts";

const options = { timeout: 30_000 };
const fingerprintOf = (key: string): string => createHash("sha256").update(key).digest("hex");
const KEY = "fixture-key:coordinator:0001";
const OLD = "fixture-key:coordinator:0000";

class SteppedTimer implements GatewayKeyTimer {
  public current = 0;
  readonly #armed = new Map<number, Readonly<{ due: number; callback: () => void }>>();
  #next = 1;

  public setTimeout(callback: () => void, delayMilliseconds: number): unknown {
    const id = this.#next;
    this.#next += 1;
    this.#armed.set(id, { due: this.current + delayMilliseconds, callback });
    return id;
  }

  public clearTimeout(timer: unknown): void {
    this.#armed.delete(timer as number);
  }

  public now(): number {
    return this.current;
  }

  public get armed(): number {
    return this.#armed.size;
  }

  /** Steps to the next due timer and fires it. */
  public fireNext(): void {
    const next = [...this.#armed.entries()].sort(([, left], [, right]) => left.due - right.due)[0];
    if (next === undefined) return;
    this.#armed.delete(next[0]);
    this.current = Math.max(this.current, next[1].due);
    next[1].callback();
  }
}

type Sent = Readonly<{ nodeId: string; action: GatewayKeyAction; payload: unknown }>;

/** Answers each action from a script, recording what was sent and in what order. */
class ScriptedFleet {
  public readonly sent: Sent[] = [];
  public listing: GatewayKeysReconcileActionResult = { claude: { available: true, keys: [] }, codex: { available: true, keys: [] } };
  public issueReply: GatewayKeyDispatchResult<"gateway.key.issue"> | Promise<GatewayKeyDispatchResult<"gateway.key.issue">> = { kind: "ok", result: { key: KEY } };
  public issueFor?: (payload: unknown) => GatewayKeyDispatchResult<"gateway.key.issue"> | Promise<GatewayKeyDispatchResult<"gateway.key.issue">>;
  public storeReply: Promise<GatewayKeyDispatchResult<"gateway.key.store">> = Promise.resolve({ kind: "ok", result: { stored: true, fingerprint: fingerprintOf(KEY) } });

  public readonly dispatch: GatewayKeyDispatch = async (nodeId, action, payload) => {
    this.sent.push({ nodeId, action, payload });
    if (action === "gateway.keys.reconcile") return await Promise.resolve({ kind: "ok", result: this.listing } as never);
    if (action === "gateway.key.issue") return await Promise.resolve((this.issueFor?.(payload) ?? this.issueReply) as never);
    return await this.storeReply as never;
  };

  public actions(action: GatewayKeyAction): Sent[] {
    return this.sent.filter((sent) => sent.action === action);
  }

  public lastAdmitted(): readonly string[] {
    return (this.actions("gateway.keys.reconcile").at(-1)?.payload as Readonly<{ admitted: readonly string[] }> | undefined)?.admitted ?? [];
  }

  public accept(nodeId: string, key: string): void {
    const listed = { nodeId, fingerprint: fingerprintOf(key), accepted: true };
    this.listing = { claude: { available: true, keys: [listed] }, codex: { available: true, keys: [listed] } };
  }
}

type Rig = Readonly<{ keys: GatewayKeyCoordinator; fleet: ScriptedFleet; timer: SteppedTimer; diagnostics: string[]; admitted: string[] }>;

function rig(balancers?: readonly ("claude" | "codex")[]): Rig {
  const fleet = new ScriptedFleet();
  const timer = new SteppedTimer();
  const diagnostics: string[] = [];
  const admitted = ["gateway", "alpha"];
  const keys = new GatewayKeyCoordinator({
    gatewayNodeId: "gateway",
    balancers,
    dispatch: fleet.dispatch,
    admittedNodeIds: () => admitted,
    isReady: () => true,
    timer,
    onDiagnostic: (message) => diagnostics.push(message),
  });
  return { keys, fleet, timer, diagnostics, admitted };
}

async function turns(count = 8): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

const missing: GatewayKeyReport = { state: "missing" };
const present = (key: string): GatewayKeyReport => ({ state: "present", fingerprint: fingerprintOf(key) });

void test("a machine with no key is issued one, and it is delivered to that machine", options, async () => {
  const { keys, fleet } = rig();
  keys.helloReceived("alpha", missing);
  await turns();
  assert.deepEqual(fleet.sent.map((sent) => `${sent.action}:${sent.nodeId}`), ["gateway.keys.reconcile:gateway", "gateway.key.issue:gateway", "gateway.key.store:alpha"]);
  assert.deepEqual(fleet.actions("gateway.key.issue")[0]?.payload, { nodeId: "alpha" });
  assert.deepEqual(fleet.actions("gateway.key.store")[0]?.payload, { key: KEY });
  keys.stop();
});

void test("a machine whose reported key both balancers accept is healthy, so nothing is issued", options, async () => {
  const { keys, fleet } = rig();
  fleet.accept("alpha", OLD);
  keys.helloReceived("alpha", present(OLD));
  await turns();
  assert.equal(fleet.actions("gateway.key.issue").length, 0);
  keys.stop();
});

void test("a key one balancer does not accept, or that is not the machine's, is not healthy", options, async () => {
  for (const listing of [
    { claude: { available: true, keys: [{ nodeId: "alpha", fingerprint: fingerprintOf(OLD), accepted: true }] }, codex: { available: true, keys: [{ nodeId: "alpha", fingerprint: fingerprintOf(OLD), accepted: false }] } },
    { claude: { available: true, keys: [] }, codex: { available: true, keys: [{ nodeId: "alpha", fingerprint: fingerprintOf(OLD), accepted: true }] } },
    { codex: { available: true, keys: [{ nodeId: "beta", fingerprint: fingerprintOf(OLD), accepted: true }] } },
  ] as const) {
    const { keys, fleet } = rig();
    fleet.listing = listing;
    keys.helloReceived("alpha", present(OLD));
    await turns();
    assert.equal(fleet.actions("gateway.key.issue").length, 1, JSON.stringify(listing).slice(0, 80));
    assert.deepEqual(fleet.actions("gateway.key.issue")[0]?.payload, { nodeId: "alpha", inUseFingerprint: fingerprintOf(OLD) });
    keys.stop();
  }
});

const UNREADABLE = { available: false, failure: "store-unreadable" } as const;
const listedKey = (nodeId: string) => ({ nodeId, fingerprint: fingerprintOf(OLD), accepted: true });

/** Runs the next regular pass, one interval later. */
async function nextPass(timer: SteppedTimer): Promise<void> {
  timer.fireNext();
  await turns();
}

void test("a balancer that keeps failing is shown after two pass intervals, and a good pass clears it", options, async () => {
  const { keys, fleet, timer } = rig();
  const healthy = fleet.listing;
  fleet.listing = { ...healthy, codex: { available: false, failure: "container-mismatch" } };
  for (let extra = 0; extra < 4; extra += 1) {
    keys.requestPass();
    await turns();
  }
  assert.deepEqual(keys.failures(), [], "several passes at once");
  await nextPass(timer);
  assert.deepEqual(keys.failures(), [], "one interval");
  await nextPass(timer);
  assert.deepEqual(keys.failures(), [{ nodeId: "gateway", balancer: "codex", reason: "container-mismatch", removedNodeIds: [] }]);
  fleet.listing = healthy;
  keys.requestPass();
  await turns();
  assert.deepEqual(keys.failures(), []);
  keys.stop();
});

void test("a removed machine's key is named, also after the balancer stops listing, with no fingerprint", options, async () => {
  const { keys, fleet, timer } = rig();
  fleet.listing = { claude: { available: true, keys: [] }, codex: { available: true, keys: [listedKey("beta")] } };
  keys.requestPass();
  await turns();
  await nextPass(timer);
  await nextPass(timer);
  const left = { nodeId: "gateway", balancer: "codex", reason: "key-left", removedNodeIds: ["beta"] };
  assert.deepEqual(keys.failures(), [left]);
  // An unreadable balancer reports every machine ever removed, so those names prove nothing.
  const longGone = { nodeId: "gamma", fingerprint: fingerprintOf(KEY), storeAbsent: false, liveRejected: false, reason: "unavailable" } as const;
  fleet.listing = { ...fleet.listing, codex: { ...UNREADABLE, cleanup: [longGone] } };
  await nextPass(timer);
  const failures = keys.failures();
  assert.deepEqual(failures, [{ ...left, reason: "store-unreadable" }]);
  assert.ok(!JSON.stringify(failures).includes(fingerprintOf(OLD).slice(0, 12)));
  keys.stop();
});

void test("a gateway machine that does not answer fails every expected balancer, and an unknown one is not fine", options, async () => {
  for (const balancers of [["claude", "codex"], undefined] as const) {
    const timer = new SteppedTimer();
    const keys = new GatewayKeyCoordinator({
      gatewayNodeId: "gateway", balancers, dispatch: () => Promise.resolve({ kind: "failed", reason: "offline" }),
      admittedNodeIds: () => ["gateway"], isReady: () => true, timer, onDiagnostic: () => undefined,
    });
    keys.requestPass();
    await turns();
    await nextPass(timer);
    await nextPass(timer);
    assert.deepEqual(keys.failures(), balancers?.map((balancer) => ({ nodeId: "gateway", balancer, reason: "no-answer", removedNodeIds: [] })));
    keys.stop();
  }
});

void test("no list is given before a pass or after a skipped one, and a running failure keeps its start", options, async () => {
  const { keys, fleet, timer, admitted } = rig(["claude", "codex"]);
  assert.equal(keys.failures(), undefined, "before the first pass");
  fleet.listing = { ...fleet.listing, codex: UNREADABLE };
  keys.requestPass();
  await turns();
  assert.deepEqual(keys.failures(), []);
  await nextPass(timer);
  admitted.splice(admitted.indexOf("gateway"), 1);
  await nextPass(timer);
  assert.equal(keys.failures(), undefined, "after a skipped pass");
  admitted.push("gateway");
  keys.requestPass();
  await turns();
  assert.deepEqual(keys.failures(), [{ nodeId: "gateway", balancer: "codex", reason: "store-unreadable", removedNodeIds: [] }]);
  keys.stop();
});

void test("an unsafe key file is reported and never replaced", options, async () => {
  const { keys, fleet, diagnostics } = rig();
  keys.helloReceived("alpha", { state: "unsafe" });
  await turns();
  assert.equal(fleet.actions("gateway.key.issue").length, 0);
  assert.ok(diagnostics.some((line) => line.includes("unsafe")));
  keys.stop();
});

void test("a revoked machine leaves the admitted list, so the gateway deletes its keys", options, async () => {
  const { keys, fleet, admitted } = rig();
  admitted.splice(admitted.indexOf("alpha"), 1);
  keys.registryChanged();
  await turns();
  assert.deepEqual(fleet.lastAdmitted(), ["gateway"]);
  keys.stop();
});

void test("a machine revoked while its key was being minted is not sent the key", options, async () => {
  const { keys, fleet, admitted } = rig();
  let release: (result: GatewayKeyDispatchResult<"gateway.key.issue">) => void = () => undefined;
  const held = new Promise<GatewayKeyDispatchResult<"gateway.key.issue">>((resolve) => { release = resolve; });
  const dispatch = fleet.dispatch;
  const holding: GatewayKeyDispatch = async (nodeId, action, payload) => action === "gateway.key.issue" ? await held as never : await dispatch(nodeId, action, payload);
  const revoking = new GatewayKeyCoordinator({
    gatewayNodeId: "gateway", dispatch: holding, admittedNodeIds: () => admitted, isReady: () => true, timer: new SteppedTimer(), onDiagnostic: () => undefined,
  });
  keys.stop();
  revoking.helloReceived("alpha", missing);
  await turns();
  admitted.splice(admitted.indexOf("alpha"), 1);
  release({ kind: "ok", result: { key: KEY } });
  await turns();
  assert.equal(fleet.actions("gateway.key.store").length, 0);
  revoking.stop();
});

void test("no diagnostic names a key or a fingerprint", options, async () => {
  const { keys, fleet, diagnostics } = rig();
  fleet.storeReply = Promise.resolve({ kind: "failed", reason: "gateway-key-unwritable" });
  keys.helloReceived("alpha", missing);
  keys.helloReceived("gateway", { state: "unsafe" });
  await turns();
  fleet.issueReply = { kind: "failed", reason: "gateway-key-not-accepted" };
  keys.reportReceived("alpha", present(OLD));
  await turns();
  assert.ok(diagnostics.length >= 2);
  for (const line of diagnostics) {
    for (const secret of [KEY, fingerprintOf(KEY), fingerprintOf(KEY).slice(0, 12), fingerprintOf(OLD)]) assert.ok(!line.includes(secret), line);
  }
  keys.stop();
});

void test("Gemini-only and mixed gateways enroll Gemini independently", options, async () => {
  for (const scenario of ["gemini-only", "gemini-gap", "gemini-down", "legacy-down"]) {
    const { keys, fleet } = rig();
    const adopted = scenario === "gemini-gap" || scenario === "legacy-down";
    if (adopted) fleet.accept("alpha", KEY);
    if (scenario === "legacy-down") fleet.listing = { ...fleet.listing, codex: { available: false } };
    if (scenario === "gemini-only") fleet.listing = {};
    fleet.listing = { ...fleet.listing, gemini: scenario === "gemini-down" ? { available: false } : { available: true, keys: [] } };
    keys.helloReceived("alpha", adopted ? present(KEY) : missing);
    await turns();
    assert.deepEqual(fleet.actions("gateway.key.issue").map(action => action.payload), [{ nodeId: "alpha",
      ...(adopted ? { inUseFingerprint: fingerprintOf(KEY) } : {}), ...(scenario === "gemini-down" ? {} : { only: "gemini" }) }], scenario);
    assert.equal(fleet.actions("gateway.key.store").length, adopted ? 0 : 1, scenario);
    keys.stop();
  }
});

void test("Gemini enrollment and legacy rotation proceed within the same issue interval", options, async () => {
  const { keys, fleet } = rig();
  const stalled = Promise.withResolvers<GatewayKeyDispatchResult<"gateway.key.issue">>();
  fleet.accept("alpha", OLD);
  const gemini = { available: true as const, keys: [] };
  fleet.listing = { ...fleet.listing, gemini };
  fleet.issueReply = stalled.promise;
  keys.helloReceived("alpha", present(OLD));
  await turns();
  fleet.listing = { claude: { available: true, keys: [] }, gemini };
  fleet.issueReply = { kind: "ok", result: { key: KEY } };
  keys.requestPass();
  await turns();
  assert.equal(fleet.actions("gateway.key.store").length, 1);
  stalled.resolve({ kind: "ok", result: { key: "fixture-stale-gemini-key" } });
  await turns();
  assert.equal(fleet.actions("gateway.key.store").length, 1, "late Gemini delivery cannot overwrite the rotation");
  fleet.accept("alpha", KEY);
  fleet.listing = { ...fleet.listing, gemini };
  keys.reportReceived("alpha", present(KEY));
  await turns();
  assert.deepEqual(fleet.actions("gateway.key.issue").map(sent => sent.payload), [
    { nodeId: "alpha", inUseFingerprint: fingerprintOf(OLD), only: "gemini" },
    { nodeId: "alpha", inUseFingerprint: fingerprintOf(OLD) },
    { nodeId: "alpha", inUseFingerprint: fingerprintOf(KEY), only: "gemini" },
  ]);
  assert.equal(fleet.actions("gateway.key.store").length, 1, "the adopted key is already on the member");
  keys.stop();
});

void test("a re-admitted Gemini-only member receives a replacement for its old report", options, async () => {
  const { keys, fleet, admitted } = rig();
  fleet.listing = { gemini: { available: true, keys: [] } };
  fleet.issueReply = { kind: "ok", result: { key: OLD } };
  keys.helloReceived("alpha", present(OLD));
  await turns();
  assert.deepEqual(fleet.actions("gateway.key.store"), []);
  admitted.pop();
  keys.registryChanged();
  await turns();
  admitted.push("alpha");
  fleet.issueReply = { kind: "ok", result: { key: KEY } };
  keys.helloReceived("alpha", present(OLD));
  await turns();
  assert.deepEqual(fleet.actions("gateway.key.store").map(sent => sent.payload), [{ key: KEY }]);
  keys.stop();
});

void test("mixed recovery preserves Codex access until all balancers accept the replacement", options, async () => {
  for (const claudeDown of [false, true]) {
    const { keys, fleet } = rig();
    const codexKeys = new Set([OLD]);
    const geminiKeys = new Set<string>();
    const codex = { available: true as const, keys: [{ nodeId: "alpha", fingerprint: fingerprintOf(OLD), accepted: true }] };
    const gemini = { available: true as const, keys: [] };
    fleet.listing = { codex, gemini, ...(claudeDown ? { claude: { available: false } } : {}) };
    fleet.issueFor = payload => {
      const { only, inUseFingerprint } = payload as { only?: "gemini"; inUseFingerprint?: string };
      if (only === "gemini" && inUseFingerprint === fingerprintOf(OLD)) return { kind: "failed", reason: "gateway-key-unwritable" };
      if (only === "gemini") {
        geminiKeys.add(KEY);
        keys.reportReceived("alpha", present(OLD));
      } else codexKeys.add(KEY);
      return { kind: "ok", result: { key: KEY } };
    };
    keys.helloReceived("alpha", present(OLD));
    await turns();
    if (claudeDown) {
      assert.deepEqual(fleet.actions("gateway.key.store"), []);
      assert.ok(codexKeys.has(OLD) && !codexKeys.has(KEY));
      fleet.listing = { ...fleet.listing, claude: codex };
      keys.requestPass();
      await turns();
    }
    assert.deepEqual(fleet.actions("gateway.key.issue").map(action => action.payload), [
      { nodeId: "alpha", inUseFingerprint: fingerprintOf(OLD), only: "gemini" },
      { nodeId: "alpha", inUseFingerprint: fingerprintOf(OLD) },
      { nodeId: "alpha", inUseFingerprint: fingerprintOf(KEY), only: "gemini" },
    ]);
    const delivered = fleet.actions("gateway.key.store").map(action => (action.payload as { key: string }).key);
    assert.deepEqual(delivered, [KEY]);
    assert.ok(codexKeys.has(OLD) && delivered.every(key => codexKeys.has(key) && geminiKeys.has(key)));
    assert.deepEqual(fleet.sent.filter(sent => sent.action !== "gateway.keys.reconcile").map(sent => sent.action),
      ["gateway.key.issue", "gateway.key.issue", "gateway.key.issue", "gateway.key.store"]);
    keys.stop();
  }
});

void test("a refusing Gemini write cannot hold back a needed legacy replacement", options, async () => {
  const { keys, fleet } = rig();
  const empty = { available: true as const, keys: [] };
  fleet.listing = { claude: { available: false }, codex: empty, gemini: empty };
  fleet.issueFor = payload => {
    const { only, inUseFingerprint } = payload as { only?: "gemini"; inUseFingerprint?: string };
    if (only === "gemini") return { kind: "failed", reason: inUseFingerprint === fingerprintOf(OLD)
      ? "gateway-key-unwritable" : "gateway-key-not-accepted" };
    return { kind: "ok", result: { key: KEY } };
  };
  keys.helloReceived("alpha", present(OLD));
  await turns();
  assert.deepEqual(fleet.actions("gateway.key.store"), []);
  fleet.listing = { ...fleet.listing, claude: empty };
  keys.requestPass();
  await turns();
  assert.deepEqual(fleet.actions("gateway.key.store").map(action => action.payload), [{ key: KEY }]);
  fleet.accept("alpha", KEY);
  fleet.listing = { ...fleet.listing, gemini: empty };
  keys.reportReceived("alpha", present(KEY));
  await turns();
  assert.deepEqual(fleet.actions("gateway.key.issue").map(action => action.payload), [
    { nodeId: "alpha", inUseFingerprint: fingerprintOf(OLD), only: "gemini" },
    { nodeId: "alpha", inUseFingerprint: fingerprintOf(OLD) },
    { nodeId: "alpha", inUseFingerprint: fingerprintOf(KEY), only: "gemini" },
  ]);
  keys.stop();
});

void test("mixed recovery checks admission and reports a failed or stale enrollment", options, async () => {
  for (const outcome of ["stopped", "revoked", "refused", "changed"]) {
    const { keys, fleet, admitted, diagnostics } = rig();
    fleet.accept("alpha", OLD);
    fleet.listing = { ...fleet.listing, gemini: { available: true, keys: [] } };
    fleet.issueFor = payload => {
      const { only, inUseFingerprint } = payload as { only?: "gemini"; inUseFingerprint?: string };
      if (only === "gemini" && inUseFingerprint === fingerprintOf(OLD)) return { kind: "failed", reason: "gateway-key-unwritable" };
      if (only === undefined && outcome === "stopped") keys.stop();
      if (only === undefined && outcome === "revoked") admitted.pop();
      if (only === "gemini" && outcome === "refused") return { kind: "failed", reason: "gateway-container-unreachable" };
      if (only === "gemini" && outcome === "changed") {
        fleet.accept("alpha", KEY);
        keys.reportReceived("alpha", present(KEY));
      }
      return { kind: "ok", result: { key: KEY } };
    };
    keys.helloReceived("alpha", present(OLD));
    await turns();
    assert.deepEqual(fleet.actions("gateway.key.store"), []);
    const cancelled = outcome === "stopped" || outcome === "revoked";
    assert.equal(fleet.actions("gateway.key.issue").length, cancelled ? 2 : 3, outcome);
    assert.deepEqual(diagnostics, cancelled ? [] : [`Gemini recovery for alpha deferred (${outcome === "changed" ? "gateway-key-report-changed" : "gateway-container-unreachable"})`]);
    keys.stop();
  }
});

void test("settling Gemini recovery requests a pass for legacy work that appeared during it", options, async () => {
  const { keys, fleet } = rig();
  const held = Promise.withResolvers<GatewayKeyDispatchResult<"gateway.key.issue">>();
  fleet.accept("alpha", OLD);
  const gemini = { available: true as const, keys: [] };
  fleet.listing = { ...fleet.listing, gemini };
  fleet.issueFor = payload => {
    const { only, inUseFingerprint } = payload as { only?: "gemini"; inUseFingerprint?: string };
    if (only !== "gemini") return { kind: "ok", result: { key: KEY } };
    return inUseFingerprint === fingerprintOf(OLD) ? { kind: "failed", reason: "gateway-key-unwritable" } : held.promise;
  };
  keys.helloReceived("alpha", present(OLD));
  await turns();
  assert.equal(fleet.actions("gateway.key.issue").length, 3);
  fleet.listing = { claude: gemini, codex: gemini, gemini };
  keys.requestPass();
  await turns();
  assert.equal(fleet.actions("gateway.key.issue").length, 3);
  held.resolve({ kind: "failed", reason: "gateway-container-unreachable" });
  await turns();
  assert.deepEqual(fleet.actions("gateway.key.store").map(sent => sent.payload), [{ key: KEY }]);
  assert.deepEqual(fleet.actions("gateway.key.issue").at(-1)?.payload, { nodeId: "alpha", inUseFingerprint: fingerprintOf(OLD) });
  keys.stop();
});

void test("a legacy delivery blocks Gemini enrollment and a mixed member keeps its reported key", options, async () => {
  const { keys, fleet } = rig();
  const held = Promise.withResolvers<GatewayKeyDispatchResult<"gateway.key.store">>();
  fleet.storeReply = held.promise;
  keys.helloReceived("alpha", present(OLD));
  await turns();
  fleet.accept("alpha", OLD);
  fleet.listing = { ...fleet.listing, gemini: { available: true, keys: [] } };
  keys.requestPass();
  await turns();
  assert.equal(fleet.actions("gateway.key.issue").length, 1);
  held.resolve({ kind: "ok", result: { stored: true, fingerprint: fingerprintOf(KEY) } });
  await turns();
  keys.requestPass();
  await turns();
  assert.equal(fleet.actions("gateway.key.issue").length, 2);
  assert.deepEqual(fleet.actions("gateway.key.store").map(action => action.payload), [{ key: KEY }]);
  keys.stop();
});
