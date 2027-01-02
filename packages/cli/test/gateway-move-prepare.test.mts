import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { mkdir, readFile, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { openProgramRun, readProgramRun, resolveProgramRunPath, ROLE_MOVE_RUN } from "@cairn/contract/program-run";
import { nodeConfigWriteOperations, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { createServer, type Server } from "node:net";
import { resolve as absolute } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { inspect } from "node:util";
import { test, finishTests } from "./support/shared-test-powershell.mts";
import { gatewaySourceProbe } from "@cairn/contract/host-move";
import { MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { resolveInstallLockPath } from "@cairn/contract/install-config";
import { createWindowsConfigWriteOperations, tryTakeRunLock } from "@cairn/host-service";
import { gatewayTransferRefusal } from "@cairn/host-service/move-pipe-client";
import { CLIPROXY_CURL_IMAGE } from "@cairn/host-service/cliproxy-management";
import { CLIPROXY_MUSE_IMAGE } from "@cairn/host-service/cliproxy-muse-usage";
import { checkNewMachine, summarizeGatewayMove, type CheckNewMachineInputs, type GatewayMoveClock } from "../src/gateway-move-check.ts";
import { cancelCodexImageTrial, exportImage, prepareImages, readWithImageRecovery, stagePreOpenCodexImage } from "../src/gateway-move-images.ts";
import { gatewayProbeRefusal, gatewayRoleRefusal, serveGatewayPrepare, sourcePrepareFacts } from "../src/gateway-move-prepare.ts";
import { GATEWAY_CHECK_HELPERS, withGatewayCheckHelpers } from "../src/gateway-move-check-helpers.ts";
import { runRoleMoveCommand } from "../src/role-move-command.ts";
import { clearGatewayMoveState, readGatewayMoveState, resolveGatewayMoveStatePath, saveGatewayMoveState } from "../src/gateway-move-state.ts";
import { planContainers } from "../src/gateway-move-plan.ts";
import { readHeldGatewayLaunch, readOldGateway, type ReadOldGatewayInputs } from "../src/gateway-move-source.ts";
import { PrivateEnvironment, type GatewayMoveSource } from "../src/gateway-move-source-types.ts";
import { buildPlan } from "../src/model-gateway-install.ts";
import { gatewayMoveOpen } from "../src/model-gateway-record.ts";
import type { ModelGatewayDockerAdapter } from "../src/model-gateway-runtime.ts";

const ID = "a".repeat(64);
const IMAGE = `sha256:${"b".repeat(64)}`;
const HAND_BUILT = `sha256:${"c".repeat(64)}`;
const SECRET = "made-up-value";

type Answer = Readonly<{ exitCode?: number; stdout?: string; stderr?: string }>;
/** A Docker that answers each command from the first matching pattern, and records what it was asked. */
function docker(answers: readonly (readonly [RegExp, Answer | (() => Answer | Promise<Answer>)])[], load = `Loaded image ID: ${HAND_BUILT}\n`) {
  const asked: string[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const received: string[] = [];
  const hidden: string[] = [];
  let helperId: string | undefined, trialVolumeOwner: string | undefined;
  const adapter: ModelGatewayDockerAdapter = {
    run: async (argumentsList, _mode, _signal, privacy) => {
      if (privacy !== undefined) hidden.push(...privacy.output.map(index => argumentsList[index]!));
      const line = argumentsList.join(" ");
      asked.push(line);
      const found = answers.find(([pattern]) => pattern.test(line))?.[1];
      const answer = typeof found === "function" ? await found() : found;
      if (line.startsWith("run --detach")) helperId = /cairn\.move=([a-f0-9]+)/u.exec(line)?.[1];
      if (line.startsWith("rm --force")) helperId = undefined;
      if (!answer?.stderr?.includes("Cannot inspect helper") && line.startsWith("container inspect") && (!line.includes("cairn-move-try-") || line.includes("cairn.move")) && /cairn-move-(?:helper|probe|try)-/u.test(line)) {
        return helperId === undefined ? { exitCode: 1, stdout: "", stderr: "No such container" }
          : { exitCode: 0, stdout: `${helperId}|${ID}|running|no` };
      }
      if (answer === undefined && line.startsWith("image inspect") && !line.includes("--format")) return { exitCode: 1, stdout: "", stderr: "No such image" };
      if (line.startsWith("volume create") && line.includes("cairn-move-try-")) trialVolumeOwner = /cairn\.move=([a-f0-9]+)/u.exec(line)?.[1];
      if (answer === undefined && /^volume inspect .*cairn-move-try-/u.test(line)) return trialVolumeOwner === undefined
        ? { exitCode: 1, stdout: "", stderr: "No such volume" } : { exitCode: 0, stdout: trialVolumeOwner };
      if (line.startsWith("volume rm cairn-move-try-")) trialVolumeOwner = undefined;
      const owned = /--name (cairn-move-(?:helper|probe|try)-[^ ]+).*cairn\.move=([a-f0-9]+)/u.exec(line);
      if (owned !== null) {
        const saved = JSON.parse(await readFile(resolveProgramRunPath(GATEWAY_CHECK_HELPERS, process.env), "utf8")) as unknown;
        assert.ok(typeof saved === "object" && saved !== null && "helper" in saved);
        assert.deepEqual(saved.helper, { name: owned[1], owner: owned[2] });
      }
      return { exitCode: 0, stdout: "", ...answer };
    },
    stream: async (argumentsList, input, signal) => {
      if (input !== undefined) received.push(String(await buffer(input)));
      signals.push(signal);
      asked.push(argumentsList.join(" "));
      const output = new PassThrough();
      if (argumentsList[1] === "load" && load.endsWith("!cut")) {
        output.write(load.slice(0, -4));
        setImmediate(() => output.destroy(new Error("the load was cut")));
      } else output.end(argumentsList[1] === "load" ? load : "tar");
      return { output, result: Promise.resolve({ exitCode: 0, stdout: "" }) };
    },
    hostPath: (path) => Promise.resolve(path),
  };
  return { adapter, asked, signals, received, hidden };
}

const df = (free: number): Answer => ({ stdout: `Filesystem 1024-blocks Used Available Capacity Mounted\noverlay 100 1 ${free} 1% /` });
const PLENTY = 100 * 1024 ** 2;

function oldContainer(changes: Readonly<{ env?: string[]; state?: object; host?: object; image?: string; entrypoint?: string[] | null; networks?: object }> = {}) {
  return JSON.stringify({ Id: ID, Image: IMAGE, State: { Running: true, Restarting: false, Paused: false, ...changes.state }, NetworkSettings: { Networks: changes.networks ?? { bridge: {} } },
    Config: { Image: changes.image ?? MODEL_GATEWAY_IMAGES.claude.reference, Env: ["PATH=/bin", `OWNER_KEY=${SECRET}`, ...changes.env ?? []], Cmd: ["server", "--headless"], Entrypoint: changes.entrypoint === undefined ? ["run"] : changes.entrypoint, Hostname: ID.slice(0, 12) },
    HostConfig: { RestartPolicy: { Name: "always" }, NetworkMode: "bridge", LogConfig: { Type: "json-file", Config: {} },
      PortBindings: { "3456/tcp": [{ HostIp: "127.0.0.1", HostPort: "3456" }] }, ...changes.host },
    Mounts: [{ Type: "volume", Name: "teamclaude-data", Destination: "/data", RW: true }] });
}

const record = { resources: [{ kind: "container", name: "teamclaude", image: MODEL_GATEWAY_IMAGES.claude.reference, volume: "teamclaude-data", ports: [3456], created: false }],
  balancers: ["claude"], publicCaPath: "/made-up/ca.pem" } as const;

async function read(container = oldContainer(), changes: Partial<ReadOldGatewayInputs> = {}, free = PLENTY) {
  const { adapter } = docker([
    [/^info .*ID/u, { stdout: "old-engine" }],
    [/LoggingDriver/u, { stdout: "json-file" }],
    [/^container inspect/u, { stdout: container }],
    [/^image inspect/u, { stdout: JSON.stringify({ Size: 1000, Architecture: "arm64", RepoDigests: [MODEL_GATEWAY_IMAGES.claude.repoDigest], Config: { Env: ["PATH=/bin"], Cmd: ["server", "--headless"], Entrypoint: ["run"] } }) }],
    [/^volume inspect/u, { stdout: "local 0" }],
    [/--entrypoint du/u, { stdout: "4\t/measure" }],
    [/--entrypoint df/u, df(free)],
  ]);
  return readOldGateway({ environment: process.env, adapter, gateway: record, stateDirectory: absolute("/made-up"), codexGatewayImage: undefined, clientPorts: { claude: 13456 },
    portProblem: () => Promise.resolve(undefined), ...changes });
}
const codes = (result: Readonly<{ refusals: readonly Readonly<{ code: string }>[] }>) => result.refusals.map((entry) => entry.code);

void test("source prepare names a running custom Codex container without stopping it", async () => {
  const plan = buildPlan(absolute("/made-up"), undefined, ["codex"])!.codexLb;
  const fake = docker([[/^info .*ID/u, { stdout: "old-engine" }], [/LoggingDriver/u, { stdout: "json-file" }],
    [/^container inspect/u, { stdout: JSON.stringify({ Id: ID, Image: IMAGE, State: { Running: true }, NetworkSettings: { Networks: {} },
      Config: { Image: IMAGE, Hostname: ID.slice(0, 12) }, HostConfig: { RestartPolicy: { Name: "always" }, NetworkMode: "bridge", LogConfig: { Type: "json-file" },
        PortBindings: Object.fromEntries(plan.ports.map(({ hostPort, containerPort }) => [`${containerPort}/tcp`, [{ HostIp: "127.0.0.1", HostPort: String(hostPort) }]])) },
      Mounts: [{ Type: "volume", Name: plan.volume, Destination: plan.mountPath, RW: true }] }) }],
    [/^image inspect/u, { stdout: '{"Size":1,"Architecture":"arm64","RepoDigests":[],"Config":{}}' }],
    [/^volume inspect/u, { stdout: "local 0" }], [/--entrypoint du/u, { stdout: "4\t/measure" }], [/--entrypoint df/u, df(PLENTY)]]);
  const inputs = { adapter: fake.adapter, codexGatewayImage: IMAGE, gateway: { ...record, balancers: ["codex"] as const } };
  const source = await read(undefined, inputs);
  assert.match(gatewayProbeRefusal(source.refusals).refused, /custom image.*Container: codex-lb\./u);
  const planned = await read(undefined, { ...inputs, allowCustomImage: true });
  assert.deepEqual(planned.refusals, []);
  assert.equal(planned.containers[0]?.imageId, IMAGE);
  assert.ok(!fake.asked.some(line => /^container (?:stop|kill|rename|update)\b/u.test(line)));
});
void test("held launch reads follow the set-up gateways and preserve their launch settings", async context => {
  const stateDirectory = absolute("/made-up");
  const { teamClaude, codexLb, cliproxy } = buildPlan(stateDirectory, undefined, ["claude", "codex", "gemini"])!;
  const gateways = (["gemini", "codex", "claude"] as const).map((kind, index) => {
    const plan = [cliproxy, codexLb, teamClaude][index]!;
    const id = String(index + 1).repeat(64);
    const pin = MODEL_GATEWAY_IMAGES[kind];
    return { kind, plan, pin, id, imageId: `sha256:${id}`, name: plan.name, volume: plan.volume, created: true,
      restart: "unless-stopped", startedAt: "stopped", server: { kind, port: plan.ports[0]!.hostPort } };
  });
  const fake = docker([
    [/LoggingDriver/u, { stdout: "json-file" }],
    ...gateways.flatMap(({ kind, plan, pin, id, imageId, name, volume }) => [
      [new RegExp(`^container inspect --format \\{\\{json \\.\\}\\} ${id}$`, "u"), { stdout: JSON.stringify({
        Id: id, Name: `/${name}-moving`, Image: imageId, State: { Running: false }, NetworkSettings: { Networks: {} },
        Config: { Image: pin.reference, Env: [], Cmd: null, Entrypoint: null, Hostname: id.slice(0, 12) },
        HostConfig: { RestartPolicy: { Name: "no" }, NetworkMode: "bridge", LogConfig: { Type: kind === "gemini" ? "none" : "json-file" },
          PortBindings: Object.fromEntries(plan.ports.map(port => [`${port.containerPort}/tcp`, [{ HostIp: "127.0.0.1", HostPort: String(port.hostPort) }]])),
          ...kind === "gemini" && { CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"], Tmpfs: { [plan.tmpfs!.path]: plan.tmpfs!.options } } },
        Mounts: [{ Type: "volume", Name: volume, Destination: plan.mountPath, RW: true }],
      }) }],
      [new RegExp(`^image inspect .* ${imageId}$`, "u"), { stdout: JSON.stringify({ Size: 1, Architecture: "arm64", RepoDigests: [pin.repoDigest], Config: {} }) }],
      [new RegExp(`^container inspect .*cairn.created.* ${id}$`, "u"), { stdout: `${id}|/${name}-moving|1|["ALL"]|["no-new-privileges"]|volume:${volume}:/data:true|false|2026-12-31T00:00:00Z` }],
    ] as const),
    [/^volume inspect/u, { stdout: "local 0" }],
  ]);
  const resources = gateways.map(({ id, name, volume, pin, plan }) => ({
    kind: "container" as const, name, volume, image: pin.repoDigest, created: true, containerId: id, ports: plan.ports.map(({ hostPort }) => hostPort),
  }));
  const readHeld = (balancers: ReadOldGatewayInputs["gateway"]["balancers"], held = gateways) =>
    readHeldGatewayLaunch({ adapter: fake.adapter, gateway: { resources, publicCaPath: absolute("/made-up/ca.pem"), ...(balancers === undefined ? {} : { balancers }) },
      stateDirectory, codexGatewayImage: undefined }, held);
  await context.test("the held pack uses the prepare order and omits a gateway that was not set up", async () => {
    assert.deepEqual((await readHeld(["claude", "codex"])).map(({ kind }) => kind), ["claude", "codex"]);
    await assert.rejects(readHeld(["claude", "codex"], gateways.filter(({ kind }) => kind !== "claude")), /does not identify TeamClaude/u);
  });
  await context.test("the held pack keeps the original restart policy and refuses a retry count", async () => {
    const codex = gateways.find(({ kind }) => kind === "codex")!;
    const [launch] = await readHeld(["codex"], [codex]);
    assert.equal(launch?.restartPolicy, "unless-stopped");
    await assert.rejects(readHeld(["codex"], [{ ...codex, restart: "on-failure:3" }]), /RestartPolicy/u);
  });
  await context.test("the held Gemini check verifies the renamed container by its saved ID", async () => {
    const gemini = gateways.find(({ kind }) => kind === "gemini")!;
    const [launch] = await readHeld(["gemini"], [gemini]);
    assert.equal(launch?.id, gemini.id);
    assert.ok(fake.asked.some(line => line.includes("cairn.created") && line.endsWith(gemini.id)));
    await assert.rejects(readHeld(["gemini"], [{ ...gemini, name: "foreign-gemini" }]), /not the Gemini container Cairn installed/u);
  });
});

void test("the old machine is read with environment values that only their own method shows", async () => {
  const source = await read();
  assert.deepEqual(codes(source), []);
  const [container] = source.containers;
  assert.deepEqual(container!.environment.entries(), [["OWNER_KEY", SECRET]]);
  assert.doesNotMatch(JSON.stringify(source) + inspect(source, { depth: 9 }), new RegExp(SECRET, "u"));
  const facts = sourcePrepareFacts(source);
  assert.equal("step" in facts && facts.step, "prepare-source");
  assert.doesNotMatch(JSON.stringify(facts), new RegExp(`${SECRET}|OWNER_KEY|--headless|Entrypoint`, "u"));
  if ("step" in facts && facts.step === "prepare-source") {
    assert.deepEqual(gatewaySourceProbe(facts), { engineId: "old-engine", containers: [{ kind: "claude",
      name: "teamclaude", volume: "teamclaude-data", id: ID, imageBytes: 1000, volumeBytes: 4096, ports: [{ hostPort: 3456 }] }] });
  }
  assert.deepEqual(sourcePrepareFacts({ ...source, engineId: "" }), { refused: "Invalid gateway prepare fact: engineId." });
  const brokenRead = await read("OWNER_KEY=private");
  assert.doesNotMatch(JSON.stringify(brokenRead.refusals), /OWNER_KEY=private/u);
  const summary = summarizeGatewayMove(source, { refusals: [], leftovers: [], requiredBytes: 0 });
  assert.deepEqual(summary.containers, [{ name: "teamclaude", kind: "claude", imageBytes: 1000, volumeBytes: 4096, sendsImage: false, environmentNames: ["OWNER_KEY"], createdByCairn: false }]);
});

void test("prepare replies keep local refusal details private", async () => {
  for (const [code, message] of [["drive-unread", `/${SECRET} could not be read.`],
    ["docker-failed", `Docker info failed: ${SECRET}`], ["install-record", `Invalid record at /${SECRET}`]] as const) {
    const reply = code === "install-record" ? gatewayRoleRefusal(message) : gatewayProbeRefusal([{ code, message }]);
    assert.doesNotMatch(reply.refused, new RegExp(SECRET, "u"));
    assert.match(reply.refused, /drive|Docker|install record/u);
  }
  for (const [code, details, expected] of [
    ["docker-unreachable", {}, "Docker does not answer on this machine."],
    ["probe-failed", { gateway: "codex", ports: [2455] }, "Docker could not publish the destination port. Gateway: codex-lb. Ports: 2455."],
    ["image-unknown", { gateway: "codex", container: "codex-lb" }, "The source runs a gateway image that Cairn does not know. Gateway: codex-lb. Container: codex-lb."],
    ["gemini-identity", { gateway: "gemini", container: "cliproxyapi" }, "Check that the source Gemini container is the one Cairn installed. Gateway: cliproxyapi. Container: cliproxyapi."],
  ] as const) assert.equal(gatewayProbeRefusal([{ code, details, message: SECRET }]).refused, expected);
  assert.match(gatewayProbeRefusal([{ code: "stopped", message: SECRET }]).refused, /Retry the check or run cairn role-move end/u);
  const source = await read(oldContainer({ host: { Privileged: true } }));
  const [setting] = source.refusals;
  assert.equal(setting?.code, "setting-cannot-move");
  for (const [refusal, expected] of [
    [{ ...setting, message: SECRET }, /Container: teamclaude.*Settings: Privileged/u],
    [{ code: "port-taken", message: SECRET, details: { ports: [2455] } }, /Ports: 2455/u],
    [{ code: "container-taken", message: SECRET, details: { container: "codex-lb" } }, /Container: codex-lb/u],
  ] as const) {
    const reply = gatewayProbeRefusal([refusal]);
    assert.match(reply.refused, expected);
    assert.ok(!reply.refused.includes(SECRET));
  }
  const invalid = gatewayProbeRefusal([{ code: "setting-cannot-move", message: SECRET, details: { settings: [SECRET] } }]);
  assert.deepEqual(invalid, gatewayProbeRefusal([{ code: "setting-cannot-move", message: SECRET }]));
});

void test("an already cancelled CLI prepare disconnects without a request", async context => {
  let disconnected = false;
  const stop = AbortSignal.abort();
  const served = serveGatewayPrepare(new Promise(() => undefined), stop, {
    connected: true, send: () => assert.fail("cancelled prepare sent a reply"),
    disconnect: () => { disconnected = true; },
  });
  context.after(() => { assert.ok(disconnected); });
  assert.equal(disconnected, true);
  await served;
});

void test("CLI transfer replies keep private error text local", async context => {
  const at = "2026-12-31T10:00:00.000Z";
  const request = { step: "pack", phase: "open", attempt: 1, number: 1, old: "old", destination: "new",
    runStartedAt: at, recordAt: at, receiverKey: "a".repeat(64) };
  for (const [title, cancelled] of [["a transfer error stays private", false], ["a cancelled transfer reports its leftover helper", true]] as const) {
    await context.test(title, async () => {
      const stop = new AbortController(), replies: unknown[] = [];
      const error = cancelled ? Object.assign(new Error(SECRET), { code: "GATEWAY_LEFTOVER" }) : new TypeError(SECRET);
      await serveGatewayPrepare(Promise.resolve(request), stop.signal, {
        connected: true, disconnect: () => undefined, send: value => { replies.push(value); return true; },
      }, () => {
        if (cancelled) stop.abort();
        return Promise.reject(error);
      });
      assert.equal(JSON.stringify(replies).includes(SECRET), false);
      assert.deepEqual(replies, [cancelled
        ? { refused: "A gateway helper may remain. Go back to clean up, then start a new move." }
        : { refused: "Gateway transfer failed. Start a new move after going back.", errorClass: "TypeError" }]);
    });
  }
});

void test("the old machine refuses by name", async (t) => {
  const unfinished: readonly (readonly [string, object])[] = [
    ["update-unfinished", { move: { step: "creating" } }], ["update-unfinished", { move: { step: "accepted" } }],
    ["setup-unfinished", { unfinished: ["codex"] }], ["removal-unfinished", { removingGemini: true }],
  ];
  for (const [code, changes] of unfinished) {
    await t.test(code, async () => assert.deepEqual(codes(await read(oldContainer(), { gateway: { ...record, ...changes } })), [code]));
  }
  await t.test("a gateway that is down", async () => assert.deepEqual(codes(await read(oldContainer({ state: { Running: false } }))), ["gateway-down"]));
  await t.test("a paused gateway", async () => assert.deepEqual(codes(await read(oldContainer({ state: { Paused: true } }))), ["gateway-down"]));
  await t.test("an unhealthy gateway", async () => assert.deepEqual(codes(await read(oldContainer({ state: { Health: { Status: "unhealthy" } } }))), ["gateway-down"]));
  await t.test("a second network", async () => assert.match((await read(oldContainer({ networks: { bridge: {}, other: {} } }))).refusals[0]!.message, /Networks/u));
  await t.test("a command kept beside its own entrypoint", async () => {
    const [container] = (await read(oldContainer({ entrypoint: ["own"] }))).containers;
    assert.deepEqual([container!.entrypoint, container!.command], ["own", ["server", "--headless"]]);
  });
  await t.test("an image that is in no pin", async () => assert.deepEqual(codes(await read(oldContainer({ image: "made-up:1" }))), ["image-unknown"]));
  await t.test("settings the new container would not get", async () => {
    const source = await read(oldContainer({ host: { Privileged: true, Memory: 5 } }));
    assert.match(source.refusals[0]!.message, /cannot move: Privileged, Memory\./u);
  });
  const stays: readonly (readonly [string, Parameters<typeof oldContainer>[0]])[] = [
    ["IpcMode", { host: { IpcMode: "host" } }], ["RestartPolicy", { host: { RestartPolicy: { Name: "on-failure", MaximumRetryCount: 3 } } }],
    ["Entrypoint", { entrypoint: null }], ["Env", { env: ["FEATURE"] }],
  ];
  for (const [setting, changes] of stays) await t.test(setting, async () => assert.match((await read(oldContainer(changes))).refusals[0]!.message, new RegExp(`cannot move: ${setting}\\.`, "u")));
  await t.test("a taken client port", async () => assert.deepEqual(codes(await read(oldContainer(), { portProblem: () => Promise.resolve("held") })), ["client-port-taken"]));
  await t.test("a full Docker", async () => assert.deepEqual(codes(await read(oldContainer(), {}, 1)), ["old-engine-disk"]));
});

function source(hostPort: number, changes: Partial<GatewayMoveSource["containers"][number]> = {}): GatewayMoveSource {
  const plan = { kind: "codex-lb", name: "codex-lb", image: "unused", volume: "codex-lb-data", mountPath: "/var/lib/codex-lb", ports: [{ hostPort, containerPort: 2455 }], command: [], restartPolicy: "always" } as const;
  return { engineId: "old-engine", refusals: [], containers: [{ kind: "codex", plan, id: ID, image: HAND_BUILT, imageId: IMAGE, architecture: "arm64", transfer: { stream: true },
    imageBytes: 10, volumeBytes: 10, environment: new PrivateEnvironment(new Map([["OWNER_KEY", SECRET]])), ports: plan.ports, restartPolicy: "always", createdByCairn: true, ...changes }] };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** A clock that moves only when the code waits on it. */
function steppedClock(): GatewayMoveClock {
  let now = 0;
  return { now: () => now, wait: (milliseconds) => { now += milliseconds; return Promise.resolve(); } };
}

void test("the new machine is checked", async (t) => {
  const servers: Server[] = [];
  t.after(() => { for (const server of servers) server.close(); });
  const check = async (changes: Readonly<{ answers?: Parameters<typeof docker>[0]; publishes?: boolean; inputs?: Partial<CheckNewMachineInputs> }> = {}) => {
    const port = await freePort();
    let server: Server | undefined;
    const fake = docker([...changes.answers ?? [],
      [/^info/u, { stdout: "new-engine" }],
      [/--entrypoint df/u, df(PLENTY)],
      [/^run --detach/u, async () => {
        if (changes.publishes === false) return {};
        const nonce = /echo (\S+) \|/u.exec(fake.asked.at(-1)!)![1]!;
        server = createServer((socket) => socket.end(nonce));
        servers.push(server);
        await new Promise<void>((resolve) => server!.listen(port, "127.0.0.1", resolve));
        return {};
      }],
      [/^rm --force/u, () => { server?.close(); return {}; }],
    ]);
    const result = await checkNewMachine({ environment: process.env, source: source(port), adapter: fake.adapter, portProblem: () => Promise.resolve(undefined), platform: "linux", clock: steppedClock(), ...changes.inputs });
    return { ...result, asked: fake.asked, port };
  };
  await t.test("a machine that passes, with its probe removed", async () => {
    const result = await check();
    assert.deepEqual([codes(result), result.leftovers], [[], []]);
    assert.ok(result.asked.some((line) => line === `rm --force ${ID}`));
  });
  await t.test("leftovers of an earlier move", async () => {
    const result = await check({ answers: [[/^container ls/u, { stdout: "created" }], [/^container inspect/u, { stdout: `${ID}|${ID}|created|no` }], [/^volume ls/u, { stdout: "codex-lb-data" }], [/^volume inspect/u, { stdout: ID }]] });
    assert.deepEqual([codes(result), result.leftovers], [[], [{ kind: "container", name: "codex-lb" }, { kind: "volume", name: "codex-lb-data" }]]);
  });
  const refused: readonly (readonly [string, Parameters<typeof check>[0]])[] = [
    ["source-engine-missing", { inputs: { source: { ...source(2455), engineId: "" } } }],
    ["same-engine", { answers: [[/^info/u, { stdout: "old-engine" }]] }],
    ["docker-unreachable", { answers: [[/^info/u, { exitCode: 1 }]] }],
    ["container-taken", { answers: [[/^container ls/u, { stdout: "running" }], [/^container inspect/u, { stdout: `${ID}|${ID}|created|no` }]] }],
    // A TeamClaude that `model-gateway update` made and someone stopped carries the label with another ID.
    ["container-taken", { answers: [[/^container ls/u, { stdout: "exited" }], [/^container inspect/u, { stdout: "d".repeat(64) }]] }],
    ["volume-taken", { answers: [[/^volume ls/u, { stdout: "codex-lb-data" }], [/^volume inspect/u, { stdout: "" }]] }],
    // A volume with accounts that an uninstall left behind carries cairn.created and no container.
    ["volume-taken", { answers: [[/^volume ls/u, { stdout: "codex-lb-data" }], [/^volume inspect.*cairn\.created/u, { stdout: "1" }]] }],
    ["volume-taken", { answers: [[/^volume ls/u, { stdout: "codex-lb-data" }], [/^volume inspect.*cairn\.move/u, { stdout: "d".repeat(64) }]] }],
    ["image-unread", { answers: [[/^image inspect/u, { exitCode: 1, stderr: "Cannot connect to the Docker daemon" }]] }],
    ["drive-full", { inputs: { driveFreeBytes: () => Promise.resolve(1) } }],
    ["drive-unread", { inputs: { driveFreeBytes: () => Promise.reject(new Error("no drive")) } }],
    ["engine-disk", { answers: [[/--entrypoint df/u, df(1)]] }],
    ["port-taken", { inputs: { portProblem: () => Promise.resolve("held") } }],
    ["port-taken", { answers: [[/^run --detach/u, { exitCode: 125, stderr: "port is already allocated" }]] }],
    ["port-unreachable", { publishes: false }],
  ];
  for (const [code, changes] of refused) await t.test(code, async () => assert.deepEqual(codes(await check(changes)), [code]));
  await t.test("an image that was there stays", async () => {
    const result = await check({ answers: [[/^image inspect/u, { exitCode: 1, stderr: "Cannot connect to the Docker daemon" }]] });
    assert.ok(!result.asked.some((line) => line.startsWith("image rm")));
  });
  await t.test("an image whose pull failed half way is still removed", async () => {
    const result = await check({ answers: [[/^image inspect/u, { exitCode: 1, stderr: "Error: No such image: helper" }], [/^pull/u, broken]] });
    assert.deepEqual(codes(result), ["docker-failed"]);
    assert.ok(result.asked.some((line) => line.startsWith("image rm")));
  });
  await t.test("a folder that cannot be read is named in plain words", { skip: process.platform === "win32" }, async () => {
    const home = process.env.HOME;
    process.env.HOME = "/made-up-missing";
    try {
      const result = await check({ inputs: { platform: "darwin" } });
      assert.match(result.refusals[0]!.message, /could not be read: \/made-up-missing could not be read\.$/u);
    } finally { process.env.HOME = home; }
  });
  await t.test("a probe that cannot be removed is named, and ends by itself", async () => {
    const result = await check({ publishes: false, inputs: { source: source(2455, { ports: [
      { hostPort: 2455, containerPort: 2455 }, { hostPort: 2456, containerPort: 2456 },
    ] }) }, answers: [[/^image inspect/u, { exitCode: 1, stderr: "Error: No such image: helper" }],
      [/^run --detach/u, { exitCode: 1, stderr: "port is already allocated" }], [/^rm --force/u, broken]] });
    assert.deepEqual(codes(result), ["port-taken", "cleanup-failed", "ports-unchecked"]);
    assert.equal(result.engineFreeBytes, PLENTY * 1024);
    assert.match(result.refusals[1]!.message, /cairn-move-probe-/u);
    assert.match(result.refusals[2]!.message, /2456/u);
    assert.equal(result.asked.filter(line => line.startsWith("run --detach")).length, 1);
    assert.ok(result.asked.some((line) => /^run --detach --rm --init .*--entrypoint timeout \S+ \d+ sh -c /u.test(line)));
    assert.equal(result.asked.some((line) => line.startsWith("image rm")), false);
  });
  await t.test("an unconfirmed disk helper leaves the ports unchecked", async () => {
    const result = await check({ inputs: { source: source(2455) }, answers: [
      [/^container inspect .*cairn-move-helper-/u, { exitCode: 1, stderr: "Cannot inspect helper" }],
    ] });
    assert.deepEqual(codes(result), ["cleanup-failed", "ports-unchecked"]);
    assert.equal(result.engineFreeBytes, PLENTY * 1024);
    assert.match(result.refusals[1]!.message, /2455/u);
    assert.ok(!result.asked.some(line => line.startsWith("run --detach")));
    await unlink(resolveProgramRunPath(GATEWAY_CHECK_HELPERS, process.env));
  });
  await t.test("a stopped port probe keeps measured free space", async () => {
    const stop = new AbortController();
    const result = await check({ inputs: { source: source(2455), signal: stop.signal }, answers: [
      [/^run --detach/u, () => { stop.abort(); return { exitCode: 1 }; }],
    ] });
    assert.deepEqual(codes(result), ["stopped"]);
    assert.equal(result.engineFreeBytes, PLENTY * 1024);
  });
  await t.test("a port the role change frees is not probed", async () => {
    const port = await freePort();
    const result = await check({ inputs: { source: source(port), freedPorts: [port], portProblem: () => Promise.resolve("held") } });
    assert.deepEqual(codes(result), []);
  });
});

void test("images reach the new machine", async (t) => {
  const prepare = async (from: GatewayMoveSource, answers: Parameters<typeof docker>[0]) => {
    const fake = docker(answers);
    const result = await prepareImages({ source: from, adapter: fake.adapter, readImage: async (imageId) => (await exportImage(fake.adapter, imageId)).output, clock: steppedClock() });
    return { ...result, asked: fake.asked, received: fake.received, hidden: fake.hidden };
  };
  const loaded: Parameters<typeof docker>[0][number] = [/^image inspect/u, { stdout: HAND_BUILT }];
  await t.test("a pin is pulled by digest and tagged", async () => {
    const { repoDigest, reference } = MODEL_GATEWAY_IMAGES.codex;
    const result = await prepare(source(2455, { transfer: { pull: repoDigest }, image: reference }), []);
    assert.deepEqual([codes(result), result.asked.filter((line) => /^(?:pull|tag) /u.test(line))], [[], [`pull ${repoDigest}`, `tag ${repoDigest} ${reference}`]]);
  });
  await t.test("a name with a digest is not tagged", async () => {
    const { repoDigest, reference } = MODEL_GATEWAY_IMAGES.codex;
    const both = `${reference}${repoDigest.slice(repoDigest.indexOf("@"))}`;
    const result = await prepare(source(2455, { transfer: { pull: repoDigest }, image: both }), []);
    assert.deepEqual([codes(result), result.asked.filter((line) => /^(?:pull|tag) /u.test(line))], [[], [`pull ${repoDigest}`]]);
  });
  await t.test("a cut transfer is refused and what it loaded is removed", async () => {
    let listed = 0;
    const result = await prepare(source(2455), [[/^image ls/u, () => ({ stdout: listed++ === 0 ? "" : HAND_BUILT })], [/^image inspect/u, { exitCode: 1 }]]);
    assert.deepEqual(codes(result), ["image-transfer"]);
    assert.ok(result.asked.includes(`image rm ${HAND_BUILT}`));
  });
  await t.test("a source that the new machine never took is closed", async () => {
    const sent = Readable.from("tar");
    const fake = docker([]);
    const adapter: ModelGatewayDockerAdapter = { run: fake.adapter.run, hostPath: fake.adapter.hostPath };
    const result = await prepareImages({ source: source(2455), adapter, readImage: () => Promise.resolve(sent) });
    assert.deepEqual([codes(result), sent.destroyed], [["image-transfer"], true]);
  });
  await t.test("a source that fails is refused", async () => {
    const fake = docker([]);
    const result = await prepareImages({ source: source(2455), adapter: fake.adapter, readImage: () => Promise.reject(new Error("made up")) });
    assert.deepEqual(codes(result), ["image-transfer"]);
  });
  await t.test("a throwaway that stays is named, and the other is still removed", async () => {
    const result = await prepare(source(2455), [loaded, [/^container inspect/u, { stdout: "false" }], [/^info/u, { stdout: "aarch64" }],
      [/^rm --force/u, { exitCode: 1, stderr: "made up" }]]);
    assert.deepEqual(codes(result), ["image-cannot-run", "cleanup-failed"]);
    assert.ok(result.asked.some((line) => line.startsWith("volume rm cairn-move-try-")));
    assert.match(result.refusals[0]!.message, /did not start/u);
    assert.doesNotMatch(result.refusals[0]!.message, /Build it/u);
  });
  await t.test("every reference that a load brought is removed, and nothing that was there", async () => {
    const fake = docker([[/^image ls/u, { stdout: "sha256:old kept:1" }], loaded, [/^container inspect/u, { stdout: "false" }]], "Loaded image: kept:1\nLoaded image: new:1\nLoaded image: new:2\n");
    await prepareImages({ source: source(2455), adapter: fake.adapter, readImage: () => Promise.resolve(Readable.from("tar")), clock: steppedClock() });
    assert.deepEqual(fake.asked.filter((line) => line.startsWith("image rm ")), ["new:1", "new:2", IMAGE].map((reference) => `image rm ${reference}`));
  });
  await t.test("a pulled image for another processor is refused", async () => {
    const { repoDigest } = MODEL_GATEWAY_IMAGES.codex;
    const result = await prepare(source(2455, { transfer: { pull: repoDigest }, image: MODEL_GATEWAY_IMAGES.codex.reference }),
      [[/^image inspect --format \{\{\.Id/u, { exitCode: 1, stderr: "Error: No such image: made-up" }], [/^image inspect/u, { stdout: "amd64" }], [/^info/u, { stdout: "aarch64" }]]);
    assert.deepEqual(codes(result), ["image-cannot-run"]);
    assert.ok(!result.asked.some((line) => line.startsWith("tag ")));
    assert.ok(result.asked.includes(`image rm ${repoDigest}`));
  });
  await t.test("a load cut after it named an image leaves nothing", async () => {
    const fake = docker([], "Loaded image: new:1\n!cut");
    const result = await prepareImages({ source: source(2455), adapter: fake.adapter, readImage: () => Promise.resolve(Readable.from("tar")) });
    assert.deepEqual(codes(result), ["image-transfer"]);
    assert.ok(fake.asked.includes("image rm new:1"));
  });
  await t.test("pre-open import checks the loaded image ID before starting it", async () => {
    for (const [loadedId, architecture, wasPresent] of [[IMAGE, "arm64", false], [HAND_BUILT, "arm64", false],
      [IMAGE, "amd64", true]] as const) {
      const path = resolveProgramRunPath(GATEWAY_CHECK_HELPERS, process.env);
      const fake = docker([[/^image ls/u, { stdout: wasPresent ? IMAGE : "" }],
        [/^image inspect .*Architecture/u, { stdout: architecture }], [/^image inspect/u, async () => {
          const saved = JSON.parse(await readFile(path, "utf8")) as { trial: { loaded: string[] } };
          assert.deepEqual(saved.trial.loaded, wasPresent ? [] : [loadedId]);
          return { stdout: loadedId };
        }],
        [/^info .*ID/u, { stdout: "fixture-engine" }], [/^info/u, { stdout: "aarch64" }],
        [/^container inspect.*State.Running/u, { stdout: "true" }],
        [/^exec/u, { stdout: "  0: 00000000:0997 00000000:0000 0A" }]], `Loaded image ID: ${loadedId}\n`);
      const original = fake.adapter.stream!;
      const adapter = { ...fake.adapter, stream: async (...args: Parameters<typeof original>) => {
        const saved = JSON.parse(await readFile(path, "utf8")) as { trial: unknown };
        assert.deepEqual(saved.trial, { imageId: IMAGE, wasPresent });
        return original(...args);
      } };
      const stage = () => stagePreOpenCodexImage(process.env, adapter, IMAGE, Readable.from("tar"), t.signal, steppedClock());
      if (loadedId !== IMAGE) await assert.rejects(stage(), /does not match the planned image ID/u);
      else assert.equal(await stage(), architecture === "arm64" ? undefined : "The hand-built codex-lb image does not run on the destination.");
      assert.equal(fake.asked.some(line => line.startsWith("run --detach ")), loadedId === IMAGE && architecture === "arm64");
      assert.equal(fake.asked.includes(`image rm ${HAND_BUILT}`), loadedId === HAND_BUILT);
      assert.ok(!fake.asked.includes(`image rm ${IMAGE}`));
      assert.equal(fake.asked.includes(`rm --force --volumes ${ID}`), loadedId === IMAGE && architecture === "arm64");
    }
  });
  await t.test("a failed trial journal update still removes the reported image", async () => {
    const path = resolveProgramRunPath(GATEWAY_CHECK_HELPERS, process.env);
    const backup = `${path}.fixture`;
    for (const cut of [false, true]) {
      let blocked = false;
      const fake = docker([[/^info .*ID/u, async () => {
        if (blocked) { await rmdir(path); await rename(backup, path); }
        return { stdout: "fixture-engine" };
      }]], `Loaded image ID: ${HAND_BUILT}\n${cut ? "!cut" : ""}`);
      const stream = fake.adapter.stream;
      assert.ok(stream);
      const adapter = { ...fake.adapter, async stream(...args: Parameters<typeof stream>) {
        await rename(path, backup);
        await mkdir(path);
        blocked = true;
        return stream(...args);
      } };
      await assert.rejects(stagePreOpenCodexImage(process.env, adapter, IMAGE, Readable.from("tar"), t.signal),
        (error: unknown) => error instanceof Error && (!cut || error.message === "the load was cut"));
      assert.deepEqual(fake.asked.filter(line => line.startsWith("image rm ")), [`image rm ${HAND_BUILT}`]);
    }
  });
  await t.test("a repeat removes only the owned leftovers of a killed image trial", async context => {
    const path = resolveProgramRunPath(GATEWAY_CHECK_HELPERS, process.env), name = "cairn-move-try-killed";
    context.after(() => rm(path, { force: true }));
    const writes = process.platform === "win32" ? createWindowsConfigWriteOperations() : undefined;
    for (const [wasPresent, loaded, owner] of [[false, undefined, ID], [true, undefined, ID], [true, [], ID], [true, [HAND_BUILT], IMAGE.slice(7)]] as const) {
      await writeConfigFileAtomically(path, JSON.stringify({
        engine: "fixture-engine", helper: { name, owner: ID }, trial: { imageId: IMAGE, wasPresent, loaded },
      }), { replaceExisting: true, flushFolder: true }, writes);
      const fake = docker([[/^info .*ID/u, { stdout: "fixture-engine" }], [/^info/u, { stdout: "aarch64" }],
        [/^volume inspect .*try-killed/u, { stdout: owner }], [/^image ls/u, { stdout: IMAGE }],
        [/^image inspect .*Architecture/u, { stdout: "amd64" }], [/^image inspect/u, { stdout: IMAGE }]], `Loaded image ID: ${IMAGE}\n`);
      await assert.rejects(withGatewayCheckHelpers(process.env, fake.adapter, [], () => Promise.resolve(), HAND_BUILT),
        (error: unknown) => /cairn role-move end/u.test(gatewayTransferRefusal(error).refused));
      await stagePreOpenCodexImage(process.env, fake.adapter, IMAGE, Readable.from("tar"), t.signal, steppedClock());
      assert.equal(fake.asked.includes(`volume rm ${name}`), owner === ID);
      assert.deepEqual(fake.asked.slice(0, fake.asked.indexOf("image load")).filter(line => line.startsWith("image rm ")),
        (loaded ?? (wasPresent ? [] : [IMAGE])).map(reference => `image rm ${reference}`));
    }
  });
  await t.test("a passed image has an owner before cleanup and after retry", async context => {
    const site = { environment: process.env, operations: process.platform === "win32" ? createWindowsConfigWriteOperations() : nodeConfigWriteOperations,
      move: { role: "gateways", number: 1, recordAt: "2027-01-01T00:00:00Z", dockerHost: null } } as const;
    let present = false;
    const tag = "trial:retry";
    const stop = new AbortController();
    const fake = docker([[/^info .*ID/u, { stdout: "fixture-engine" }], [/^info/u, { stdout: "aarch64" }],
      [/^image ls/u, () => ({ stdout: present ? IMAGE : "" })], [/^image inspect .*Architecture/u, { stdout: "arm64" }],
      [/^image inspect/u, { stdout: IMAGE }], [/^container inspect.*State.Running/u, { stdout: "true" }],
      [/^exec/u, { stdout: "  0: 00000000:0997 00000000:0000 0A" }], [/^rm --force/u, async () => {
        assert.deepEqual((await readGatewayMoveState(site))?.triedImage?.owned, present ? [IMAGE, tag] : [IMAGE]);
        if (!present) stop.abort();
        return {};
      }]], `Loaded image ID: ${IMAGE}\n`);
    const adapter = { ...fake.adapter, stream: async (...args: Parameters<NonNullable<typeof fake.adapter.stream>>) => {
      const stream = await fake.adapter.stream!(...args);
      return present ? { ...stream, output: Readable.from(`Loaded image: ${tag}\n`) } : stream;
    } };
    const stage = (signal: AbortSignal) => stagePreOpenCodexImage(process.env, adapter, IMAGE, Readable.from("tar"), signal, steppedClock(), site);
    try {
      await context.test("a passed trial records ownership before final helper cleanup", async () => {
        await assert.rejects(stage(stop.signal), { name: "AbortError" });
        assert.deepEqual((await readGatewayMoveState(site))?.triedImage?.owned, [IMAGE]);
      });
      await context.test("retry keeps ownership and cancel removes the trial image", async () => {
        present = true;
        assert.equal(await stage(t.signal), undefined);
        assert.deepEqual((await readGatewayMoveState(site))?.triedImage?.owned, [IMAGE, tag]);
        await cancelCodexImageTrial(site, fake.adapter, IMAGE);
        assert.ok(fake.asked.includes(`image rm ${IMAGE}`));
        assert.equal(await readGatewayMoveState(site), undefined);
      });
    } finally { await rm(resolveGatewayMoveStatePath(process.env), { force: true }); }
  });
  await t.test("another move can prepare after an abandoned trial", async () => {
    const site = { environment: process.env, operations: process.platform === "win32" ? createWindowsConfigWriteOperations() : nodeConfigWriteOperations,
      move: { role: "gateways", number: 1, recordAt: "2027-01-01T00:00:00Z", dockerHost: null } } as const;
    for (const mode of ["custom", "pinned", "refused", "other engine", "held"]) {
      await saveGatewayMoveState(site, { triedImage: { id: IMAGE, engine: "old-trial", owned: [IMAGE] },
        ...(mode === "held" ? { held: [] } : {}) });
      const later = { ...site, move: { ...site.move, recordAt: "2027-01-01T01:00:00Z", number: mode === "custom" ? 1 : 2 } };
      const fake = docker([[/^info/u, { stdout: mode === "other engine" ? "new-engine" : "old-trial" }],
        [/^image inspect/u, { stdout: IMAGE }], [/^image rm/u, { exitCode: mode === "refused" ? 1 : 0 }]]);
      try {
        const warnings: string[] = [];
        const recover = (preparing: boolean) => readWithImageRecovery(later, fake.adapter, id => warnings.push(id), preparing);
        if (mode === "held") {
          const result = await checkNewMachine({ environment: site.environment, adapter: fake.adapter, source: source(2455),
            portProblem: () => Promise.resolve(undefined), recover: async () => { await recover(true); } });
          assert.match(gatewayProbeRefusal(result.refusals).refused, /recovery state belongs to a different move/u);
          assert.ok(!fake.asked.includes(`image rm ${IMAGE}`));
          continue;
        }
        if (mode === "custom") {
          await recover(true);
          assert.equal((await readGatewayMoveState(site))?.triedImage?.id, IMAGE);
          assert.ok(!fake.asked.includes(`image rm ${IMAGE}`));
          await cancelCodexImageTrial(later, fake.adapter, IMAGE);
        } else await recover(false);
        assert.deepEqual(warnings, mode === "refused" || mode === "other engine" ? [IMAGE] : [], mode);
        assert.equal(await readGatewayMoveState(later), undefined);
        assert.equal(fake.asked.includes(`image rm ${IMAGE}`), mode !== "other engine", mode);
        if (warnings[0] !== undefined) assert.ok(gatewayProbeRefusal([{ code: "docker-unreachable", message: "" }], warnings[0]).refused.includes(IMAGE));
      } finally { await clearGatewayMoveState(site); }
    }
  });
  await t.test("a hand-built image is sent and started without a network", async () => {
    const result = await prepare(source(2455, { environment: new PrivateEnvironment(new Map([["OWNER", SECRET]])), entrypoint: "private-entrypoint", command: ["private-command"] }),
      [loaded, [/^container inspect/u, { stdout: "true" }], [/^exec/u, { stdout: "  0: 00000000:0997 00000000:0000 0A" }]]);
    assert.ok(result.asked.every(line => ![SECRET, "private-entrypoint", "private-command"].some(value => line.includes(value))));
    assert.deepEqual([codes(result), [...result.images]], [[], [[IMAGE, HAND_BUILT]]]);
    assert.ok(result.asked.some((line) => /^run --detach .*--network none --log-driver none /u.test(line)));
    assert.deepEqual(result.received, ["tar"]);
    assert.ok(result.asked.some((line) => line.startsWith("volume rm cairn-move-try-")));
  });
  await t.test("one that cannot run is refused and removed", async () => {
    const from = source(2455), [container] = from.containers;
    const result = await prepare({ ...from, containers: [{ ...container!, plan: { ...container!.plan, name: "fixture-gateway" } }] },
      [loaded, [/^container inspect/u, { stdout: "false" }], [/^info/u, { stdout: "x86_64" }]]);
    assert.match(result.refusals[0]!.message, /fixture-gateway.*Build it for x86_64/u);
    assert.doesNotMatch(result.refusals[0]!.message, new RegExp(SECRET, "u"));
    assert.ok(result.asked.includes(`image rm ${HAND_BUILT}`));
  });
  await t.test("one that never listens is refused", async () => {
    const result = await prepare(source(2455), [loaded, [/^container inspect/u, { stdout: "true" }]]);
    assert.deepEqual(codes(result), ["image-cannot-run"]);
  });
});

const broken = () => Promise.reject(new Error("Local tool hang ceiling reached"));

void test("optional Muse image failure warns without delaying or refusing the move", async () => {
  const pulled = Promise.withResolvers<Answer>();
  const warning = Promise.withResolvers<string>();
  const image = MODEL_GATEWAY_IMAGES.gemini.repoDigest;
  const { adapter, asked } = docker([
    [/^image inspect .* node@/u, { exitCode: 1 }],
    [/^pull node@/u, () => pulled.promise],
    [/^image inspect .*Architecture/u, { stdout: "arm64" }],
    [/^info/u, { stdout: "aarch64" }],
  ]);
  const prepared = Promise.withResolvers<void>();
  const move = prepareImages({ source: source(8317, { kind: "gemini", transfer: { pull: image }, image }),
    adapter, readImage: () => assert.fail("nothing is sent"),
    progress: line => {
      if (line.startsWith("Muse usage helper")) warning.resolve(line);
      if (line === "Pulling codex-lb's image") prepared.resolve();
    } });
  await prepared.promise;
  pulled.resolve({ exitCode: 1, stderr: "private Docker error" });
  const result = await move;
  assert.deepEqual(result.refusals, []);
  assert.ok(asked.includes(`pull ${CLIPROXY_MUSE_IMAGE}`));
  assert.equal(await warning.promise, "Muse usage helper image is unavailable. Retry: cairn model-gateway login");
});

void test("a failed Docker call is a refusal that keeps what was already found", async (t) => {
  await t.test("reading the old machine", async () => {
    const { adapter } = docker([[/^info/u, broken]]);
    const result = await readOldGateway({ environment: process.env, adapter, gateway: { ...record, removingGemini: true }, stateDirectory: absolute("/made-up"), codexGatewayImage: undefined,
      clientPorts: {}, portProblem: () => Promise.resolve(undefined) });
    assert.deepEqual(codes(result), ["removal-unfinished", "docker-unreachable"]);
  });
  await t.test("the first destination Docker question throws", async () => {
    for (const cancel of [false, true]) {
      const stop = new AbortController();
      const { adapter, asked } = docker([[/^info/u, () => { if (cancel) stop.abort(); return broken(); }]]);
      const result = await checkNewMachine({ environment: process.env, source: source(2455), adapter,
        portProblem: () => Promise.resolve(undefined), platform: "win32", signal: stop.signal });
      assert.deepEqual(codes(result), [cancel ? "stopped" : "docker-unreachable"]);
      assert.deepEqual(asked, ["info --format {{.ID}}"]);
    }
  });
  await t.test("checking the new machine", async () => {
    const { adapter } = docker([[/^info/u, { stdout: "new-engine" }], [/^container ls/u, { stdout: "created" }], [/^container inspect/u, { stdout: `${ID}|${ID}|created|no` }], [/^volume ls/u, broken]]);
    const result = await checkNewMachine({ environment: process.env, source: source(2455), adapter, portProblem: () => Promise.resolve(undefined), platform: "linux" });
    assert.deepEqual([codes(result), result.leftovers], [["docker-failed"], [{ kind: "container", name: "codex-lb" }]]);
  });
  await t.test("bringing the images", async () => {
    const { adapter } = docker([[/^pull/u, broken]]);
    const result = await prepareImages({ source: source(2455, { transfer: { pull: MODEL_GATEWAY_IMAGES.codex.repoDigest } }), adapter, readImage: () => assert.fail("nothing is sent") });
    assert.deepEqual(codes(result), ["docker-failed"]);
  });
});

void test("a stop by the operator reads as a stop, and the throwaways still go", async () => {
  const stop = new AbortController();
  const cleaned: string[] = [];
  const fake = docker([[/^image inspect/u, { stdout: HAND_BUILT }], [/^run --detach/u, () => { stop.abort(); return { exitCode: 1 }; }]]);
  // Like the logged adapter, `run` refuses everything once the operator has stopped.
  const adapter: ModelGatewayDockerAdapter = { ...fake.adapter,
    run: (argumentsList, mode, signal) => stop.signal.aborted ? Promise.reject(new Error("stopped")) : fake.adapter.run(argumentsList, mode, signal),
    runCleanup: (argumentsList) => { cleaned.push(argumentsList.slice(0, 2).join(" ")); return Promise.resolve({ exitCode: 0, stdout: "" }); } };
  const result = await prepareImages({ source: source(2455), adapter, signal: stop.signal,
    readImage: async (imageId, signal) => (await exportImage(fake.adapter, imageId, signal)).output });
  assert.deepEqual(codes(result), ["stopped"]);
  assert.deepEqual(cleaned, ["rm --force", "volume rm", `image rm`, "image rm"]);
  assert.deepEqual(fake.signals, [stop.signal, stop.signal]);
});

void test("a stop during the last cleaning reads as stopped", async (t) => {
  await t.test("bringing the images", async () => {
    const stop = new AbortController();
    const { adapter } = docker([[/^image inspect/u, { stdout: HAND_BUILT }], [/^container inspect/u, { stdout: "true" }],
      [/^exec/u, { stdout: "  0: 00000000:0997 00000000:0000 0A" }], [/^volume rm/u, () => { stop.abort(); return {}; }]]);
    const result = await prepareImages({ source: source(2455), adapter, signal: stop.signal, readImage: () => Promise.resolve(Readable.from("tar")) });
    assert.deepEqual(codes(result), ["stopped"]);
  });
  await t.test("checking the new machine", async () => {
    for (const [workFails, removalFails, stopped] of [[false, false, true], [true, true, false], [false, true, true]]) {
      const stop = new AbortController();
      const { adapter } = docker([[/^info/u, { stdout: "new-engine" }], [/--entrypoint df/u, df(PLENTY)],
        [/^image inspect/u, { exitCode: 1, stderr: "Error: No such image: helper" }],
        [/^pull/u, () => workFails ? Promise.reject(new Error("pull failed first")) : {}],
        [/^image rm/u, () => { if (stopped) stop.abort(); return { exitCode: removalFails ? 1 : 0 }; }]]);
      const result = await checkNewMachine({ environment: process.env, source: source(2455), adapter, signal: stop.signal,
        platform: "linux", freedPorts: [2455], portProblem: () => Promise.resolve(undefined) });
      assert.deepEqual(codes(result), [stopped ? "stopped" : "docker-failed"]);
      const message = result.refusals[0]!.message;
      if (workFails) assert.ok(message.includes("pull failed first"));
      if (removalFails) {
        assert.ok(message.includes(CLIPROXY_CURL_IMAGE));
        await unlink(resolveProgramRunPath(GATEWAY_CHECK_HELPERS, process.env));
      }
    }
  });
});

void test("a planned container is made stopped, with the old one's settings", () => {
  const [planned] = planContainers(source(2455, { stopTimeout: 60 }), new Map([[IMAGE, HAND_BUILT]]));
  assert.doesNotMatch(JSON.stringify(planned) + inspect(planned, { depth: 9 }), new RegExp(SECRET, "u"));
  assert.deepEqual(planned!.volumeArguments, ["volume", "create", "--label", "cairn.created=1", "--label", `cairn.move=${ID}`, "codex-lb-data"]);
  assert.deepEqual([planned!.name, planned!.restartPolicy, planned!.createArguments.entries()], ["codex-lb", "always", ["create", "--label", `cairn.move=${ID}`, "--stop-timeout", "60", "--pull", "never",
    "--name", "codex-lb", "--label", "cairn.created=1", "--restart", "no", "--network", "bridge", "--env", `OWNER_KEY=${SECRET}`,
    "--publish", "127.0.0.1:2455:2455", "--volume", "codex-lb-data:/var/lib/codex-lb", HAND_BUILT]]);
});

void test("gateway checks recover saved helpers and refuse unreadable or foreign leftovers", async () => {
  const environment = process.env;
  const path = resolveProgramRunPath(GATEWAY_CHECK_HELPERS, environment);
  const writes = process.platform === "win32" ? createWindowsConfigWriteOperations() : undefined;
  const rows = [
    ["du", false, "owned"], ["df", false, "owned"], ["port", false, "owned"],
    ["du", true, "owned"], ["df", true, "owned"], ["port", true, "owned"],
    ["port", false, "foreign"], ["port", false, "stopped"], ["df", true, "info-failed"], ["df", true, "unreadable"], ["du", true, "damaged"], ["df", true, "engine-changed"],
    ["image", false, "owned"], ["image", true, "owned"], ["image", true, "remove-failed"], ["image", true, "still-present"], ["both", true, "inspect-rejected"],
  ] as const;
  for (const row of rows) await recover(row);

  async function recover([probe, throughEnd, state]: typeof rows[number]): Promise<void> {
    const name = `leftover-${probe}`;
    const image = probe === "image" || probe === "both";
    const helper = probe !== "image";
    const stop = new AbortController();
    let dockerUnreadable = state === "unreadable";
    let exists = true;
    const saved = { engine: "new-engine", ...(image ? { image: CLIPROXY_CURL_IMAGE } : {}), ...(helper ? { helper: { name, owner: ID } } : {}) };
    await writeConfigFileAtomically(path, JSON.stringify(saved), { replaceExisting: true }, writes);
    if (state === "damaged") await writeFile(path, "{");
    if (dockerUnreadable) await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: ["prepare"] }, environment, writes);
    const fake = docker([
      [/^container inspect .*leftover-/u, () => !exists ? { exitCode: 1, stderr: "No such container" }
        : dockerUnreadable ? { exitCode: 1, stderr: "Docker unavailable" }
        : { stdout: `${state === "foreign" ? "other" : ID}|${ID}|running|no` }],
      [/^rm --force/u, () => {
        if (state === "stopped") { stop.abort(); return { exitCode: 1 }; }
        exists = false;
        return {};
      }],
      [/^image rm/u, () => {
        if (state === "remove-failed") return { exitCode: 1, stderr: "Image is in use" };
        exists = state === "still-present";
        return {};
      }],
      [/^image inspect [^-]/u, async () => {
        assert.deepEqual(JSON.parse(await readFile(path, "utf8")), saved);
        if (state === "inspect-rejected") throw new Error("Inspect failed");
        return exists ? {} : { exitCode: 1, stderr: "No such image" };
      }],
      [/^info/u, state === "info-failed" ? { exitCode: 1, stderr: "Docker access denied" } : { stdout: state === "engine-changed" ? "other-engine" : "new-engine" }], [/--entrypoint df/u, df(PLENTY)],
    ]);
    const warnings: string[] = [];
    const progress: string[] = [];
    const output: string[] = [];
    const end = () => runRoleMoveCommand(["end"], { environment, platform: "linux", checkDocker: fake.adapter,
      progress: { isTerminal: false, write: line => { progress.push(line); } },
      now: () => Date.now() + 3_600_000, print: line => { output.push(line); }, warn: line => { warnings.push(line); } });
    const checked = throughEnd ? undefined : await checkNewMachine({ environment, source: source(2455), adapter: fake.adapter,
      platform: "linux", signal: stop.signal, freedPorts: [2455], portProblem: () => Promise.resolve(undefined) });
    const success = checked === undefined ? await end() === 0 : checked.refusals.length === 0;
    if (state === "stopped") {
      assert.deepEqual(codes(checked!), ["stopped"]);
      assert.match(checked!.refusals[0]!.message, /leftover-port.*Docker exit code 1/u);
    }
    assert.equal(success, state === "owned", `${probe} ${state}`);
    assert.equal(fake.asked.includes(`rm --force ${ID}`), helper && (state === "owned" || state === "inspect-rejected" || state === "stopped"));
    assert.equal(fake.asked.includes(`image rm ${CLIPROXY_CURL_IMAGE}`), image);
    if (state === "owned") await assert.rejects(readFile(path), { code: "ENOENT" });
    else assert.ok(await readFile(path, "utf8"));
    checkWarnings(state, warnings.join("\n"), name);
    if (state === "unreadable") {
      assert.notEqual((await readProgramRun(ROLE_MOVE_RUN, environment)).kind, "run");
      assert.ok(output.includes("Ended."));
      assert.ok(warnings.some(line => line.includes(path) && line.includes(name) && line.includes("run cairn role-move end again")));
      assert.ok(progress.some(line => line.includes("removing gateway check helpers")));
      await checkBusy(end, fake.adapter, warnings);
      dockerUnreadable = false;
      assert.equal(await end(), 0);
      await assert.rejects(readFile(path), { code: "ENOENT" });
    }
  }

  function checkWarnings(state: typeof rows[number][2], warning: string, name: string): void {
    if (state === "damaged") assert.ok(warning.includes(path) && warning.includes("run cairn role-move end again"));
    if (state === "engine-changed") {
      assert.ok(warning.includes("Switch back"));
      assert.equal(warning.split("delete ").length, 2);
    }
    if (state === "inspect-rejected") {
      assert.ok(warning.includes(CLIPROXY_CURL_IMAGE) && warning.includes("Inspect failed"));
      assert.ok(!warning.includes(name) && !warning.includes("Start Docker"));
    }
    if (state === "remove-failed") assert.match(warning, /Docker exit code 1/u);
    if (state === "info-failed") assert.ok(warning.includes(name) && warning.includes("Docker access denied"));
  }

  async function checkBusy(end: () => Promise<number>, adapter: ModelGatewayDockerAdapter, warnings: string[]): Promise<void> {
    const held = await tryTakeRunLock(resolveInstallLockPath(environment), "checking gateway move");
    assert.equal(held.kind, "held");
    try {
      assert.equal(await end(), 1);
      assert.match(warnings.at(-1) ?? "", /checking gateway move is running/u);
      const checked = await checkNewMachine({ environment, source: source(2455), adapter, platform: "linux",
        portProblem: () => Promise.resolve(undefined) });
      assert.match(checked.refusals[0]!.message, /checking gateway move is running/u);
      assert.match(gatewayProbeRefusal(checked.refusals).refused, /holds the gateway install lock/u);
    } finally { held.lock.release(); }
  }
});

void test("source prepare and role refusal report a saved Gemini update by kind without comparing printed text", async () => {
  const move = { kind: "gemini", step: "creating", oldId: ID, oldImage: "eceasy/cli-proxy-api:v8.1.0", oldDigest: IMAGE,
    newImage: MODEL_GATEWAY_IMAGES.gemini.reference, newDigest: MODEL_GATEWAY_IMAGES.gemini.repoDigest, accounts: [], keyRequired: true } as const;
  const source = await read(oldContainer(), { gateway: { ...record, move } });
  assert.deepEqual(source.refusals, [{ code: "update-unfinished", message: gatewayMoveOpen("gemini").message, details: { gateway: "gemini" } }]);
  assert.equal(gatewayProbeRefusal(source.refusals).refused, "Finish the gateway update before retrying. Gateway: cliproxyapi.");
  assert.equal(gatewayRoleRefusal("ignored local text", "gemini").refused, gatewayMoveOpen("gemini").message);
  assert.notEqual(gatewayRoleRefusal(gatewayMoveOpen("claude").message).refused, gatewayMoveOpen("claude").message);
});

await finishTests();
