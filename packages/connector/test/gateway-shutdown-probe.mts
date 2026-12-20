import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { withNativeFileHelper } from "@cairn/host-service";
import { shutdownConnector } from "../src/bin.ts";
import { ShutdownBudget } from "../src/shutdown.ts";
import { machineGatewayKeys, keyFingerprint } from "../src/model-gateway/key-actions.ts";
import { deferred, shutdownFixture, waitForShutdownPhase } from "./support/shutdown-fixture.mts";
import { acquireNodeLock, NodeLockUnavailableError } from "../src/actions/node-lock.ts";
import { BalancerKeyAdmin } from "../src/model-gateway/balancer-keys.ts";
import { FakeBalancers, SteppedClock } from "./support/gateway-balancers.mts";
import { fixtureWindowsPrivacy } from "./support/native-private-fixture.mts";

const root = process.argv[2]!;
const balancers = new FakeBalancers({ claude: "gw-teamclaude", codex: "gw-codex-lb" });
if (process.argv[3] === "quiet") {
  await shutdownConnector({ connectorStop: () => Promise.resolve(), relayClose: () => undefined, gatewayStop: () => undefined, codexStop: () => undefined }).run();
  process.once("beforeExit", () => { process.stdout.write("natural exit\n"); });
  process.disconnect();
} else if (process.argv[3] === "exit-before-ready") { process.disconnect(); process.exitCode = 23; }
else if (process.argv[3] === "holder") await withNativeFileHelper(hold);
else { process.on("message", () => { void withNativeFileHelper(attempt); }); process.send?.("ready"); }
async function attempt() {
  try {
    const lock = await acquireNodeLock({ stateRoot: root, nodeId: "gateway", onCompromised: () => undefined });
    const admin = new BalancerKeyAdmin({ docker: balancers.docker, probes: balancers.probes, clock: new SteppedClock(),
      containers: { claude: "gw-teamclaude", codex: "gw-codex-lb" }, ports: { claude: 3456, codex: 2455 },
      keyRecords: { path: join(root, "records", "keys.json"), windowsPrivacy: fixtureWindowsPrivacy }, generateKey: () => "fixture-beta-shutdown-key-0001" });
    const result = await admin.issue("beta").finally(() => lock.release());
    process.send?.(result.kind);
  } catch (error) {
    if (!(error instanceof NodeLockUnavailableError)) throw error;
    process.send?.("locked");
  }
}
async function hold() {
  const path = join(root, "records", "keys.json");
  const key = randomBytes(24).toString("hex");
  await mkdir(join(root, "records"), { mode: 0o700 });
  await writeFile(path, JSON.stringify({ version: 1, keys: [{ nodeId: "departed", key, fingerprint: keyFingerprint(key) }] }), { mode: 0o600 });
  const paused = deferred();
  const never = deferred();
  const clock = new SteppedClock();
  const budget = new ShutdownBudget(clock);
  const admin = new BalancerKeyAdmin({ docker: balancers.docker, probes: balancers.probes, clock,
    containers: { claude: "gw-teamclaude", codex: "gw-codex-lb" }, ports: { claude: 3456, codex: 2455 }, keyRecords: { path, windowsPrivacy: fixtureWindowsPrivacy },
    rejectionProbes: { claude: () => Promise.resolve("rejected" as const), codex: async () => { paused.resolve(); await never.promise; return "rejected"; } } });
  const keys = machineGatewayKeys({ nodeId: "gateway", clientKeyPath: join(root, "client.key"), admin });
  const nodeLock = await acquireNodeLock({ stateRoot: root, nodeId: "gateway", onCompromised: () => undefined });
  const connector = shutdownFixture({ nodeLock, gatewayKeys: keys, shutdown: budget });
  const reconciling = keys.reconcile(["gateway"], 41);
  await waitForShutdownPhase(paused.promise, reconciling, "holder gateway reconcile");
  const shutdown = shutdownConnector({ budget, unref: () => undefined, connectorStop: () => connector.stop(),
    relayClose: () => undefined, gatewayStop: () => { process.send?.("gateway stopped"); }, codexStop: () => undefined,
    stderr: (line) => { process.send?.(line); } });
  process.on("message", (message) => {
    if (message === "stop") void shutdown.run().then((pending) => { process.send?.({ pending }); });
    else clock.fireNext();
    setImmediate(() => { process.send?.({ now: clock.now() }); });
  });
  process.send?.("ready");
}
