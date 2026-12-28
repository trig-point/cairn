import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { recordMoveOutcome, recordOpenMove } from "@cairn/contract/host-record";
import { setupGatewayReadinessSteps } from "../src/setup-host.ts";
import type { AgentFeedStatusMessage } from "@cairn/contract";
import type { FleetModelGateway } from "../src/admission-probe.ts";
import { checkLocalSetupGateway, checkMemberSetupGateway, type SetupGatewaySelection } from "../src/setup-gateway.ts";
import type { ModelGatewayInstallRecord } from "../src/model-gateway-record.ts";
import type { SetupCheck } from "../src/setup-types.ts";

const done: SetupCheck = { state: "done-and-ours" };
const selection: SetupGatewaySelection = { nodeId: "gateway-member", balancers: ["claude", "codex"] };
const record: ModelGatewayInstallRecord = {
  publicCaPath: "/private/gateway/ca.pem", balancers: ["codex", "claude"],
  resources: [{ kind: "volume", name: "gateway-data", created: true }],
};
const fleet: FleetModelGateway = { mode: "gateway", gatewayNodeId: "gateway-member", relayUrl: "wss://relay.example.test", balancers: ["claude", "codex"] };
const feed: AgentFeedStatusMessage = { type: "agent.feed.status", nodeId: "gateway-member", status: "feed-available", actionCapabilities: ["gateway.key.issue"] };

await test("an installed host still checks every selected gateway balancer on each rerun", async () => {
  const inspected: string[] = [];
  let current: SetupCheck = { state: "absent" };
  const inputs = { selection, installedHost: done, record, configured: selection.balancers, signal: new AbortController().signal,
    inspect: (observed: ModelGatewayInstallRecord, balancer: string, signal: AbortSignal): Promise<SetupCheck> => {
      assert.equal(observed, record); assert.equal(signal, inputs.signal);
      inspected.push(balancer); return Promise.resolve(current);
    } };
  assert.equal((await checkLocalSetupGateway(inputs)).state, "absent");
  assert.deepEqual(inspected, ["claude"]);
  current = done; inspected.length = 0;
  assert.deepEqual(await checkLocalSetupGateway(inputs), done);
  assert.deepEqual(inspected, ["claude", "codex"]);
  inspected.length = 0;
  assert.deepEqual(await checkLocalSetupGateway(inputs), done);
  assert.deepEqual(inspected, ["claude", "codex"]);
  current = { state: "absent" };
  assert.equal((await checkLocalSetupGateway(inputs)).state, "absent");
});

await test("local gateway checks preserve host refusal and reject missing, malformed or changed records", async () => {
  const inputs = { selection, installedHost: done, record: record as unknown, configured: ["claude"] as const, signal: new AbortController().signal,
    inspect: (): Promise<SetupCheck> => { throw new Error("Unexpected inspection"); } };
  for (const installedHost of [{ state: "absent" }, { state: "unknown", reason: "Unreadable" }, { state: "conflicting", reason: "Foreign service" }] as const) {
    assert.deepEqual(await checkLocalSetupGateway({ ...inputs, installedHost }), installedHost);
  }
  assert.equal((await checkLocalSetupGateway({ ...inputs, record: undefined })).state, "absent");
  for (const invalid of [null, {}, { ...record, resources: [] }, { ...record, publicCaPath: "relative.pem" }]) {
    assert.equal((await checkLocalSetupGateway({ ...inputs, record: invalid })).state, "unknown");
  }
  const legacy = { ...record }; delete legacy.balancers;
  assert.equal((await checkLocalSetupGateway({ ...inputs, record: legacy })).state, "unknown");
  assert.equal((await checkLocalSetupGateway({ ...inputs, record: { ...record, balancers: ["claude"] } })).state, "conflicting");
  assert.equal((await checkLocalSetupGateway(inputs)).state, "unknown");
});

await test("a selected Gemini balancer is checked like the others", async () => {
  const kinds = ["claude", "codex", "gemini"] as const;
  const seen: string[] = [];
  const probe = (kind: string): Promise<SetupCheck> => { seen.push(kind); return Promise.resolve(done); };
  const signal = new AbortController().signal;
  assert.deepEqual(await checkLocalSetupGateway({ selection: { ...selection, balancers: kinds }, installedHost: done, record: { ...record, balancers: kinds }, configured: kinds, signal,
    inspect: (_record, balancer) => probe(balancer) }), done);
  assert.deepEqual(await checkMemberSetupGateway({ selection: { ...selection, balancers: kinds }, relayUrl: "wss://relay.example.test",
    fleet: { ...fleet, balancers: kinds }, feed, signal, probe }), done);
  assert.deepEqual(seen, [...kinds, ...kinds]);
});

await test("member gateway readiness waits for the selected member and every balancer route", async () => {
  const calls: string[] = [];
  const inputs = { selection, relayUrl: "wss://relay.example.test", fleet, feed, signal: new AbortController().signal,
    probe: (kind: string): Promise<SetupCheck> => { calls.push(kind); return Promise.resolve(done); } };
  assert.equal((await checkMemberSetupGateway({ ...inputs, feed: undefined })).state, "absent");
  assert.equal((await checkMemberSetupGateway({ ...inputs, feed: { ...feed, status: "feed-unavailable", unavailable: "offline" } })).state, "absent");
  assert.equal(calls.length, 0);
  assert.deepEqual(await checkMemberSetupGateway(inputs), done);
  assert.deepEqual(calls, ["claude", "codex"]);
  calls.length = 0;
  assert.equal((await checkMemberSetupGateway({ ...inputs, probe: (kind) => {
    calls.push(kind); return Promise.resolve(kind === "claude" ? done : { state: "absent" });
  } })).state, "absent");
  assert.deepEqual(calls, ["claude", "codex"]);
  assert.deepEqual(await checkMemberSetupGateway(inputs), done);
  assert.equal((await checkMemberSetupGateway({ ...inputs, feed: undefined })).state, "absent");
});

await test("member gateway checks distinguish missing evidence, conflicting identity and failed probes", async () => {
  const inputs = { selection, relayUrl: "wss://relay.example.test", fleet, feed, signal: new AbortController().signal,
    probe: (): Promise<SetupCheck> => { throw new Error("Unexpected probe"); } };
  for (const changed of [{ mode: "own-logins" } as const, { ...fleet, gatewayNodeId: "another-member" }, { ...fleet, relayUrl: "wss://another.example.test" }, { ...fleet, balancers: ["claude"] as const }]) {
    assert.equal((await checkMemberSetupGateway({ ...inputs, fleet: changed })).state, "conflicting");
  }
  assert.equal((await checkMemberSetupGateway({ ...inputs, fleet: undefined })).state, "unknown");
  assert.equal((await checkMemberSetupGateway({ ...inputs, fleet: { ...fleet, balancersUnavailable: true } })).state, "unknown");
  const legacy = { ...fleet }; delete legacy.balancers;
  assert.equal((await checkMemberSetupGateway({ ...inputs, fleet: legacy })).state, "unknown");
  assert.equal((await checkMemberSetupGateway({ ...inputs, feed: { ...feed, nodeId: "another-member" } })).state, "conflicting");
  for (const unavailable of ["revoked", "version-mismatch"] as const) {
    assert.equal((await checkMemberSetupGateway({ ...inputs, feed: { ...feed, status: "feed-unavailable", unavailable } })).state, "conflicting");
  }
  const noCapabilities = { ...feed }; delete noCapabilities.actionCapabilities;
  assert.equal((await checkMemberSetupGateway({ ...inputs, feed: noCapabilities })).state, "unknown");
  assert.equal((await checkMemberSetupGateway({ ...inputs, feed: { ...feed, actionCapabilities: [] } })).state, "absent");
  assert.equal((await checkMemberSetupGateway(inputs)).state, "unknown");
  for (const reading of [{ state: "absent" }, { state: "unknown", reason: "Unavailable" }, { state: "conflicting", reason: "Wrong balancer" }] as const) {
    assert.deepEqual(await checkMemberSetupGateway({ ...inputs, probe: () => Promise.resolve(reading) }), reading);
  }
});

await test("guided setup asks the record before its Docker readiness steps", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-setup-record-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const move = { role: "gateways", number: 1, machine: "new", previousMachine: "old", by: "operator", how: "button" } as const;
  await recordOpenMove(move, environment);
  await recordMoveOutcome(move, "started", environment);
  await recordMoveOutcome(move, "done", environment);
  const config = resolveConfigFilePath(environment);
  await mkdir(dirname(config), { recursive: true });
  await writeFile(config, JSON.stringify({ daemon: { nodeId: "old" } }));
  const docker = new Proxy({}, { get: () => assert.fail("Docker was asked") });
  const setup = { environment, platform: "darwin", docker, answers: { role: "host", nodeId: "old", destination: { modelGatewayMachine: "old" } } };
  const steps = setupGatewayReadinessSteps().filter((step) => step.applies(setup as never));
  assert.ok(steps.length > 0);
  for (const step of steps) assert.deepEqual(await step.check(setup as never, new AbortController().signal), { state: "unknown", reason: "new runs the gateways." });
});
