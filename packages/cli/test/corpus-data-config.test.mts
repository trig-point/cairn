import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import {mkdtemp, mkdir, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import test from "node:test";
import {resolveHostInstallPaths, resolveSetupAnswersPath} from "@cairn/contract/install-config";
import {parseExistingConfig} from "@cairn/contract/config";
import {planHostConfig} from "../src/host-install-config.ts";
import {parseSetupAnswers} from "../src/setup-answer-schema.ts";
import {setupHostRequest} from "../src/setup-host.ts";
import {setupAnswersStep} from "../src/setup-answers.ts";
import {runSetupSteps} from "../src/setup-runner.ts";
import {secureWindowsDirectories} from "@cairn/host-service";

type SetupResources = {
  testInputs: {uplinkUrl: string; corpusRepository: string};
  zone: {name: string};
  app: {domain: string; aud: string};
  policy: {include: {email: {email: string}}[]};
  organization: {auth_domain: string};
};

void test("host setup paths reach both config files and survive a rerun", async () => {
  const home = await mkdtemp(join(tmpdir(), "cairn-data-config-"));
  try {
    const environment = {HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state")};
    const corpus = {authoringRoot: join(home, "documents"), databasePath: join(home, "metadata.sqlite")};
    const resources = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/resources.json", import.meta.url), "utf8")) as SetupResources;
    const raw = {version: 1, role: "host", nodeId: "fixture", agents: ["codex"], gatewayKinds: [], corpus,
      destination: {hostNodeId: "fixture", uplinkUrl: resources.testInputs.uplinkUrl, reviewResearchHost: "fixture", corpusRepository: resources.testInputs.corpusRepository, modelGatewayMachine: null},
      cloudflare: {domain: resources.zone.name, browserHostname: resources.app.domain, uplinkHostname: new URL(resources.testInputs.uplinkUrl).hostname, allowedEmail: resources.policy.include[0]!.email.email}};
    const answers = parseSetupAnswers(raw);
    const request = setupHostRequest(answers, ["--tunnel-id", "00000000-0000-4000-8000-000000000001", "--tunnel-credentials-file", join(home, "tunnel.json"), "--access-team-domain", resources.organization.auth_domain, "--access-audience-tag", resources.app.aud]);
    assert.deepEqual(request.corpus, corpus);
    const paths = resolveHostInstallPaths(environment, "fixture");
    const context = { docker: ABSENT_DOCKER,environment, platform: "linux" as const, repositoryRoot: home, servicePrefix: "cairn.", runningNodeVersion: process.version};
    const problems: string[] = [];
    const flags = {role: request.role, nodeId: request.nodeId, overwrite: false, corpus: request.corpus,
      browserOrigin: request.browserOrigin!, uplinkHostname: request.uplinkHostname!, corpusRepository: request.corpusRepository!, reviewResearchHost: request.reviewResearchHost!, tunnelName: request.tunnelName!};
    const plan = await planHostConfig(flags, context, paths, problems);
    assert.deepEqual(problems, []);
    assert.ok(plan);
    const config = parseExistingConfig(plan.configText, paths.configPath);
    assert.equal(config.corpus.authoringRoot, corpus.authoringRoot);
    assert.equal(config.corpus.databasePath, corpus.databasePath);
    assert.equal((JSON.parse(plan.publisherText) as {canonical: {authoringRoot: string}}).canonical.authoringRoot, corpus.authoringRoot);
    await mkdir(dirname(paths.configPath), {recursive: true});
    await mkdir(dirname(paths.publisherConfigPath), {recursive: true});
    await writeFile(paths.configPath, plan.configText);
    await writeFile(paths.publisherConfigPath, plan.publisherText);
    const rerun = await planHostConfig({role: "host", nodeId: "fixture", overwrite: false}, context, paths, problems);
    assert.deepEqual(problems, []);
    assert.equal(rerun?.configText, plan.configText);
    assert.equal(rerun?.publisherText, plan.publisherText);
    const setupContext = {...context, answers};
    const signal = new AbortController().signal;
    const check = () => setupAnswersStep(answers, undefined).check(setupContext, signal);
    assert.equal((await check()).state, "absent");
    const installed = JSON.parse(plan.configText) as {corpus: {authoringRoot?: string; databasePath?: string}};
    for (const missing of [["authoringRoot"], ["databasePath"], ["authoringRoot", "databasePath"]] as const) {
      const legacy = {...installed, corpus: {...installed.corpus}};
      for (const key of missing) delete legacy.corpus[key];
      await writeFile(paths.configPath, JSON.stringify(legacy));
      const reading = await check();
      assert.equal(reading.state, "absent", `unset ${missing.join(",")} can be filled: ${JSON.stringify(reading)}`);
    }
    for (const key of ["authoringRoot", "databasePath"] as const) {
      await writeFile(paths.configPath, JSON.stringify({...installed, corpus: {...installed.corpus, [key]: join(home, "changed")}}));
      assert.equal((await check()).state, "conflicting", `saved ${key} cannot change`);
    }
    await writeFile(paths.configPath, plan.configText);
    const publisher = JSON.parse(plan.publisherText) as {canonical: {authoringRoot: string}};
    publisher.canonical.authoringRoot = join(home, "different-publisher");
    await writeFile(paths.publisherConfigPath, JSON.stringify(publisher));
    assert.equal((await check()).state, "conflicting", "publisher disagreement cannot be filled over");
    await writeFile(paths.publisherConfigPath, plan.publisherText);
    const changedProblems: string[] = [];
    await planHostConfig({...flags, corpus: {...corpus, authoringRoot: join(home, "other")}}, context, paths, changedProblems);
    assert.ok(changedProblems.some(problem => problem.includes("corpus.authoringRoot")));
    for (const value of ["", "relative", null]) {
      assert.throws(() => parseSetupAnswers({...raw, corpus: {...corpus, databasePath: value}}), /corpus.databasePath/u);
    }
  } finally { await rm(home, {recursive: true, force: true}); }
});

void test("a changed or dropped webhook hostname is refused before setup rewrites its saved answers", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "cairn-webhook-answers-"));
  context.after(() => rm(home, {recursive: true, force: true}));
  const environment = {HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state")};
  const resources = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/resources.json", import.meta.url), "utf8")) as SetupResources;
  const webhook = (webhookHostname?: string) => parseSetupAnswers({version: 1, role: "host", nodeId: "fixture", agents: ["codex"], gatewayKinds: [],
    destination: {hostNodeId: "fixture", uplinkUrl: resources.testInputs.uplinkUrl, reviewResearchHost: "fixture", modelGatewayMachine: null},
    cloudflare: {domain: resources.zone.name, browserHostname: resources.app.domain, uplinkHostname: new URL(resources.testInputs.uplinkUrl).hostname,
      ...(webhookHostname === undefined ? {} : {webhookHostname}), allowedEmail: resources.policy.include[0]!.email.email}});
  const installed = webhook(`webhooks.${resources.zone.name}`);
  const paths = resolveHostInstallPaths(environment, "fixture");
  const installContext = {docker: ABSENT_DOCKER, environment, platform: "linux" as const, repositoryRoot: home, servicePrefix: "cairn.", runningNodeVersion: process.version};
  await writeFile(join(home, "tunnel.json"), "");
  const problems: string[] = [];
  const plan = await planHostConfig(setupHostRequest(installed, ["--tunnel-id", "00000000-0000-4000-8000-000000000001", "--tunnel-credentials-file", join(home, "tunnel.json"),
    "--access-team-domain", resources.organization.auth_domain, "--access-audience-tag", resources.app.aud]), installContext, paths, problems);
  assert.deepEqual(problems, []);
  // Test contract corrected because: saved answers are read only from a private file, which on Windows means a protected ACL, not POSIX mode bits.
  if (process.platform === "win32") await secureWindowsDirectories([dirname(resolveSetupAnswersPath(environment))]);
  for (const [path, text] of [[paths.configPath, plan!.configText], [paths.publisherConfigPath, plan!.publisherText], [resolveSetupAnswersPath(environment), JSON.stringify(installed)]] as const) {
    await mkdir(dirname(path), {recursive: true, mode: 0o700});
    await writeFile(path, text, {mode: 0o600});
  }
  const saved = await readFile(resolveSetupAnswersPath(environment), "utf8");
  for (const replacement of [webhook(`hooks.${resources.zone.name}`), webhook()]) {
    const result = await runSetupSteps([setupAnswersStep(replacement, installed)], {answers: replacement, environment, platform: process.platform, repositoryRoot: home}, {print: () => undefined});
    assert.deepEqual([result.exitCode, result.stepId, result.reason?.startsWith("Webhook hostname cannot change after installation.")], [1, "setup-answers", true]);
    assert.equal(await readFile(resolveSetupAnswersPath(environment), "utf8"), saved);
  }
});
