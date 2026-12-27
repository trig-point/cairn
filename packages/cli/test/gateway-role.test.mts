import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { configSchema } from "@cairn/contract/config";
import { MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { resolveHostInstallPaths, resolveSetupAnswersPath } from "@cairn/contract/install-config";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { prepareHostFixture } from "./host-install-fixture.mts";
import { applyGatewayRoleFiles, forgetGatewayRoleChange, planGatewayRoleChange, undoGatewayRoleFiles, type GatewayRolePlan, type GatewayRoleRequest, type NewGatewayMachine } from "../src/gateway-role-files.ts";
import { fleetModeRecordPath } from "@cairn/sidecar/registry-install";
import { resolveMemberContext } from "../src/install-member.ts";
import { planMemberServices } from "../src/member-install-services.ts";
import { restartGatewayRoleServices } from "../src/gateway-role-restart.ts";
import { runInstall, runMemberInstall } from "./support/isolated-install-commands.mts";
import { agentDesk, memberFixture, memberRequest, SteppedAdmissionClock } from "./member-install-fixture.mts";

const skip = { skip: process.platform === "win32" ? "the member fixture's launchd files are read as bytes" : false };
const CA = await readFile(new URL("./fixtures/gateway-ca.pem", import.meta.url), "utf8");
const RELAY_URL = `wss://relay.${["example", "test"].join(".")}`;
const ID = (digit: string) => digit.repeat(64);
const NODE = memberRequest.nodeId!;

type Fixture = Awaited<ReturnType<typeof memberFixture>>;

/** A member a real install left as a client of `gateway-node`. */
async function clientMember(body: (fixture: Fixture) => Promise<void>, prepare?: (fixture: Fixture) => Promise<Fixture["context"]>): Promise<void> {
  const fixture = await memberFixture("darwin");
  try {
    const context = await prepare?.(fixture) ?? fixture.context;
    fixture.control.admission = { kind: "denied" };
    await runMemberInstall(memberRequest, context);
    fixture.control.admission = { kind: "admitted", nodeId: NODE, modelGateway: { mode: "gateway", gatewayNodeId: "gateway-node", relayUrl: RELAY_URL, claudeCa: CA } };
    const installed = await runMemberInstall(memberRequest, context);
    assert.equal(installed.status, "written", installed.status === "refused" ? installed.reason : "");
    await body(fixture);
  } finally { await fixture.close(); }
}

const newGateway: NewGatewayMachine = {
  codexOnboarded: true, codexReader: true, codexGatewayImage: `sha256:${ID("c")}`, dockerHost: "ssh://someone@docker-machine",
  resources: [
    { kind: "volume", name: "teamclaude", created: true },
    { kind: "volume", name: "codex-lb", created: true },
    { kind: "container", name: "codex-lb", image: MODEL_GATEWAY_IMAGES.codex.reference, volume: "codex-lb", ports: [2455], containerId: ID("b"), created: true },
  ],
};

const answersOn = (nodeId: string, machine: string, extra: object = {}) => ({ version: 1, role: "member", nodeId, agents: ["claude"], gatewayKinds: [],
  destination: { hostNodeId: "host-node", uplinkUrl: `wss://uplink.${["example", "test"].join(".")}/connector`, reviewResearchHost: "research-node", modelGatewayMachine: machine }, ...extra });

async function saveAnswers(environment: NodeJS.ProcessEnv, answers: object): Promise<void> {
  const path = resolveSetupAnswersPath(environment);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(answers, null, 2)}\n`, { mode: 0o600 });
}

const toNewGateway = (fixture: Fixture): GatewayRoleRequest => ({ move: { from: "gateway-node", to: NODE }, environment: fixture.context.environment, platform: "darwin", claudeCa: CA, newGateway });
const back = (fixture: Fixture): GatewayRoleRequest => ({ move: { from: NODE, to: "gateway-node" }, environment: fixture.context.environment, platform: "darwin", claudeCa: CA });

async function planned(request: GatewayRoleRequest): Promise<GatewayRolePlan> {
  const result = await planGatewayRoleChange(request);
  assert.equal(result.status, "planned", result.status === "refused" ? result.reason : "");
  return result.plan;
}

const bytes = (plan: GatewayRolePlan) => Promise.all(plan.files.map(async (file) => [file.path, await readFile(file.path, "utf8").catch((error: NodeJS.ErrnoException) => error.code)]));
const json = async (path: string) => JSON.parse(await readFile(path, "utf8")) as unknown;

void test("a client member becomes the gateway machine, its service plan then changes nothing, and undo gives the old bytes", skip, () => clientMember(async (fixture) => {
  const request = toNewGateway(fixture);
  const plan = await planned(request);
  const before = await bytes(plan);
  assert.equal((await applyGatewayRoleFiles(plan, "darwin")).status, "written");
  assert.deepEqual(await restartGatewayRoleServices(fixture.context), { status: "running", services: ["cairn.connector"] });
  const connector = (await json(fixture.paths.configPath) as { connector: { modelGateway: { mode: string; dockerHost?: string }; providerUsage?: object } }).connector;
  assert.equal(connector.modelGateway.mode, "gateway");
  assert.equal(connector.modelGateway.dockerHost, newGateway.dockerHost);
  assert.ok(connector.providerUsage);
  const stateRoot = configSchema.parse(await json(fixture.paths.configPath)).connector!.paths.stateRoot;
  assert.equal((await json(fleetModeRecordPath(stateRoot)) as { gatewayNodeId: string }).gatewayNodeId, NODE);
  const application = (await json(fixture.paths.recordPath) as { memberApplication: { configDigest: string } }).memberApplication;
  assert.equal(application.configDigest, createHash("sha256").update(await readFile(fixture.paths.configPath, "utf8")).digest("hex"));
  const record = await json(fixture.paths.recordPath) as { modelGateway?: { codexOnboarding?: { containerId: string } } };
  assert.equal(record.modelGateway?.codexOnboarding?.containerId, ID("b"));
  const later = await planMemberServices(await json(fixture.paths.configPath) as never, fixture.paths, resolveMemberContext(fixture.context), fixture.launchctl.manager,
    await json(fixture.paths.recordPath) as never, "herdr", false, []);
  assert.deepEqual(later.map((service) => service.operation), ["skip"]);
  assert.equal((await undoGatewayRoleFiles(fixture.context.environment, "darwin")).status, "restored");
  const calls = fixture.launchctl.calls.length;
  await restartGatewayRoleServices(fixture.context);
  // The restored record names the old digest, so only a forced restart reaches the supervisor.
  assert.ok(fixture.launchctl.calls.slice(calls).some((call) => call[1] === "bootstrap"));
  assert.deepEqual(await bytes(plan), before);
  assert.equal((await undoGatewayRoleFiles(fixture.context.environment, "darwin")).status, "nothing-saved");
  assert.deepEqual(await bytes(plan), before);
}));

void test("an undo after a break at any single file gives the old bytes, a removed file included", skip, () => clientMember(async (fixture) => {
  const answers = fixture.context.environment.XDG_CONFIG_HOME!;
  // An unfinished setup choice, which the change removes.
  await mkdir(`${answers}/cairn`, { recursive: true });
  await writeFile(`${answers}/cairn/setup-selection.json`, "{}\n", { mode: 0o600 });
  const plan = await planned(toNewGateway(fixture));
  assert.ok(plan.files.some((file) => file.after === null), "the leftover choice is planned for removal");
  assert.ok(plan.files.some((file) => file.before === null), "a file that did not exist is planned");
  const before = await bytes(plan);
  for (let written = 0; written <= plan.files.length; written += 1) {
    await applyGatewayRoleFiles({ ...plan, files: plan.files.slice(0, written) }, "darwin");
    await writeFile(plan.savedPath, JSON.stringify(plan));
    await undoGatewayRoleFiles(fixture.context.environment, "darwin");
    assert.deepEqual(await bytes(plan), before, `break after ${written} files`);
  }
}));

void test("the gateway goes there and back, the old place keeps its volume names and certificate, and an install changes nothing", skip, () => clientMember(async (fixture) => {
  const { environment } = fixture.context;
  const answersPath = resolveSetupAnswersPath(environment);
  await saveAnswers(environment, answersOn(NODE, "gateway-node", { gatewayClientPorts: { codex: 20000 } }));
  await applyGatewayRoleFiles(await planned(toNewGateway(fixture)), "darwin");
  await restartGatewayRoleServices(fixture.context);
  assert.deepEqual(await json(answersPath), answersOn(NODE, NODE));
  await forgetGatewayRoleChange(environment);
  // The old machine keeps a port it had saved for itself.
  // Answers an earlier setup left, from before this machine took the gateway.
  await saveAnswers(environment, answersOn(NODE, "gateway-node", { gatewayClientPorts: { codex: 21000 } }));
  const plan = await planned(back(fixture));
  await applyGatewayRoleFiles(plan, "darwin");
  await restartGatewayRoleServices(fixture.context);
  const record = await json(fixture.paths.recordPath) as { modelGateway?: unknown; movedGatewayVolumes?: unknown };
  assert.equal(record.modelGateway, undefined);
  const connector = (await json(fixture.paths.configPath) as { connector: { codexGatewayImage?: string; providerUsage?: object; modelGateway: { dockerHost?: string } } }).connector;
  assert.deepEqual([connector.codexGatewayImage, connector.providerUsage, connector.modelGateway.dockerHost], [undefined, undefined, undefined]);
  assert.equal((connector.modelGateway as { codex?: { port: number } }).codex?.port, 21000);
  const state = (await json(fixture.paths.configPath) as { connector: { paths?: { stateRoot?: string } } });
  const fleetMode = await json(fleetModeRecordPath(configSchema.parse(state).connector!.paths.stateRoot)) as { gatewayNodeId: string };
  assert.equal(fleetMode.gatewayNodeId, "gateway-node");
  assert.deepEqual(record.movedGatewayVolumes, { names: ["teamclaude", "codex-lb"], dockerHost: newGateway.dockerHost });
  assert.equal(await readFile(`${dirname(plan.savedPath)}/model-gateway/teamclaude-ca.pem`, "utf8").then(() => "kept"), "kept");
  const files = await bytes(plan);
  const calls = fixture.launchctl.calls.length;
  const rerun = await runMemberInstall(memberRequest, fixture.context);
  assert.equal(rerun.status, "written", rerun.status === "refused" ? rerun.reason : "");
  assert.deepEqual(await bytes(plan), files);
  assert.equal(fixture.launchctl.calls.slice(calls).filter((call) => call[1] === "bootstrap" || call[1] === "bootout").length, 0);
}));

void test("the check refuses by name and writes nothing, and an apply refuses a file that changed after it", skip, () => clientMember(async (fixture) => {
  const request = toNewGateway(fixture);
  const { claudeCa, ...uncertified } = request;
  assert.ok(claudeCa);
  const refusals: [string, GatewayRoleRequest, RegExp][] = [
    ["no certificate", uncertified, /certificate/u],
    ["another machine's move", { ...request, move: { from: "gateway-node", to: "third-node" } }, /no part/u],
    ["not the gateway machine", { ...back(fixture) }, /does not run the gateway/u],
  ];
  for (const [name, asked, reason] of refusals) {
    const result = await planGatewayRoleChange(asked);
    assert.match(result.status === "refused" ? result.reason : "planned", reason, name);
  }
  const plan = await planned(request);
  await writeFile(fixture.paths.configPath, `${await readFile(fixture.paths.configPath, "utf8")}\n`);
  const before = await bytes(plan);
  assert.equal((await applyGatewayRoleFiles(plan, "darwin")).status, "refused");
  assert.deepEqual(await bytes(plan), before);
  await assert.rejects(readFile(plan.savedPath), { code: "ENOENT" });
}));

void test("a new try after an undo writes the plan it was handed, and another plan is refused until then", skip, () => clientMember(async (fixture) => {
  const { environment } = fixture.context;
  const first = await planned(toNewGateway(fixture));
  await applyGatewayRoleFiles(first, "darwin");
  const containers = newGateway.resources.map((resource) => resource.kind === "container" ? { ...resource, containerId: ID("d") } : resource);
  const retry = { ...toNewGateway(fixture), newGateway: { ...newGateway, resources: containers } };
  const other = await applyGatewayRoleFiles({ ...first, move: { from: "gateway-node", to: "third-node" } }, "darwin");
  assert.match(other.status === "refused" ? other.reason : other.status, /undo first/iu);
  // The undo breaks at a folder it cannot write, so the saved bytes stay for the next one.
  const stateRoot = configSchema.parse(await json(fixture.paths.configPath)).connector!.paths.stateRoot;
  await chmod(stateRoot, 0o500);
  await assert.rejects(undoGatewayRoleFiles(environment, "darwin"));
  await chmod(stateRoot, 0o700);
  assert.equal((await undoGatewayRoleFiles(environment, "darwin")).status, "restored");
  await writeFile(fixture.paths.configPath, `${await readFile(fixture.paths.configPath, "utf8")}\n`);
  const changed = await readFile(fixture.paths.configPath, "utf8");
  assert.equal((await applyGatewayRoleFiles(await planned(retry), "darwin")).status, "written");
  const record = await json(fixture.paths.recordPath) as { modelGateway: { codexOnboarding: { containerId: string } } };
  assert.equal(record.modelGateway.codexOnboarding.containerId, ID("d"));
  await undoGatewayRoleFiles(environment, "darwin");
  assert.equal(await readFile(fixture.paths.configPath, "utf8"), changed);
}));

void test("an old machine with unfinished gateway work is refused with what to finish first", skip, () => clientMember(async (fixture) => {
  await applyGatewayRoleFiles(await planned(toNewGateway(fixture)), "darwin");
  await forgetGatewayRoleChange(fixture.context.environment);
  const saved = await readFile(fixture.paths.recordPath, "utf8");
  const cases: [string, object, RegExp][] = [
    ["sign-in", { unfinished: ["codex"] }, /sign-in.*cairn model-gateway login/u],
    ["missing image", { missingImages: { codex: MODEL_GATEWAY_IMAGES.codex.reference } }, /container.*cairn install/u],
    ["removal", { removingGemini: true }, /Gemini.*cairn install/u],
  ];
  for (const [name, work, reason] of cases) {
    const record = JSON.parse(saved) as { modelGateway: object };
    record.modelGateway = { ...record.modelGateway, ...work };
    await writeFile(fixture.paths.recordPath, JSON.stringify(record));
    const result = await planGatewayRoleChange(back(fixture));
    assert.match(result.status === "refused" ? result.reason : result.status, reason, name);
  }
}));

void test("a member restart that the supervisor refuses, or that never comes up, is refused", skip, () => clientMember(async (fixture) => {
  await applyGatewayRoleFiles(await planned(toNewGateway(fixture)), "darwin");
  const down = await restartGatewayRoleServices({ ...fixture.context, member: { ...fixture.context.member, readiness: () => Promise.resolve(false) } });
  assert.match(down.status === "refused" ? down.reason : down.status, /did not start/u);
  fixture.launchctl.bootstrapFailureLabels.add("cairn.connector");
  const failed = await restartGatewayRoleServices(fixture.context);
  assert.match(failed.status === "refused" ? failed.reason : failed.status, /cairn\.connector/u);
}));

void test("a member restart keeps the claude its connector ran when the login shell now finds another", skip, async () => {
  let root = "";
  await clientMember(async (fixture) => {
    const moved = agentDesk(root);
    await moved.install({ claude: "b" });
    fixture.launchctl.control.resolveCli = moved.resolveCli;
    await applyGatewayRoleFiles(await planned(toNewGateway(fixture)), "darwin");
    const restarted = await restartGatewayRoleServices({ ...fixture.context, member: { ...fixture.context.member, resolveCli: moved.resolveCli } });
    assert.equal(restarted.status, "running", restarted.status === "refused" ? restarted.reason : "");
    const plist = await readFile(join(fixture.root, "agents", "cairn.connector.plist"), "utf8");
    const folders = /<key>PATH<\/key><string>([^<]*)<\/string>/u.exec(plist)![1]!.split(":");
    assert.equal(folders.find((folder) => folder === moved.folder("a") || folder === moved.folder("b")), moved.folder("a"));
  }, async (fixture) => {
    root = fixture.root;
    const desk = agentDesk(root);
    await desk.install({ claude: "a" });
    fixture.launchctl.control.resolveCli = desk.resolveCli;
    return { ...fixture.context, member: { ...fixture.context.member, resolveCli: desk.resolveCli } };
  });
});

type Host = Readonly<{ fixture: Awaited<ReturnType<typeof prepareHostFixture>>; context: Parameters<typeof runInstall>[1]; environment: NodeJS.ProcessEnv;
  paths: ReturnType<typeof resolveHostInstallPaths>; servicePrefix: string }>;

/** A host a real install left with its gateway on `gateway-node`. */
async function gatewayHost(body: (host: Host) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-role-host-")));
  try {
    const repositoryRoot = join(root, "repository");
    await mkdir(repositoryRoot);
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const environment = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
    const servicePrefix = `cairn-sandbox-${randomUUID().slice(0, 8)}.`;
    const fixture = await prepareHostFixture({ docker: ABSENT_DOCKER, platform: "darwin", repositoryRoot, runningNodeVersion: "v22.23.4", environment, host: { servicePrefix } });
    const context = { ...fixture.context, host: { ...fixture.context.host, modelRelayDigest: () => "a".repeat(64),
      tunnelStrays: () => Promise.resolve({ outcomes: [], reported: [] }) } };
    const credentials = join(root, "tunnel.json");
    await writeFile(credentials, "{}");
    const domain = ["example", "test"].join(".");
    const installed = await runInstall({ role: "host", nodeId: "host-node", browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`,
      reviewResearchHost: "research-node", overwrite: false, tunnelId: randomUUID(), tunnelCredentialsFile: credentials,
      modelGatewayMachine: "gateway-node", relayHostname: `relay.${domain}`, modelGatewayKinds: ["claude", "codex"] }, context);
    assert.equal(installed.status, "written", installed.status === "refused" ? installed.reason : "");
    await body({ fixture, context, environment, paths: resolveHostInstallPaths(environment, "host-node"), servicePrefix });
  } finally { await rm(root, { recursive: true, force: true }); }
}

void test("a host names the new gateway machine, takes it over and hands it back, and a rerun changes nothing", skip, () => gatewayHost(async ({ fixture, context, environment, paths, servicePrefix }) => {
    const relay = async () => (await json(paths.configPath) as { modelRelay: { gatewayNodeId: string } }).modelRelay.gatewayNodeId;
    const { dockerHost, ...localGateway } = newGateway;
    assert.ok(dockerHost);
    for (const request of [
      { move: { from: "gateway-node", to: "host-node" }, environment, platform: "darwin" as const, claudeCa: CA, newGateway: localGateway },
      { move: { from: "host-node", to: "gateway-node" }, environment, platform: "darwin" as const, claudeCa: CA },
    ]) {
      const plan = await planned(request);
      assert.equal((await applyGatewayRoleFiles(plan, "darwin")).status, "written");
      const restarted = await restartGatewayRoleServices(context);
      assert.deepEqual(restarted, { status: "running", services: ["sidecar", "connector", "relay"].map((name) => `${servicePrefix}${name}`) });
      const files = await bytes(plan);
      const calls = fixture.launchctl.calls.length;
      const rerun = await runInstall({ role: "host", nodeId: "host-node", overwrite: false }, context);
      assert.equal(rerun.status, "written", rerun.status === "refused" ? rerun.reason : "");
      assert.equal(await relay(), request.move.to);
      assert.deepEqual(await bytes(plan), files);
      assert.equal(fixture.launchctl.calls.slice(calls).filter((call) => call[1] === "bootstrap" || call[1] === "bootout").length, 0);
      await rm(plan.savedPath);
    }
}));

void test("a host that is neither side moves its relay, its answers, its certificate line and an explicit usage machine", skip, () => gatewayHost(async ({ environment, paths }) => {
  const config = await json(paths.configPath) as { sidecar: { providerUsage?: object } };
  config.sidecar.providerUsage = { codex: { mode: "explicit", nodeId: "gateway-node" } };
  await writeFile(paths.configPath, JSON.stringify(config));
  const caPath = join(paths.cairnState, "model-gateway", "fleet-claude-ca.pem");
  await mkdir(dirname(caPath), { recursive: true });
  await writeFile(caPath, `# cairn-gateway-node: gateway-node\n${CA}`);
  const domain = ["example", "test"].join(".");
  await saveAnswers(environment, { version: 1, role: "host", nodeId: "host-node", agents: ["claude"], gatewayKinds: ["claude", "codex"],
    destination: { hostNodeId: "host-node", uplinkUrl: `wss://uplink.${domain}/connector`, reviewResearchHost: "research-node", modelGatewayMachine: "gateway-node" },
    cloudflare: { domain, browserHostname: `browser.${domain}`, uplinkHostname: `uplink.${domain}`, relayHostname: `relay.${domain}`, allowedEmail: `someone@${domain}` } });
  const plan = await planned({ move: { from: "gateway-node", to: "third-node" }, environment, platform: "darwin" });
  assert.equal((await applyGatewayRoleFiles(plan, "darwin")).status, "written");
  const after = await json(paths.configPath) as { modelRelay: { gatewayNodeId: string }; sidecar: { providerUsage: object } };
  assert.equal(after.modelRelay.gatewayNodeId, "third-node");
  assert.deepEqual(after.sidecar.providerUsage, { codex: { mode: "explicit", nodeId: "third-node" } });
  assert.match(await readFile(caPath, "utf8"), /^# cairn-gateway-node: third-node\n/u);
  await undoGatewayRoleFiles(environment, "darwin");
  await rm(caPath);
  const bare = await planGatewayRoleChange({ move: { from: "gateway-node", to: "third-node" }, environment, platform: "darwin" });
  assert.match(bare.status === "refused" ? bare.reason : bare.status, /certificate/u);
  await applyGatewayRoleFiles(await planned({ move: { from: "gateway-node", to: "third-node" }, environment, platform: "darwin", claudeCa: CA }), "darwin");
  assert.match(await readFile(caPath, "utf8"), /^# cairn-gateway-node: third-node\n/u);
  assert.equal((await json(resolveSetupAnswersPath(environment)) as { destination: { modelGatewayMachine: string } }).destination.modelGatewayMachine, "third-node");
}));

void test("a host restart is refused when the host is not ready, or its sidecar is not a new process", skip, () => gatewayHost(async ({ context, environment }) => {
  await applyGatewayRoleFiles(await planned({ move: { from: "gateway-node", to: "third-node" }, environment, platform: "darwin", claudeCa: CA }), "darwin");
  const unready = await restartGatewayRoleServices({ ...context, host: { ...context.host, readiness: () => Promise.resolve({ ready: false, reason: "the sidecar keeps ending" }) } });
  assert.match(unready.status === "refused" ? unready.reason : unready.status, /keeps ending/u);
  const stale = await restartGatewayRoleServices({ ...context, host: { ...context.host, clock: new SteppedAdmissionClock() },
    hostAdmission: { ...context.hostAdmission, inspectService: (() => Promise.resolve({ loaded: true, running: true, pid: 7 })) as never } });
  assert.match(stale.status === "refused" ? stale.reason : stale.status, /new owned running process/u);
}));
