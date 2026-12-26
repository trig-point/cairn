import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { configSchema, type CairnConfigInput } from "@cairn/contract/config";
import { CODEX_LB_HOST_PORT, DEFAULT_INSTALL_SIDECAR_PORT, DEFAULT_INSTALL_UPLINK_PORT, DEFAULT_INSTALL_WEBHOOK_PORT, LOOPBACK_BIND_HOST, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { codexLoginPaths } from "../src/codex-lb-logins.ts";
import { planHostConfig } from "../src/host-install-config.ts";
import type { HostInstallRequest } from "../src/install-types.ts";
import type { ModelGatewayDockerAdapter } from "../src/model-gateway-runtime.ts";
import { parseSetupAnswers } from "../src/setup-answer-schema.ts";
import { setupHostRequest } from "../src/setup-host.ts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";

const DOMAIN = ["example", "test"].join(".");
const WEBHOOK_HOSTNAME = `webhooks.${DOMAIN}`;
const SAVED_WEBHOOK_PORT = 9100;
const BROWSER_RULE = `hostname: "browser.${DOMAIN}" service: http://${LOOPBACK_BIND_HOST}:${DEFAULT_INSTALL_SIDECAR_PORT}`;
const UPLINK_RULE = `hostname: "uplink.${DOMAIN}" service: http://${LOOPBACK_BIND_HOST}:${DEFAULT_INSTALL_UPLINK_PORT}`;
const CATCH_ALL = "service: http_status:404";
const webhookRule = (port: number) => `hostname: "${WEBHOOK_HOSTNAME}" service: http://${LOOPBACK_BIND_HOST}:${port}`;
const rules = (tunnelText: string | undefined): string[] =>
  tunnelText!.slice(tunnelText!.indexOf("ingress:\n") + "ingress:\n".length).split("  - ").filter(Boolean).map((rule) => rule.trim().split(/\n\s+/u).join(" "));

async function setupPlan(context: TestContext, docker: ModelGatewayDockerAdapter = ABSENT_DOCKER) {
  const home = await mkdtemp(join(tmpdir(), "cairn-webhook-ingress-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const environment = { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") };
  const credentials = join(home, "tunnel.json");
  await writeFile(credentials, "");
  const paths = resolveHostInstallPaths(environment, "fixture");
  const installContext = { docker, environment, platform: "linux" as const, repositoryRoot: home, servicePrefix: "cairn.", runningNodeVersion: process.version };
  const request = (webhookHostname?: string, installOnly = false, gatewayClaudePort?: number) => setupHostRequest(parseSetupAnswers({ version: 1, role: "host", nodeId: "fixture", agents: ["codex"],
    gatewayKinds: gatewayClaudePort === undefined ? [] : ["claude"], ...(gatewayClaudePort === undefined ? {} : { gatewayClientPorts: { claude: gatewayClaudePort } }),
    destination: { hostNodeId: "fixture", uplinkUrl: `wss://uplink.${DOMAIN}/connector`, reviewResearchHost: "fixture", modelGatewayMachine: gatewayClaudePort === undefined ? null : "gateway" },
    cloudflare: { domain: DOMAIN, browserHostname: `browser.${DOMAIN}`, uplinkHostname: `uplink.${DOMAIN}`, ...(gatewayClaudePort === undefined ? {} : { relayHostname: `relay.${DOMAIN}` }),
      ...(webhookHostname === undefined ? {} : { webhookHostname }), allowedEmail: `tester@${DOMAIN}` } }),
  installOnly ? undefined : ["--tunnel-id", "00000000-0000-4000-8000-000000000001", "--tunnel-credentials-file", credentials, "--access-team-domain", `team.${DOMAIN}`, "--access-audience-tag", "a".repeat(64)]);
  const planRequest = async (installRequest: HostInstallRequest) => {
    const problems: string[] = [];
    const planned = await planHostConfig(installRequest, installContext, paths, problems);
    return { planned, problems };
  };
  const plan = (webhookHostname?: string, installOnly = false, gatewayClaudePort?: number) => planRequest(request(webhookHostname, installOnly, gatewayClaudePort));
  const save = async (planned: NonNullable<Awaited<ReturnType<typeof plan>>["planned"]>, config: object = planned.config) => {
    await mkdir(dirname(paths.configPath), { recursive: true });
    await mkdir(dirname(paths.publisherConfigPath), { recursive: true });
    await writeFile(paths.configPath, `${JSON.stringify(config, null, 2)}\n`);
    await writeFile(paths.publisherConfigPath, planned.publisherText);
  };
  return { home, paths, plan, planRequest, request, save };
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
