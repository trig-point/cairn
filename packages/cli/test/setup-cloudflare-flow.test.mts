import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import assert from "node:assert/strict";
import { test, mock, type TestContext } from "node:test";
import { readdir, readFile, realpath, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tryTakeRunLock } from "@cairn/host-service";
import { buildHostInstallConfig, DEFAULT_INSTALL_WEBHOOK_PORT, resolveHostInstallPaths, resolveSetupAnswersPath, resolveSetupLockPath } from "@cairn/contract/install-config";
import { SETUP_CLOUDFLARE_TUNNEL_SUFFIX, type CairnConfigInput } from "@cairn/contract/config";
import { cloudflareSetup } from "../src/setup/cloudflare-steps.ts";
import { cloudflareSetupFlow } from "../src/setup/cloudflare-flow.ts";
import type { PlannedWebhookRoute } from "../src/setup/webhook-route.ts";
import { planWebhookRoute } from "../src/webhook-route-plan.ts";
import { checkHostReachability } from "../src/setup-host-runtime.ts";
import * as setupHost from "../src/setup-host.ts";
import { verifySetupLegacyCorpus } from "../src/setup-host-corpus.ts";
import * as setupTools from "../src/setup-tools.ts";
import * as setupMcp from "../src/setup-mcp.ts";
import { runSetupSteps } from "../src/setup-runner.ts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { createStatefulCloudflareApiFake } from "./support/setup-cloudflare-api.mts";
import { refusePublication } from "./support/publication-refusal.mts";
import { readSetupParts, setupPartsPath } from "../src/setup-parts.ts";
import { readSavedSetupAnswers } from "../src/setup-answers.ts";
import type { SetupHostRuntime } from "../src/setup-host-types.ts";
import type { SetupPlaneReport } from "../src/setup-final-types.ts";
import { hostCutoverPath } from "../src/host-install-cutover.ts";

const hostArguments: (readonly string[])[] = [];
let cutoverRuntime: SetupHostRuntime | undefined;
const toolVersions = new Map([["herdr", "herdr 0.9.5"], ["cloudflared", "cloudflared version 2026.10.0"], ["codex", "codex-cli 0.119.0"]]);
mock.module("../src/setup-tools.ts", { namedExports: {
  ...setupTools,
  createSetupToolSteps: (select: (answers: SetupAnswers) => SetupAnswers) => setupTools.createSetupToolSteps(select, "arm64", () => ({
    resolve: tool => Promise.resolve(tool),
    version: path => { const version = toolVersions.get(path); assert.ok(version); return Promise.resolve(version); },
    install: () => assert.fail("Tools are already installed in this Cloudflare fixture."),
  })),
} });
mock.module("../src/setup-host.ts", { namedExports: {
  ...setupHost,
  setupGatewayReadinessSteps: () => setupHost.setupGatewayReadinessSteps().map(step => ({ ...step,
    check: () => Promise.resolve({ state: "done-and-ours" as const }), action: () => assert.fail("Agents are signed in in this Cloudflare fixture."),
  })),
  setupHostSteps: (options: Parameters<typeof setupHost.setupHostSteps>[0]): ReturnType<typeof setupHost.setupHostSteps> => cutoverRuntime !== undefined
    ? setupHost.setupHostSteps({ ...options, docker: undefined, runtime: () => cutoverRuntime! }) : [{
    id: "host-install", applies: ({ answers }) => answers.role === "host",
    check: async (_context, signal) => { hostArguments.push(await options.hostInstallArguments(signal)); return { state: "done-and-ours" }; },
    action: () => assert.fail("Host installation is stubbed."),
  }],
  setupHostConfigStep: (): ReturnType<typeof setupHost.setupHostConfigStep> => ({ id: "host-config", applies: ({ answers }) => answers.role === "host",
    check: () => Promise.resolve({ state: "done-and-ours" as const }), action: () => assert.fail("Host installation is stubbed.") }),
} });
mock.module("../src/setup-host-corpus.ts", { namedExports: { setupHostCorpusSteps: () => [], verifySetupLegacyCorpus } });
mock.module("../src/setup-mcp.ts", { namedExports: {
  ...setupMcp,
  setupMcpSteps: () => setupMcp.setupMcpSteps().map(step => ({ ...step,
    check: () => Promise.resolve({ state: "done-and-ours" as const }), action: () => assert.fail("MCP registration is installed in this Cloudflare fixture."),
  })),
} });
const { runSetupCommand } = await import("../src/setup-command.ts");

const recorded = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/resources.json", import.meta.url), "utf8")) as {
  testInputs: { uplinkUrl: string; corpusRepository: string };
  dns: { id: string; name: string; content: string };
  app: { id: string; aud: string; allowed_idps: string[] };
  policy: { include: { email: { email: string } }[] };
  zone: { id: string; name: string; account: { id: string } };
  organization: { auth_domain: string };
};
const timeout = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const macFiles = { ...timeout, skip: process.platform === "win32" ? "Uses macOS file publication" : false };
const mockFetch = (context: TestContext, fetcher: typeof fetch) => context.mock.method(globalThis, "fetch", fetcher);
// A cancelled run returns while the interrupted step may still be writing, and the setup lock frees only once that write settles.
// Teardown hooks do not inherit the test timeout on Node 22, so the wait carries its own deadline.
async function untilInterruptedWorkSettles(environment: Record<string, string>): Promise<void> {
  const deadline = performance.now() + BACKUP_TEST_HANG_CEILING_MILLISECONDS;
  for (;;) {
    const attempt = await tryTakeRunLock(resolveSetupLockPath(environment));
    if (attempt.kind === "held") { attempt.lock.release(); return; }
    assert.equal(attempt.kind, "busy");
    assert.ok(performance.now() < deadline, "The setup lock was still held at teardown.");
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
async function fixture(context: TestContext) {
  const root = await realpath(await privateTempDirectory(join(tmpdir(), "cai2891-flow-")));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  context.after(async () => { try { await untilInterruptedWorkSettles(environment); } finally { await rm(root, { recursive: true, force: true }); } });
  await writeFile(join(root, ".nvmrc"), "22.23.4\n");
  const tokenFile = join(root, "token");
  await writeFile(tokenFile, "synthetic".repeat(5), { mode: 0o600 });
  const answers: SetupAnswers = { version: 1, role: "host", nodeId: "test-host", agents: ["codex"], gatewayKinds: [],
    destination: { hostNodeId: "test-host", uplinkUrl: recorded.testInputs.uplinkUrl, reviewResearchHost: "test-host", corpusRepository: recorded.testInputs.corpusRepository, modelGatewayMachine: null },
    cloudflare: { domain: recorded.zone.name, browserHostname: recorded.dns.name, uplinkHostname: `uplink.${recorded.zone.name}`, allowedEmail: recorded.policy.include[0]!.email.email } };
  const api = createStatefulCloudflareApiFake("synthetic".repeat(5), recorded);
  const fetcher = api.fetcher;
  const readiness = cloudflareSetup({ tokenFile, fetcher, interactive: false, prompt: () => assert.fail("Unexpected prompt") });
  context.after(() => { readiness.dispose(); });
  const setupContext = { answers, environment, platform: "darwin" as const, repositoryRoot: root };
  const route = { final: { config: { sidecar: { webhooks: { port: DEFAULT_INSTALL_WEBHOOK_PORT } } } as CairnConfigInput, ports: [] as number[] }, plans: 0 };
  const plannedWebhookRoute: PlannedWebhookRoute = (context) => { route.plans += 1; return Promise.resolve(planWebhookRoute({ requested: context.answers.cloudflare?.webhookHostname, final: route.final })); };
  const flow = () => cloudflareSetupFlow({ ...setupContext, readiness, plannedWebhookRoute });
  return { root, tokenFile, fetcher, answers, environment, readiness, setupContext, flow, route, plannedWebhookRoute, calls: api.calls, writes: api.writes, others: api.others, dns: api.dns, tunnelId: api.tunnelId, gone: api.gone, leave: api.leave,
    set failReady(value: boolean) { api.failReady = value; }, set onTunnel(value: () => void) { api.onTunnel = value; } };
}

async function localUpgradeFixture(context: TestContext, webhook = false) {
  const input = await fixture(context);
  const { nodeId, agents, cloudflare } = input.answers;
  const { environment, platform } = input.setupContext;
  const paths = resolveHostInstallPaths(environment, nodeId);
  const partsPath = setupPartsPath(environment);
  const answersPath = resolveSetupAnswersPath(environment);
  const config = { nodeId, environment, reviewResearchHostNodeId: nodeId, repositoryRoot: input.root,
    nodeProgram: process.execPath, connectorLabel: "cairn.connector" };
  if (webhook) cloudflare!.webhookHostname = `webhooks.${cloudflare!.domain}`;
  const corpus = { authoringRoot: paths.authoringRoot, databasePath: join(paths.cairnState, "corpus.db") };
  input.answers.corpus = corpus;
  const local: SetupAnswers = { version: 1, role: "host", hostMode: "local", nodeId, agents, corpus, gatewayKinds: [],
    destination: { hostNodeId: nodeId, reviewResearchHost: nodeId, modelGatewayMachine: null } };
  const entry = { finishedAt: "2026-11-12T04:00:00.000Z", build: "unknown" };
  const parts = JSON.stringify({ version: 1, parts: { install: entry, agents: entry, check: entry } });
  const localText = JSON.stringify(local);
  async function write(path: string, content: unknown) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, JSON.stringify(content), { mode: 0o600 });
  }
  await write(paths.configPath, buildHostInstallConfig({ ...config, hostMode: "local" }));
  await write(paths.publisherConfigPath, { canonical: { host: nodeId, authoringRoot: paths.authoringRoot },
    corpusHome: paths.corpusHome, fetchIntervalMinutes: 5, freshnessWindowMinutes: 15 });
  await write(partsPath, JSON.parse(parts));
  await write(answersPath, local);
  await writeFile(join(input.root, "SOURCE_SHA.txt"), `${"a".repeat(40)}\n`);
  const file = join(input.root, "answers.json");
  await write(file, { answers: input.answers, confirmed: true });
  assert.equal((await runSetupSteps(input.flow().steps, input.setupContext, { print: () => undefined })).exitCode, 0);
  const argumentsList = await input.flow().hostInstallArguments();
  const web = buildHostInstallConfig({ ...config, browserOrigin: `https://${cloudflare!.browserHostname}`,
    uplinkHostname: cloudflare!.uplinkHostname, tunnelName: `cairn-${nodeId}` });
  web.sidecar.access = { teamDomain: argumentsList[5]!, audienceTag: argumentsList[7]!, operatorEmail: cloudflare!.allowedEmail };
  Object.assign(web.tunnel, { id: argumentsList[1], credentialsFile: argumentsList[3] });
  const lines: string[] = [];
  const opts = { docker: ABSENT_DOCKER, ...input.setupContext, print: (line: string) => { lines.push(line); }, readSavedKeys: () => Promise.resolve({ github: "saved" as const, linear: "saved" as const }),
    environment: { ...environment, CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents, gateway: false }) } };
  const before = () => Promise.all([readFile(answersPath, "utf8"), readFile(partsPath, "utf8")]);
  const commit = () => write(paths.configPath, web);
  context.after(() => { cutoverRuntime = undefined; });
  return { ...input, lines, opts, file, commit, before, write, answersPath, checkpoint: hostCutoverPath(paths), local, localText, parts, origin: `https://${cloudflare!.browserHostname}`,
    completion: join(dirname(argumentsList[3]!), "completed.json"),
    saved: () => readSavedSetupAnswers(environment, platform), state: () => readSetupParts(input.setupContext) };
}

await test("connect verifies Cloudflare and publishes web answers after local host cutover", macFiles, async context => {
  const input = await localUpgradeFixture(context);
  mockFetch(context, input.fetcher);
  const accessReads = () => input.calls.filter(call => call.method === "GET" && call.path.includes("/access/apps")).length;
  const reads = accessReads();
  let committed = false;
  cutoverRuntime = {
    check: () => Promise.resolve({ state: committed ? "done-and-ours" : "absent" }),
    install: async request => {
      assert.ok(accessReads() > reads, "A previous Cloudflare completion must not skip live Access verification.");
      assert.equal(request.tunnelId, input.tunnelId);
      assert.deepEqual(await input.before(), [input.localText, input.parts]);
      await input.commit();
      committed = true;
    },
    reachable: async () => {
      assert.ok(committed);
      assert.equal((await input.state()).parts.connect, undefined);
      assert.equal((await input.state()).parts.check, undefined);
      return { state: "done-and-ours" };
    },
  };
  const names = input.answers.cloudflare!;
  const questions = new Map([["Your domain on Cloudflare?", names.domain], ["Browser hostname?", names.browserHostname],
    ["Uplink hostname?", names.uplinkHostname], ["Allowed sign-in email?", names.allowedEmail]]);
  let confirms = 0;
  assert.equal(await runSetupCommand(["connect", "--cloudflare-token-file", input.tokenFile], { ...input.opts, isTTY: true,
    prompt: (question, fallback) => {
      if (confirms === 1 && questions.has(question)) {
        assert.equal(fallback, questions.get(question), question);
        return Promise.resolve("");
      }
      return Promise.resolve(question.startsWith("Continue with host") ? (++confirms === 1 ? "no" : "yes")
        : question === "Change the answers?" ? "yes" : questions.get(question) ?? assert.fail(question));
    } }), 0, input.lines.join("\n"));
  assert.equal(confirms, 2);
  const saved = await input.saved();
  assert.deepEqual([saved?.hostMode, saved?.nodeId, saved?.agents, saved?.corpus, saved?.destination.reviewResearchHost,
    saved?.gatewayKinds, saved?.destination.modelGatewayMachine],
  ["web-address", input.answers.nodeId, input.answers.agents, input.answers.corpus, input.answers.nodeId, [], null]);
  assert.ok((await input.state()).parts.connect);
  for (const line of ["tool-cloudflared: Checked", "host-install: Checked", input.origin, "next: cairn setup check"]) assert.ok(input.lines.includes(line), input.lines.join("\n"));
  assert.ok(input.lines.some(line => line.includes(`--join ${names.uplinkHostname}`)));
});

await test("connect stopped before cutover leaves local answers and parts unchanged", macFiles, async context => {
  const input = await localUpgradeFixture(context, true);
  mockFetch(context, input.fetcher);
  const controller = new AbortController();
  cutoverRuntime = { check: () => Promise.resolve({ state: "absent" }),
    install: request => {
      assert.equal(request.webhookHostname, input.answers.cloudflare!.webhookHostname);
      controller.abort();
      return Promise.resolve();
    }, reachable: () => assert.fail("Reached the web check") };
  assert.equal(await runSetupCommand(["connect", "--answers", input.file, "--cloudflare-token-file", input.tokenFile],
    { ...input.opts, signal: controller.signal }), 130, input.lines.join("\n"));
  assert.deepEqual(await input.before(), [input.localText, input.parts]);
});

await test("connect refuses a changed node before making Cloudflare calls", macFiles, async context => {
  const input = await localUpgradeFixture(context);
  const reads = input.calls.length;
  mockFetch(context, input.fetcher);
  const answers = { ...input.answers, nodeId: "different", destination: { ...input.answers.destination, hostNodeId: "different" } };
  await writeFile(input.file, JSON.stringify({ answers, confirmed: true }));
  assert.equal(await runSetupCommand(["connect", "--answers", input.file, "--cloudflare-token-file", input.tokenFile], input.opts), 1);
  assert.match(input.lines.at(-1)!, /Node ID cannot change/u);
  assert.equal(input.calls.length, reads);
  assert.deepEqual(await input.before(), [input.localText, input.parts]);
});

await test("connect recovers stale local answers after cutover and check uses the web address", macFiles, async context => {
  const input = await localUpgradeFixture(context);
  await input.commit();
  mockFetch(context, () => assert.fail("Committed Cloudflare setup should be reused."));
  cutoverRuntime = { check: () => Promise.resolve({ state: "done-and-ours" }), install: () => assert.fail("Cutover already committed"),
    reachable: () => Promise.resolve({ state: "done-and-ours" }) };
  const opened: string[] = [];
  const nodeId = input.answers.nodeId;
  const report: SetupPlaneReport = { version: 1, ok: true, machines: [{ nodeId, kinds: ["codex"] }],
    results: [{ machine: nodeId, kind: "codex", ok: true, stage: "gone", cleanup: "gone", evidence: [{}], tools: "answered" }] };
  const opts = { ...input.opts, isTTY: true, prompt: () => Promise.resolve("yes"),
    browser: { open: (address: string) => { opened.push(address); return Promise.resolve(true); }, highlight: (line: string) => line },
    finalCheck: { runtime: () => ({ plane: () => Promise.resolve(report), save: () => Promise.resolve("/evidence.json") }) } };
  assert.equal(await runSetupCommand(["check"], opts), 1);
  assert.match(input.lines.at(-1)!, /Run cairn setup connect first/u);
  const completion = await readFile(input.completion, "utf8");
  for (const malformed of ["{", "null", JSON.stringify({ ...JSON.parse(completion), nodeId: "different" })]) {
    await writeFile(input.completion, malformed);
    assert.equal(await runSetupCommand(["connect"], opts), 1, input.lines.join("\n"));
    assert.match(input.lines.at(-1)!, /Cannot recover Cloudflare setup/u);
    assert.deepEqual(await input.before(), [input.localText, input.parts]);
  }
  await writeFile(input.completion, completion);
  assert.equal(await runSetupCommand(["connect"], { ...opts, prompt: question => {
    assert.match(question, /^Continue with host/u);
    return Promise.resolve("no");
  } }), 0, input.lines.join("\n"));
  assert.equal(input.lines.at(-1), "No changes made.");
  assert.deepEqual(await input.before(), [input.localText, input.parts]);
  assert.equal(await runSetupCommand(["connect"], opts), 0, input.lines.join("\n"));
  assert.deepEqual((await input.saved())?.cloudflare, input.answers.cloudflare);
  assert.equal(await runSetupCommand(["check"], opts), 0, input.lines.join("\n"));
  assert.deepEqual(opened, [input.origin]);
  assert.ok(input.lines.includes(`Check ${input.origin}/healthz: HTTP 200, status ok, accessVerification on.`));
});

await test("connect resumes after Cloudflare repair clears completion and stops", macFiles, async context => {
  const input = await localUpgradeFixture(context);
  await input.commit();
  mockFetch(context, input.fetcher);
  let repairNeeded = true;
  cutoverRuntime = { check: () => Promise.resolve({ state: "done-and-ours" }), install: () => assert.fail("Cutover already committed"),
    reachable: () => Promise.resolve(repairNeeded ? { state: "absent", cloudflareMissing: true } : { state: "done-and-ours" }) };
  const args = ["connect", "--answers", input.file];
  assert.notEqual(await runSetupCommand(args, input.opts), 0, input.lines.join("\n"));
  assert.equal(JSON.parse(await readFile(input.completion, "utf8")), null);
  assert.equal((await input.state()).parts.connect, undefined);
  repairNeeded = false;
  assert.equal(await runSetupCommand([...args, "--cloudflare-token-file", input.tokenFile], input.opts), 0, input.lines.join("\n"));
  assert.ok((await input.state()).parts.connect);
});

await test("setup directs an interrupted host cutover back to connect", macFiles, async context => {
  const input = await localUpgradeFixture(context);
  await input.commit();
  await input.write(input.checkpoint, {});
  for (const part of [[], ["install"]]) {
    assert.equal(await runSetupCommand(part, { ...input.opts, isTTY: true, prompt: () => assert.fail("Unexpected setup question") }), 1);
    assert.equal(input.lines.at(-1), "Run cairn setup connect to finish adding the web address.");
    assert.deepEqual(await input.before(), [input.localText, input.parts]);
  }
});

await test("connect accepts the same agents in a different order", macFiles, async context => {
  const input = await localUpgradeFixture(context);
  await input.commit();
  await input.write(input.answersPath, { ...input.local, agents: ["codex", "claude"] });
  await input.write(input.file, { answers: { ...input.answers, agents: ["claude", "codex"] }, confirmed: true });
  mockFetch(context, () => assert.fail("Committed Cloudflare setup should be reused."));
  cutoverRuntime = { check: () => Promise.resolve({ state: "done-and-ours" }), install: () => assert.fail("Cutover already committed"),
    reachable: () => Promise.resolve({ state: "done-and-ours" }) };
  assert.equal(await runSetupCommand(["connect", "--answers", input.file], { ...input.opts,
    environment: { ...input.opts.environment, CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: ["claude", "codex"], gateway: false }) } }), 0, input.lines.join("\n"));
  assert.deepEqual((await input.saved())?.agents, ["claude", "codex"]);
});
await test("default command creates tunnel, DNS and Access in order and fresh flow adopts them", { ...timeout, skip: process.platform === "win32" ? "Simulates macOS directory fsync, which a Windows host cannot provide" : false }, async (context) => {
  const input = await fixture(context);
  let requestsAllowed = true;
  const progress: string[] = [];
  context.mock.method(process.stderr, "write", (text: string) => { progress.push(text); return true; });
  mockFetch(context, (...argumentsList: Parameters<typeof fetch>) => requestsAllowed ? input.fetcher(...argumentsList) : assert.fail("Completed setup must not call Cloudflare."));
  const file = join(input.root, "answers.json");
  await writeFile(file, JSON.stringify({ answers: input.answers, confirmed: true }), { mode: 0o600 });
  const lines: string[] = [];
  const resolveAgentCli: NonNullable<Parameters<typeof runSetupCommand>[1]["resolveAgentCli"]> =
    command => Promise.resolve({ found: false, command, absent: true, detail: "fixture CLI absent" });
  assert.equal(await runSetupCommand(["--answers", file, "--cloudflare-token-file", input.tokenFile], { docker: ABSENT_DOCKER, ...input.setupContext, environment: { ...input.setupContext.environment, CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: input.answers.agents, gateway: false }) },
    resolveAgentCli, repositoryRoot: fileURLToPath(new URL("../../../", import.meta.url)), print: (line) => lines.push(line) }), 0, lines.join("\n"));
  assert.deepEqual([lines.includes("Setup complete."), lines.some(line => line.startsWith("setup-plane-agents"))], [true, false], lines.join("\n"));
  assert.deepEqual(input.writes.map((path) => path.split("/").at(-1)), ["cfd_tunnel", "dns_records", "dns_records", "apps"]);
  for (const label of ["checking Cloudflare token", "creating Cloudflare tunnel", "creating Cloudflare DNS", "creating Cloudflare Access"]) {
    assert.ok(progress.join("").includes(`cairn: ${label}\n`), label);
    assert.ok(progress.join("").includes(`cairn: ${label}: done\n`), label);
  }
  assert.ok(progress.every(line => !line.includes(input.tokenFile)));
  assert.ok(lines.indexOf("cloudflare-identity-provider: Checked") < lines.indexOf("cloudflare-tunnel: Checked"));
  assert.ok(lines.indexOf("cloudflare-tunnel: Checked") < lines.indexOf("cloudflare-dns-browserHostname: Checked"));
  assert.ok(lines.includes("cloudflare-install-arguments: Checked"));
  const readiness = context.mock.method(input.readiness, "getReadiness"); const flow = input.flow();
  assert.equal((await runSetupSteps(flow.steps, input.setupContext, { print: () => undefined })).exitCode, 0);
  const credentials = join(dirname(resolveSetupLockPath(input.environment)), "setup-cloudflare", input.answers.nodeId, "credentials.json");
  const expected = ["--tunnel-id", input.tunnelId, "--tunnel-credentials-file", credentials,
    "--access-team-domain", recorded.organization.auth_domain, "--access-audience-tag", recorded.app.aud];
  const reads = readiness.mock.callCount(); assert.deepEqual(await flow.hostInstallArguments(), expected); assert.equal(readiness.mock.callCount() - reads, 0);
  assert.deepEqual(hostArguments, [expected]);
  const completed = join(dirname(credentials), "completed.json");
  assert.deepEqual(JSON.parse(await readFile(completed, "utf8")), { version: 1, nodeId: input.answers.nodeId, cloudflare: input.answers.cloudflare, arguments: expected });
  assert.equal(input.writes.length, 4);
  hostArguments.length = 0;
  requestsAllowed = false;
  lines.length = 0;
  assert.equal(await runSetupCommand(["--answers", file], { docker: ABSENT_DOCKER, ...input.setupContext,
    environment: { ...input.environment, CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: input.answers.agents, gateway: false }) },
    resolveAgentCli, repositoryRoot: fileURLToPath(new URL("../../../", import.meta.url)), print: line => lines.push(line) }), 0, lines.join("\n"));
  assert.deepEqual(hostArguments, [expected]);
});
await test("readiness failure stops before tunnel and resource writes", timeout, async (context) => {
  const input = await fixture(context); input.failReady = true;
  const result = await runSetupSteps(input.flow().steps, input.setupContext, { print: () => undefined });
  assert.equal(result.exitCode, 1); assert.equal(result.stepId, "cloudflare-account"); assert.deepEqual(input.writes, []);
});
await test("the webhook route plan refuses a covering Access app or a taken final listener port before any write, and on a completed setup too", timeout, async (context) => {
  const zone = recorded.zone.name;
  const webhook = `webhooks.${zone}`;
  const other = (change: object) => ({ ...recorded.app, id: "33333333-4444-4555-8666-777777777777", name: "Other", domain: `other.${zone}`, self_hosted_domains: [], destinations: [], ...change });
  const rows: { name: string; apps?: unknown[]; ports?: number[] }[] = [
    { name: "exact Access app", apps: [other({ domain: webhook })] },
    { name: "wildcard Access app", apps: [other({ domain: `*.${zone}` })] },
    { name: "path Access app", apps: [other({ destinations: [{ type: "public", uri: `${webhook}/linear` }] })] },
    { name: "final listener port", ports: [DEFAULT_INSTALL_WEBHOOK_PORT] },
  ];
  for (const row of rows) await context.test(row.name, async (subtest) => {
    const input = await fixture(subtest);
    input.answers.cloudflare!.webhookHostname = webhook;
    input.others.push(...row.apps ?? []);
    input.route.final.ports.push(...row.ports ?? []);
    const result = await runSetupSteps(input.flow().steps, input.setupContext, { print: () => undefined });
    assert.deepEqual([result.exitCode, result.stepId, input.writes], [1, "cloudflare-webhook-route", []]);
    await assert.rejects(readdir(join(dirname(resolveSetupLockPath(input.environment)), "setup-cloudflare")), { code: "ENOENT" });
  });
  await context.test("accepted route, then a covering Access app on the completed setup", { skip: process.platform === "win32" ? "Simulates macOS directory fsync, which a Windows host cannot provide" : false }, async (subtest) => {
    const input = await fixture(subtest);
    input.answers.cloudflare!.webhookHostname = webhook;
    input.others.push(other({ domain: `*.${webhook}` }), other({ domain: zone }));
    assert.equal((await runSetupSteps(input.flow().steps, input.setupContext, { print: () => undefined })).exitCode, 0);
    assert.ok(input.dns.has(webhook));
    const [writes, plans] = [input.writes.length, input.route.plans];
    const listed = () => input.calls.filter((call) => call.method === "GET" && call.path.split("?")[0]!.endsWith("/access/apps")).length;
    const before = listed();
    input.others.push(other({ domain: webhook }));
    const result = await runSetupSteps(input.flow().steps, input.setupContext, { print: () => undefined });
    assert.deepEqual([result.exitCode, result.stepId, input.writes.length, input.route.plans - plans, listed() - before], [1, "cloudflare-webhook-route", writes, 1, 1]);
  });
});
await test("cancellation after tunnel creation reads back and prevents DNS and Access writes", { ...timeout, skip: process.platform === "win32" ? "Simulates macOS directory fsync, which a Windows host cannot provide" : false }, async (context) => {
  const input = await fixture(context);
  const controller = new AbortController(); input.onTunnel = () => controller.abort();
  const result = await runSetupSteps(input.flow().steps, input.setupContext, { signal: controller.signal, print: () => undefined });
  assert.equal(result.exitCode, 130); assert.equal(result.stepId, "cloudflare-tunnel");
  assert.deepEqual(input.writes.map((path) => path.split("/").at(-1)), ["cfd_tunnel"]);
});
const leftTunnel = (tunnelId: string, status: string) => ({ id: tunnelId, account_tag: recorded.zone.account.id, name: "cairn-test-host", config_src: "local", deleted_at: null, status });
function leftDns(input: Awaited<ReturnType<typeof fixture>>, tunnelId: string): void {
  const names = [input.answers.cloudflare!.browserHostname, input.answers.cloudflare!.uplinkHostname];
  names.forEach((name, index) => input.dns.set(name, { ...recorded.dns, id: `${"0".repeat(31)}${index + 1}`, name, content: `${tunnelId}${SETUP_CLOUDFLARE_TUNNEL_SUFFIX}`, proxied: true, comment: index === 0 ? "cairn-setup test-host" : null }));
}
await test("reinstall after an uninstall that left the tunnel, DNS and Access app reuses them with no Cloudflare write", { ...timeout, skip: process.platform === "win32" ? "Simulates macOS directory fsync, which a Windows host cannot provide" : false }, async (context) => {
  const input = await fixture(context);
  input.leave({ tunnel: leftTunnel(input.tunnelId, "inactive"), secret: Buffer.alloc(32, 9).toString("base64"), app: true });
  leftDns(input, input.tunnelId);
  const lines: string[] = [];
  const flow = input.flow();
  assert.equal((await runSetupSteps(flow.steps, input.setupContext, { print: (line) => lines.push(line) })).exitCode, 0, lines.join("\n"));
  assert.ok(lines.includes(`cloudflare-tunnel: Reusing tunnel cairn-test-host (${input.tunnelId}) from an earlier setup.`), lines.join("\n"));
  assert.deepEqual(input.writes, []);
  assert.equal((await flow.hostInstallArguments())[1], input.tunnelId);
});
await test("reinstall after only the tunnel was deleted points the leftover DNS at the new tunnel and keeps the Access app", { ...timeout, skip: process.platform === "win32" ? "Simulates macOS directory fsync, which a Windows host cannot provide" : false }, async (context) => {
  const input = await fixture(context);
  const deleted = "00000000-0000-4000-8000-0000000000aa";
  input.gone.set(deleted, { ...leftTunnel(deleted, "down"), deleted_at: "2026-10-23T23:39:47Z" });
  input.leave({ app: true });
  leftDns(input, deleted);
  const lines: string[] = [];
  const flow = input.flow();
  assert.equal((await runSetupSteps(flow.steps, input.setupContext, { print: (line) => lines.push(line) })).exitCode, 0, lines.join("\n"));
  assert.deepEqual(input.writes.map((path) => path.split("/").at(-1)), ["cfd_tunnel", `${"0".repeat(31)}1`, `${"0".repeat(31)}2`]);
  assert.ok(lines.includes(`cloudflare-dns-browserHostname: Pointed ${input.answers.cloudflare!.browserHostname} at the new tunnel.`), lines.join("\n"));
  assert.ok([...input.dns.values()].every((entry) => (entry as { content: string }).content === `${input.tunnelId}${SETUP_CLOUDFLARE_TUNNEL_SUFFIX}`));
  assert.equal((await flow.hostInstallArguments())[1], input.tunnelId);
});
await test("reinstall after only the Access app was deleted reuses the tunnel and DNS and creates the app", { ...timeout, skip: process.platform === "win32" ? "Simulates macOS directory fsync, which a Windows host cannot provide" : false }, async (context) => {
  const input = await fixture(context);
  input.leave({ tunnel: leftTunnel(input.tunnelId, "inactive"), secret: Buffer.alloc(32, 9).toString("base64") });
  leftDns(input, input.tunnelId);
  assert.equal((await runSetupSteps(input.flow().steps, input.setupContext, { print: () => undefined })).exitCode, 0);
  assert.deepEqual(input.writes.map((path) => path.split("/").at(-1)), ["apps"]);
});

function completionFixture(state: string, completed: string): string {
  switch (state) {
    case "malformed": return "{}";
    case "truncated JSON": return "{";
    case "empty": return "";
    case "reset": return "null";
    case "incomplete": return JSON.stringify({ ...JSON.parse(completed), arguments: [] });
    default: return completed;
  }
}
await test("only a complete record for unchanged host answers skips the token", { ...timeout, skip: process.platform === "win32" ? "Simulates macOS directory fsync, which a Windows host cannot provide" : false }, async (context) => {
  const input = await fixture(context);
  assert.equal((await runSetupSteps(input.flow().steps, input.setupContext, { print: () => undefined })).exitCode, 0);
  const directory = join(dirname(resolveSetupLockPath(input.environment)), "setup-cloudflare", input.answers.nodeId);
  const path = join(directory, "completed.json");
  const completed = await readFile(path, "utf8");
  const credentialsPath = join(directory, "credentials.json");
  const credentials = await readFile(credentialsPath, "utf8");
  for (const state of ["missing", "malformed", "truncated JSON", "empty", "reset", "incomplete", "invalid team", "changed email", "missing credentials", "truncated credentials", "empty credentials"]) {
    await writeFile(path, completionFixture(state, completed), { mode: 0o600 });
    if (state === "invalid team") { const invalid = JSON.parse(completed) as { arguments: string[] }; invalid.arguments[5] = "invalid team"; await writeFile(path, JSON.stringify(invalid)); }
    if (state === "missing") await rm(path);
    if (state === "missing credentials") await rm(credentialsPath);
    if (state === "truncated credentials") await writeFile(credentialsPath, "{");
    if (state === "empty credentials") await writeFile(credentialsPath, "");
    const answers = state === "changed email" ? { ...input.answers, cloudflare: { ...input.answers.cloudflare!, allowedEmail: "changed@example.test" } } : input.answers;
    const readiness = cloudflareSetup({ fetcher: () => assert.fail("No token has been supplied."), interactive: false, prompt: () => assert.fail("Unexpected question") });
    const flow = cloudflareSetupFlow({ ...input.setupContext, answers, readiness, plannedWebhookRoute: input.plannedWebhookRoute });
    const result = await runSetupSteps(flow.steps, { ...input.setupContext, answers }, { mode: "answers", print: () => undefined });
    assert.deepEqual([result.exitCode, result.stepId], [3, "cloudflare-token"], state);
    await writeFile(credentialsPath, credentials, { mode: 0o600 });
  }
});
async function repairedHost(context: TestContext, publicationFails: boolean): Promise<void> {
  const input = await fixture(context);
  assert.equal((await runSetupSteps(input.flow().steps, input.setupContext, { print: () => undefined })).exitCode, 0);
  const completion = join(dirname(resolveSetupLockPath(input.environment)), "setup-cloudflare", input.answers.nodeId, "completed.json");
  const originalAudience = recorded.app.aud;
  let installedAudience = originalAudience;
  let repaired = false;
  let missing = true;
  const nextAudience = "b".repeat(64);
  const fetcher: typeof fetch = async (url, request) => {
    const response = await input.fetcher(url, request);
    const address = (url instanceof Request ? new URL(url.url) : new URL(url)).pathname;
    if (!address.includes("/access/apps")) return response;
    const body = await response.json() as { result: Record<string, unknown> | Record<string, unknown>[] };
    if (missing && request?.method !== "POST" && address.endsWith("/apps")) body.result = [];
    else if (body.result && typeof body.result === "object") {
      body.result = Array.isArray(body.result) ? body.result.map(value => ({ ...value, aud: nextAudience })) : { ...body.result, aud: nextAudience };
    }
    if (request?.method === "POST") { missing = false; if (publicationFails) { await rm(completion); await mkdir(completion); } }
    return Response.json(body);
  };
  const readiness = cloudflareSetup({ tokenFile: input.tokenFile, fetcher, interactive: false, prompt: () => assert.fail("Unexpected prompt") });
  context.after(() => readiness.dispose());
  const flow = cloudflareSetupFlow({ ...input.setupContext, readiness, plannedWebhookRoute: input.plannedWebhookRoute });
  const step = setupHost.setupHostSteps({ hostInstallArguments: flow.hostInstallArguments,
    repairCloudflare: async (...args) => { await flow.repair!(...args); repaired = true; }, print: () => undefined, printJoin: () => undefined,
    runtime: () => ({ check: () => Promise.resolve({ state: "done-and-ours" }),
      prepare: request => { installedAudience = request.accessAudienceTag!; return Promise.resolve(); },
      install: request => { installedAudience = request.accessAudienceTag!; return Promise.resolve(); },
      reachable: () => Promise.resolve(repaired || publicationFails && !missing ? { state: "done-and-ours" } : { state: "absent", cloudflareMissing: true }),
    }) }).find(candidate => candidate.id === "host-reachability")!;
  const result = await runSetupSteps([step], input.setupContext, { print: () => undefined, mode: "answers" });
  assert.equal(result.exitCode, publicationFails ? 1 : 0, publicationFails ? "publication failure survives read-back" : "repair completes");
  if (publicationFails) assert.match(result.reason!, /Cannot save Cloudflare setup completion/);
  else assert.equal(installedAudience, nextAudience, "repaired audience reaches installed host");
}
await test("Cloudflare stops and reports a refused or unconfirmed completion write", { ...timeout, skip: process.platform === "win32" }, async context => {
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) {
    const input = await fixture(context);
    const path = join(dirname(resolveSetupLockPath(input.environment)), "setup-cloudflare", input.answers.nodeId, "completed.json");
    const flow = cloudflareSetupFlow({ ...input.setupContext, readiness: input.readiness, plannedWebhookRoute: input.plannedWebhookRoute, writeOperations: refusePublication(path, outcome) });
    const print = () => undefined;
    assert.equal((await runSetupSteps(flow.steps.slice(0, -1), input.setupContext, { print })).exitCode, 0);
    const result = await runSetupSteps([flow.steps.at(-1)!], input.setupContext, { print });
    assert.equal(result.exitCode, 1);
    assert.equal(result.reason?.split(" Log: ")[0], outcome + ": move at " + path);
    if (outcome === "confirmed-refused") await assert.rejects(readFile(path), { code: "ENOENT" });
    else assert.equal((JSON.parse(await readFile(path, "utf8")) as { nodeId: string }).nodeId, input.answers.nodeId);
  }
});
await test("completion publication failure stops the Cloudflare handoff", { ...timeout, skip: process.platform === "win32" ? "Simulates macOS directory fsync, which a Windows host cannot provide" : false }, async (context) => {
  const input = await fixture(context);
  const flow = input.flow();
  assert.equal((await runSetupSteps(flow.steps.slice(0, -1), input.setupContext, { print: () => undefined })).exitCode, 0);
  await mkdir(join(dirname(resolveSetupLockPath(input.environment)), "setup-cloudflare", input.answers.nodeId, "completed.json"));
  const result = await runSetupSteps([flow.steps.at(-1)!], input.setupContext, { print: () => undefined });
  assert.equal(result.exitCode, 1);
  assert.match(result.reason!, /Cannot save Cloudflare setup completion/);
  await repairedHost(context, false);
  await repairedHost(context, true);
});
await test("observed missing resources reopen the token path while network and server failures do not", { ...timeout, skip: process.platform === "win32" ? "Simulates macOS directory fsync, which a Windows host cannot provide" : false }, async (context) => {
  const input = await fixture(context);
  input.answers.cloudflare!.relayHostname = `relay.${recorded.zone.name}`;
  input.answers.destination.modelGatewayMachine = input.answers.nodeId;
  input.answers.gatewayKinds = ["codex"];
  assert.equal((await runSetupSteps(input.flow().steps, input.setupContext, { print: () => undefined })).exitCode, 0);
  const completion = join(dirname(resolveSetupLockPath(input.environment)), "setup-cloudflare", input.answers.nodeId, "completed.json");
  const document = await readFile(completion, "utf8");
  const signal = new AbortController().signal;
  for (const outcome of ["network", "server", "temporary DNS", "missing relay DNS", "temporary relay DNS", "missing token", "missing DNS", "missing Access", "missing Access 404"]) {
    await writeFile(completion, document, { mode: 0o600 });
    const readiness = cloudflareSetup({ fetcher: input.fetcher, interactive: false, prompt: () => assert.fail("Unexpected question") });
    const flow = cloudflareSetupFlow({ ...input.setupContext, readiness, plannedWebhookRoute: input.plannedWebhookRoute });
    assert.ok(flow.repair);
    let asks = 0;
    const step = setupHost.setupHostSteps({ hostInstallArguments: flow.hostInstallArguments, repairCloudflare: flow.repair,
      print: () => undefined, printJoin: () => undefined, runtime: () => ({
        check: () => Promise.resolve({ state: "done-and-ours" }), prepare: () => Promise.resolve(), install: () => Promise.resolve(),
        reachable: (answers, request) => checkHostReachability(answers, request, signal,
          () => outcome === "network" ? Promise.reject(new Error("offline")) : Promise.resolve(new Response(null, { status: outcome.includes("relay DNS") ? 302 : outcome === "server" ? 503 : outcome === "missing Access 404" ? 404 : 200,
            headers: { location: `https://${recorded.organization.auth_domain}/cdn-cgi/access/login/${input.answers.cloudflare!.browserHostname}?kid=${recorded.app.aud}` } })),
          () => Promise.resolve(true), { lookup: hostname => outcome.includes("DNS") && (!outcome.includes("relay") || hostname === input.answers.cloudflare!.relayHostname) ? Promise.reject(Object.assign(new Error(), { code: outcome.startsWith("missing") ? "ENOTFOUND" : "EAI_AGAIN" })) : Promise.resolve(),
            wait: () => assert.fail("The probe does not wait."), now: () => 0, pollMilliseconds: 1, ceilingMilliseconds: 0 }),
      }) }).find(candidate => candidate.id === "host-reachability")!;
    if (outcome === "missing token") {
      const result = await runSetupSteps([step], input.setupContext, { mode: "answers", print: () => undefined });
      assert.deepEqual([result.exitCode, result.stepId], [3, "host-reachability"]);
      assert.match(result.reason!, /Create the cairn-setup token/);
      readiness.dispose();
      continue;
    }
    const reading = await step.check(input.setupContext, signal);
    assert.equal(reading.state, outcome.startsWith("missing") ? "absent" : "unknown", outcome);
    if (reading.state === "absent") {
      input.dns.clear();
      await step.action(input.setupContext, { human: () => Promise.resolve(), terminal: () => Promise.resolve(), 
        secret: async (_instruction, accept) => { asks += 1; await accept(Buffer.from("synthetic".repeat(5))); } }, signal);
    }
    assert.equal(asks, outcome.startsWith("missing") ? 1 : 0, outcome);
    if (asks > 0) assert.equal(input.dns.size, 3, "The missing DNS records were repaired after token acquisition.");
    readiness.dispose();
  }
});
