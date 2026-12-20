#!/usr/bin/env node
import { discoverLaunchdLabels, runLaunchdListing } from "../src/uninstall-services.ts";
import { createModelGatewayDockerAdapter } from "../src/model-gateway-install.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import WebSocket from "ws";
import { FLEET_REFUSAL_HEADER } from "@cairn/contract/fleet";
import { SETUP_CLOUDFLARE_TUNNEL_SUFFIX } from "@cairn/contract/config";
import { preflightAdmission } from "../src/admission-probe.ts";
import { createCloudflareClient, readCloudflareToken, record } from "../src/setup/cloudflare-client.ts";
import { setupHostSteps, setupHostRequest } from "../src/setup-host.ts";
import { setupJoinPrinter } from "../src/setup-join.ts";
import { checkHostReachability, createSetupHostRuntime } from "../src/setup-host-runtime.ts";
import { runSetupSteps } from "../src/setup-runner.ts";
import { setupAnswersStep } from "../src/setup-answers.ts";
import { emitHelperRun } from "../src/command-telemetry.ts";
import { runSetupCommand } from "../src/setup-command.ts";
import { gitGlobalConfig, windowsUserPath } from "../src/uninstall-bootstrap.ts";
import { runUninstallCommand } from "../src/uninstall.ts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";

const [repositoryRoot, scratch, tokenFile, zoneName, allowedEmail, corpusRepository, extra] = process.argv.slice(2);
if (process.platform !== "darwin" || !repositoryRoot || !scratch?.startsWith("/private/tmp/setup-test-") || !tokenFile || !zoneName || !allowedEmail || !corpusRepository || extra !== undefined) throw new Error("Pass checkout, scratch, token, zone, email and corpus URL.");
const runId = `setup-test-2860-${randomBytes(4).toString("hex")}`;
await mkdir(scratch, { mode: 0o700 });
const token = await readCloudflareToken(tokenFile);
const client = createCloudflareClient(token); token.fill(0);
async function listResources(path: string, signal?: AbortSignal): Promise<unknown[]> {
  const results: unknown[] = [];
  for (let page = 1; page <= 100; page += 1) {
    const response = await client.request(`${path}${path.includes("?") ? "&" : "?"}per_page=50&page=${page}`, { signal });
    assert.ok(Array.isArray(response.result));
    const values: unknown[] = response.result;
    results.push(...values);
    process.stdout.write(`${JSON.stringify({ list: path, count: values.length, result_info: response.result_info })}\n`);
    if (values.length < 50) return results;
  }
  throw new Error("Resource listing did not finish.");
}
const attempted: { endpoint: string; matches: (value: Record<string, unknown>) => boolean }[] = [];
async function createResource(endpoint: string, body: Record<string, unknown>, matches: (value: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
  assert.equal((await listResources(endpoint, controller.signal)).filter(record).filter(matches).length, 0);
  attempted.push({ endpoint, matches });
  process.stdout.write(`${JSON.stringify({ create: endpoint, name: body.name, domain: body.domain })}\n`);
  const result = (await client.request(endpoint, { method: "POST", body, signal: controller.signal })).result;
  assert.ok(record(result) && typeof result.id === "string");
  process.stdout.write(`${JSON.stringify({ created: endpoint, id: result.id })}\n`);
  return result;
}
async function removeResources(): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (const { endpoint, matches } of [...attempted].reverse()) {
    try {
      const owned = (await listResources(endpoint)).filter(record).filter(matches);
      for (const resource of owned) {
        assert.equal(typeof resource.id, "string");
        await client.request(`${endpoint}/${String(resource.id)}`, { method: "DELETE" });
      }
      assert.equal((await listResources(endpoint)).filter(record).filter(matches).length, 0, `Resource deletion unconfirmed: ${endpoint}`);
    } catch (error) { failures.push(error); }
  }
  return failures;
}
function sanitizedLocation(location: string): string {
  const redirect = new URL(location);
  const audience = redirect.searchParams.get("kid");
  redirect.search = "";
  if (audience !== null) redirect.searchParams.set("kid", audience);
  return redirect.href;
}
const captures: unknown[] = [];
const controller = new AbortController();
const ceiling = setTimeout(() => controller.abort(), 600_000);
let installed = false;
let attemptedInstall = false;
let installWork: Promise<void> | undefined;
process.env.HOME = scratch;
assert.equal(homedir(), scratch);
const environment = { ...process.env, HOME: scratch, XDG_CONFIG_HOME: join(scratch, "config"), XDG_STATE_HOME: join(scratch, "state") };
const lines: string[] = [];
const started = process.hrtime.bigint();
let exitCode = 1;
const print = (line: string) => { if (line.startsWith("cairn setup --join ") || line.startsWith("On each member, ")) lines.push(line); process.stdout.write(`${line}\n`); };
async function cleanup(): Promise<void> {
  clearTimeout(ceiling);
  await installWork?.catch(() => undefined);
  const removed = attemptedInstall ? await runUninstallCommand(["--yes"], { git: gitGlobalConfig(environment), userPath: windowsUserPath, discoverLaunchdLabels: (prefix) => discoverLaunchdLabels(prefix, runLaunchdListing), docker: createModelGatewayDockerAdapter(process.platform), environment, platform: process.platform, print }) : 0;
  const failures = await removeResources();
  client.dispose();
  await emitHelperRun("smoke/setup-host.mts", started, removed === 0 && failures.length === 0 ? exitCode : 1, environment);
  if (removed === 0 && failures.length === 0) await rm(environment.HOME, { recursive: true });
  assert.equal(removed, 0, "Host uninstall must finish before scratch removal.");
  if (failures.length > 0) throw new AggregateError(failures, "Cloudflare cleanup is unconfirmed.");
  process.stdout.write(JSON.stringify({ cleanup: "confirmed" }) + "\n");
}
const failures: unknown[] = [];
try {
  process.stdout.write(`${JSON.stringify({ run: runId })}\n`);
  const zones = await listResources(`/zones?name=${encodeURIComponent(zoneName)}`, controller.signal);
  assert.equal(zones.length, 1);
  const zone = zones[0]; assert.ok(record(zone) && typeof zone.id === "string" && zone.status === "active" && record(zone.account) && typeof zone.account.id === "string");
  const account = zone.account.id;
  const organization = (await client.request(`/accounts/${account}/access/organizations`, { signal: controller.signal })).result;
  assert.ok(record(organization) && typeof organization.auth_domain === "string");
  const tunnelPath = `/accounts/${account}/cfd_tunnel`;
  const secret = randomBytes(32).toString("base64");
  const tunnel = await createResource(tunnelPath, { name: `cairn-${runId}`, tunnel_secret: secret, config_src: "local" }, (value) => value.name === `cairn-${runId}` && value.deleted_at === null);
  assert.equal(typeof tunnel.id, "string");
  const credentialsPath = join(scratch, "tunnel.json");
  await writeFile(credentialsPath, JSON.stringify({ AccountTag: account, TunnelID: tunnel.id, TunnelSecret: secret }), { mode: 0o600, flag: "wx" });
  const browserHostname = `${runId}.${zoneName}`;
  const uplinkHostname = `${runId}-uplink.${zoneName}`;
  for (const name of [browserHostname, uplinkHostname]) {
    const endpoint = `/zones/${zone.id}/dns_records`;
    await createResource(endpoint, { type: "CNAME", name, content: `${String(tunnel.id)}${SETUP_CLOUDFLARE_TUNNEL_SUFFIX}`, proxied: true, comment: `cairn-setup ${runId}` }, (value) => value.name === name);
  }
  const endpoint = `/accounts/${account}/access/apps`;
  const application = await createResource(endpoint, { name: `Cairn (${browserHostname})`, domain: browserHostname, type: "self_hosted", session_duration: "24h", policies: [{ name: "Setup test", decision: "allow", include: [{ email: { email: allowedEmail } }], precedence: 1 }] }, (value) => value.domain === browserHostname);
  assert.ok(typeof application.aud === "string" && typeof tunnel.id === "string");
  const argumentsList = ["--tunnel-id", tunnel.id, "--tunnel-credentials-file", credentialsPath, "--access-team-domain", organization.auth_domain, "--access-audience-tag", application.aud];
  const answers: SetupAnswers = { version: 1, role: "host", nodeId: runId, agents: ["claude", "codex"], gatewayKinds: [],
    destination: { hostNodeId: runId, uplinkUrl: `wss://${uplinkHostname}/connector`, reviewResearchHost: runId, corpusRepository, modelGatewayMachine: null },
    cloudflare: { domain: zoneName, browserHostname, uplinkHostname, allowedEmail } };
  const context = { answers, environment, repositoryRoot: resolve(repositoryRoot), platform: process.platform, docker: createModelGatewayDockerAdapter(process.platform) };
  const runtime = createSetupHostRuntime(context, print);
  const steps = [setupAnswersStep(answers, undefined), ...setupHostSteps({ hostInstallArguments: () => Promise.resolve(argumentsList), print, printJoin: setupJoinPrinter(print), runtime: () => ({ ...runtime,
    install: async (...parameters) => { installed = true; attemptedInstall = true; installWork = runtime.install(...parameters); await installWork; },
    reachable: (input, request, signal) => checkHostReachability(input, request, signal, async (url, options) => {
      let response: Response;
      try { response = await fetch(url, options); }
      catch (error) { captures.push({ browserFetchError: (error as { cause?: { code?: string } }).cause?.code ?? "unavailable" }); throw error; }
      const location = response.headers.get("location");
      captures.push({ status: response.status, location: location === null ? null : sanitizedLocation(location) });
      return response;
    }, (input) => preflightAdmission({ ...input, socket: (url, protocols, timeout) => {
      const socket = new WebSocket(url, [...protocols], { handshakeTimeout: timeout, followRedirects: false });
      socket.on("unexpected-response", (_request, response) => { captures.push({ connectorStatus: response.statusCode, refusal: response.headers[FLEET_REFUSAL_HEADER] }); });
      return socket;
    } })),
  }) })];
  const options = { signal: controller.signal, mode: "interactive" as const, isTTY: true, print };
  const first = await runSetupSteps(steps, context, options);
  assert.equal(first.exitCode, 0, JSON.stringify(first));
  assert.ok(installed);
  assert.equal(lines.length, 0);
  installed = false;
  const second = await runSetupSteps(steps, context, options);
  assert.equal(second.exitCode, 0, JSON.stringify(second)); assert.equal(installed, false);
  const answersFile = join(scratch, "answers.json");
  await writeFile(answersFile, JSON.stringify({ answers, confirmed: true }), { mode: 0o600, flag: "wx" });
  assert.equal(await runSetupCommand(["--answers", answersFile], { ...context, print, steps: steps.slice(1) }), 0);
  assert.deepEqual(lines, [`On each member, run the install script with --join ${answers.cloudflare!.uplinkHostname}`]);
  assert.equal(await runSetupCommand(["--print-join"], { ...context, print }), 0);
  assert.ok(lines.at(-1)!.startsWith("cairn setup --join "));
  assert.equal((await runtime.check(setupHostRequest(answers, argumentsList), controller.signal)).state, "done-and-ours");
  process.stdout.write(JSON.stringify({ node: runId, gateway: "own-logins", hostInstall: "checked", rerunInstallCalls: 0, joins: lines, reachability: captures }) + "\n");
  exitCode = 0;
} catch (error) {
  failures.push(error);
} finally {
  process.stdout.write(`${JSON.stringify({ reachability: captures })}\n`);
  try { await cleanup(); }
  catch (error) { failures.push(error); }
}
if (failures.length > 0) throw new AggregateError(failures, "Host smoke did not finish.");
