import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST, configSchema, type CairnConfigInput } from "@cairn/contract/config";
import { buildHostInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { createLaunchdServiceManager, createSystemdUserServiceManager, createWindowsTaskServiceManager, headlessHerdrServiceSpec, packagedTaskHost, serviceName, type AgentCliResolver, type ServiceDefinition,
  type ServiceManager, type ServiceSpec, type ToolRun } from "@cairn/host-service";
import { notificationHostService, requiredHostServices } from "../src/host-install-services.ts";
import { digest, planService } from "../src/host-install-record.ts";
import { installPhases } from "../src/install-progress.ts";
import { planMemberServices } from "../src/member-install-services.ts";
import { windowsHostConfig } from "../src/windows-host-config.ts";
import { fixtureCliResolver, fixtureNodeProgram, prepareHostFixture } from "./host-install-fixture.mts";
import { memberFixture, memberRequest } from "./member-install-fixture.mts";
import { runHostInstall, runMemberInstall } from "./support/isolated-install-commands.mts";

type Fixture = Awaited<ReturnType<typeof memberFixture>>;

/** Each long-running service that runs checkout code, by service-name suffix, and the package whose build it runs. */
const RELEASE_PACKAGES: ReadonlyMap<string, Readonly<{ directory: string; name: string; bin?: string }>> = new Map([
  ["sidecar", { directory: "sidecar", name: "@cairn/sidecar", bin: "cairn-sidecar" }],
  ["connector", { directory: "connector", name: "@cairn/connector" }],
  ["relay", { directory: "model-relay", name: "@cairn/model-relay" }],
  ["notify", { directory: "notify", name: "@cairn/notify" }],
]);

/** Long-running services left out of the release check, written out so a new service cannot slip past it. */
const EXCLUDED = new Set(["herdr", "tunnel"]);

const domain = ["example", "test"].join(".");
const hostRequest = { role: "host" as const, nodeId: "host-node", overwrite: false,
  browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`,
  corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`, reviewResearchHost: "research-node" };

async function writeRelease(root: string, entry: Readonly<{ directory: string; name: string; bin?: string }>, text: string): Promise<void> {
  const packageRoot = join(root, "packages", entry.directory);
  await mkdir(join(packageRoot, "dist"), { recursive: true });
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: entry.name, ...(entry.bin === undefined ? {} : { bin: { [entry.bin]: "dist/bin.js" } }) }));
  await writeFile(join(packageRoot, "dist", "bin.js"), text);
}

function suffix(spec: ServiceSpec): string { return serviceName(spec.target).split(/[.-]/u).at(-1)!; }

async function hostDigests(fixture: Fixture, platform: "darwin" | "win32"): Promise<ReadonlyMap<string, Readonly<{ digest: string; spec: ServiceSpec }>>> {
  const input = buildHostInstallConfig({
    nodeId: memberRequest.nodeId!, browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`,
    tunnelName: "cairn", reviewResearchHostNodeId: "research-node", environment: fixture.context.environment,
    repositoryRoot: fixture.context.repositoryRoot, nodeProgram: fixtureNodeProgram, connectorLabel: "cairn.connector",
  }) as CairnConfigInput & Record<string, unknown>;
  input.modelRelay = { bindHost: "127.0.0.1", port: 8424, gatewayNodeId: "gateway-node" };
  input.notifications = { hostNodeId: memberRequest.nodeId, bindHost: "127.0.0.1", port: 8791,
    ntfy: { serverUrl: `https://ntfy.${domain}`, topic: "glasses", token: "a".repeat(64) },
    sources: { email: "b".repeat(64) }, stateDirectory: join(fixture.root, "notifications") };
  const config = configSchema.parse(input);
  const text = JSON.stringify(input);
  const problems: string[] = [];
  const paths = resolveHostInstallPaths(fixture.context.environment, memberRequest.nodeId!);
  const context = { ...fixture.context, platform, nodeProgram: fixtureNodeProgram, resolveCli: fixtureCliResolver, servicePrefix: "cairn." };
  const services = [...await requiredHostServices(config, text, { text: "tunnel bytes", program: "cloudflared" }, paths, context, "herdr", problems, { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null })];
  const notify = notificationHostService(config, text, paths, context);
  if (notify !== undefined) services.push(notify);
  assert.deepEqual(problems, []);
  return new Map(services.map((service) => [suffix(service.spec), service]));
}

async function memberDigests(fixture: Fixture): Promise<ReadonlyMap<string, Readonly<{ digest: string; spec: ServiceSpec }>>> {
  const problems: string[] = [];
  const input = buildHostInstallConfig({
    nodeId: memberRequest.nodeId!, browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`,
    tunnelName: "cairn", reviewResearchHostNodeId: "research-node", environment: fixture.context.environment,
    repositoryRoot: fixture.context.repositoryRoot, nodeProgram: fixtureNodeProgram, connectorLabel: "cairn.connector",
  });
  const plans = await planMemberServices(input, fixture.paths,
    { ...fixture.context, nodeProgram: fixtureNodeProgram, resolveCli: fixtureCliResolver, servicePrefix: "cairn.", manager: fixture.launchctl.manager }, fixture.launchctl.manager,
    { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null }, "/opt/herdr/herdr", false, problems);
  assert.deepEqual(problems, []);
  return new Map(plans.map((plan) => [suffix(plan.spec), { digest: plan.digest, spec: plan.spec }]));
}

/**
 * The guard: every long-running service a plan holds, except the written-out exclusions, changes its
 * digest when its own package's build changes, and only then; a code-only upgrade then restarts it.
 */
async function assertReleaseDigests(fixture: Fixture, read: () => Promise<ReadonlyMap<string, Readonly<{ digest: string; spec: ServiceSpec }>>>): Promise<void> {
  for (const entry of RELEASE_PACKAGES.values()) await writeRelease(fixture.context.repositoryRoot, entry, `${entry.directory} build 1\n`);
  let previous = await read();
  const checked = [...previous].filter(([name, service]) => service.spec.run.kind === "always" && !EXCLUDED.has(name));
  assert.ok(checked.length > 0, "no long-running service was planned");
  for (const [name] of checked) assert.ok(RELEASE_PACKAGES.has(name), `${name} runs without a release digest check`);
  for (const [name] of checked) {
    const release = RELEASE_PACKAGES.get(name)!;
    await writeRelease(fixture.context.repositoryRoot, release, `${release.directory} build 2\n`);
    const after = await read();
    for (const [other, service] of previous) {
      assert.equal(after.get(other)!.digest !== service.digest, other === name, `${other} after a code-only change to ${release.directory}`);
    }
    previous = after;
  }
}

for (const platform of ["darwin", "win32"] as const) void test(`every host service that runs checkout code restarts on a code-only upgrade (${platform})`, async () => {
  const fixture = await memberFixture("darwin");
  try { await assertReleaseDigests(fixture, () => hostDigests(fixture, platform)); } finally { await fixture.close(); }
});

void test("every member service that runs checkout code restarts on a code-only upgrade", async () => {
  const fixture = await memberFixture("darwin");
  try { await assertReleaseDigests(fixture, () => memberDigests(fixture)); } finally { await fixture.close(); }
});

for (const role of ["member", "host"] as const) void test(`a ${role} rerun after a connector-only upgrade restarts the connector and nothing else`, async () => {
  const fixture = await memberFixture();
  try {
    fixture.control.admission = { kind: "admitted", nodeId: "member-node" };
    const lines: string[] = [];
    const base = role === "member" ? fixture.context : (await prepareHostFixture({ ...fixture.context, host: { keyRunner: fixture.keyRunner, windowsKeyCheck: () => Promise.resolve(undefined) } })).context;
    const context = { ...base, progress: { write: (text: string) => lines.push(text), isTerminal: false } };
    const install = (first: boolean) => role === "member" ? runMemberInstall(first ? memberRequest : { role: "member", overwrite: false }, context) : runHostInstall(hostRequest, context);
    const first = await install(true);
    assert.equal(first.status, "written", first.status === "refused" ? first.reason : "");
    lines.length = 0;
    const unchanged = await install(false);
    assert.equal(unchanged.status, "written", unchanged.status === "refused" ? unchanged.reason : "");
    assert.deepEqual(lines.filter((line) => line.startsWith("cairn: restarting ")), [], "a rerun with nothing changed restarts nothing");
    await writeFile(join(fixture.context.repositoryRoot, "packages", "connector", "dist", "bin.js"), "connector build 2\n");
    lines.length = 0;
    const upgraded = await install(false);
    assert.equal(upgraded.status, "written", upgraded.status === "refused" ? upgraded.reason : "");
    assert.deepEqual(lines.filter((line) => line.startsWith("cairn: restarting ")), ["cairn: restarting connector\n"]);
  } finally { await fixture.close(); }
});

void test("a host install reads the release once for all services and times the planning of each", async () => {
  const fixture = await memberFixture();
  try {
    const lines: string[] = [], timings: string[] = [];
    const { context } = await prepareHostFixture({ ...fixture.context, host: { keyRunner: fixture.keyRunner, windowsKeyCheck: () => Promise.resolve(undefined) } });
    const host = { ...context.host };
    delete host.releaseDigest;
    const install = () => runHostInstall(hostRequest, { ...context, host, progress: { write: (text) => lines.push(text), isTerminal: false },
      phases: installPhases("install", (line) => timings.push(line.replace(/^.* install /u, ""))) });
    const first = await install();
    assert.equal(first.status, "written", first.status === "refused" ? first.reason : "");
    await writeFile(join(fixture.context.repositoryRoot, "packages", "connector", "dist", "bin.js"), "connector build 2\n");
    lines.length = 0;
    timings.length = 0;
    const upgraded = await install();
    assert.equal(upgraded.status, "written", upgraded.status === "refused" ? upgraded.reason : "");
    assert.deepEqual(lines.filter((line) => line.startsWith("cairn: restarting ")), ["cairn: restarting connector\n"]);
    assert.deepEqual(timings.filter((line) => /release[ -]files/u.test(line)).map((line) => line.replace(/ path=.*$/u, "")), ["release files", "checking release files"]);
    assert.deepEqual(timings.filter((line) => line.startsWith("planning ")).map((line) => line.replace(/^.*\./u, "")), ["sidecar", "herdr", "connector"]);
  } finally { await fixture.close(); }
});

void test("the release files' timing line names each service whose files could not be read", async () => {
  const fixture = await memberFixture();
  try {
    const timings: string[] = [];
    const { context } = await prepareHostFixture({ ...fixture.context, host: { keyRunner: fixture.keyRunner, windowsKeyCheck: () => Promise.resolve(undefined) } });
    const host = { ...context.host };
    delete host.releaseDigest;
    await rm(join(fixture.context.repositoryRoot, "packages", "mcp", "dist", "server.mjs"));
    const outcome = await runHostInstall(hostRequest, { ...context, host, phases: installPhases("install", (line) => timings.push(line)) });
    assert.equal(outcome.status, "refused");
    const line = timings.find((entry) => entry.includes(" release files path=")) ?? "";
    assert.match(line, / result=invalid unreadable=connector,/u);
  } finally { await fixture.close(); }
});

type Platform = "darwin" | "linux" | "win32";
const CONNECTOR_TASK = "cairn.connector";
const noTools = (): Promise<ToolRun> => Promise.reject(new Error("no tool call expected"));
const windowsCli: AgentCliResolver = (command) => Promise.resolve({ found: true, command, directory: "D:\\Profiles\\ops\\AppData\\Roaming\\npm" });
const WINDOWS_HOME = "D:\\Profiles\\ops";

/** Answers a Windows render's single PowerShell call with the sent task XML, standing in for Task Scheduler's normalization off Windows. */
async function echoTaskXml(_executable: string, argumentList: readonly string[]): Promise<ToolRun> {
  const script = (await readFile(argumentList.at(-1) ?? "", "utf8")).replace(/^\uFEFF/u, "");
  const definition = Buffer.from(/FromBase64String\('([^']+)'\)/u.exec(script)?.[1] ?? "", "base64").toString("utf8");
  return { exitCode: 0, stdout: `cairn-task-result:${JSON.stringify({ status: "rendered", definition })}\n`, stderr: "" };
}

/** The platform's real renderer, planning against a machine where no service is installed yet. */
function renderer(platform: Platform): ServiceManager {
  const manager = platform === "darwin"
    ? createLaunchdServiceManager({ platform, userId: 501, agentsDirectory: "/srv/ops/Library/LaunchAgents", resolveAgentCli: fixtureCliResolver, runTool: noTools })
    : platform === "linux"
      ? createSystemdUserServiceManager({ platform, userName: "ops", unitDirectory: "/srv/ops/.config/systemd/user", resolveAgentCli: fixtureCliResolver, runTool: noTools })
      : createWindowsTaskServiceManager({ platform, launcherDirectory: `${WINDOWS_HOME}\\AppData\\Local\\Cairn\\launchers`, resolveAgentCli: windowsCli, runTool: echoTaskXml, taskHost: packagedTaskHost() });
  return { ...manager, inspect: (target) => Promise.resolve({ status: "absent", name: serviceName(target) }) };
}

const programs = (platform: Platform) => platform === "win32"
  ? { node: "C:\\Program Files\\nodejs\\node.exe", herdr: `${WINDOWS_HOME}\\AppData\\Local\\Cairn\\tools\\herdr-0.9.5\\herdr.exe`, release: (name: string) => `C:\\srv\\${name}` }
  : { node: "/opt/node-v22.23.4/bin/node", herdr: "/opt/cairn/tools/herdr-0.9.5/herdr", release: (name: string) => `/srv/${name}` };

function windowsPaths<T extends Readonly<{ home: string; configHome: string; stateHome: string; logDirectory: string }>>(paths: T): T {
  return { ...paths, home: WINDOWS_HOME, configHome: `${WINDOWS_HOME}\\.config`, stateHome: `${WINDOWS_HOME}\\.local\\state`, logDirectory: `${WINDOWS_HOME}\\.local\\state\\cairn\\logs` };
}

type HerdrReading = Readonly<{ definitions: readonly ServiceDefinition[]; digest: string; problems: readonly string[] }>;

async function hostHerdr(fixture: Fixture, platform: Platform, releaseRoot: string): Promise<HerdrReading> {
  const { node, herdr } = programs(platform);
  const built = buildHostInstallConfig({ nodeId: "host-node", browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`, tunnelName: "cairn",
    reviewResearchHostNodeId: "research-node", environment: fixture.context.environment, repositoryRoot: releaseRoot, nodeProgram: node, connectorLabel: CONNECTOR_TASK });
  const paths = resolveHostInstallPaths(fixture.context.environment, "host-node");
  const input = platform === "win32" ? windowsHostConfig(built, paths.herdr, CONNECTOR_TASK) : built;
  const problems: string[] = [];
  const context = { ...fixture.context, platform, repositoryRoot: releaseRoot, nodeProgram: node, resolveCli: platform === "win32" ? windowsCli : fixtureCliResolver,
    servicePrefix: "cairn.", releaseDigest: () => `${releaseRoot} sidecar`, connectorDigest: () => `${releaseRoot} connector` };
  const services = await requiredHostServices(configSchema.parse(input), JSON.stringify(input), undefined, platform === "win32" ? windowsPaths(paths) : paths, context,
    herdr, problems, { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null });
  const service = services.find((entry) => serviceName(entry.spec.target).endsWith("herdr"))!;
  const rendered = await renderer(platform).render(service.spec);
  assert.equal(rendered.status, "rendered", JSON.stringify(rendered));
  return { definitions: rendered.status === "rendered" ? rendered.definitions : [], digest: service.digest, problems };
}

async function memberHerdr(fixture: Fixture, platform: Platform, releaseRoot: string): Promise<HerdrReading> {
  const { node, herdr } = programs(platform);
  const built = buildHostInstallConfig({ nodeId: memberRequest.nodeId!, browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`, tunnelName: "cairn",
    reviewResearchHostNodeId: "research-node", environment: fixture.context.environment, repositoryRoot: releaseRoot, nodeProgram: node, connectorLabel: CONNECTOR_TASK });
  const input = platform === "win32" ? windowsHostConfig(built, fixture.paths.herdr, CONNECTOR_TASK) : built;
  const manager = platform === "darwin" ? fixture.launchctl.manager : renderer(platform);
  const problems: string[] = [];
  const plans = await planMemberServices(input, platform === "win32" ? windowsPaths(fixture.paths) : fixture.paths, { ...fixture.context, platform, repositoryRoot: releaseRoot,
    nodeProgram: node, resolveCli: platform === "win32" ? windowsCli : fixtureCliResolver, servicePrefix: "cairn.", connectorDigest: () => `${releaseRoot} connector`, manager },
  manager, { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null }, herdr, false, problems);
  const plan = plans.find((entry) => serviceName(entry.spec.target).endsWith("herdr"))!;
  return { definitions: plan.definitions, digest: plan.digest, problems };
}

const HERDR_CELLS: readonly (readonly ["host" | "member", Platform])[] = [["host", "darwin"], ["host", "win32"], ["member", "darwin"], ["member", "linux"], ["member", "win32"]];

for (const [role, platform] of HERDR_CELLS) void test(`a ${role} Herdr definition and digest on ${platform} are identical across release folders and name neither`, async () => {
  const fixture = await memberFixture("darwin");
  try {
    const read = role === "host" ? hostHerdr : memberHerdr;
    const [first, second] = [programs(platform).release("release-a"), programs(platform).release("release-b")];
    const [before, after] = [await read(fixture, platform, first), await read(fixture, platform, second)];
    // Off Windows the echoed task XML lacks the principal fields Task Scheduler normalizes, so that check alone cannot pass here.
    for (const reading of [before, after]) assert.deepEqual(reading.problems.filter((problem) => !problem.startsWith("herdr-principal-refused:")), []);
    assert.deepEqual(after.definitions, before.definitions);
    assert.equal(after.digest, before.digest);
    assert.ok(before.definitions.length > 0);
    for (const { text } of [...before.definitions, ...after.definitions]) assert.ok(!text.includes(first) && !text.includes(second) && !text.includes("headless-herdr-start"), text);
    if (platform === "win32") assert.match(before.definitions.map(({ text }) => text).join("\n"), /^\$env:HERDR_SOCKET_PATH = '[^']+herdr\.sock'\r$/mu);
  } finally { await fixture.close(); }
});

void test("a running start-guard Herdr is replaced by the direct definition once, then skipped while healthy", async () => {
  const { node, herdr, release } = programs("darwin");
  const spec = headlessHerdrServiceSpec({ target: { kind: "launchd", label: "cairn.herdr" }, daemon: {}, herdrProgram: herdr, nodeDirectory: dirname(node),
    homeDirectory: "/srv/ops", logPath: "/srv/ops/herdr.log" });
  const guard: ServiceSpec = { target: spec.target, workingDirectory: spec.workingDirectory, environment: spec.environment, agentCommands: spec.agentCommands, logPath: "/srv/ops/herdr.log",
    program: node, arguments: [`${release("release-a")}/packages/host-service/dist/headless-herdr-start.js`, "--repository-root", release("release-a"), "--herdr", herdr], run: { kind: "always", restartThrottleSeconds: 300 } };
  const definitions = async (planned: ServiceSpec) => { const rendered = await renderer("darwin").render(planned); return rendered.status === "rendered" ? rendered.definitions : []; };
  const [legacy, current] = [await definitions(guard), await definitions(spec)];
  const operation = async (live: readonly ServiceDefinition[], appliedDigest: string) => {
    const problems: string[] = [];
    const manager = { ...renderer("darwin"), inspect: () => Promise.resolve({ status: "present" as const, name: "cairn.herdr", definitions: live, loaded: true, running: true }) };
    const record = { version: 1 as const, services: { "cairn.herdr": { target: spec.target, recorded: live, pending: null, adopted: false, appliedDigest } }, pendingRestarts: [], tunnelDigest: null };
    const plan = await planService(manager, spec, digest(JSON.stringify(spec)), record, false, problems);
    assert.deepEqual(problems, []);
    return plan?.operation;
  };
  assert.equal(await operation(legacy, digest(JSON.stringify(guard))), "replace");
  assert.equal(await operation(current, digest(JSON.stringify(spec))), "skip");
});
