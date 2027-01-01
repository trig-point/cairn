import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import test from "node:test";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { recordMoveOutcome, recordOpenMove, saveRecordCopy, type HostRecordEntry } from "@cairn/contract/host-record";
import { ROLE_MOVE_RUN, type ProgramRun } from "@cairn/contract/program-run";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { tryTakeRunLock } from "@cairn/host-service";
import { admissionClock } from "../src/admission-probe.ts";
import { gatewayMoveDockerSteps } from "../src/gateway-move-docker-steps.ts";
import { planContainers } from "../src/gateway-move-plan.ts";
import { PrivateEnvironment, type GatewayMoveSource } from "../src/gateway-move-source-types.ts";
import { clearGatewayMoveState, readGatewayMoveState, saveGatewayMoveState } from "../src/gateway-move-state.ts";
import { FRAME, frameReader } from "../src/gateway-move-stream.ts";
import { writeInstallRecord } from "../src/host-install-record.ts";
import type { InstallRecord } from "../src/install-shared-types.ts";
import { buildPlan } from "../src/model-gateway-install.ts";
import type { ModelGatewayDockerAdapter } from "../src/model-gateway-runtime.ts";
import { fakeContainerId, fakeDocker, MOVED_HOST } from "./support/uninstall-fixture.mts";

const empty: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };

void test("packing from a saved source stop", async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gateway-pack-stop-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const config = resolveConfigFilePath(environment);
  await mkdir(dirname(config), { mode: 0o700, recursive: true });
  await writeFile(config, JSON.stringify({ daemon: { nodeId: "old" } }), { mode: 0o600 });
  const operations = nodeConfigWriteOperations;
  const entry = await recordOpenMove({ role: "gateways", machine: "new", previousMachine: "old", by: "operator", how: "terminal" }, environment, operations);
  const site = { environment, operations, move: { role: "gateways", dockerHost: null, number: entry.number, recordAt: entry.at } } as const;
  const paths = resolveHostInstallPaths(environment, "old");
  const { codexLb: plan } = buildPlan(root, undefined, ["codex"])!;
  const { name, volume } = plan;
  const id = fakeContainerId(name), imageId = `sha256:${id}`;
  const held = [{ id, name, volume, restart: "always", created: true, startedAt: "stopped", wasDown: { exitCode: 0, startedAt: "stopped" },
    server: { kind: "codex" as const, port: plan.ports[0]!.hostPort } }];
  const pin = MODEL_GATEWAY_IMAGES.codex;
  const resources = [{ kind: "container", name, volume, image: pin.repoDigest, created: true, containerId: id, ports: plan.ports.map(port => port.hostPort) }] as const;
  await writeInstallRecord(paths.recordPath, { ...empty, modelGateway: { resources, publicCaPath: join(root, "ca.pem") } });
  const helpers = new Map<string, string>();
  let startedAt = "stopped", dockerDown = false;
  let tarStarted = Promise.withResolvers<void>();
  let tarMode: "normal" | "rerun" | "wait" | "go-back" = "normal";
  let removeFails = false;
  let helperDuringRelease: string | undefined;
  let updates = 0;
  let tarSignal: AbortSignal | undefined;
  const packProgress: string[] = [];
  let now = 0;
  const scheduled = new Map<() => void, number>();
  const clock = { ...admissionClock, now: () => now, schedule: (work: () => void, delay: number) => {
    scheduled.set(work, now + delay);
    return () => { scheduled.delete(work); };
  } };
  let shortCheckHasDeadline = false, imageUnread = false, unpinned = false;
  let beforeSave: (() => void) | undefined;
  let onVolumeList: ((signal: AbortSignal | undefined) => Promise<void>) | undefined;
  const answer = (stdout = "", exitCode = 0, stderr = "") => ({ stdout, exitCode, stderr });
  const inspect = (reference: string, format: string) => {
    if (format.includes("cairn.move")) return helpers.has(reference) ? answer(`${helpers.get(reference)}|${fakeContainerId(reference)}|running|no`)
      : answer("", 1, "No such container");
    assert.equal(reference, id);
    if (format.startsWith("{{.Image}}")) return imageUnread ? answer("", 1) : answer(`${imageId}|${pin.reference}`);
    if (format === "{{json .}}") return answer(JSON.stringify({ Id: id, Image: imageId, Name: `/${name}-moving`,
      State: { Running: false }, NetworkSettings: { Networks: {} },
      Config: { Image: pin.reference, Env: ["OWNER_KEY=fake"], Cmd: ["serve"], Entrypoint: null, Hostname: id.slice(0, 12) },
      HostConfig: { RestartPolicy: { Name: "no" }, NetworkMode: "bridge", LogConfig: { Type: "json-file" },
        PortBindings: Object.fromEntries(plan.ports.map(port => [`${port.containerPort}/tcp`, [{ HostIp: "127.0.0.1", HostPort: String(port.hostPort) }]])) },
      Mounts: [{ Type: "volume", Name: volume, Destination: plan.mountPath, RW: true }] }));
    return answer(format.includes("StartedAt") ? `0|${startedAt}` : `${id}|/${name}-moving|no|exited|0|false|${volume}`);
  };
  const declare = async (args: readonly string[]) => {
    const lock = await tryTakeRunLock(paths.lockPath);
    if (lock.kind === "held") lock.lock.release();
    assert.equal(lock.kind, "busy");
    const helper = args[args.indexOf("--name") + 1]!;
    assert.ok(args.includes(`cairn.move=${id}`));
    assert.deepEqual((await readGatewayMoveState(site))?.packHelper, { name: helper, sourceId: id });
    helpers.set(helper, id);
    return helper;
  };
  const runHelper = async (args: readonly string[], signal: AbortSignal | undefined) => {
    const helper = await declare(args);
    if (args.includes("sh")) await onVolumeList?.(signal);
    if (signal?.aborted) return answer("", 1);
    helpers.delete(helper);
    return answer(args.some(value => value.includes("alembic_version")) ? '{"version":"1","revisions":[]}' : "");
  };
  const listHelpers = () => {
    beforeSave?.();
    return answer([...helpers.keys()].join("\n"));
  };
  const imageInspection = (format: string | undefined) => format?.startsWith("{{join") ? (unpinned ? "" : pin.repoDigest)
    : JSON.stringify({ Size: 1, Architecture: "arm64", RepoDigests: [pin.repoDigest], Config: {} });
  const adapter: ModelGatewayDockerAdapter = {
    hostPath: path => Promise.resolve(path),
    run: async (args, _mode, signal) => {
      const reference = args.at(-1)!;
      if (dockerDown) return answer("", 1, "Docker unavailable");
      if (args[0] === "info") return answer("json-file");
      if (args[0] === "volume") return answer("local 0");
      if (args[0] === "image") return answer(imageInspection(args[3]));
      if (args[0] === "rm") {
        if (removeFails) return answer("", 1);
        for (const helper of helpers.keys()) if (fakeContainerId(helper) === reference) helpers.delete(helper);
        return answer();
      }
      if (args[0] === "run") return runHelper(args, signal);
      if (args[1] === "update") { updates++; helperDuringRelease = (await readGatewayMoveState(site))?.packHelper?.name; }
      if (args[1] === "ls" && args.includes(`volume=${volume}`)) return listHelpers();
      if (args[1] === "inspect" && args[3]!.includes(".State.Status") && reference === id) shortCheckHasDeadline ||= scheduled.size > 0;
      if (args[1] === "inspect") return inspect(reference, args[3]!);
      return answer();
    },
    stream: async (args, _input, signal) => {
      const helper = await declare(args);
      if (tarMode === "rerun") startedAt = "ran-again";
      if (tarMode === "go-back") await recordMoveOutcome(entry, "went-back", environment, operations);
      if (tarMode !== "wait") {
        helpers.delete(helper);
        return { output: Readable.from([Buffer.from("tar")]), result: Promise.resolve(answer()) };
      }
      const output = new PassThrough();
      tarSignal = signal;
      const result = new Promise<ReturnType<typeof answer>>(resolve => {
        signal?.addEventListener("abort", () => { output.end(); resolve(answer("", 1)); }, { once: true });
      });
      tarStarted.resolve();
      return { output, result };
    },
  };
  const steps = gatewayMoveDockerSteps({ environment, entry, dockerHost: null, operations, dockerAt: () => adapter, clock,
    progress: { isTerminal: false, write: line => packProgress.push(line) }, print: () => undefined });
  const pack = (consume: (stream: Readable) => Promise<Buffer> = buffer, signal = new AbortController().signal) =>
    steps.packSource({ connector: undefined, connectorStateRoot: root, signal }, consume);
  await context.test("packing refuses a missing hold or one from another move", async () => {
    await assert.rejects(pack(), /durable source hold is missing/u);
    const other = { ...site, move: { ...site.move, number: entry.number + 1 } };
    await saveGatewayMoveState(other, { held });
    await assert.rejects(pack(), /belongs to a different move/u);
    await clearGatewayMoveState(other);
  });
  await saveGatewayMoveState(site, { held });
  await context.test("pack reports a failed Docker contact before checking the stop", async () => {
    dockerDown = true;
    try { await assert.rejects(pack(), { code: "GATEWAY_DOCKER", message: "Docker does not answer on this machine." }); }
    finally { dockerDown = false; }
  });
  await context.test("packing refuses a gateway that ran again during tar", async () => {
    tarMode = "rerun";
    try { await assert.rejects(pack(), /has run since the stop/u); }
    finally {
      startedAt = "stopped";
      tarMode = "normal";
    }
  });
  await context.test("cancelling during tar ends before the end frame and removes its helper", async () => {
    tarMode = "wait";
    tarStarted = Promise.withResolvers();
    const stop = new AbortController();
    const frames: number[] = [];
    const packed = pack(async stream => {
      const read = frameReader(stream);
      while (true) frames.push((await read()).kind);
    }, stop.signal);
    const refused = assert.rejects(packed);
    await Promise.race([tarStarted.promise, packed]);
    stop.abort();
    await refused;
    tarMode = "normal";
    assert.deepEqual(frames, [FRAME.manifest, FRAME.item]);
    assert.equal(helpers.size, 0);
    const pending = (await readGatewayMoveState(site))?.packHelper;
    assert.ok(pending);
    helpers.set(pending.name, pending.sourceId);
    assert.ok((await pack()).length > 0);
    assert.equal(helpers.size, 0);
  });
  await context.test("closing the consumer aborts a hanging tar before pack returns", async () => {
    tarMode = "wait";
    tarStarted = Promise.withResolvers();
    try {
      let stoppedOnClose: boolean | undefined;
      await assert.rejects(pack(async stream => {
        stream.resume();
        await tarStarted.promise;
        const closed = new Promise<void>(resolve => { stream.once("close", () => {
          stoppedOnClose = tarSignal?.aborted;
          resolve();
        }); });
        stream.destroy();
        await closed;
        throw new Error("Consumer stopped.");
      }), /Consumer stopped/u);
      assert.equal(stoppedOnClose, true);
      assert.equal(helpers.size, 0);
    } finally { tarMode = "normal"; }
  });
  await context.test("a consumer returning early stops tar and releases the install lock", async () => {
    tarMode = "wait";
    tarStarted = Promise.withResolvers();
    try {
      await assert.rejects(pack(async () => {
        await tarStarted.promise;
        return Buffer.alloc(0);
      }), /The gateway pack stream was not read to the end/u);
      assert.equal(tarSignal?.aborted, true);
      const lock = await tryTakeRunLock(paths.lockPath);
      assert.equal(lock.kind, "held");
      lock.lock.release();
    } finally { tarMode = "normal"; }
  });
  await context.test("retry removes the recorded helper from a killed pack", async () => {
    const helper = "killed-probe";
    helpers.set(helper, id);
    await saveGatewayMoveState(site, { held, packHelper: { name: helper, sourceId: id } });
    const packed = await pack();
    assert.ok(packed.length > 0);
    assert.equal(packed.includes("OWNER_KEY"), true);
    assert.ok(packProgress.includes(`Packing ${volume}\n`));
    assert.equal(helpers.size, 0);
    assert.deepEqual((await readGatewayMoveState(site))?.packHelper, { name: helper, sourceId: id });
  });
  await context.test("a changed custom image refuses before blocking restarts", async () => {
    const before = await readGatewayMoveState(site);
    const changed = gatewayMoveDockerSteps({ environment, entry, dockerHost: null, operations, dockerAt: () => adapter,
      approvedImageId: `sha256:${"f".repeat(64)}`, clock, print: () => undefined });
    await assert.rejects(changed.holdSource(), { message: "codex-lb does not run a tried and approved image." });
    assert.deepEqual(await readGatewayMoveState(site), before);
    assert.equal(helperDuringRelease, undefined);
    imageUnread = true;
    try { await assert.rejects(changed.holdSource(), /Docker could not inspect codex-lb/u); }
    finally { imageUnread = false; }
  });
  await context.test("a Codex image without a pin or approval does not stop", async () => {
    const previous = updates;
    unpinned = true;
    try { await assert.rejects(steps.holdSource(), /does not run a tried and approved image/u); }
    finally { unpinned = false; }
    assert.equal(updates, previous);
  });
  await context.test("an unused Codex image setting does not require a trial", async () => {
    await saveGatewayMoveState(site, { held: [] });
    try { await assert.doesNotReject(steps.holdSource()); }
    finally { await saveGatewayMoveState(site, { held }); }
  });
  await context.test("a late cancel leaves the saved hold untouched", async () => {
    const stop = new AbortController(), before = await readGatewayMoveState(site);
    beforeSave = () => stop.abort();
    const previousUpdates = updates;
    try {
      await assert.rejects(steps.holdSource(stop.signal), /Interrupted/u);
      assert.deepEqual(await readGatewayMoveState(site), before);
      assert.equal(updates, previousUpdates);
    } finally { beforeSave = undefined; }
  });
  await context.test("a repeated hold clears the pack helper before examining volumes", async () => {
    const helper = "killed-before-hold";
    helpers.set(helper, id);
    await saveGatewayMoveState(site, { held, packHelper: { name: helper, sourceId: id } });
    try {
      await steps.holdSource();
      assert.equal(helpers.has(helper), false);
      assert.deepEqual((await readGatewayMoveState(site))?.packHelper, { name: helper, sourceId: id });
    } finally {
      helpers.delete(helper);
      await saveGatewayMoveState(site, { held });
    }
  });
  await context.test("volume reads outlive short Docker deadlines and still accept cancellation", async () => {
    onVolumeList = signal => {
      now += 10 * 60_000;
      for (const [expire, deadline] of scheduled) {
        if (deadline <= now) {
          scheduled.delete(expire);
          expire();
        }
      }
      assert.equal(signal?.aborted, false);
      return Promise.resolve();
    };
    try {
      assert.ok((await pack()).length > 0);
      assert.equal(shortCheckHasDeadline, true);
      const stop = new AbortController();
      onVolumeList = signal => {
        stop.abort();
        assert.equal(signal?.aborted, true);
        return Promise.resolve();
      };
      await assert.rejects(pack(buffer, stop.signal));
      assert.equal(helpers.size, 0);
    } finally { onVolumeList = undefined; }
  });
  await context.test("retry leaves a foreign helper and retains its saved name", async () => {
    const helper = "taken-helper";
    helpers.set(helper, fakeContainerId("foreign"));
    const packHelper = { name: helper, sourceId: id };
    await saveGatewayMoveState(site, { held, packHelper });
    await assert.rejects(pack(), /taken-helper/u);
    assert.equal(helpers.has(helper), true);
    assert.deepEqual((await readGatewayMoveState(site))?.packHelper, packHelper);
    helpers.delete(helper);
  });
  await context.test("packing refuses to finish when the move ceases to be open during tar", async () => {
    tarMode = "go-back";
    await assert.rejects(pack(), /does not permit this move step/u);
    tarMode = "normal";
  });
  await context.test("going back removes the tar helper from a killed pack before releasing the stop", async () => {
    const helper = "killed-tar";
    const packHelper = { name: helper, sourceId: id };
    helpers.set(helper, id);
    await saveGatewayMoveState(site, { held, packHelper });
    await assert.rejects(pack(), /does not permit/u);
    const lock = await tryTakeRunLock(paths.lockPath);
    assert.equal(lock.kind, "held");
    try {
      removeFails = true;
      await assert.rejects(steps.releaseSourceUnderRestartLocks(), /killed-tar/u);
      assert.deepEqual((await readGatewayMoveState(site))?.packHelper, packHelper);
      removeFails = false;
      await steps.releaseSourceUnderRestartLocks();
    } finally {
      lock.lock.release();
    }
    assert.equal(helpers.has(helper), false);
    assert.equal(helperDuringRelease, helper);
    assert.equal(await readGatewayMoveState(site), undefined);
  });
});

void test("gateway steps repair a held source and remove it on its original Docker after the host changes roles", async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gateway-docker-steps-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const paths = resolveHostInstallPaths(environment, "old");
  const config = resolveConfigFilePath(environment);
  await mkdir(dirname(config), { recursive: true, mode: 0o700 });
  await writeFile(config, JSON.stringify({ daemon: { nodeId: "old" } }), { mode: 0o600 });
  const move = { role: "gateways", machine: "new", previousMachine: "old", by: "operator", how: "terminal" } as const;
  const operations = nodeConfigWriteOperations;
  let entry = await recordOpenMove(move, environment, operations);
  const containers = new Map([["codex-lb-moving", "image"]]);
  const id = fakeContainerId("codex-lb-moving");
  const base = fakeDocker(containers, new Set(), new Set());
  let running = true;
  let restart = "no";
  let rejectRename = false;
  let startedAt = "original";
  const adapter = { ...base, run: (args: readonly string[]) => {
    if (args[1] === "ls") {
      const filter = args[args.indexOf("--filter") + 1];
      const names = [...containers.keys()].filter(name => !filter?.startsWith("name=") || filter === `name=^/${name}$`);
      return Promise.resolve({ exitCode: 0, stdout: names.join("\n") });
    }
    if (args[0] === "image" && args[1] === "inspect") return Promise.resolve({ exitCode: 0, stdout: MODEL_GATEWAY_IMAGES.codex.repoDigest });
    if (args[3]?.startsWith("{{.Image}}")) return Promise.resolve({ exitCode: 0, stdout: `image|${MODEL_GATEWAY_IMAGES.codex.reference}` });
    if (args[1] === "inspect" && containers.size > 0) return Promise.resolve({ exitCode: 0,
      stdout: args[3]?.includes("StartedAt") ? `0|${startedAt}` : `${id}|/${[...containers.keys()][0]}|${restart}|${running ? "running" : "exited"}|0|false|codex-lb-data` });
    if (args[1] === "rename") {
      if (rejectRename) return Promise.resolve({ exitCode: 1, stdout: "" });
      containers.clear();
      containers.set(args[3]!, "image");
    }
    if (args[1] === "rename" || args[1] === "update" || args[1] === "start") return Promise.resolve({ exitCode: 0, stdout: "" });
    return base.run(args);
  } };
  const held = { id, name: "codex-lb", volume: "codex-lb-data", restart: "always", created: true, startedAt: "original",
    server: { kind: "codex" as const, port: 2455 } };
  const resources = [{ kind: "container", name: held.name, volume: held.volume, image: "codex-lb:1", created: true, containerId: id, ports: [2455] }] as const;
  const local = () => ({ environment, operations, move: { role: "gateways" as const, number: entry.number, recordAt: entry.at, dockerHost: MOVED_HOST } });
  const printed: string[] = [];
  const steps = (hostEntry?: HostRecordEntry) => gatewayMoveDockerSteps({ environment, entry, dockerHost: MOVED_HOST, operations,
    print: line => { printed.push(line); },
    ...hostEntry === undefined ? {} : { readHostStarted: () => Promise.resolve(hostEntry) },
    probe: () => Promise.resolve(true), dockerAt: (host) => { assert.equal(host, MOVED_HOST); return adapter; } });
  await writeInstallRecord(paths.recordPath, { ...empty, modelGateway: { resources, publicCaPath: join(root, "ca.pem") } });
  await saveGatewayMoveState(local(), { held: [held] });
  assert.equal(await steps().isOldRunning(), false);
  await assert.rejects(steps().removeSource(), /durably started/u);
  await recordMoveOutcome(entry, "went-back", environment, operations);
  const lock = await tryTakeRunLock(paths.lockPath);
  assert.equal(lock.kind, "held");
  try {
    rejectRename = true;
    await assert.rejects(steps().releaseSourceUnderRestartLocks(), /could not rename/u);
    assert.deepEqual((await readGatewayMoveState(local()))?.held, [held]);
    rejectRename = false;
    await steps().releaseSourceUnderRestartLocks();
  } finally { lock.lock.release(); }
  assert.deepEqual([...containers.keys()], ["codex-lb"]);
  assert.equal(await readGatewayMoveState(local()), undefined);

  entry = await recordOpenMove(move, environment, operations);
  running = false;
  containers.clear();
  containers.set("codex-lb-moving", "image");
  await saveGatewayMoveState(local(), { held: [held] });
  const hostEntry = { ...entry, outcome: "started" } as const;
  const priorResources = [{ dockerHost: MOVED_HOST, resources }];
  const update = { step: "stopping", oldId: id, oldImage: "old:1", oldDigest: "old@sha256:1",
    newImage: "new:1", newDigest: "new@sha256:1", accounts: [], keyRequired: true } as const;
  const gateway = { resources, publicCaPath: join(root, "ca.pem") };
  await writeInstallRecord(paths.recordPath, { ...empty, movedGateways: priorResources, modelGateway: { ...gateway, move: update } });
  await assert.rejects(steps(hostEntry).removeSource(), /TeamClaude update is not finished/u);
  await writeInstallRecord(paths.recordPath, { ...empty, modelGateway: gateway });
  assert.equal(await steps(hostEntry).readSourceRemoval(), undefined);
  assert.deepEqual(await steps(hostEntry).removeSource(), { left: [] });
  assert.deepEqual(await steps(hostEntry).readSourceRemoval(), { kind: "removed", entry: hostEntry });
  containers.set("codex-lb-moving", "image");
  await writeInstallRecord(paths.recordPath, { ...empty, movedGateways: [{ dockerHost: MOVED_HOST, resources }] });
  await recordMoveOutcome(entry, "started", environment, operations);
  const busy = await tryTakeRunLock(paths.lockPath);
  assert.equal(busy.kind, "held");
  try { await assert.rejects(steps().removeSource(), /busy/u); } finally { busy.lock.release(); }
  assert.deepEqual(await steps().removeSource(), { left: [] });
  assert.equal(containers.size, 0);
  await recordMoveOutcome(entry, "done", environment, operations);
  containers.set("codex-lb-moving", "image");
  await assert.rejects(steps().clearCompleted("old"), /still need removal/u);
  await saveGatewayMoveState(local(), { held: [{ ...held, created: false }] });
  running = true;
  await assert.rejects(steps().clearCompleted("old"), /has run since the stop/u);
  running = false;
  restart = "always";
  await assert.rejects(steps().clearCompleted("old"), { code: "GATEWAY_HOLD", message: /no longer has restart disabled/u });
  restart = "no";
  await assert.rejects(steps().clearCompleted("old", [held.name]), /still need removal/u);
  assert.ok(await readGatewayMoveState(local()));
  await steps().clearCompleted("old");
  assert.ok(printed.some(line => line.includes("codex-lb-moving") && /rename.*codex-lb.*restart.*always/iu.test(line)));
  assert.equal(containers.size, 1);
  assert.equal(await readGatewayMoveState(local()), undefined);

  entry = await recordOpenMove({ ...move, machine: "old", previousMachine: "new" }, environment, operations);
  await recordMoveOutcome(entry, "started", environment, operations);
  await recordMoveOutcome(entry, "done", environment, operations);
  entry = await recordOpenMove(move, environment, operations);
  await writeInstallRecord(paths.recordPath, { ...empty, modelGateway: { resources, publicCaPath: join(root, "ca.pem") } });
  containers.clear();
  containers.set("codex-lb", "image");
  startedAt = "initial-down";
  await steps().holdSource();
  const saved = await readGatewayMoveState(local());
  assert.deepEqual(saved?.held?.[0]?.wasDown, { exitCode: 0, startedAt: "initial-down" });
  startedAt = "next-down";
  await steps().holdSource();
  assert.deepEqual((await readGatewayMoveState(local()))?.held?.[0], { ...saved?.held?.[0], startedAt: "next-down" });
  await recordMoveOutcome(entry, "went-back", environment, operations);
  containers.clear();
  await steps().releaseSourceUnderRestartLocks();
  assert.ok(printed.includes("codex-lb is gone."));
  assert.equal(await readGatewayMoveState(local()), undefined);
});

void test("destination mutation waits for the exact durable start and a source removal receipt", async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gateway-docker-start-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const config = resolveConfigFilePath(environment);
  await mkdir(dirname(config), { mode: 0o700, recursive: true });
  await writeFile(config, JSON.stringify({ daemon: { nodeId: "new" } }), { mode: 0o600 });
  const operations = nodeConfigWriteOperations;
  const entry = await recordOpenMove({ role: "gateways", machine: "new", previousMachine: "old", by: "operator", how: "terminal" }, environment, operations);
  type Disposition = Awaited<ReturnType<NonNullable<Parameters<typeof gatewayMoveDockerSteps>[0]["readSourceDisposition"]>>>;
  let source: Disposition;
  const steps = (writes = operations) => gatewayMoveDockerSteps({ environment, entry, dockerHost: null, operations: writes,
    print: () => undefined, readSourceDisposition: () => Promise.resolve(source), dockerAt: () => fakeDocker(new Map(), new Set(), new Set()) });
  const proof = { kind: "removed", entry: { ...entry, outcome: "started" } } as const;
  let starts = 0;
  const start = () => Promise.resolve(++starts);
  await assert.rejects(steps().startDestination(start), /does not permit/u);
  await recordMoveOutcome(entry, "started", environment, operations);
  await assert.rejects(steps().startDestination(start), /neither been verified/u);
  source = { ...proof, entry };
  await assert.rejects(steps().startDestination(start), /neither been verified/u);
  source = { ...proof, entry: { ...proof.entry, number: entry.number + 1 } };
  await assert.rejects(steps().startDestination(start), /neither been verified/u);
  source = proof;
  await assert.rejects(steps({ ...operations, flushFolder: () => Promise.reject(new Error("flush failed")) }).startDestination(start), /may not survive/u);
  assert.equal(starts, 0);
  assert.equal(await steps().startDestination(start), 1);
  const journal: ProgramRun = { version: 1, run: ROLE_MOVE_RUN, id: `gateways-${entry.number}`, recordAt: entry.at, startedAt: entry.at,
    direction: "forward", reason: null, end: null, steps: [{ name: "started", state: "finished", at: entry.at, reason: null }] };
  source = { kind: "owed", entry: proof.entry, journal };
  await assert.rejects(steps().startDestination(start), /neither been verified/u);
  const debt = { ...journal, summary: { oldCopyKept: true } };
  source = { ...source, journal: debt };
  await assert.rejects(steps().startDestination(start), /neither been verified/u);
  const hold = { name: "hold-source", at: entry.at, reason: null } as const;
  source = { ...source, journal: { ...debt, steps: [{ ...hold, state: "begun" }, ...journal.steps] } };
  await assert.rejects(steps().startDestination(start), /neither been verified/u);
  source = { ...source, journal: { ...debt, steps: [{ ...hold, state: "finished" }, ...journal.steps] } };
  assert.equal(await steps().startDestination(start), 2);
});

void test("destination journals unpack and stages only owned completed volumes before undo", async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gateway-docker-stage-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const config = resolveConfigFilePath(environment);
  await mkdir(dirname(config), { recursive: true, mode: 0o700 });
  await writeFile(config, JSON.stringify({ daemon: { nodeId: "new" } }), { mode: 0o600 });
  const operations = nodeConfigWriteOperations;
  const move = { role: "gateways", machine: "new", previousMachine: "old", by: "operator", how: "terminal" } as const;
  const entry = await recordOpenMove(move, environment, operations);
  const local = { environment, operations, move: { role: "gateways", dockerHost: null, number: entry.number, recordAt: entry.at } } as const;
  const name = "codex-lb";
  const volume = "codex-lb-data";
  const id = fakeContainerId(name);
  const sourceId = fakeContainerId("old-codex");
  const source: GatewayMoveSource = { engineId: "old", refusals: [], containers: [{
    kind: "codex", id: sourceId, image: "image:1", imageId: `sha256:${sourceId}`, architecture: "arm64", transfer: { pull: "image:1" },
    imageBytes: 1, volumeBytes: 1, environment: new PrivateEnvironment(new Map()), ports: [], restartPolicy: "always", createdByCairn: true,
    plan: { kind: "codex-lb", name, image: "image:1", volume, mountPath: "/data", ports: [], command: [], restartPolicy: "always" },
  }] };
  const containers = new Map<string, string>();
  const volumes = new Set([volume]);
  const base = fakeDocker(containers, volumes, new Set());
  let label = "foreign", dockerDown = false;
  let rejectRemove = false;
  const adapter: typeof base = { ...base, run: async (args, _mode, signal) => {
    if (args[0] === "info") return dockerDown ? { exitCode: 1, stdout: "" } : { exitCode: 0, stdout: "fixture-engine" };
    if (args[0] === "create") {
      assert.ok(signal, "staging supplies a Docker deadline");
      assert.equal(args[args.indexOf("--restart") + 1], "no");
      assert.deepEqual((await readGatewayMoveState(local))?.containers, [{ name, sourceId }]);
      containers.set(name, "image:1");
      return { exitCode: 0, stdout: id };
    }
    if (args[1] === "inspect" && args[0] === "volume") return { exitCode: 0, stdout: label };
    if (args[1] === "inspect" && args[0] === "container") {
      return containers.has(name) ? { exitCode: 0, stdout: `${sourceId}|${id}|created|no` }
        : { exitCode: 1, stdout: "", stderr: "No such container" };
    }
    if (args[0] === "rm") {
      if (rejectRemove) return { exitCode: 1, stdout: "" };
      assert.equal(args.at(-1), id);
      return base.run(["container", "rm", id]);
    }
    return base.run(args);
  } };
  const progress: string[] = [];
  const steps = gatewayMoveDockerSteps({ environment, entry, dockerHost: null, operations, print: () => undefined, dockerAt: () => adapter,
    progress: { isTerminal: false, write: line => { progress.push(line); } } });
  const inputs = { input: Readable.from([]), connectorStateRoot: root, platform: process.platform, signal: new AbortController().signal };
  const made = { files: [], volumes: [{ name: volume, containerId: sourceId }] };
  await context.test("unpack reports a failed Docker contact before reading stdin", async () => {
    dockerDown = true;
    try {
      await assert.rejects(steps.unpackStopped(inputs, () => assert.fail("unpack began without Docker")),
        { code: "GATEWAY_DOCKER", message: "Docker does not answer on this machine." });
    } finally { dockerDown = false; }
  });
  await context.test("a changed receiver cannot complete an unpack", async () => {
    try {
      await assert.rejects(steps.unpackStopped(inputs, async ({ save }) => {
        await saveRecordCopy([{ ...entry, receiverKey: "a".repeat(64) }], entry, environment, operations);
        await save({ ...made, complete: true });
        assert.fail("a stale receipt completed the unpack");
      }), /receiver changed/u);
      assert.equal(await readGatewayMoveState(local), undefined);
    } finally { await saveRecordCopy([entry], entry, environment, operations); }
  });
  const unpack = (complete: boolean) => steps.unpackStopped(inputs, async ({ save, leftovers }, stage) => {
    await assert.rejects(steps.undoDestination(), /busy/u);
    if (leftovers !== undefined) assert.deepEqual(leftovers.volumes, made.volumes);
    const unpacked = complete ? { ...made, complete: true as const } : made;
    await save(unpacked);
    assert.deepEqual((await readGatewayMoveState(local))?.unpacked, unpacked);
    await stage!(planContainers(source), unpacked);
    return { made: unpacked, values: { codexReader: true, claudeCa: "fixture CA" } };
  });
  await assert.rejects(unpack(false), /incomplete/u);
  await assert.rejects(unpack(true), /not owned/u);
  label = sourceId;
  assert.deepEqual(await unpack(true), { codexReader: true, claudeCa: "fixture CA" });
  assert.deepEqual((await readGatewayMoveState(local))?.containers, [{ name, sourceId, createdId: id }]);
  await recordMoveOutcome(entry, "went-back", environment, operations);
  rejectRemove = true;
  const staged = await readGatewayMoveState(local);
  await assert.rejects(steps.undoDestination(), /Could not remove container/u);
  assert.deepEqual(await readGatewayMoveState(local), staged);
  rejectRemove = false;
  await steps.undoDestination();
  assert.deepEqual([containers.size, volumes.size, await readGatewayMoveState(local)], [0, 0, undefined]);
  await context.test("an unavailable engine leaves the image record without blocking undo", async () => {
    const triedImage = { id: `sha256:${sourceId}`, engine: "fixture-engine", owned: [`sha256:${sourceId}`] };
    await saveGatewayMoveState(local, { triedImage });
    dockerDown = true;
    try {
      await steps.undoDestination();
      assert.deepEqual((await readGatewayMoveState(local))?.triedImage, triedImage);
    } finally { dockerDown = false; await clearGatewayMoveState(local); }
  });
  assert.match(progress.join(""), /unpacking and staging gateways.*\(0s\)/u);
  assert.match(progress.join(""), /undoing destination gateway changes.*\(0s\)/u);

  const next = await recordOpenMove({ ...move, number: entry.number + 1 }, environment, operations);
  const completed = { ...local, move: { ...local.move, number: next.number, recordAt: next.at } };
  await saveGatewayMoveState(completed, { unpacked: { ...made, complete: true } });
  const nextSteps = gatewayMoveDockerSteps({ environment, entry: next, dockerHost: null, operations,
    print: () => undefined, dockerAt: () => assert.fail("clearing destination state must not use Docker") });
  await assert.rejects(nextSteps.clearCompleted("new"), /does not permit/u);
  await recordMoveOutcome(next, "started", environment, operations);
  await recordMoveOutcome(next, "done", environment, operations);
  await nextSteps.clearCompleted("new");
  assert.equal(await readGatewayMoveState(completed), undefined);
});
