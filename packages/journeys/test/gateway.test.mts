#!/usr/bin/env node
import assert from "node:assert/strict";
import type { ClientMessage, ServerMessage as Message } from "@cairn/contract";
import { once } from "node:events";
import { mkdir, mkdtemp, open, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatewayDns, relayHostname } from "../support/gateway-dns.mts";
import { baseline, exists, memberConnector, observeGatewayArtifact, observeHostGatewayKey, relayService, removeGatewayFiles, saveBackups, writeGatewayArtifact } from "../support/gateway-files.mts";
import { digest, json, tunnelWithRelay } from "../../../test-support/gateway-install-fields.mts";
import { convertHost, flipHost, retireRelay } from "../support/gateway-installed-host.mts";
import { phaseOutcome, settleRole, teardownHost } from "../support/gateway-installed.mts";
import { installAgain } from "../support/gateway-services.mts";
import { gatewaySupervisor, type Command } from "../support/gateway-supervisor.mts";
import test from "node:test";
import { GatewayJourney } from "../support/gateway.mts";
import { GatewayStub, JourneyHarness } from "../support/harness.mts";
import { WORK_CEILING_MS } from "../support/processes.mts";
import type { GatewayKind } from "../support/gateway-request.mts";
import { gatewayLane } from "../support/gateway-wire.mts";
import { afterHostFlip, captureWrites, recoverMember, restoreSnapshots, type Captured } from "../support/gateway-recovery.mts";

async function fixture(kind: GatewayKind): Promise<void> {
  const harness = new JourneyHarness(AbortSignal.timeout(WORK_CEILING_MS));
  const gateway = new GatewayJourney(harness, kind);
  try {
    const plane = await harness.start({ gatewaySetup: gateway.setup, gatewayKind: kind });
    await gateway.start();
    await gateway.refuseMemberCredentials();
    const nodeId = plane.members[1]!;
    const workingDirectory = harness.workingDirectories.get(nodeId);
    assert.ok(workingDirectory !== undefined);
    const lane = gatewayLane(harness.client!, nodeId, kind, workingDirectory, gateway.marker);
    let primary: { error: unknown } | undefined;
    try {
      gateway.stub.assertRequest(digest(gateway.clientKeys.get(nodeId)!), await lane.request());
    } catch (error: unknown) { primary = { error }; }
    // A failed close must not hide why the lane failed.
    try { await lane.close(harness.processes.cleanupSignal()); }
    catch (cleanup: unknown) { throw primary === undefined ? cleanup : new AggregateError([primary.error, cleanup], `Gateway ${kind} lane failed, then its close failed`); }
    if (primary !== undefined) throw primary.error;
    console.log(`SMOKE gateway ${kind}: host pool, marked bytes, member key, relay refusals`);
  } finally {
    console.log(harness.processes.logs.join(""));
    await Promise.all([harness.close(), gateway.stub.stop(harness.processes.cleanupSignal())]);
    const inventory = await harness.processes.capture(harness.processes.cleanupSignal());
    assert.deepEqual(inventory.filter((row) => harness.processes.known.has(row.pid) && !row.state.startsWith("Z")).map((row) => row.pid), [],
      "Gateway journey processes must not survive cleanup");
    console.log("CLEANUP survivors=[]");
  }
}

void test("journey 7 authenticates the pool and carries the member's marked model request for Claude and Codex", async () => {
  const results = await Promise.allSettled([fixture("claude"), fixture("codex")]);
  const errors = results.flatMap((result): unknown[] => result.status === "rejected" ? [result.reason] : []);
  if (errors.length > 0) throw new AggregateError(errors, "Gateway fixture failed");
});

const owner = { nodeId: "member", paneId: "pane", agentId: "agent", occurrenceId: "owned" };
void test("gateway checks pin a cheap model and refuse an unavailable one", async context => {
  for (const [kind, model] of [["claude", "claude-haiku-5-5"], ["codex", "gpt-6-luna"]] as const) {
    for (const offered of [[model], ["different-model"], undefined]) {
      await context.test(`${kind} ${offered?.[0] ?? "unreported"}`, async () => {
      const messages: Message[] = [{ type: "agent.feed.status", nodeId: owner.nodeId, status: "feed-available",
        ...(offered === undefined ? {} : { launchModels: { [kind]: offered } }) }];
      const sent: ClientMessage[] = [];
      const lane = gatewayLane({ messages, signal: new AbortController().signal,
        send(request) { sent.push(request); throw new Error("fixture stopped"); },
        wait() { return Promise.reject(new Error("unexpected wait")); },
      }, owner.nodeId, kind, "/fixture", "marker");
      await assert.rejects(lane.request(), offered === undefined || offered.includes(model) ? /fixture stopped/u
        : new RegExp(`check-model-unavailable: ${model} is not available on ${owner.nodeId}\\. Update its ${kind === "claude" ? "Claude Code" : "Codex"} program\\.`));
      const spawn = sent.find(message => message.type === "agent.spawn");
      if (offered === undefined || offered.includes(model)) assert.deepEqual([spawn?.model, spawn?.effort], [model, "low"]);
      else assert.equal(spawn, undefined);
      });
    }
  }
});
type Kill = Extract<ClientMessage, { type: "agent.kill" }>;
const laneState = (sessionId: string | null): Message => ({ type: "agent.state", ...owner, name: "agent", sessionId, parentAgentId: null,
  agentKind: "claude", state: sessionId === null ? "starting" : "running", questionId: null });
const killed = (request: Kill, fullyRemoved: boolean): Message[] => [
  { type: "agent.kill.ack", requestId: request.requestId, ...owner, sessionId: request.sessionId, daemonResult: "accepted" },
  { type: "agent.gone", ...owner, sessionId: null, reason: "pane-closed" },
  { type: "agent.kill.report", requestId: request.requestId, ...owner, sessionId: request.sessionId, revision: 1, departure: "pane-closed-seen",
    verdict: fullyRemoved ? "none-running" : "survivors", fullyRemoved, agentProcess: fullyRemoved ? "gone" : "running", agentIdentified: true,
    coverage: "complete", unobservedCount: 0, survivors: [], zombies: [] }];
// A sidecar whose record holds `sessionId`; any other session is refused, then `later` arrives.
const sidecar = (sessionId: string, later: Message[] = []) => (request: Kill): Message[] => request.sessionId === sessionId
  ? killed(request, true) : [{ type: "error", requestId: request.requestId, code: "target-not-found", message: "No announced occurrence" }, ...later];

function fakeLane(kill: (request: Kill) => Message[], states: (string | null)[] = [], spawnFails = false, reports: Message[] = []) {
  const operation = new AbortController(), messages: Message[] = [{ type: "agent.feed.status", nodeId: owner.nodeId, status: "feed-available", launchModels: { claude: ["claude-haiku-5-5"] } }], kills: Kill[] = [];
  const lane = gatewayLane({ signal: operation.signal, messages,
    send(request, signal = operation.signal) {
      signal.throwIfAborted();
      if (request.type === "agent.spawn") {
        if (spawnFails) throw new Error("Plane socket closed");
        messages.push({ type: "agent.spawned", ...owner, requestId: request.requestId, sessionId: null, name: "agent", parentAgentId: null }, ...states.map(laneState), ...reports);
      }
      if (request.type === "agent.kill") { kills.push(request); messages.push(...kill(request)); }
    },
    wait(predicate, description, signal = operation.signal) {
      signal.throwIfAborted();
      const found = messages.find(predicate);
      if (found) return Promise.resolve(found);
      operation.abort();
      return Promise.reject(new Error(description));
    },
  }, owner.nodeId, "claude", "/fixture", "marker");
  return { lane, kills };
}

void test("cleanup closes an accepted lane after preparation aborts (faked plane client)", async (context) => {
  const { lane, kills } = fakeLane(sidecar("occurrence/owned"));
  await assert.rejects(lane.request(), /did not become ready/u);
  await lane.close(context.signal);
  assert.equal(kills.length, 1);
});

void test("lane close fails unless the kill report removed every process", async (context) => {
  const { lane } = fakeLane((request) => killed(request, false));
  await assert.rejects(lane.request(), /did not become ready/u);
  await assert.rejects(lane.close(context.signal), /Gateway lane close failed/u);
});

void test("lane close still kills after a snapshot-absent departure", async (context) => {
  const absent: Message = { type: "agent.gone", ...owner, sessionId: null, reason: "snapshot-absent" };
  for (const fullyRemoved of [true, false]) {
    const { lane, kills } = fakeLane((request) => killed(request, fullyRemoved), [], false, [absent]);
    await assert.rejects(lane.request(), /did not become ready/u);
    const closed = lane.close(context.signal);
    await (fullyRemoved ? closed : assert.rejects(closed, /Gateway lane close failed/u));
    assert.equal(kills.length, 1);
  }
});

void test("lane close returns at once when the spawn was never sent", async (context) => {
  const { lane, kills } = fakeLane(sidecar("session"), [], true);
  await assert.rejects(lane.request(), /Plane socket closed/u);
  await lane.close(context.signal);
  assert.equal(kills.length, 0);
});

void test("lane close kills the latest known session and retries once after the next lane report", async (context) => {
  for (const { states, later, sessions } of [
    { states: ["session", null], later: [], sessions: ["session"] },
    { states: [], later: [laneState("session")], sessions: ["occurrence/owned", "session"] },
  ]) {
    const { lane, kills } = fakeLane(sidecar("session", later), states);
    await assert.rejects(lane.request(), /did not become ready/u);
    await lane.close(context.signal);
    assert.deepEqual(kills.map((request) => request.sessionId), sessions);
  }
});

void test("a previous attempt cannot satisfy a gateway wait", () => {
  assert.equal(phaseOutcome("current", { scope: "previous", value: true }), undefined);
  assert.equal(phaseOutcome("current", { scope: "current", value: true }), true);
});

void test("a driver publishes failed when its backup cleanup fails", async (context) => {
  const backup = await mkdtemp(join(tmpdir(), "journey-settle-"));
  try {
    await Promise.all([writeFile(join(backup, "backup.json"), "saved"), writeFile(join(backup, "unrelated"), "kept")]);
    const errors: unknown[] = [], published: string[] = [];
    const attempt = async (_step: string, run: (signal: AbortSignal) => Promise<unknown>) => {
      try { await run(context.signal); return true; } catch (error) { errors.push(error); return false; }
    };
    await assert.rejects(settleRole("host", errors, attempt, (result) => Promise.resolve(published.push(result)), backup), /Installed gateway host failed/u);
    assert.deepEqual(published, ["failed"]);
  } finally { await rm(backup, { recursive: true, force: true }); }
});

void test("gateway stub rejects traffic above its capture budget", async (context) => {
  const stub = new GatewayStub("claude", "marker");
  await stub.start(0, context.signal);
  try {
    const socket = connect(stub.port, "127.0.0.1");
    const closed = once(socket, "close", { signal: context.signal });
    socket.resume();
    socket.end("POST /v1/messages HTTP/1.1\r\nHost: fixture\r\nConnection: close\r\nContent-Length: 4097\r\n\r\n" + "x".repeat(4097));
    await closed;
    assert.equal(stub.exceededBudget, true);
  } finally { await stub.stop(context.signal); }
});

void test("host rollback validates every backup before replacing files", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "journey-replay-"));
  try {
    const config = join(root, "config"), fleet = join(root, "fleet"), backup = join(root, "backup.json");
    const snapshots = [config, fleet].map((path) => ({ path, text: "baseline", sha256: digest("baseline") }));
    const before = { snapshots, platform: process.platform === "win32" ? "win32" as const : "darwin" as const };
    const restore = () => restoreSnapshots(root, before, new Map([[config, "live"]]), context.signal);
    await writeFile(config, "live");
    await writeFile(backup, JSON.stringify([snapshots[0], { ...snapshots[1], text: "damaged" }]));
    await assert.rejects(restore(), /Invalid gateway recovery backup/u);
    assert.equal(await readFile(config, "utf8"), "live");
    await writeFile(backup, JSON.stringify(snapshots));
    await writeFile(fleet, "independent fleet change");
    await assert.rejects(restoreSnapshots(root, before, new Map([[config, "unexpected"]]), context.signal), /unrelated changes/u);
    const previous = await open(config, "r");
    try {
      await restore();
      assert.equal(await previous.readFile("utf8"), "live");
    } finally { await previous.close(); }
    assert.deepEqual(await Promise.all([config, fleet].map((path) => readFile(path, "utf8"))), ["baseline", "independent fleet change"]);
    const added = join(root, "added"), absent = [...snapshots, { path: added, text: undefined, sha256: undefined }];
    await Promise.all([writeFile(backup, JSON.stringify(absent)), rm(config), writeFile(added, "installed"), writeFile(fleet, "baseline")]);
    await restoreSnapshots(root, { ...before, snapshots: absent }, (await captureWrites(absent)).writes, context.signal);
    assert.deepEqual([await readFile(config, "utf8"), await exists(added)], ["baseline", false], "Rollback did not undo a created and a deleted file");
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("relay cleanup removes each supervisor entry and its pending restart", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "journey-relay-remove-"));
  try {
    let loaded = true, retain = true;
    const supervisor = gatewaySupervisor("darwin", root, (_program, args) => {
      if (args[0] === "bootout" && !retain) loaded = false;
      if (args[0] === "print" && loaded) return Promise.resolve({ code: 0, stdout: `${args[1]} = {\n\tpath = ${path}\n}\n`, stderr: "" });
      return Promise.resolve({ code: 113, stdout: "", stderr: "Could not find service" });
    }, 501);
    const recordPath = join(root, "record"), path = supervisor.definitionPath(relayService);
    const record = { services: { [relayService]: { recorded: [{ path, text: "owned" }], pending: null } }, pendingRestarts: [relayService] };
    const platform = process.platform === "win32" ? "win32" : "darwin";
    const before: Parameters<typeof retireRelay>[0]["before"] = { recordPath, platform, resetMarker: join(root, "reset"), record: { services: {}, pendingRestarts: [] } };
    const retire = () => retireRelay({ before, supervisor }, context.signal);
    await writeFile(path, "owned");
    await writeFile(recordPath, JSON.stringify(record));
    const journal = join(root, "dns.json");
    await writeFile(journal, "owned-receipt");
    const change = { before, supervisor, backup: root } as unknown as Parameters<typeof teardownHost>[0]["change"];
    const unused = () => Promise.reject(new Error("Teardown must not observe an unconverted host"));
    await assert.rejects(teardownHost({ change, laneStopped: true, installing: true, converting: false, observe: unused, verifyBaseline: unused,
      route: { restore: () => rm(journal) } }, context.signal), /replica needs reset/u);
    assert.equal(await readFile(journal, "utf8"), "owned-receipt");
    assert.deepEqual(JSON.parse(await readFile(before.resetMarker, "utf8")), { backup: root });
    await rm(before.resetMarker);
    assert.deepEqual(JSON.parse(await readFile(recordPath, "utf8")), record);
    retain = false;
    await retire();
    assert.deepEqual(JSON.parse(await readFile(recordPath, "utf8")), { services: {}, pendingRestarts: [] });
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("gateway DNS restores a lost create reply and sweeps only terminal attempts", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "journey-dns-"));
  const tokenFile = join(root, "token"), receipt = join(root, "dns");
  const zone = ["replica", "test"].join("."), tunnelId = "12345678-0000-4000-a000-123456789abc";
  const identity = { replica: "guest", run: "23", attempt: "2" };
  const record = (run: string, id: string) => ({ id: id.repeat(32), name: relayHostname({ ...identity, run }, zone),
    type: "CNAME", proxied: true, content: [tunnelId, "cfargotunnel", "com"].join("."), comment: `cairn-journey-7:guest:${run}:2` });
  const ended = record("21", "a"), live = record("22", "b"), newRecord = record("23", "c");
  const other = { ...record("24", "e"), name: relayHostname({ ...identity, replica: "other", run: "24" }, zone), comment: "cairn-journey-7:other:24:2" };
  const malformed = { ...record("25", "f"), comment: `cairn-journey-7:guest:${"1".repeat(64)}:2` };
  const census = new Map([ended, live, other, malformed].map((item) => [item.id, item]));
  const deleted: string[] = [];
  const cleanup = new AbortController(), replay = new AbortController();
  const fetcher: typeof fetch = async (input, init) => {
    assert.ok(typeof input === "string");
    const url = new URL(input), id = url.pathname.split("/").at(-1)!;
    if (init?.method === "POST") {
      assert.ok((await readFile(receipt, "utf8")).includes(newRecord.name), "Identity must be saved before create");
      throw new Error("Create reply lost");
    }
    if (init?.method === "DELETE") { deleted.push(id); census.delete(id); return Response.json({ success: true, result: { id } }); }
    if (url.search !== "") {
      const exact = url.searchParams.get(["name", "exact"].join("."));
      const prefix = url.searchParams.get(["name", "startswith"].join("."));
      if (init?.signal === cleanup.signal) cleanup.abort();
      if (init?.signal === replay.signal) replay.abort();
      return Response.json({ success: true, result: [...census.values()].filter((item) => exact ? item.name === exact : prefix && item.name.startsWith(prefix)),
        result_info: { page: 1, total_pages: 1 } });
    }
    if (id === newRecord.id && !census.has(id) && init?.signal === context.signal) throw new Error("Stopped after DNS deletion");
    return census.has(id) ? Response.json({ success: true, result: census.get(id) })
      : Response.json({ success: false, errors: [{ code: 81044 }] }, { status: 404 });
  };
  try {
    await writeFile(tokenFile, "fixture-token");
    const route = () => gatewayDns({ zoneId: "d".repeat(32), zone, tunnelId, tokenFile,
      ended: (attempt) => Promise.resolve(attempt.run === "21" && attempt.attempt === "2") }, identity, receipt, fetcher);
    await assert.rejects(route().create(context.signal), /Create reply lost/u);
    await assert.rejects(route().restore(cleanup.signal), /Could not confirm the ambiguous DNS create/u);
    assert.ok((await readFile(receipt, "utf8")).includes(newRecord.name));
    census.set(newRecord.id, newRecord);
    await assert.rejects(route().restore(context.signal), /Stopped after DNS deletion/u);
    await route().restore(replay.signal);
    await assert.rejects(readFile(receipt), { code: "ENOENT" });
    assert.deepEqual(deleted, [ended.id, newRecord.id]);
    assert.deepEqual([...census.keys()], [live.id, other.id, malformed.id]);
  } finally {
    await rm(receipt, { force: true }); await rm(tokenFile, { force: true }); await rmdir(root);
  }
});

void test("gateway cleanup preserves a refused or replaced artifact", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "journey-artifacts-"));
  try {
    const path = join(root, "ca"), previous = join(root, "previous"), keyPath = join(root, "client-key");
    const owner = { artifacts: new Map(), caPath: path, keyPath, resetMarker: join(root, "reset"), routes: join(root, "routes") };
    await writeFile(path, "other owner's file");
    await assert.rejects(writeGatewayArtifact(owner, path, "ours", context.signal), { code: "EEXIST" });
    await assert.rejects(removeGatewayFiles(owner), /Could not restore gateway files/u);
    assert.equal(await readFile(path, "utf8"), "other owner's file");
    await rm(path);
    await writeFile(path, "ours");
    assert.ok(await observeGatewayArtifact(owner, path, digest("ours")));
    await rename(path, previous);
    await writeFile(path, "ours");
    await assert.rejects(removeGatewayFiles(owner), /Could not restore gateway files/u);
    assert.equal(await readFile(path, "utf8"), "ours");
    await rm(path);
    await rename(previous, path);
    await removeGatewayFiles(owner);
    await assert.rejects(readFile(path), { code: "ENOENT" });
    const keyRecords = join(root, "keys.json"), entry = { nodeId: "host", fingerprint: digest("pair-key"), key: "pair-key" };
    const host = { ...owner, keyRecords, priorKeys: [entry.fingerprint] };
    await Promise.all([writeFile(keyPath, entry.key), writeFile(keyRecords, JSON.stringify({ version: 1, keys: [entry] }))]);
    await assert.rejects(observeHostGatewayKey(host, "host"), /does not match/u);
    await assert.rejects(removeGatewayFiles(host), /Could not restore gateway files/u);
    await observeHostGatewayKey({ ...host, priorKeys: [] }, "host");
    await removeGatewayFiles(host);
    await assert.rejects(readFile(keyPath), { code: "ENOENT" });
    assert.ok((await readFile(keyRecords, "utf8")).includes(entry.fingerprint));
  } finally { await rm(root, { recursive: true, force: true }); }
});
void test("host recovery preserves installer errors and restarts an owned disabled task", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "journey-host-fallback-"));
  try {
    const configPath = join(root, "config"), tunnelPath = join(root, "cloudflared.yml"), recordPath = join(root, "install-record.json");
    const beforeConfig = { daemon: { nodeId: "host" }, tunnel: {}, connector: { paths: { stateRoot: root }, uplink: { credentialPath: "" } } };
    const tunnel = "ingress:\n  - service: http_status:404\n", platform = process.platform === "win32" ? "win32" : "darwin";
    const beforeRecord = { services: {}, pendingRestarts: [], tunnelDigest: digest(tunnel), fleetModelGateway: "own-logins" };
    await Promise.all([writeFile(configPath, JSON.stringify(beforeConfig)), writeFile(tunnelPath, tunnel), writeFile(recordPath, JSON.stringify(beforeRecord))]);
    const files = { config: configPath, state: root, privateScratch: root, platform } as const;
    const before = await baseline(files, "host", true), backup = await saveBackups(files, before, context.signal);
    const hostname = ["relay", "fixture", "test"].join(".");
    const converted = tunnelWithRelay(tunnel, hostname);
    await writeFile(tunnelPath, converted);
    const bin = join(root, "fake-installer.mjs");
    await writeFile(bin, 'import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.CAI_GATEWAY_FIXTURE_TUNNEL, process.env.CAI_GATEWAY_FIXTURE_EDIT);\nprocess.exit(19);\n');
    const supervisor = gatewaySupervisor("darwin", root, () => Promise.resolve({ code: 113, stdout: "", stderr: "Could not find service" }), 501);
    const env = { ...process.env, CAI_GATEWAY_FIXTURE_TUNNEL: tunnelPath, CAI_GATEWAY_FIXTURE_EDIT: converted };
    const change = { before, configPath, bin, nodeId: "host", kind: "codex", hostname, backup, env, supervisor, servicesBefore: new Map() } as const;
    const refuseInspection = () => Promise.reject(new Error("Inspection must run during cleanup")), noInspection = gatewaySupervisor("win32", root, refuseInspection);
    let launched = false;
    const launch = () => { launched = true; };
    await assert.rejects(installAgain(bin, "host", "host", env, AbortSignal.abort(), launch), { name: "AbortError" });
    assert.equal(launched, false);
    await assert.rejects(convertHost({ ...change, supervisor: noInspection }, undefined, env, context.signal, launch), /exit 19/u);
    assert.equal(launched, true);
    let enabled = true;
    const name = "cairn.connector", task = "Task/Actions/Exec/Command=Y2Fpcm4=\nTask/Settings/Enabled=dHJ1ZQ==";
    const inspectWindowsTask: Command = (_program, args) => {
      const script = args.at(-1)!;
      if (script.includes("Enable-ScheduledTask")) enabled = true;
      const stdout = script.includes("Export-ScheduledTask") ? (enabled ? task : task.replace("dHJ1ZQ==", "ZmFsc2U=")) : (enabled ? "1" : "0");
      return Promise.resolve({ code: 0, stdout, stderr: "" });
    };
    const windows = gatewaySupervisor("win32", root, inspectWindowsTask);
    const launcher = windows.definitionPath(name), definition = "owned launcher";
    await writeFile(launcher, definition);
    const servicesBefore = new Map([[name, await windows.inspect(name, context.signal)]]);
    const saved = { recorded: [{ path: launcher, text: definition }, { path: "windows-task:\\cairn.connector", text: task }], pending: null };
    const failingInstaller = await readFile(bin, "utf8");
    await Promise.all([writeFile(tunnelPath, converted), writeFile(bin, failingInstaller.replace("exit(19)", "exit(0)")),
      writeFile(recordPath, JSON.stringify({ ...beforeRecord, services: { [name]: saved } })), writeFile(before.fleetPath, '{"mode":"own-logins"}')]);
    enabled = false;
    await flipHost({ ...change, supervisor: windows, servicesBefore, env: { ...env, CAI_GATEWAY_FIXTURE_EDIT: tunnel } }, context.signal);
    assert.ok(enabled, "Interrupted task was left disabled");
    const journal = join(backup, "dns.json"), fleetMode = '{"mode":"gateway"}';
    await Promise.all([writeFile(bin, failingInstaller), writeFile(journal, "pending"), writeFile(before.fleetPath, fleetMode)]);
    const savedBackup = await readFile(join(backup, "backup.json"), "utf8");
    await assert.rejects(flipHost(change, context.signal), (error: unknown) =>
      error instanceof Error && /gateway-reset-required\.json/u.test(error.message) && /exit 19/u.test(String(error.cause)));
    assert.deepEqual(await Promise.all([tunnelPath, before.fleetPath, journal, join(backup, "backup.json")].map((path) => readFile(path, "utf8"))),
      [converted, fleetMode, "pending", savedBackup]);
    assert.deepEqual(JSON.parse(await readFile(before.resetMarker, "utf8")), { backup });
    await Promise.all([writeFile(tunnelPath, tunnel), writeFile(before.fleetPath, '{"mode":"own-logins"}')]);
    await assert.rejects(baseline(files, "host", true), /Replica needs reset: .*gateway-reset-required\.json/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function memberFixture(root: string, kind: "darwin" | "win32", run: Command, files: Record<string, string>, services: Record<string, string>, signal: AbortSignal) {
  const configPath = join(root, "config"), recordPath = join(root, "install-record.json"), platform = process.platform === "win32" ? "win32" : "darwin";
  const config = { daemon: { nodeId: "member" }, tunnel: {}, connector: { paths: { stateRoot: root }, uplink: { credentialPath: "" } } };
  const supervisor = gatewaySupervisor(kind, root, run, 501);
  const record = (services: Record<string, string>) => json({ services: { [memberConnector]: { recorded: Object.entries(services).map(([path, text]) => ({ path, text })), pending: null } },
    pendingRestarts: [], fleetModelGateway: "own-logins" });
  await Promise.all([writeFile(configPath, json(config)), writeFile(recordPath, record(services)), ...Object.entries(files).map(([path, text]) => writeFile(path, text))]);
  const local = { config: configPath, state: root, privateScratch: root, platform } as const;
  const before = await baseline(local, "member", false), backup = await saveBackups(local, before, signal);
  return { configPath, recordPath, config, record, before, backup, supervisor, connector: await supervisor.inspect(memberConnector, signal) };
}

void test("member recovery restarts the snapshot connector after restoring its files, and a failed recovery stops at the reset marker", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "journey-member-recovery-"));
  try {
    const calls: string[] = [];
    let loaded = true, refuseStart = false;
    const plist = join(root, `${memberConnector}.plist`);
    const launchctl: Command = (_program, args) => {
      calls.push(args[0]!);
      const reply = (code: number, stdout = "", stderr = "") => Promise.resolve({ code, stdout, stderr });
      if (args[0] === "bootout") { loaded = false; return reply(0); }
      if (args[0] === "bootstrap") {
        if (loaded || refuseStart) return reply(5, "", "Bootstrap failed: 5: Input/output error");
        loaded = true;
        return reply(0);
      }
      return loaded ? reply(0, `${args[1]} = {\n\tpath = ${plist}\n}\n`) : reply(113, "", "Could not find service");
    };
    const fixture = await memberFixture(root, "darwin", launchctl, { [plist]: "owned plist" }, { [plist]: "owned plist" }, context.signal);
    const { configPath, recordPath, record, before, backup, supervisor } = fixture;
    const client = json({ ...fixture.config, connector: { ...fixture.config.connector, modelGateway: { mode: "client" } } });
    const install = () => Promise.all([writeFile(configPath, client), writeFile(recordPath, record({ [plist]: "client plist" })),
      writeFile(plist, "client plist"), writeFile(before.fleetPath, '{"mode":"gateway"}')]);
    const recover = (captured: Captured) => recoverMember({ backup, before, ...captured, supervisor, connector: fixture.connector,
      finish: () => Promise.resolve(void calls.push("finish")) }, context.signal);
    const installed = () => Promise.all([configPath, recordPath, plist].map((path) => readFile(path, "utf8")));

    await install();
    calls.length = 0;
    await recover(await captureWrites(before.snapshots));
    assert.deepEqual([...await installed(), await exists(before.fleetPath)], [json(fixture.config), record({ [plist]: "owned plist" }), "owned plist", false]);
    assert.deepEqual(calls.filter((call) => call !== "print"), ["bootout", "finish", "bootstrap"], "Connector did not restart after its files were restored");

    await install();
    refuseStart = true;
    const savedBackup = await readFile(join(backup, "backup.json"), "utf8");
    await assert.rejects(recover(await captureWrites(before.snapshots)), /replica needs reset/u);
    assert.deepEqual([JSON.parse(await readFile(before.resetMarker, "utf8")), await readFile(join(backup, "backup.json"), "utf8")], [{ backup }, savedBackup]);
    const stopped = { files: await installed(), calls: calls.length };
    await assert.rejects(recover({ writes: new Map() }), /Replica needs reset/u);
    assert.deepEqual({ files: await installed(), calls: calls.length }, stopped, "A refused recovery wrote or restarted something");

    const refusals: [string, boolean, () => Promise<Captured>][] = [
      ["a snapshot file changed after the changes were read", true, async () => {
        await rm(before.fleetPath);
        const captured = await captureWrites(before.snapshots);
        await writeFile(before.fleetPath, '{"mode":"gateway"}');
        return captured;
      }],
      ["the unloaded connector's definition belongs to someone else", false, async () => {
        const captured = await captureWrites(before.snapshots);
        loaded = false;
        await writeFile(plist, "foreign plist");
        return captured;
      }],
      ["a snapshot file could not be read", false, async () => {
        await rm(before.fleetPath);
        await mkdir(before.fleetPath);
        const captured = await captureWrites(before.snapshots);
        await rmdir(before.fleetPath);
        return captured;
      }],
    ];
    refuseStart = false;
    for (const [row, stops, arrange] of refusals) {
      await Promise.all([rm(before.resetMarker), rm(before.fleetPath, { recursive: true, force: true })]);
      loaded = true;
      await install();
      const captured = await arrange(), files = await installed();
      calls.length = 0;
      await assert.rejects(recover(captured), /replica needs reset/u, row);
      assert.deepEqual([calls.filter((call) => call !== "print"), stops || await installed()], [stops ? ["bootout"] : [], stops || files],
        `Refused recovery kept going: ${row}`);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("member recovery rewrites a Windows launcher with its BOM and fails a task that is not running after its start", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "journey-member-windows-"));
  try {
    const owned = "Task/Actions/Exec/Command=Y2Fpcm4=\nTask/Settings/Enabled=dHJ1ZQ==";
    let task = owned, enabled = true, active = true, crash = false, started = 0;
    const powershell: Command = (_program, args) => {
      const script = args.at(-1)!, reply = (stdout: string) => Promise.resolve({ code: 0, stdout, stderr: "" });
      if (script.includes("Start-ScheduledTask")) { started++; enabled = active = true; return reply(""); }
      if (script.includes("Read-OwnedTask")) { enabled = active = false; return reply("0"); }
      if (script.includes("Export-ScheduledTask")) return reply(enabled ? task : task.replace("dHJ1ZQ==", "ZmFsc2U="));
      const now = active;
      if (crash && now) active = crash = false;
      return reply(now ? "1" : "0");
    };
    const launcher = join(root, `${memberConnector}.ps1`), taskEntry = `windows-task:\\${memberConnector}`;
    const fixture = await memberFixture(root, "win32", powershell, { [launcher]: "\uFEFFowned launcher" },
      { [launcher]: "owned launcher", [taskEntry]: owned }, context.signal);
    const install = async (launcherText: string) => {
      const record = fixture.record({ [launcher]: launcherText, [taskEntry]: task });
      await Promise.all([writeFile(fixture.recordPath, record), writeFile(launcher, launcherText)]);
      return new Map([[fixture.recordPath, record]]);
    };
    const recover = async (writes: Captured["writes"], connector = fixture.connector) => recoverMember({ backup: fixture.backup,
      before: fixture.before, writes, supervisor: fixture.supervisor, connector, finish: () => Promise.resolve() }, context.signal);
    const snapshotDiffers = (error: Error) => /replica needs reset/u.test(error.message) && /differs from its snapshot/u.test(String(error.cause));

    await recover(await install("client launcher"));
    assert.deepEqual([await readFile(launcher), started], [Buffer.from("\uFEFFowned launcher"), 1], "Recovery did not restore the launcher with its BOM, or did not start");

    task = owned.replace("Y2Fpcm4=", "b3RoZXI=");
    await assert.rejects(recover(await install("owned launcher")), snapshotDiffers);
    assert.equal(started, 1, "Recovery started a task that differs from the snapshot");

    await rm(fixture.before.resetMarker);
    [task, crash] = [owned, true];
    await assert.rejects(recover(new Map(), { ...fixture.connector, active: false }), snapshotDiffers, "A task that stopped after its start passed recovery");
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("a member whose host never flips recovers and still fails with the wait error", async () => {
  const steps: string[] = [], waitError = new Error("exchange read failed"), recoveryError = new Error("reset marker written");
  const run = (wait: () => Promise<unknown>, recover = () => Promise.resolve(void steps.push("recover"))) =>
    afterHostFlip(wait, () => Promise.resolve(void steps.push("flipped")), recover);
  await assert.rejects(run(() => Promise.reject(waitError)), (error: Error) => error.cause === waitError);
  await run(() => Promise.resolve(true));
  assert.deepEqual(steps, ["recover", "flipped"]);
  await assert.rejects(run(() => Promise.reject(waitError), () => Promise.reject(recoveryError)),
    (error: AggregateError) => error.errors[0] === waitError && error.errors[1] === recoveryError);
});
