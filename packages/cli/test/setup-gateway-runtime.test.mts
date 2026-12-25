import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import { test, mock } from "node:test";
import * as connector from "@cairn/connector";
import { resolveFleetStatePath } from "@cairn/contract/config";
import { gatewayCleanupPaths } from "@cairn/contract/fleet";
import { buildInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import * as files from "../src/admission-files.ts";
import * as records from "../src/host-install-record.ts";
import * as readiness from "../src/host-install-readiness.ts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";

const environment = { HOME: "/tmp/setup-gateway-relay-fixture" };
const paths = resolveHostInstallPaths(environment, "host");
const raw = buildInstallConfig({ role: "host", nodeId: "host", browserOrigin: "https://browser.example.test", tunnelName: "scratch", environment });
const config = { ...raw, tunnel: { ...raw.tunnel, relayHostname: "relay.example.test" },
  modelRelay: { bindHost: "127.0.0.1", port: 8794, gatewayNodeId: "member", balancers: ["claude"] } };
let reach: connector.GatewayReach = { reachable: true };
const cancel: () => void = () => undefined;
let probes = 0;
mock.module("@cairn/connector", { namedExports: { ...connector, probeRelayStream: () => { probes += 1; cancel(); return Promise.resolve(reach); } } });
const identity = { pid: 41, incarnation: "running" }, KEY = "a".repeat(64);
const accepted = { available: true, keys: [{ nodeId: "member", fingerprint: KEY, accepted: true }] };
const pass = { version: 1, ...identity, gatewayNodeId: "member", generation: 7, admitted: ["host", "member"], result: { claude: accepted } as Record<string, unknown> };
let saved: unknown = pass;
const keyFiles = gatewayCleanupPaths(resolveFleetStatePath(undefined, environment));
mock.module("../src/admission-files.ts", { namedExports: { ...files, readAdmissionSnapshot: () => Promise.resolve({ kind: "present", snapshot: { generation: 7 } }),
  readProtectedText: (path: string) => path === keyFiles.instance ? Promise.resolve(JSON.stringify(identity)) : path === keyFiles.status ? Promise.resolve(saved === undefined ? undefined : JSON.stringify(saved)) : Promise.resolve(JSON.stringify(path === paths.configPath ? config : { nodeId: "host", secret: "synthetic-machine-secret" })) } });
mock.module("../src/host-install-record.ts", { namedExports: { ...records, readInstallRecord: () => Promise.resolve({ fleetModelGateway: "gateway" }) } });
mock.module("../src/host-install-readiness.ts", { namedExports: { ...readiness, observeGatewayFeed: () => Promise.resolve({ nodeId: "member", status: "feed-available", actionCapabilities: ["gateway.key.issue"] }) } });
const { checkSetupGateway } = await import("../src/setup-gateway-runtime.ts");
const answers: SetupAnswers = { version: 1, role: "host", nodeId: "host", agents: [], gatewayKinds: ["claude"],
  destination: { hostNodeId: "host", uplinkUrl: "wss://uplink.example.test/connector", reviewResearchHost: "host", corpusRepository: "git@github.com:tester/corpus.git", modelGatewayMachine: "member" },
  cloudflare: { domain: "example.test", browserHostname: "browser.example.test", uplinkHostname: "uplink.example.test", relayHostname: "relay.example.test", allowedEmail: "tester@example.test" } };
const context = { answers, environment, platform: "darwin" as const, repositoryRoot: "/checkout", docker: ABSENT_DOCKER };
await test("gateway check preserves the public home-directory refusal", async () => {
  assert.deepEqual(await checkSetupGateway({ ...context, environment: {} }, { role: "host", nodeId: "host", overwrite: false }, new AbortController().signal),
    { state: "unknown", reason: "Cannot resolve the home directory. Set HOME to an absolute directory." });
});
const cases: readonly [connector.GatewayReach, string][] = [
  [{ reachable: true }, "done-and-ours"],
  [{ reachable: false, hop: "relay", detail: "unauthorized (401)" }, "unknown"],
  [{ reachable: false, hop: "relay", detail: "forbidden (403)" }, "unknown"],
  [{ reachable: false, hop: "relay", detail: "no answer within 5000 ms" }, "absent"],
  [{ reachable: false, hop: "relay", detail: "no answer" }, "absent"],
  [{ reachable: false, hop: "relay", detail: "ECONNRESET" }, "absent"],
  [{ reachable: false, hop: "gateway", detail: "gateway-offline (503)" }, "absent"],
  [{ reachable: false, hop: "balancer", detail: "balancer-unreachable (502)" }, "absent"],
];
for (const [reading, state] of cases) {
  await test(`member gateway relay mapping: ${JSON.stringify(reading)}`, async () => {
    reach = reading; probes = 0;
    const result = await checkSetupGateway(context, { role: "host", nodeId: "host", overwrite: false }, new AbortController().signal);
    assert.equal(probes, 1);
    assert.deepEqual(result, state === "unknown" ? { state, reason: "The relay refused this host's credential." } : { state });
  });
}
for (const [label, reading, state] of [
  ["accepted now", pass, "done-and-ours"],
  ["not looked at yet", undefined, "absent"],
  ["refused", { ...pass, result: { claude: { ...accepted, keys: [{ nodeId: "member", fingerprint: KEY, accepted: false }] } } }, "absent"],
  ["another machine's", { ...pass, result: { claude: { ...accepted, keys: [{ nodeId: "host", fingerprint: KEY, accepted: true }] } } }, "absent"],
  ["accepted by another kind of gateway only", { ...pass, result: { codex: accepted } }, "absent"],
  ["accepted before the member was admitted again", { ...pass, generation: 6 }, "absent"],
  ["accepted on the machine that had the gateway before", { ...pass, gatewayNodeId: "old-member", admitted: ["host", "member", "old-member"] }, "absent"],
  ["accepted before the host's service restarted", { ...pass, incarnation: "earlier" }, "absent"],
  ["in a file that cannot be read", { version: 2 }, "unknown"],
] as const) await test(`CAI-6887 the host reads a member's gateway key that is ${label}`, async () => {
  reach = { reachable: true }; saved = reading;
  const result = await checkSetupGateway(context, { role: "host", nodeId: "host", overwrite: false }, new AbortController().signal);
  assert.equal(result.state, state, JSON.stringify(result));
});
