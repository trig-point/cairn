import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { configureReviewHistoryHost } from "@cairn/connector";
import { readWindowsBootIdentity } from "@cairn/host-service";
import { createReviewHistory } from "@cairn/review-store";
import { configSchema, type CairnConfigInput } from "@cairn/contract/config";
import { CODEX_LB_HOST_PORT, DEFAULT_INSTALL_SIDECAR_PORT, DEFAULT_INSTALL_TUNNEL_NAME, DEFAULT_INSTALL_UPLINK_PORT, DEFAULT_INSTALL_WEBHOOK_PORT, hostInstallMode, LOCAL_HOST_TUNNEL_NAME_PLACEHOLDER, LOOPBACK_BIND_HOST, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { codexLoginPaths } from "../src/codex-lb-logins.ts";
import { planHostConfig, resolveHostInstallRequest } from "../src/host-install-config.ts";
import type { HostInstallRequest } from "../src/install-types.ts";
import type { ModelGatewayDockerAdapter } from "../src/model-gateway-runtime.ts";
import { parseSetupAnswers } from "../src/setup-answer-schema.ts";
import { setupHostRequest } from "../src/setup-host.ts";
import { setupReviewHistoryStep } from "../src/setup-reviews.ts";
import { runSetupSteps } from "../src/setup-runner.ts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { madeUpEnvironment } from "../../../test-support/made-up-environment.mts";

const DOMAIN = ["example", "test"].join(".");
const WEBHOOK_HOSTNAME = `webhooks.${DOMAIN}`;
const SAVED_WEBHOOK_PORT = 9100;
const BROWSER_RULE = `hostname: "browser.${DOMAIN}" service: http://${LOOPBACK_BIND_HOST}:${DEFAULT_INSTALL_SIDECAR_PORT}`;
const UPLINK_RULE = `hostname: "uplink.${DOMAIN}" service: http://${LOOPBACK_BIND_HOST}:${DEFAULT_INSTALL_UPLINK_PORT}`;
const CATCH_ALL = "service: http_status:404";
const webhookRule = (port: number) => `hostname: "${WEBHOOK_HOSTNAME}" service: http://${LOOPBACK_BIND_HOST}:${port}`;
const rules = (tunnelText: string | undefined): string[] =>
  tunnelText!.slice(tunnelText!.indexOf("ingress:\n") + "ingress:\n".length).split("  - ").filter(Boolean).map((rule) => rule.trim().split(/\n\s+/u).join(" "));

const realEnvironment = { ...process.env };

async function setupPlan(context: TestContext, docker: ModelGatewayDockerAdapter = ABSENT_DOCKER) {
  const home = await mkdtemp(join(tmpdir(), "cairn-webhook-ingress-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const environment = madeUpEnvironment(home);
  Object.assign(process.env, environment);
  context.after(() => {
    for (const name of Object.keys(environment)) {
      const value = realEnvironment[name];
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  const credentials = join(home, "tunnel.json");
  await writeFile(credentials, "");
  const paths = resolveHostInstallPaths(environment, "fixture");
  const installContext = { docker, environment, platform: "linux" as const, repositoryRoot: home, servicePrefix: "cairn.", runningNodeVersion: process.version };
  const answers = (webhookHostname?: string, gatewayClaudePort?: number) => parseSetupAnswers({ version: 1, role: "host", nodeId: "fixture", agents: ["codex"],
    gatewayKinds: gatewayClaudePort === undefined ? [] : ["claude"], ...(gatewayClaudePort === undefined ? {} : { gatewayClientPorts: { claude: gatewayClaudePort } }),
    destination: { hostNodeId: "fixture", uplinkUrl: `wss://uplink.${DOMAIN}/connector`, reviewResearchHost: "fixture", modelGatewayMachine: gatewayClaudePort === undefined ? null : "gateway" },
    cloudflare: { domain: DOMAIN, browserHostname: `browser.${DOMAIN}`, uplinkHostname: `uplink.${DOMAIN}`, ...(gatewayClaudePort === undefined ? {} : { relayHostname: `relay.${DOMAIN}` }),
      ...(webhookHostname === undefined ? {} : { webhookHostname }), allowedEmail: `tester@${DOMAIN}` } });
  const request = (webhookHostname?: string, installOnly = false, gatewayClaudePort?: number) => setupHostRequest(answers(webhookHostname, gatewayClaudePort), installOnly ? undefined : ["--tunnel-id", "00000000-0000-4000-8000-000000000001", "--tunnel-credentials-file", credentials, "--access-team-domain", `team.${DOMAIN}`, "--access-audience-tag", "a".repeat(64)]);
  const planRequest = async (installRequest: HostInstallRequest, services: boolean | "webhook" = false) => {
    const problems: string[] = [];
    const planned = await planHostConfig(installRequest, installContext, paths, problems, services === "webhook" ? services : services ? "services" : "check");
    return { planned, problems };
  };
  const plan = (webhookHostname?: string, installOnly = false, gatewayClaudePort?: number) => planRequest(request(webhookHostname, installOnly, gatewayClaudePort));
  const save = async (planned: NonNullable<Awaited<ReturnType<typeof plan>>["planned"]>, config: object = planned.config) => {
    await mkdir(dirname(paths.configPath), { recursive: true });
    await mkdir(dirname(paths.publisherConfigPath), { recursive: true });
    await writeFile(paths.configPath, `${JSON.stringify(config, null, 2)}\n`);
    await writeFile(paths.publisherConfigPath, planned.publisherText);
  };
  const waits: string[] = [];
  const progress = { isTerminal: false, write: (text: string) => { waits.push(text.trimEnd()); } };
  const reviewStep = async () => {
    const lines: string[] = [];
    const print = (line: string) => { lines.push(line); };
    const { exitCode } = await runSetupSteps([setupReviewHistoryStep(print, progress)], { answers: answers(), environment, platform: installContext.platform, repositoryRoot: home }, { print });
    return { exitCode, lines };
  };
  return { home, environment, paths, plan, planRequest, request, save, reviewStep, waits, database: join(home, ".cache", "cairn", "reviews.db") };
}

void test("a fresh host config stores the trimmed operator email with its original case", async (context) => {
  const { planRequest, request } = await setupPlan(context);
  const email = `Tester@${DOMAIN}`;
  const { planned, problems } = await planRequest({ ...request(), accessOperatorEmail: ` ${email} ` });
  assert.deepEqual(problems, []);
  const serialized = JSON.parse(planned!.configText) as CairnConfigInput;
  assert.equal(serialized.sidecar.access?.operatorEmail, email);
});

void test("an older Access config gains the operator email without overwrite", async (context) => {
  const { plan, planRequest, request, save } = await setupPlan(context);
  const withoutEmail = { ...request() };
  delete withoutEmail.accessOperatorEmail;
  const { planned: older, problems: olderProblems } = await planRequest(withoutEmail);
  assert.deepEqual(olderProblems, []);
  assert.equal(older!.config.sidecar.access?.operatorEmail, undefined);
  await save(older!);
  const { planned, problems } = await plan();
  assert.deepEqual(problems, []);
  assert.equal(planned?.config.sidecar.access?.operatorEmail, `tester@${DOMAIN}`);
});

void test("a host rerun with the Access flags keeps its saved operator email when the email flag is omitted", async (context) => {
  const { planRequest, request, save } = await setupPlan(context);
  const withoutEmail = { ...request() };
  delete withoutEmail.accessOperatorEmail;
  const email = `Saved@${DOMAIN}`;
  const { planned: first, problems: firstProblems } = await planRequest({ ...withoutEmail, accessOperatorEmail: email });
  assert.deepEqual(firstProblems, []);
  await save(first!);
  const { planned, problems } = await planRequest(withoutEmail);
  assert.deepEqual(problems, []);
  assert.equal(planned?.config.sidecar.access?.operatorEmail, email);
});

void test("changing a saved operator email requires overwrite", async (context) => {
  const { plan, planRequest, request, save } = await setupPlan(context);
  const { planned: first, problems: firstProblems } = await plan();
  assert.deepEqual(firstProblems, []);
  await save(first!);
  const replacement = { ...request(), accessOperatorEmail: `Replacement@${DOMAIN}` };
  assert.deepEqual((await planRequest(replacement)).problems, ["sidecar.access.operatorEmail requires --overwrite"]);
  const { planned, problems } = await planRequest({ ...replacement, overwrite: true });
  assert.deepEqual(problems, []);
  assert.equal(planned?.config.sidecar.access?.operatorEmail, replacement.accessOperatorEmail);
});

void test("setup routes a webhook hostname to the loopback listener ahead of the catch-all, and adds no rule without one", async (context) => {
  for (const webhookHostname of [undefined, WEBHOOK_HOSTNAME]) {
    await context.test(webhookHostname ?? "no webhook hostname", async (subtest) => {
      const { planned, problems } = await (await setupPlan(subtest)).plan(webhookHostname);
      assert.deepEqual(problems, []);
      const expected = webhookHostname === undefined ? [] : [webhookRule(DEFAULT_INSTALL_WEBHOOK_PORT)];
      assert.deepEqual(rules(planned?.tunnelText), [BROWSER_RULE, UPLINK_RULE, ...expected, CATCH_ALL]);
      assert.equal(planned?.config.tunnel.webhookHostname, webhookHostname);
      assert.deepEqual(planned?.config.sidecar.webhooks, webhookHostname === undefined ? undefined : { port: DEFAULT_INSTALL_WEBHOOK_PORT });
    });
  }
});

void test("a reinstall, connect or install-only, keeps one webhook rule on the saved listener port", async (context) => {
  const { paths, plan, save } = await setupPlan(context);
  const first = (await plan(WEBHOOK_HOSTNAME)).planned!;
  await save(first, { ...first.config, sidecar: { ...first.config.sidecar, webhooks: { port: SAVED_WEBHOOK_PORT } } });
  for (const [webhookHostname, installOnly] of [[WEBHOOK_HOSTNAME, false], [undefined, false], [WEBHOOK_HOSTNAME, true]] as const) {
    const { planned, problems } = await plan(webhookHostname, installOnly);
    assert.deepEqual(problems, []);
    assert.deepEqual(rules(planned?.tunnelText), [BROWSER_RULE, UPLINK_RULE, webhookRule(SAVED_WEBHOOK_PORT), CATCH_ALL]);
    assert.deepEqual(JSON.parse(planned!.configText), JSON.parse(await readFile(paths.configPath, "utf8")));
  }
});

void test("install-only publishes no new webhook route; the connect request after the Access check does", async (context) => {
  const { plan, save } = await setupPlan(context);
  await save((await plan()).planned!);
  const installOnly = (await plan(WEBHOOK_HOSTNAME, true)).planned!;
  assert.deepEqual([rules(installOnly.tunnelText), installOnly.config.tunnel.webhookHostname], [[BROWSER_RULE, UPLINK_RULE, CATCH_ALL], undefined]);
  assert.deepEqual(rules((await plan(WEBHOOK_HOSTNAME)).planned!.tunnelText), [BROWSER_RULE, UPLINK_RULE, webhookRule(DEFAULT_INSTALL_WEBHOOK_PORT), CATCH_ALL]);
});

void test("a saved webhook block with a sender section or a bad port no longer fails the config, and only a valid block gets a route", async (context) => {
  const linear = { connectionId: "work", organizationId: "11111111-2222-4333-8444-555555555555" };
  for (const [name, block, routed] of [["sender section", { port: SAVED_WEBHOOK_PORT, linear }, true], ["bad port", { port: 80 }, false]] as const) {
    await context.test(name, async (subtest) => {
      const { paths, plan, save } = await setupPlan(subtest);
      const first = (await plan(WEBHOOK_HOSTNAME)).planned!;
      const webhooks = name === "sender section" ? { ...block, linear: { ...linear, secretPath: join(dirname(paths.configPath), "linear-webhook.secret") } } : block;
      await save(first, { ...first.config, sidecar: { ...first.config.sidecar, webhooks } });
      // Test contract corrected because: a connect run over a block the route plan rejects now refuses before writing, so the saved route is read install-only.
      const { planned, problems } = await plan(WEBHOOK_HOSTNAME, true);
      assert.deepEqual(problems, []);
      assert.deepEqual(planned?.config.sidecar.webhooks, webhooks);
      assert.deepEqual(rules(planned?.tunnelText), [BROWSER_RULE, UPLINK_RULE, ...routed ? [webhookRule(SAVED_WEBHOOK_PORT)] : [], CATCH_ALL]);
    });
  }
});

void test("a sidecar or gateway-client port equal to the webhook port refuses the connect plan and renders no webhook ingress", async (context) => {
  for (const name of ["sidecar port", "gateway client port"] as const) {
    await context.test(name, async (subtest) => {
      const { plan, save } = await setupPlan(subtest);
      let gatewayClaudePort: number | undefined;
      if (name === "sidecar port") {
        const first = (await plan()).planned!;
        await save(first, { ...first.config, sidecar: { ...first.config.sidecar, port: DEFAULT_INSTALL_WEBHOOK_PORT } });
      } else gatewayClaudePort = DEFAULT_INSTALL_WEBHOOK_PORT;
      const { planned, problems } = await plan(WEBHOOK_HOSTNAME, false, gatewayClaudePort);
      assert.ok(problems.includes(`Webhook port ${DEFAULT_INSTALL_WEBHOOK_PORT} is already used by Cairn.`), problems.join("; "));
      assert.equal(planned?.tunnelText?.includes(WEBHOOK_HOSTNAME), false);
    });
  }
});

type Settings = Pick<CairnConfigInput["sidecar"], "providerUsage"> & { connector?: NonNullable<CairnConfigInput["connector"]>["providerUsage"] };
/** Plans a Codex gateway on this host. */
async function codexGatewayPlans(context: TestContext, volumes: readonly string[] | "unlistable" = []) {
  const listings: string[] = [];
  const host = await setupPlan(context, { run: (argumentsList) => {
    listings.push(argumentsList.join(" "));
    return Promise.resolve(volumes === "unlistable" ? { exitCode: 1, stdout: "" } : { exitCode: 0, stdout: volumes.join("\n") });
  }, hostPath: (path) => Promise.resolve(path) });
  const files = codexLoginPaths(host.paths.cairnState);
  const request: HostInstallRequest = { ...host.request(), modelGatewayMachine: "fixture", modelGateway: true, modelGatewayKinds: ["codex"], relayHostname: `relay.${DOMAIN}` };
  const settings = ({ config }: { config: CairnConfigInput }): Settings => ({ providerUsage: config.sidecar.providerUsage, connector: config.connector?.providerUsage });
  const added: Settings = { providerUsage: { codex: { mode: "managed" } },
    connector: { codex: { port: CODEX_LB_HOST_PORT, guestPasswordPath: files.guest, adminLoginPath: files.operator } } };
  const loginFile = async (path: string) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, "{}"); };
  const ownLogins = async () => (await host.plan()).planned!;
  return { ...host, listings, files, request, settings, added, loginFile, ownLogins };
}
const NO_SETTINGS: Settings = { providerUsage: undefined, connector: undefined };

void test("a new Codex gateway host gets both Codex usage settings with the paths of Cairn's logins, and planning writes nothing", async (context) => {
  const { home, planRequest, request, settings, added } = await codexGatewayPlans(context);
  const before = await readdir(home, { recursive: true });
  const { planned, problems } = await planRequest(request);
  assert.deepEqual(problems, []);
  const written = JSON.parse(planned!.configText) as CairnConfigInput;
  configSchema.parse(written);
  assert.deepEqual(settings({ config: written }), added);
  assert.equal(planned!.codexUsageAdded, "connector.providerUsage.codex and sidecar.providerUsage.codex");
  assert.deepEqual(await readdir(home, { recursive: true }), before);
});

// The install makes the Operator's file again from the saved logins.
for (const [logins, file, expected] of [["no login of Cairn's", undefined, false], ["the Operator's file", "operator", true], ["only the saved logins", "saved", true]] as const)
void test(`a kept codex-lb volume with ${logins} gets ${expected ? "both settings" : "no settings"}`, async (context) => {
  const { files, loginFile, planRequest, request, settings, added } = await codexGatewayPlans(context, ["codex-lb-data"]);
  if (file !== undefined) await loginFile(files[file]);
  const { planned, problems } = await planRequest(request);
  assert.deepEqual(problems, []);
  assert.deepEqual(settings(planned!), expected ? added : NO_SETTINGS);
});

void test("a Docker that cannot list volumes refuses the plan", async (context) => {
  const { planRequest, request } = await codexGatewayPlans(context, "unlistable");
  assert.deepEqual((await planRequest(request)).problems, ["Docker could not inspect named volume codex-lb-data."]);
});

for (const [name, change] of [
  ["removed", () => ({ providerUsage: undefined, connector: undefined })],
  ["one removed", (added) => ({ ...added, connector: undefined })],
  ["turned off", (added) => ({ ...added, providerUsage: { codex: { mode: "off" } } })],
  ["a person's own", () => ({ providerUsage: { codex: { mode: "explicit", nodeId: "other" } }, connector: { codex: { port: 2460, guestPasswordPath: join(tmpdir(), "own") } } })],
] as readonly (readonly [string, (added: Settings) => Settings])[]) void test(`a rerun leaves Codex usage settings that are ${name} as they are`, async (context) => {
  const { listings, planRequest, request, save, settings, added } = await codexGatewayPlans(context);
  const { planned } = await planRequest(request);
  const { providerUsage, connector } = change(added);
  const kept = structuredClone(planned!.config);
  Object.assign(kept.sidecar, { providerUsage });
  Object.assign(kept.connector!, { providerUsage: connector });
  await save(planned!, kept);
  listings.length = 0;
  const rerun = await planRequest(request);
  assert.deepEqual(rerun.problems, []);
  assert.deepEqual(settings(rerun.planned!), settings({ config: kept }));
  assert.equal(rerun.planned!.codexUsageAdded, undefined);
  assert.deepEqual(listings, []);
});

void test("a host that adds a Codex gateway gets both settings beside the usage settings it has for Claude", async (context) => {
  const { ownLogins, planRequest, request, save, settings, added } = await codexGatewayPlans(context);
  const older = await ownLogins();
  const claude = { sidecar: { mode: "explicit", nodeId: "fixture" }, connector: { port: 3457 } } as const;
  await save(older, { ...older.config, sidecar: { ...older.config.sidecar, providerUsage: { claude: claude.sidecar } },
    connector: { ...older.config.connector, providerUsage: { claude: claude.connector } } });
  const { planned, problems } = await planRequest(request);
  assert.deepEqual(problems, []);
  assert.deepEqual(settings(planned!), { providerUsage: { claude: claude.sidecar, ...added.providerUsage }, connector: { claude: claude.connector, ...added.connector } });
});

for (const [name, sidecar, connector] of [
  ["has Codex usage off", { providerUsage: { codex: { mode: "off" } } }, {}],
  ["has a person's Codex reader", {}, { providerUsage: { codex: { port: 2460, guestPasswordPath: join(tmpdir(), "own") } } }],
  ["runs its owner's codex-lb image", {}, { codexGatewayImage: `sha256:${"d".repeat(64)}` }],
] as const) void test(`a host that ${name} gets no other settings with its new Codex gateway`, async (context) => {
  const { ownLogins, planRequest, request, save, settings } = await codexGatewayPlans(context);
  const older = await ownLogins();
  await save(older, { ...older.config, sidecar: { ...older.config.sidecar, ...sidecar }, connector: { ...older.config.connector, ...connector } });
  const { planned, problems } = await planRequest(request);
  assert.deepEqual(problems, []);
  assert.deepEqual(settings(planned!), { ...NO_SETTINGS, ...sidecar, connector: "providerUsage" in connector ? connector.providerUsage : undefined });
});

/** The same gateway on a member. */
function onMember(request: HostInstallRequest): HostInstallRequest {
  const elsewhere = { ...request, modelGatewayMachine: "gateway" };
  delete elsewhere.modelGateway;
  return elsewhere;
}

void test("a gateway without Codex, here or on a member, gets no Codex usage settings", async (context) => {
  const { listings, planRequest, request, settings } = await codexGatewayPlans(context);
  for (const other of [{ ...request, modelGatewayKinds: ["claude"] }, { ...onMember(request), modelGatewayKinds: ["claude"] }] satisfies HostInstallRequest[]) {
    const { planned, problems } = await planRequest(other);
    assert.deepEqual(problems, []);
    assert.deepEqual(settings(planned!), NO_SETTINGS);
  }
  assert.deepEqual(listings, []);
});

const MANAGED = { codex: { mode: "managed" } } as const;
for (const [name, saved, expected] of [
  ["left alone", MANAGED, MANAGED],
  ["removed", undefined, undefined],
  ["turned off", { codex: { mode: "off" } }, { codex: { mode: "off" } }],
] as const) void test(`CAI-6954 the host reads a new Codex gateway on a member through it, and a rerun keeps the setting ${name}`, async (context) => {
  const { listings, planRequest, request, save, settings } = await codexGatewayPlans(context);
  const { planned, problems } = await planRequest(onMember(request));
  assert.deepEqual(problems, []);
  assert.deepEqual([settings(planned!), planned!.codexUsageAdded], [{ providerUsage: MANAGED, connector: undefined }, "sidecar.providerUsage.codex"]);
  await save(planned!, { ...planned!.config, sidecar: { ...planned!.config.sidecar, providerUsage: saved } });
  const rerun = await planRequest(onMember(request));
  assert.deepEqual([rerun.problems, settings(rerun.planned!).providerUsage, rerun.planned!.codexUsageAdded], [[], expected, undefined]);
  // The host cannot see the member's Docker.
  assert.deepEqual(listings, []);
});

void test("CAI-6954 a Codex gateway that moves from a member to this host gets the reader it needs here", async (context) => {
  const { planRequest, request, save, settings, added } = await codexGatewayPlans(context);
  const { planned } = await planRequest(onMember(request));
  await save(planned!, planned!.config);
  const moved = await planRequest({ ...request, overwrite: true });
  assert.deepEqual([moved.problems, settings(moved.planned!), moved.planned!.codexUsageAdded], [[], added, "connector.providerUsage.codex"]);
});

void test("CAI-6954 a host whose usage setting is a person's own keeps it when a member becomes the Codex gateway", async (context) => {
  const { ownLogins, planRequest, request, save, settings } = await codexGatewayPlans(context);
  const older = await ownLogins(), providerUsage = { codex: { mode: "explicit", nodeId: "other" } } as const;
  await save(older, { ...older.config, sidecar: { ...older.config.sidecar, providerUsage } });
  const { planned, problems } = await planRequest(onMember(request));
  assert.deepEqual([problems, settings(planned!), planned!.codexUsageAdded], [[], { providerUsage, connector: undefined }, undefined]);
});

const REVIEW_STEP_DONE = { exitCode: 0, lines: ["review-history: Checked"] };

void test("setup leaves a host's review setting and database as they are, also when another machine keeps them", async (context) => {
  for (const own of [true, false]) {
    const { database, plan, reviewStep, save } = await setupPlan(context);
    const reviewHistory = own ? { dataHostNodeId: "fixture", databasePath: database, judgeWrites: true, serveOnDataHost: true } : { dataHostNodeId: "another" };
    const { planned: first } = await plan();
    await save(first!, { ...first!.config, reviewHistory });
    if (own) createReviewHistory(database);
    const before = own ? await readFile(database) : undefined;
    for (let run = 0; run < 2; run += 1) {
      assert.deepEqual(await reviewStep(), REVIEW_STEP_DONE);
      const { planned, problems } = await plan();
      assert.deepEqual([problems, planned!.config.reviewHistory], [[], reviewHistory]);
    }
    if (own) assert.deepEqual(await readFile(database), before);
    else await assert.rejects(readFile(database), { code: "ENOENT" });
  }
});

void test("a new host stores a review round and reads it back, and a second setup or a plain install changes nothing", async (context) => {
  const { database, environment, plan, planRequest, request, reviewStep, save, waits } = await setupPlan(context);
  assert.deepEqual(await reviewStep(), { exitCode: 0, lines: ["This host now stores review results.", "review-history: Checked"] });
  for (const wait of ["checking the review database", "creating the review database"]) assert.ok(waits.includes(`cairn: ${wait}`), waits.join("\n"));
  const { planned, problems } = await plan();
  assert.deepEqual([problems, planned!.config.reviewHistory], [[], { dataHostNodeId: "fixture", databasePath: database, serveOnDataHost: true }]);
  await save(planned!);
  const saved = configSchema.parse(planned!.config);
  // The host reads this once at its start; a remembered answer saves a PowerShell start on Windows.
  readWindowsBootIdentity(() => "1/2026-01-01T00:00:00.0000000Z");
  // The corpus step, which runs later, names the canonical node.
  const route = await configureReviewHistoryHost({ config: { ...saved, corpus: { ...saved.corpus, canonicalNodeId: "fixture" } }, nodeId: "fixture", environment,
    relayRead: () => assert.fail("no relay read"), localReader: { call: () => assert.fail("no corpus read") } });
  const serve = (operation: object) => route!.serve!({ requestId: "one", dataHostNodeId: "fixture", callerNodeId: "fixture", operation } as Parameters<NonNullable<NonNullable<typeof route>["serve"]>>[0]);
  const stored = await serve({ name: "review_record", operationId: "first-round", arguments: { repo: "example/repo", correlationId: "first-round", targetRef: "head", changedFiles: [], findings: [],
    census: [{ seatId: "codex", inspected: [], outcome: { status: "reviewed", text: "VERDICT: SHIP", usage: null } }] } });
  assert.ok(stored.outcome === "tool-result" && stored.result.isError !== true, JSON.stringify(stored));
  assert.match(JSON.stringify(await serve({ name: "review_query", arguments: { repo: "example/repo" } })), /first-round/u);
  const before = await readFile(database);
  assert.deepEqual(await reviewStep(), REVIEW_STEP_DONE);
  const { keepReviewHistory, ...plainInstall } = request();
  assert.equal(keepReviewHistory, true);
  for (const again of [await plan(), await planRequest(plainInstall)]) assert.equal(again.planned!.configText, planned!.configText);
  assert.deepEqual(await readFile(database), before);
  assert.deepEqual(await readdir(dirname(database)), ["reviews.db"]);
});

void test("a plain install adds no review setting", async (context) => {
  const { planRequest, request, reviewStep } = await setupPlan(context);
  await reviewStep();
  const { keepReviewHistory, ...plainInstall } = request();
  assert.equal(keepReviewHistory, true);
  assert.equal((await planRequest(plainInstall)).planned!.config.reviewHistory, undefined);
});

void test("a host without the setting keeps a cleanly closed WAL database and names it", async (context) => {
  const { database, plan, reviewStep } = await setupPlan(context);
  createReviewHistory(database);
  const wal = new DatabaseSync(database);
  wal.exec("PRAGMA journal_mode = WAL");
  wal.close();
  const before = await readFile(database);
  assert.deepEqual(await reviewStep(), REVIEW_STEP_DONE);
  assert.equal((await plan()).planned!.config.reviewHistory?.databasePath, database);
  assert.deepEqual([await readFile(database), await readdir(dirname(database))], [before, ["reviews.db"]]);
});

void test("setup names a review database it can't use in one line, finishes and keeps the file", async (context) => {
  const { database, plan, reviewStep } = await setupPlan(context);
  await mkdir(dirname(database), { recursive: true });
  await writeFile(database, "not a database".repeat(20));
  assert.deepEqual(await reviewStep(), { exitCode: 0, lines: [`Review results are not stored: Cairn can't use ${database} (Review history is not a SQLite database)`, "review-history: Checked"] });
  assert.equal((await plan()).planned!.config.reviewHistory, undefined);
  assert.equal(await readFile(database, "utf8"), "not a database".repeat(20));
});

void test("setup names this host's missing review database in one line and leaves its setting", async (context) => {
  const { database, paths, plan, reviewStep, save } = await setupPlan(context);
  const reviewHistory = { dataHostNodeId: "fixture", databasePath: database, serveOnDataHost: true };
  const { planned: first } = await plan();
  await save(first!, { ...first!.config, reviewHistory });
  const before = await readFile(paths.configPath);
  assert.deepEqual(await reviewStep(), { exitCode: 0, lines: [`Review results are not stored: ${database} is missing`, "review-history: Checked"] });
  assert.deepEqual((await plan()).planned!.config.reviewHistory, reviewHistory);
  assert.deepEqual(await readFile(paths.configPath), before);
  await assert.rejects(readFile(database), { code: "ENOENT" });
});

void test("setup doesn't name a read-only review database in the config", async (context) => {
  const { database, plan, reviewStep } = await setupPlan(context);
  createReviewHistory(database);
  await chmod(database, 0o400);
  const step = await reviewStep();
  const { planned } = await plan();
  await chmod(database, 0o600);
  assert.deepEqual(step, { exitCode: 0, lines: [`Review results are not stored: Cairn can't use ${database} (Review history file is not writable)`, "review-history: Checked"] });
  assert.equal(planned!.config.reviewHistory, undefined);
});

void test("a setup case gives the home folder back to the next one", async (context) => {
  const before = homedir();
  await context.test("a case with its own home", async (subtest) => {
    const { home } = await setupPlan(subtest);
    assert.equal(homedir(), home);
  });
  assert.equal(homedir(), before);
});

void test("a host mode changes only from local with complete web settings", async (context) => {
  const { planRequest, request, save } = await setupPlan(context);
  const plain: HostInstallRequest = { role: "host", nodeId: "fixture", overwrite: false };
  const omitted = await planRequest(plain);
  assert.equal(omitted.planned, undefined);
  assert.ok(omitted.problems.includes("Use --local for setup on this computer only."));
  assert.ok(omitted.problems.includes("missing browserOrigin") && omitted.problems.includes("missing uplinkHostname"), omitted.problems.join("; "));

  const localFirst = await planRequest({ ...plain, local: true });
  assert.deepEqual(localFirst.problems, []);
  const parsedLocal = configSchema.parse(localFirst.planned!.config);
  assert.equal(hostInstallMode(parsedLocal), "local");
  assert.deepEqual(parsedLocal.sidecar.allowedOrigins, [`http://localhost:${DEFAULT_INSTALL_SIDECAR_PORT}`]);
  assert.deepEqual(parsedLocal.tunnel, { name: LOCAL_HOST_TUNNEL_NAME_PLACEHOLDER });
  assert.equal(localFirst.planned!.tunnelText, undefined);
  await save(localFirst.planned!);

  const localRerun = await planRequest(plain);
  assert.deepEqual(localRerun.problems, []);
  assert.equal(hostInstallMode(configSchema.parse(localRerun.planned!.config)), "local");

  for (const overwrite of [false, true]) {
    for (const missing of ["browserOrigin", "uplinkHostname", "accessTeamDomain", "accessAudienceTag", "accessOperatorEmail", "tunnelId", "tunnelCredentialsFile"] as const) {
      const partial = { ...request(), overwrite };
      delete partial[missing];
      assert.deepEqual(await planRequest(partial, true), { planned: undefined, problems: [`A local host upgrade requires complete web address settings; missing ${missing}.`] });
    }
  }
  for (const extra of [{ cloudflared: "/test/cloudflared" }, { tunnelName: "custom" }]) assert.match((await planRequest({ ...plain, ...extra })).problems[0]!, /on a local host; uninstall first/u);
  const complete = { ...request() };
  delete complete.tunnelName;
  const upgrade = await planRequest(complete, true);
  assert.match((await planRequest({ ...complete, updateHold: true }, true)).problems[0]!, /cannot run with --update-hold/u);
  assert.match((await planRequest({ ...complete, modelGatewayKinds: ["claude"] }, true)).problems[0]!, /Set up model gateways after/u);
  for (const browserOrigin of [`http://localhost:${DEFAULT_INSTALL_SIDECAR_PORT}`, "https://[::1]", "bad origin"])
    assert.match((await planRequest({ ...complete, browserOrigin }, true)).problems[0]!, /public HTTPS/u);
  assert.deepEqual(upgrade.problems, []);
  assert.equal(upgrade.planned!.config.tunnel.name, DEFAULT_INSTALL_TUNNEL_NAME);
  assert.equal(upgrade.planned!.config.sidecar.hostMode, undefined);
  assert.deepEqual(configSchema.parse(upgrade.planned!.config).sidecar.allowedOrigins, [complete.browserOrigin]);
  await save(localFirst.planned!, { ...localFirst.planned!.config, tunnel: { name: "custom" } });
  assert.deepEqual((await planRequest({ ...complete, tunnelName: "different" }, true)).problems, ["tunnel.name requires --overwrite"]);

  const web = await setupPlan(context);
  const webFirst = await web.plan();
  assert.deepEqual(webFirst.problems, []);
  await web.save(webFirst.planned!);
  for (const overwrite of [false, true]) {
    const toLocal = await web.planRequest({ role: "host", nodeId: "fixture", local: true, overwrite });
    assert.equal(toLocal.planned, undefined);
    assert.deepEqual(toLocal.problems, ["Cannot use --local on a web-address host; uninstall first."]);
  }
});

void test("a local upgrade can plan webhook ingress before Access and tunnel credentials exist", async context => {
  const { planRequest, request, save } = await setupPlan(context);
  await save((await planRequest({ role: "host", nodeId: "fixture", local: true, overwrite: false })).planned!);
  const route = { ...request(WEBHOOK_HOSTNAME, true), webhookHostname: WEBHOOK_HOSTNAME };
  const { planned, problems } = await planRequest(route, "webhook");
  assert.deepEqual([planned?.webhookRoute, problems], [{ route: { hostname: WEBHOOK_HOSTNAME, port: DEFAULT_INSTALL_WEBHOOK_PORT } }, []]);
  assert.match((await planRequest(route)).problems.join("\n"), /missing accessTeamDomain, accessAudienceTag, accessOperatorEmail/u);
  assert.match((await planRequest(route, true)).problems.join("\n"), /tunnelId, tunnelCredentialsFile/u);
});

void test("explicit web-address hostMode and absent hostMode are the same host on a rerun", async (context) => {
  const { plan, planRequest, request, save } = await setupPlan(context);
  const fresh = await plan();
  assert.deepEqual(fresh.problems, []);
  assert.equal(Object.hasOwn(fresh.planned!.config.sidecar, "hostMode"), false);
  await save(fresh.planned!, { ...fresh.planned!.config, sidecar: { ...fresh.planned!.config.sidecar, hostMode: "web-address" } });
  for (const overwrite of [false, true]) {
    const rerun = await planRequest({ ...request(), overwrite });
    assert.deepEqual(rerun.problems, []);
    assert.equal(rerun.planned!.config.sidecar.hostMode, "web-address");
    assert.equal(hostInstallMode(configSchema.parse(rerun.planned!.config)), "web-address");
  }
});

void test("fresh --local install refuses when an existing install record still holds a tunnel service", async (context) => {
  const { paths, planRequest } = await setupPlan(context);
  await mkdir(dirname(paths.recordPath), { recursive: true });
  await writeFile(paths.recordPath, JSON.stringify({
    version: 1,
    services: {
      "cairn.tunnel": { target: { kind: "launchd", label: "cairn.tunnel" }, recorded: [{ path: join(paths.home, "cairn.tunnel.plist"), text: "tunnel" }], pending: null, adopted: false, appliedDigest: null },
    },
    pendingRestarts: [],
    tunnelDigest: null,
  }));
  const result = await planRequest({ role: "host", nodeId: "fixture", local: true, overwrite: false });
  assert.equal(result.planned, undefined);
  assert.deepEqual(result.problems, ["Cannot use --local with an existing tunnel service; run cairn uninstall first."]);
});

void test("resolveHostInstallRequest refuses --local over a recorded tunnel service before asking for --node-id", async (context) => {
  const { environment, paths } = await setupPlan(context);
  await mkdir(dirname(paths.recordPath), { recursive: true });
  await writeFile(paths.recordPath, JSON.stringify({
    version: 1,
    services: {
      "cairn.tunnel": { target: { kind: "launchd", label: "cairn.tunnel" }, recorded: [{ path: join(paths.home, "cairn.tunnel.plist"), text: "tunnel" }], pending: null, adopted: false, appliedDigest: null },
    },
    pendingRestarts: [],
    tunnelDigest: null,
  }));
  const resolved = await resolveHostInstallRequest({ role: "host", nodeId: "default-node", nodeIdDefaulted: true, local: true, overwrite: false }, environment);
  assert.deepEqual(resolved, { refused: "Cannot use --local with an existing tunnel service; run cairn uninstall first." });
});

void test("plain rerun of a local host with a recorded tunnel service refuses without mentioning --local", async (context) => {
  const { paths, planRequest, request, save } = await setupPlan(context);
  const local = await planRequest({ role: "host", nodeId: "fixture", local: true, overwrite: false });
  assert.deepEqual(local.problems, []);
  await save(local.planned!);
  await mkdir(dirname(paths.recordPath), { recursive: true });
  await writeFile(paths.recordPath, JSON.stringify({
    version: 1,
    services: {
      "cairn.tunnel": { target: { kind: "launchd", label: "cairn.tunnel" }, recorded: [{ path: join(paths.home, "cairn.tunnel.plist"), text: "tunnel" }], pending: null, adopted: false, appliedDigest: null },
    },
    pendingRestarts: [],
    tunnelDigest: null,
  }));
  const rerun = await planRequest({ role: "host", nodeId: "fixture", overwrite: false });
  assert.equal(rerun.planned, undefined);
  assert.deepEqual(rerun.problems, ["Cannot keep local host mode with an existing tunnel service; run cairn uninstall first."]);
  assert.match((await planRequest(request(), true)).problems[0]!, /Cannot upgrade a local host with an existing tunnel service/u);
});
