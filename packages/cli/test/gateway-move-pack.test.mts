import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { inspect } from "node:util";
import test, { type TestContext } from "node:test";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { recordOpenMove } from "@cairn/contract/host-record";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { createMoveReceiver, receiveGatewayMove, type MoveTransferOptions } from "@cairn/host-service/move-transfer";
import { GOOGLE_LIMITS_ASK_AGAIN_MS, MODEL_GATEWAY_IMAGES, MUSE_LIMITS_FILE, museLimitsFileSchema } from "@cairn/contract/fleet";
import { codexLoginPaths } from "../src/codex-lb-logins.ts";
import { gatewayMoveDockerSteps } from "../src/gateway-move-docker-steps.ts";
import { readGatewayMoveState } from "../src/gateway-move-state.ts";
import { writeInstallRecord } from "../src/host-install-record.ts";
import { buildPlan } from "../src/model-gateway-install.ts";
import { planContainers, stageGatewayContainers } from "../src/gateway-move-plan.ts";
import { gatewayMoveFiles } from "../src/gateway-move-items.ts";
import { packGateway, sha256, type PackGatewayInputs } from "../src/gateway-move-pack.ts";
import { PrivateEnvironment, type GatewayMoveContainer, type GatewayMoveSource } from "../src/gateway-move-source-types.ts";
import { sendGatewayMove } from "../src/gateway-move-stream.ts";
import { removeUnpacked, unpackGateway, type UnpackGatewayInputs, type UnpackedGateway } from "../src/gateway-move-unpack.ts";
import type { ModelGatewayDockerAdapter } from "../src/model-gateway-runtime.ts";

const SIGNAL = new AbortController().signal;
const OLD_ID = { claude: "a".repeat(64), codex: "c".repeat(64) } as const;
const STARTED = "2026-01-01T00:00:00Z";
const STORE = JSON.stringify({ version: "1.0.0", revisions: ["r1"] });

const answer = (stdout = "", exitCode = 0, stderr = "") => ({ exitCode, stdout, stderr });
const freshState = () => ({ startedAt: STARTED, status: "exited", certificate: "kept", image: STORE, loading: 0, unread: "", stores: [] as string[], damaged: [] as string[], started: () => {}, tarFails: "" as "" | "pack" | "load", helperStays: false, listedExtra: "" });
type State = ReturnType<typeof freshState>;
type Volumes = Map<string, { content: string; label: string }>;

/** The fake's answers to `docker volume` commands. */
function volumeCommand(volumes: Volumes, state: State, line: string, name: string) {
  if (line.startsWith("volume inspect")) {
    if (name === state.unread) return answer("", 1, "Cannot connect to the Docker daemon");
    const found = volumes.get(name);
    return found === undefined ? answer("", 1, "Error: no such volume") : answer(line.includes("cairn.move") ? found.label : name);
  }
  if (line.startsWith("volume create")) { volumes.set(name, { content: "", label: /cairn\.move=(\w+)/u.exec(line)![1]! }); return answer(); }
  // Docker keeps a volume that a running container holds.
  if (state.loading > 0) return answer("", 1, "volume is in use");
  volumes.delete(name);
  return answer();
}

/** Volumes are one string each, which is also what `tar` reads and writes. */
function engine(contents: Readonly<Record<string, string>> = {}) {
  const volumes = new Map(Object.entries(contents).map(([name, content]) => [name, { content, label: "" }]));
  const state: State = freshState();
  const helpers = new Map<string, string>();
  const asked: string[] = [];
  const volumeOf = (args: readonly string[]) => /src=([^,]+),/u.exec(args.join(" "))?.[1] ?? "";
  const helperId = (name: string) => sha256(Buffer.from(name));
  const inspectHelper = (name: string) => helpers.has(name) ? answer(`${helpers.get(name)}|${helperId(name)}|running|no`) : answer("", 1, "no such container");
  const removeHelper = (id: string) => {
    if (state.helperStays) return answer("", 1, "Cannot connect to the Docker daemon");
    const name = [...helpers.keys()].find(key => helperId(key) === id);
    if (name !== undefined && helpers.delete(name)) state.loading -= 1;
    return answer();
  };
  const adapter: ModelGatewayDockerAdapter = {
    // eslint-disable-next-line @typescript-eslint/require-await -- the fake answers at once, as the real call does later
    run: async (args) => {
      const line = args.join(" "), last = args.at(-1)!;
      asked.push(line);
      if (args[0] === "info") return answer("fixture-engine");
      if (args[0] === "container" && args[1] === "inspect") {
        const format = args[3]!, id = args[4]!;
        if (format.includes("cairn.move")) return inspectHelper(id);
        return answer(format.includes("StartedAt") ? `0|${state.startedAt}` : `${id}|/held|no|${state.status}|0|false|`);
      }
      if (line.includes("quick_check")) {
        const named = args.slice(args.findIndex((argument) => argument.includes("quick_check")) + 1);
        state.stores.push(...named);
        return answer("", named.some((store) => state.damaged.includes(store)) ? 1 : 0);
      }
      if (line.startsWith("volume ")) return volumeCommand(volumes, state, line, last);
      if (args[0] === "rm") return removeHelper(last);
      if (line.includes("--entrypoint sh")) return answer(`${state.listedExtra}regular file|600|0:0|./data\n${volumes.get(volumeOf(args))!.content.split("~")[0]}  ./data\n`);
      if (line.includes("chainShortfall")) return answer(state.certificate);
      if (line.includes("alembic_version")) return answer(STORE);
      if (line.includes("get_heads")) return answer(state.image);
      return answer();
    },
    // eslint-disable-next-line @typescript-eslint/require-await -- as above
    stream: async (args, input) => {
      const output = new PassThrough();
      const volume = volumes.get(volumeOf(args))!;
      const done = { exitCode: 0, stdout: "" };
      if (input === undefined && state.tarFails === "pack") {
        setImmediate(() => output.destroy(new Error("Docker exited with code 2: tar: made-up-account.json: Cannot open")));
        return { output, result: Promise.resolve({ exitCode: 2, stdout: "" }) };
      }
      const helper = args[args.indexOf("--name") + 1]!;
      if (input !== undefined && args.includes("--name")) helpers.set(helper, args.find(arg => arg.startsWith("cairn.move="))?.split("=")[1] ?? "");
      if (input !== undefined && state.tarFails === "load") {
        input.resume();
        output.end();
        return { output, result: Promise.resolve({ exitCode: 2, stdout: "" }) };
      }
      if (input === undefined) {
        output.end(volume.content);
        return { output, result: Promise.resolve(done) };
      }
      state.loading += 1;
      state.started();
      const result = buffer(input).then((content) => { volume.content = String(content); state.loading -= 1; helpers.delete(helper); output.end(); return done; });
      return { output, result };
    },
    hostPath: (path) => Promise.resolve(path),
  };
  return { adapter, volumes, state, asked, helpers };
}

const container = (kind: "claude" | "codex"): GatewayMoveContainer => ({
  kind, id: OLD_ID[kind], image: "made-up:1", imageId: `sha256:${OLD_ID[kind]}`, architecture: "arm64", transfer: { pull: "made-up@sha256:1" },
  imageBytes: 1, volumeBytes: 1, environment: new PrivateEnvironment(new Map()), ports: [], restartPolicy: "always", createdByCairn: true,
  plan: { kind: kind === "claude" ? "teamclaude" : "codex-lb", name: kind, image: "made-up:1", volume: `${kind}-volume`, mountPath: "/data", ports: [], command: [], restartPolicy: "always" },
});
const source: GatewayMoveSource = { engineId: "old", containers: [container("claude"), container("codex")], refusals: [] };
const held = source.containers.map(({ id, plan }) => ({ id, name: plan.name, restart: "always", volume: plan.volume, created: true, startedAt: STARTED }));

async function put(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, text, { mode: 0o600 });
}

async function machines(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-move-pack-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const old = { stateDirectory: join(directory, "old"), connectorStateRoot: join(directory, "old-connector") };
  const next = { stateDirectory: join(directory, "new"), connectorStateRoot: join(directory, "new-connector") };
  const claudeCaPath = join(old.stateDirectory, "ca.pem");
  await put(claudeCaPath, "made-up certificate");
  for (const file of gatewayMoveFiles(old)) await put(file.path, `made-up ${file.name}`);
  const from = engine({ "claude-volume": "claude data", "codex-volume": "codex data~unlisted" });
  const pack = (changes: Partial<PackGatewayInputs> = {}) => packGateway({ ...old, connector: undefined, claudeCaPath, held, containers: source.containers, signal: SIGNAL,
    run: { adapter: from.adapter } as PackGatewayInputs["run"], ...changes });
  const to = engine();
  const saved: UnpackedGateway[] = [];
  const unpack = (input: Readable, changes: Partial<UnpackGatewayInputs> = {}) => unpackGateway({ ...next, adapter: to.adapter, input, source, images: new Map(), platform: "linux",
    signal: SIGNAL, save: (made) => { saved.push(made); return Promise.resolve(); }, ...changes });
  const left = () => [...to.volumes.keys()];
  const arrived = async () => (await Promise.all(gatewayMoveFiles(next).map((file) => stat(file.path).then(() => file.name, () => undefined)))).filter(Boolean);
  return { directory, old, next, from, to, pack, unpack, saved, left, arrived };
}
/** What an earlier move saved, for the files and volumes it left. */
const leftBy = async (volumes: readonly string[], files: readonly string[] = []): Promise<UnpackedGateway> => ({ volumes: volumes.map((name) => ({ name, containerId: "" })),
  files: await Promise.all(files.map(async (path) => ({ path, sha256: sha256(await readFile(path)) }))) });
const bytes = async (stream: Promise<Readable>) => await buffer(await stream);
const stream = (data: Buffer) => Readable.from([data], { objectMode: false });

void test("sealed settings unpack and stage under one lock after a late helper appears", async context => {
  const { directory, old, from, to, pack } = await machines(context);
  const environment = { HOME: await realpath(directory) };
  const config = resolveConfigFilePath(environment);
  await mkdir(dirname(config), { recursive: true, mode: 0o700 });
  await writeFile(config, JSON.stringify({ daemon: { nodeId: "new" } }), { mode: 0o600 });
  const operations = nodeConfigWriteOperations;
  const entry = await recordOpenMove({ role: "gateways", machine: "new", previousMachine: "old", by: "operator", how: "terminal" }, environment, operations);
  const paths = resolveHostInstallPaths(environment, "new");
  await writeInstallRecord(paths.recordPath, { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null });
  const site = { environment, operations, move: { role: "gateways", number: entry.number, recordAt: entry.at, dockerHost: null } } as const;
  const plan = buildPlan(paths.cairnState, undefined, ["codex"])!.codexLb;
  const pin = MODEL_GATEWAY_IMAGES.codex.repoDigest;
  const secret = "fixture-private-launch-value";
  const settings = { ...container("codex"), plan, transfer: { pull: pin }, ports: plan.ports,
    environment: new PrivateEnvironment(new Map([["OWNER_KEY", secret]])), command: [secret], stopTimeout: 25 };
  from.volumes.set(plan.volume, { content: "codex payload", label: "" });
  const connector = { codexGatewayImage: `sha256:${OLD_ID.claude}` } as PackGatewayInputs["connector"];
  const archive = (volume = plan.volume, image = pin) => bytes(pack({ includeLaunch: true, connector,
    containers: [{ ...settings, transfer: { pull: image }, plan: { ...plan, volume } }],
    held: [{ ...held[1]!, volume }] }));
  const logs: string[] = [];
  let failCreate = true, failFlush = false, created = false, cancel: AbortController | undefined;
  const adapter: ModelGatewayDockerAdapter = { ...to.adapter, run: async (args, mode, signal) => {
    if (args[0] === "volume" && args[1] === "create" && failCreate) throw new Error("First volume interrupted.");
    if (args[0] === "volume" && args[1] === "create") cancel?.abort();
    if (args.includes("sync") && failFlush) return answer("", 1);
    if (args[0] === "volume" && args[1] === "create") await assert.rejects(steps.undoDestination(), /busy/u);
    if (args[0] === "container" && args[1] === "inspect" && args.at(-1) === plan.name) {
      return created ? answer(`${settings.id}|${OLD_ID.claude}|created|no`) : answer("", 1, "No such container");
    }
    if (args[0] !== "create") {
      assert.notEqual(args[1], "start");
      return to.adapter.run(args, mode, signal);
    }
    await assert.rejects(steps.undoDestination(), /busy/u);
    assert.deepEqual((await readGatewayMoveState(site))?.containers, [{ name: plan.name, sourceId: settings.id }]);
    assert.equal(args[args.indexOf("--restart") + 1], "no");
    assert.equal(args[args.indexOf("--stop-timeout") + 1], "25");
    assert.ok(args.includes(`OWNER_KEY=${secret}`) && args.includes(secret));
    created = true;
    return answer(OLD_ID.claude);
  } };
  const steps = gatewayMoveDockerSteps({ environment, entry, dockerHost: null, operations, dockerAt: () => adapter, print: line => logs.push(line) });
  const unpack = (data: Buffer) => steps.unpackStopped({ input: stream(data), connectorStateRoot: paths.cairnState, platform: "linux", signal: cancel?.signal ?? SIGNAL }, unpackGateway);
  from.volumes.set("outside-plan", { content: "bad", label: "" });
  await assert.rejects(unpack(await archive("outside-plan")), /do not fit the destination/u);
  await assert.rejects(unpack(await archive(plan.volume, "unapproved@sha256:" + OLD_ID.codex)), /codex gateway.*approved image pin/u);
  assert.equal(to.volumes.size, 0);
  let packed = await archive();
  await assert.rejects(unpack(packed), /First volume interrupted/u);
  const saved = (await readGatewayMoveState(site))!.unpacked!;
  assert.equal(saved.complete, undefined);
  const helper = saved.volumes[0]!.helper!;
  to.helpers.set(helper, settings.id);
  to.state.loading += 1;
  failCreate = false;
  cancel = new AbortController();
  await assert.rejects(unpack(packed), /Unpacking was stopped/u);
  assert.equal(created, false);
  assert.equal(to.volumes.size, 0);
  cancel = undefined;
  failFlush = true;
  await assert.rejects(unpack(packed), /could not be flushed/u);
  assert.equal((await readGatewayMoveState(site))?.unpacked?.complete, undefined);
  failFlush = false;
  const keyFile = gatewayMoveFiles(old).find(file => file.name === "keys")!.path;
  await context.test("a refreshed manifest retries an incomplete unpack but refuses a completed one", async () => {
    await put(keyFile, "refreshed keys");
    packed = await archive();
    await assert.rejects(unpack(packed.subarray(0, -20)), /cut off or damaged/u);
    assert.equal(created, false);
    await unpack(packed);
    await put(keyFile, "keys changed again");
    await assert.rejects(unpack(await archive()), /settings changed since unpacking. Go back/u);
  });
  const result = await unpack(packed);
  await context.test("a pinned Codex drops a stale configured image", () => {
    assert.deepEqual(result, { codexReader: false });
  });
  const imagePack = (transfer: GatewayMoveContainer["transfer"], configured?: PackGatewayInputs["connector"]) =>
    pack({ includeLaunch: true, connector: configured, containers: [{ ...settings, transfer }], held: [{ ...held[1]!, volume: plan.volume }] });
  await context.test("a pinned Codex without an image override can pack", async () => {
    assert.ok((await bytes(imagePack({ pull: pin }))).includes(pin));
  });
  await context.test("packing names the custom Codex container it refuses", async () => {
    await assert.rejects(imagePack({ stream: true }, connector), /codex-lb runs a custom image/u);
  });
  await context.test("custom pack and unpack require the exact approved image", async () => {
    const imageId = settings.imageId, approved = { approvedImageId: imageId };
    const input = { includeLaunch: true, containers: [{ ...settings, transfer: { stream: true } as const }], held: [{ ...held[1]!, volume: plan.volume }] } as const;
    await assert.rejects(pack({ ...input, approvedImageId: `sha256:${OLD_ID.claude}` }), /no longer runs the approved image/u);
    const data = await bytes(pack({ ...input, ...approved }));
    const read = (approval: { approvedImageId?: string }) => unpackGateway({ input: stream(data), adapter, ...approval,
      images: new Map(), stateDirectory: paths.cairnState, connectorStateRoot: paths.cairnState, platform: "linux", signal: SIGNAL,
      save: () => assert.fail("The image must be checked before saving unpack state.") });
    await assert.rejects(read({}), /differs from the approved image/u);
    await assert.rejects(read(approved), /approved codex-lb image is missing/u);
    const target = engine();
    const loaded = await unpackGateway({ input: stream(data), ...approved, images: new Map(), stateDirectory: join(directory, "custom"),
      connectorStateRoot: join(directory, "custom"), platform: "linux", signal: SIGNAL, save: () => Promise.resolve(),
      adapter: { ...target.adapter, run: (args, mode, signal) => args[0] === "image" && args[1] === "inspect"
        ? Promise.resolve(answer(imageId)) : target.adapter.run(args, mode, signal) } }, plans => {
      assert.ok(plans[0]?.createArguments.entries().includes(imageId));
      assert.ok(plans[0]?.createArguments.entries().includes("never"));
      return Promise.resolve();
    });
    assert.equal(loaded.values.codexGatewayImage, imageId);
    assert.ok(target.asked.some(line => line.includes("--pull never") && line.includes(imageId)));
  });
  assert.equal(created, true);
  assert.equal(to.helpers.has(helper), false);
  assert.equal((await readGatewayMoveState(site))?.unpacked?.volumes[0]?.helper, helper);
  const plans = planContainers({ containers: [settings] });
  assert.equal(JSON.stringify([logs, result, await readGatewayMoveState(site), plans]).includes(secret), false);
  assert.equal(inspect(plans).includes(secret), false);
  await assert.rejects(unpack(packed.subarray(0, -20)), /cut off or damaged/u);
  await assert.rejects(unpack(Buffer.concat([packed, Buffer.from("trailing")])), /cut off or damaged/u);
  await unpack(packed);
  cancel = new AbortController();
  const stopResume = cancel;
  const input = Readable.from((function* () {
    yield packed.subarray(0, -20);
    stopResume.abort();
  })());
  const resuming = steps.unpackStopped({ input, connectorStateRoot: paths.cairnState, platform: "linux", signal: cancel.signal }, unpackGateway);
  await assert.rejects(resuming, /Unpacking was stopped/u);
  const broken = Readable.from((function* () {
    yield packed;
    throw new Error("private trailing stream error");
  })());
  await assert.rejects(steps.unpackStopped({ input: broken, connectorStateRoot: paths.cairnState, platform: "linux", signal: SIGNAL }, unpackGateway),
    { message: "The packed data is cut off or damaged." });
});

void test("the gateway move adapters carry a packed gateway through the sealed pipe", async (context) => {
  const { directory, pack } = await machines(context);
  const receiver = await createMoveReceiver();
  const sent = new PassThrough(), arrived = new PassThrough();
  const close = () => { sent.end(); arrived.end(); };
  context.after(close);
  const options = (received: PassThrough, peer: PassThrough): MoveTransferOptions => ({
    record: { role: "gateways", number: 1, outcome: "open", receiverKey: receiver.fingerprint },
    signal: context.signal,
    dial: () => Promise.resolve({ received, close, send: chunk => new Promise<void>((resolve, reject) => {
      peer.write(chunk, error => { if (error) reject(error); else resolve(); });
    }) }),
  });
  const packed = await bytes(pack());
  const [opened] = await Promise.all([
    receiveGatewayMove(options(arrived, sent), receiver, directory, buffer),
    sendGatewayMove(options(sent, arrived), stream(packed)),
  ]);
  assert.ok(opened.equals(packed), "The verified stream must contain the original gateway pack.");
});

void test("a packed gateway arrives whole, its private files readable by their owner only", async (t) => {
  const { to, next, pack, unpack, saved } = await machines(t);
  const { values } = await unpack(await pack());
  assert.deepEqual(values, { codexReader: false, claudeCa: "made-up certificate" });
  assert.deepEqual([...to.volumes].map(([name, volume]) => [name, volume.content, volume.label]),
    [["claude-volume", "claude data", OLD_ID.claude], ["codex-volume", "codex data~unlisted", OLD_ID.codex]]);
  for (const file of gatewayMoveFiles(next)) {
    assert.equal(await readFile(file.path, "utf8"), `made-up ${file.name}`);
    if (process.platform !== "win32") assert.equal((await stat(file.path)).mode & 0o777, 0o600);
  }
  assert.deepEqual([saved.at(0)?.complete, saved.at(-2)?.complete, saved.at(-1)?.complete], [undefined, undefined, true]);
  await assert.rejects(stat(join(next.connectorStateRoot, MUSE_LIMITS_FILE)), { code: "ENOENT" });
});

void test("Gemini move seeds its Muse cooldown and journals it for retry and rollback", async context => {
  const { old, next, from, to, pack, unpack, saved } = await machines(context);
  const gemini: GatewayMoveContainer = { ...container("codex"), kind: "gemini",
    plan: { ...container("codex").plan, kind: "cliproxyapi", name: "cliproxyapi" } };
  const geminiSource = { ...source, containers: [gemini] };
  const packGemini = () => pack({ containers: [gemini], held: [{ ...held[1]!, name: gemini.plan.name }] });
  const path = join(next.connectorStateRoot, MUSE_LIMITS_FILE);
  const original = join(old.connectorStateRoot, MUSE_LIMITS_FILE);
  await put(original, JSON.stringify({ version: 1, status: "moved", until: -1 }));
  await assert.rejects(packGemini(), /Muse cooldown could not be read/u);
  await rm(original);
  const now = Date.now();
  const first = await unpack(await packGemini(), { source: geminiSource });
  const floor = museLimitsFileSchema.parse(JSON.parse(await readFile(path, "utf8")));
  assert.equal(floor.status, "moved");
  assert.ok(floor.until >= now + GOOGLE_LIMITS_ASK_AGAIN_MS);
  assert.ok(saved.at(-1)?.files.some(file => file.path === path));
  assert.deepEqual(await removeUnpacked(to.adapter, first.made), []);
  await assert.rejects(stat(path), { code: "ENOENT" });

  const future = now + GOOGLE_LIMITS_ASK_AGAIN_MS + 60_000;
  await put(original, JSON.stringify({ version: 1, until: future, status: "refused",
    run: { containerId: gemini.id, startedAt: STARTED }, account: OLD_ID.claude, reading: null, measuredAt: null }));
  const second = await unpack(await packGemini(), { source: geminiSource });
  const run = to.adapter.run;
  Object.assign(to.adapter, { run: (args: readonly string[]) => args[0] === "volume" && args[1] === "rm" ? Promise.resolve(answer("", 1)) : run(args) });
  await assert.rejects(unpack(await packGemini(), { source: geminiSource, leftovers: second.made }), /could not be removed/u);
  const pending = JSON.parse(JSON.stringify(saved.at(-1))) as UnpackedGateway;
  await assert.rejects(stageGatewayContainers(to.adapter, planContainers(geminiSource), pending, [], () => Promise.resolve()), /incomplete/u);
  Object.assign(to.adapter, { run });
  await unpack(await packGemini(), { source: geminiSource, leftovers: pending });
  assert.deepEqual(museLimitsFileSchema.parse(JSON.parse(await readFile(path, "utf8"))), { version: 1, status: "moved", until: future });
  assert.ok(from.volumes.has(gemini.plan.volume));
});

void test("Gemini unpack merges the destination cooldown after extraction and restores it on rollback", async context => {
  const { old, next, to, pack, unpack, saved } = await machines(context);
  const gemini: GatewayMoveContainer = { ...container("codex"), kind: "gemini",
    plan: { ...container("codex").plan, kind: "cliproxyapi", name: "cliproxyapi" } };
  const geminiSource = { ...source, containers: [gemini] };
  const packGemini = () => pack({ containers: [gemini], held: [{ ...held[1]!, name: gemini.plan.name }] });
  const path = join(next.connectorStateRoot, MUSE_LIMITS_FILE);
  let now = Date.now();
  context.mock.method(Date, "now", () => now);
  to.state.started = () => { now += GOOGLE_LIMITS_ASK_AGAIN_MS; };
  for (const offset of [-1, 3 * GOOGLE_LIMITS_ASK_AGAIN_MS]) {
    const until = now + offset;
    const original = JSON.stringify({ version: 1, status: "moved", until });
    await put(path, original);
    await put(join(old.connectorStateRoot, MUSE_LIMITS_FILE), JSON.stringify({ version: 1, status: "moved", until: now }));
    if (offset < 0) {
      await assert.rejects(unpack(await packGemini(), { source: geminiSource, save: made => {
        if (made.files.some(file => file.path === path)) return Promise.reject(new Error("journal stopped"));
        return Promise.resolve();
      } }), /journal stopped/u);
      assert.equal(await readFile(path, "utf8"), original);
    }
    const initial = await unpack(await packGemini(), { source: geminiSource });
    const { made } = await unpack(await packGemini(), { source: geminiSource, leftovers: initial.made });
    const content = await readFile(path, "utf8");
    assert.deepEqual(JSON.parse(content), { version: 1, status: "moved", until: Math.max(until, now + GOOGLE_LIMITS_ASK_AGAIN_MS) });
    assert.ok(saved.at(-1)?.files.some(file => file.path === path && file.sha256 === sha256(content)));
    assert.deepEqual(await removeUnpacked(to.adapter, made), []);
    assert.equal(await readFile(path, "utf8"), original);
  }
});

void test("a link gets its owner back", async (t) => {
  const { from, to, pack, unpack } = await machines(t);
  for (const { adapter } of [from, to]) {
    const run = adapter.run;
    Object.assign(adapter, { run: async (args: readonly string[]) => {
      const result = await run(args);
      return args.includes("sh") ? { ...result, stdout: `${result.stdout}symbolic link|777|1000:1000|./a-link\nsymbolic link|777|1000:1000|./outward\nsymbolic link|777|1000:1000|./dangling\n./outward>/etc/hostname\n./dangling>nowhere\n` } : result;
    } });
  }
  const run = to.adapter.run, restored: string[] = [];
  Object.assign(to.adapter, { run: (args: readonly string[]) => {
    if (args.includes("chown")) restored.push(args.slice(-3).join(" "));
    return run(args);
  } });
  await unpack(await pack());
  // `-h` changes the link itself, so a target outside the volume, or none, is never touched.
  const links = ["a-link", "dangling", "outward"].map((name) => `-h 1000:1000 /v/./${name}`);
  assert.deepEqual(restored, [...links, ...links]);
});

void test("packing refuses before the first byte", async (t) => {
  const { from, pack } = await machines(t);
  await t.test("a gateway that is up", async () => {
    from.state.status = "running";
    await assert.rejects(pack(), /has run since the stop\. Nothing was packed/u);
    from.state.status = "exited";
  });
  await t.test("a gateway that ran since the stop", async () => {
    from.state.startedAt = "later";
    await assert.rejects(pack(), /has run since the stop\. Nothing was packed/u);
    from.state.startedAt = STARTED;
  });
  await t.test("a certificate TeamClaude would renew", async () => {
    from.state.certificate = "renewed";
    await assert.rejects(pack(), /would make a new certificate/u);
  });
});

void test("a gateway that runs while it is packed leaves a stream that is refused", async (t) => {
  const { from, pack, unpack, left, arrived } = await machines(t);
  const run = from.adapter.stream!;
  const adapter = { ...from.adapter, stream: (...inputs: Parameters<typeof run>) => { from.state.startedAt = "later"; return run(...inputs); } };
  const packed = await pack({ run: { adapter } as PackGatewayInputs["run"] });
  await assert.rejects(unpack(packed), /cut off or damaged/u);
  assert.deepEqual([left(), await arrived()], [[], []]);
});

void test("codex-lb's login files are read where the config names them", async (t) => {
  const { directory, old, next, pack, unpack } = await machines(t);
  const named = { adminLoginPath: join(directory, "mine", "admin.json"), guestPasswordPath: join(directory, "mine", "guest.json") };
  const connector = { modelGateway: { mode: "gateway", codex: { port: 1 } }, providerUsage: { codex: { port: 1, ...named } } } as unknown as PackGatewayInputs["connector"];
  await rm(codexLoginPaths(old.stateDirectory).saved);
  await t.test("a named file that is missing", async () => {
    await assert.rejects(pack({ connector }), error => error instanceof Error && /Your config names a codexOperator file/u.test(error.message)
      && !error.message.includes(directory));
  });
  await put(named.adminLoginPath, "named operator");
  await put(named.guestPasswordPath, "named guest");
  await t.test("they arrive at Cairn's own paths, without a saved logins file", async () => {
    const { values } = await unpack(await pack({ connector }));
    const paths = codexLoginPaths(next.stateDirectory);
    assert.deepEqual([await readFile(paths.operator, "utf8"), await readFile(paths.guest, "utf8"), values.codexReader], ["named operator", "named guest", true]);
    await assert.rejects(stat(paths.saved), { code: "ENOENT" });
  });
});

void test("a damaged stream is refused and leaves nothing", async (t) => {
  const { pack, unpack, left, arrived } = await machines(t);
  const whole = await bytes(pack());
  const changedAt = (text: string) => { const changed = Buffer.from(whole); changed[changed.indexOf(text)]! ^= 1; return changed; };
  for (const [name, data, message] of [
    ["a changed byte that no file list shows", changedAt("unlisted"), /codex-volume did not arrive as it was/u],
    ["a changed byte in a file beside the volumes", changedAt("made-up keys"), /keys\.json did not arrive as it was/u],
    ["a cut stream", whole.subarray(0, whole.length - 40), /cut off or damaged/u],
    ["no end mark", whole.subarray(0, whole.length - 69), /cut off or damaged/u],
  ] as const) {
    await t.test(name, async () => {
      await assert.rejects(unpack(stream(data)), message);
      assert.deepEqual([left(), await arrived()], [[], []]);
    });
  }
});

void test("unpacking never writes over something", async (t) => {
  const { to, next, pack, unpack, left } = await machines(t);
  const whole = await bytes(pack());
  const file = gatewayMoveFiles(next)[0]!.path;
  await t.test("a volume that is not this move's, also when named", async () => {
    to.volumes.set("codex-volume", { content: "theirs", label: "" });
    await assert.rejects(unpack(stream(whole), { leftovers: await leftBy(["codex-volume"]) }), /codex-volume is already there/u);
    assert.deepEqual([left(), to.volumes.get("codex-volume")!.content], [["codex-volume"], "theirs"]);
  });
  await t.test("a leftover nobody named", async () => {
    to.volumes.set("codex-volume", { content: "earlier", label: OLD_ID.codex });
    await assert.rejects(unpack(stream(whole)), /codex-volume is already there/u);
  });
  await t.test("a file nobody named", async () => {
    await put(file, "theirs");
    await assert.rejects(unpack(stream(whole), { leftovers: await leftBy(["codex-volume"]) }), /is already there/u);
    assert.equal(await readFile(file, "utf8"), "theirs");
    assert.equal(to.volumes.get("codex-volume")!.content, "earlier");
  });
  await t.test("named leftovers are replaced", async () => {
    await unpack(stream(whole), { leftovers: await leftBy(["codex-volume"], [file]) });
    assert.deepEqual([to.volumes.get("codex-volume")!.content, await readFile(file, "utf8")], ["codex data~unlisted", "made-up keys"]);
  });
});

void test("what an unpack saved takes it away again, and nothing it did not make", async (t) => {
  const { to, pack, unpack, saved, left, arrived } = await machines(t);
  await unpack(await pack());
  to.volumes.set("claude-volume", { content: "theirs", label: "" });
  assert.deepEqual(await removeUnpacked(to.adapter, saved.find(state => state.volumes.length > 0)!), []);
  assert.deepEqual([left(), await arrived()], [["claude-volume"], []]);
});

void test("unpack retry removes the saved extraction helper before the volume", async (t) => {
  const { to, pack, unpack, saved } = await machines(t);
  await unpack(await pack());
  const journal = saved.find(state => state.volumes.length > 0)!;
  const volume = journal.volumes[0]!;
  assert.ok(volume.helper);
  to.helpers.set(volume.helper, volume.containerId);
  to.state.loading = 1;
  await unpack(await pack(), { leftovers: journal });
  assert.equal(to.helpers.has(volume.helper), false);
});
void test("a stopped container created before its ID was saved is found by its ownership label", async () => {
  const { adapter } = engine();
  const plans = planContainers(source).slice(0, 1);
  const unpacked = { complete: true, volumes: [{ name: "claude-volume", containerId: OLD_ID.claude }], files: [] } as const;
  let saved: Awaited<ReturnType<typeof stageGatewayContainers>> = [];
  let label: string | undefined;
  let creates = 0;
  const id = "b".repeat(64);
  const docker = { ...adapter, run: (args: readonly string[], _mode?: string, signal?: AbortSignal) => {
    if (args.includes("inspect")) assert.ok(signal, "ownership inspection must be bounded");
    if (args[0] === "volume") return Promise.resolve(answer(OLD_ID.claude));
    if (args[0] === "create") {
      creates += 1;
      label = args.find(arg => arg.startsWith("cairn.move="))?.split("=")[1];
      assert.ok(saved[0]?.sourceId);
      return Promise.reject(new Error("lost Docker reply with fixture-private-argument"));
    }
    return Promise.resolve(label === undefined ? answer("", 1, "no such container") : answer(`${label}|${id}|created|no`));
  } };
  const save = (entries: typeof saved) => { saved = entries; return Promise.resolve(); };
  await assert.rejects(stageGatewayContainers(docker, plans, { ...unpacked, complete: undefined }, saved, save), /incomplete/u);
  await assert.rejects(stageGatewayContainers(docker, plans, unpacked, saved, save), error =>
    error instanceof Error && error.message === "Could not create container claude." &&
    error.cause instanceof Error && error.cause.message.startsWith("lost Docker reply"));
  assert.equal(saved[0]?.createdId, undefined);
  await stageGatewayContainers(docker, plans, unpacked, saved, save);
  assert.deepEqual([creates, saved[0]?.createdId], [1, id]);
});
void test("unpack journals named helpers before Docker and refuses a volume made by another owner", async (t) => {
  const { to, pack, unpack, saved } = await machines(t);
  const run = to.adapter.run;
  let helpers = 0;
  Object.assign(to.adapter, { run: (args: readonly string[]) => {
    if (args[0] === "run") {
      assert.ok(saved.at(-1)?.probe);
      const { name, sourceId } = saved.at(-1)!.probe!;
      assert.equal(args[args.indexOf("--name") + 1], name);
      assert.ok(args.includes(`cairn.move=${sourceId}`));
      helpers += 1;
    }
    if (args[0] === "volume" && args[1] === "create" && args.at(-1) === "codex-volume") {
      to.volumes.set("codex-volume", { content: "theirs", label: "" });
      return Promise.resolve(answer());
    }
    return run(args);
  } });
  await assert.rejects(unpack(await pack()), /not owned by this move/u);
  assert.ok(helpers > 1);
  assert.equal(to.volumes.get("codex-volume")?.content, "theirs");
  assert.equal(saved.some(state => state.complete), false);
});
void test("another codex-lb version or store revision is refused before anything is made", async (t) => {
  const { to, pack, unpack, left } = await machines(t);
  const whole = await bytes(pack());
  for (const image of [{ version: "1.0.0", revisions: ["r0"] }, { version: "0.9.0", revisions: ["r1"] }]) {
    to.state.image = JSON.stringify(image);
    await assert.rejects(unpack(stream(whole)), /not the version that wrote the store/u);
  }
  assert.deepEqual(left(), []);
});

void test("only the stores a gateway opens have to be sound", async (t) => {
  const { to, pack, unpack, left } = await machines(t);
  const whole = await bytes(pack());
  // A damaged copy beside the live store is in no list, so nothing opens it.
  to.state.damaged = ["store.db.corrupt"];
  await unpack(stream(whole));
  assert.deepEqual(to.state.stores.sort(), ["store.db", "teamclaude.usage.db"]);
  const next = await machines(t);
  next.to.state.damaged = ["store.db"];
  await assert.rejects(next.unpack(await next.pack()), /A store in volume codex-volume is damaged/u);
  assert.deepEqual([next.left(), left()], [[], ["claude-volume", "codex-volume"]]);
});

void test("a volume that cannot be read is named as one that stays", async (t) => {
  const { to, pack, unpack, saved, left } = await machines(t);
  await unpack(await pack());
  to.state.unread = "codex-volume";
  assert.deepEqual((await removeUnpacked(to.adapter, saved.find(state => state.volumes.length > 0)!)).map((refusal) => refusal.message), ["Could not read volume codex-volume."]);
  assert.deepEqual([left(), await removeUnpacked(to.adapter, { volumes: [{ name: "absent", containerId: OLD_ID.claude }], files: [] })], [["codex-volume"], []]);
});

void test("a stop ends the reading of a volume that never ends, and cleans up", async (t) => {
  const { to, pack, unpack, left } = await machines(t);
  const whole = await bytes(pack());
  const input = new PassThrough();
  input.write(whole.subarray(0, whole.indexOf("claude data") + 4));
  const stopped = new AbortController();
  // One turn later the reader has used what is there and waits for bytes that never come.
  to.state.started = () => { setImmediate(() => stopped.abort()); };
  await assert.rejects(unpack(input, { signal: stopped.signal }), /Unpacking was stopped/u);
  assert.deepEqual(left(), []);
});

void test("a slow program does not gather listeners while a large volume waits for it", async (t) => {
  const { from, pack, unpack } = await machines(t);
  from.volumes.get("claude-volume")!.content = "made up ".repeat(4 * 1024 ** 2);
  const warnings: string[] = [];
  const note = (warning: Error) => { warnings.push(warning.name); };
  process.on("warning", note);
  t.after(() => { process.off("warning", note); });
  await unpack(await pack());
  assert.deepEqual(warnings, []);
});

void test("a file the old side does not have is not left on the new machine", async (t) => {
  const { to, old, next, pack, unpack, left } = await machines(t);
  await rm(gatewayMoveFiles(old)[0]!.path);
  const whole = await bytes(pack());
  const stale = gatewayMoveFiles(next)[0]!.path;
  await put(stale, "old keys");
  await assert.rejects(unpack(stream(whole)), /keys\.json is already there/u);
  assert.deepEqual([left(), await readFile(stale, "utf8"), to.volumes.size], [[], "old keys", 0]);
  await unpack(stream(whole), { leftovers: await leftBy([], [stale]) });
  await assert.rejects(stat(stale), { code: "ENOENT" });
});

void test("an existing key folder is made private again", { skip: process.platform === "win32" }, async (t) => {
  const { next, pack, unpack } = await machines(t);
  const folder = dirname(gatewayMoveFiles(next)[0]!.path);
  await mkdir(folder, { recursive: true });
  await chmod(folder, 0o755);
  await unpack(await pack());
  assert.equal((await stat(folder)).mode & 0o777, 0o700);
});

void test("a file is removed or replaced only while it holds what the move wrote", async (t) => {
  const { to, next, pack, unpack, saved } = await machines(t);
  const whole = await bytes(pack());
  await unpack(stream(whole));
  const file = gatewayMoveFiles(next)[0]!.path;
  await writeFile(file, "the connector's own keys");
  assert.deepEqual((await removeUnpacked(to.adapter, saved.find(state => state.volumes.length > 0)!)).map((refusal) => refusal.message), [`Not removed, changed since: ${basename(file)}.`]);
  await assert.rejects(unpack(stream(whole), { leftovers: saved.find(state => state.volumes.length > 0)! }), /keys\.json is already there/u);
  assert.equal(await readFile(file, "utf8"), "the connector's own keys");
});

void test("a tar that fails while packing names the volume and its exit code, and no file", async (t) => {
  const { from, pack } = await machines(t);
  from.state.tarFails = "pack";
  await assert.rejects(bytes(pack()), { message: "Volume claude-volume could not be packed (exit code 2)." });
});

void test("a changed list of packed values is refused", async (t) => {
  const { pack, unpack, left, arrived } = await machines(t);
  const changed = await bytes(pack());
  changed[changed.indexOf("made-up certificate")]! ^= 1;
  await assert.rejects(unpack(stream(changed)), /The list of the packed data did not arrive/u);
  assert.deepEqual([left(), await arrived()], [[], []]);
});

void test("a list that differs after unpacking is refused", async (t) => {
  const { to, pack, unpack, left } = await machines(t);
  to.state.listedExtra = "symbolic link|777|0:0|./extra\n";
  Object.assign(to.adapter, { run: ((run) => async (args: readonly string[]) => args.includes("chown") ? { exitCode: 0, stdout: "" } : run(args))(to.adapter.run) });
  await assert.rejects(unpack(await pack()), /A file in volume claude-volume did not arrive/u);
  assert.deepEqual(left(), []);
});

void test("a loading program that fails is removed, and named when it stays", async (t) => {
  const { to, pack, unpack } = await machines(t);
  to.state.tarFails = "load";
  to.state.helperStays = true;
  await assert.rejects(unpack(await pack()), /Volume claude-volume did not arrive.*Could not remove container cairn-move-load-/u);
  assert.equal(to.asked.filter((line) => /^rm --force [0-9a-f]{64}$/u.test(line)).length, 2);
});

void test("a stop removes the volumes although ordinary Docker calls are stopped", async (t) => {
  const { to, pack, unpack, left } = await machines(t);
  const stopped = new AbortController();
  const run = to.adapter.run;
  Object.assign(to.adapter, { runCleanup: run, run: (args: readonly string[]) => {
    if (stopped.signal.aborted) return Promise.reject(new Error("Stopped."));
    if (args.some((argument) => argument.includes("quick_check"))) stopped.abort();
    return run(args);
  } });
  await assert.rejects(unpack(await pack(), { signal: stopped.signal }), /Unpacking was stopped/u);
  assert.deepEqual(left(), []);
});

void test("a file that changes while it is packed refuses the pack", async (t) => {
  const { from, old, pack, unpack } = await machines(t);
  const run = from.adapter.stream!;
  const adapter = { ...from.adapter, stream: async (...inputs: Parameters<typeof run>) => { await writeFile(gatewayMoveFiles(old)[0]!.path, "newer keys"); return run(...inputs); } };
  await assert.rejects(unpack(await pack({ run: { adapter } as PackGatewayInputs["run"] })), /cut off or damaged/u);
});

void test("a stop during the last write is not answered as done", async (t) => {
  const { pack, unpack, left, arrived } = await machines(t);
  const whole = await bytes(pack());
  const stopped = new AbortController();
  // The end mark is asked for only after the last file is written.
  const input = { destroy: () => {}, async *[Symbol.asyncIterator]() {
    yield await Promise.resolve(whole.subarray(0, whole.length - 69));
    stopped.abort();
    yield whole.subarray(whole.length - 69);
  } } as unknown as Readable;
  await assert.rejects(unpack(input, { signal: stopped.signal }), /Unpacking was stopped/u);
  assert.deepEqual([left(), await arrived()], [[], []]);
  let complete = false;
  await assert.rejects(unpack(stream(whole), { save: state => { complete = state.complete === true; return complete ? Promise.reject(new Error("final save")) : Promise.resolve(); } }), /final save/u);
  assert.equal(complete, false);
  const finalStop = new AbortController();
  await assert.rejects(unpack(stream(whole), { signal: finalStop.signal, save: state => { if (state.complete) finalStop.abort(); return Promise.resolve(); } }), /Unpacking was stopped/u);
  assert.deepEqual([left(), await arrived()], [[], []]);
});

void test("on Windows the private folder is left for the securing call to make", async (t) => {
  const { pack, unpack, next } = await machines(t);
  const made: boolean[] = [];
  const folder = dirname(gatewayMoveFiles(next)[0]!.path);
  const secure = async () => { made.push(await stat(folder).then(() => true, () => false)); throw new Error("secured"); };
  await assert.rejects(unpack(await pack(), { platform: "win32", securePrivateDirectory: secure }), (error: unknown) =>
    error instanceof Error && error.message === "Could not write keys.json." && error.cause instanceof Error && error.cause.message === "secured");
  assert.deepEqual(made, [false]);
});

void test("a failed sign-in file write reports only its basename", async context => {
  const { next, pack, unpack } = await machines(context);
  const path = gatewayMoveFiles(next).find(file => file.name === "keys")!.path;
  await assert.rejects(unpack(await pack(), { save: async ({ volumes }) => {
    if (volumes.length > 0) await mkdir(path, { recursive: true });
  } }), (error: unknown) => error instanceof Error && error.message.startsWith("Could not write keys.json.")
    && !error.message.includes(path) && error.cause instanceof Error);
});
