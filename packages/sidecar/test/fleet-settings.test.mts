import assert from "node:assert/strict";
import { test } from "node:test";
import { CONNECTOR_PROTOCOL_VERSION, parseSidecarFrame, serializeFrame, type ConnectorToSidecarFrame,
  type FleetDefaults, type FleetSettings, type SidecarToConnectorFrame } from "@cairn/contract/fleet";
import { modelDefaultsVersion } from "@cairn/fleet-settings";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { memoryUplink, type MemoryUplink } from "./connector-uplink-memory-transport.mts";
import { startUplink } from "./connector-uplink-harness.mts";
import { withBoundedUplinkFixture } from "./connector-uplink-test-deadline.mts";

const CREDENTIAL = { nodeId: "node-settings", secret: "node-settings-credential" };
const FIRST_VERSION = modelDefaultsVersion({ MODEL_ROLE: "gpt-6.1-sol" });
const SECOND_VERSION = modelDefaultsVersion({ MODEL_ROLE: "gpt-6-luna" });
const SETTINGS: FleetSettings = { family: "models", appliedVersion: null, pinned: ["MODEL_ROLE"], recordState: "present", freshness: "current" };

function openLeg(memory: MemoryUplink, hazard: "none" | "ignores-close" = "none") {
  const socket = memory.dialRawLeg(CREDENTIAL.secret, hazard);
  assert.ok(socket);
  const frames: SidecarToConnectorFrame[] = [];
  socket.onMessage((text) => frames.push(parseSidecarFrame(text)));
  const send = (frame: ConnectorToSidecarFrame): void => socket.send(serializeFrame(frame));
  send({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf", daemonProtocolVersion: 20 });
  return {
    socket, frames, send,
    heartbeat(nonce: string, fleetSettings?: FleetSettings) {
      send({ type: "connector.heartbeat", nonce, sentAtMilliseconds: 1, ...(fleetSettings === undefined ? {} : { fleetSettings }) });
      const ack = frames.find((frame) => frame.type === "connector.heartbeat.ack" && frame.nonce === nonce);
      assert.ok(ack && ack.type === "connector.heartbeat.ack", `heartbeat ${nonce} acknowledged`);
      return ack;
    },
  };
}

void test("fleet defaults reach only current control legs and retry until their applied version matches", async () => {
  await withBoundedUplinkFixture(async (register) => {
    const memory = memoryUplink((secret) => secret === CREDENTIAL.secret ? CREDENTIAL.nodeId : undefined);
    let defaults: FleetDefaults = { family: "models", version: FIRST_VERSION, values: { MODEL_ROLE: "gpt-6.1-sol" } };
    const server = await startUplink(register, { bindHost: "127.0.0.1", port: 0, verifier: new StaticMachineRegistry([CREDENTIAL]),
      helloTimeoutMs: 2000, transportFactory: memory.transportFactory, fleetDefaultsFor: () => defaults });
    return { memory, server, changeDefaults: () => { defaults = { ...defaults, version: SECOND_VERSION, values: { MODEL_ROLE: "gpt-6-luna" } }; } };
  }, async ({ memory, server, changeDefaults }) => {
    const control = openLeg(memory, "ignores-close");
    assert.equal(control.heartbeat("unassigned", SETTINGS).fleetDefaults, undefined);
    assert.equal(server.fleetSettingsFor(CREDENTIAL.nodeId), undefined);
    control.send({ type: "connector.feed.status", status: "feed-available" });
    assert.equal(control.heartbeat("first", SETTINGS).fleetDefaults?.version, FIRST_VERSION);
    assert.equal(control.heartbeat("retry", SETTINGS).fleetDefaults?.version, FIRST_VERSION);
    assert.equal(control.heartbeat("applied", { ...SETTINGS, appliedVersion: FIRST_VERSION }).fleetDefaults, undefined);
    assert.equal(control.heartbeat("stale", { ...SETTINGS, appliedVersion: FIRST_VERSION, freshness: "stale" }).fleetDefaults?.version, FIRST_VERSION);
    assert.equal(control.heartbeat("failed", { ...SETTINGS, appliedVersion: FIRST_VERSION, error: "apply-failed" }).fleetDefaults?.version, FIRST_VERSION);
    assert.equal(control.heartbeat("recovered", { ...SETTINGS, appliedVersion: FIRST_VERSION }).fleetDefaults, undefined);
    changeDefaults();
    assert.equal(control.heartbeat("changed", { ...SETTINGS, appliedVersion: FIRST_VERSION }).fleetDefaults?.version, SECOND_VERSION);
    const opened = server.open({ nodeId: CREDENTIAL.nodeId, sessionId: "session-settings", paneId: "pane-settings" }, 524288);
    assert.equal(opened.kind, "opened");
    assert.ok(opened.kind === "opened");
    const unsubscribe = opened.source.subscribe(() => undefined);
    const baseline = opened.source.readSnapshot();
    const observationId = memory.observationIdFor("pane-settings");
    assert.ok(observationId);
    const session = openLeg(memory);
    session.send({ type: "connector.session.bind", observationId });
    session.send({ type: "connector.frame", observationEpoch: 1, sequence: 1, full: true, geometry: { width: 120, height: 40 }, data: Buffer.from("settings pane").toString("base64") });
    await baseline;
    assert.equal(session.heartbeat("session", { ...SETTINGS, appliedVersion: SECOND_VERSION, pinned: [] }).fleetDefaults, undefined);
    assert.deepEqual(server.fleetSettingsFor(CREDENTIAL.nodeId), { ...SETTINGS, appliedVersion: FIRST_VERSION });
    const replacement = openLeg(memory);
    replacement.send({ type: "connector.feed.status", status: "feed-available" });
    assert.equal(server.fleetSettingsFor(CREDENTIAL.nodeId)?.freshness, "stale");
    control.send({ type: "connector.heartbeat", nonce: "retired", sentAtMilliseconds: 1, fleetSettings: { ...SETTINGS, appliedVersion: SECOND_VERSION } });
    assert.equal(replacement.heartbeat("replacement", { ...SETTINGS, appliedVersion: FIRST_VERSION }).fleetDefaults?.version, SECOND_VERSION);
    assert.equal(control.frames.some((frame) => frame.type === "connector.heartbeat.ack" && frame.nonce === "retired"), false);
    assert.deepEqual(server.fleetSettingsFor(CREDENTIAL.nodeId), { ...SETTINGS, appliedVersion: FIRST_VERSION });
    unsubscribe();
    control.socket.terminate?.();
  }, "fleet settings control ownership");
});

void test("an unknown advisory settings enum leaves the control leg open and acknowledges subsequent heartbeats", async () => {
  await withBoundedUplinkFixture(async (register) => {
    const memory = memoryUplink((secret) => secret === CREDENTIAL.secret ? CREDENTIAL.nodeId : undefined);
    const diagnostics: string[] = [];
    const server = await startUplink(register, { bindHost: "127.0.0.1", port: 0, verifier: new StaticMachineRegistry([CREDENTIAL]),
      helloTimeoutMs: 2000, transportFactory: memory.transportFactory, onDiagnostic: (message) => { diagnostics.push(message); } });
    return { memory, server, diagnostics };
  }, ({ memory, server, diagnostics }) => {
    const control = openLeg(memory);
    control.send({ type: "connector.feed.status", status: "feed-available" });
    control.socket.send(JSON.stringify({ type: "connector.heartbeat", nonce: "unknown", sentAtMilliseconds: 1,
      fleetSettings: { ...SETTINGS, recordState: "future-state" } }));
    assert.ok(control.frames.some((frame) => frame.type === "connector.heartbeat.ack" && frame.nonce === "unknown"));
    assert.ok(diagnostics.some((line) => line.includes("fleetSettings: invalid settings report")));
    assert.equal(server.fleetSettingsFor(CREDENTIAL.nodeId), undefined);
    control.heartbeat("next", SETTINGS);
    assert.deepEqual(server.fleetSettingsFor(CREDENTIAL.nodeId), SETTINGS);
    return Promise.resolve();
  }, "malformed advisory settings");
});
