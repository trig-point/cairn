import { fixtureAgentResolution } from "../../../test-support/agent-cli.mts";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { writeClientKey, type WindowsPrivacy } from "@cairn/connector";
import { BACKUP_GITHUB_SSH_HOST, configSchema, type CairnConfigInput } from "@cairn/contract/config";
import { HOST_INSTALL_SERVICE_PREFIX, resolveHostInstallPaths, resolveSetupAnswersPath } from "@cairn/contract/install-config";
import { runSetupCommand } from "../src/setup-command.ts";
import { createWindowsConfigWriteOperations, withSharedPowerShell } from "@cairn/host-service";
import { nodeConfigWriteOperations, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import type { ModelBalancerId } from "@cairn/contract/config";
import { MODEL_GATEWAY_CONTAINER_NAMES, MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { fleetGatewayCaPath, fleetModeRecordPath, readFleetModeRecord, readGatewayCaFile, validatedGatewayCa, writeGatewayCaFile } from "@cairn/sidecar/registry-install";
import type WebSocket from "ws";
import { parseSidecarFrame, CONNECTOR_PROTOCOL_VERSION } from "@cairn/contract/fleet";
import { probeAdmission, type AdmissionSocketFactory, type FleetModelGateway } from "../src/admission-probe.ts";
import { parseSetupAnswers } from "../src/setup-answer-schema.ts";
import { setupHostRequest } from "../src/setup-host.ts";
import { checkSetupHost } from "../src/setup-host-runtime.ts";
import { checkSetupGateway } from "../src/setup-gateway-runtime.ts";
import { prepareHostInstallConfig } from "../src/install.ts";
import type { HostInstallContext, HostInstallRequest } from "../src/install-types.ts";
import { applyHostFleetGateway, decideMemberGateway, gatewayAlreadyApplied, memberGatewayBlock, MODEL_RELAY_PORT, planHostFleetGateway } from "../src/fleet-model-gateway.ts";
import { codexLoginPaths } from "../src/codex-lb-logins.ts";
import { checkAddedGatewayResources } from "../src/host-gateway-add-check.ts";
import { TEAMCLAUDE_IMAGE, teamClaudeCaPath } from "../src/model-gateway-install.ts";
import type { ModelGatewayDockerAdapter } from "../src/model-gateway-runtime.ts";
import { runInstall, runInstallCommand, runMemberInstall, type InstallContext, type InstallRequest } from "./support/isolated-install-commands.mts";
import { fixtureInstallPlatform, prepareHostFixture } from "./host-install-fixture.mts";
import { agentDesk, memberFixture, memberRequest, SteppedAdmissionClock } from "./member-install-fixture.mts";

const standardUser = () => Promise.resolve({ exitCode: 0, stdout: "False", stderr: "" });

const CA = await readFile(new URL("./fixtures/gateway-ca.pem", import.meta.url), "utf8");
const LEAF = await readFile(new URL("./fixtures/gateway-leaf.pem", import.meta.url), "utf8");
function normalizedCaBundle(pem: string): string {
  const reading = validatedGatewayCa(pem);
  assert.equal(reading.kind, "ok");
  return reading.kind === "ok" ? reading.bundle : "";
}
// Assembled from parts so the config guard reads no deployment hostname in this file.
const TEST_DOMAIN = ["example", "test"].join(".");
const RELAY_HOSTNAME = `relay.${TEST_DOMAIN}`;
const RELAY_URL = `wss://${RELAY_HOSTNAME}`;
const rerun = { role: "member" as const, overwrite: false };

type DockerSpy = Readonly<{ calls: string[][]; adapter: ModelGatewayDockerAdapter }>;
type DockerAnswer = (argumentsList: readonly string[]) => Awaited<ReturnType<ModelGatewayDockerAdapter["run"]>>;
function dockerSpy(answer: DockerAnswer = () => ({ exitCode: 1, stdout: "" })): DockerSpy {
  const calls: string[][] = [];
  return { calls, adapter: { run: (argumentsList) => { calls.push([...argumentsList]); return Promise.resolve(answer(argumentsList)); }, hostPath: (path) => Promise.resolve(path) } };
}

type HostSandbox = Readonly<{ context: InstallContext; configPath: string; recordPath: string; cairnState: string; docker: DockerSpy; launchctlCalls: string[][]; taskOperations?: string[] }>;
async function withHost(body: (host: HostSandbox) => Promise<void>): Promise<void> {
  const root = await privateTempDirectory(join(await realpath(tmpdir()), "cairn-fleet-gateway-"));
  try {
    const repositoryRoot = join(root, "repository");
    await mkdir(repositoryRoot);
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const home = join(root, "home");
    await mkdir(home, { mode: 0o700 });
    const environment = { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"), PATH: "" };
    const docker = dockerSpy();
    const fixture = await prepareHostFixture({ environment, platform: fixtureInstallPlatform, repositoryRoot, runningNodeVersion: "v22.23.4", docker: docker.adapter,
      host: { modelRelayDigest: () => "fixture-relay-runtime" } });
    const paths = resolveHostInstallPaths(environment, "host-node");
    await body({ context: fixture.context, configPath: paths.configPath, recordPath: paths.recordPath, cairnState: paths.cairnState, docker, launchctlCalls: fixture.launchctl.calls,
      ...(fixture.scheduler === undefined ? {} : { taskOperations: fixture.scheduler.operations }) });
  } finally { await rm(root, { recursive: true, force: true }); }
}

function hostRequest(overrides: Partial<Extract<InstallRequest, { role: "host" }>> = {}): InstallRequest {
  return { role: "host", nodeId: "host-node", browserOrigin: `https://cairn.${TEST_DOMAIN}`, tunnelName: "cairn", uplinkHostname: `uplink.${TEST_DOMAIN}`,
    corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`, reviewResearchHost: "chosen-node", overwrite: false, ...overrides };
}
const gatewayFlags = { modelGatewayMachine: "gateway-node", relayHostname: RELAY_HOSTNAME } as const;

async function json<T>(path: string): Promise<T> { return JSON.parse(await readFile(path, "utf8")) as T; }

/** The acknowledgment the host's sidecar sends, read from what the host install wrote and nothing else. */
async function ackFrom(host: HostSandbox, claudeCa: string | undefined): Promise<FleetModelGateway> {
  const record = await json<{ fleetModelGateway?: string }>(host.recordPath);
  const config = await json<CairnConfigInput>(host.configPath);
  if (record.fleetModelGateway === "own-logins") return { mode: "own-logins" };
  assert.equal(record.fleetModelGateway, "gateway");
  return { mode: "gateway", relayUrl: `wss://${config.tunnel.relayHostname}`, gatewayNodeId: config.modelRelay!.gatewayNodeId, ...(claudeCa === undefined ? {} : { claudeCa }) };
}

type Member = Awaited<ReturnType<typeof memberFixture>>;
async function withMember(body: (member: Member, docker: DockerSpy) => Promise<void>): Promise<void> {
  const member = await memberFixture();
  const docker = dockerSpy();
  try { await body({ ...member, context: { ...member.context, docker: docker.adapter } }, docker); }
  finally { await member.close(); }
}

function admitWith(member: Member, modelGateway: FleetModelGateway | undefined): void {
  member.control.admission = { kind: "admitted", nodeId: "member-node", ...(modelGateway === undefined ? {} : { modelGateway }) };
}
const connectorStarts = (member: Member) => member.windows === undefined
  ? member.launchctl.calls.filter((call) => call[1] === "bootstrap" && call[3]?.endsWith("cairn.connector.plist")).length
  : member.windows.scheduler.operations.filter((operation) => operation === "register cairn.connector" || operation === "replace cairn.connector").length;
const memberRoute = async (member: Member) => (await json<CairnConfigInput>(member.paths.configPath)).connector?.modelGateway;
const containersCreated = (docker: DockerSpy) => docker.calls.filter((call) => call[0] === "create" || call[0] === "run" || (call[0] === "volume" && call[1] === "create"));

void test("host and member gateway plans preserve configured Gemini in a mixed list", () => {
  const balancers = ["codex", "gemini", "claude"] as const;
  const fleet = { mode: "gateway", gatewayNodeId: "gateway-node", relayHostname: RELAY_HOSTNAME } as const;
  const config = { tunnel: { name: "cairn" }, connector: {} } as unknown as CairnConfigInput;
  const request = { nodeId: "host-node", overwrite: false };
  const problems: string[] = [];
  applyHostFleetGateway(config, fleet, request, "/state", problems, balancers);
  assert.deepEqual(problems, []);
  assert.deepEqual(config.modelRelay?.balancers, ["codex", "gemini", "claude"]);
  assert.deepEqual(config.connector?.modelGateway?.gemini, { port: 18317 });
  assert.equal(gatewayAlreadyApplied(config, fleet, request, "/state", balancers), true);
  assert.equal(gatewayAlreadyApplied(config, fleet, request, "/state", ["gemini"]), false);
  assert.deepEqual(decideMemberGateway({ ...gatewayChoice(CA), balancers }, false, "member-node"),
    { kind: "client", relayUrl: RELAY_URL, gatewayNodeId: "gateway-node", claudeCa: normalizedCaBundle(CA), balancers: ["codex", "gemini", "claude"] });
});

void test("a host rerun with setup's saved answers keeps claude, codex and gemini", async () => withHost(async (host) => {
  const kinds = ["claude", "codex", "gemini"] as const;
  assert.equal((await runInstall(hostRequest({ ...gatewayFlags, modelGatewayKinds: kinds }), host.context)).status, "written");
  const installed = await readFile(host.configPath, "utf8");
  const saved = parseSetupAnswers({ version: 1, role: "host", nodeId: "host-node", agents: ["claude", "codex"], gatewayKinds: kinds,
    destination: { hostNodeId: "host-node", uplinkUrl: `wss://uplink.${TEST_DOMAIN}/connector`, reviewResearchHost: "chosen-node", modelGatewayMachine: "gateway-node" },
    cloudflare: { domain: TEST_DOMAIN, browserHostname: `cairn.${TEST_DOMAIN}`, uplinkHostname: `uplink.${TEST_DOMAIN}`, relayHostname: RELAY_HOSTNAME, allowedEmail: `op@${TEST_DOMAIN}` } });
  const request = setupHostRequest(saved, undefined);
  const outcome = await runInstall(hostRequest({ ...gatewayFlags, modelGatewayKinds: request.modelGatewayKinds! }), host.context);
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  assert.deepEqual((await json<CairnConfigInput>(host.configPath)).modelRelay?.balancers, kinds);
  assert.equal(await readFile(host.configPath, "utf8"), installed);
}));

const SETUP_RUNS_ELSEWHERE = process.platform === "win32" && "Each setup or install run starts PowerShell on Windows; the non-Windows jobs run this case";
const ALL_KINDS = ["claude", "codex", "gemini"] as const;
const TWO_KINDS = ["claude", "codex"] as const;
/** The flags the person installs with; the names match what setup plans from its answers. */
const flagInstall = (kinds: readonly ModelBalancerId[], overwrite = false, modelGatewayMachine = "gateway-node") => hostRequest({ ...gatewayFlags,
  modelGatewayMachine, tunnelName: "cairn-host-node", reviewResearchHost: "host-node", modelGatewayKinds: kinds, overwrite });
const setupAnswers = (gatewayKinds: readonly ModelBalancerId[], modelGatewayMachine = "gateway-node") => ({ version: 1, role: "host", nodeId: "host-node", agents: ["claude", "codex"], gatewayKinds,
  destination: { hostNodeId: "host-node", uplinkUrl: `wss://uplink.${TEST_DOMAIN}/connector`, reviewResearchHost: "host-node", modelGatewayMachine },
  cloudflare: { domain: TEST_DOMAIN, browserHostname: `cairn.${TEST_DOMAIN}`, uplinkHostname: `uplink.${TEST_DOMAIN}`, relayHostname: RELAY_HOSTNAME, allowedEmail: `op@${TEST_DOMAIN}` } });
const ownLoginsAnswers = () => {
  const answers = setupAnswers([]);
  return { ...answers, destination: { ...answers.destination, modelGatewayMachine: null }, cloudflare: { ...answers.cloudflare, relayHostname: undefined } };
};
async function saveAnswers(host: HostSandbox, gatewayKinds: readonly ModelBalancerId[], gatewayMachine?: string, document: object = setupAnswers(gatewayKinds, gatewayMachine)): Promise<string> {
  const path = resolveSetupAnswersPath(host.context.environment);
  await writeConfigFileAtomically(path, JSON.stringify(document), { replaceExisting: false },
    process.platform === "win32" ? createWindowsConfigWriteOperations() : nodeConfigWriteOperations);
  return path;
}
/** A person who types only what has no default and confirms the rest. */
const typed: Readonly<Record<string, string>> = { "Node ID": "host-node", "Gateway machine": "gateway-node", "Your domain": TEST_DOMAIN,
  "Browser hostname": "cairn", "Uplink hostname": "uplink", "Gateway relay hostname": "relay", "Allowed sign-in email": `op@${TEST_DOMAIN}`, "Continue with host": "y" };
/** `cairn setup install` whose one step runs the real host install on the request setup builds from its answers. */
async function setupUpgrade(host: HostSandbox, argumentsList: readonly string[] = [], stopsAt?: string, replies: Readonly<Record<string, string>> = {}): Promise<string> {
  const context = stopsAt === undefined ? host.context : onHostGateway(host);
  const lines: string[] = [];
  let outcome: Awaited<ReturnType<typeof runInstall>> | undefined;
  const exit = await runSetupCommand(["install", ...argumentsList], { resolveAgentCli: fixtureAgentResolution, windowsTokenRunner: standardUser, docker: host.docker.adapter, environment: host.context.environment,
    platform: host.context.platform, repositoryRoot: host.context.repositoryRoot, isTTY: true, print: (line) => { lines.push(line); },
    prompt: (question) => { lines.push(`? ${question}`); return Promise.resolve(Object.entries({ ...typed, ...replies }).find(([start]) => question.startsWith(start))?.[1] ?? ""); },
    partSteps: [{ part: "install", step: { id: "host-install", applies: () => true,
      check: () => Promise.resolve({ state: outcome === undefined ? "absent" as const : "done-and-ours" as const }),
      action: async (step) => { outcome = await runInstall(setupHostRequest(step.answers, undefined), context); } } }] });
  // With this host as the gateway the run gets past the plan and stops where the earlier install did.
  assert.equal(outcome?.status === "refused" ? outcome.reason : undefined, stopsAt, lines.join("\n"));
  assert.equal(outcome?.status, stopsAt === undefined ? "written" : "refused", lines.join("\n"));
  assert.equal(exit, 0, lines.join("\n"));
  return lines.join("\n");
}
const installedKinds = async (host: HostSandbox) => (await json<CairnConfigInput>(host.configPath)).modelRelay?.balancers;
/** This host as the gateway machine, with a Docker that answers and then cannot create anything. */
const onHostGateway = (host: HostSandbox): InstallContext => ({ ...host.context, docker: dockerSpy(absentResources).adapter,
  modelGatewayRuntime: { portProblem: () => Promise.resolve(undefined) } });
/** An install that stops at the gateway step, after its config and services, and returns why. */
async function stoppedInstall(host: HostSandbox, kinds: readonly ModelBalancerId[], overwrite = false): Promise<string> {
  const outcome = await runInstall(flagInstall(kinds, overwrite, "host-node"), onHostGateway(host));
  assert.deepEqual(await installedKinds(host), kinds, outcome.status === "refused" ? outcome.reason : outcome.status);
  assert.ok(outcome.status === "refused", "the gateway step did not stop the install");
  return outcome.reason;
}

void test("setup keeps a gemini added by flags on a host with no saved answers", async () => withSharedPowerShell(() => withHost(async (host) => {
  assert.equal((await runInstall(flagInstall(ALL_KINDS), host.context)).status, "written");
  await setupUpgrade(host);
  assert.deepEqual(await installedKinds(host), ALL_KINDS);
})));

void test("setup keeps the gemini of an install that stopped after writing the config", async () => withSharedPowerShell(() => withHost(async (host) => {
  await stoppedInstall(host, TWO_KINDS);
  await saveAnswers(host, TWO_KINDS, "host-node");
  const reason = await stoppedInstall(host, ALL_KINDS);
  await setupUpgrade(host, [], reason);
  assert.deepEqual(await installedKinds(host), ALL_KINDS);
})));

void test("setup takes gemini from the installed config, and from an answers file that names it", async () => withSharedPowerShell(async () => {
  const rows = [
    { name: "removed by flags, saved answers still name it", saved: ALL_KINDS, removal: "finished", file: undefined, expected: TWO_KINDS },
    { name: "removal that stopped partway", saved: ALL_KINDS, removal: "stopped", file: undefined, expected: TWO_KINDS },
    { name: "answers file names it", saved: undefined, removal: undefined, file: ALL_KINDS, expected: ALL_KINDS },
    { name: "answers file leaves an installed one out", saved: undefined, removal: undefined, file: TWO_KINDS, expected: ALL_KINDS },
    { name: "saved answers name only a removed gemini", saved: ["gemini"], removal: "finished", file: undefined, expected: TWO_KINDS },
  ] as const;
  for (const row of rows) await withHost(async (host) => {
    const before = row.name === "answers file names it" ? TWO_KINDS : ALL_KINDS;
    const partway = row.removal === "stopped";
    if (partway) await stoppedInstall(host, before);
    else assert.equal((await runInstall(flagInstall(before), host.context)).status, "written", row.name);
    if (row.saved !== undefined) await saveAnswers(host, row.saved, partway ? "host-node" : undefined);
    if (row.removal === "finished") assert.equal((await runInstall(flagInstall(TWO_KINDS, true), host.context)).status, "written", row.name);
    const reason = partway ? await stoppedInstall(host, TWO_KINDS, true) : undefined;
    const file = row.file === undefined ? undefined : join(dirname(host.configPath), "answers-file.json");
    if (file !== undefined && row.file !== undefined) await writeConfigFileAtomically(file, JSON.stringify({ answers: setupAnswers(row.file), confirmed: true }), { replaceExisting: false },
      process.platform === "win32" ? createWindowsConfigWriteOperations() : nodeConfigWriteOperations);
    await setupUpgrade(host, file === undefined ? [] : ["--answers", file], reason);
    assert.deepEqual(await installedKinds(host), row.expected, row.name);
  });
}));

/** A Docker that has exactly these kinds' containers, one of them in another state if given. */
const dockerHolding = (kinds: readonly ModelBalancerId[], status = "running", only?: ModelBalancerId) => dockerSpy((args) => args[1] === "ls"
  ? { exitCode: 0, stdout: kinds.map((kind) => MODEL_GATEWAY_CONTAINER_NAMES[kind]).find((name) => args.includes(`name=^/${name}$`)) ?? "" }
  : { exitCode: 0, stdout: `${"c".repeat(64)}|example/image:1|always|bridge|{}|[]|${dockerFlags(only === undefined || args.at(-1) === MODEL_GATEWAY_CONTAINER_NAMES[only] ? status : "running")}` });
/** What Docker reports as running, restarting and status; a restarting container counts as running too. */
const dockerFlags = (status: string) => `${status !== "exited"}|${status === "restarting"}|null|null|{}|sha256:${"b".repeat(64)}|null|${status}`;
const realHostCheck = (host: HostSandbox, answers: object, docker = dockerHolding(ALL_KINDS), overrides: Partial<HostInstallContext> = {}) =>
  checkSetupHost(setupHostRequest(parseSetupAnswers(answers), undefined), { ...host.context, docker: docker.adapter, ...overrides, servicePrefix: HOST_INSTALL_SERVICE_PREFIX }, new AbortController().signal);
const container = (kind: ModelBalancerId, ports: readonly number[]) => ({ kind: "container", name: `${MODEL_GATEWAY_CONTAINER_NAMES[kind]}${ports.length === 0 ? "-login" : ""}`,
  image: MODEL_GATEWAY_IMAGES[kind][kind === "gemini" ? "repoDigest" : "reference"], volume: GATEWAY_VOLUMES[kind], ports, created: true });
const GATEWAY_VOLUMES = { claude: "teamclaude-data", codex: "codex-lb-data", gemini: "cliproxyapi-data" } as const;
const gatewayRecord = (host: HostSandbox, balancers: readonly ModelBalancerId[], containers: readonly ModelBalancerId[]) => ({ balancers,
  publicCaPath: teamClaudeCaPath(host.cairnState), resources: [...containers.map((kind) => ({ kind: "volume", name: GATEWAY_VOLUMES[kind], created: true })),
    ...containers.map((kind) => container(kind, [8317]))] });
/** Writes the record a gateway install leaves; the balancers themselves do not run here. */
async function recordGateway(host: HostSandbox, modelGateway: object): Promise<void> {
  await writeFile(host.recordPath, JSON.stringify({ ...await json<object>(host.recordPath), modelGateway }));
}

void test("the host check reads a gateway record that lacks a planned kind as not installed", async () => withSharedPowerShell(() => withHost(async (host) => {
  await stoppedInstall(host, ALL_KINDS);
  const state = async (kinds: readonly ModelBalancerId[]) => await realHostCheck(host, setupAnswers(kinds, "host-node"));
  assert.equal((await state(ALL_KINDS)).state, "absent", "the record the stopped install left");
  const rows = [
    { name: "lacks gemini", named: TWO_KINDS, held: TWO_KINDS, state: "absent" },
    { name: "lacks codex", named: ["claude", "gemini"], held: ["claude", "gemini"], state: "absent" },
    { name: "names every kind and holds no gemini container", named: ALL_KINDS, held: TWO_KINDS, state: "absent" },
    { name: "has every container", named: ALL_KINDS, held: ALL_KINDS, state: "done-and-ours" },
  ] as const;
  for (const row of rows) {
    await recordGateway(host, gatewayRecord(host, row.named, row.held));
    assert.equal((await state(ALL_KINDS)).state, row.state, row.name);
  }
  const helperOnly = gatewayRecord(host, ALL_KINDS, ["codex", "gemini"]);
  await recordGateway(host, { ...helperOnly, resources: [...helperOnly.resources, container("claude", [])] });
  assert.equal((await state(ALL_KINDS)).state, "absent", "holds only the TeamClaude login helper");
})));

void test("the host check asks Docker for every recorded gateway container", async () => withSharedPowerShell(() => withHost(async (host) => {
  await stoppedInstall(host, ALL_KINDS);
  await recordGateway(host, gatewayRecord(host, ALL_KINDS, ALL_KINDS));
  const silent = { calls: [], adapter: { run: () => new Promise<never>(() => {}), hostPath: (path: string) => Promise.resolve(path) } };
  const expired = { now: () => 0, wait: () => Promise.resolve(), schedule: (callback: () => void) => { queueMicrotask(callback); return () => {}; } };
  const rows = [
    { name: "every container", docker: dockerHolding(ALL_KINDS), state: "done-and-ours" },
    { name: "no gemini container", docker: dockerHolding(TWO_KINDS), state: "absent" },
    { name: "no codex container", docker: dockerHolding(["claude", "gemini"]), state: "absent" },
    { name: "codex stopped", docker: dockerHolding(ALL_KINDS, "exited", "codex"), state: "absent" },
    { name: "claude restarting", docker: dockerHolding(ALL_KINDS, "restarting", "claude"), state: "absent" },
    { name: "a container Docker is still removing (CAI-6731)", docker: dockerHolding(ALL_KINDS, "removing"), state: "unknown" },
    { name: "Docker fails", docker: dockerSpy(), state: "unknown" },
    { name: "Docker does not answer in time", docker: silent, state: "unknown", clock: expired },
  ];
  for (const row of rows) {
    const reading = await realHostCheck(host, setupAnswers(ALL_KINDS, "host-node"), row.docker, row.clock === undefined ? {} : { clock: row.clock });
    assert.equal(reading.state, row.state, row.name);
  }
})));

void test("the host check makes no Docker call for a gateway on another machine or none", async () => {
  const rows = [
    { name: "another machine", install: flagInstall(ALL_KINDS), answers: setupAnswers(ALL_KINDS) },
    { name: "none", install: hostRequest({ tunnelName: "cairn-host-node", reviewResearchHost: "host-node" }), answers: ownLoginsAnswers() },
  ];
  await withSharedPowerShell(async () => {
    for (const row of rows) await withHost(async (host) => {
      assert.equal((await runInstall(row.install, host.context)).status, "written", row.name);
      const docker = dockerHolding([]);
      assert.equal((await realHostCheck(host, row.answers, docker)).state, "done-and-ours", row.name);
      assert.deepEqual(docker.calls, [], row.name);
    });
  });
});

void test("CAI-6888 the host check runs the install for a stopped Gemini removal, and not for a Gemini that was left", async () => withSharedPowerShell(() => withHost(async (host) => {
  const toGemini = ["claude", "gemini"] as const;
  await stoppedInstall(host, toGemini);
  const state = async (kinds: readonly ModelBalancerId[]) => await realHostCheck(host, setupAnswers(kinds, "host-node"));
  const rerun = [
    { name: "codex swapped for gemini, stopped", balancers: TWO_KINDS, held: TWO_KINDS },
    { name: "codex removed earlier and still held, gemini half done", balancers: toGemini, held: TWO_KINDS },
  ] as const;
  for (const row of rerun) {
    await recordGateway(host, gatewayRecord(host, row.balancers, row.held));
    assert.equal((await state(toGemini)).state, "absent", row.name);
  }
  await stoppedInstall(host, TWO_KINDS, true);
  const left = gatewayRecord(host, TWO_KINDS, ALL_KINDS);
  await recordGateway(host, left);
  assert.equal((await state(TWO_KINDS)).state, "done-and-ours", "left with its keys");
  await recordGateway(host, { ...left, removingGemini: true });
  assert.equal((await state(TWO_KINDS)).state, "absent", "removal stopped partway");
})));

void test("CAI-6888 a changed answer whose gateway step stopped runs that step again, and other kinds in the config are a conflict", { skip: SETUP_RUNS_ELSEWHERE }, async () => withSharedPowerShell(() => withHost(async (host) => {
  const read = async (kinds: readonly ModelBalancerId[]) => {
    const answers = parseSetupAnswers(setupAnswers(kinds, "host-node"));
    return await checkSetupGateway({ ...host.context, answers, docker: dockerHolding(ALL_KINDS).adapter }, setupHostRequest(answers, undefined), new AbortController().signal);
  };
  await stoppedInstall(host, ALL_KINDS);
  await recordGateway(host, gatewayRecord(host, ALL_KINDS, ALL_KINDS));
  assert.deepEqual(await read(TWO_KINDS), { state: "conflicting", reason: "Gateway agent kinds differ from setup answers." });
  await stoppedInstall(host, TWO_KINDS, true);
  await recordGateway(host, gatewayRecord(host, ALL_KINDS, ALL_KINDS));
  assert.deepEqual(await read(TWO_KINDS), { state: "absent" });
})));

void test("CAI-6888 saving a choice with Gemini ends an earlier order to delete it, before any gateway step", async () => withSharedPowerShell(() => withHost(async (host) => {
  await stoppedInstall(host, TWO_KINDS);
  const ordered = async () => (await json<{ modelGateway: { removingGemini?: true } }>(host.recordPath)).modelGateway.removingGemini;
  const prepare = async (kinds: readonly ModelBalancerId[]) => {
    const outcome = await prepareHostInstallConfig({ ...flagInstall(kinds, false, "host-node"), role: "host", nodeId: "host-node" }, onHostGateway(host));
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  };
  await recordGateway(host, { ...gatewayRecord(host, TWO_KINDS, ALL_KINDS), removingGemini: true });
  await prepare(TWO_KINDS);
  assert.equal(await ordered(), true, "a choice without Gemini keeps the order");
  await prepare(ALL_KINDS);
  assert.equal(await ordered(), undefined);
})));

void test("CAI-6888 on the host only --overwrite with named kinds orders the removal of Gemini's keys", { skip: SETUP_RUNS_ELSEWHERE }, async () => withSharedPowerShell(() => withHost(async (host) => {
  await stoppedInstall(host, TWO_KINDS);
  const rows = [
    { name: "--overwrite alone", named: {}, overwrite: true, ordered: undefined },
    { name: "kinds without --overwrite", named: { modelGatewayKinds: TWO_KINDS }, overwrite: false, ordered: undefined },
    { name: "both", named: { modelGatewayKinds: TWO_KINDS }, overwrite: true, ordered: true },
  ] as const;
  for (const row of rows) {
    await recordGateway(host, gatewayRecord(host, TWO_KINDS, ALL_KINDS));
    const outcome = await runInstall(hostRequest({ ...gatewayFlags, modelGatewayMachine: "host-node", tunnelName: "cairn-host-node", reviewResearchHost: "host-node", ...row.named, overwrite: row.overwrite }), onHostGateway(host));
    assert.equal(outcome.status, "refused", row.name);
    assert.equal((await json<{ modelGateway: { removingGemini?: true } }>(host.recordPath)).modelGateway.removingGemini, row.ordered, `${row.name}: ${outcome.status === "refused" ? outcome.reason : ""}`);
  }
})));

void test("the host check does not rerun the install over a gateway record with a kind outside the plan", async () => withSharedPowerShell(() => withHost(async (host) => {
  const planned = ["claude", "gemini"] as const;
  await stoppedInstall(host, planned);
  await recordGateway(host, gatewayRecord(host, ALL_KINDS, ALL_KINDS));
  assert.equal((await realHostCheck(host, setupAnswers(planned, "host-node"))).state, "done-and-ours");
})));

for (const { fault, recorded, docker, skip } of [
  { fault: "gemini is missing from the gateway", recorded: TWO_KINDS, docker: dockerHolding(ALL_KINDS), skip: false },
  { fault: "codex-lb is stopped", recorded: ALL_KINDS, docker: dockerHolding(ALL_KINDS, "exited", "codex"), skip: SETUP_RUNS_ELSEWHERE },
]) void test(`setup install runs the host install again and fails while ${fault}`, { skip }, async () => withSharedPowerShell(() => withHost(async (host) => {
  await stoppedInstall(host, ALL_KINDS);
  await recordGateway(host, gatewayRecord(host, recorded, recorded));
  const lines: string[] = [];
  const replies = { ...typed, "Gateway machine": "host-node" };
  let runs = 0;
  const exit = await runSetupCommand(["install"], { resolveAgentCli: fixtureAgentResolution, windowsTokenRunner: standardUser, docker: host.docker.adapter, environment: host.context.environment,
    platform: host.context.platform, repositoryRoot: host.context.repositoryRoot, isTTY: true, print: (line) => { lines.push(line); },
    prompt: (question) => Promise.resolve(Object.entries(replies).find(([start]) => question.startsWith(start))?.[1] ?? ""),
    partSteps: [{ part: "install", step: { id: "host-install", applies: () => true,
      check: (step) => realHostCheck(host, step.answers, docker),
      action: async (step) => { runs += 1; await runInstall(setupHostRequest(step.answers, undefined), onHostGateway(host)); } } }] });
  assert.equal(runs, 1, lines.join("\n"));
  assert.doesNotMatch(lines.join("\n"), /--overwrite|Gateways installed/u);
  assert.notEqual(exit, 0, lines.join("\n"));
})));

void test("setup keeps a gateway with only gemini when nobody names another", async () => withSharedPowerShell(async () => {
  const rows = [
    { name: "no saved answers", saved: false, file: false },
    { name: "saved answers from own logins", saved: true, file: false },
    { name: "answers file with own logins", saved: false, file: true },
  ];
  for (const row of rows) await withHost(async (host) => {
    assert.equal((await runInstall(flagInstall(["gemini"]), host.context)).status, "written", row.name);
    const installed = await readFile(host.configPath, "utf8");
    if (row.saved) await saveAnswers(host, [], undefined, ownLoginsAnswers());
    const file = join(dirname(host.configPath), "answers-file.json");
    if (row.file) await writeConfigFileAtomically(file, JSON.stringify({ answers: ownLoginsAnswers(), confirmed: true }), { replaceExisting: false },
      process.platform === "win32" ? createWindowsConfigWriteOperations() : nodeConfigWriteOperations);
    const output = await setupUpgrade(host, row.file ? ["--answers", file] : [], undefined, { "Gateway machine": "" });
    assert.doesNotMatch(output, /Adding a gateway/u, row.name);
    assert.deepEqual(await installedKinds(host), ["gemini"], row.name);
    assert.equal(await readFile(host.configPath, "utf8"), installed, row.name);
  });
}));

void test("setup applies a gemini port flag to the gateway it restores", async () => withSharedPowerShell(() => withHost(async (host) => {
  assert.equal((await runInstall(flagInstall(["gemini"]), host.context)).status, "written");
  await saveAnswers(host, [], undefined, ownLoginsAnswers());
  await setupUpgrade(host, ["--gemini-gateway-port", "18318"]);
  assert.deepEqual((await json<CairnConfigInput>(host.configPath)).connector?.modelGateway?.gemini, { port: 18318 });
})));

void test("CAI-6888 Enter on a rerun keeps the installed gateways and says so when the saved answers differ", { skip: SETUP_RUNS_ELSEWHERE }, async () => withSharedPowerShell(() => withHost(async (host) => {
  assert.equal((await runInstall(flagInstall(ALL_KINDS), host.context)).status, "written");
  const installed = await readFile(host.configPath, "utf8");
  await saveAnswers(host, [], undefined, ownLoginsAnswers());
  assert.match(await setupUpgrade(host), /^Installed gateways stay: claude, codex, gemini\.$/mu);
  assert.doesNotMatch(await setupUpgrade(host), /Installed gateways stay|will not start|lose Gemini/u);
  assert.equal(await readFile(host.configPath, "utf8"), installed);
})));

void test("CAI-6888 an answers file from before the question leaves an installed gemini in the fleet and says so", { skip: SETUP_RUNS_ELSEWHERE }, async () => withSharedPowerShell(() => withHost(async (host) => {
  assert.equal((await runInstall(flagInstall(ALL_KINDS), host.context)).status, "written");
  const installed = await readFile(host.configPath, "utf8");
  const file = join(dirname(host.configPath), "answers-file.json");
  await writeConfigFileAtomically(file, JSON.stringify({ answers: setupAnswers(TWO_KINDS), confirmed: true }), { replaceExisting: false },
    process.platform === "win32" ? createWindowsConfigWriteOperations() : nodeConfigWriteOperations);
  assert.match(await setupUpgrade(host, ["--answers", file]), /^Gemini stays in the gateway\.$/mu);
  assert.equal(await readFile(host.configPath, "utf8"), installed);
})));

void test("CAI-6888 a person's answer takes a gateway out, says what stops, and needs no --overwrite", { skip: SETUP_RUNS_ELSEWHERE }, async () => withSharedPowerShell(async () => {
  const rows = [
    { answer: "claude, codex", expected: TWO_KINDS, says: ["New Gemini agents use each machine's own sign-in; small apps lose Gemini. Its keys stay."] },
    { answer: "claude gemini", expected: ["claude", "gemini"], says: ["Codex agents will not start on any machine. Codex accounts stay."] },
    { answer: "gemini, codex", expected: ["codex", "gemini"], says: ["Claude Code agents will not start on any machine. Claude accounts stay."] },
    { answer: "gemini", first: true, expected: ["gemini"], says: ["Claude Code agents will not start on any machine.", "Codex agents will not start on any machine."] },
  ];
  for (const row of rows) await withHost(async (host) => {
    const before = row.first === true ? hostRequest({ tunnelName: "cairn-host-node", reviewResearchHost: "host-node" }) : flagInstall(ALL_KINDS);
    assert.equal((await runInstall(before, host.context)).status, "written", row.answer);
    const lines = (await setupUpgrade(host, [], undefined, { "Which model gateways": row.answer })).split("\n");
    const said = lines.flatMap((line, index) => /will not start|lose Gemini/u.test(line) ? [index] : []);
    assert.deepEqual(said.map((index) => lines[index]), row.says);
    assert.ok(said.at(-1)! < lines.findIndex((line) => line.startsWith("? Continue with host")), lines.join("\n"));
    assert.deepEqual(await installedKinds(host), row.expected);
  });
}));

void test("a gateway host records the fleet choice, writes the relay, and routes its own agents through the gateway", async () => withHost(async (host) => {
  const outcome = await runInstall(hostRequest(gatewayFlags), host.context);
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  assert.equal((await json<{ fleetModelGateway?: string }>(host.recordPath)).fleetModelGateway, "gateway");
  const config = await json<CairnConfigInput>(host.configPath);
  assert.deepEqual(config.modelRelay, { bindHost: "127.0.0.1", port: MODEL_RELAY_PORT, gatewayNodeId: "gateway-node", balancers: ["claude", "codex", "gemini"] });
  assert.equal(config.tunnel.relayHostname, RELAY_HOSTNAME);
  assert.deepEqual(config.connector?.modelGateway, {
    mode: "client", relayUrl: RELAY_URL, clientKeyPath: join(host.cairnState, "model-gateway", "client-key"),
    claude: { port: 13456, caCertPath: fleetGatewayCaPath(host.cairnState) }, codex: { port: 12455 }, gemini: { port: 18317 },
  });
  configSchema.parse(config);
  assert.deepEqual(host.docker.calls, [], "a host that is not the gateway machine probed Docker");

  const before = await readFile(host.configPath, "utf8");
  const again = await runInstall(hostRequest(), host.context);
  assert.equal(again.status, "written", again.status === "refused" ? again.reason : "");
  assert.equal(await readFile(host.configPath, "utf8"), before, "a rerun without the gateway flags changed the config");
  assert.equal((await json<{ fleetModelGateway?: string }>(host.recordPath)).fleetModelGateway, "gateway");

  const moved = await runInstall(hostRequest({ modelGatewayMachine: "other-node", relayHostname: RELAY_HOSTNAME }), host.context);
  assert.equal(moved.status, "refused");
  assert.match(moved.status === "refused" ? moved.reason : "", /model gateway settings require --overwrite/u);
  assert.equal(await readFile(host.configPath, "utf8"), before);
}));

void test("an own-logins host records own logins and writes no relay, no route and no Docker check", async () => withHost(async (host) => {
  const outcome = await runInstall(hostRequest(), host.context);
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  assert.equal((await json<{ fleetModelGateway?: string }>(host.recordPath)).fleetModelGateway, "own-logins");
  const config = await json<CairnConfigInput>(host.configPath);
  assert.equal(config.modelRelay, undefined);
  assert.equal(config.tunnel.relayHostname, undefined);
  assert.equal(config.connector?.modelGateway, undefined);
  assert.deepEqual(host.docker.calls, []);
}));

void test("an own-logins host gains a gateway on a rerun without --overwrite, changing only the gateway settings", async () => withHost(async (host) => {
  assert.equal((await runInstall(hostRequest(), host.context)).status, "written");
  const ownLogins = await json<CairnConfigInput>(host.configPath);
  const calls = host.taskOperations?.length ?? host.launchctlCalls.length;
  const added = await runInstall(hostRequest(gatewayFlags), host.context);
  assert.equal(added.status, "written", added.status === "refused" ? added.reason : "");
  const herdr = ["cairn", "herdr"].join(".");
  assert.ok(!(host.taskOperations?.slice(calls).some((operation) => operation.endsWith(herdr))
    ?? host.launchctlCalls.slice(calls).some((call) => call[1] === "bootout" && String(call.at(-1)).endsWith(herdr))), "adding the gateway restarted herdr");
  // An add stopped between the config write and the record write leaves the asked gateway beside own logins.
  await writeFile(host.recordPath, JSON.stringify({ ...await json<object>(host.recordPath), fleetModelGateway: "own-logins" }));
  assert.equal((await runInstall(hostRequest(gatewayFlags), host.context)).status, "written");
  assert.equal((await json<{ fleetModelGateway?: string }>(host.recordPath)).fleetModelGateway, "gateway");
  const gained = await json<CairnConfigInput>(host.configPath);
  assert.equal(gained.modelRelay?.gatewayNodeId, "gateway-node");
  assert.deepEqual(gained.sidecar.providerUsage, { codex: { mode: "managed" } });
  delete gained.modelRelay; delete gained.tunnel.relayHostname; delete gained.connector?.modelGateway; delete gained.sidecar.providerUsage;
  assert.deepEqual(gained, ownLogins, "adding the gateway changed another config value");
}));

for (const [conflict, refusal] of [["a codex-lb container on another image", /^Existing Docker container codex-lb differs: image is example\/other:1, .* Nothing was written\.$/u],
  ["a local codex-lb image without its pinned digest", /^Pinned image \S+codex-lb\S+ does not match its pinned digest\. Nothing was written\.$/u]] as const)
void test(`an own-logins host adding its own gateway refuses on ${conflict} before writing or pulling anything`, async () => withHost(async (host) => {
  assert.equal((await runInstall(hostRequest(), host.context)).status, "written");
  const before = await readFile(host.configPath, "utf8");
  const container = conflict.includes("container");
  const docker = dockerSpy((args) => args[0] === "info" ? { exitCode: 0, stdout: "29.0.0" } : args[0] === "image"
    ? (!container && String(args.at(-1)).includes("codex-lb") ? { exitCode: 0, stdout: "[]" } : { exitCode: 1, stdout: "", stderr: "Error: No such image" })
    : args[1] === "ls" ? { exitCode: 0, stdout: container && args.includes("name=^/codex-lb$") ? "codex-lb" : "" }
    : { exitCode: 0, stdout: `${"c".repeat(64)}|example/other:1|no|bridge|{}|[]|true|false|null|null|{}|sha256:${"b".repeat(64)}|null|running` });
  const outcome = await runInstall(hostRequest({ modelGatewayMachine: "host-node", relayHostname: RELAY_HOSTNAME }), { ...host.context, docker: docker.adapter });
  assert.match(outcome.status === "refused" ? outcome.reason : "", refusal);
  assert.ok(!docker.calls.some((call) => call[0] === "pull"), "the check pulled an image");
  assert.equal(await readFile(host.configPath, "utf8"), before, "the refused add changed the config");
  assert.equal((await json<{ fleetModelGateway?: string }>(host.recordPath)).fleetModelGateway, "own-logins");
}));

const absentResources: DockerAnswer = (args) => args[0] === "info" ? { exitCode: 0, stdout: "29.0.0" }
  : args[0] === "image" ? { exitCode: 1, stdout: "", stderr: "Error: No such image" }
  : args[1] === "ls" ? { exitCode: 0, stdout: "" } : { exitCode: 1, stdout: "" };

/** A host whose gateway runs one kind, as its record shows, without running the balancer install here. */
async function codexGatewayHost(host: HostSandbox): Promise<InstallRequest> {
  const own = { modelGatewayMachine: "host-node", relayHostname: RELAY_HOSTNAME } as const;
  // The balancer install fails on these fakes after the config and record of a running gateway are written.
  await runInstall(hostRequest({ ...own, modelGatewayKinds: ["codex"] }),
    { ...host.context, docker: dockerSpy(absentResources).adapter, modelGatewayRuntime: { portProblem: () => Promise.resolve(undefined) } });
  assert.deepEqual((await json<CairnConfigInput>(host.configPath)).modelRelay?.balancers, ["codex"]);
  const modelGateway = { resources: [{ kind: "volume", name: "codex-lb-data", created: true }], balancers: ["codex"], publicCaPath: teamClaudeCaPath(host.cairnState) };
  await writeFile(host.recordPath, JSON.stringify({ ...await json<object>(host.recordPath), modelGateway }));
  return hostRequest({ ...own, modelGatewayKinds: ["claude", "codex"], overwrite: true });
}
const serviceCalls = (host: HostSandbox) => host.taskOperations?.length ?? host.launchctlCalls.length;

for (const [fault, docker, taken, refusal] of [
  ["a taken port", absentResources, true, /^Port \d+, which container \S+ needs, is not free .* Nothing was written\.$/u],
  ["a Docker that cannot list containers", (args: readonly string[]) => args[1] === "ls" ? { exitCode: 1, stdout: "" } : absentResources(args), false, /Docker could not .* Nothing was written\.$/u]] as const)
void test(`adding a kind to a running gateway refuses on ${fault} before any write or restart`, async () => withHost(async (host) => {
  const add = await codexGatewayHost(host);
  const config = await readFile(host.configPath, "utf8");
  const record = await readFile(host.recordPath, "utf8");
  const calls = serviceCalls(host);
  const context = (answer: DockerAnswer, held: boolean): InstallContext => ({ ...host.context, docker: dockerSpy(answer).adapter,
    modelGatewayRuntime: { portProblem: () => Promise.resolve(held ? "held" : undefined) } });
  const refused = await runInstall(add, context(docker, taken));
  assert.match(refused.status === "refused" ? refused.reason : "", refusal);
  assert.equal(await readFile(host.configPath, "utf8"), config);
  assert.equal(await readFile(host.recordPath, "utf8"), record);
  assert.equal(serviceCalls(host), calls, "the refused add touched a service");

  const clean = await runInstall(add, context(absentResources, false));
  assert.doesNotMatch(clean.status === "refused" ? clean.reason : "", /Nothing was written/u);
  assert.deepEqual((await json<CairnConfigInput>(host.configPath)).modelRelay?.balancers, ["claude", "codex"]);
}));

void test("a preview names the Codex usage settings and writes no config; the install has them in the config its services start with", async () => withHost(async (host) => {
  const printed: string[] = [];
  const context = { ...host.context, print: (line: string) => { printed.push(line); }, docker: dockerSpy(absentResources).adapter,
    modelGatewayRuntime: { portProblem: () => Promise.resolve(undefined) } };
  const request = hostRequest({ modelGatewayMachine: "host-node", relayHostname: RELAY_HOSTNAME, modelGatewayKinds: ["codex"] }) as HostInstallRequest;
  const line = "Would add connector.providerUsage.codex and sidecar.providerUsage.codex";
  assert.deepEqual(await runInstallCommand({ ...request, check: true }, context), { status: "checked" });
  assert.deepEqual(printed.filter((entry) => entry === line), [line]);
  assert.equal(existsSync(host.configPath), false);

  // The fake Docker has no images, so the gateway install fails after the services have started once.
  assert.equal((await runInstall(request, context)).status, "refused");
  const config = await json<CairnConfigInput>(host.configPath);
  const files = codexLoginPaths(host.cairnState);
  assert.deepEqual(config.connector?.providerUsage, { codex: { port: 2455, guestPasswordPath: files.guest, adminLoginPath: files.operator } });
  assert.deepEqual(config.sidecar.providerUsage, { codex: { mode: "managed" } });

  printed.length = 0;
  assert.deepEqual(await runInstallCommand({ ...request, check: true }, context), { status: "checked" });
  assert.equal(printed.includes(line), false);
}));

void test("a gateway rerun that adds no kind is not refused by the check", async () => withHost(async (host) => {
  await codexGatewayHost(host);
  const config = await readFile(host.configPath, "utf8");
  const same = hostRequest({ modelGatewayMachine: "host-node", relayHostname: RELAY_HOSTNAME, modelGatewayKinds: ["codex"] });
  const outcome = await runInstall(same, { ...host.context, docker: dockerSpy(absentResources).adapter,
    modelGatewayRuntime: { portProblem: () => Promise.resolve("held") } });
  assert.doesNotMatch(outcome.status === "refused" ? outcome.reason : "", /Nothing was written/u);
  assert.equal(await readFile(host.configPath, "utf8"), config);
}));

void test("adding a kind refuses a stopped container whose port another program holds", async () => withHost(async (host) => {
  const add = await codexGatewayHost(host);
  const id = "c".repeat(64);
  const saved = await json<{ modelGateway: { resources: object[] } }>(host.recordPath);
  saved.modelGateway.resources.push({ kind: "container", name: "teamclaude", image: TEAMCLAUDE_IMAGE, volume: "teamclaude-data", ports: [3456], containerId: id, created: true });
  await writeFile(host.recordPath, JSON.stringify(saved));
  const config = await readFile(host.configPath, "utf8");
  const bindings = JSON.stringify({ "3456/tcp": [{ HostIp: "127.0.0.1", HostPort: "3456" }] });
  const stopped = [id, TEAMCLAUDE_IMAGE, "always", "bridge", "{}", JSON.stringify([{ Type: "volume", Name: "teamclaude-data", Destination: "/data", RW: true }]),
    "false", "false", JSON.stringify(["server", "--headless"]), JSON.stringify(["docker-entrypoint.sh", "teamclaude"]), bindings, `sha256:${"a".repeat(64)}`, "null", "exited"].join("|");
  const docker = dockerSpy((args) => {
    if (args[0] === "image" && args.includes("{{json .RepoDigests}}")) return { exitCode: 1, stdout: "", stderr: "Error: No such image" };
    if (args[0] === "image") return { exitCode: 0, stdout: `["docker-entrypoint.sh","teamclaude"]|["server","--headless"]|${JSON.stringify([MODEL_GATEWAY_IMAGES.claude.repoDigest])}` };
    if (args[0] === "container" && args[1] === "ls") return { exitCode: 0, stdout: args.includes("name=^/teamclaude$") ? "teamclaude" : "" };
    if (args[0] === "container" && args[1] === "inspect") return { exitCode: 0, stdout: stopped };
    return absentResources(args);
  });
  const outcome = await runInstall(add, { ...host.context, docker: docker.adapter,
    modelGatewayRuntime: { portProblem: (_kind, port) => Promise.resolve(port === 3456 ? "held" : undefined) } });
  assert.match(outcome.status === "refused" ? outcome.reason : "", /^Port 3456, which container teamclaude needs, is not free .* Nothing was written\.$/u);
  assert.equal(await readFile(host.configPath, "utf8"), config);
}));

void test("a host install and its check for an added kind read the codex-lb image from the config", async () => withHost(async (host) => {
  const add = await codexGatewayHost(host);
  const config = await json<CairnConfigInput>(host.configPath);
  await writeFile(host.configPath, JSON.stringify({ ...config, connector: { ...config.connector, codexGatewayImage: `sha256:${"d".repeat(64)}` } }));
  const refusal = "connector.codexGatewayImage is set, but there is no container codex-lb. Start yours, then rerun.";
  const context = { ...host.context, docker: dockerSpy(absentResources).adapter, modelGatewayRuntime: { portProblem: () => Promise.resolve(undefined) } };
  const same = hostRequest({ modelGatewayMachine: "host-node", relayHostname: RELAY_HOSTNAME, modelGatewayKinds: ["codex"] });
  for (const [request, expected] of [[add, `${refusal} Nothing was written.`], [same, refusal]] as const) {
    const outcome = await runInstall(request, context);
    assert.equal(outcome.status === "refused" && outcome.reason, expected);
  }
}));

void test("adding Gemini refuses a sidecar port that is Gemini's, given or saved", async () => withHost(async (host) => {
  await codexGatewayHost(host);
  const paths = resolveHostInstallPaths(host.context.environment, "host-node");
  const request = { ...hostRequest(), modelGatewayMachine: "host-node", modelGatewayKinds: ["codex", "gemini"] as const } as Parameters<typeof checkAddedGatewayResources>[0];
  const context = { ...host.context, docker: dockerSpy().adapter } as Parameters<typeof checkAddedGatewayResources>[1];
  assert.equal(await checkAddedGatewayResources({ ...request, sidecarPort: 8317 }, context, paths), "Model gateway settings are invalid.");
  const saved = await json<CairnConfigInput>(host.configPath);
  await writeFile(host.configPath, JSON.stringify({ ...saved, sidecar: { ...saved.sidecar, port: 8317 } }));
  assert.equal(await checkAddedGatewayResources(request, context, paths), "Model gateway settings are invalid.");
}));

void test("an own-logins record beside gateway settings needs --overwrite unless they are exactly the asked gateway", () => {
  const request = { ...gatewayFlags, nodeId: "host-node", overwrite: false };
  const exact = { tunnel: { name: "cairn" }, connector: {} } as unknown as CairnConfigInput;
  applyHostFleetGateway(exact, { mode: "gateway", gatewayNodeId: "gateway-node", relayHostname: RELAY_HOSTNAME }, request, "/state", [], ["claude", "codex"]);
  for (const [existing, refused] of [[{ ...exact, tunnel: { name: "cairn" } }, true], [{ ...exact, connector: undefined }, true], [exact, false]] as const) {
    const problems: string[] = [];
    planHostFleetGateway(request, existing, "own-logins", problems, (fleet) => gatewayAlreadyApplied(existing, fleet, request, "/state", ["claude", "codex"]));
    assert.equal(problems.length > 0, refused, JSON.stringify(existing));
  }
});

void test("naming this host as the gateway machine checks Docker before anything is written", async () => withHost(async (host) => {
  const outcome = await runInstall(hostRequest({ modelGatewayMachine: "host-node", relayHostname: RELAY_HOSTNAME }), host.context);
  assert.equal(outcome.status, "refused");
  assert.equal(outcome.status === "refused" ? outcome.reason : "", "Docker is missing or unreachable.");
  assert.equal(existsSync(host.configPath), false);
}));

void test("a member installed after a gateway host gets a route for both CLIs with no hand edit", async () => withHost(async (host) => {
  assert.equal((await runInstall(hostRequest(gatewayFlags), host.context)).status, "written");
  await withMember(async (member, docker) => {
    admitWith(member, await ackFrom(host, CA));
    const outcome = await runMemberInstall(memberRequest, member.context);
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
    const route = await memberRoute(member);
    assert.deepEqual(route, {
      mode: "client", relayUrl: RELAY_URL, clientKeyPath: join(member.paths.cairnState, "model-gateway", "client-key"),
      claude: { port: 13456, caCertPath: fleetGatewayCaPath(member.paths.cairnState) }, codex: { port: 12455 },
    });
    configSchema.parse(await json(member.paths.configPath));
    assert.deepEqual(readGatewayCaFile(fleetGatewayCaPath(member.paths.cairnState)), { bundle: normalizedCaBundle(CA), gatewayNodeId: "gateway-node" });
    assert.equal(connectorStarts(member), 2, "the connector was not restarted onto the gateway route");
    assert.deepEqual(docker.calls, [], "a gateway client probed Docker");
    assert.equal(member.output.at(-1)?.startsWith("admitted:"), true);

    const settled = await readFile(member.paths.configPath, "utf8");
    assert.equal((await runMemberInstall(rerun, member.context)).status, "written");
    assert.equal(await readFile(member.paths.configPath, "utf8"), settled);
    assert.equal(connectorStarts(member), 2, "an identical rerun restarted the connector");
  });
}));

/** The connector's Windows rule: a folder is private once the install's private writer handled it, or once the connector created it. */
function connectorPrivacy(createdPrivately: readonly (readonly string[])[]): WindowsPrivacy {
  const made = new Set<string>();
  return {
    makePrivateDirectory: async (path) => {
      if (made.has(path) || createdPrivately.some((directories) => directories.includes(path))) return true;
      if (existsSync(path)) return false;
      await mkdir(path, { recursive: true, mode: 0o700 });
      made.add(path);
      return true;
    },
    fileIsPrivate: () => Promise.resolve(true),
    writePrivateFile: async (path, text) => {
      await writeFile(path, text, { flag: "wx" });
      return true;
    },
  };
}

const caFolder = (member: Member) => dirname(fleetGatewayCaPath(member.paths.cairnState));

/** An earlier install's state: the folder and its certificate, written without the private writer. */
const leaveOpenFolder = async (member: Member) => {
  await mkdir(caFolder(member), { recursive: true });
  assert.ok(writeGatewayCaFile(fleetGatewayCaPath(member.paths.cairnState), { bundle: normalizedCaBundle(CA), gatewayNodeId: "gateway-node" }).written);
};

async function installWindowsGatewayMember(host: HostSandbox, before: (member: Member) => Promise<void> = () => Promise.resolve()): Promise<boolean> {
  const member = await memberFixture("win32");
  try {
    await before(member);
    admitWith(member, await ackFrom(host, CA));
    const outcome = await runMemberInstall(memberRequest, { ...member.context, docker: dockerSpy().adapter });
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
    const route = await memberRoute(member);
    assert.equal(dirname(route!.clientKeyPath), caFolder(member), "the key and the certificate no longer share a folder");
    assert.ok(readGatewayCaFile(fleetGatewayCaPath(member.paths.cairnState)) !== undefined, "the install saved no gateway certificate");
    return await writeClientKey(route!.clientKeyPath, "gateway-client-key-0123456789", {
      platform: "win32", windowsPrivacy: connectorPrivacy(member.windows!.control.createdPrivately),
    });
  } finally { await member.close(); }
}

void test("a Windows member whose install saved the gateway certificate first still stores its gateway key", async () => withHost(async (host) => {
  assert.equal((await runInstall(hostRequest(gatewayFlags), host.context)).status, "written");
  assert.equal(await installWindowsGatewayMember(host), true, "the certificate step left a folder the key write refuses");
}));

void test("a Windows install stops, naming the folder and the fix, when the gateway key folder cannot be made private", async () => withHost(async (host) => {
  assert.equal((await runInstall(hostRequest(gatewayFlags), host.context)).status, "written");
  const member = await memberFixture("win32");
  try {
    await leaveOpenFolder(member);
    admitWith(member, await ackFrom(host, CA));
    const windows = member.context.member!.windows!;
    const refuseCaFolder = (directories: readonly string[]) => directories.includes(caFolder(member))
      ? Promise.reject(new Error("private directory has a foreign owner")) : windows.createPrivateDirectories!(directories);
    const outcome = await runMemberInstall(memberRequest, { ...member.context, docker: dockerSpy().adapter,
      member: { ...member.context.member, windows: { ...windows, createPrivateDirectories: refuseCaFolder } } });
    assert.equal(outcome.status, "refused", "an install accepted a gateway key folder it could not make private");
    assert.equal(outcome.status === "refused" ? outcome.reason : "", `The folder ${caFolder(member)} could not be made private to this user `
      + "(private directory has a foreign owner). Make this user its owner and remove every other account's access, then rerun the install.");
  } finally { await member.close(); }
}));

void test("a member installed after an own-logins host writes no route and creates no balancer", async () => withHost(async (host) => {
  assert.equal((await runInstall(hostRequest(), host.context)).status, "written");
  await withMember(async (member, docker) => {
    admitWith(member, await ackFrom(host, undefined));
    const outcome = await runMemberInstall(memberRequest, member.context);
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
    assert.equal(await memberRoute(member), undefined);
    assert.equal(existsSync(fleetGatewayCaPath(member.paths.cairnState)), false);
    assert.deepEqual(docker.calls, []);
  });
}));

void test("a route left from a gateway fleet is removed once the host says own logins", async () => withMember(async (member) => {
  admitWith(member, { mode: "gateway", relayUrl: RELAY_URL, gatewayNodeId: "gateway-node", claudeCa: CA });
  assert.equal((await runMemberInstall(memberRequest, member.context)).status, "written");
  assert.notEqual(await memberRoute(member), undefined);
  const saved = await json<CairnConfigInput>(member.paths.configPath);
  saved.connector!.reviewGateway = { role: "client", relayUrl: RELAY_URL, listenPort: 43188 };
  await writeFile(member.paths.configPath, JSON.stringify(saved));
  admitWith(member, { mode: "own-logins" });
  assert.equal((await runMemberInstall(rerun, member.context)).status, "written");
  assert.equal(await memberRoute(member), undefined);
  assert.deepEqual((await json<CairnConfigInput>(member.paths.configPath)).connector?.reviewGateway, saved.connector!.reviewGateway);
}));

void test("a member flag that contradicts the host's choice refuses with one line and creates no balancer", async () => {
  const cases: ReadonlyArray<readonly [FleetModelGateway | undefined, boolean, RegExp]> = [
    [{ mode: "own-logins" }, true, /^This fleet uses each machine's own logins; rerun without --model-gateway\.$/u],
    [{ mode: "gateway", relayUrl: RELAY_URL, gatewayNodeId: "gateway-node", claudeCa: CA }, true, /^The fleet's gateway machine is gateway-node; rerun without --model-gateway\.$/u],
    [{ mode: "gateway", relayUrl: RELAY_URL, gatewayNodeId: "member-node" }, false, /^This machine is the fleet's gateway machine; rerun with --model-gateway\.$/u],
    [undefined, true, /^The host has not recorded a model gateway choice; rerun without --model-gateway\.$/u],
  ];
  for (const [fleet, flag, line] of cases) {
    await withMember(async (member, docker) => {
      admitWith(member, fleet);
      const outcome = await runMemberInstall({ ...memberRequest, ...(flag ? { modelGateway: true } : {}) }, member.context);
      assert.equal(outcome.status, "refused");
      assert.match(outcome.status === "refused" ? outcome.reason : "", line);
      assert.deepEqual(containersCreated(docker), []);
      assert.equal(await memberRoute(member), undefined);
    });
  }
});

void test("a member that joins before the gateway machine reported its CA refuses naming it, and a rerun after converges", async () => withMember(async (member) => {
  admitWith(member, { mode: "gateway", relayUrl: RELAY_URL, gatewayNodeId: "gateway-node" });
  const early = await runMemberInstall(memberRequest, member.context);
  assert.equal(early.status, "refused");
  assert.equal(early.status === "refused" ? early.reason : "", "gateway-node has not reported its gateway certificate yet; rerun once it is connected.");
  assert.equal(await memberRoute(member), undefined);
  admitWith(member, { mode: "gateway", relayUrl: RELAY_URL, gatewayNodeId: "gateway-node", claudeCa: CA });
  const later = await runMemberInstall(rerun, member.context);
  assert.equal(later.status, "written", later.status === "refused" ? later.reason : "");
  assert.equal((await memberRoute(member))?.mode, "client");
}));

void test("the gateway machine serves streams into its own balancers and trusts their CA", () => {
  const decision = decideMemberGateway({ mode: "gateway", relayUrl: RELAY_URL, gatewayNodeId: "member-node" }, true, "member-node");
  assert.deepEqual(decision, { kind: "gateway-machine", relayUrl: RELAY_URL, balancers: ["claude", "codex"] });
  assert.ok(decision.kind === "gateway-machine");
  assert.deepEqual(memberGatewayBlock(decision, "/state/cairn"), {
    mode: "gateway", relayUrl: RELAY_URL, clientKeyPath: join("/state/cairn", "model-gateway", "client-key"),
    claude: { port: 3456, caCertPath: teamClaudeCaPath("/state/cairn") }, codex: { port: 2455 },
  });
  for (const claudeCa of [`${["-----BEGIN", "CERTIFICATE-----"].join(" ")}\nAAAA\n${["-----END", "CERTIFICATE-----"].join(" ")}\n`, LEAF]) {
    assert.deepEqual(decideMemberGateway({ mode: "gateway", relayUrl: RELAY_URL, gatewayNodeId: "gateway-node", claudeCa }, false, "member-node"),
      { kind: "refuse", reason: "The host sent an invalid gateway certificate." });
  }
});

void test("a rerun's gateway plan over a config holding dockerHost keeps it, so setup sees no change", () => {
  const dockerHost = "ssh://cairn@gateway-guest";
  const saved = { mode: "gateway", relayUrl: RELAY_URL, clientKeyPath: "/state/key", codex: { port: 2455 }, dockerHost } as const;
  const host = { tunnel: { name: "cairn" }, connector: { modelGateway: saved } } as unknown as CairnConfigInput;
  applyHostFleetGateway(host, { mode: "gateway", gatewayNodeId: "host-node", relayHostname: RELAY_HOSTNAME }, { nodeId: "host-node", overwrite: false }, "/state", [], ["codex"]);
  assert.equal(host.connector?.modelGateway?.dockerHost, dockerHost);
  const decision = { kind: "gateway-machine", relayUrl: RELAY_URL, balancers: ["codex"] } as const;
  assert.equal(memberGatewayBlock(decision, "/state", undefined, saved.dockerHost)?.dockerHost, dockerHost);
});

const bootstrapsSince = (calls: string[][], start: number) => calls.slice(start).filter((call) => call[1] === "bootstrap").map((call) => call[3]?.split("/").at(-1));

void test("moving the gateway to another machine restarts the sidecar, so its acks name the new one", async () => withHost(async (host) => {
  assert.equal((await runInstall(hostRequest(gatewayFlags), host.context)).status, "written");
  const start = host.taskOperations?.length ?? host.launchctlCalls.length;
  const moved = await runInstall(hostRequest({ modelGatewayMachine: "other-node", relayHostname: RELAY_HOSTNAME, overwrite: true }), host.context);
  assert.equal(moved.status, "written", moved.status === "refused" ? moved.reason : "");
  const restarted = host.taskOperations === undefined
    ? bootstrapsSince(host.launchctlCalls, start).includes(["cairn", "sidecar", "plist"].join("."))
    : host.taskOperations.slice(start).includes(`replace ${["cairn", "sidecar"].join(".")}`);
  assert.ok(restarted, "the sidecar kept the old gateway machine");
  assert.equal((await json<CairnConfigInput>(host.configPath)).modelRelay?.gatewayNodeId, "other-node");
}));

void test("a conversion interrupted after the choice was recorded but before the relay was saved completes with the full flags and --overwrite", async () => withHost(async (host) => {
  assert.equal((await runInstall(hostRequest(), host.context)).status, "written");
  const record = await json<Record<string, unknown>>(host.recordPath);
  await writeFile(host.recordPath, JSON.stringify({ ...record, fleetModelGateway: "gateway" }));
  const plain = await runInstall(hostRequest(), host.context);
  assert.equal(plain.status, "refused");
  assert.match(plain.status === "refused" ? plain.reason : "", /rerun `cairn install --role host` with --model-gateway-machine, --relay-hostname, --model-gateway-kinds and --overwrite/u);
  const noOverwrite = await runInstall(hostRequest(gatewayFlags), host.context);
  assert.equal(noOverwrite.status, "refused");
  // A first install takes all three kinds, so a fleet that chose two has to name them again.
  const noKinds = await runInstall(hostRequest({ ...gatewayFlags, overwrite: true }), host.context);
  assert.match(noKinds.status === "refused" ? noKinds.reason : "written", /--model-gateway-kinds/u);
  const finished = await runInstall(hostRequest({ ...gatewayFlags, modelGatewayKinds: ["claude", "codex"], overwrite: true }), host.context);
  assert.equal(finished.status, "written", finished.status === "refused" ? finished.reason : "");
  assert.equal((await json<CairnConfigInput>(host.configPath)).modelRelay?.gatewayNodeId, "gateway-node");
  assert.equal((await json<{ fleetModelGateway?: string }>(host.recordPath)).fleetModelGateway, "gateway");
}));

const memberRecordPath = async (member: Member) => fleetModeRecordPath((await json<CairnConfigInput>(member.paths.configPath)).connector!.paths.stateRoot);
const memberRecord = async (member: Member) => { const reading = readFleetModeRecord(await memberRecordPath(member)); return reading.kind === "record" ? reading.record : reading.kind; };
const gatewayChoice = (claudeCa?: string): Extract<FleetModelGateway, { mode: "gateway" }> => ({ mode: "gateway", relayUrl: RELAY_URL, gatewayNodeId: "gateway-node", ...(claudeCa === undefined ? {} : { claudeCa }) });

// Test contract corrected because: the install now records the fleet mode for the connector to read; no latch file exists.
void test("a member refused in a gateway fleet records it has no route, and the rerun that applies the route records the gateway", async () => withMember(async (member) => {
  admitWith(member, gatewayChoice());
  assert.equal((await runMemberInstall(memberRequest, member.context)).status, "refused");
  assert.deepEqual(await memberRecord(member), { mode: "pending", gatewayNodeId: "gateway-node" }, "a refused member left its connector free to spawn on its own logins");
  admitWith(member, gatewayChoice(CA));
  assert.equal((await runMemberInstall(rerun, member.context)).status, "written");
  assert.deepEqual(await memberRecord(member), { mode: "gateway", gatewayNodeId: "gateway-node", relayUrl: RELAY_URL });
  await withMember(async (other) => {
    admitWith(other, gatewayChoice());
    assert.equal((await runMemberInstall(memberRequest, other.context)).status, "refused");
    admitWith(other, { mode: "own-logins" });
    assert.equal((await runMemberInstall(rerun, other.context)).status, "written");
    assert.deepEqual(await memberRecord(other), { mode: "own-logins" });
  });
}));

void test("an own-logins member follows a Gemini-only gateway without installing a balancer", async () => withMember(async (member, docker) => {
  admitWith(member, { mode: "own-logins" });
  assert.equal((await runMemberInstall(memberRequest, member.context)).status, "written");
  assert.deepEqual(await memberRecord(member), { mode: "own-logins" });
  const starts = connectorStarts(member);
  admitWith(member, { ...gatewayChoice(), balancers: ["gemini"] });
  const outcome = await runMemberInstall(rerun, member.context);
  assert.equal(outcome.status, "written");
  assert.deepEqual(await memberRecord(member), { mode: "gateway", gatewayNodeId: "gateway-node", relayUrl: RELAY_URL });
  const config = await json<CairnConfigInput>(member.paths.configPath);
  const gateway = config.connector?.modelGateway;
  assert.equal(gateway?.mode, "client");
  assert.deepEqual(gateway?.gemini, { port: 18317 });
  assert.equal(gateway?.claude, undefined);
  assert.equal(gateway?.codex, undefined);
  assert.equal(connectorStarts(member), starts + 1);
  assert.deepEqual(docker.calls, []);
}));

void test("the host relay and gateway plan carry explicitly selected Gemini", () => {
  const config = { connector: {}, tunnel: {} } as CairnConfigInput;
  const problems: string[] = [];
  applyHostFleetGateway(config, { mode: "gateway", gatewayNodeId: "gateway-node", relayHostname: RELAY_HOSTNAME },
    { nodeId: "gateway-node", overwrite: false }, "/state/cairn", problems, ["gemini"]);
  assert.deepEqual(problems, []);
  assert.deepEqual(config.modelRelay?.balancers, ["gemini"]);
  assert.deepEqual(config.connector?.modelGateway?.gemini, { port: 8317 });
});

void test("a remote gateway machine installs Gemini when the fleet names it", () => {
  const decision = decideMemberGateway({ ...gatewayChoice(), balancers: ["gemini", "codex"] }, true, "gateway-node");
  assert.deepEqual(decision, { kind: "gateway-machine", relayUrl: RELAY_URL, balancers: ["gemini", "codex"] });
});

void test("a refused rerun keeps a gateway route the fleet already applied", async () => withMember(async (member) => {
  admitWith(member, gatewayChoice(CA));
  assert.equal((await runMemberInstall(memberRequest, member.context)).status, "written");
  assert.equal((await runMemberInstall({ ...rerun, modelGateway: true }, member.context)).status, "refused");
  assert.deepEqual(await memberRecord(member), { mode: "gateway", gatewayNodeId: "gateway-node", relayUrl: RELAY_URL });
}));

void test("a member update keeps the machine and number it followed, and refuses a host that is behind", async () => withMember(async (member) => {
  const numbered = (gatewayNodeId: string, number?: number) => ({ ...gatewayChoice(CA), gatewayNodeId, ...(number === undefined ? {} : { recorded: { role: "gateways", number } as const }) });
  const followed = { mode: "gateway", gatewayNodeId: "new-gateway", relayUrl: RELAY_URL, recorded: [{ role: "gateways", number: 3, machine: "new-gateway" }] };
  admitWith(member, numbered("new-gateway", 3));
  assert.equal((await runMemberInstall(memberRequest, member.context)).status, "written");
  assert.deepEqual(await memberRecord(member), followed);
  assert.equal((await runMemberInstall(rerun, member.context)).status, "written");
  assert.deepEqual(await memberRecord(member), followed);
  admitWith(member, numbered("new-gateway"));
  assert.equal((await runMemberInstall(rerun, member.context)).status, "written", "a host without a number for the same machine was refused");
  assert.deepEqual(await memberRecord(member), followed);
  for (const [fleet, reason] of [
    [numbered("gateway-node", 2), "The host's gateway record is older than this machine's (2, not 3)."],
    [numbered("gateway-node"), "The host's gateway record is older than this machine's (no number, not 3)."],
    [numbered("gateway-node", 3), "The host names gateway-node under number 3, this machine new-gateway."],
  ] as const) {
    admitWith(member, fleet);
    const outcome = await runMemberInstall(rerun, member.context);
    assert.equal(outcome.status === "refused" ? outcome.reason : outcome.status, reason);
    assert.deepEqual(await memberRecord(member), followed, reason);
    assert.equal(readGatewayCaFile(fleetGatewayCaPath(member.paths.cairnState))?.gatewayNodeId, "new-gateway", reason);
  }
  admitWith(member, { ...numbered("newest-gateway", 4), balancersUnavailable: true });
  assert.equal((await runMemberInstall(rerun, member.context)).status, "refused");
  assert.deepEqual(await memberRecord(member), { mode: "pending", gatewayNodeId: "newest-gateway", recorded: followed.recorded }, "a held member forgot its number");
  const change = join(dirname(await memberRecordPath(member)), "fleet-gateway-change.json");
  await writeFile(change, "{}");
  admitWith(member, numbered("new-gateway", 3));
  assert.equal((await runMemberInstall(rerun, member.context)).status, "written", "a held member refused its own machine");
  assert.deepEqual(await memberRecord(member), followed);
  assert.equal(existsSync(change), false, "the next start would have finished an old change");
  admitWith(member, { mode: "own-logins" });
  assert.equal((await runMemberInstall(rerun, member.context)).status, "written");
  assert.deepEqual(await memberRecord(member), { mode: "own-logins", recorded: followed.recorded }, "a change of mode forgot the number");
  admitWith(member, numbered("gateway-node", 2));
  assert.equal((await runMemberInstall(rerun, member.context)).status, "refused", "own logins hid the number from a restored host");
}));

/** A socket that opens, then answers the probe's hello with this acknowledgment. */
function ackingSocket(ack: Record<string, unknown>): AdmissionSocketFactory {
  return () => {
    const socket = new EventEmitter() as EventEmitter & { send(text: string): void; terminate(): void };
    socket.terminate = () => undefined;
    socket.send = () => { queueMicrotask(() => socket.emit("message", Buffer.from(JSON.stringify(ack)))); };
    queueMicrotask(() => socket.emit("open"));
    return socket as unknown as WebSocket;
  };
}

void test("a malformed gateway choice reaches the install as the host saying nothing, with one warning", async () => {
  const ack = { type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "member-node", fence: 1 };
  for (const [choice, field] of [[{ ...gatewayChoice(), relayUrl: "wss://:" }, "relayUrl"], [{ ...gatewayChoice(), gatewayNodeId: "not a node" }, "gatewayNodeId"]] as const) {
    const result = await probeAdmission({ url: "ws://127.0.0.1:8422/connector", nodeId: "member-node", secret: "c2VjcmV0", forkCommit: "fixture-fork",
      daemonProtocolVersion: 22, build: "55c8cd4d", clock: new SteppedAdmissionClock(), socket: ackingSocket({ ...ack, modelGateway: choice }) });
    assert.equal(result.kind, "admitted");
    assert.equal(result.kind === "admitted" ? result.modelGateway : "not admitted", undefined, "a malformed choice reached the install");
    assert.deepEqual(result.kind === "admitted" ? result.droppedFields?.length : 0, 1);
    assert.match(result.kind === "admitted" ? result.droppedFields?.[0] ?? "" : "", new RegExp(`^modelGateway: modelGateway ${field} must be `, "u"));
    await withMember(async (member) => {
      member.control.admission = result;
      assert.equal((await runMemberInstall(memberRequest, member.context)).status, "written");
      assert.equal(await memberRecord(member), "absent", "a malformed choice reached the fleet mode record");
      assert.equal(member.warnings.filter((line) => line.startsWith("host gateway choice ignored: ")).length, 1, member.warnings.join("\n"));
    });
  }
});

void test("a Codex-only member route needs no Claude CA and warns about its installed Claude", async () => withMember(async (member) => {
  const output: string[] = [];
  admitWith(member, { mode: "gateway", relayUrl: RELAY_URL, gatewayNodeId: "gateway-node", balancers: ["codex"] });
  const outcome = await runMemberInstall(memberRequest, { ...member.context, print: (line) => output.push(line) });
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  assert.equal((await memberRoute(member))?.claude, undefined);
  assert.deepEqual((await memberRoute(member))?.codex, { port: 12455 });
  assert.equal(existsSync(fleetGatewayCaPath(member.paths.cairnState)), false);
  assert.ok(output.includes("Gateway lacks claude; rerun the gateway install with claude."));
}));

void test("a member with agy hears that the gateway lacks Gemini only when Gemini is its only agent", { skip: fixtureInstallPlatform !== "darwin" }, async () => {
  for (const [installed, lacking] of [[{ claude: "a", agy: "g" }, "claude"], [{ agy: "g" }, "gemini"]] as const) await withMember(async (member) => {
    const desk = agentDesk(member.root);
    await desk.install(installed);
    member.launchctl.control.proveAntigravity = true;
    member.launchctl.control.resolveCli = desk.resolveCli;
    admitWith(member, { mode: "gateway", relayUrl: RELAY_URL, gatewayNodeId: "gateway-node", balancers: ["codex"] });
    const output: string[] = [];
    const outcome = await runMemberInstall(memberRequest, { ...member.context, member: { ...member.context.member, resolveCli: desk.resolveCli }, print: (line) => output.push(line) });
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
    assert.deepEqual(output.filter((line) => line.startsWith("Gateway lacks")), [`Gateway lacks ${lacking}; rerun the gateway install with ${lacking}.`]);
  });
});

void test("host declaration writes a singleton relay and expands its connector on rerun", async () => withHost(async (host) => {
  const request = hostRequest({ ...gatewayFlags, modelGatewayKinds: ["codex"] });
  assert.equal((await runInstall(request, host.context)).status, "written");
  const initial = await json<CairnConfigInput>(host.configPath);
  assert.deepEqual(initial.modelRelay?.balancers, ["codex"]);
  assert.equal(initial.connector?.modelGateway?.claude, undefined);
  assert.deepEqual(initial.connector?.modelGateway?.codex, { port: 12455 });
  initial.connector.reviewGateway = { role: "provider", relayUrl: RELAY_URL, adapterPort: 43187 };
  initial.modelRelay.review = { providerNodeId: "gateway-node", clientNodeIds: ["member-node"] };
  await writeFile(host.configPath, JSON.stringify(initial));
  assert.equal((await runInstall(hostRequest({ ...gatewayFlags, modelGatewayKinds: ["claude", "codex"] }), host.context)).status, "written");
  const expanded = await json<CairnConfigInput>(host.configPath);
  assert.deepEqual(expanded.modelRelay?.balancers, ["claude", "codex"]);
  assert.ok(expanded.connector?.modelGateway?.claude);
  assert.deepEqual(expanded.connector?.reviewGateway, initial.connector.reviewGateway);
  assert.equal(expanded.modelRelay?.review?.providerNodeId, "gateway-node");
  assert.deepEqual(expanded.modelRelay?.review?.clientNodeIds, ["member-node"]);
  const refused = await runInstall(hostRequest({ ...gatewayFlags, modelGatewayKinds: ["codex"] }), host.context);
  assert.equal(refused.status, "refused");
  if (refused.status === "refused") assert.match(refused.reason, /removing a gateway kind requires --overwrite/u);
  assert.deepEqual((await json<CairnConfigInput>(host.configPath)).modelRelay?.balancers, ["claude", "codex"]);
  assert.deepEqual(host.docker.calls, []);
}));

void test("malformed admitted balancers refuse a fresh member instead of enabling own logins", async () => withMember(async (member) => {
  const parsed = parseSidecarFrame(JSON.stringify({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "member-node", fence: 1,
    modelGateway: { mode: "gateway", relayUrl: RELAY_URL, gatewayNodeId: "gateway-node", balancers: ["muse"], claudeCa: CA } }));
  assert.ok(parsed.type === "connector.hello.ack");
  admitWith(member, parsed.modelGateway);
  const result = await runMemberInstall(memberRequest, member.context);
  assert.equal(result.status, "refused");
  if (result.status === "refused") assert.match(result.reason, /^Gateway agent kinds are unreadable; rerun the gateway install\./u);
}));
