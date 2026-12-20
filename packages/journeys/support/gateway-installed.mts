import assert from "node:assert/strict";
import { randomUUID, X509Certificate } from "node:crypto";
import { rm, rmdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { digest, gatewayPort, loadConfig, readJson, readOptional, tunnelWithRelay, type GatewayKind } from "../../../test-support/gateway-install-fields.mts";
import type { PlaneClient } from "./client.mts";
import { driverPath } from "./driver-entry.mts";
import { gatewayDns, relayHostname, type Attempt, type DnsOptions } from "./gateway-dns.mts";
import { baseline, exists, memberConnector, observeGatewayArtifact, observeHostGatewayKey, prepareKeyDirectory, removeGatewayFiles, restoreOrReset, saveBackups, writeGatewayArtifact, type InstallFiles } from "./gateway-files.mts";
import { convertHost, flipHost, retireRelay, snapshotGatewayHost, type HostChange } from "./gateway-installed-host.mts";
import { assertDockerPath, makeDockerDouble, readWindowsDocker, removeDockerDouble } from "./gateway-platform.mts";
import { gatewaySupervisor, installAgain, poll, verifyPrivateKey } from "./gateway-services.mts";
import { afterHostFlip, captureWrites, recoverMember, restoreSnapshots, type Captured } from "./gateway-recovery.mts";
import { gatewayLane, gatewayLaneName, probeRefusals, relayResponse } from "./gateway-wire.mts";
import { GatewayStub } from "./harness.mts";
import { bounded, HANG_CEILING_MS } from "./processes.mts";

type Marker = "member-baseline" | "refusals-done" | "assertions-done"
  | "host-own-logins" | "host-failed" | "member-failed" | "host-restore-failed";
const textPhases = ["relay-ready", "member-client", "host-ca", "host-result", "member-result"] as const;
type Phases = Record<Marker, true> & Record<(typeof textPhases)[number], string>;
type PhaseReceipt<Value> = { scope: string; value: Value };
export const phaseOutcome = <Value,>(scope: string, receipt: PhaseReceipt<Value> | undefined): Value | undefined =>
  receipt?.scope === scope ? receipt.value : undefined;
export type GatewayExchange = {
  read<Key extends keyof Phases>(phase: Key, scope: string, signal: AbortSignal): Promise<PhaseReceipt<Phases[Key]> | undefined>;
  write<Key extends keyof Phases>(phase: Key, receipt: PhaseReceipt<Phases[Key]>, signal: AbortSignal): Promise<void>;
};
type Pair = { owner: Attempt; kind: GatewayKind; host: string; member: string; zone: string };
type Endpoint = InstallFiles & { pair: Pair; exchange: GatewayExchange; bin: string; serviceDirectory: string;
  environment: NodeJS.ProcessEnv; signal: AbortSignal };
export type GatewayHost = Endpoint & { dns: DnsOptions; certificate?: string; workingDirectory: string;
  verifyBaseline: (signal: AbortSignal) => Promise<void>; openPlane: (signal: AbortSignal) => Promise<PlaneClient> };
export type GatewayMember = Endpoint & {
  standIn: { enter(input: { kind: GatewayKind; entry: string; laneName: string }, signal: AbortSignal): Promise<void>;
    restore(signal: AbortSignal): Promise<void> };
};
const cleanupSignal = () => AbortSignal.timeout(HANG_CEILING_MS);
const scopeOf = (pair: Pair) => digest(JSON.stringify([pair.owner.replica, pair.owner.run, pair.owner.attempt, pair.host, pair.member, pair.kind, pair.zone]));
function phases(options: Endpoint, role: "host" | "member") {
  const { pair, platform, exchange } = options;
  assert.ok(pair.host !== pair.member && platform === ((pair.kind === "claude") === (role === "host") ? "win32" : "darwin") && platform === process.platform,
    "Gateway journey has the wrong endpoints");
  assert.ok([options.config, options.state, options.privateScratch, options.serviceDirectory, options.bin].every(isAbsolute), "Endpoint paths must be absolute");
  const errors: unknown[] = [];
  const scope = scopeOf(pair), marker = scope.slice(0, 12);
  const stage = () => AbortSignal.any([options.signal, cleanupSignal()]);
  const emit = <Key extends keyof Phases>(phase: Key, value: Phases[Key], signal = stage()) =>
    bounded(exchange.write(phase, { scope, value }, signal), signal);
  const read = async <Key extends keyof Phases>(phase: Key, signal: AbortSignal) =>
    phaseOutcome(scope, await bounded(exchange.read(phase, scope, signal), signal));
  const wait = <Key extends keyof Phases>(phase: Key, failure?: Marker, signal = stage()) => poll(phase, signal, async () => {
    if (failure && await read(failure, signal)) throw new Error(`Peer reported ${failure}`);
    const value = await read(phase, signal);
    assert.ok(value === undefined || ((textPhases as readonly string[]).includes(phase) ? typeof value === "string" : value === true), "Invalid gateway phase outcome");
    return value;
  });
  const attempt = async (step: string, restore: (signal: AbortSignal) => Promise<unknown>): Promise<boolean> => {
    try { await restore(cleanupSignal()); return true; }
    catch (error) { errors.push(new Error(`Gateway ${step} failed`, { cause: error })); return false; }
  };
  const fail = async (error: unknown) => {
    errors.push(error);
    await attempt("failure report", (signal) => emit(`${role}-failed`, true, signal));
  };
  const finish = (backup?: string) => settleRole(role, errors, attempt, (result, signal) => emit(`${role}-result`, result, signal), backup);
  return { marker, stage, emit, wait, attempt, fail, finish };
}

type Step = (step: string, run: (signal: AbortSignal) => Promise<unknown>) => Promise<boolean>;
/** Removes the backup after a clean run first, so the published result covers that cleanup. */
export async function settleRole(role: "host" | "member", errors: unknown[], attempt: Step,
  publish: (result: "passed" | "failed", signal: AbortSignal) => Promise<unknown>, backup?: string): Promise<void> {
  if (backup && errors.length === 0) await attempt("backup cleanup", async () => {
    for (const name of ["backup.json", "dns.json", "docker-unexpected.jsonl"]) await rm(join(backup, name), { force: true });
    await rmdir(backup);
  });
  await attempt("terminal result", (signal) => publish(errors.length === 0 ? "passed" : "failed", signal));
  if (errors.length > 0) throw new AggregateError(errors, `Installed gateway ${role} failed`);
}

type Teardown = { change: HostChange; laneStopped: boolean; installing: boolean; converting: boolean; observationError?: unknown;
  route?: { restore(signal: AbortSignal): Promise<void> } | undefined; double?: Awaited<ReturnType<typeof makeDockerDouble>> | undefined;
  observe(before: HostChange["before"]): Promise<void>; verifyBaseline(signal: AbortSignal): Promise<void> };
/** Retires the relay before the DNS route goes; any failure writes the reset marker and keeps the journal. */
export const teardownHost = (teardown: Teardown, signal: AbortSignal) => {
  const { change, laneStopped, installing, converting, observationError, route, double } = teardown;
  return restoreOrReset(change.before.resetMarker, change.backup, async () => {
    assert.ok(laneStopped, "Member lane could not be stopped");
    if (observationError !== undefined) throw new Error("Host gateway artifact observation failed", { cause: observationError });
    if (installing) await retireRelay(change, signal);
    if (converting) {
      await teardown.observe(change.before);
      await removeGatewayFiles(change.before);
    }
    await route?.restore(signal);
    if (double) {
      await removeDockerDouble(double);
      assert.ok(!await exists(double.path) && !(await readOptional(change.supervisor.definitionPath(memberConnector)))?.includes(change.backup),
        "Docker double still appears in the connector service");
    }
    if (converting) await teardown.verifyBaseline(signal);
  });
};

function relayRecords(log: string, prefix: string) {
  assert.ok(log.startsWith(prefix), "Relay log changed before its saved offset");
  return log.slice(prefix.length).split("\n").slice(0, -1).filter((line) => line.trim())
    .map((line) => JSON.parse(line) as { event: string; nodeId?: string; route?: string });
}

export async function runGatewayHost(options: GatewayHost): Promise<void> {
  const { marker, stage, emit, wait, attempt, fail, finish } = phases(options, "host");
  const { pair: { host, member, kind, owner }, platform } = options;
  const stub = new GatewayStub(kind, marker);
  const writes = new Map<string, string>();
  let change: HostChange | undefined, backup: string | undefined;
  let docker: Awaited<ReturnType<typeof makeDockerDouble>> | undefined, dns: ReturnType<typeof gatewayDns> | undefined;
  let converting = false, installing = false, laneStopped = true;
  try {
    const signal = stage();
    const { before, tunnel, supervisor, servicesBefore } = await snapshotGatewayHost(options, host, options.dns.tunnelId, options.serviceDirectory, signal);
    assert.equal(options.dns.zone, options.pair.zone, "Installed host is on a different test zone");
    await options.verifyBaseline(signal);
    await wait("member-baseline", "member-failed", signal);
    if (kind === "claude") {
      assert.ok(options.certificate && new X509Certificate(options.certificate).ca && !before.netExisted, "Windows gateway needs a fixture CA and a clean gateway directory");
      console.log(`GATEWAY Windows Docker: ${await readWindowsDocker(signal)}`);
    }
    backup = await saveBackups(options, before, signal);
    dns = gatewayDns(options.dns, owner, join(backup, "dns.json"));
    tunnelWithRelay(tunnel, dns.name);
    change = { before, configPath: options.config, nodeId: host, kind, hostname: dns.name,
      env: options.environment, bin: options.bin, backup, supervisor, servicesBefore };
    if (platform === "darwin") docker = await makeDockerDouble(backup, kind, options.environment, supervisor.definitionPath(memberConnector), signal);
    await stub.start(gatewayPort(kind), signal);
    const beforePool = await readOptional(before.relayLog) ?? "";
    await dns.create(signal);
    converting = true;
    await convertHost(change, options.certificate, docker?.environment ?? options.environment, stage(), () => { installing = true; }, writes);
    if (docker) await assertDockerPath(supervisor.definitionPath(memberConnector), docker, stage());
    await poll("host relay pool and gateway CA", stage(), async () => {
      const pool = relayRecords(await readOptional(before.relayLog) ?? "", beforePool)
        .some((entry) => entry.event === "pool-open" && entry.nodeId === host && entry.route === undefined);
      const reported = before.expectedCa === undefined || await observeGatewayArtifact(before, before.caPath, before.expectedCa);
      return pool && reported ? true : undefined;
    });
    if (before.expectedCa !== undefined) await emit("host-ca", before.expectedCa);
    const url = `wss://${dns.name}`, routeDeadline = stage();
    await poll("relay-originated 403", routeDeadline, () => relayResponse(url, kind, "stream", AbortSignal.any([routeDeadline, AbortSignal.timeout(10_000)]))
      .then((reply) => reply.status === 403 && reply.reason === "denied" ? true : undefined, () => undefined));
    await emit("relay-ready", url);
    const fingerprint = await wait("member-client", "member-failed");
    assert.ok(/^[a-f0-9]{64}$/u.test(fingerprint), "Member gave no client key fingerprint");
    await wait("refusals-done", "member-failed");
    assert.equal(stub.request, undefined, "Refusals must happen before the stub");
    const client = await options.openPlane(stage());
    try {
      const lane = gatewayLane(client, member, kind, options.workingDirectory, marker);
      try {
        const listener = await lane.request();
        stub.assertRequest(fingerprint, listener);
      } finally { laneStopped = await attempt("lane close", (signal) => lane.close(signal)); }
    } finally { client.close(); }
    await emit("assertions-done", true);
  } catch (error) { await fail(error); }
  finally { await restoreHost(); }

  async function restoreHost(): Promise<void> {
    const current = change, route = dns, double = docker;
    let restored = true;
    let observationError: unknown;
    const observe = async (before: HostChange["before"]) => {
      if (before.expectedCa !== undefined) await observeGatewayArtifact(before, before.caPath, before.expectedCa);
      if (installing) await observeHostGatewayKey(before, host);
    };
    if (converting && current) {
      const { before } = current;
      try { await observe(before); } catch (error) { observationError = error; }
      restored = await attempt("host own-logins", async (signal) => {
        if (installing) await flipHost(current, signal);
        else await restoreOrReset(before.resetMarker, current.backup, () => restoreSnapshots(current.backup, before, writes, signal));
      });
      await attempt("host restore report", (signal) => emit(restored && laneStopped ? "host-own-logins" : "host-restore-failed", true, signal));
    }
    if (restored && current) await attempt("host teardown", (signal) => teardownHost({ change: current, laneStopped, installing, converting,
      observationError, route, double, observe, verifyBaseline: options.verifyBaseline }, signal));
    await attempt("stub shutdown", (signal) => stub.stop(signal));
    if (converting) await attempt("member restoration", async (signal) => {
      assert.equal(await wait("member-result", undefined, signal), "passed", "Member journey failed");
    });
    await finish(backup);
  }
}

export async function runGatewayMember(options: GatewayMember): Promise<void> {
  const { marker, stage, emit, wait, attempt, fail, finish } = phases(options, "member");
  const { pair: { kind, member, owner, zone }, platform } = options;
  let backup: string | undefined, restore: (() => Promise<boolean>) | undefined;
  const install = (signal: AbortSignal) => installAgain(options.bin, "member", member, options.environment, signal);
  try {
    const before = await baseline(options, member, false), signal = stage();
    assert.ok(platform !== "win32" || !before.netExisted, "Windows member needs a clean gateway directory");
    const credential = await readJson<{ nodeId: string; secret: string }>(before.config.connector.uplink.credentialPath);
    assert.ok(credential.nodeId === member && credential.secret.length > 0, "Member credential identity is invalid");
    const supervisor = gatewaySupervisor(platform, options.serviceDirectory);
    const connector = await supervisor.inspect(memberConnector, signal);
    assert.ok(connector.loaded && (connector.task === undefined || connector.active) &&
      supervisor.owns(memberConnector, connector, before.record.services[memberConnector]), "Member connector is not installed and running");
    const directory = backup = await saveBackups(options, before, signal);
    let captured: Captured = { writes: new Map() };
    await emit("member-baseline", true);
    const relay = await wait("relay-ready", "host-failed");
    assert.equal(relay, `wss://${relayHostname(owner, zone)}`, "Host did not publish the run-owned TLS relay");
    const caFingerprint = kind === "claude" ? await wait("host-ca", "host-failed") : undefined;
    const restoreLocal = async (signal: AbortSignal) => {
      await options.standIn.restore(signal);
      await removeGatewayFiles(before);
    };
    restore = () => attempt("member restore", (waitSignal) => afterHostFlip(() => wait("host-own-logins", "host-restore-failed", waitSignal),
      () => restoreOrReset(before.resetMarker, directory, async () => {
        await options.standIn.restore(cleanupSignal());
        await install(cleanupSignal());
        await removeGatewayFiles(before);
        const restored = await baseline(options, member, false);
        assert.ok(isDeepStrictEqual(restored.config, before.config), "Member config differs from baseline");
        const current = await supervisor.inspect(memberConnector, cleanupSignal());
        assert.ok(current.loaded && supervisor.owns(memberConnector, current, before.record.services[memberConnector]), "Member connector differs from baseline");
      }),
      () => recoverMember({ backup: directory, before, ...captured, supervisor, connector, finish: restoreLocal }, cleanupSignal())));
    await options.standIn.enter({ kind, entry: driverPath("stand-in"), laneName: gatewayLaneName(marker) }, stage());
    await prepareKeyDirectory(before, platform, stage());
    try { await install(stage()); }
    catch (error) {
      if (caFingerprint !== undefined) await attempt("member CA observation", () => observeGatewayArtifact(before, before.caPath, caFingerprint));
      throw error;
    } finally { captured = await captureWrites(before.snapshots); }
    if (caFingerprint !== undefined) assert.ok(await observeGatewayArtifact(before, before.caPath, caFingerprint), "Member CA differs from the published host CA");
    const route = (await loadConfig(options.config)).connector.modelGateway;
    assert.ok(route?.mode === "client" && route.relayUrl === relay && route.clientKeyPath === before.keyPath &&
      (kind === "claude" ? route.claude?.caCertPath === before.caPath && !route.codex : route.codex && !route.claude), "Member install did not write the expected client route");
    const key = digest(randomUUID());
    await writeGatewayArtifact(before, before.keyPath, `${key}\n`, stage());
    if (platform === "win32") await verifyPrivateKey(before.keyPath, stage());
    await emit("member-client", digest(key));
    await probeRefusals(relay, kind, credential.secret, stage());
    await emit("refusals-done", true);
    await wait("assertions-done", "host-failed");
  } catch (error) { await fail(error); }
  finally {
    await restore?.();
    await finish(backup);
  }
}
