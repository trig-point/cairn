import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { setupHostSteps, setupHostRequest } from "../src/setup-host.ts";
import { createSetupHostRuntime } from "../src/setup-host-runtime.ts";
import { runSetupSteps, type SetupCheck } from "../src/setup-runner.ts";
import { writeInstallRecord } from "../src/host-install-record.ts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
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

await test("host installation hands off the terminal and resumes only gateway login on rerun", options, async (testContext) => {
  const root = await mkdtemp(join(tmpdir(), "setup-gateway-flow-")); testContext.after(() => rm(root, { recursive: true, force: true }));
  const context = { answers, environment: { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") }, platform: "win32" as const, repositoryRoot: root };
  const lines: string[] = []; let installed = false; let signedIn = false; let installs = 0; let logins = 0; let joins = 0;
  const steps = setupHostSteps({ print: (line) => lines.push(line), printJoin: () => { joins += 1; }, hostInstallArguments: () => Promise.resolve(cloud), runtime: () => ({
    check: () => Promise.resolve(installed ? done : { state: "absent" }),
    install: (_request, ready) => { installs += 1; installed = true; ready(); return Promise.resolve(); },
    reachable: () => Promise.resolve(done),
    gateway: { check: () => Promise.resolve(signedIn ? done : { state: "absent" }), login: () => { logins += 1; signedIn = true; return Promise.resolve(); } },
  }) }).filter((step) => step.id.startsWith("host-") && step.id !== "host-connect");
  const run = () => runSetupSteps(steps, context, { mode: "answers", isTTY: false, print: () => undefined });
  assert.equal((await run()).exitCode, 3); assert.equal(installs, 0);
  assert.deepEqual(steps.map((step) => step.id), ["host-install", "host-reachability", "host-gateway"]);
  await steps[0]!.action(context, { terminalTask: (_instruction, action) => action(), human: () => assert.fail(), terminal: () => assert.fail(), secret: () => assert.fail() }, signal);
  assert.equal((await run()).stepId, "host-gateway"); assert.equal((await run()).exitCode, 3);
  assert.equal(installs, 1); assert.equal(logins, 0);
  await steps.at(-1)!.action(context, { terminalTask: (_instruction, action) => action(), human: () => assert.fail(), terminal: () => assert.fail(), secret: () => assert.fail() }, signal);
  assert.equal((await run()).exitCode, 0); assert.equal(installs, 1); assert.equal(logins, 1);
  signedIn = false; assert.equal((await run()).exitCode, 3);
  const member = { ...context, answers: { ...answers, destination: { ...answers.destination, modelGatewayMachine: "gateway-member" } } };
  let waited = false;
  await steps.at(-1)!.action(member, { human: async (_instruction, check) => { waited = true; assert.equal((await check()).state, "absent"); signedIn = true; assert.equal((await check()).state, "done-and-ours"); }, terminal: () => assert.fail(), secret: () => assert.fail() }, signal);
  assert.deepEqual([waited, joins], [true, 1]);
});

await test("an install that leaves the Codex sign-in owed makes setup ask for it", options, async (testContext) => {
  const root = await mkdtemp(join(tmpdir(), "setup-gateway-owed-")); testContext.after(() => rm(root, { recursive: true, force: true }));
  const context = { docker: ABSENT_DOCKER, answers, environment: { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") }, platform: "darwin" as const, repositoryRoot: root };
  let line = "codex-lb sign-in is not confirmed. Finish it with: cairn model-gateway login"; let logins = 0;
  await writeInstallRecord(resolveHostInstallPaths(context.environment, "host").recordPath, { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null,
    modelGateway: { balancers: ["claude"], publicCaPath: join(root, "ca.pem"), resources: [{ kind: "volume", name: "accounts", created: true }] } });
  const runtime = createSetupHostRuntime(context, () => undefined, { hostCheck: () => Promise.resolve(done), gatewayCheck: () => Promise.resolve(done),
    install: (_request, installation) => { installation.print?.(line); return Promise.resolve({ status: "written", configPath: "/fixture", role: "host", nodeId: "host" }); },
    login: (_args, login) => { logins += 1; login.print(line); return Promise.resolve(0); } });
  const request = setupHostRequest(answers, cloud);
  await runtime.install(request, () => undefined, signal);
  assert.deepEqual(await runtime.gateway!.check(request, signal), { state: "absent" });
  await assert.rejects(runtime.gateway!.login(request, signal), /did not finish/u);
  assert.deepEqual(await runtime.gateway!.check(request, signal), { state: "absent" });
  line = "Gateway sign-in complete.";
  await runtime.gateway!.login(request, signal);
  assert.deepEqual([await runtime.gateway!.check(request, signal), logins], [done, 2]);
});

await test("the host's setup reads the accounts itself after an install that left kinds unchecked", options, async (testContext) => {
  const root = await mkdtemp(join(tmpdir(), "setup-gateway-partial-")); testContext.after(() => rm(root, { recursive: true, force: true }));
  const context = { docker: ABSENT_DOCKER, answers, environment: { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") }, platform: "darwin" as const, repositoryRoot: root };
  const request = setupHostRequest(answers, cloud);
  for (const accounts of [done, { state: "absent" } as const]) {
    const runtime = createSetupHostRuntime(context, () => undefined, { gatewayCheck: () => Promise.resolve(accounts),
      install: (_request, installation) => { installation.print?.("Ready: Gemini. Not checked: Claude. Check with: cairn model-gateway login"); return Promise.resolve({ status: "written", configPath: "/fixture", role: "host", nodeId: "host" }); } });
    await runtime.install(request, () => undefined, signal);
    assert.deepEqual(await runtime.gateway!.check(request, signal), accounts);
  }
});

await test("real runtime retains only completion lines, requires proof before readiness, and recovers an interrupted record", options, async (testContext) => {
  const root = await mkdtemp(join(tmpdir(), "setup-gateway-proof-")); testContext.after(() => rm(root, { recursive: true, force: true }));
  const context = { docker: ABSENT_DOCKER, answers, environment: { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") }, platform: "darwin" as const, repositoryRoot: root };
  const request = setupHostRequest(answers, cloud); let lines: string[] = []; let installCalls = 0; let loginCalls = 0; let exitCode = 0;
  const runtime = createSetupHostRuntime(context, () => undefined, {
    install: async (_request, installation) => { installCalls += 1; await installation.onHostReady?.(); for (const line of lines) installation.print?.(line); return { status: "written", configPath: "/fixture", role: "host", nodeId: "host" }; },
    login: (_args, login) => { loginCalls += 1; for (const line of lines) login.print(line); return Promise.resolve(exitCode); },
    gatewayCheck: () => Promise.resolve(done),
  });
  await runtime.install(request, () => undefined, signal);
  assert.equal((await runtime.gateway!.check(request, signal)).state, "unknown");
  lines = ["First-run token: synthetic-secret", "Gateway sign-in complete."];
  await runtime.gateway!.login(request, signal); assert.equal(installCalls, 2); assert.equal(loginCalls, 0);
  assert.deepEqual(await runtime.gateway!.check(request, signal), done);
  const paths = resolveHostInstallPaths(context.environment, "host");
  await writeInstallRecord(paths.recordPath, { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null,
    modelGateway: { balancers: ["claude"], publicCaPath: join(root, "ca.pem"), resources: [{ kind: "volume", name: "accounts", created: true }] } });
  for (const incomplete of [[], ["y"], ["Gateway sign-in complete.", "Gateway sign-in complete."]]) {
    lines = incomplete; await assert.rejects(runtime.gateway!.login(request, signal));
    assert.equal((await runtime.gateway!.check(request, signal)).state, "unknown");
  }
  lines = ["Gateway sign-in complete."]; exitCode = 1;
  await assert.rejects(runtime.gateway!.login(request, signal)); assert.equal((await runtime.gateway!.check(request, signal)).state, "absent");
  exitCode = 0; await runtime.gateway!.login(request, signal); assert.deepEqual(await runtime.gateway!.check(request, signal), done);
  await assert.rejects(runtime.install(request, () => assert.fail(), AbortSignal.abort()));
});
