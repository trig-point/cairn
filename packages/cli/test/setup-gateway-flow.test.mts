import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildHostInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { setupHostSteps, setupHostRequest } from "../src/setup-host.ts";
import { GATEWAY_IMAGE_DOWNLOAD_MILLISECONDS } from "../src/outside-command-limits.ts";
import type { GatewayKeyReading } from "../src/model-gateway-dashboard.ts";
import { SetupStepFailed } from "../src/setup-types.ts";
import type { KeyVerdict } from "@cairn/connector";
import { checkLocalGatewayKey } from "../src/setup-gateway-runtime.ts";
import { createSetupHostRuntime } from "../src/setup-host-runtime.ts";
import { createSetupMemberRuntime, type SetupMemberRuntime } from "../src/setup-member-runtime.ts";
import { setupMemberSteps } from "../src/setup-member.ts";
import type { InstallOutcome } from "../src/install-types.ts";
import { runSetupSteps, type SetupCheck } from "../src/setup-runner.ts";
import { writeInstallRecord } from "../src/host-install-record.ts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";

const answers: SetupAnswers = {
  version: 1, role: "host", nodeId: "host", agents: ["codex"], gatewayKinds: ["claude"],
  destination: { hostNodeId: "host", uplinkUrl: "wss://uplink.example.test/connector", reviewResearchHost: "host", corpusRepository: "git@github.com:tester/corpus.git", modelGatewayMachine: "host" },
  cloudflare: { domain: "example.test", browserHostname: "browser.example.test", uplinkHostname: "uplink.example.test", relayHostname: "relay.example.test", allowedEmail: "tester@example.test" },
};
const cloud = ["--tunnel-id", "00000000-0000-4000-8000-000000000001", "--tunnel-credentials-file", "/private/credentials.json", "--access-team-domain", "tester.cloudflareaccess.com", "--access-audience-tag", "a".repeat(64)];
const done: SetupCheck = { state: "done-and-ours" };
const signal = new AbortController().signal;
const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };

const gatewayRecord = (root: string) => ({ version: 1 as const, services: {}, pendingRestarts: [], tunnelDigest: null,
  modelGateway: { balancers: ["claude" as const], publicCaPath: join(root, "ca.pem"), resources: [{ kind: "volume" as const, name: "accounts", created: true }] } });
async function scratchContext(testContext: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "setup-gateway-flow-")); testContext.after(() => rm(root, { recursive: true, force: true }));
  return { docker: ABSENT_DOCKER, answers, environment: { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") }, platform: "darwin" as const, repositoryRoot: root };
}
const nobody = { human: () => assert.fail("asked a person"), terminal: () => assert.fail("used the terminal"), secret: () => assert.fail("asked for a secret") };

await test("CAI-6940 a host's setup from saved answers installs its gateway without a person, and a rerun only checks", options, async (testContext) => {
  const context = await scratchContext(testContext);
  let installed = false, ready = false, installs = 0, finishes = 0, joins = 0;
  const steps = setupHostSteps({ print: () => undefined, printJoin: () => { joins += 1; }, hostInstallArguments: () => Promise.resolve(cloud), runtime: () => ({
    check: () => Promise.resolve(installed ? done : { state: "absent" }),
    install: (_request, started) => { installs += 1; installed = true; started(); return Promise.resolve(); },
    reachable: () => Promise.resolve(done),
    gateway: { check: () => Promise.resolve(ready ? done : { state: "absent" }), finish: () => { finishes += 1; ready = true; return Promise.resolve(); } },
  }) }).filter((step) => step.id.startsWith("host-") && step.id !== "host-connect");
  const run = () => runSetupSteps(steps, context, { mode: "answers", isTTY: false, print: () => undefined });
  assert.equal((await run()).exitCode, 0);
  assert.equal((await run()).exitCode, 0);
  assert.deepEqual([installs, finishes, joins], [1, 1, 0]);
  const member = { ...context, answers: { ...answers, destination: { ...answers.destination, modelGatewayMachine: "gateway-member" } } };
  ready = false;
  let waited = false;
  await steps.at(-1)!.action(member, { ...nobody, human: async (_instruction, check) => { waited = true; assert.equal((await check()).state, "absent"); ready = true; assert.equal((await check()).state, "done-and-ours"); } }, signal);
  assert.deepEqual([waited, joins, finishes], [true, 1, 1]);
});

const noKey: GatewayKeyReading = { accepted: false, reason: "The gateways have no key yet." };
/** Setup's real host runtime with stand-ins for the installer, the gateway's reading and the key's probe. */
async function gatewayRuntime(testContext: TestContext, readings: SetupCheck[], look: (count: number) => GatewayKeyReading) {
  const context = await scratchContext(testContext);
  await writeInstallRecord(resolveHostInstallPaths(context.environment, "host").recordPath, gatewayRecord(context.environment.HOME));
  const lines: string[] = [], asked: unknown[] = [], clock = new SteppedAdmissionClock();
  let installs = 0, looks = 0;
  const runtime = createSetupHostRuntime(context, (line) => { lines.push(line); }, { clock,
    install: (_request, installation) => { installs += 1; asked.push(installation.modelGatewayRuntime?.loginPrompt, installation.modelGatewayRuntime?.dashboardBrowser);
      installation.print?.("Gateways running. Add accounts with: cairn model-gateway login"); installation.print?.("Add a Gemini key with: cairn model-gateway login gemini"); return Promise.resolve({ status: "written", configPath: "/fixture", role: "host", nodeId: "host" }); },
    gatewayCheck: () => Promise.resolve(readings.length > 1 ? readings.shift()! : readings[0]!), keyCheck: () => Promise.resolve().then(() => look(looks += 1)) });
  const request = setupHostRequest(answers, cloud);
  const finish = (cancel = signal) => runtime.gateway!.finish(request, () => runtime.install(request, () => undefined, cancel), cancel);
  return { gateway: runtime.gateway!, request, finish, lines, asked, clock, counts: () => ({ installs, looks }) };
}

await test("CAI-6940 setup starts a missing gateway, then waits past a minute for its key", options, async (testContext) => {
  const host = await gatewayRuntime(testContext, [{ state: "absent" }, done], (look) => look > 40 ? { accepted: true } : noKey);
  await host.finish();
  assert.deepEqual(host.counts(), { installs: 1, looks: 41 });
  assert.equal(host.clock.now(), 80_000);
  assert.deepEqual([host.asked, host.lines], [[undefined, undefined], []]);
  assert.deepEqual(await host.gateway.check(host.request, signal), done);
});

await test("CAI-6940 a gateway without a key is not ready, and setup says what to do when the wait ends", options, async (testContext) => {
  const host = await gatewayRuntime(testContext, [done], () => noKey);
  assert.deepEqual(await host.gateway.check(host.request, signal), { state: "absent" });
  await assert.rejects(host.finish(), { message: "The gateways have no key yet. Rerun cairn setup in a few minutes." });
  assert.ok(host.clock.now() >= 180_000 && host.clock.now() < 190_000, String(host.clock.now()));
  assert.equal(host.counts().installs, 0);
  const cancelled = new AbortController(); cancelled.abort();
  await assert.rejects(host.finish(cancelled.signal), { name: "AbortError" });
});

await test("CAI-6940 a key file that cannot be used ends the wait at once", options, async (testContext) => {
  const reason = "Cannot use the gateway key file /fixture/client-key. Delete it.";
  const host = await gatewayRuntime(testContext, [done], (count) => count < 3 ? noKey : { accepted: false, final: true, reason });
  await assert.rejects(host.finish(), { message: `${reason} Rerun cairn setup.` });
  assert.deepEqual([host.counts().looks, host.clock.now()], [3, 4_000]);
  assert.deepEqual(await host.gateway.check(host.request, signal), { state: "unknown", reason: `${reason} Rerun cairn setup.` });
});

await test("CAI-6940 an unexpected error while waiting is not reported as a missing key", options, async (testContext) => {
  const host = await gatewayRuntime(testContext, [done], () => { throw new Error("fixture config error"); });
  await assert.rejects(host.finish(), { message: "fixture config error" });
  assert.equal(host.clock.now(), 0);
});

await test("CAI-6940 a refused install in the gateway step fails setup though the gateways run", options, async (testContext) => {
  const context = await scratchContext(testContext);
  let refused = false;
  const steps = setupHostSteps({ print: () => undefined, printJoin: () => undefined, hostInstallArguments: () => Promise.resolve(cloud), runtime: () => ({
    check: () => Promise.resolve(done), install: () => { refused = true; return Promise.reject(new SetupStepFailed("fixture refusal")); }, reachable: () => Promise.resolve(done),
    gateway: { check: () => Promise.resolve(refused ? done : { state: "absent" }), finish: (_request, install) => install() },
  }) }).filter((step) => step.id === "host-gateway");
  const result = await runSetupSteps(steps, context, { mode: "answers", isTTY: false, print: () => undefined });
  assert.deepEqual([refused, result.exitCode, result.reason], [true, 1, "fixture refusal"]);
});

const gatewayMember: SetupAnswers = { version: 1, agents: answers.agents, role: "member", nodeId: "gateway-member", gatewayKinds: [], destination: { ...answers.destination, modelGatewayMachine: "gateway-member" } };
/** The member's gateway step with its real wait and stand-ins for the installer, the gateway's reading and the key's probe. */
async function memberGateway(testContext: TestContext, readings: SetupCheck[], look: (count: number) => GatewayKeyReading, outcome: InstallOutcome = { status: "written", configPath: "/fixture", role: "member", nodeId: "gateway-member" }) {
  const context = { ...await scratchContext(testContext), answers: gatewayMember }, lines: string[] = [], clock = new SteppedAdmissionClock();
  let installs = 0, looks = 0;
  const real = createSetupMemberRuntime(context, false, { clock, gatewayCheck: () => Promise.resolve(readings.length > 1 ? readings.shift()! : readings[0]!), keyCheck: () => Promise.resolve().then(() => look(looks += 1)) });
  const install: SetupMemberRuntime["install"] = (_request, _signal, print) => { installs += 1; print("Gateways running. Add accounts with: cairn model-gateway login"); print("Add a Gemini key with: cairn model-gateway login gemini"); return Promise.resolve(outcome); };
  const steps = setupMemberSteps({ print: (line) => { lines.push(line); }, runtime: () => ({ ...real, install }) }).filter((step) => step.id === "member-gateway");
  const result = await runSetupSteps(steps, context, { mode: "answers", isTTY: false, print: () => undefined });
  return { result, lines, installs, looks, waited: clock.now() };
}

await test("CAI-6887 a member's setup starts its gateways without a person and waits for the key", options, async (testContext) => {
  const { result, ...run } = await memberGateway(testContext, [{ state: "absent" }, { state: "absent" }, done], (look) => look > 40 ? { accepted: true } : noKey);
  assert.equal(result.exitCode, 0, result.reason);
  assert.deepEqual(run, { lines: [], installs: 1, looks: 42, waited: 80_000 });
});

await test("CAI-6887 a member without a key is not ready, and its setup says what to do", options, async (testContext) => {
  const { result, installs } = await memberGateway(testContext, [done], () => noKey);
  assert.deepEqual([result.exitCode, result.reason, installs], [1, "The gateways have no key yet. Rerun cairn setup in a few minutes.", 0]);
});

await test("CAI-6887 a refused install in the member's gateway step fails setup though the gateways run", options, async (testContext) => {
  const { result, installs } = await memberGateway(testContext, [{ state: "absent" }, { state: "absent" }, done], () => ({ accepted: true }), { status: "refused", reason: "fixture refusal" });
  assert.deepEqual([result.exitCode, result.reason, installs], [1, "fixture refusal", 1]);
});

await test("CAI-6940 a step that installs this host's gateway has time to download its images", options, async (testContext) => {
  const local = await scratchContext(testContext);
  const remote = { ...local, answers: { ...answers, destination: { ...answers.destination, modelGatewayMachine: "gateway-member" } } };
  const limits = (context: typeof local, restartHerdr: boolean) => {
    const steps = setupHostSteps({ print: () => undefined, printJoin: () => undefined, hostInstallArguments: () => Promise.resolve(cloud), restartHerdr, docker: ABSENT_DOCKER });
    return ["host-install", "host-connect", "host-gateway"].map((id) => steps.find((step) => step.id === id)!.actionCeilingMs?.(context));
  };
  const download = GATEWAY_IMAGE_DOWNLOAD_MILLISECONDS, key = 180_000, readings = 60_000;
  assert.equal(download, 1_200_000);
  assert.deepEqual(limits(local, false), [600_000 + download, 600_000 + download, 600_000 + download + key + readings]);
  assert.deepEqual(limits(local, true), [1_380_000 + download, 1_380_000 + download, 1_380_000 + download + key + readings]);
  assert.deepEqual(limits(remote, false).slice(0, 2), [600_000, 600_000]);
  const member = setupMemberSteps({ print: () => undefined, docker: ABSENT_DOCKER }), limit = (id: string) => member.find((step) => step.id === id)!.actionCeilingMs?.({ ...local, answers: gatewayMember });
  assert.deepEqual([limit("member-install"), limit("member-gateway")], [600_000 + download, 600_000 + download + key + readings]);
});

for (const { label, readings, message, installs } of [
  { label: "is still not ready after the install", readings: [{ state: "absent" }], message: "A gateway is not ready. Restart its container, then rerun cairn setup.", installs: 1 },
  { label: "is not this host's", readings: [{ state: "conflicting", reason: "Gateway container ownership differs." }], message: "Gateway container ownership differs.", installs: 0 },
] satisfies { label: string; readings: SetupCheck[]; message: string; installs: number }[]) await test(`CAI-6940 setup does not wait for the key of a gateway that ${label}`, options, async (testContext) => {
  const host = await gatewayRuntime(testContext, readings, () => assert.fail("looked for a key"));
  await assert.rejects(host.finish(), { message });
  assert.equal(host.counts().installs, installs);
});

for (const { label, key = "fixture-client-key\n", mode = "gateway", codex = "accepted", kinds = ["claude", "codex"], reason, final } of [
  { label: "every gateway accepts" },
  { label: "every gateway of a member accepts", kinds: [] },
  { label: "one gateway of a member refuses", kinds: [], codex: "rejected", reason: () => "codex-lb does not accept its key yet." },
  { label: "one gateway refuses", codex: "rejected", reason: () => "codex-lb does not accept its key yet." },
  { label: "one gateway does not answer", codex: "unknown", reason: () => "codex-lb could not check its key." },
  { label: "is not there yet", key: "", reason: () => "The gateways have no key yet." },
  { label: "cannot be used", key: "two words\n", reason: (path) => `Cannot use the gateway key file ${path}. Delete it.`, final: true },
  { label: "belongs to a machine without its own gateway", mode: "client", reason: () => "The Cairn config does not name every gateway here.", final: true },
] as { label: string; key?: string; mode?: string; codex?: KeyVerdict; kinds?: readonly ("claude" | "codex")[]; reason?: (keyPath: string) => string; final?: true }[]) await test(`CAI-6940 the key check with a key that ${label}`, options, async (testContext) => {
  // The key file's own check depends on the machine the test runs on.
  const context = { ...await scratchContext(testContext), platform: process.platform };
  const keyPath = join(context.repositoryRoot, "client-key"), configPath = resolveHostInstallPaths(context.environment, "host").configPath;
  if (key !== "") await writeFile(keyPath, key, { mode: 0o600 });
  const base = buildHostInstallConfig({ nodeId: "host", browserOrigin: ["https://browser", "example", "test"].join("."), uplinkHostname: ["uplink", "example", "test"].join("."), tunnelName: "scratch",
    reviewResearchHostNodeId: "host", environment: context.environment, repositoryRoot: context.repositoryRoot, nodeProgram: process.execPath, connectorLabel: "connector" });
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify({ ...base, connector: { ...base.connector, modelGateway: { mode, relayUrl: ["wss://relay", "example", "test"].join("."), clientKeyPath: keyPath,
    claude: { port: 4001, caCertPath: join(context.repositoryRoot, "ca.pem") }, codex: { port: 4002 } } } }), { mode: 0o600 });
  const asked: unknown[] = [];
  const probe = (kind: string) => (port: number, sent: string) => { asked.push([kind, port, sent]); return Promise.resolve(kind === "codex" ? codex : "accepted" as const); };
  const selected = { ...context, answers: { ...answers, gatewayKinds: [...kinds] as ("claude" | "codex")[] } };
  assert.deepEqual(await checkLocalGatewayKey(selected, signal, { claude: probe("claude"), codex: probe("codex"), gemini: probe("gemini") }),
    reason === undefined ? { accepted: true } : { accepted: false, reason: reason(keyPath), ...(final === undefined ? {} : { final }) });
  if (final === undefined && key !== "") assert.deepEqual(asked, [["claude", 4001, "fixture-client-key"], ["codex", 4002, "fixture-client-key"]]);
  else assert.deepEqual(asked, []);
});
