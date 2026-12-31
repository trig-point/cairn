import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { once } from "node:events";
import { createHash } from "node:crypto";
import filesystem, { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, realpath, rm, writeFile, readFile, readdir, mkdir, chmod, symlink, stat } from "node:fs/promises";
import { join, dirname, basename, relative } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { buildHostInstallConfig, buildInstallConfig, installLockDiagnosticPaths, resolveHostInstallPaths, resolveMemberInstallPaths, resolveSetupAnswersPath, resolveSetupLockPath } from "@cairn/contract/install-config";
import { setupAdmissionWaiting, takeSetupAdmissionWait } from "../src/member-handoff-guard.ts";
import { memberAdmitLine } from "../src/install-member.ts";
import { configSchema, readMachineName } from "@cairn/contract/config";
import { runMachineRenameCommand } from "../src/machine-rename.ts";
import { parseSetupAnswers, type SetupAnswers, type SetupDestination } from "../src/setup-answer-schema.ts";
import { askSetupQuestions, setupSummary } from "../src/setup-questions.ts";
import * as setupQuestions from "../src/setup-questions.ts";
import { fixtureAgentResolution } from "../../../test-support/agent-cli.mts";
import { decodeSetupJoin, encodeSetupJoin } from "../src/setup-join.ts";
import { readSavedSetupAnswers, readSetupDocument } from "../src/setup-answers.ts";
import * as setupAnswers from "../src/setup-answers.ts";
import { runSetupCommand } from "../src/setup-command.ts";
import { readInstalledGateways } from "../src/setup-selection.ts";
import type { SetupStep } from "../src/setup-runner.ts";
import { cloudflareTokenInstructions, cloudflareTokenLink } from "../src/setup/cloudflare-account.ts";
import { readReceipt, receiptPath } from "@cairn/contract/install-receipt";
import { finishCli } from "../src/cli-main.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { SteppedClock } from "./support/setup-clock.mts";
import { createStatefulCloudflareApiFake, type CloudflareApiFixture } from "./support/setup-cloudflare-api.mts";
import { requireIsolatedInstallHome } from "./support/installation-home-guard.mts";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { SETUP_CLOUDFLARE_API } from "@cairn/contract/config";
import { secureWindowsDirectories, takePrivateRunLock } from "@cairn/host-service";
import { finishTests, test } from "./support/shared-test-powershell.mts";

const standardUser = () => Promise.resolve({ exitCode: 0, stdout: "False", stderr: "" });

const modeQuestion = "Where will you use Cairn? (1. Only on this computer, 2. With a web address)";
const host: SetupAnswers = { version: 1, role: "host", hostMode: "web-address", nodeId: "host", agents: ["claude"], gatewayKinds: ["codex"],
  destination: { hostNodeId: "host", browserOrigin: `https://${["browser", "example", "test"].join(".")}`, uplinkUrl: "wss://uplink.example.test/connector", reviewResearchHost: "host", modelGatewayMachine: "gateway" },
  cloudflare: { domain: "example.test", browserHostname: "browser.example.test", uplinkHostname: "uplink.example.test", relayHostname: "relay.example.test", allowedEmail: "tester@example.test" } };
const member: Extract<SetupAnswers, { role: "member" }> = { version: 1, role: "member", nodeId: "member", agents: ["codex"], gatewayKinds: [], destination: { ...host.destination, corpusRepository: "git@github.com:tester/corpus.git" } };
const databaseExec = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "exec")!.value as DatabaseSync["exec"];
const testOptions = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const noPrint = (): void => undefined;
const onlyClaudeInstalled: NonNullable<Parameters<typeof runSetupCommand>[1]["resolveAgentCli"]> = command =>
  command === "claude" ? fixtureAgentResolution(command) : Promise.resolve({ found: false, command, absent: true, detail: "fixture CLI absent" });
const allAgentsInstalled: typeof onlyClaudeInstalled = fixtureAgentResolution;
async function fixture(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "setup-questions-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, ".nvmrc"), "22.23.4\n");
  const environment = { HOME: root, ...(process.platform === "win32" ? { USERPROFILE: root } : {}), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const lines: string[] = [];
  const originalFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const result = url.pathname.endsWith("/user/tokens/verify") ? { id: "a".repeat(32), status: "active" }
      : url.pathname.endsWith("/zones") ? [{ id: "b".repeat(32), name: "example.test", account: { id: "c".repeat(32) }, status: "active", type: "full" }] : [];
    return Promise.resolve(Response.json({ success: true, errors: [], result }));
  };
  const options = { readSecret: () => Promise.resolve(Buffer.from("test".repeat(10))), environment, platform: process.platform, windowsTokenRunner: standardUser, repositoryRoot: root, print: (line: string) => lines.push(line), isTTY: true, steps: [], docker: ABSENT_DOCKER,
    resolveAgentCli: allAgentsInstalled,
    readSavedKeys: () => Promise.resolve({ github: "saved", linear: "saved" } as const) };
  // Windows reads the answers document only from a directory with a protected ACL.
  const documents = process.platform === "win32" ? join(root, "documents") : root;
  if (process.platform === "win32") await secureWindowsDirectories([documents]);
  const input = join(documents, "input.json");
  const document = (answers: SetupAnswers, confirmed = true) => writeFile(input, JSON.stringify({ answers, confirmed }), { mode: 0o600 });
  return { root, environment, lines, options, input, document, path: resolveSetupAnswersPath(environment) };
}
function scripted(values: string[]) {
  const questions: string[] = [];
  return { questions, prompt: (question: string): Promise<string> => { questions.push(question); if (question === "Machine name?") return Promise.resolve(""); const value = values.shift(); assert.notEqual(value, undefined, `Unexpected prompt: ${question}`); return Promise.resolve(value!); } };
}
await test("Windows setup flushes both outputs before explicit exit and leaves other invocations alone", testOptions, async (context) => {
  const descriptors = ["platform", "argv", "stdout", "stderr"].map(name => [name, Object.getOwnPropertyDescriptor(process, name)!] as const);
  const originalExitCode = process.exitCode;
  const exits: (number | string | null | undefined)[] = [];
  context.after(() => {
    for (const [name, descriptor] of descriptors) Object.defineProperty(process, name, descriptor);
    process.exitCode = originalExitCode;
  });
  context.mock.method(process, "exit", ((code?: number | string | null) => {
    exits.push(code);
  }) as typeof process.exit);
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  Object.defineProperty(process, "argv", { configurable: true, value: ["node", "cairn", "setup"] });
  for (const exitCode of [0, 1, 130]) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let output = "";
    let warnings = "";
    let settled = false;
    stdout.on("data", (bytes: Buffer) => { output += bytes.toString(); });
    stderr.on("data", (bytes: Buffer) => { warnings += bytes.toString(); });
    stdout.cork();
    stderr.cork();
    stdout.write("Setup result.\n");
    stderr.write("Cleanup result.\n");
    Object.defineProperty(process, "stdout", { configurable: true, value: stdout });
    Object.defineProperty(process, "stderr", { configurable: true, value: stderr });
    const [first, last] = exitCode === 1 ? [stderr, stdout] : [stdout, stderr];
    const previousExits = exits.length;
    const finishing = finishCli(exitCode).then(() => { settled = true; });
    try {
      first.uncork();
      await new Promise<void>(resolve => { first.write("", () => resolve()); });
      assert.equal(settled, false, "CLI returned before both outputs flushed");
      assert.equal(exits.length, previousExits);
      last.uncork();
      await finishing;
      assert.equal(output, "Setup result.\n");
      assert.ok(warnings.startsWith("Cleanup result.\n"));
      assert.equal(process.exitCode, exitCode);
      assert.deepEqual(exits.slice(previousExits), [exitCode], "Windows setup must explicitly exit with its result");
    } finally {
      stdout.uncork();
      stderr.uncork();
      await finishing;
      stdout.destroy();
      stderr.destroy();
    }
  }
  for (const [closedOutput, exitCode] of [["stdout", 0], ["stderr", 1]] as const) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.defineProperty(process, "stdout", { configurable: true, value: stdout });
    Object.defineProperty(process, "stderr", { configurable: true, value: stderr });
    const previousExits = exits.length;
    const failure = Object.assign(new Error("Closed output pipe"), { code: "EPIPE" });
    (closedOutput === "stdout" ? stdout : stderr).destroy(failure);
    await finishCli(exitCode);
    assert.equal(process.exitCode, exitCode);
    assert.deepEqual(exits.slice(previousExits), [exitCode], "A closed output must preserve setup's result");
    stdout.destroy();
    stderr.destroy();
  }
  const previousExits = exits.length;
  for (const [platform, command] of [["darwin", "setup"], ["linux", "setup"], ["win32", "backup"]]) {
    Object.defineProperty(process, "platform", { configurable: true, value: platform });
    Object.defineProperty(process, "argv", { configurable: true, value: ["node", "cairn", command] });
    await finishCli(1);
    assert.equal(process.exitCode, 1);
    assert.equal(exits.length, previousExits);
  }
});

for (const exitCode of [0, 1]) await test(`real question readline cannot echo a secret handoff, resumes afterwards and stops stdin before closing on exit ${exitCode}`, testOptions, async (context) => {
  const input = await fixture(context); await input.document(host); assert.equal(await runSetupCommand(["--answers", input.input], input.options), 0);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, nativeReading: false, pendingRead: false,
    setRawMode(raw: boolean) { if (raw) this.pendingRead = false; else if (this.isRaw && this.nativeReading) this.pendingRead = true; this.isRaw = raw; return this; } });
  stdin.on("resume", () => { stdin.nativeReading = true; }); stdin.on("pause", () => process.nextTick(() => { if (!stdin.readableFlowing) stdin.nativeReading = false; }));
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80 }); const stderr = new PassThrough();
  const descriptors = ["stdin", "stdout", "stderr"].map((name) => [name, Object.getOwnPropertyDescriptor(process, name)!] as const);
  context.after(() => { for (const [name, descriptor] of descriptors) Object.defineProperty(process, name, descriptor); stdin.destroy(); stdout.destroy(); stderr.destroy(); });
  for (const [name, value] of [["stdin", stdin], ["stdout", stdout], ["stderr", stderr]] as const) Object.defineProperty(process, name, { configurable: true, value });
  const token = "synthetic-hidden-token-2858";
  let output = ""; let confirmed = false;
  stdout.on("data", (bytes: Buffer) => {
    output += bytes.toString();
    if (!confirmed && output.includes("Continue with host")) { confirmed = true; queueMicrotask(() => stdin.write("yes\r")); }
  });
  stderr.on("data", (bytes: Buffer) => { if (bytes.toString().includes("(hidden):")) queueMicrotask(() => stdin.write(`${token}\r`)); });
  let done = false; const steps = [{ id: "synthetic-secret", applies: () => true,
    check: () => Promise.resolve(done ? { state: "done-and-ours" as const } : { state: "absent" as const }),
    action: async (_context: unknown, handoffs: import("../src/setup-handoffs.ts").SetupHandoffs) => {
      await handoffs.secret("Synthetic token", (value) => { assert.equal(value.toString(), token); return Promise.resolve(); });
      if (!stdin.nativeReading) await new Promise<void>(resolve => { stdin.once("resume", resolve); });
      assert.equal(stdin.isRaw, true, "Question readline was not restored");
      if (exitCode === 1) throw new Error("Synthetic step failed."); done = true;
    } }];
  assert.equal(await runSetupCommand([], { ...input.options, steps }), exitCode);
  assert.ok(output.includes("Continue with host host? [y/N] "), "The summary question shows its default as [y/N]");
  assert.equal(output.includes(token), false, "Question readline echoed the token");
  assert.equal(stdin.isRaw, false); assert.equal(stdin.readableFlowing, false);
  assert.equal(stdin.pendingRead, false, "Setup left a native line read pending after its result");
});
// An installed config is read only from a directory with a protected ACL on Windows.
async function privateDirectory(path: string): Promise<void> {
  if (process.platform !== "win32") await mkdir(path, { recursive: true });
  else if (!await stat(path).then(() => true, () => false)) await secureWindowsDirectories([path]);
}
async function installedHost(input: Awaited<ReturnType<typeof fixture>>) {
  const paths = resolveHostInstallPaths(input.environment, "host");
  const config = buildHostInstallConfig({ nodeId: "host", browserOrigin: "https://browser.example.test", uplinkHostname: "uplink.example.test", tunnelName: "cairn-host", reviewResearchHostNodeId: "host", environment: input.environment, repositoryRoot: input.root, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
  await privateDirectory(dirname(paths.configPath)); await privateDirectory(dirname(paths.publisherConfigPath));
  await writeFile(paths.configPath, JSON.stringify(config)); await writeFile(paths.publisherConfigPath, JSON.stringify({ remoteUrl: host.destination.corpusRepository }));
}
async function installedMember(input: Awaited<ReturnType<typeof fixture>>) {
  const paths = resolveHostInstallPaths(input.environment, member.nodeId);
  await privateDirectory(dirname(paths.configPath)); await privateDirectory(dirname(paths.publisherConfigPath)); await privateDirectory(dirname(paths.recordPath));
  await writeFile(paths.configPath, JSON.stringify(buildInstallConfig({ role: "member", nodeId: member.nodeId, uplinkUrl: member.destination.uplinkUrl, environment: input.environment })));
  await writeFile(paths.recordPath, JSON.stringify({ version: 1, services: {}, pendingRestarts: [], tunnelDigest: null, member: { nodeId: member.nodeId, uplinkUrl: member.destination.uplinkUrl, reviewResearchHostNodeId: member.destination.reviewResearchHost, credentialPath: paths.credentialPath, adopted: false } }));
  await writeFile(paths.publisherConfigPath, JSON.stringify({ remoteUrl: member.destination.corpusRepository }));
}

const localHost: Extract<SetupAnswers, { hostMode: "local" }> = {
  version: 1, role: "host", hostMode: "local", nodeId: host.nodeId, agents: ["codex", "claude"], gatewayKinds: [],
  destination: { hostNodeId: host.nodeId, reviewResearchHost: "review-host", modelGatewayMachine: null },
};
const { relayHostname: _relay, ...webNames } = host.cloudflare!;
const upgradedHost: SetupAnswers = {
  ...localHost, hostMode: "web-address", cloudflare: webNames,
  destination: { ...localHost.destination, browserOrigin: host.destination.browserOrigin!, uplinkUrl: host.destination.uplinkUrl },
};
function localHostConfig(input: Awaited<ReturnType<typeof fixture>>) {
  return buildHostInstallConfig({ hostMode: "local", nodeId: localHost.nodeId,
    reviewResearchHostNodeId: localHost.destination.reviewResearchHost, environment: input.environment,
    repositoryRoot: input.root, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
}

await test("connect asks only for the web address and keeps the installed host choices", testOptions, async (context) => {
  const { root } = await fixture(context);
  const corpus = { authoringRoot: join(root, "corpus"), databasePath: join(root, "corpus.db") };
  const input = scripted(["", "", "", webNames.allowedEmail]);
  const answers = await setupQuestions.askConnectWebAddressAnswers(input.prompt, noPrint, new AbortController().signal, { ...localHost, corpus }, {
    zones: async () => [{ name: webNames.domain }],
    hostnameDefault: async (domain, label) => {
      assert.equal(domain, webNames.domain);
      return label === "cairn" ? webNames.browserHostname : webNames.uplinkHostname;
    },
  });
  assert.deepEqual(input.questions, ["Your domain on Cloudflare?", "Browser hostname?", "Uplink hostname?", "Allowed sign-in email?"]);
  assert.deepEqual(answers, { ...upgradedHost, corpus });
});

await test("host mode changes require opt-in and complete web settings without gateways", testOptions, async (context) => {
  const input = await fixture(context);
  const config = configSchema.parse(localHostConfig(input));
  const options = { allowLocalUpgrade: true };
  assert.throws(() => setupAnswers.requireInstalledHostMode(config, upgradedHost), /Host mode cannot change/u);
  assert.doesNotThrow(() => setupAnswers.requireInstalledHostMode(config, upgradedHost, options));
  for (const key of ["domain", "browserHostname", "uplinkHostname", "allowedEmail"] as const) {
    assert.throws(() => setupAnswers.requireInstalledHostMode(config, { ...upgradedHost,
      cloudflare: { ...webNames, [key]: "" } }, options), /Invalid hostnames|Invalid allowed email/u);
  }
  assert.throws(() => setupAnswers.requireInstalledHostMode(config, { ...upgradedHost, cloudflare: undefined } as SetupAnswers, options), /Invalid setup object/u);
  for (const answers of [{ ...upgradedHost, gatewayKinds: host.gatewayKinds },
    { ...upgradedHost, destination: host.destination }, { ...upgradedHost, gatewayClientPorts: { codex: 12345 } },
    { ...upgradedHost, cloudflare: host.cloudflare! }]) {
    assert.throws(() => setupAnswers.requireInstalledHostMode(config, answers, options), /Set up model gateways after adding the web address/u);
  }
  const webConfig = { ...config, sidecar: { ...config.sidecar, hostMode: "web-address" as const } };
  assert.throws(() => setupAnswers.requireInstalledHostMode(webConfig, localHost), /Host mode cannot change/u);
  assert.throws(() => setupAnswers.requireInstalledHostMode(webConfig, localHost, options), /Host mode cannot change/u);
});

await test("installed answers validate a local upgrade without writing or allowing protected changes", testOptions, async (context) => {
  const input = await fixture(context);
  const { configPath, publisherConfigPath } = resolveHostInstallPaths(input.environment, localHost.nodeId);
  const corpus = { authoringRoot: join(input.root, "corpus"), databasePath: join(input.root, "corpus.db") };
  const config = localHostConfig(input);
  const configText = JSON.stringify({ ...config, corpus: { ...config.corpus, ...corpus } });
  const publisher = JSON.stringify({ canonical: { authoringRoot: corpus.authoringRoot } });
  await privateDirectory(dirname(configPath));
  await privateDirectory(dirname(publisherConfigPath));
  await writeFile(configPath, configText);
  await writeFile(publisherConfigPath, publisher);
  const previous = { ...localHost, corpus };
  const answers = { ...upgradedHost, corpus };
  await assert.rejects(setupAnswers.installedAnswers(answers, input.environment, previous), /Host mode cannot change/u);
  const validate = (candidate: SetupAnswers) => setupAnswers.installedAnswers(candidate, input.environment, previous, { allowLocalUpgrade: true });
  assert.equal((await validate(answers))?.tunnel.name, config.tunnel.name);
  await assert.rejects(validate({ ...answers, nodeId: "other" }), /Node ID cannot change/u);
  await assert.rejects(validate({ ...answers, corpus: { ...corpus, databasePath: join(input.root, "other.db") } }), /Corpus paths cannot change/u);
  await assert.rejects(validate({ ...answers, destination: { ...answers.destination, reviewResearchHost: "other" } }), /Review host cannot change/u);
  assert.equal(await readFile(configPath, "utf8"), configText);
  assert.equal(await readFile(publisherConfigPath, "utf8"), publisher);
  await assert.rejects(readFile(input.path), { code: "ENOENT" });

  await installedHost(input);
  const renamed = parseSetupAnswers({ ...upgradedHost, cloudflare: { ...webNames, browserHostname: `other.${webNames.domain}` },
    destination: { ...upgradedHost.destination, reviewResearchHost: host.nodeId, browserOrigin: `https://other.${webNames.domain}` } });
  await assert.rejects(setupAnswers.installedAnswers(renamed, input.environment, undefined, { allowLocalUpgrade: true }), /Hostnames cannot change/u);
});

await test("host gateway choices include agents used only by members", testOptions, async () => {
  const input = scripted(["2", "host", "", "yes", "no", "no", "codex", "gateway", "example.test", "browser.example.test", "uplink.example.test", "relay.example.test", "tester@example.test"]);
  assert.deepEqual(await askSetupQuestions(input.prompt, noPrint, "host", new AbortController().signal), host);
  assert.equal(input.questions.some(question => question.includes("repository")), false);
  const summary = setupSummary(host).join("\n");
  for (const expected of ["host (host)", "Agents here: claude", "Gateway kinds: codex", "gateway", "browser.example.test", "tester@example.test"]) assert.ok(summary.includes(expected));
});
await test("a webhook hostname is an optional distinct subdomain that an interactive rerun keeps without asking and the summary shows", testOptions, async () => {
  const domain = host.cloudflare!.domain;
  const webhook: SetupAnswers = { ...host, cloudflare: { ...host.cloudflare!, webhookHostname: `webhooks.${domain}` } };
  assert.deepEqual(parseSetupAnswers(webhook), webhook);
  for (const webhookHostname of [`webhooks.${domain}.other`, host.cloudflare!.browserHostname, `web hooks.${domain}`]) {
    assert.throws(() => parseSetupAnswers({ ...host, cloudflare: { ...host.cloudflare, webhookHostname } }), /Hostnames must be distinct subdomains|Invalid webhook hostname/u);
  }
  const input = scripted(["2", "host", "", "yes", "no", "no", "codex", "gateway", "example.test", "browser.example.test", "uplink.example.test", "relay.example.test", "tester@example.test"]);
  assert.deepEqual(await askSetupQuestions(input.prompt, noPrint, "host", new AbortController().signal, undefined, webhook), webhook);
  assert.equal(input.questions.some(question => /webhook/iu.test(question)), false);
  assert.ok(setupSummary(webhook).includes(`Webhooks: webhooks.${domain}`));
});
await test("own-logins host uses typed names and skips the gateway machine and relay", testOptions, async () => {
  const input = scripted(["2", "", "", "no", "yes", "no", "none", "example.test", "browser", "uplink", "tester@example.test"]);
  const answers = await askSetupQuestions(input.prompt, noPrint, "host", new AbortController().signal);
  assert.equal(answers.destination.modelGatewayMachine, null);
  assert.deepEqual(answers.gatewayKinds, []);
  assert.equal(answers.cloudflare?.browserHostname, "browser.example.test");
  assert.deepEqual(input.questions.filter(question => /Gateway|gateway/.test(question)), ["Which model gateways (claude, codex, gemini or none)?"]);
});
await test("with only Claude installed, choosing a web address and pressing Enter reaches the domain question",
  { ...testOptions, skip: process.platform === "win32" && "Each setup run starts PowerShell on Windows; the non-Windows jobs run this case" }, async (context) => {
  const input = await fixture(context), asked: string[] = [];
  assert.equal(await runSetupCommand([], { ...input.options, nodeId: "host",
    resolveAgentCli: command => command !== "claude" ? Promise.resolve({ found: false, command, absent: true, detail: "not there" }) : input.options.resolveAgentCli(command),
    readSavedKeys: () => Promise.resolve({ github: "missing", linear: "missing" }),
    prompt: question => {
      asked.push(question);
      return Promise.resolve(question === modeQuestion ? "2" : question === "Allowed sign-in email?" ? "tester@example.test" : question.startsWith("Continue") ? "yes" : "");
    } }), 0, input.lines.join("\n"));
  assert.deepEqual(asked.slice(0, 7), [modeQuestion, "Host or member?", "Node ID (permanent)?", "Use Claude Code here?", "Use Codex here? (not found)",
    "Use Gemini here? (not found)", "Which model gateways (claude, codex, gemini or none)?"]);
  const saved = await readSavedSetupAnswers(input.environment, process.platform);
  assert.deepEqual([saved?.agents, saved?.gatewayKinds], [["claude"], []]);
  assert.deepEqual(input.lines.slice(-2), ["No GitHub token. Add one in Settings: https://cairn.example.test/settings#github-access",
    "No Linear key. Add one in Settings: https://cairn.example.test/settings#linear-access"]);
});
await test("host asks for the token before its domain and offers unused defaults; reruns keep saved names; a folder made before the lock is not recorded", testOptions, async (context) => {
  const input = await fixture(context);
  let pasted = false;
  const defaults: string[] = [];
  const selection = { role: "host", nodeId: "host", agents: ["claude"], gatewayKinds: ["codex"], modelGatewayMachine: "gateway" };
  const options = { ...input.options, environment: { ...input.environment, CAIRN_SETUP_SELECTION: JSON.stringify(selection) },
    readSecret: () => { pasted = true; return Promise.resolve(Buffer.from("test".repeat(10))); },
    prompt: (question: string, fallback: string) => {
      assert.ok(pasted, `Token must precede ${question}`);
      if (question.endsWith("hostname?")) defaults.push(fallback);
      return Promise.resolve(question === "Allowed sign-in email?" ? "tester@example.test" : question.startsWith("Continue") ? "yes" : "");
    } };
  const answersFolder = dirname(resolveSetupAnswersPath(input.environment)); if (process.platform === "win32") await secureWindowsDirectories([dirname(answersFolder)]);
  const competing = context.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (sql === "BEGIN IMMEDIATE" && this.location() === resolveSetupLockPath(input.environment)) filesystem.mkdirSync(answersFolder, { recursive: true });
    databaseExec.call(this, sql);
  });
  try { assert.equal(await runSetupCommand([], options), 0, input.lines.join("\n")); } finally { competing.mock.restore(); }
  assert.deepEqual(defaults, ["cairn", "cairn-uplink", "cairn-relay"].map(label => `${label}.${host.cloudflare!.domain}`));
  assert.ok(input.lines.includes("Delete the cairn-setup token."));
  const receipt = await readReceipt(receiptPath(input.environment, process.platform)!);
  assert.equal(receipt?.runs.every(run => run.ended), true);
  assert.equal(receipt?.entries.find(entry => entry.kind === "folder" && entry.path === dirname(resolveSetupLockPath(input.environment)))?.ownership, "created");
  assert.equal(receipt?.entries.some(entry => entry.kind === "folder" && entry.path === answersFolder), false);
  const saved = (await readSavedSetupAnswers(input.environment, process.platform))!;
  const chosen = `chosen.${host.cloudflare!.domain}`;
  await writeFile(input.path, JSON.stringify({ ...saved, destination: { ...saved.destination, browserOrigin: `https://${chosen}` },
    cloudflare: { ...saved.cloudflare, browserHostname: chosen } }));
  const firstFetch = globalThis.fetch;
  globalThis.fetch = (request, options) => {
    const address = request instanceof Request ? request.url : request instanceof URL ? request.href : request;
    assert.ok(!address.includes("dns_records"), "Saved names must remain defaults without DNS checks");
    return firstFetch(request, options);
  };
  defaults.length = 0; pasted = false;
  assert.equal(await runSetupCommand([], options), 0, input.lines.join("\n"));
  assert.deepEqual(defaults, [chosen, ...["cairn-uplink", "cairn-relay"].map(label => `${label}.${host.cloudflare!.domain}`)]);
});
await test("CAI-6888 with an installed gateway the relay question offers its hostname, not a new one", testOptions, async (context) => {
  const input = await fixture(context); await installedHost(input); await privateDirectory(dirname(input.path));
  const { configPath } = resolveHostInstallPaths(input.environment, "host");
  const config = JSON.parse(await readFile(configPath, "utf8")) as { tunnel: object };
  const relayHostname = ["own-relay", host.cloudflare!.domain].join(".");
  await writeFile(configPath, JSON.stringify({ ...config, tunnel: { ...config.tunnel, relayHostname }, modelRelay: { bindHost: "127.0.0.1", port: 4001, gatewayNodeId: "gateway", balancers: ["codex"] } }));
  const names = { ...host.cloudflare! }; delete names.relayHostname;
  const saved: SetupAnswers = { ...host, gatewayKinds: [], destination: { ...host.destination, modelGatewayMachine: null }, cloudflare: names };
  const selection = { role: "host" as const, nodeId: "host", agents: host.agents, gatewayKinds: host.gatewayKinds, modelGatewayMachine: "gateway" };
  const offered: string[] = [];
  const answers = await askSetupQuestions((question, fallback) => { if (question === "Gateway relay hostname?") offered.push(fallback); return Promise.resolve(""); }, noPrint, "host", new AbortController().signal,
    undefined, saved, selection, { zones: () => Promise.resolve([{ name: host.cloudflare!.domain }]), hostnameDefault: (domain, label, _signal, savedName) => Promise.resolve(savedName ?? `${label}-2.${domain}`) }, true, await readInstalledGateways(input.environment));
  assert.deepEqual([offered, answers.cloudflare?.relayHostname], [[relayHostname], relayHostname]);
});
await test("add-gateway asks only the gateway and relay questions, keeps every other saved answer, and ends the no-gateway hint", testOptions, async (context) => {
  const input = await fixture(context); await installedHost(input); await privateDirectory(dirname(input.path));
  const names = { ...host.cloudflare! }; delete names.relayHostname;
  const saved: SetupAnswers = { ...host, gatewayKinds: [], destination: { ...host.destination, modelGatewayMachine: null }, cloudflare: names };
  await writeFile(input.path, JSON.stringify(saved), { mode: 0o600 });
  const hint = "No model gateway. To add one: cairn setup --add-gateway";
  const answering = (values: string[]) => ({ ...input.options, resolveAgentCli: onlyClaudeInstalled, prompt: scripted(values).prompt });
  assert.equal(await runSetupCommand([], answering(["yes"])), 0, input.lines.join("\n")); assert.equal(input.lines.at(-1), hint);
  assert.equal(await runSetupCommand(["--add-gateway"], answering(["none"])), 0); assert.ok(input.lines.includes("No changes made."));
  const savedText = await readFile(input.path, "utf8");
  const declining = (question: string) => Promise.resolve(question.startsWith("Continue with host") || question === "Change the answers?" ? "no" : "");
  const selection = JSON.stringify({ role: "host", nodeId: "host", agents: ["claude"], gatewayKinds: ["claude"], modelGatewayMachine: "host" });
  for (const [flags, environment] of [[["--add-gateway"], input.environment], [[], { ...input.environment, CAIRN_SETUP_SELECTION: selection }]] as const) {
    input.lines.length = 0;
    assert.equal(await runSetupCommand(flags, { ...input.options, environment, prompt: declining }), 0, input.lines.join("\n"));
    assert.ok(input.lines.includes("Adding a gateway can't be undone.") && input.lines.includes("No changes made."), input.lines.join("\n"));
    assert.equal(await readFile(input.path, "utf8"), savedText);
  }
  input.lines.length = 0;
  assert.equal(await runSetupCommand(["--add-gateway"], answering(["", "", "", "yes"])), 0, input.lines.join("\n"));
  assert.deepEqual(await readSavedSetupAnswers(input.environment, process.platform), { ...saved, gatewayKinds: ["claude", "codex", "gemini"],
    destination: { ...saved.destination, modelGatewayMachine: "host" }, cloudflare: { ...names, relayHostname: `cairn-relay.${names.domain}` } });
  assert.ok(input.lines.includes("Adding a gateway can't be undone.") && !input.lines.includes(hint));
  assert.equal(await runSetupCommand(["--add-gateway"], answering([])), 0);
  assert.equal(input.lines.at(-1), "Gateway on host already chosen. Run cairn setup to finish.");
  assert.equal(await runSetupCommand(["--add-gateway", "--save-admit-line"], answering([])), 1);
  assert.equal(input.lines.at(-1), "--add-gateway takes no other options.");
});
for (const [stop, send] of [["raw Ctrl-C", (terminal: PassThrough) => { terminal.write("\u0003"); }],
  ["a terminal hangup", () => { process.emit("SIGHUP"); }]] as const)
await test(`${stop} at the early Cloudflare token prompt exits 130 without saving answers`, testOptions, async context => {
  const input = await fixture(context);
  const prompted = Promise.withResolvers<void>();
  const terminal = Object.assign(new PassThrough(), { isTTY: true, isRaw: false,
    setRawMode(raw: boolean) { this.isRaw = raw; if (raw) prompted.resolve(); return this; } });
  const original = Object.getOwnPropertyDescriptor(process, "stdin")!;
  Object.defineProperty(process, "stdin", { configurable: true, value: terminal });
  context.after(() => { Object.defineProperty(process, "stdin", original); terminal.destroy(); });
  const options = { environment: input.environment, platform: process.platform, windowsTokenRunner: standardUser, repositoryRoot: input.root,
    print: input.options.print, isTTY: true, steps: [], docker: ABSENT_DOCKER };
  globalThis.fetch = assert.fail;
  const selection = { role: "host", nodeId: "host", agents: ["claude"], gatewayKinds: [], modelGatewayMachine: null };
  // The hidden prompt is the no-desktop path, so the session says it came over SSH.
  const running = runSetupCommand([], { ...options, prompt: assert.fail,
    environment: { ...input.environment, SSH_TTY: "/dev/ttys000", CAIRN_SETUP_SELECTION: JSON.stringify(selection) } });
  await prompted.promise;
  send(terminal);
  assert.equal(await running, 130);
  assert.equal(terminal.isRaw, false);
  assert.equal(terminal.readableFlowing, false);
  assert.equal(await readSavedSetupAnswers(input.environment, process.platform), undefined);
  assert.ok(input.lines.includes("Setup cancelled."));
});
await test("install and agents questions require no Cloudflare token or DNS reads", testOptions, async context => {
  const input = await fixture(context);
  globalThis.fetch = assert.fail;
  const prompt = scripted(["2", "host", "", "yes", "no", "no", "none", "example.test", "browser", "uplink", "tester@example.test", "yes"]);
  assert.equal(await runSetupCommand(["install"], { ...input.options, prompt: prompt.prompt, readSecret: assert.fail }), 0, input.lines.join("\n"));
  const change = scripted(["no", "yes", "", "host", "", "yes", "no", "no", "none", "example.test", "browser", "uplink", "tester@example.test", "yes"]);
  assert.equal(await runSetupCommand(["agents"], { ...input.options, prompt: change.prompt, readSecret: assert.fail }), 0, input.lines.join("\n"));
  assert.equal(input.lines.some(line => line.includes("cairn-setup token")), false);
});
await test("agents-only setup refuses a changed gateway port from an answers file", testOptions, async context => {
  const input = await fixture(context);
  await input.document(host);
  assert.equal(await runSetupCommand(["install", "--answers", input.input], input.options), 0, input.lines.join("\n"));
  const saved = await readSavedSetupAnswers(input.environment, process.platform);
  assert.ok(saved?.role === "host" && saved.hostMode !== "local");
  await input.document({ ...saved, gatewayClientPorts: { codex: 23456 } });
  assert.equal(await runSetupCommand(["agents", "--answers", input.input], input.options), 1);
  assert.match(input.lines.join("\n"), /Change gateway client ports with cairn setup install/u);
  assert.deepEqual(await readSavedSetupAnswers(input.environment, process.platform), saved);
});
await test("joined member asks only its own identity, agents and scheduled review repository; empty selection refuses", testOptions, async () => {
  const input = scripted(["member", "no", "yes", "no", ""]);
  assert.deepEqual(await askSetupQuestions(input.prompt, noPrint, "member", new AbortController().signal, member.destination), member);
  await assert.rejects(askSetupQuestions(scripted(["member", "no", "no", "no"]).prompt, noPrint, "member", new AbortController().signal, member.destination), /at least one/);
});
await test("a failed run asks the person to keep and paste the token on rerun", testOptions, async context => {
  const input = await fixture(context);
  const prompt = scripted(["2", "host", "", "yes", "no", "no", "none", "example.test", "browser", "uplink", "tester@example.test", "yes"]);
  assert.equal(await runSetupCommand([], { ...input.options, prompt: prompt.prompt, steps: [{ id: "corpus-init", applies: () => true,
    check: () => Promise.resolve({ state: "conflicting", reason: "Old corpus found." }), action: () => assert.fail("No action on a conflict") }] }), 1, input.lines.join("\n"));
  assert.ok(input.lines.includes("Keep the cairn-setup token; paste it again when you rerun setup."));
  assert.equal(input.lines.includes("Delete the cairn-setup token."), false);
  const logs = input.lines.filter(line => line.startsWith("Log: ")).map(line => line.slice("Log: ".length));
  context.after(() => Promise.all(logs.map(path => rm(path, { force: true }))));
  assert.ok(logs.some(path => basename(path).startsWith("cairn-questions-")), "Question log must be checked");
  for (const path of logs) assert.doesNotMatch(await readFile(path, "utf8"), /testtesttest/);
  for (const path of await readdir(input.root, { recursive: true })) {
    if (/\.jsonl?$/u.test(path)) assert.doesNotMatch(await readFile(join(input.root, path), "utf8"), /testtesttest/);
  }
});
await test("CAI-3298: a bad domain or hostname prints what is wrong and asks again; a bare label gets the domain", testOptions, async (context) => {
  const input = await fixture(context);
  const prompt = scripted(["2", "host", "", "yes", "no", "no", "codex", "gateway", "example,test", "1.2.3.4", "example.test",
    "browser.example.test,uplink.example.test,relay.example.test", "browser example.test", "browser.other.test", "deep.browser.example.test", "Browser.Example.Test",
    "browser.example.test", "uplink", "uplink.example.test", "relay.example.test", "tester@example.c", "tester@example.test", "yes"]);
  assert.equal(await runSetupCommand([], { ...input.options, prompt: prompt.prompt }), 0);
  assert.deepEqual(input.lines.slice(0, input.lines.findIndex((line) => line.startsWith("Machine:"))), [
    "Create the cairn-setup token, then paste it.", "Open in a browser:", cloudflareTokenLink(), ...cloudflareTokenInstructions(),
    "Cairn's addresses go under your domain.", "1. example.test", "Choose a domain from the list.", "Choose a domain from the list.", "That is not one hostname.", "That is not one hostname.", "That is not directly under example.test.",
    "That is not directly under example.test.", "Choose another uplink hostname.", "Choose another relay hostname.", "That is not an email address."]);
  assert.deepEqual(prompt.questions.filter((question) => question.endsWith("hostname?") || question.endsWith("email?")), [
    ...Array<string>(5).fill("Browser hostname?"), "Uplink hostname?", "Uplink hostname?", "Gateway relay hostname?", "Gateway relay hostname?", "Allowed sign-in email?", "Allowed sign-in email?"]);
  assert.deepEqual((await readSavedSetupAnswers(input.environment, process.platform))?.cloudflare, host.cloudflare);
});
await test("CAI-3297: yes/no questions show Y/n or y/N, take the default on Enter, accept y, yes, n or no in any case, and ask again on anything else", testOptions, async () => {
  const replies = Object.assign(Object.create(null) as Record<string, string[]>, { "Use Claude Code here?": ["maybe", "YES"], "Use Codex here?": [""], "Which model gateways (claude, codex, gemini or none)?": ["CODEX"] });
  const asked: string[] = [];
  const answers = await askSetupQuestions((question, fallback) => {
    const queue = replies[question];
    if (queue !== undefined) asked.push(`${question} ${fallback}`);
    return Promise.resolve(queue?.shift() ?? "");
  }, noPrint, "machine", new AbortController().signal, undefined, host);
  assert.deepEqual(asked, ["Use Claude Code here? Y/n", "Use Claude Code here? Y/n", "Use Codex here? y/N", "Which model gateways (claude, codex, gemini or none)? codex"]);
  assert.deepEqual([answers.agents, answers.gatewayKinds], [["claude"], ["codex"]]);
});
await test("a joined member's scheduled review question asks again on a bad repository, saves owner/repo lowercased, and keeps the saved one on Enter", testOptions, async () => {
  const input = scripted(["member", "no", "yes", "no", "not a repository", "Tester/Review-Runtime"]);
  const answered = await askSetupQuestions(input.prompt, noPrint, "member", new AbortController().signal, member.destination);
  assert.deepEqual(answered, { ...member, scheduledReviewRepository: "tester/review-runtime" });
  assert.deepEqual(input.questions.filter(question => question.startsWith("Repository")), Array(2).fill("Repository for scheduled reviews (owner/repo, Enter to skip)?"));
  assert.deepEqual(await askSetupQuestions(scripted(["member", "no", "yes", "no", ""]).prompt, noPrint, "member", new AbortController().signal, member.destination, answered), answered);
});
await test("schema keeps a member's scheduled review repository and refuses it on a host or malformed", () => {
  assert.equal(parseSetupAnswers({ ...member, scheduledReviewRepository: "Tester/Review-Runtime" }).scheduledReviewRepository, "tester/review-runtime");
  assert.equal(Object.hasOwn(parseSetupAnswers(member), "scheduledReviewRepository"), false);
  assert.throws(() => parseSetupAnswers({ ...host, scheduledReviewRepository: "tester/review-runtime" }), { message: "Scheduled reviews require the member role." });
  for (const scheduledReviewRepository of ["", "tester", "tester/review.git", 7]) assert.throws(() => parseSetupAnswers({ ...member, scheduledReviewRepository }), { message: "Invalid scheduled review repository." });
});
await test("the member summary shows the scheduled review repository or none, and the host summary leaves it out", () => {
  assert.ok(setupSummary({ ...member, scheduledReviewRepository: "tester/review-runtime" }).includes("Scheduled reviews: tester/review-runtime"));
  assert.ok(setupSummary(member).includes("Scheduled reviews: none"));
  assert.equal(setupSummary(host).some(line => line.startsWith("Scheduled reviews")), false);
});
await test("local answers require only a local destination and reject web fields", () => {
  const { cloudflare, hostMode, ...legacy } = host;
  assert.ok(cloudflare);
  const destination = { hostNodeId: "host", reviewResearchHost: "host", modelGatewayMachine: null };
  const local = { ...legacy, hostMode: "local", destination, gatewayKinds: [] };
  assert.deepEqual(parseSetupAnswers(local), local);
  for (const fields of [{ cloudflare }, { gatewayClientPorts: { codex: 12345 } }, { gatewayKinds: ["codex"] },
    ...Object.entries({ uplinkUrl: host.destination.uplinkUrl, browserOrigin: host.destination.browserOrigin,
      relayHostname: cloudflare.relayHostname, corpusRepository: member.destination.corpusRepository,
      modelGatewayMachine: "other", hostNodeId: "other" }).map(([key, value]) => ({ destination: { ...destination, [key]: value } }))]) {
    assert.throws(() => parseSetupAnswers({ ...local, ...fields }), /local|Unknown setup field/u, JSON.stringify(fields));
  }
  assert.throws(() => parseSetupAnswers({ ...member, hostMode }), /Invalid host mode/u);
  assert.equal(parseSetupAnswers({ ...legacy, cloudflare }).hostMode, "web-address");
  assert.throws(() => parseSetupAnswers(legacy), /Invalid setup object/u);
});

await test("schema rejects missing, malformed, duplicate and secret fields without quoting values", async context => {
  for (const browserOrigin of [undefined, host.destination.browserOrigin]) assert.equal(parseSetupAnswers({ ...member, destination: { ...member.destination, browserOrigin } }).destination.browserOrigin, browserOrigin);
  for (const browserOrigin of ["", "http://browser", "https://browser", `${host.destination.browserOrigin}/`, `${host.destination.browserOrigin}:443`, `${host.destination.browserOrigin}?x`, `${host.destination.browserOrigin}#x`, `https://user@${host.cloudflare!.browserHostname}`]) assert.throws(() => parseSetupAnswers({ ...member, destination: { ...member.destination, browserOrigin } }), { message: "Invalid browser address." });
  assert.throws(() => parseSetupAnswers({ ...host, destination: { ...host.destination, browserOrigin: `https://${host.cloudflare!.uplinkHostname}` } }), /Host destination does not match/u);
  assert.equal(parseSetupAnswers({ ...member, destination: { ...member.destination, reviewDataHost: "review-host" } }).destination.reviewDataHost, "review-host");
  assert.throws(() => parseSetupAnswers({ ...member, destination: { ...member.destination, reviewDataHost: "not a node" } }), { message: "Invalid destination node." });
  for (const agents of [["claude"], ["codex", "claude"], ["gemini"], ["claude", "gemini"]]) assert.deepEqual(parseSetupAnswers({ ...member, agents }).agents, agents);
  const malformed = [null, {}, { ...host, version: 2 }, { ...host, agents: [] }, { ...host, agents: ["codex", "codex"] }, { ...host, agents: ["muse"] }, { ...host, token: "dummy-secret" }, { ...host, cloudflare: { ...host.cloudflare, allowedEmail: "bad" } }, { ...host, cloudflare: { ...host.cloudflare, allowedEmail: "test!er@example.test" } }, { ...member, nodeId: "host" }, { ...host, machineName: "" }, { ...host, machineName: "a".repeat(65) }];
  for (const raw of malformed) assert.throws(() => parseSetupAnswers(raw), (error: Error) => !error.message.includes("dummy-secret"));
  await context.test("Rename refuses an empty or overlong machine name", async renameContext => {
    const { environment } = await fixture(renameContext);
    for (const name of ["", "a".repeat(65)]) assert.equal(await runMachineRenameCommand(["rename", name], { environment, print: noPrint, warn: noPrint }), 64);
  });
});
await test("Rename help and unknown flags print usage without saving a name", async context => {
  const { environment } = await fixture(context);
  const warnings: string[] = [];
  for (const flag of ["--help", "-other"]) {
    assert.equal(await runMachineRenameCommand(["rename", flag], { environment, print: assert.fail, warn: line => warnings.push(line) }), 64);
    assert.match(warnings.at(-1) ?? "", /cairn machine rename <name>/u);
    assert.equal(readMachineName(environment), undefined);
  }
});

await test("Plain rename still saves the local machine name", async context => {
  const { environment } = await fixture(context);
  const output: string[] = [];
  assert.equal(await runMachineRenameCommand(["rename", "Local Mac"], { environment, print: line => output.push(line), warn: assert.fail }), 0);
  assert.equal(readMachineName(environment), "Local Mac");
  assert.deepEqual(output, ["Machine name saved."]);
});

await test("join payload preserves non-secret destinations across valid node choices", () => {
  const node = fc.array(fc.constantFrom("a", "b", "1", "-", "_"), { minLength: 1, maxLength: 20 }).map((characters) => `node-${characters.join("")}`);
  fc.assert(fc.property(node, fc.boolean(), fc.option(node, { nil: undefined }), (hostNodeId, gateway, reviewDataHost) => {
    const destination = { ...host.destination, hostNodeId, modelGatewayMachine: gateway ? "gateway" : null, ...(reviewDataHost === undefined ? {} : { reviewDataHost }) };
    assert.deepEqual(decodeSetupJoin(encodeSetupJoin(destination)), destination);
  }));
});
await test("join refuses corrupt, oversized, unsupported, secret-bearing and executable inputs", () => {
  const sign = (raw: string) => { const data = Buffer.from(raw).toString("base64url"); return `${data}.${createHash("sha256").update(data).digest("hex")}`; };
  const payload = encodeSetupJoin(host.destination);
  const executableInput = "process.exit(0)";
  for (const value of ["", "x".repeat(4097), payload.slice(0, -1), `${payload}.extra`, sign(executableInput), sign(JSON.stringify({ version: 2, destination: host.destination })), sign(JSON.stringify({ version: 1, destination: { ...host.destination, token: "dummy-secret" } })), sign(JSON.stringify({ version: 1, destination: { ...host.destination, uplinkUrl: "wss://user:pass@uplink.example.test/connector" } })), sign(JSON.stringify({ version: 1, destination: { ...host.destination, reviewDataHost: "not a node" } }))]) assert.throws(() => decodeSetupJoin(value));
});
await test("summary needs confirmation before any step or answers publication", testOptions, async (context) => {
  const input = await fixture(context);
  await input.document({ ...host, machineName: "Workshop" }, false);
  assert.equal(await runSetupCommand(["--answers", input.input], input.options), 3);
  await assert.rejects(stat(input.path), { code: "ENOENT" });
  assert.deepEqual(input.lines.filter(line => /^(Machine name|Destination host):/u.test(line)), ["Machine name: Workshop", "Destination host: host"]);
  assert.ok(input.lines.at(-1)?.includes("Confirm these answers"));
});
await test("answers save privately, reruns ask only confirmation and print-join round trips", testOptions, async (context) => {
  const input = await fixture(context);
  input.options.resolveAgentCli = onlyClaudeInstalled;
  await input.document(host);
  assert.equal(await runSetupCommand(["--answers", input.input], input.options), 0);
  assert.deepEqual(input.lines.slice(-2), [`On each member, run the install script with --join ${["uplink", "example", "test"].join(".")}`, "Gateways ready. Add accounts in Settings: https://browser.example.test/settings"]);
  assert.deepEqual(await readSavedSetupAnswers(input.environment, process.platform), host);
  if (process.platform !== "win32") assert.equal((await stat(input.path)).mode & 0o777, 0o600);
  for (const flags of [["--answers", input.input, "--print-admit-line"], ["--print-admit-line"], ["--print-join", "--print-admit-line"]]) {
    assert.equal(await runSetupCommand(flags, { ...input.options, prompt: () => assert.fail("Host fallback must refuse before questions") }), 1);
    assert.equal(input.lines.at(-1), flags.includes("--print-join") ? "Print join cannot take other options." : "--print-admit-line requires a member.");
  }
  const prompt = scripted(["yes"]);
  assert.equal(await runSetupCommand([], { ...input.options, prompt: prompt.prompt }), 0);
  assert.deepEqual(prompt.questions, ["Continue with host host?"]);
  assert.equal(await runSetupCommand(["--print-join"], input.options), 0);
  const command = input.lines.at(-1)!;
  assert.ok(command.startsWith("cairn setup --join "));
  assert.deepEqual(decodeSetupJoin(command.split(" ").at(-1)!), host.destination);
  await installedHost(input);
  const paths = resolveHostInstallPaths(input.environment, "host");
  const installed = JSON.parse(await readFile(paths.configPath, "utf8")) as Record<string, unknown>;
  await writeFile(paths.configPath, JSON.stringify({ ...installed, reviewHistory: { dataHostNodeId: "review-host" } }));
  assert.equal(await runSetupCommand(["--print-join"], input.options), 0, input.lines.join("\n"));
  assert.deepEqual(decodeSetupJoin(input.lines.at(-1)!.split(" ").at(-1)!), { ...host.destination, reviewDataHost: "review-host" });
  await writeFile(paths.configPath, "{");
  input.lines.length = 0;
  assert.equal(await runSetupCommand(["--print-join"], input.options), 1);
  assert.equal(input.lines.some(line => line.startsWith("cairn setup --join ")), false);
});
await test("old host repository answers are ignored with a notice from explicit and saved files", testOptions, async context => {
  const input = await fixture(context);
  input.options.resolveAgentCli = onlyClaudeInstalled;
  const old = { ...host, destination: { ...host.destination, corpusRepository: "git@github.com:tester/corpus.git" } };
  await input.document(old);
  assert.equal(await runSetupCommand(["--answers", input.input], input.options), 0, input.lines.join("\n"));
  assert.ok(input.lines.includes("Ignored corpusRepository in host answers."));
  assert.deepEqual(await readSavedSetupAnswers(input.environment, process.platform), host);
  await writeFile(input.path, JSON.stringify(old), { mode: 0o600 });
  input.lines.length = 0;
  assert.equal(await runSetupCommand([], { ...input.options, prompt: scripted(["yes"]).prompt }), 0);
  assert.ok(input.lines.includes("Ignored corpusRepository in host answers."));
  assert.deepEqual(input.lines.slice(-2), [`On each member, run the install script with --join ${["uplink", "example", "test"].join(".")}`, "Gateways ready. Add accounts in Settings: https://browser.example.test/settings"]);
});
await test("print-join reads legacy host destinations without changing the install", testOptions, async (context) => {
  const input = await fixture(context);
  await installedHost(input);
  const paths = resolveHostInstallPaths(input.environment, "host");
  const installed = JSON.parse(await readFile(paths.configPath, "utf8")) as ReturnType<typeof buildHostInstallConfig>;
  const publisher = await readFile(paths.publisherConfigPath, "utf8");
  for (const gateway of [null, "gateway", "host"]) {
    const config = { ...installed, ...(gateway === null ? {} : { modelRelay: { bindHost: "127.0.0.1", port: 9847, gatewayNodeId: gateway } }) };
    const configText = JSON.stringify(config);
    await writeFile(paths.configPath, configText);
    const files = await readdir(input.root, { recursive: true });
    input.lines.length = 0;
    assert.equal(await runSetupCommand(["--print-join"], { ...input.options, isTTY: false,
      prompt: () => assert.fail("Print join must not ask questions"),
      steps: [{ id: "must-not-run", applies: () => assert.fail("Print join must not run setup steps"), check: () => assert.fail(), action: () => assert.fail() }],
    }), 0, input.lines.join("\n"));
    assert.equal(input.lines.length, 1);
    assert.ok(input.lines[0]!.startsWith("cairn setup --join "));
    assert.deepEqual(decodeSetupJoin(input.lines[0]!.split(" ").at(-1)!), { hostNodeId: "host", uplinkUrl: "wss://uplink.example.test/connector",
      browserOrigin: host.destination.browserOrigin, reviewResearchHost: "host", modelGatewayMachine: gateway });
    assert.deepEqual(await readdir(input.root, { recursive: true }), files);
    assert.equal(await readFile(paths.configPath, "utf8"), configText);
    assert.equal(await readFile(paths.publisherConfigPath, "utf8"), publisher);
    assert.equal(await readSavedSetupAnswers(input.environment, process.platform), undefined);
  }
  await rm(paths.publisherConfigPath);
  input.lines.length = 0;
  assert.equal(await runSetupCommand(["--print-join"], { ...input.options, isTTY: false }), 0);
  assert.equal(decodeSetupJoin(input.lines[0]!.split(" ").at(-1)!).corpusRepository, undefined);
});
await test("print-join refuses missing or invalid installed destinations without a join line", testOptions, async (context) => {
  const input = await fixture(context);
  await installedHost(input);
  const paths = resolveHostInstallPaths(input.environment, "host");
  const installed = JSON.parse(await readFile(paths.configPath, "utf8")) as ReturnType<typeof buildHostInstallConfig>;
  const publisher = JSON.stringify({ remoteUrl: host.destination.corpusRepository });
  for (const [configText, publisherText] of [
    [undefined, publisher], ["", publisher], ["{", publisher], ["{}", publisher],
    [JSON.stringify({ ...installed, sidecar: { ...installed.sidecar, fleet: undefined } }), publisher],
    [JSON.stringify({ ...installed, tunnel: { name: "cairn-host" } }), publisher],
    [JSON.stringify({ ...installed, fleet: {} }), publisher],
    [JSON.stringify({ ...installed, tunnel: { ...installed.tunnel, browserHostname: undefined } }), publisher],
    [JSON.stringify({ ...installed, tunnel: { ...installed.tunnel, uplinkHostname: "" } }), publisher],
  ]) {
    if (configText === undefined) await rm(paths.configPath); else await writeFile(paths.configPath, configText);
    if (publisherText === undefined) await rm(paths.publisherConfigPath); else await writeFile(paths.publisherConfigPath, publisherText);
    input.lines.length = 0;
    const files = await readdir(input.root, { recursive: true });
    assert.equal(await runSetupCommand(["--print-join"], { ...input.options, isTTY: false }), 1);
    assert.equal(input.lines.length, 1);
    assert.ok(input.lines[0]!.length > 0 && !input.lines[0]!.includes("cairn setup --join "));
    assert.deepEqual(await readdir(input.root, { recursive: true }), files);
    assert.equal(await readSavedSetupAnswers(input.environment, process.platform), undefined);
  }
  await installedHost(input);
  await privateDirectory(dirname(input.path));
  for (const saved of [JSON.stringify(member), "", "{", "{}"]) {
    await writeFile(input.path, saved, { mode: 0o600 });
    input.lines.length = 0;
    assert.equal(await runSetupCommand(["--print-join"], { ...input.options, isTTY: false }), 1);
    assert.ok(input.lines.every(line => !line.includes("cairn setup --join ")));
    assert.equal(await readFile(input.path, "utf8"), saved);
  }
});
await test("setup refuses a held setup lock before questions or command logs", testOptions, async context => {
  const input = await fixture(context);
  const attempt = await takePrivateRunLock(resolveSetupLockPath(input.environment));
  assert.equal(attempt.kind, "held");
  try {
    const before = (await readdir(input.root, { recursive: true })).sort();
    const prompts = scripted(["2", "host", "", "yes", "no", "no", "none", "example.test", "browser", "uplink", "tester@example.test", "no", "no"]);
    const exit = await runSetupCommand([], { ...input.options, prompt: prompts.prompt });
    assert.equal(input.lines.some(line => line.startsWith("Log:")), false);
    assert.equal(exit, 1);
    assert.equal(input.lines.at(-1), "Setup is already running.");
    assert.deepEqual(prompts.questions, []);
    assert.deepEqual((await readdir(input.root, { recursive: true })).sort(), before);
  } finally { attempt.lock.release(); }
});

await test("admission marker refuses publication failure and releases the lock", testOptions, async context => {
  const { environment } = await fixture(context);
  const path = resolveSetupLockPath(environment) + ".admission";
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const { holderPath } = installLockDiagnosticPaths(path);
  const write = filesystem.writeFileSync;
  const fault = context.mock.method(filesystem, "writeFileSync", (...args: Parameters<typeof write>) => {
    if (args[0] === holderPath) throw Object.assign(new Error("fixture disk full"), { code: "ENOSPC" });
    write(...args);
  });
  syncBuiltinESMExports();
  const identity = [member.nodeId, member.destination.uplinkUrl, member.destination.reviewResearchHost, "fixture-secret"] as const;
  try {
    await assert.rejects(takeSetupAdmissionWait(environment, identity).then(lock => lock.release()), /Cannot mark setup admission wait/u);
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  const lock = await takeSetupAdmissionWait(environment, identity);
  try { assert.equal(await setupAdmissionWaiting(environment, identity), true); }
  finally { lock.release(); }
});

await test("admission marker observer treats release before witness open as idle", testOptions, async context => {
  const { environment } = await fixture(context);
  const identity = [member.nodeId, member.destination.uplinkUrl, member.destination.reviewResearchHost, "fixture-secret"] as const;
  const lock = await takeSetupAdmissionWait(environment, identity);
  const { holderPath } = installLockDiagnosticPaths(resolveSetupLockPath(environment) + ".admission");
  const read = filesystem.readFileSync;
  const race = context.mock.method(filesystem, "readFileSync", (...args: Parameters<typeof read>) => {
    const result = read(...args);
    if (args[0] === holderPath) lock.release();
    return result;
  });
  syncBuiltinESMExports();
  try { assert.equal(await setupAdmissionWaiting(environment, identity), false); }
  finally { race.mock.restore(); syncBuiltinESMExports(); lock.release(); }
});

await test("CAI-3986 print-admit-line answers from the saved credential only while another setup waits", testOptions, async (context) => {
  const input = await fixture(context);
  const quiet = { ...input.options, isTTY: false, prompt: () => assert.fail("The admit line must not ask questions"),
    steps: [{ id: "must-not-run", applies: () => assert.fail("The admit line must not run setup steps"), check: () => assert.fail(), action: () => assert.fail() }] };
  const credential = resolveMemberInstallPaths(input.environment, "member").credentialPath;
  const secret = "dummy-machine-secret";
  await privateDirectory(dirname(input.path));
  await writeFile(input.path, JSON.stringify(member), { mode: 0o600 });
  if (process.platform === "win32") await secureWindowsDirectories([dirname(credential)]); else await mkdir(dirname(credential), { recursive: true, mode: 0o700 });
  await writeFile(credential, JSON.stringify({ nodeId: "member", secret }), { mode: 0o600 });
  // No setup is waiting: the line stays unprinted and setup runs as before, here stopping at its terminal question.
  assert.equal(await runSetupCommand(["--print-admit-line"], quiet), 3);
  assert.equal(input.lines.some(line => line.includes(secret)), false);
  assert.equal(await runSetupCommand(["--print-admit-line", "--save-admit-line"], quiet), 1);
  assert.equal(input.lines.at(-1), "No setup is waiting for admission.");
  await assert.rejects(stat(resolveMemberInstallPaths(input.environment, "member").lockPath), { code: "ENOENT" });
  const waiting = await takePrivateRunLock(resolveSetupLockPath(input.environment));
  assert.equal(waiting.kind, "held");
  let marker: Awaited<ReturnType<typeof takeSetupAdmissionWait>> | undefined;
  try {
    await context.test("a setup lock outside admission does not expose the admit line", async () => {
      assert.equal(await runSetupCommand(["--print-admit-line", "--save-admit-line"], quiet), 1);
      assert.equal(input.lines.at(-1), "No setup is waiting for admission.");
    });
    marker = await takeSetupAdmissionWait(input.environment, ["member", member.destination.uplinkUrl, member.destination.reviewResearchHost, secret]);
    for (const [nodeId, saved, code, last] of [["member", "short", 1, "The saved machine credential cannot be used."], ["other", secret, 1, "The saved machine credential cannot be used."], ["member", secret, 0, "Run it on host in a private terminal."]] as const) {
      await writeFile(credential, JSON.stringify({ nodeId, secret: saved }), { mode: 0o600 });
      input.lines.length = 0;
      assert.equal(await runSetupCommand(["--print-admit-line"], quiet), code);
      assert.equal(input.lines.at(-1), last);
    }
    const line = memberAdmitLine(member.destination.reviewResearchHost, "member", secret);
    assert.deepEqual(input.lines, ["This line holds this machine's credential.", line, "Run it on host in a private terminal."]);
    input.lines.length = 0;
    assert.equal(await runSetupCommand(["--print-admit-line", "--cloudflare-token-file", credential], quiet), 1);
    assert.equal(input.lines.at(-1), "Setup is already running.");
    assert.equal(input.lines.some(output => output.includes(secret)), false);
    const file = join(dirname(credential), "admit-line.txt");
    await context.test("saving the admit line rereads the credential after taking the lock", async () => {
        const replacement = context.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
        databaseExec.call(this, sql);
        if (sql === "BEGIN IMMEDIATE" && this.location() === resolveMemberInstallPaths(input.environment, "member").lockPath) {
          writeFileSync(credential, JSON.stringify({ nodeId: "member", secret: secret + "-replacement" }));
        }
      });
      try {
        assert.equal(await runSetupCommand(["--print-admit-line", "--save-admit-line"], quiet), 1);
        assert.equal(input.lines.at(-1), "No setup is waiting for admission.");
        await assert.rejects(stat(file), { code: "ENOENT" });
      } finally { replacement.mock.restore(); }
      await writeFile(credential, JSON.stringify({ nodeId: "member", secret }), { mode: 0o600 });
    });
    input.lines.length = 0;
    assert.equal(await runSetupCommand(["--print-admit-line", "--save-admit-line"], quiet), 0);
    assert.equal(await readFile(file, "utf8"), `${line}\n`);
    if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.deepEqual(input.lines, [`Admit line saved to ${file}. Run it on host.`]);
    assert.equal(await runSetupCommand(["--save-admit-line"], quiet), 1);
    assert.equal(input.lines.at(-1), "--save-admit-line goes with --print-admit-line.");
    marker.release();
    const probe = context.mock.method(DatabaseSync.prototype, "exec", databaseExec);
    try {
      assert.equal(await setupAdmissionWaiting(input.environment), false);
      assert.equal(probe.mock.calls.some(call => call.arguments[0] === "BEGIN IMMEDIATE"), false);
    } finally { probe.mock.restore(); }
  } finally { marker?.release(); waiting.lock.release(); }
});
await test("mutable answers replace old values and reach the next real step", testOptions, async (context) => {
  const input = await fixture(context);
  await input.document({ ...host, machineName: "Answer Name" });
  assert.equal(await runSetupCommand(["--answers", input.input, "--machine-name", "Flag Name"], input.options), 0);
  await installedHost(input);
  const answers = parseSetupAnswers({ ...host, agents: ["codex"], gatewayKinds: ["claude"], cloudflare: { ...host.cloudflare!, allowedEmail: "changed@example.test" } });
  await input.document({ ...answers, machineName: "Different Name" });
  let observed: SetupAnswers | undefined;
  assert.equal(await runSetupCommand(["--answers", input.input], { ...input.options, steps: [{ id: "consumer", applies: () => true, check: () => Promise.resolve(observed === undefined ? { state: "absent" } : { state: "done-and-ours" }), action: (current) => { observed = current.answers; return Promise.resolve(); } }] }), 0);
  assert.deepEqual([observed, await readSavedSetupAnswers(input.environment, process.platform), readMachineName(input.environment), input.lines.includes("Use cairn machine rename to change the saved name.")], [answers, answers, "Flag Name", true]);
});
await test("installed immutable identity survives a removed answers file; refusal preserves old bytes", testOptions, async (context) => {
  const input = await fixture(context);
  await installedHost(input);
  await input.document(host);
  assert.equal(await runSetupCommand(["--answers", input.input], input.options), 0);
  const saved = await readFile(input.path, "utf8");
  const local = parseSetupAnswers({ version: 1, role: "host", hostMode: "local", nodeId: host.nodeId, agents: host.agents, gatewayKinds: [],
    destination: { hostNodeId: host.nodeId, reviewResearchHost: host.nodeId, modelGatewayMachine: null } });
  for (const changed of [local, { ...host, nodeId: "other", destination: { ...host.destination, hostNodeId: "other" } }, { ...host, cloudflare: { ...host.cloudflare!, browserHostname: "other.example.test" } }]) {
    await input.document(changed);
    assert.equal(await runSetupCommand(["--answers", input.input], input.options), 1);
    if (changed.hostMode === "local") assert.match(input.lines.join("\n"), /Host mode cannot change after installation/u);
    assert.equal(await readFile(input.path, "utf8"), saved);
  }
  await rm(input.path);
  assert.equal(await readSavedSetupAnswers(input.environment, process.platform), undefined);
  await input.document({ ...host, nodeId: "other", destination: { ...host.destination, hostNodeId: "other" } });
  assert.equal(await runSetupCommand(["--answers", input.input], input.options), 1);
  await assert.rejects(stat(input.path), { code: "ENOENT" });
});
await test("missing, empty, malformed, shared and symlinked input never writes answers", testOptions, async (context) => {
  const input = await fixture(context);
  assert.equal(await runSetupCommand(["--answers", input.input], input.options), 1);
  for (const text of ["", "{", "{}", JSON.stringify({ answers: host, confirmed: true, secret: "dummy-secret" })]) {
    await writeFile(input.input, text, { mode: 0o600 });
    assert.equal(await runSetupCommand(["--answers", input.input], input.options), 1);
  }
  await input.document(host);
  if (process.platform !== "win32") {
    await chmod(input.input, 0o644);
    await assert.rejects(readSetupDocument(input.input, process.platform));
    await chmod(input.input, 0o600);
    const link = join(input.root, "linked.json"); await symlink(input.input, link);
    await assert.rejects(readSetupDocument(link, process.platform));
  }
  await assert.rejects(stat(input.path), { code: "ENOENT" });
  assert.equal(input.lines.join("\n").includes("dummy-secret"), false);
});
await test("member join requires matching destination and confirmed answers; human step stays distinct", testOptions, async (context) => {
  const input = await fixture(context);
  await input.document(member);
  const login: SetupStep<SetupAnswers>[] = [{ id: "agent-login", applies: () => true, check: () => Promise.resolve({ state: "absent" }), action: (_current, handoffs) => handoffs.terminal("Sign in to Codex.", "must-not-start", []) }];
  const reached: SetupAnswers[] = [];
  const steps: SetupStep<SetupAnswers>[] = [{ id: "member", applies: () => true, check: current => { reached.push(current.answers); return Promise.resolve({ state: "done-and-ours" }); }, action: () => Promise.resolve() }, ...login];
  const UPLINK = ["uplink", "example", "test"].join(".");
  const readJoin = (value: string) => value === UPLINK ? Promise.resolve(member.destination) : Promise.resolve(undefined);
  for (const join of [encodeSetupJoin(member.destination), UPLINK]) {
    assert.equal(await runSetupCommand(["--join", join, "--answers", input.input], { ...input.options, isTTY: false, readJoin, steps }), 3);
    assert.ok(input.lines.some(line => line.startsWith("agent-login: Sign in to Codex.")), input.lines.join("\n"));
  }
  assert.deepEqual(reached[1], reached[0], "a host address reaches the same member steps, admission included, as the join line");
  const wrong = ["wrong", "example", "test"].join(".");
  assert.equal(await runSetupCommand(["--join", wrong, "--answers", input.input], { ...input.options, isTTY: false, readJoin: () => Promise.reject(new Error(`Cannot reach ${wrong}.`)), steps: login }), 1);
  assert.equal(input.lines.at(-1), `Cannot reach ${wrong}.`);
  const saved = await readFile(input.path, "utf8");
  await installedMember(input);
  const localJoin = { ...member.destination }; delete localJoin.corpusRepository;
  let retainedRemote: string | undefined;
  assert.equal(await runSetupCommand(["--join", encodeSetupJoin(localJoin), "--answers", input.input], { ...input.options,
    steps: [{ id: "legacy-member", applies: () => true, check: () => Promise.resolve(retainedRemote === undefined ? { state: "absent" } : { state: "done-and-ours" }), action: current => { retainedRemote = current.answers.destination.corpusRepository; return Promise.resolve(); } }] }), 0, input.lines.join("\n"));
  assert.equal(retainedRemote, member.destination.corpusRepository);
  assert.equal(await runSetupCommand(["--join", encodeSetupJoin({ ...member.destination, hostNodeId: "other" }), "--answers", input.input], input.options), 1);
  assert.equal(input.lines.at(-1), `Answers do not match the join destination. Answers: ${input.input}`);
  assert.equal(await readFile(input.path, "utf8"), saved);
});
await test("CAI-3195 missing TTY, cancelled input and an unanswered question cannot publish", testOptions, async (context) => {
  const input = await fixture(context);
  assert.equal(await runSetupCommand([], { ...input.options, isTTY: false }), 3);
  assert.equal(await runSetupCommand([], { ...input.options, signal: AbortSignal.abort() }), 130);
  const started = Promise.withResolvers<void>();
  const clock = new SteppedClock();
  const controller = new AbortController();
  const running = runSetupCommand([], { ...input.options, clock, signal: controller.signal, prompt: () => { started.resolve(); return new Promise<string>(() => undefined); } });
  await started.promise;
  assert.equal(clock.callbacks.size, 0);
  clock.advance(3_600_000);
  controller.abort();
  assert.equal(await running, 130);
  await assert.rejects(stat(input.path), { code: "ENOENT" });
});
function startSetup(argumentsList: readonly string[], environment: NodeJS.ProcessEnv, preload: string, input: "ignore" | "pipe") {
  return spawn(process.execPath, ["--import", preload, fileURLToPath(new URL("../src/bin.ts", import.meta.url)), "setup", ...argumentsList], { env: environment, stdio: [input, "pipe", "pipe"] });
}
await test("public CLI saves host answers, refuses an unsupported POSIX shell and prints join", { ...testOptions, skip: process.platform === "win32" }, async (context) => {
  const input = await fixture(context);
  await input.document(host);
  const run = (args: string[], environment = input.environment, preload = "data:text/javascript,") => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = startSetup(args, { ...process.env, ...environment, CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: host.agents, gateway: false }), SHELL: "/unsupported/setup-shell" },
      preload, "ignore");
    let output = ""; child.stdout!.on("data", (chunk: Buffer) => { output += chunk.toString(); }); child.stderr!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.on("error", reject); child.on("close", (code) => resolve({ code, output }));
  });
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address() as AddressInfo;
  const args = ["--answers", input.input, "--codex-gateway-port", String(port)];
  try {
    const refused = await run(args);
    assert.equal(refused.code, 1, refused.output);
    assert.match(refused.output, new RegExp(`gateway-client-port-in-use: codex port ${port} is held by`, "u"));
    assert.equal(await readSavedSetupAnswers(input.environment, process.platform), undefined);
  } finally {
    await new Promise<void>((resolve, reject) => reservation.close(error => error === undefined ? resolve() : reject(error)));
  }
  const saved = await run(args);
  assert.equal(saved.code, 1, saved.output);
  assert.deepEqual((await readSavedSetupAnswers(input.environment, process.platform))?.gatewayClientPorts, { codex: port });
  const rerun = await run(["--answers", input.input]);
  assert.equal(rerun.code, 1, rerun.output);
  assert.deepEqual((await readSavedSetupAnswers(input.environment, process.platform))?.gatewayClientPorts, { codex: port });
  const printed = await run(["--print-join"]); assert.equal(printed.code, 0, printed.output);
  assert.ok(printed.output.includes("cairn setup --join "));
  assert.equal((await run(["--print-join", "--cloudflare-token-file", input.input])).code, 1);

  const shell = await fixture(context);
  const cloudflare = { ...host.cloudflare! };
  delete cloudflare.relayHostname;
  await shell.document({ ...host, cloudflare, gatewayKinds: [], destination: { ...host.destination, modelGatewayMachine: null } });
  const unsupported = await run(["--answers", shell.input], shell.environment,
    'data:text/javascript,Object.defineProperty(process,"platform",{value:"darwin"})');
  assert.equal(unsupported.code, 1, unsupported.output);
  assert.match(unsupported.output, /tool-herdr: Use zsh or bash for setup/u);
});
await test("a fresh member refuses an explicitly chosen busy gateway port before saving answers", { ...testOptions, skip: process.platform === "win32" }, async (context) => {
  const input = await fixture(context);
  await input.document(member);
  const held = createServer();
  context.after(() => new Promise<void>(resolve => held.close(() => resolve())));
  held.listen(0, "127.0.0.1");
  await once(held, "listening");
  const { port } = held.address() as AddressInfo;
  for (const kind of ["codex", "gemini"]) {
    const child = startSetup(["--answers", input.input, `--${kind}-gateway-port`, String(port)], {
      ...process.env, ...input.environment,
      CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: member.agents, gateway: false }),
    }, 'data:text/javascript,', "ignore");
    let output = "";
    child.stdout!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    const code = await new Promise<number | null>(resolve => child.once("close", resolve));
    assert.equal(code, 1, output);
    assert.match(output, new RegExp(`gateway-client-port-in-use: ${kind} port ${port} is held by`, "u"));
    assert.equal(await readSavedSetupAnswers(input.environment, process.platform), undefined);
  }
});

// The child is the real CLI. The preload only marks its pipes as a terminal, sends Cloudflare calls to the loopback stand-in,
// and on every POSIX runner reports macOS, the platform whose tool and service steps these stand-ins answer.
const TYPED_SETUP_PRELOAD = `data:text/javascript,${encodeURIComponent([
  `Object.defineProperty(process, "platform", { value: "darwin" });`,
  `for (const stream of [process.stdin, process.stdout, process.stderr]) Object.defineProperty(stream, "isTTY", { value: true });`,
  `process.stdin.setRawMode = function (raw) { this.isRaw = raw; return this; };`,
  `const standIn = process.env.CAIRN_TEST_CLOUDFLARE_STAND_IN; const network = globalThis.fetch;`,
  `globalThis.fetch = (input, init) => { const url = new URL(input instanceof Request ? input.url : String(input));`,
  `  return url.origin === ${JSON.stringify(new URL(SETUP_CLOUDFLARE_API).origin)} ? network(standIn + url.pathname + url.search, init) : Promise.reject(new Error("No network in this test.")); };`,
].join("\n"))}`;
const TOKEN_INSTRUCTION = "Create the cairn-setup token, then paste it.";
const TOKEN_PROMPT = `${TOKEN_INSTRUCTION} (hidden): `;
type TypedRun = { asked: string[]; stdout: string; stderr: string; code: number | null };
/** Types each reply when its question appears on screen, and the token at the hidden prompt. */
function typedSetup(environment: NodeJS.ProcessEnv, replies: Readonly<Record<string, string>>, token: string) {
  const child = startSetup([], environment, TYPED_SETUP_PRELOAD, "pipe");
  const run: TypedRun = { asked: [], stdout: "", stderr: "", code: null };
  const watchers = new Set<() => void>();
  let closed = false; let answeredOut = 0; let answeredError = 0;
  const transcript = () => `exit ${run.code}\n--- stdout\n${run.stdout}\n--- stderr\n${run.stderr}`;
  const type = (text: string): void => { child.stdin!.write(text); };
  child.stdout!.on("data", (bytes: Buffer) => {
    run.stdout += bytes.toString();
    for (;;) {
      const pending = run.stdout.slice(answeredOut);
      const next = Object.keys(replies).map(question => [question, pending.indexOf(question)] as const).filter(([, at]) => at >= 0).sort((left, right) => left[1] - right[1])[0];
      if (next === undefined) break;
      run.asked.push(next[0]); answeredOut += next[1] + next[0].length; type(`${replies[next[0]] ?? ""}\r`);
    }
    if (/\?( \[[^\]]*\])? $/u.test(run.stdout.slice(answeredOut))) child.kill();
    for (const watcher of watchers) watcher();
  });
  child.stderr!.on("data", (bytes: Buffer) => {
    run.stderr += bytes.toString();
    for (let at = run.stderr.indexOf(TOKEN_PROMPT, answeredError); at >= 0; at = run.stderr.indexOf(TOKEN_PROMPT, answeredError)) {
      run.asked.push(TOKEN_PROMPT); answeredError = at + TOKEN_PROMPT.length; type(`${token}\r`);
    }
    for (const watcher of watchers) watcher();
  });
  const exited = new Promise<TypedRun>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", code => { run.code = code; closed = true; for (const watcher of watchers) watcher(); resolve(run); });
  });
  const until = (event: string, reached: () => boolean) => new Promise<void>((resolve, reject) => {
    const watcher = (): void => {
      if (reached()) { watchers.delete(watcher); resolve(); }
      else if (closed) { watchers.delete(watcher); reject(new Error(`Setup exited before ${event}.\n${transcript()}`)); }
    };
    watchers.add(watcher); watcher();
  });
  return { run, type, exited, until, transcript, stop: () => { if (!closed) child.kill(); } };
}
await test("CAI-4053: real setup with typed answers asks each question once, resumes after Ctrl+C and reruns without the token", { ...testOptions, skip: process.platform === "win32" ? "Setup's tool lookup needs a POSIX login shell" : false }, async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "setup-typed-it's-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const standIns = join(root, "stand-ins"); const tools = join(root, "tools");
  await mkdir(standIns); await mkdir(tools); await mkdir(join(root, "tmp"));
  for (const [tool, version] of [["herdr", "herdr 0.9.5"], ["cloudflared", "cloudflared version 2026.10.0"]] as const) await writeFile(join(tools, tool), `#!/bin/sh\necho '${version}'\n`, { mode: 0o755 });
  // Every service manager call fails, so setup stops at the host config check and never reaches the machine's launchd.
  await writeFile(join(standIns, "launchctl"), "#!/bin/sh\necho 'No service manager in this test.' >&2\nexit 1\n", { mode: 0o755 });
  // Setup finds its tools through a login shell that reads this profile from the temporary home.
  await writeFile(join(root, ".bash_profile"), 'PATH="$CAIRN_TEST_TOOLS:$PATH"\n');
  const recorded = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/resources.json", import.meta.url), "utf8")) as CloudflareApiFixture;
  const token = "synthetic".repeat(5);
  const api = createStatefulCloudflareApiFake(token, recorded);
  const failures: unknown[] = [];
  let holdAccess = true; let accessHeld = false;
  const standIn = createServer((request, response) => {
    const body: Buffer[] = [];
    request.on("data", (chunk: Buffer) => body.push(chunk));
    request.on("end", () => {
      const url = new URL(request.url!, new URL(SETUP_CLOUDFLARE_API).origin);
      const method = request.method ?? "GET";
      if (holdAccess && method === "POST" && url.pathname.endsWith("/access/apps")) { accessHeld = true; return; }
      let reply: Promise<Response>;
      try { reply = api.fetcher(url, { method, redirect: "error", headers: { Authorization: request.headers.authorization ?? "" }, ...(body.length === 0 ? {} : { body: Buffer.concat(body).toString() }) }); }
      catch (error) { failures.push(error); reply = Promise.resolve(Response.json({ success: false, errors: [], result: null }, { status: 500 })); }
      void reply.then(async answer => { response.writeHead(answer.status, { "content-type": "application/json" }); response.end(await answer.text()); });
    });
  });
  await new Promise<void>(resolve => { standIn.listen(0, "127.0.0.1", resolve); });
  context.after(() => { standIn.closeAllConnections(); standIn.close(); });
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), TMPDIR: join(root, "tmp"),
    // An SSH session keeps setup from opening a browser or an editor; the token goes through the hidden prompt.
    PATH: `${standIns}:/usr/bin:/bin`, CAIRN_TEST_TOOLS: tools, SHELL: "/bin/bash", SSH_TTY: "/dev/ttys000", CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: ["claude"], gateway: false }),
    CAIRN_TEST_CLOUDFLARE_STAND_IN: `http://127.0.0.1:${(standIn.address() as AddressInfo).port}` };
  requireIsolatedInstallHome(environment);
  const confirm = "Continue with host test-host?";
  const replies = { [modeQuestion]: "2", "Host or member?": "host", "Node ID (permanent)?": "test-host", "Use Claude Code here?": "yes", "Use Codex here?": "no", "Use Gemini here?": "no",
    "Which model gateways (claude, codex, gemini or none)?": "none", "Your domain on Cloudflare?": "", "Browser hostname?": "browser", "Uplink hostname?": "uplink",
    "Allowed sign-in email?": "tester@example.test", "Machine name?": "Test Host", [confirm]: "yes" };
  const instructions = (run: TypedRun) => run.stdout.split(TOKEN_INSTRUCTION).length - 1;
  const first = typedSetup(environment, replies, token);
  context.after(first.stop);
  await first.until("the Access request was held", () => accessHeld);
  await first.until("the held wait showed its elapsed time", () => /cairn: creating Cloudflare Access \([1-9]\d*s\)/u.test(first.run.stderr));
  first.type("\u0003");
  const interrupted = await first.exited;
  assert.equal(interrupted.code, 130, first.transcript());
  assert.ok(interrupted.stdout.includes("Setup cancelled."), first.transcript());
  assert.deepEqual(interrupted.asked, [modeQuestion, "Host or member?", "Node ID (permanent)?", "Use Claude Code here?", "Use Codex here?", "Use Gemini here?", "Which model gateways (claude, codex, gemini or none)?",
    TOKEN_PROMPT, "Your domain on Cloudflare?", "Browser hostname?", "Uplink hostname?", "Allowed sign-in email?", "Machine name?", confirm], first.transcript());
  assert.equal(instructions(interrupted), 1, first.transcript());
  assert.deepEqual(api.writes.map(path => path.split("/").at(-1)), ["cfd_tunnel", "dns_records", "dns_records"]);
  holdAccess = false;
  const resumed = typedSetup(environment, replies, token);
  context.after(resumed.stop);
  const second = await resumed.exited;
  assert.deepEqual(second.asked, [confirm, TOKEN_PROMPT], resumed.transcript());
  assert.equal(instructions(second), 1, resumed.transcript());
  assert.deepEqual(api.writes.map(path => path.split("/").at(-1)), ["cfd_tunnel", "dns_records", "dns_records", "apps"], resumed.transcript());
  assert.equal(second.code, 1, resumed.transcript());
  assert.ok(second.stdout.includes("cloudflare-install-arguments: Checked\nThis host now stores review results.\nreview-history: Checked\nhost-config: Cannot verify the host install."), resumed.transcript());
  const calls = api.calls.length;
  const rerun = typedSetup(environment, replies, token);
  context.after(rerun.stop);
  const third = await rerun.exited;
  assert.deepEqual(third.asked, [confirm], rerun.transcript());
  assert.equal(api.calls.length, calls, "A rerun after the Cloudflare parts finished must not call Cloudflare");
  assert.equal(third.code, 1, rerun.transcript());
  assert.ok(third.stdout.includes("cloudflare-install-arguments: Checked\nreview-history: Checked\nhost-config: Cannot verify the host install."), rerun.transcript());
  assert.deepEqual(failures, []);
});
for (const field of ["hostNodeId", "reviewResearchHost", "corpusRepository"] as const) {
  await test(`installed member refuses changed ${field} with saved answers`, testOptions, async (context) => {
    const input = await fixture(context);
    await input.document(member); assert.equal(await runSetupCommand(["--answers", input.input], input.options), 0);
    await installedMember(input);
    const saved = await readFile(input.path, "utf8");
    await input.document({ ...member, destination: { ...member.destination, [field]: field === "corpusRepository" ? "git@github.com:tester/other.git" : "other" } });
    assert.equal(await runSetupCommand(["--answers", input.input], input.options), 1);
    assert.ok(input.lines.at(-1)?.includes(input.path));
    assert.equal(await readFile(input.path, "utf8"), saved);
  });
}
await test("declining a fresh or saved summary saves no setup data", testOptions, async (context) => {
  const input = await fixture(context);
  // The saved-answers ACL check starts Windows PowerShell 5.1, which creates %USERPROFILE%\AppData\Roaming; a real profile already has it.
  if (process.platform === "win32") await mkdir(join(input.root, "AppData", "Roaming"), { recursive: true });
  for (const [saved, decline] of [[undefined, "n"], [host, "no"], [member, ""]] as const) {
    if (saved !== undefined) {
      await privateDirectory(dirname(input.path));
      await writeFile(input.path, JSON.stringify(saved), { mode: 0o600 });
    }
    const files = await readdir(input.root, { recursive: true });
    const before = saved === undefined ? undefined : await readFile(input.path, "utf8");
    const prompt = scripted([...(saved === undefined ? ["2", "host", "", "yes", "no", "no", "none", "example.test", "browser", "uplink", "tester@example.test"] : []), decline, "no"]);
    input.lines.length = 0;
    assert.equal(await runSetupCommand([], { ...input.options, nodeId: "host", prompt: prompt.prompt,
      steps: [{ id: "must-not-run", applies: () => assert.fail("Decline must not run setup steps"), check: () => assert.fail(), action: () => assert.fail() }],
    }), 0, input.lines.join("\n"));
    assert.deepEqual(prompt.questions.slice(-2), [`Continue with host ${saved?.destination.hostNodeId ?? "host"}?`, "Change the answers?"]);
    assert.ok(input.lines.includes("No changes made."));
    const lock = resolveSetupLockPath(input.environment);
    const lockEntries = [lock, dirname(lock), dirname(dirname(lock))].map(path => relative(input.root, path));
    assert.deepEqual((await readdir(input.root, { recursive: true })).filter(path => !lockEntries.includes(path)),
      files.filter(path => !lockEntries.includes(path)));
    if (before === undefined) await assert.rejects(stat(input.path), { code: "ENOENT" });
    else assert.equal(await readFile(input.path, "utf8"), before);
  }
});
await test("declining bootstrap setup returns an incomplete exit status", testOptions, async (context) => {
  const input = await fixture(context);
  if (process.platform === "win32") await mkdir(join(input.root, "AppData", "Roaming"), { recursive: true });
  await privateDirectory(dirname(input.path));
  const saved = JSON.stringify(host);
  await writeFile(input.path, saved, { mode: 0o600 });
  const prompt = scripted(["no", "no"]);
  assert.equal(await runSetupCommand([], { ...input.options, environment: { ...input.options.environment, CAIRN_BOOTSTRAP_DEFER_LAUNCHER: "1" }, prompt: prompt.prompt,
    steps: [{ id: "must-not-run", applies: () => assert.fail("Decline must not run setup steps"), check: () => assert.fail(), action: () => assert.fail() }],
  }), 3, input.lines.join("\n"));
  assert.ok(input.lines.includes("No changes made."));
  assert.equal(await readFile(input.path, "utf8"), saved);
});

await test("declining a saved summary asks again from the saved answers and saves a new hostname", testOptions, async (context) => {
  const input = await fixture(context);
  await privateDirectory(dirname(input.path));
  await writeFile(input.path, JSON.stringify(host), { mode: 0o600 });
  const replies = Object.assign(Object.create(null) as Record<string, string[]>, { "Continue with host host?": ["no", "yes"], "Change the answers?": ["yes"], "Browser hostname?": ["other"] });
  const defaults = Object.create(null) as Record<string, string>;
  assert.equal(await runSetupCommand([], { ...input.options, nodeId: "host", prompt: (question, fallback) => {
    defaults[question] ??= fallback;
    return Promise.resolve(replies[question]?.shift() ?? "");
  } }), 0, input.lines.join("\n"));
  assert.equal(defaults["Browser hostname?"], "browser.example.test");
  assert.equal(input.lines.filter(line => line === "Browser: other.example.test").length, 1);
  assert.deepEqual(await readSavedSetupAnswers(input.environment, process.platform), { ...host,
    destination: { ...host.destination, browserOrigin: "https://other.example.test" }, cloudflare: { ...host.cloudflare!, browserHostname: "other.example.test" } });
});

async function reask(previous: SetupAnswers, changes: Record<string, string> = {}, joined?: SetupDestination) {
  const defaults = Object.create(null) as Record<string, string>;
  const answers = await askSetupQuestions((question, fallback) => { defaults[question] = fallback; return Promise.resolve(changes[question] ?? ""); }, noPrint, "machine", new AbortController().signal, joined, previous);
  return { answers, defaults };
}
await test("same-role defaults retain explicit choices and current join values", testOptions, async () => {
  assert.deepEqual((await reask(host)).answers, host);
  assert.deepEqual((await reask(member)).answers, member);
  const joined = { ...host.destination, hostNodeId: "other", reviewResearchHost: "remote", corpusRepository: "git@github.com:tester/other.git", modelGatewayMachine: null };
  assert.deepEqual((await reask(member, {}, joined)).answers.destination, joined);
});


await test("old saved answers and an old join line still parse with their publication marker dropped", testOptions, async (context) => {
  const input = await fixture(context);
  const old = { ...host, destination: { ...host.destination, publicationMarker: "2026-10-21-00000000-0000-4000-8000-000000000001" } };
  await input.document(host);
  assert.equal(await runSetupCommand(["--answers", input.input], input.options), 0);
  await writeFile(input.path, JSON.stringify(old), { mode: 0o600 });
  await installedHost(input);
  assert.equal(await runSetupCommand(["--answers", input.input], input.options), 0, input.lines.join("\n"));
  assert.deepEqual(await readSavedSetupAnswers(input.environment, process.platform), host);
  const data = Buffer.from(JSON.stringify({ version: 1, destination: old.destination })).toString("base64url");
  assert.deepEqual(decodeSetupJoin(`${data}.${createHash("sha256").update(data).digest("hex")}`), host.destination);
});

await test("bootstrap choices are reused without repeating role, agent or gateway questions", async () => {
  const joined = await askSetupQuestions(question => question.startsWith("Repository for scheduled reviews") ? Promise.resolve("") : assert.fail("Member bootstrap must not repeat questions"), noPrint, "default", new AbortController().signal,
    member.destination, member, { role: "member", nodeId: "new-member", agents: ["claude"], modelGatewayMachine: "gateway" });
  assert.deepEqual([joined.nodeId, joined.agents, joined.destination], ["new-member", ["claude"], member.destination]);
  const input = scripted(["example.test", "browser", "uplink", "relay", "tester@example.test"]);
  const result = await askSetupQuestions(input.prompt, noPrint, "default", new AbortController().signal,
    undefined, undefined, { role: "host", nodeId: "new-host", agents: ["claude", "codex"], gatewayKinds: ["codex"], modelGatewayMachine: "gateway" }, undefined, false, undefined, { hostMode: "local" });
  assert.deepEqual(input.questions, ["Your domain on Cloudflare?", "Browser hostname?", "Uplink hostname?", "Gateway relay hostname?", "Allowed sign-in email?"]);
  assert.equal(result.nodeId, "new-host");
  assert.deepEqual(result.agents, ["claude", "codex"]);
  assert.deepEqual(result.gatewayKinds, ["codex"]);
});

await finishTests();
