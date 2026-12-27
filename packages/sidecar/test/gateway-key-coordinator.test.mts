import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { GatewayBalancerListing, GatewayKeyReport, GatewayKeysReconcileActionResult, ModelBalancerId } from "@cairn/contract/fleet";
import {
  GatewayKeyCoordinator,
  type GatewayKeyAction,
  type GatewayKeyDispatch,
  type GatewayKeyDispatchResult,
  type GatewayKeyTimer,
} from "../src/gateway-keys/coordinator.ts";
import { composeGatewayKeys } from "../src/gateway-keys/compose.ts";
import { dispatchGatewayKeyAction } from "../src/gateway-keys/dispatch.ts";
import { GatewayPause } from "../src/gateway-pause.ts";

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

  public listFailure?: Readonly<{ kind: "failed"; reason: string; refused?: true }>;

  public readonly dispatch: GatewayKeyDispatch = async (nodeId, action, payload) => {
    this.sent.push({ nodeId, action, payload });
    if (action === "gateway.keys.reconcile" && this.listFailure !== undefined) return this.listFailure;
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

type Rig = Readonly<{ keys: GatewayKeyCoordinator; fleet: ScriptedFleet; timer: SteppedTimer; diagnostics: string[]; admitted: string[]; offline: Set<string> }>;

function rig(balancers?: readonly ("claude" | "codex" | "gemini")[]): Rig {
  const fleet = new ScriptedFleet();
  const timer = new SteppedTimer();
  const diagnostics: string[] = [];
  const admitted = ["gateway", "alpha"];
  const offline = new Set<string>();
  const keys = new GatewayKeyCoordinator({
    gatewayNodeId: "gateway",
    balancers,
    dispatch: fleet.dispatch,
    admittedNodeIds: () => admitted,
    isReady: (nodeId) => !offline.has(nodeId),
    timer,
    onDiagnostic: (message) => diagnostics.push(message),
  });
  return { keys, fleet, timer, diagnostics, admitted, offline };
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
/** Runs the next regular pass, one interval later. */
async function nextPass(timer: SteppedTimer): Promise<void> {
  timer.fireNext();
  await turns();
}

void test("a balancer that keeps failing is shown after two pass intervals, and a good pass clears it", options, async () => {
  const { keys, fleet, timer } = rig();
  const healthy = { expected: ["claude", "codex"] as const, ...fleet.listing };
  fleet.listing = healthy;
  fleet.listing = { ...healthy, codex: { available: false, failure: "container-mismatch" } };
  for (let extra = 0; extra < 4; extra += 1) {
    keys.requestPass();
    await turns();
  }
  assert.deepEqual(keys.failures(), [], "several passes at once");
  await nextPass(timer);
  assert.deepEqual(keys.failures(), [], "one interval");
  await nextPass(timer);
  assert.deepEqual(keys.failures(), [{ nodeId: "gateway", balancer: "codex", reason: "container-mismatch", removedNodeIds: [], withoutKeyNodeIds: [] }]);
  fleet.listing = healthy;
  keys.requestPass();
  await turns();
  assert.deepEqual(keys.failures(), []);
  keys.stop();
});

const LEGACY = ["claude", "codex"] as const;
const EMPTY = { available: true, keys: [] } as const;
const listing = (codex: GatewayBalancerListing = EMPTY): GatewayKeysReconcileActionResult =>
  ({ expected: LEGACY, claude: EMPTY, codex });
const failed = (balancer: ModelBalancerId, reason: string, removedNodeIds: string[] = [], withoutKeyNodeIds: string[] = []) =>
  ({ nodeId: "gateway", balancer, reason, removedNodeIds, withoutKeyNodeIds });
const removal = (nodeId: string, reason: "probe-unknown" | "raw-key-unavailable" | "unavailable") =>
  ({ nodeId, fingerprint: fingerprintOf(OLD), ...(reason === "unavailable" ? {} : { storeAbsent: true }), reason });
const listedKey = (nodeId: string) => ({ nodeId, fingerprint: fingerprintOf(OLD), accepted: true });
const noKey = LEGACY.map((balancer) => failed(balancer, "key-not-given", [], ["alpha"]));

/** Each step is followed by a pass, one interval after the step before it. */
type Step = (rigged: Rig) => void;
const lists = (result: GatewayKeysReconcileActionResult): Step => ({ fleet }) => { fleet.listing = result; };
const waits: Step = () => undefined;
const joins = (nodeId: string): Step => ({ keys }) => { keys.helloReceived(nodeId, missing); };
const geminiDown = lists({ ...listing(), expected: [...LEGACY, "gemini"], gemini: { available: false, failure: "store-unreadable" } });
const unexpected = lists({ claude: EMPTY, codex: EMPTY });

const rows: readonly Readonly<{ name: string; balancers?: readonly ModelBalancerId[]; steps: readonly Step[]; shows: unknown }>[] = [
  { name: "a refused issue while every listing succeeds", steps: [
    (rigged) => { lists(listing())(rigged); rigged.fleet.issueReply = { kind: "failed", reason: "gateway-key-not-accepted", refused: true }; joins("alpha")(rigged); },
    waits, waits], shows: noKey },
  { name: "a store that fails on the machine", steps: [
    (rigged) => { lists(listing())(rigged); rigged.fleet.storeReply = Promise.resolve({ kind: "failed", reason: "gateway-key-unwritable" }); joins("alpha")(rigged); },
    waits, waits], shows: noKey },
  { name: "a new machine that gets its key within the two minutes", steps: [
    (rigged) => { lists(listing())(rigged); joins("alpha")(rigged); },
    ({ keys, fleet }) => {
      fleet.listing = { expected: LEGACY, claude: { available: true, keys: [listedKey("alpha")] }, codex: { available: true, keys: [listedKey("alpha")] } };
      keys.reportReceived("alpha", present(OLD));
    }, waits], shows: [] },
  { name: "two machines joining one after the other", steps: [
    (rigged) => { lists(listing())(rigged); joins("alpha")(rigged); },
    (rigged) => {
      rigged.admitted.push("beta");
      rigged.fleet.listing = { expected: LEGACY, claude: { available: true, keys: [listedKey("alpha")] }, codex: { available: true, keys: [listedKey("alpha")] } };
      rigged.keys.reportReceived("alpha", present(OLD));
      joins("beta")(rigged);
    }, waits], shows: [] },
  { name: "a failed Gemini lookup after Gemini failed", balancers: LEGACY, steps: [geminiDown, unexpected, unexpected],
    shows: [failed("gemini", "install-unreadable")] },
  { name: "a failed Gemini lookup with Gemini never seen", balancers: LEGACY, steps: [unexpected, waits, waits],
    shows: [failed("gemini", "install-unreadable")] },
  { name: "a failed Gemini lookup on a gateway with only Gemini", balancers: ["gemini"], steps: [lists({}), waits, waits],
    shows: [failed("gemini", "install-unreadable")] },
  { name: "a removal the balancer has not confirmed", steps: [lists(listing({ ...EMPTY, cleanup: [removal("beta", "probe-unknown")] })), waits, waits],
    shows: [failed("codex", "delete-unconfirmed", ["beta"])] },
  { name: "an absent key that can no longer be tested", steps: [lists(listing({ ...EMPTY, cleanup: [removal("beta", "raw-key-unavailable")] })), waits, waits],
    shows: [] },
  { name: "a removed machine's key, still named when the balancer stops listing", steps: [
    lists(listing({ available: true, keys: [listedKey("beta")] })), waits,
    // An unreadable balancer reports every machine ever removed, so those names prove nothing.
    lists(listing({ available: false, failure: "store-unreadable", cleanup: [removal("gamma", "unavailable")] }))],
    shows: [failed("codex", "store-unreadable", ["beta"])] },
  { name: "a refusal from the gateway machine", balancers: LEGACY, steps: [
    ({ fleet }) => { fleet.listFailure = { kind: "failed", reason: "gateway-key-unwritable", refused: true }; }, waits, waits],
    shows: LEGACY.map((balancer) => failed(balancer, "refused")) },
  { name: "no answer from the gateway machine", balancers: LEGACY, steps: [
    ({ fleet }) => { fleet.listFailure = { kind: "failed", reason: "offline" }; }, waits, waits],
    shows: LEGACY.map((balancer) => failed(balancer, "no-answer")) },
  { name: "no answer with no balancer known", steps: [
    ({ fleet }) => { fleet.listFailure = { kind: "failed", reason: "offline" }; }, waits, waits], shows: undefined },
];

void test("a balancer shows each kind of key work that has stayed unconfirmed for two intervals", options, async () => {
  for (const row of rows) {
    const rigged = rig(row.balancers);
    for (const [index, step] of row.steps.entries()) {
      step(rigged);
      if (index === 0) rigged.keys.requestPass();
      else rigged.timer.fireNext();
      await turns();
    }
    const shown = rigged.keys.failures();
    assert.deepEqual(shown, row.shows, row.name);
    assert.ok(!JSON.stringify(shown ?? []).includes(fingerprintOf(OLD).slice(0, 12)), row.name);
    rigged.keys.stop();
  }
});

const unreadable = lists(listing({ available: false, failure: "store-unreadable" }));

/** Runs each step and its pass, the first at once and each later one an interval on. */
async function play(rigged: Rig, steps: readonly Step[], first = true): Promise<void> {
  for (const [index, step] of steps.entries()) {
    step(rigged);
    if (first && index === 0) rigged.keys.requestPass();
    else rigged.timer.fireNext();
    await turns();
  }
}

void test("a balancer failure that ends with a machine still without a key goes on until the key is accepted", options, async () => {
  const rigged = rig(LEGACY);
  await play(rigged, [unreadable, waits, waits, (current) => { lists(listing())(current); joins("alpha")(current); }]);
  // Claude never failed, so there the new machine has only its own young clock.
  assert.deepEqual(rigged.keys.failures(), [failed("codex", "key-not-given", [], ["alpha"])]);
  await play(rigged, [({ keys, fleet }) => {
    fleet.listing = { expected: LEGACY, claude: { available: true, keys: [listedKey("alpha")] }, codex: { available: true, keys: [listedKey("alpha")] } };
    keys.reportReceived("alpha", present(OLD));
  }], false);
  assert.deepEqual(rigged.keys.failures(), []);
  rigged.keys.stop();
});

void test("a missing-key name goes when the machine goes offline or reports another key while the balancer cannot be listed", options, async () => {
  for (const [change, then] of [
    ["offline", ({ offline }: Rig) => { offline.add("alpha"); }],
    ["another key", ({ fleet, keys }: Rig) => {
      // Claude can be listed and accepts the new key, so only Codex is left unchecked.
      fleet.listing = { ...fleet.listing, claude: { available: true, keys: [{ ...listedKey("alpha"), fingerprint: fingerprintOf(KEY) }] } };
      keys.reportReceived("alpha", present(KEY));
    }],
  ] as const) {
    const rigged = rig(LEGACY);
    await play(rigged, [(current) => { lists(listing())(current); joins("alpha")(current); }, waits, waits]);
    assert.deepEqual(rigged.keys.failures(), noKey, change);
    await play(rigged, [(current) => { unreadable(current); then(current); }, waits, waits], false);
    assert.deepEqual(rigged.keys.failures(), [failed("codex", "store-unreadable")], change);
    rigged.keys.stop();
  }
});

void test("a key that no good listing accepts is named although the machine reports another one each time", options, async () => {
  const rigged = rig(LEGACY);
  const reports = (key: string): Step => ({ keys }) => { keys.reportReceived("alpha", present(key)); };
  await play(rigged, [(current) => { lists(listing())(current); joins("alpha")(current); }, reports(OLD), reports(KEY)]);
  assert.deepEqual(rigged.keys.failures(), noKey);
  rigged.keys.stop();
});

void test("only a refusal the gateway machine sent is marked as refused", options, async () => {
  for (const [cause, expected] of [["reply", true], ["socket-not-open", undefined]] as const) {
    const authority = { dispatch: () => ({ kind: "dispatched", settled: Promise.resolve({ settlement: { outcome: "refused", cause, reason: cause } }) }) };
    const answer = await dispatchGatewayKeyAction(authority as never, { actionCapabilitiesFor: () => ["gateway.keys.reconcile"] },
      "gateway", "gateway.keys.reconcile", {});
    assert.equal(answer.kind, "failed", cause);
    assert.equal(answer.kind === "failed" ? answer.refused : null, expected, cause);
  }
});

void test("no list is given before a pass or after a skipped one, and a running failure keeps its start", options, async () => {
  const { keys, fleet, timer, admitted } = rig(["claude", "codex"]);
  assert.equal(keys.failures(), undefined, "before the first pass");
  fleet.listing = { expected: ["claude", "codex"], ...fleet.listing, codex: UNREADABLE };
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
  assert.deepEqual(keys.failures(), [failed("codex", "store-unreadable")]);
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

void test("no pass and no key while the gateways move, and a lost key issue holds the pause until its deadline", options, async () => {
  const fleet = new ScriptedFleet();
  const timer = new SteppedTimer();
  let moving = false;
  const clock = { now: 0 };
  const pause = new GatewayPause({ paused: () => Promise.resolve(moving), now: () => clock.now });
  clock.now = 100_000;
  const keys = new GatewayKeyCoordinator({ gatewayNodeId: "gateway", dispatch: fleet.dispatch, admittedNodeIds: () => ["gateway", "alpha"],
    isReady: () => true, timer, onDiagnostic: () => undefined, pause: { gate: pause, actionMilliseconds: 50_000 } });
  fleet.issueReply = { kind: "failed", reason: "unknown after deadline" };
  keys.helloReceived("alpha", missing);
  await turns();
  assert.equal(fleet.actions("gateway.key.issue").length, 1);
  moving = true;
  assert.deepEqual(await pause.state(), { state: "waiting", waitingOn: ["key-pass", "key-issue"] });
  const before = fleet.sent.length;
  timer.fireNext();
  await turns();
  assert.equal(fleet.sent.length, before);
  clock.now += 51_000;
  assert.deepEqual(await pause.state(), { state: "reached", waitingOn: [] });
  moving = false;
  fleet.issueReply = { kind: "ok", result: { key: KEY } };
  timer.fireNext();
  await turns();
  assert.equal(fleet.actions("gateway.key.store").length, 1);
  keys.stop();
});

void test("each send of a recovery has its own hold: a move between two refuses the second, and a refused second is waited for in full", options, async () => {
  for (const second of ["refused-by-the-move", "refused-by-the-machine"] as const) {
    const fleet = new ScriptedFleet();
    let moving = false;
    const clock = { now: 0 };
    const pause = new GatewayPause({ paused: () => Promise.resolve(moving), now: () => clock.now });
    clock.now = 100_000;
    const keys = new GatewayKeyCoordinator({ gatewayNodeId: "gateway", dispatch: fleet.dispatch, admittedNodeIds: () => ["gateway", "alpha"],
      isReady: () => true, timer: new SteppedTimer(), onDiagnostic: () => undefined, pause: { gate: pause, actionMilliseconds: 50_000 } });
    const codex = { available: true as const, keys: [{ nodeId: "alpha", fingerprint: fingerprintOf(OLD), accepted: true }] };
    fleet.listing = { codex, gemini: { available: true, keys: [] } };
    fleet.issueFor = (payload) => {
      const { only, inUseFingerprint } = payload as { only?: "gemini"; inUseFingerprint?: string };
      if (only === "gemini" && inUseFingerprint === fingerprintOf(OLD)) return { kind: "failed", reason: "gateway-key-unwritable" };
      if (only === "gemini") return { kind: "failed", reason: "gateway-container-unreachable", refused: true };
      clock.now = 130_000;
      moving = second === "refused-by-the-move";
      return { kind: "ok", result: { key: KEY } };
    };
    keys.helloReceived("alpha", present(OLD));
    await turns();
    assert.equal(fleet.actions("gateway.key.issue").length, second === "refused-by-the-move" ? 2 : 3, second);
    assert.deepEqual(fleet.actions("gateway.key.store"), []);
    moving = true;
    clock.now = second === "refused-by-the-move" ? 151_000 : 180_999;
    assert.equal((await pause.state()).state, second === "refused-by-the-move" ? "reached" : "waiting", second);
    clock.now = 181_000;
    assert.equal((await pause.state()).state, "reached", second);
    keys.stop();
  }
});

/** A coordinator behind a pause on a stepped clock, past the wait a start of the host adds. */
function paused(dispatch: (fleet: ScriptedFleet) => GatewayKeyDispatch = (fleet) => fleet.dispatch, admitted = () => ["gateway", "alpha"]) {
  const state = { moving: false, now: 0 };
  const fleet = new ScriptedFleet();
  const timer = new SteppedTimer();
  const diagnostics: string[] = [];
  const pause = new GatewayPause({ paused: () => Promise.resolve(state.moving), now: () => state.now });
  state.now = 100_000;
  const keys = new GatewayKeyCoordinator({ gatewayNodeId: "gateway", balancers: LEGACY, dispatch: dispatch(fleet), admittedNodeIds: admitted,
    isReady: () => true, timer, onDiagnostic: (message) => diagnostics.push(message), pause: { gate: pause, actionMilliseconds: 50_000 } });
  return { state, fleet, timer, diagnostics, pause, keys };
}

void test("an ok answer keeps the hold until its time is over, for a delete the gateway has not confirmed too", options, async () => {
  const { state, fleet, pause, keys } = paused();
  fleet.listing = { ...listing(), codex: { ...EMPTY, cleanup: [{ nodeId: "beta", fingerprint: fingerprintOf(OLD), storeAbsent: true, reason: "delete-unconfirmed" }] } } as never;
  keys.requestPass();
  await turns();
  state.moving = true;
  state.now += 50_999;
  assert.deepEqual(await pause.state(), { state: "waiting", waitingOn: ["key-pass"] });
  state.now += 1;
  assert.deepEqual(await pause.state(), { state: "reached", waitingOn: [] });
  keys.stop();
});

void test("a key send that never left this host holds nothing", options, async () => {
  const { state, pause, keys } = paused(() => () => Promise.resolve({ kind: "failed", reason: "unsupported", unsent: true }));
  keys.requestPass();
  await turns();
  state.moving = true;
  assert.deepEqual(await pause.state(), { state: "reached", waitingOn: [] });
  keys.stop();
});

void test("a pass the gateway machine refuses during a move is skipped, not counted as a failure", options, async () => {
  for (const moveOpens of [true, false]) {
    const crossing = paused((fleet) => async (nodeId, action, payload) => {
      crossing.state.moving = moveOpens;
      fleet.listFailure = { kind: "failed", reason: "busy", refused: true };
      return await fleet.dispatch(nodeId, action, payload);
    });
    for (let pass = 0; pass < 4; pass += 1) {
      crossing.state.moving = false;
      if (pass === 0) crossing.keys.requestPass();
      else crossing.timer.fireNext();
      await turns();
    }
    assert.deepEqual(crossing.keys.failures(), moveOpens ? undefined : LEGACY.map((balancer) => failed(balancer, "refused")), String(moveOpens));
    crossing.keys.stop();
  }
});

void test("an error in a pass or in an issue is reported and the coordinator goes on", options, async () => {
  let registryFails = true;
  const broken = paused(undefined, () => { if (registryFails) throw new Error("made up"); return ["gateway", "alpha"]; });
  broken.keys.requestPass();
  await turns();
  assert.deepEqual(broken.diagnostics, ["gateway key pass failed (Error: made up); the next pass retries"]);
  registryFails = false;
  broken.fleet.issueFor = () => Promise.reject(new Error("made up too"));
  broken.keys.helloReceived("alpha", missing);
  await turns();
  assert.deepEqual(broken.diagnostics.slice(1), ["gateway key for alpha not delivered (Error: made up too); the next pass retries"]);
  broken.keys.stop();
});

void test("an unreadable record keeps a real failure and its notice, and a failed list its own reason", options, async () => {
  for (const unreadFromTheStart of [true, false]) {
    let answer: boolean | "unread" = unreadFromTheStart ? "unread" : false;
    const pause = new GatewayPause({ paused: () => Promise.resolve(answer) });
    const fleet = new ScriptedFleet();
    const timer = new SteppedTimer();
    const keys = new GatewayKeyCoordinator({ gatewayNodeId: "gateway", balancers: LEGACY, admittedNodeIds: () => ["gateway", "alpha"],
      dispatch: async (nodeId, action, payload) => {
        answer = "unread";
        fleet.listFailure = { kind: "failed", reason: "busy", refused: true };
        return await fleet.dispatch(nodeId, action, payload);
      },
      isReady: () => true, timer, onDiagnostic: () => undefined, pause: { gate: pause, actionMilliseconds: 50_000 } });
    for (let pass = 0; pass < 4; pass += 1) {
      if (!unreadFromTheStart) answer = false;
      if (pass === 0) keys.requestPass();
      else timer.fireNext();
      await turns();
    }
    const reason = unreadFromTheStart ? "no-answer" : "refused";
    assert.deepEqual(keys.failures(), LEGACY.map((balancer) => failed(balancer, reason)), reason);
    const list = { status: "unavailable", reason: "read-failed" };
    assert.deepEqual(await pause.explain(list), list);
    keys.stop();
  }
});

void test("the composed key coordinator sends nothing to the gateway machine while the gateways move", options, async () => {
  for (const moving of [false, true]) {
    const sent: unknown[] = [];
    const reconciled = Promise.withResolvers<void>();
    const paused = Promise.withResolvers<void>();
    const keys = composeGatewayKeys({ gatewayNodeId: "gateway", balancers: LEGACY, uplinkConfigured: true, fleetStateReadable: true,
      authority: () => ({ controlReadiness: () => ({ acknowledgedFence: 0 }),
        dispatch: (...args: unknown[]) => { sent.push(args[2]); reconciled.resolve(); return { kind: "refused", reason: "offline" }; } }) as never,
      uplink: () => ({ actionCapabilitiesFor: () => ["gateway.keys.reconcile"] as never }),
      registry: { snapshot: { generation: 1, admitted: [{ nodeId: "gateway" }] }, admittedGenerations: () => new Map([["gateway", 1]]) } as never,
      onDiagnostic: () => undefined,
      pause: new GatewayPause({ paused: () => { paused.resolve(); return Promise.resolve(moving); } }) })!;
    try {
      keys.requestPass();
      await (moving ? paused.promise : reconciled.promise);
      await turns();
      assert.deepEqual(sent, moving ? [] : ["gateway.keys.reconcile"]);
    } finally { keys.stop(); }
  }
});
