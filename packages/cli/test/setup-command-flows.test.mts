import type { SetUpRecord } from "../src/review-request.ts";
import { fixtureAgentResolution } from "../../../test-support/agent-cli.mts";
import { takePrivateRunLock, withSharedPowerShell } from "@cairn/host-service";
import { setupGitConfig } from "./support/setup-git-config.mts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import { madeUpEnvironment } from "../../../test-support/made-up-environment.mts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { mock, test } from "node:test";
import { chmodSync, readFileSync } from "node:fs";
import { access, chmod, mkdir, readFile, readdir, realpath, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { linkDirectory } from "../../../test-support/symlink.mts";
import { readSetupParts, setupPartsPath } from "../src/setup-parts.ts";
import * as runner from "../src/setup-runner.ts";
import * as savedAnswers from "../src/setup-answers.ts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import type { SetupHandoffs } from "../src/setup-handoffs.ts";
import { SETUP_CLOUDFLARE_TOKEN_PAGE } from "@cairn/contract/config";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { SteppedClock } from "./support/setup-clock.mts";
import { saveSetupSelection, setupSelectionPath } from "../src/setup-selection.ts";
import { buildHostInstallConfig, buildInstallConfig, resolveHostInstallPaths, resolveSetupAnswersPath, resolveSetupLockPath } from "@cairn/contract/install-config";
import { createBootstrapTemplate } from "@cairn/corpus-core";
import { encodeSetupJoin } from "../src/setup-join.ts";
import { recordFirstHost, recordOpenMove, writeHostFault } from "@cairn/contract/host-record";
import { endMoveByHand } from "@cairn/contract/program-run";
import { treeBytes } from "./host-install-fixture.mts";
import { checkSetupPrerequisites } from "../src/setup-prerequisite-runtime.ts";
import { createSetupToolRuntime } from "../src/setup-tool-runtime.ts";
import { windowsChildVariables } from "@cairn/host-service/windows-child-environment";
import { HERDR_MANUAL_RESUME_EXIT_CODE } from "@cairn/contract/config-values";
import { LOCAL_SIGN_IN_CODE_PATH, LOCAL_SIGN_IN_PAGE_PATH, PERSON_CHECK_FILE_NAME, PERSON_CHECK_LATCH_FILE_NAME, PERSON_CHECK_SETUP_MS } from "@cairn/contract";
import { readReceipt, receiptPath } from "@cairn/contract/install-receipt";
import { setupCommandLog } from "../src/outside-command.ts";

const { readSetupDocument, readSavedSetupAnswers } = savedAnswers;
const { runSetupSteps } = runner;
let verifyRealSetupLock = false;
let runCompletionSteps = false;
let observed: readonly string[] = [];
let observedBrowser: unknown;
let savedOverride: SetupAnswers | undefined;
const documents = new Map<string, unknown>();
let stepResult: runner.SetupResult = { exitCode: 0 };
let runEverySetupStep = false;
let afterSteps: ((steps: readonly runner.SetupStep<SetupAnswers>[], context: runner.SetupContext<SetupAnswers>, options?: runner.SetupOptions) => Promise<void>) | undefined;
mock.module("../src/setup-answers.ts", { namedExports: {
  ...savedAnswers,
  readSetupDocument: (path: string) => documents.has(path) ? Promise.resolve(documents.get(path)) : readSetupDocument(path, process.platform),
  readSavedSetupAnswers: (...request: Parameters<typeof readSavedSetupAnswers>) => savedOverride === undefined ? readSavedSetupAnswers(request[0], process.platform, request[2], request[3]) : Promise.resolve(savedOverride),
} });
mock.module("../src/setup-runner.ts", { namedExports: {
  ...runner,
  runSetupSteps: async (steps: readonly runner.SetupStep<SetupAnswers>[], context: runner.SetupContext<SetupAnswers>, options?: runner.SetupOptions) => {
    assert.equal(new Set(steps.map(step => step.id)).size, steps.length, "The runner rejects duplicate step IDs before checking applicability.");
    observed = steps.filter(step => step.applies(context)).map(step => step.id);
    observedBrowser = options?.browser;
    await afterSteps?.(steps, context, options);
    if (runEverySetupStep) return runSetupSteps(steps, context, options);
    if (verifyRealSetupLock) return runSetupSteps([{ id: "fixture", applies: () => true,
      check: () => Promise.resolve({ state: "done-and-ours" }), action: () => assert.fail() }], context, options);
    if (runCompletionSteps) return runSetupSteps(steps.filter(step => step.id === "setup-parts-started"
      || step.id === "setup-complete" || step.id.endsWith("-finished")), context, options);
    return stepResult;
  },
} });
const { runSetupCommand } = await import("../src/setup-command.ts");
// No real question to the host, which starts PowerShell on Windows; the case about the line passes its own.
const OFFLINE = { docker: ABSENT_DOCKER, recordSetUp: () => Promise.resolve({ state: "not-read" as const }),
  resolveAgentCli: (command: string) => Promise.resolve({ found: false as const, command, absent: true as const, detail: "fixture CLI absent" }) };
const standardUser = () => Promise.resolve({ exitCode: 0, stdout: "False", stderr: "" });
const elevatedUser = () => Promise.resolve({ exitCode: 0, stdout: "True", stderr: "" });
const recorded = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/resources.json", import.meta.url), "utf8")) as {
  testInputs: { uplinkUrl: string; corpusRepository: string };
  zone: { name: string }; dns: { name: string }; policy: { include: { email: { email: string } }[] };
};

await test("setup refuses orphaned retirement and keeps readiness for a local gateway on retry", async context => {
  const home = await darwinPrivateTempDirectory(join(tmpdir(), "setup-retirement-"));
  context.after(() => { afterSteps = undefined; documents.clear(); return rm(home, { recursive: true, force: true }); });
  const digest = "a".repeat(64);
  const retired = join(home, `.kept-model-gateways.retiring-${digest}`);
  const environment = { ...madeUpEnvironment(home), HOME: home,
    CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: ["codex"], gateway: true }) };
  const base = hostAnswers();
  const answers: SetupAnswers = { ...base, gatewayKinds: ["claude"], destination: { ...base.destination, modelGatewayMachine: base.nodeId },
    cloudflare: { ...base.cloudflare!, relayHostname: `relay.${recorded.zone.name}` } };
  const file = join(home, "answers.json"), lines: string[] = [];
  documents.set(file, { answers, confirmed: true });
  const options = { ...OFFLINE, environment, platform: "darwin" as const, repositoryRoot: home, print: (line: string) => lines.push(line) };
  await mkdir(retired, { mode: 0o700 });
  const run = () => runSetupCommand(["install", "--answers", file], options);
  await context.test("setup names an orphaned backup and leaves it on disk", async () => {
    assert.equal(await run(), 1, lines.join("\n"));
    assert.ok(lines.some(line => line.includes(retired) && line.includes("sign-ins")), lines.join("\n"));
    await access(retired);
  });
  await rm(retired, { recursive: true });
  const paths = resolveHostInstallPaths(environment, answers.nodeId);
  await mkdir(dirname(paths.recordPath), { recursive: true, mode: 0o700 });
  await writeFile(paths.recordPath, JSON.stringify({ version: 1, services: {}, pendingRestarts: [], tunnelDigest: null,
    modelGateway: { publicCaPath: join(paths.cairnState, "gateway-ca.pem"), resources: [{ kind: "volume", name: "teamclaude-data", created: true }] },
    keptGatewayRestore: { phase: "swept", digest } }), { mode: 0o600 });
  afterSteps = async (steps, setupContext) => {
    const check = steps.find(step => step.id === "host-install");
    assert.ok(check);
    await context.test("setup hands the retirement digest to host install", async () => {
      assert.equal((await check.check(setupContext, new AbortController().signal)).state, "absent");
    });
    await context.test("retirement keeps Docker readiness when this host runs the gateway", () => {
      assert.ok(observed.includes("readiness-docker"), observed.join(", "));
    });
  };
  lines.length = 0;
  assert.equal(await run(), 0, lines.join("\n"));
});

await test("setup refuses a malformed kept manifest before asking or writing", async context => {
  const home = await darwinPrivateTempDirectory(join(tmpdir(), "setup-kept-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const folder = join(home, ".kept-model-gateways");
  await mkdir(folder, { mode: 0o700 });
  const outside = "fixture outside kept folder";
  await writeFile(join(home, "outside"), outside, { mode: 0o600 });
  const manifest = JSON.stringify({ version: 1, kinds: ["gemini"],
    files: [{ name: "../outside", sha256: createHash("sha256").update(outside).digest("hex") }],
    containers: [{ name: "cliproxyapi", id: "a".repeat(64), imageId: `sha256:${"b".repeat(64)}`, image: "fixture-gemini",
      running: true, restart: "always", volume: "cliproxyapi-data", ports: [8317], created: true }],
    volumes: [{ name: "cliproxyapi-data", created: true }], receiptImages: [] });
  await writeFile(join(folder, "kept.json"), manifest, { mode: 0o600 });
  const environment = { HOME: home, XDG_STATE_HOME: join(home, "state"), XDG_CONFIG_HOME: join(home, "config") };
  const lines: string[] = [];
  const exitCode = await runSetupCommand([], { ...OFFLINE, environment, platform: "darwin", repositoryRoot: home, steps: [],
    isTTY: true, prompt: () => assert.fail("unexpected question"), print: line => lines.push(line) });
  assert.equal(exitCode, 1);
  assert.deepEqual(lines, [`Nothing changed. ${folder} is damaged. Restore the kept folder, then retry.`]);
  await assert.rejects(access(resolveSetupLockPath(environment)), { code: "ENOENT" });
  assert.equal(await readFile(join(folder, "kept.json"), "utf8"), manifest);
});
await test("an elevated Windows setup refuses before a tool on Path is started", async context => {
  const root = await realpath(await darwinPrivateTempDirectory(join(tmpdir(), "setup-elevated-")));
  context.after(() => { afterSteps = undefined; return rm(root, { recursive: true, force: true }); });
  const windows = process.platform === "win32", started = join(root, "started"), file = join(root, "answers.json");
  await writeFile(join(root, windows ? "herdr.cmd" : "herdr"), windows ? `@echo off\r\ntype nul > "${started}"\r\n` : `#!/bin/sh\n: > '${started}'\n`, { mode: 0o700 });
  await writeFile(file, JSON.stringify({ confirmed: true, answers: { version: 1, role: "member", nodeId: "member", agents: ["codex"], gatewayKinds: [],
    destination: { hostNodeId: "host", uplinkUrl: "wss://127.0.0.1/connector", reviewResearchHost: "host", modelGatewayMachine: null } } }), { mode: 0o600 });
  // Were setup to get as far as its steps, this is the version read the tool step makes of a herdr found on Path.
  afterSteps = async () => { await createSetupToolRuntime({ platform: process.platform, architecture: process.arch, signal: new AbortController().signal,
    environment: { PATH: root, SystemRoot: process.env.SystemRoot } }).version(join(root, windows ? "herdr.cmd" : "herdr")); };
  const lines: string[] = [];
  const exitCode = await runSetupCommand(["--answers", file], { ...OFFLINE, environment: { HOME: root, USERPROFILE: root, LOCALAPPDATA: join(root, "data") },
    platform: "win32", windowsTokenRunner: elevatedUser, repositoryRoot: root, steps: [], print: line => lines.push(line) });
  await assert.rejects(access(started), { code: "ENOENT" });
  assert.deepEqual(lines, ["Run setup in a non-admin terminal"]);
  assert.equal(exitCode, 1);
});

await test("Windows setup acquires its shared lock using the canonical home", async context => {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "setup-home-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home"), alias = join(root, "alias");
  await mkdir(home);
  await linkDirectory(home, alias);
  const file = join(root, "answers.json");
  await writeFile(file, JSON.stringify({ confirmed: true, answers: { version: 1, role: "member", nodeId: "member", agents: ["codex"], gatewayKinds: [],
    destination: { hostNodeId: "host", uplinkUrl: "wss://127.0.0.1/connector", reviewResearchHost: "host", modelGatewayMachine: null } } }), { mode: 0o600 });
  verifyRealSetupLock = true;
  const lines: string[] = [];
  try {
    assert.equal(await runSetupCommand(["--answers", file], { ...OFFLINE, environment: { HOME: alias, USERPROFILE: home, LOCALAPPDATA: join(root, "data") },
      platform: "win32", windowsTokenRunner: standardUser, repositoryRoot: root, steps: [], print: line => lines.push(line) }), 0, lines.join("\n"));
    lines.length = 0;
    await runSetupCommand(["check"], { ...OFFLINE, environment: { HOME: alias, USERPROFILE: home, LOCALAPPDATA: join(root, "data") },
      platform: "win32", windowsTokenRunner: elevatedUser, repositoryRoot: root, print: line => lines.push(line) });
    assert.deepEqual(lines, ["check: Run this in a terminal, or add --machine-only."]);
  } finally { verifyRealSetupLock = false; }
});

await test("setup refuses kept gateways before the first question, and writes nothing", async context => {
  const root = await realpath(await darwinPrivateTempDirectory(join(tmpdir(), "setup-kept-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"),
    CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: ["codex"], gateway: false }) };
  await mkdir(join(root, ".kept-model-gateways"), { mode: 0o700 });
  const lines: string[] = [], questions: string[] = [];
  const docker = { ...ABSENT_DOCKER, run: () => assert.fail("An incomplete kept folder must refuse before Docker") };
  assert.equal(await runSetupCommand([], { docker, environment, platform: process.platform, windowsTokenRunner: standardUser, repositoryRoot: root, isTTY: true,
    print: (line: string) => lines.push(line), prompt: (question: string) => { questions.push(question); throw new Error("first question reached"); } }), 1, lines.join("\n"));
  assert.deepEqual(questions, []);
  assert.ok(lines.some(line => line.startsWith("Nothing changed. ") && line.includes("holds kept model gateways.")), lines.join("\n"));
  await assert.rejects(access(resolveSetupAnswersPath(environment)), { code: "ENOENT" });
});

await test("setup refuses older corpus leftovers before questions and resumes its own unfinished install", async context => {
  const root = await realpath(await darwinPrivateTempDirectory(join(tmpdir(), "setup-leftovers-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"),
    CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: ["codex"], gateway: false }) };
  const paths = resolveHostInstallPaths(environment, "host");
  await mkdir(paths.authoringRoot, { recursive: true });
  const local = { version: 3, root: paths.authoringRoot, temporary: join(paths.cairnState, ".cairn-corpus-pending"), nodeId: "host",
    completed: false, phase: "moved", writeLockInitialized: false, device: "1", inode: "2", template: createBootstrapTemplate() };
  const older = JSON.stringify({ ...local, version: 2, completed: true, phase: "complete", writeLockInitialized: true,
    remote: "fixture-remote", commit: "a".repeat(40), tree: "b".repeat(40) });
  await writeFile(paths.corpusBootstrapPath, older, { mode: 0o600 });
  const lines: string[] = [];
  const questions: string[] = [];
  const options = { ...OFFLINE, environment, platform: process.platform, windowsTokenRunner: standardUser, repositoryRoot: root, isTTY: true,
    print: (line: string) => lines.push(line), prompt: (question: string) => { questions.push(question); throw new Error("first question reached"); } };
  for (const platform of ["darwin", "win32"] as const) assert.equal(await runSetupCommand([], { ...options, platform }), 1);
  assert.deepEqual([...questions], []);
  await assert.rejects(checkSetupPrerequisites(hostAnswers(), process.platform, environment, new AbortController().signal), /CORPUS_OLDER_INSTALL/u);
  assert.ok(lines.includes(`CORPUS_OLDER_INSTALL: an older install left ${paths.corpusBootstrapPath} and ${paths.authoringRoot}; move them away and rerun setup`), lines.join("\n"));
  assert.equal(await readFile(paths.corpusBootstrapPath, "utf8"), older);
  const windowsState = join(root, ".local", "state", "cairn"), windowsRoot = join(windowsState, "authoring"), windowsPending = join(windowsState, "corpus-bootstrap.json");
  await mkdir(windowsRoot, { recursive: true });
  await writeFile(windowsPending, JSON.stringify({ ...JSON.parse(older), root: windowsRoot, temporary: join(windowsState, ".cairn-corpus-older") }), { mode: 0o644 });
  assert.equal(await runSetupCommand([], { ...options, platform: "win32", environment: { HOME: root, USERPROFILE: root } }), 1);
  assert.ok(lines.includes(`CORPUS_OLDER_INSTALL: an older install left ${windowsPending} and ${windowsRoot}; move them away and rerun setup`), lines.join("\n"));
  assert.deepEqual([...questions], []);
  await writeFile(paths.corpusBootstrapPath, JSON.stringify({ version: 2, root: paths.authoringRoot }));
  await assert.doesNotReject(checkSetupPrerequisites(hostAnswers(), "win32", { ...environment, ...await setupGitConfig(root), USERPROFILE: root }, new AbortController().signal));
  await writeFile(paths.corpusBootstrapPath, JSON.stringify(local));
  await mkdir(dirname(resolveSetupAnswersPath(environment)), { recursive: true });
  await writeFile(resolveSetupAnswersPath(environment), JSON.stringify(hostAnswers()), { mode: 0o600 });
  observed = [];
  // The resume leg runs on the host platform; a Windows runner refuses setup while its isolated HOME has long paths off.
  const resumeEnvironment = process.platform === "win32" ? { ...environment, ...await setupGitConfig(root) } : environment;
  assert.equal(await runSetupCommand([], { ...options, environment: resumeEnvironment, prompt: (question: string) => { questions.push(question); return Promise.resolve("yes"); } }), 0, lines.join("\n"));
  assert.ok(questions.length > 0);
  assert.ok(observed.includes("corpus-init"));
  assert.equal(await readFile(paths.corpusBootstrapPath, "utf8"), JSON.stringify(local));
});

const START = ["node-version", "setup-answers", "setup-parts-started"];
// Test contract corrected because: setup now runs the check-only webhook route plan before the tunnel step.
const CLOUDFLARE = ["cloudflare-token", "cloudflare-account", "cloudflare-zone", "cloudflare-organization", "cloudflare-identity-provider", "cloudflare-webhook-route", "cloudflare-tunnel",
  "cloudflare-dns-browserHostname", "cloudflare-dns-uplinkHostname", "cloudflare-access", "cloudflare-install-arguments"];
const HOST_CORPUS = ["review-history", "host-config", "corpus-init", "review-activation"];
/** `cairn setup agents` after a finished install. Windows reads the parts record only with its own file rights, so there the full run covers the line. */
async function checkAgentsPart(role: "host" | "member", file: string, options: Parameters<typeof runSetupCommand>[1] & { lines: string[] }, check: () => void): Promise<void> {
  if (options.platform !== "darwin" || process.platform === "win32") return;
  const path = setupPartsPath(options.environment), finished = { finishedAt: "2026-11-12T04:00:00.000Z", build: "unknown" };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ version: 1, parts: { install: finished, ...(role === "host" ? { connect: finished } : {}) } }), { mode: 0o600 });
  options.lines.length = 0;
  assert.equal(await runSetupCommand(["agents", "--answers", file], options), 0, options.lines.join("\n"));
  check();
  await rm(path);
}

await test("confirmed local answers finish install and agents without Cloudflare or browser work", { skip: process.platform === "win32" }, async context => {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "setup-local-"));
  context.after(() => { runCompletionSteps = false; afterSteps = undefined; return rm(root, { recursive: true, force: true }); });
  const environment = { ...madeUpEnvironment(root), CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: ["codex"], gateway: false }) };
  const file = join(root, "answers.json");
  const nodeId = "host", port = 9418, lines: string[] = [], browserCalls: string[] = [];
  const answers: SetupAnswers = { version: 1, role: "host", hostMode: "local", nodeId, agents: ["codex"], gatewayKinds: [],
    destination: { hostNodeId: nodeId, reviewResearchHost: nodeId, modelGatewayMachine: null } };
  await writeFile(file, JSON.stringify({ answers, confirmed: true }), { mode: 0o600 });
  const config = resolveHostInstallPaths(environment, nodeId).configPath;
  runCompletionSteps = true;
  afterSteps = async (steps, setupContext) => {
    const signal = new AbortController().signal, step = steps.find(step => step.id === "setup-answers")!;
    await step.action(setupContext, {} as SetupHandoffs, signal);
    await mkdir(dirname(config), { recursive: true });
    await writeFile(config, JSON.stringify(buildHostInstallConfig({ hostMode: "local", nodeId, reviewResearchHostNodeId: nodeId, environment,
      repositoryRoot: root, nodeProgram: process.execPath, connectorLabel: "cairn.connector", ports: { sidecar: port } })), { mode: 0o600 });
  };
  assert.equal(await runSetupCommand(["--answers", file], { ...OFFLINE, environment, platform: process.platform, repositoryRoot: root,
    print: line => lines.push(line), readSavedKeys: () => Promise.resolve({ github: "missing", linear: "missing" }),
    hostInstallArguments: () => assert.fail("Cloudflare arguments requested"),
    browser: { open: address => { browserCalls.push(address); return Promise.resolve(true); }, highlight: text => text },
  }), 0, lines.join("\n"));
  assert.deepEqual(Object.keys((await readSetupParts({ environment, platform: process.platform })).parts), ["install", "agents"]);
  assert.deepEqual(await readSavedSetupAnswers(environment, process.platform), answers);
  assert.match(await readFile(resolveSetupAnswersPath(environment), "utf8"), /"hostMode": "local"/u);
  assert.ok(observed.includes("host-install") && observed.includes("setup-mcp-codex"));
  assert.doesNotMatch(observed.join("\n"), /cloudflare|connect|host-reachability|permit/u);
  assert.deepEqual(browserCalls, []);
  for (const line of ["Run cairn open.", "Add a web address with cairn setup connect."]) assert.ok(lines.includes(line), lines.join("\n"));
  assert.equal(lines.filter(line => line.includes(`http://localhost:${port}/settings#`)).length, 2, lines.join("\n"));
  assert.doesNotMatch(lines.join("\n"), /--join/u);

  const web = hostAnswers();
  await writeFile(file, JSON.stringify({ confirmed: true, answers: { ...web, gatewayKinds: ["codex"],
    destination: { ...web.destination, modelGatewayMachine: nodeId },
    cloudflare: { ...web.cloudflare, relayHostname: `relay.${recorded.zone.name}` } } }));
  afterSteps = () => assert.fail("Mode switch reached setup steps");
  lines.length = 0;
  for (const part of [[], ["install"]]) {
    assert.equal(await runSetupCommand([...part, "--answers", file], { ...OFFLINE, environment: { ...environment, CAIRN_CHECKED_PREREQUISITES: undefined, SHELL: join(root, "missing-shell") },
      platform: "darwin", repositoryRoot: root, print: line => lines.push(line) }), 1);
    assert.match(lines.at(-1)!, /Host mode cannot change after installation.*cairn setup connect/u);
  }
});

const handoffCases = ["success", "browser failure", "mint refusal", "prior record", "existing permit", "active latch",
  "answers on a TTY", "non-TTY", "install", "agents", "manual resume", "failed step"] as const;

function expectedHandoff(scenario: typeof handoffCases[number], file: string) {
  const unattended = scenario === "answers on a TTY" || scenario === "non-TTY";
  const partial = scenario === "install" || scenario === "agents";
  const exitCode = scenario === "manual resume" ? HERDR_MANUAL_RESUME_EXIT_CODE : scenario === "failed step" ? 1 : 0;
  const mint = !unattended && !partial && exitCode === 0;
  const issue = mint && scenario !== "prior record" && scenario !== "active latch" && scenario !== "existing permit";
  const launch = mint && scenario !== "mint refusal";
  const openHint = launch && scenario !== "browser failure" ? "Opened Cairn in your browser." : "Run cairn open.";
  const hints = scenario === "agents" ? [] : [openHint, "Add a web address with cairn setup connect."];
  return { args: unattended ? ["--answers", file] : partial ? [scenario] : [], exitCode, mint, issue, launch, hints };
}

async function assertSetupPermit(permit: string | undefined, path: string, clock: number, retained: boolean): Promise<void> {
  if (permit === undefined) {
    if (retained) assert.equal(await readFile(path, "utf8"), "existing");
    else await assert.rejects(access(path), { code: "ENOENT" });
    return;
  }
  assert.match(permit, /^[\w-]{43}$/u);
  const stored = await readFile(path, "utf8");
  assert.deepEqual((JSON.parse(stored) as { setup: unknown }).setup, { expiresAt: clock + PERSON_CHECK_SETUP_MS, hash: createHash("sha256").update(permit).digest("base64url") });
  assert.equal(stored.includes(permit), false);
}

for (const scenario of handoffCases) {
  await test(`local setup handoff: ${scenario}`, { skip: process.platform === "win32" }, async context => {
    const root = await adoptRoot(context, "setup-local-handoff-");
    const platform = "darwin", nodeId = "host", clock = 10_000;
    const environment = { ...madeUpEnvironment(root), CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: ["codex"], gateway: false }) };
    const paths = resolveHostInstallPaths(environment, nodeId);
    const permitPath = join(paths.cairnState, PERSON_CHECK_FILE_NAME);
    const file = join(root, "answers.json");
    const expected = expectedHandoff(scenario, file);
    savedOverride = { version: 1, role: "host", hostMode: "local", nodeId, agents: ["codex"], gatewayKinds: [],
      destination: { hostNodeId: nodeId, reviewResearchHost: nodeId, modelGatewayMachine: null } };
    await mkdir(paths.cairnState, { recursive: true, mode: 0o700 });
    await writeFile(file, JSON.stringify({ answers: savedOverride, confirmed: true }), { mode: 0o600 });
    const record = JSON.stringify({ version: 1, services: {}, pendingRestarts: [], tunnelDigest: null });
    if (scenario === "prior record") await writeFile(paths.recordPath, record, { mode: 0o600 });
    if (scenario === "existing permit") await writeFile(permitPath, "existing", { mode: 0o600 });
    if (scenario === "active latch") await writeFile(join(paths.cairnState, PERSON_CHECK_LATCH_FILE_NAME), "active", { mode: 0o600 });
    if (scenario === "agents") await writeFile(setupPartsPath(environment), JSON.stringify({
      version: 1, parts: { install: { finishedAt: new Date(clock).toISOString(), build: "unknown" } },
    }), { mode: 0o600 });

    const lines: string[] = [], stderr: string[] = [], opened: string[] = [], requests: string[] = [];
    const receipts: ReturnType<typeof readReceipt>[] = [];
    const receiptFile = receiptPath(environment, platform)!;
    let receiptAtPermit: string | undefined;
    let loggedBrowserCalls = 0;
    context.mock.method(process.stderr, "write", (chunk: string) => { stderr.push(String(chunk)); return true; });
    const code = "one-time-code-fixture";
    const origin = "http://localhost:4319";
    const address = `${origin}${LOCAL_SIGN_IN_PAGE_PATH}#code=${code}`;
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      receipts.push(readReceipt(receiptFile));
      response.writeHead(scenario === "mint refusal" ? 503 : 200, { "content-type": "application/json" })
        .end(JSON.stringify(scenario === "mint refusal" ? { error: address } : { origin, code }));
    });
    context.after(() => { server.close(); server.closeAllConnections(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const listener = server.address();
    assert.ok(listener !== null && typeof listener !== "string");
    runCompletionSteps = expected.exitCode === 0;
    context.after(() => { runCompletionSteps = false; });
    afterSteps = async (_steps, setupContext) => {
      setupCommandLog(JSON.stringify({ tool: "fixture" }));
      await mkdir(dirname(paths.configPath), { recursive: true, mode: 0o700 });
      await writeFile(paths.recordPath, record, { mode: 0o600 });
      const built = buildHostInstallConfig({ hostMode: "local", nodeId, reviewResearchHostNodeId: nodeId, environment,
        repositoryRoot: root, nodeProgram: process.execPath, connectorLabel: "cairn.connector", ports: { sidecar: listener.port } });
      await writeFile(paths.configPath, JSON.stringify({ ...built, sidecar: { ...built.sidecar, authToken: "fixture-host-passphrase" } }), { mode: 0o600 });
      if (scenario === "manual resume") setupContext.herdrResume?.push({ status: "unconfirmed", paneId: "w1:p1", name: "test", reason: "fixture" });
      if (scenario === "failed step") stepResult = { exitCode: 1 };
    };
    assert.equal(await runSetupCommand(expected.args, {
      ...OFFLINE, environment, platform, repositoryRoot: root, now: () => clock, isTTY: scenario !== "non-TTY",
      prompt: () => Promise.resolve("yes"), print: line => {
        if (line.startsWith("Setup permit")) receiptAtPermit = readFileSync(receiptFile, "utf8");
        lines.push(line);
      },
      readSavedKeys: () => Promise.resolve({ github: "saved", linear: "saved" }),
      browser: { open: () => { loggedBrowserCalls++; return Promise.resolve(true); }, highlight: text => text },
      startSetupBrowser: (_program, args) => {
        opened.push(args.at(-1)!);
        if (scenario === "browser failure") throw new Error(args.at(-1));
        const child = Object.assign(new EventEmitter(), { unref: () => {} });
        queueMicrotask(() => child.emit("exit", 0));
        return child;
      },
    }), expected.exitCode);

    assert.deepEqual(requests, expected.mint ? [`POST ${LOCAL_SIGN_IN_CODE_PATH}`] : []);
    assert.deepEqual(opened, expected.launch ? [address] : []);
    assert.equal(loggedBrowserCalls, 0);
    for (const receipt of await Promise.all(receipts)) assert.ok(receipt?.runs.some(run => run.writer === "setup" && run.ended));
    const permitLines = lines.filter(line => line.startsWith("Setup permit"));
    assert.equal(permitLines.length, expected.issue ? 1 : 0);
    const permit = permitLines[0]?.split(": ").at(-1);
    if (permit !== undefined) {
      assert.ok(lines.indexOf(permitLines[0]!) < lines.indexOf("Setup complete."));
      assert.match(receiptAtPermit ?? "", /"kind":"end".*"writer":"setup"/u);
    }
    await assertSetupPermit(permit, permitPath, clock, scenario === "existing permit");
    if (expected.exitCode === 0) assert.deepEqual(lines.filter(line => /cairn open\.|Add a web address|Opened Cairn/u.test(line)), expected.hints);
    const logs = (await readdir(root, { recursive: true })).filter(path => path.endsWith("setup-commands.jsonl"));
    assert.equal(logs.length, 1);
    const logged = await readFile(join(root, logs[0]!), "utf8");
    assert.match(logged, /"tool":"fixture"/u);
    const output = [...lines.filter(line => !permitLines.includes(line)), ...stderr, logged].join("\n");
    assert.equal(output.includes("#code=") || output.includes(code) || (permit !== undefined && output.includes(permit)), false);
  });
}

for (const role of ["host", "member"] as const) for (const platform of ["darwin", "win32"] as const) {
  await test(`default ${platform} ${role} command runs its install and applicable corpus steps with no Mac signing or Screen Recording stop`, { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
    const root = await darwinPrivateTempDirectory(join(tmpdir(), "setup-command-flows-"));
    context.after(() => { afterSteps = undefined; return rm(root, { recursive: true, force: true }); });
    const answers: SetupAnswers = {
      version: 1, nodeId: role === "host" ? "test-host" : "test-member", agents: ["codex"], gatewayKinds: [],
      destination: { hostNodeId: "test-host", uplinkUrl: recorded.testInputs.uplinkUrl, reviewResearchHost: "test-host", corpusRepository: recorded.testInputs.corpusRepository, modelGatewayMachine: null },
      ...(role === "host" ? { role, cloudflare: { domain: recorded.zone.name, browserHostname: recorded.dns.name, uplinkHostname: `uplink.${recorded.zone.name}`, allowedEmail: recorded.policy.include[0]!.email.email } } : { role }),
    };
    const file = join(root, "answers.json");
    await writeFile(file, JSON.stringify({ answers, confirmed: true }), { mode: 0o600 });
    observed = [];
    const lines: string[] = [];
    const environment = { ...madeUpEnvironment(root), ...(platform === "win32" ? { ...await setupGitConfig(root), USERPROFILE: root } : {}), CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: ["codex"], gateway: false }), HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), ...windowsChildVariables(process.env) };
    const options = { ...OFFLINE, environment, platform, windowsTokenRunner: standardUser, repositoryRoot: root, print: (line: string) => { lines.push(line); } };
    if (role === "host" && platform === "darwin") {
      await saveSetupSelection({ role, nodeId: "old", agents: ["codex"], modelGatewayMachine: null }, environment, process.platform);
      afterSteps = async (steps, setupContext) => {
        const step = steps.find(step => step.id === "setup-answers")!, signal = new AbortController().signal, nativeContext = { ...setupContext, platform: process.platform };
        await step.action(nativeContext, {} as Parameters<typeof step.action>[1], signal);
        assert.deepEqual(await readSavedSetupAnswers(environment, process.platform), setupContext.answers);
        assert.doesNotMatch(await readFile(resolveSetupAnswersPath(environment), "utf8"), /"hostMode"/u);
        await assert.rejects(access(setupSelectionPath(environment)), { code: "ENOENT" });
        await mkdir(setupSelectionPath(environment)); assert.equal((await step.check(nativeContext, signal)).state, "done-and-ours");
      };
    }
    const reviewsLine = () => lines[lines.indexOf("Setup complete.") + 1], notActive = "Reviews are not active. Run cairn review-panel activate.";
    const told: number[] = [], alone = "Reduced: only Codex reviews.";
    const recordSetUp: SetUpRecord = reviewers => { told.push(reviewers.length); return Promise.resolve({ state: "one", line: alone }); };
    assert.equal(await runSetupCommand(["--answers", file], { ...options, recordSetUp }), 0, lines.join("\n"));
    assert.equal(lines[lines.indexOf("Setup complete.") + 2], alone);
    assert.ok(told.length === 1 && told[0]! > 0, "setup tells the host what is set up here");
    assert.equal(lines.filter(line => line === "Setup complete.").length, 1);
    assert.equal(reviewsLine(), notActive);
    afterSteps = undefined;
    // Today's plain order, written out by hand because the nightly install runs prove it; each part is recorded after its last step.
    const readiness = platform === "win32" ? ["readiness-openssh"] : [];
    assert.deepEqual(observed, role === "host" ? [...START, "setup-probe-directory", "tool-herdr", "tool-cloudflared", ...readiness, ...CLOUDFLARE, ...HOST_CORPUS, "host-install", "install-finished", "host-reachability",
      "connect-finished", "setup-mcp-codex", "agents-finished"]
      : [...START, "setup-probe-directory", "tool-herdr", ...readiness, "member-install", "member-corpus-read", "member-legacy-snapshots", "review-activation", "install-finished", "setup-mcp-codex", "agents-finished"]);
    if (role === "member") {
      assert.deepEqual(lines.slice(-2), ["To finish, run this on the host:", "cairn setup check --machine test-member"]);
      delete answers.destination.corpusRepository;
      await writeFile(file, JSON.stringify({ answers, confirmed: true }), { mode: 0o600 });
      assert.equal(await runSetupCommand(["--answers", file], options), 0, lines.join("\n"));
      assert.deepEqual(observed, [...START, "setup-probe-directory", "tool-herdr", ...readiness, "member-install", "member-corpus-read", "member-legacy-snapshots", "review-activation", "install-finished", "setup-mcp-codex", "agents-finished"]);
    }
    await checkAgentsPart(role, file, { ...options, lines }, () => { assert.equal(reviewsLine(), notActive); });
    if (platform === "darwin" && process.platform === "darwin") {
      runCompletionSteps = true;
      context.after(() => { runCompletionSteps = false; });
      const setupContext = { environment, platform } as const;
      for (const invocation of [[], ["agents"]]) {
        lines.length = 0;
        assert.equal(await runSetupCommand([...invocation, "--answers", file], options), 0, lines.join("\n"));
        assert.ok((await readSetupParts(setupContext)).parts.agents);
        assert.equal(lines.filter(line => line === "Setup complete.").length, 1);
        assert.equal(reviewsLine(), notActive);
      }
      if (role === "host" && process.getuid?.() !== 0) {
        const directory = dirname(setupPartsPath(environment));
        try {
          lines.length = 0;
          assert.equal(await runSetupCommand(["agents", "--answers", file], { ...options, now: () => {
            chmodSync(directory, 0o500);
            return Date.now();
          } }), 1, lines.join("\n"));
          assert.match(lines.join("\n"), /agents-finished: Step action failed\./u);
          const { parts } = await readSetupParts(setupContext);
          assert.ok(parts.install);
          assert.equal(parts.agents, undefined);
          assert.ok(!lines.includes("Setup complete."), lines.join("\n"));
        } finally { await chmod(directory, 0o700); }
      }
      runCompletionSteps = false;
    }
    if (role === "member" || platform === "win32") return;
    // CAI-3910: install alone never asks for the Cloudflare values; connect alone runs host-connect with them.
    await mkdir(dirname(setupPartsPath(environment)), { recursive: true });
    await writeFile(setupPartsPath(environment), JSON.stringify({ version: 1, parts: { install: { finishedAt: "2026-11-12T04:00:00.000Z", build: "unknown" } } }), { mode: 0o600 });
    let asked = 0;
    for (const [part, hostStep, expected] of [["install", "host-install", ["setup-probe-directory", "tool-herdr", "tool-cloudflared", ...HOST_CORPUS, "host-install", "install-finished"]],
      ["connect", "host-connect", ["tool-cloudflared", ...CLOUDFLARE, "host-connect", "host-reachability", "connect-finished"]]] as const) {
      afterSteps = async (steps, setupContext) => { await steps.find(step => step.id === hostStep)!.check({ ...setupContext, environment: {} }, new AbortController().signal); };
      assert.equal(await runSetupCommand([part, "--answers", file], { ...options, hostInstallArguments: () => { asked += 1; return Promise.resolve(["--tunnel-id", "tunnel", "--tunnel-credentials-file", "file", "--access-team-domain", "team", "--access-audience-tag", "tag"]); } }), 0);
      assert.deepEqual([observed, asked], [[...START, ...expected], part === "install" ? 0 : 1], "Only host-connect asks for the Cloudflare values.");
    }
  });
}

await test("CAI-3134 setup hands its browser to the runner only in an interactive terminal", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "setup-command-browser-"));
  context.after(() => { savedOverride = undefined; afterSteps = undefined; return rm(root, { recursive: true, force: true }); });
  const answers: SetupAnswers = {
    version: 1, role: "host", nodeId: "host", agents: ["codex"], gatewayKinds: [],
    destination: { hostNodeId: "host", uplinkUrl: recorded.testInputs.uplinkUrl, reviewResearchHost: "host", corpusRepository: recorded.testInputs.corpusRepository, modelGatewayMachine: null },
    cloudflare: { domain: recorded.zone.name, browserHostname: recorded.dns.name, uplinkHostname: `uplink.${recorded.zone.name}`, allowedEmail: recorded.policy.include[0]!.email.email },
  };
  const browser = { open: () => Promise.resolve(true), highlight: (text: string) => text };
  const environment = { CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: ["codex"], gateway: false }), HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const file = join(root, "answers.json");
  await writeFile(file, JSON.stringify({ answers, confirmed: true }), { mode: 0o600 });
  const scripted: string[] = [];
  assert.equal(await runSetupCommand(["--answers", file], { ...OFFLINE, environment, platform: "darwin", repositoryRoot: root, print: line => scripted.push(line), isTTY: true, browser }), 0, scripted.join("\n"));
  assert.equal(observedBrowser, undefined);

  savedOverride = answers;
  afterSteps = async (steps, setupContext) => {
    const signal = new AbortController().signal;
    const handoffs = { confirm: () => Promise.resolve(true), human: () => assert.fail("no human step"), terminal: () => assert.fail("no terminal"), secret: () => assert.fail("no secret") };
    const step = (id: string) => steps.find(entry => entry.id === id)!;
    await step("cloudflare-token").action(setupContext, { ...handoffs, secret: () => Promise.resolve() }, signal);
  };
  const lines: string[] = [];
  assert.equal(await runSetupCommand([], { ...OFFLINE, environment, platform: "darwin", repositoryRoot: root, print: line => lines.push(line), isTTY: true, browser,
    readSavedKeys: () => Promise.resolve({ github: "saved", linear: "saved" }), prompt: () => Promise.resolve("yes") }), 0, lines.join("\n"));
  assert.equal(observedBrowser, browser);
  assert.ok(lines.includes("Setup complete."), lines.join("\n"));
  assert.deepEqual(lines.slice(-4), ["Delete the cairn-setup token.", "Open in a browser:", SETUP_CLOUDFLARE_TOKEN_PAGE, "No model gateway. To add one: cairn setup --add-gateway"]);
});

await test("gateway failure ends with the next step after the Cloudflare token note", async context => {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "setup-gateway-stop-"));
  context.after(() => { savedOverride = undefined; afterSteps = undefined; stepResult = { exitCode: 0 }; return rm(root, { recursive: true, force: true }); });
  savedOverride = hostAnswers();
  afterSteps = async (steps, setupContext) => {
    const token = steps.find(step => step.id === "cloudflare-token")!;
    await token.action(setupContext, { secret: () => Promise.resolve(), human: () => assert.fail("no human step"),
      terminal: () => assert.fail("no terminal") }, new AbortController().signal);
  };
  stepResult = { exitCode: 1, stepId: "host-gateway", reason: "The gateways have no key yet. Rerun cairn setup in a few minutes." };
  const lines: string[] = [];
  assert.equal(await runSetupCommand([], { ...OFFLINE, platform: "darwin", repositoryRoot: root, isTTY: true,
    environment: { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"),
      CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: ["codex"], gateway: false }) },
    prompt: () => Promise.resolve("yes"), print: line => lines.push(line) }), 1);
  assert.ok(lines.includes("Create a new cairn-setup token before rerunning setup."));
  assert.equal(lines.at(-1), "Run cairn setup to continue.");
  lines.length = 0;
  assert.equal(await runSetupCommand([], { ...OFFLINE, platform: "darwin", repositoryRoot: root, isTTY: true,
    environment: { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"),
      CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: ["codex"], gateway: false }), CAIRN_BOOTSTRAP_DEFER_LAUNCHER: "1" },
    prompt: () => Promise.resolve("yes"), print: line => lines.push(line) }), 1);
  assert.equal(lines.at(-1), "Rerun install.sh to continue.");
  assert.ok(lines.includes("Create a new cairn-setup token before rerunning install.sh."));
});

await test("successful setup connect reports reviewers and prints the notice", async context => {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "setup-connect-reviewers-"));
  const file = join(root, "answers.json");
  context.after(() => { documents.delete(file); return rm(root, { recursive: true, force: true }); });
  const environment = { ...madeUpEnvironment(root), CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: ["codex"], gateway: false }) };
  const parts = setupPartsPath(environment);
  await mkdir(dirname(parts), { recursive: true });
  await writeFile(parts, JSON.stringify({ version: 1, parts: { install: { finishedAt: "2026-11-12T04:00:00.000Z", build: "unknown" } } }), { mode: 0o600 });
  documents.set(file, { answers: hostAnswers(), confirmed: true });
  const lines: string[] = [];
  const notice = "Reduced: only Codex reviews.";
  const reports: number[] = [];
  const recordSetUp: SetUpRecord = reviewers => {
    reports.push(reviewers.length);
    return Promise.resolve({ state: "one", line: notice });
  };
  assert.equal(await runSetupCommand(["connect", "--answers", file], {
    ...OFFLINE, recordSetUp, environment, platform: "darwin", repositoryRoot: root, isTTY: false, print: line => lines.push(line),
  }), 0, lines.join("\n"));
  assert.ok(reports.length === 1 && reports[0]! > 0);
  assert.ok(lines.includes(notice), lines.join("\n"));
  assert.ok(!lines.includes("Setup complete."), lines.join("\n"));
  assert.ok(!lines.some(line => line.startsWith("Reviews are not active")), lines.join("\n"));
});

const closingRows: { args: string[]; kinds: SetupAnswers["gatewayKinds"]; last: string; key?: string }[] = [
  { args: [], kinds: ["claude"], last: "Gateways ready. Add accounts in Settings: https://{browser}/settings" },
  { args: ["connect"], kinds: ["claude"], last: "Gateways ready. Add accounts in Settings: https://{browser}/settings" },
  { args: ["install"], kinds: ["claude"], last: "Gateways installed. Next: cairn setup connect" },
  { args: [], kinds: ["claude", "gemini"], last: "Gateways ready. Add accounts in Settings: https://{browser}/settings", key: "Add a Gemini key on {machine}: cairn model-gateway login gemini" },
  { args: [], kinds: ["gemini"], last: "Gateways ready.", key: "Add a Gemini key on {machine}: cairn model-gateway login gemini" },
  { args: [], kinds: ["claude", "codex", "gemini"], last: "Gateways ready. Add accounts in Settings: https://{browser}/settings", key: "Add a Gemini key on {machine}: cairn model-gateway login gemini" },
];
for (const { args, kinds, last, key } of closingRows) for (const machine of ["host", "gateway-member"]) await test(`CAI-6940 setup ${args[0] ?? "(every part)"} with ${kinds.join(" and ")} on ${machine} ${machine === "host" || args[0] !== "install" ? "ends with the next step for accounts" : "says nothing about accounts"}`, async context => {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "setup-gateway-last-line-"));
  context.after(() => { stepResult = { exitCode: 0 }; documents.clear(); return rm(root, { recursive: true, force: true }); });
  const base = hostAnswers(), environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: ["codex"], gateway: machine === "host" }) };
  const answers: SetupAnswers = { ...base, gatewayKinds: kinds, destination: { ...base.destination, modelGatewayMachine: machine }, cloudflare: { ...base.cloudflare!, relayHostname: `relay.${recorded.zone.name}` } };
  const file = join(root, "answers.json"), lines: string[] = [];
  // Reading a real answers file starts PowerShell on Windows, and a test file may start it only so often.
  documents.set(file, { answers, confirmed: true });
  await mkdir(dirname(setupPartsPath(environment)), { recursive: true });
  if (args[0] === "connect") await writeFile(setupPartsPath(environment), JSON.stringify({ version: 1, parts: { install: { finishedAt: "2026-11-12T04:00:00.000Z", build: "unknown" } } }), { mode: 0o600 });
  const run = () => runSetupCommand([...args, "--answers", file], { ...OFFLINE, environment, platform: "darwin", repositoryRoot: root, isTTY: false, print: line => lines.push(line) });
  assert.equal(await run(), 0, lines.join("\n"));
  const about = lines.filter(line => /^Gateways |Gemini key/u.test(line));
  const expected = [last.replace("{browser}", answers.cloudflare!.browserHostname), ...(key === undefined ? [] : [key.replace("{machine}", machine)])];
  assert.deepEqual(about, machine === "host" || args[0] !== "install" ? expected : []);
  if (about.length > 0) assert.deepEqual(lines.slice(-about.length), about);
  lines.length = 0;
  stepResult = { exitCode: 1, stepId: "host-gateway", reason: "The gateways have no key yet." };
  assert.equal(await run(), 1);
  assert.deepEqual(lines.filter(line => line.startsWith("Gateways ")), []);
});

const keySettings = `https://${recorded.dns.name}/settings`;
const noKeys = [`No GitHub token. Add one in Settings: ${keySettings}#github-access`, `No Linear key. Add one in Settings: ${keySettings}#linear-access`];
for (const { args, github, linear, role, expected } of [
  { args: [], github: "missing", linear: "missing", role: "host", expected: noKeys },
  { args: ["connect"], github: "missing", linear: "missing", role: "host", expected: noKeys },
  { args: [], github: "saved", linear: "missing", role: "host", expected: noKeys.slice(1) },
  { args: [], github: "unreadable", linear: "unreadable", role: "host", expected: ["Could not check for a GitHub token.", "Could not check for a Linear key."] },
  { args: [], github: "saved", linear: "saved", role: "host", expected: [] },
  { args: ["install"], github: "missing", linear: "missing", role: "host", expected: [] },
  { args: [], github: "missing", linear: "missing", role: "member", expected: [] },
] as const) await test(`setup ${args[0] ?? "(every part)"} on a ${role} with GitHub ${github} and Linear ${linear} ends with ${expected.length} key lines`, async context => {
  const { lines, run } = await keyLineSetup(context, role, args);
  assert.equal(await run({ readSavedKeys: () => Promise.resolve({ github, linear }) }), 0, lines.join("\n"));
  assert.deepEqual(lines.filter(line => /GitHub token|Linear key/u.test(line)), expected);
  if (expected.length > 0) assert.deepEqual(lines.slice(-expected.length), expected);
});

const unchecked = ["Could not check for a GitHub token.", "Could not check for a Linear key."];
const accountsLine = `Gateways ready. Add accounts in Settings: ${keySettings}`;
for (const { ending, code, expected } of [
  { ending: "fails", code: 0, expected: ["Setup complete.", ...unchecked, accountsLine] },
  { ending: "never ends", code: 0, expected: ["Setup complete.", ...unchecked, accountsLine] },
  { ending: "is interrupted", code: 130, expected: ["Setup cancelled."] },
] as const) await test(`setup whose key read ${ending} exits ${code} and waits for nothing after its success line`, async context => {
  const { lines, run } = await keyLineSetup(context, "host", [], "gateway-member");
  const clock = new SteppedClock(), interrupt = new AbortController(), beforeRead: string[] = [];
  const readSavedKeys = () => {
    beforeRead.push(...lines);
    if (ending === "fails") return Promise.reject(new Error("vault broke"));
    queueMicrotask(() => { if (ending === "never ends" && clock.callbacks.size > 0) clock.step(); else interrupt.abort(); });
    return new Promise<never>(() => undefined);
  };
  assert.equal(await run({ readSavedKeys, clock, signal: interrupt.signal }), code, lines.join("\n"));
  assert.ok(!beforeRead.includes("Setup complete."), beforeRead.join("\n"));
  assert.deepEqual(lines.filter(line => /^Setup (?:complete|cancelled)|GitHub token|Linear key|^Gateways /u.test(line)), expected);
});

await test("a Linear connection in the host's config counts as a key, and a config that cannot be read does not", async context => {
  const { lines, run, environment } = await keyLineSetup(context, "host", []);
  const config = buildHostInstallConfig({ nodeId: "host", browserOrigin: `https://${recorded.dns.name}`, uplinkHostname: `uplink.${recorded.zone.name}`, tunnelName: "cairn-host", reviewResearchHostNodeId: "host", environment, repositoryRoot: environment.HOME, nodeProgram: process.execPath, connectorLabel: "test-connector" });
  const file = join(environment.XDG_CONFIG_HOME, "cairn", "config.json");
  await mkdir(dirname(file), { recursive: true });
  const linearLines = async (content: string) => {
    lines.length = 0;
    await writeFile(file, content, { mode: 0o600 });
    assert.equal(await run({}), 0, lines.join("\n"));
    return lines.filter(line => line.includes("Linear key"));
  };
  const linear = { connections: { personal: { tokenPath: join(environment.HOME, "linear-key"), pullRequestConnectionId: "github" } } };
  assert.deepEqual(await linearLines(JSON.stringify(config)), noKeys.slice(1));
  assert.deepEqual(await linearLines(JSON.stringify({ ...config, sidecar: { ...config.sidecar, linear } })), []);
  assert.deepEqual(await linearLines("{"), ["Could not check for a Linear key."]);
});

async function keyLineSetup(context: import("node:test").TestContext, role: "host" | "member", args: readonly string[], gateway?: string) {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "setup-key-lines-"));
  context.after(() => { documents.clear(); return rm(root, { recursive: true, force: true }); });
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: ["codex"], gateway: false }) };
  const plain = hostAnswers();
  const base: ReturnType<typeof hostAnswers> = gateway === undefined ? plain : { ...plain, gatewayKinds: ["claude"], destination: { ...plain.destination, modelGatewayMachine: gateway }, cloudflare: { ...plain.cloudflare!, relayHostname: `relay.${recorded.zone.name}` } };
  const answers: SetupAnswers = role === "host" ? base : { version: 1, role, nodeId: "member", agents: ["codex"], gatewayKinds: [], destination: base.destination };
  const file = join(root, "answers.json"), lines: string[] = [];
  documents.set(file, { answers, confirmed: true });
  await mkdir(dirname(setupPartsPath(environment)), { recursive: true });
  if (args[0] === "connect") await writeFile(setupPartsPath(environment), JSON.stringify({ version: 1, parts: { install: { finishedAt: "2026-11-12T04:00:00.000Z", build: "unknown" } } }), { mode: 0o600 });
  const run = (options: Pick<Parameters<typeof runSetupCommand>[1], "readSavedKeys" | "clock" | "signal">) => runSetupCommand([...args, "--answers", file], { ...OFFLINE, environment, platform: "darwin", repositoryRoot: root, isTTY: false,
    print: line => lines.push(line), ...options });
  return { lines, run, environment };
}

const geminiKeyLine = "Add a Gemini key on member: cairn model-gateway login gemini";
for (const { machine, address, last, kinds, key } of [
  { machine: "member", kinds: ["claude", "gemini"], address: `https://${recorded.dns.name}`, last: `Gateways ready. Add accounts in Settings: https://${recorded.dns.name}/settings`, key: geminiKeyLine },
  { machine: "member", kinds: ["gemini"], last: "Gateways ready.", key: geminiKeyLine },
  { machine: "member", address: `https://${recorded.dns.name}`, last: `Gateways ready. Add accounts in Settings: https://${recorded.dns.name}/settings` },
  { machine: "member", last: "Gateways ready. Add accounts in Settings on the host." },
  { machine: "host" },
]) await test(`CAI-6887 a member's setup with the gateway on ${machine} ${last === undefined ? "says nothing about accounts" : `${kinds === undefined ? "" : `and ${kinds.join(" and ")} `}ends with the next step for accounts, ${address === undefined ? "without" : "with"} the address`}`,
  { skip: process.platform === "win32" && "Each setup run starts PowerShell on Windows; the non-Windows jobs run this case" }, async context => {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "setup-member-last-line-"));
  context.after(() => { documents.clear(); return rm(root, { recursive: true, force: true }); });
  const base = hostAnswers(), environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: ["codex"], gateway: machine === "member" }) };
  const answers: SetupAnswers = { version: 1, role: "member", nodeId: "member", agents: ["codex"], gatewayKinds: [], destination: { ...base.destination, modelGatewayMachine: machine, ...(address === undefined ? {} : { browserOrigin: address }) } };
  const file = join(root, "answers.json"), lines: string[] = [];
  documents.set(file, { answers, confirmed: true });
  if (kinds !== undefined) {
    const config = buildInstallConfig({ role: "member", nodeId: "member", uplinkUrl: answers.destination.uplinkUrl, environment });
    const modelGateway = { mode: "gateway", relayUrl: answers.destination.uplinkUrl, clientKeyPath: join(root, "client-key"), ...Object.fromEntries(kinds.map((kind, index) => [kind, { port: 18_317 + index, ...(kind === "claude" ? { caCertPath: join(root, "gateway-ca") } : {}) }])) };
    await mkdir(dirname(resolveSetupAnswersPath(environment)), { recursive: true });
    await writeFile(join(root, "config", "cairn", "config.json"), JSON.stringify({ ...config, connector: { ...config.connector, modelGateway } }), { mode: 0o600 });
  }
  assert.equal(await runSetupCommand(["--answers", file], { ...OFFLINE, environment, platform: "darwin", repositoryRoot: root, isTTY: false, print: line => lines.push(line) }), 0, lines.join("\n"));
  const expected = [last, key].filter(line => line !== undefined);
  assert.deepEqual(lines.filter(line => /^Gateways |Gemini key/u.test(line)), expected);
  if (expected.length > 0) assert.deepEqual(lines.slice(-expected.length), expected);
});

function hostAnswers(): Extract<SetupAnswers, { role: "host"; hostMode?: "web-address" }> {
  return { version: 1, role: "host", nodeId: "host", agents: ["codex"], gatewayKinds: [],
    destination: { hostNodeId: "host", uplinkUrl: recorded.testInputs.uplinkUrl, reviewResearchHost: "host", corpusRepository: recorded.testInputs.corpusRepository, modelGatewayMachine: null },
    cloudflare: { domain: recorded.zone.name, browserHostname: recorded.dns.name, uplinkHostname: `uplink.${recorded.zone.name}`, allowedEmail: recorded.policy.include[0]!.email.email } };
}

await test("CAI-3195 a setup question waits past ten minutes for its answer", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "setup-command-wait-"));
  context.after(() => { savedOverride = undefined; return rm(root, { recursive: true, force: true }); });
  savedOverride = hostAnswers();
  const clock = new SteppedClock();
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<string>();
  const lines: string[] = [];
  const running = runSetupCommand([], { ...OFFLINE, environment: { CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: ["codex"], gateway: false }), HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") },
    platform: "darwin", repositoryRoot: root, print: line => lines.push(line), isTTY: true, clock, prompt: () => { asked.resolve(); return answer.promise; } });
  await asked.promise;
  clock.advance(3_600_000);
  answer.resolve("yes");
  assert.equal(await running, 0, lines.join("\n"));
});
await test("CAI-3195 off a terminal setup refuses at once and never waits for a question", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "setup-command-no-tty-"));
  context.after(() => { savedOverride = undefined; return rm(root, { recursive: true, force: true }); });
  for (const saved of [undefined, hostAnswers()]) {
    savedOverride = saved;
    const clock = new SteppedClock();
    const lines: string[] = [];
    assert.equal(await runSetupCommand([], { ...OFFLINE, environment: { CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: ["codex"], gateway: false }), HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") },
      platform: "darwin", repositoryRoot: root, print: line => lines.push(line), isTTY: false, clock, prompt: () => assert.fail("No question off a terminal") }), 3);
    assert.deepEqual(lines, ["setup-questions: Answer the setup questions in a terminal."]);
    assert.equal(clock.callbacks.size, 0);
  }
});

await test("adoption stops on a rollback and never runs saved answers that differ from the chosen ones", async context => {
  const root = await realpath(await darwinPrivateTempDirectory(join(tmpdir(), "setup-adopt-")));
  context.after(() => { savedOverride = undefined; return rm(root, { recursive: true, force: true }); });
  const answers: SetupAnswers = { version: 1, role: "member", nodeId: "member", agents: ["codex", "claude"], gatewayKinds: [], destination: { hostNodeId: "host", uplinkUrl: "wss://127.0.0.1/connector", reviewResearchHost: "host", modelGatewayMachine: "host" } };
  await writeFile(join(root, "answers.json"), JSON.stringify({ confirmed: true, answers }), { mode: 0o600 });
  for (const [outcome, agents, exitCode, line] of [["rolled back", answers.agents, 1, "Handoff rolled back. Rerun setup to adopt."], ["already adopted", ["codex"], 1, "Saved answers differ. Run cairn setup to change them."], ["adopted", ["claude", "codex"], 0, "Connector adopted."]] as const) {
    const lines: string[] = [];
    savedOverride = { ...answers, agents: [...agents] };
    assert.equal(await runSetupCommand(["--adopt-connector", "legacy", "--adopt-herdr", "herdr", "--answers", join(root, "answers.json")], { ...OFFLINE, environment: { HOME: root }, platform: "darwin", repositoryRoot: root, steps: [], print: entry => lines.push(entry), isTTY: false, adopt: () => Promise.resolve(outcome) }), exitCode, lines.join("\n"));
    assert.ok(lines.includes(line), line);
  }
  // A host that gained a review data host after adoption: the fresh answers carry it, the saved ones do not.
  await writeFile(join(root, "answers.json"), JSON.stringify({ confirmed: true, answers: { ...answers, destination: { ...answers.destination, reviewDataHost: "review-host" } } }), { mode: 0o600 });
  savedOverride = answers;
  const lines: string[] = [];
  assert.equal(await runSetupCommand(["--adopt-connector", "legacy", "--adopt-herdr", "herdr", "--answers", join(root, "answers.json")], { ...OFFLINE, environment: { HOME: root }, platform: "darwin", repositoryRoot: root, steps: [], print: entry => lines.push(entry), isTTY: false, adopt: () => Promise.resolve("already adopted") }), 0, lines.join("\n"));
  assert.equal(lines.includes("Saved answers differ. Run cairn setup to change them."), false);
});

const adoptedMember: SetupAnswers = { version: 1, role: "member", nodeId: "member", agents: ["claude", "codex"], gatewayKinds: [],
  destination: { hostNodeId: "host", uplinkUrl: "wss://127.0.0.1/connector", reviewResearchHost: "host", modelGatewayMachine: "host" } };
const ADOPT_FLAGS = ["--adopt-connector", "legacy", "--adopt-herdr", "herdr"];
const SCHEDULED_QUESTION = "Repository for scheduled reviews";
const IGNORED_SCHEDULED = "Ignored scheduledReviewRepository; set it with cairn setup --answers <file>.";
/** Answers each setup question by its opening words and records every question asked. */
function adoptPrompt(answersByQuestion: Readonly<Record<string, string | string[]>>) {
  const questions: string[] = [];
  const remaining = new Map(Object.entries(answersByQuestion).map(([question, answer]) => [question, Array.isArray(answer) ? [...answer] : answer]));
  const prompt = (question: string, fallback: string): Promise<string> => {
    questions.push(`${question} [${fallback}]`);
    const answer = [...remaining].find(([opening]) => question.startsWith(opening))?.[1];
    return Promise.resolve(answer === undefined ? "" : Array.isArray(answer) ? answer.shift() ?? "" : answer);
  };
  return { questions, prompt };
}
async function adoptRoot(context: import("node:test").TestContext, prefix: string): Promise<string> {
  const root = await realpath(await darwinPrivateTempDirectory(join(tmpdir(), prefix)));
  context.after(() => { savedOverride = undefined; afterSteps = undefined; stepResult = { exitCode: 0 }; return rm(root, { recursive: true, force: true }); });
  stepResult = { exitCode: 0 };
  return root;
}
const modeQuestion = "Where will you use Cairn? (1. Only on this computer, 2. With a web address)";
const scheduledLines = (lines: readonly string[]) => lines.filter(line => line.startsWith("Scheduled reviews:"));

await test("an interactive adopt run never asks for the scheduled review repository, passes adopt no key and shows no scheduled reviews line", async context => {
  const root = await adoptRoot(context, "setup-adopt-ask-");
  const joinLine = encodeSetupJoin(adoptedMember.destination);
  const adopt = (received: SetupAnswers[]) => (_jobs: unknown, answers: SetupAnswers) => { received.push(answers); savedOverride = answers; return Promise.resolve("adopted" as const); };
  const shared = { [modeQuestion]: "2", "Host or member?": "member", "Node ID": "member", "Host's uplink address": joinLine, [SCHEDULED_QUESTION]: "tester/review-runtime", "Change the answers?": "y" };
  // The first and declined-summary sites: questions, then a declined summary that asks them again.
  const declined = adoptPrompt({ ...shared, "Continue with host": ["n", "y"] });
  const declinedAdopts: SetupAnswers[] = [];
  const declinedLines: string[] = [];
  assert.equal(await runSetupCommand(ADOPT_FLAGS, { ...OFFLINE, resolveAgentCli: fixtureAgentResolution, environment: { HOME: root }, platform: "darwin", repositoryRoot: root, steps: [], isTTY: true,
    prompt: declined.prompt, print: line => declinedLines.push(line), adopt: adopt(declinedAdopts) }), 0, declinedLines.join("\n"));
  assert.equal(declined.questions.filter(question => question.startsWith("Change the answers?")).length, 1);
  // The join mismatch site: a host selection that a member join line replaces.
  savedOverride = undefined;
  const mismatch = adoptPrompt({ ...shared, "Your domain on Cloudflare?": recorded.zone.name, "Browser hostname?": "cairn", "Uplink hostname?": "cairn-uplink",
    "Allowed sign-in email?": recorded.policy.include[0]!.email.email, "Continue with host": "y" });
  const mismatchAdopts: SetupAnswers[] = [];
  const mismatchLines: string[] = [];
  assert.equal(await runSetupCommand([...ADOPT_FLAGS, "--join", joinLine], { ...OFFLINE, resolveAgentCli: fixtureAgentResolution, platform: "darwin", repositoryRoot: root, steps: [], isTTY: true,
    environment: { HOME: root, CAIRN_SETUP_SELECTION: JSON.stringify({ role: "host", nodeId: "member", agents: ["claude", "codex"], modelGatewayMachine: null }) },
    readJoin: () => Promise.resolve(undefined), prompt: mismatch.prompt, print: line => mismatchLines.push(line), adopt: adopt(mismatchAdopts) }), 0, mismatchLines.join("\n"));
  assert.equal(mismatch.questions.filter(question => question.startsWith("Your domain on Cloudflare?")).length, 1);
  for (const [questions, adopts, lines] of [[declined.questions, declinedAdopts, declinedLines], [mismatch.questions, mismatchAdopts, mismatchLines]] as const) {
    assert.deepEqual(questions.filter(question => question.startsWith(SCHEDULED_QUESTION)), []);
    assert.equal(adopts.length, 1);
    assert.equal(Object.hasOwn(adopts[0]!, "scheduledReviewRepository"), false);
    assert.deepEqual(scheduledLines(lines), []);
  }
});

await test("an adopt run drops an answers file's scheduled review repository with one notice and never refuses saved answers without it", async context => {
  const root = await adoptRoot(context, "setup-adopt-file-");
  const file = join(root, "answers.json");
  await writeFile(file, JSON.stringify({ confirmed: true, answers: { ...adoptedMember, scheduledReviewRepository: "Tester/Review-Runtime" } }), { mode: 0o600 });
  const received: SetupAnswers[] = [];
  const lines: string[] = [];
  assert.equal(await runSetupCommand([...ADOPT_FLAGS, "--answers", file], { ...OFFLINE, environment: { HOME: root }, platform: "darwin", repositoryRoot: root, steps: [], isTTY: false,
    print: line => lines.push(line), adopt: (_jobs, answers) => { received.push(answers); savedOverride = answers; return Promise.resolve("adopted"); } }), 0, lines.join("\n"));
  assert.deepEqual(lines.filter(line => line.startsWith("Ignored")), [IGNORED_SCHEDULED]);
  assert.equal(Object.hasOwn(received[0]!, "scheduledReviewRepository"), false);
  assert.deepEqual(scheduledLines(lines), []);
  // A rerun with the same file over answers an earlier adopt saved without the field.
  savedOverride = adoptedMember;
  lines.length = 0;
  assert.equal(await runSetupCommand([...ADOPT_FLAGS, "--answers", file], { ...OFFLINE, environment: { HOME: root }, platform: "darwin", repositoryRoot: root, steps: [], isTTY: false,
    print: line => lines.push(line), adopt: () => Promise.resolve("already adopted") }), 0, lines.join("\n"));
  assert.equal(lines.includes("Saved answers differ. Run cairn setup to change them."), false);
  assert.deepEqual(lines.filter(line => line.startsWith("Ignored")), [IGNORED_SCHEDULED]);
});

await test("an adopt rerun after a plain rerun set the scheduled review repository resumes from the saved answers and leaves them unchanged", async context => {
  const root = await adoptRoot(context, "setup-adopt-rerun-");
  const environment = { HOME: root };
  const saved = resolveSetupAnswersPath(environment);
  await mkdir(dirname(saved), { recursive: true, mode: 0o700 });
  await writeFile(saved, `${JSON.stringify({ ...adoptedMember, scheduledReviewRepository: "tester/review-runtime" }, null, 2)}\n`, { mode: 0o600 });
  const before = await readFile(saved);
  await writeFile(join(root, "answers.json"), JSON.stringify({ confirmed: true, answers: adoptedMember }), { mode: 0o600 });
  let resumed: SetupAnswers | undefined;
  afterSteps = (_steps, setupContext) => { resumed = setupContext.answers; return Promise.resolve(); };
  const lines: string[] = [];
  assert.equal(await runSetupCommand([...ADOPT_FLAGS, "--answers", join(root, "answers.json")], { ...OFFLINE, environment, platform: "darwin", repositoryRoot: root, steps: [], isTTY: false,
    print: line => lines.push(line), adopt: () => Promise.resolve("already adopted") }), 0, lines.join("\n"));
  assert.equal(resumed?.scheduledReviewRepository, "tester/review-runtime");
  assert.deepEqual(await readFile(saved), before);
});

await test("a later plain setup over adopted answers shows Scheduled reviews: none and, after a declined summary, asks with a blank default", async context => {
  const root = await adoptRoot(context, "setup-adopt-later-");
  savedOverride = adoptedMember;
  // Declined scope: the summary shows none even when a repository was set by hand on the adopted connector.
  const accepted = adoptPrompt({ "Continue with host": "y" });
  const acceptedLines: string[] = [];
  assert.equal(await runSetupCommand([], { ...OFFLINE, environment: { HOME: root }, platform: "darwin", repositoryRoot: root, steps: [], isTTY: true,
    prompt: accepted.prompt, print: line => acceptedLines.push(line) }), 0, acceptedLines.join("\n"));
  assert.deepEqual(scheduledLines(acceptedLines), ["Scheduled reviews: none"]);
  let installed: SetupAnswers | undefined;
  afterSteps = (_steps, setupContext) => { installed = setupContext.answers; return Promise.resolve(); };
  const declined = adoptPrompt({ "Continue with host": ["n", "y"], "Change the answers?": "y", "Host or member?": "member", "Node ID": "member",
    "Host's uplink address": encodeSetupJoin(adoptedMember.destination), [SCHEDULED_QUESTION]: "Tester/Review-Runtime" });
  const declinedLines: string[] = [];
  assert.equal(await runSetupCommand([], { ...OFFLINE, environment: { HOME: root }, platform: "darwin", repositoryRoot: root, steps: [], isTTY: true,
    prompt: declined.prompt, print: line => declinedLines.push(line) }), 0, declinedLines.join("\n"));
  assert.deepEqual(declined.questions.filter(question => question.startsWith(SCHEDULED_QUESTION)), ["Repository for scheduled reviews (owner/repo, Enter to skip)? []"]);
  assert.equal(installed?.scheduledReviewRepository, "tester/review-runtime");
  assert.deepEqual(scheduledLines(declinedLines), ["Scheduled reviews: none", "Scheduled reviews: tester/review-runtime"]);
});

await test("plain setup with an answers file and no adoption flags sets the scheduled review repository", async context => {
  const root = await adoptRoot(context, "setup-plain-file-");
  savedOverride = adoptedMember;
  await writeFile(join(root, "answers.json"), JSON.stringify({ confirmed: true, answers: { ...adoptedMember, scheduledReviewRepository: "Tester/Review-Runtime" } }), { mode: 0o600 });
  let installed: SetupAnswers | undefined;
  afterSteps = (_steps, setupContext) => { installed = setupContext.answers; return Promise.resolve(); };
  const lines: string[] = [];
  assert.equal(await runSetupCommand(["--answers", join(root, "answers.json")], { ...OFFLINE, environment: { HOME: root }, platform: "darwin", repositoryRoot: root, steps: [], isTTY: false,
    print: line => lines.push(line) }), 0, lines.join("\n"));
  assert.equal(installed?.scheduledReviewRepository, "tester/review-runtime");
  assert.deepEqual(scheduledLines(lines), ["Scheduled reviews: tester/review-runtime"]);
  assert.equal(lines.includes(IGNORED_SCHEDULED), false);
});

const CONFIRM_UPDATE = "--confirm-saved-answers";
const updateMember = { ...adoptedMember, scheduledReviewRepository: "tester/review-runtime" };

await test("an update reuses the host and member answers and keeps the terminal interactive", { skip: process.platform === "win32" }, async context => {
  const root = await adoptRoot(context, "setup-update-confirmed-");
  const environment = { HOME: root, CAIRN_BOOTSTRAP_DEFER_LAUNCHER: "1" };
  const path = resolveSetupAnswersPath(environment);
  await mkdir(dirname(path), { recursive: true });
  const browser = { open: () => Promise.resolve(true), highlight: (line: string) => line };
  const lines: string[] = [];
  const run = () => runSetupCommand([CONFIRM_UPDATE], { ...updateSetupOptions(root, environment, lines), browser,
    prompt: question => Promise.reject(new Error(question)) });
  const attempt = await takePrivateRunLock(resolveSetupLockPath(environment));
  assert.equal(attempt.kind, "held");
  try {
    assert.equal(await run(), 1);
    assert.deepEqual(lines.splice(0), ["Setup is already running."]);
  } finally { attempt.lock.release(); }
  for (const answers of [hostAnswers(), updateMember]) {
    await writeFile(path, JSON.stringify(answers), { mode: 0o600 });
    let selected: SetupAnswers | undefined;
    afterSteps = (_steps, setupContext, options) => {
      assert.equal(options?.mode, "interactive");
      selected = setupContext.answers;
      return Promise.resolve();
    };
    assert.equal(await run(), 0, lines.join("\n"));
    assert.equal(selected?.nodeId, answers.nodeId);
    assert.equal(selected?.scheduledReviewRepository, answers.scheduledReviewRepository);
    assert.equal(observedBrowser, browser);
  }
  const handed = adoptPrompt({ "Continue with host": "y" });
  const choice = { role: "member", nodeId: updateMember.nodeId, agents: updateMember.agents, modelGatewayMachine: updateMember.destination.modelGatewayMachine,
    join: encodeSetupJoin(updateMember.destination) };
  assert.equal(await runSetupCommand([CONFIRM_UPDATE], { ...updateSetupOptions(root, { ...environment, CAIRN_SETUP_SELECTION: JSON.stringify(choice) }, lines), prompt: handed.prompt }), 0, lines.join("\n"));
  assert.ok(handed.questions.some(question => question.startsWith(SCHEDULED_QUESTION)), "a choice the bootstrap asked for is not passed over");
  const plain = adoptPrompt({ [SCHEDULED_QUESTION]: "tester/review-runtime", "Continue with host": "y" });
  const member = { role: "member", nodeId: updateMember.nodeId, agents: updateMember.agents, modelGatewayMachine: updateMember.destination.modelGatewayMachine,
    join: encodeSetupJoin(updateMember.destination) };
  assert.equal(await runSetupCommand([], { ...updateSetupOptions(root, { ...environment, CAIRN_SETUP_SELECTION: JSON.stringify(member) }, lines), prompt: plain.prompt }), 0);
  assert.ok(plain.questions.some(question => question.startsWith(SCHEDULED_QUESTION)));
  assert.ok(plain.questions.some(question => question.startsWith("Continue with host")));
});

await test("a host setup on a stopped host refuses before it changes a byte", context => withSharedPowerShell(async () => {
  const root = await adoptRoot(context, "setup-stopped-host-");
  const environment = { HOME: root };
  const saved = resolveSetupAnswersPath(environment), file = join(root, "answers.json");
  await mkdir(dirname(saved), { recursive: true });
  await writeFile(saved, JSON.stringify(hostAnswers()), { mode: 0o600 });
  await writeFile(file, JSON.stringify({ confirmed: true, answers: hostAnswers() }), { mode: 0o600 });
  await recordFirstHost(hostAnswers().nodeId, environment);
  await writeHostFault("other-node", 2, environment);
  const before = await treeBytes(root);
  for (const command of [[], ["install"], ["connect"], ["install", "--answers", file]]) {
    const lines: string[] = [];
    assert.equal(await runSetupCommand(command, { ...updateSetupOptions(root, environment, lines), prompt: question => Promise.reject(new Error(question)) }), 1);
    assert.match(lines.join("\n"), /^Stopped: other-node answers as host \(number 2\)\. .*; nothing was written$/u);
    assert.deepEqual(await treeBytes(root), before, command.join(" "));
  }
}));

await test("setup refuses under its lock, before it changes a byte, while a move is open on this machine, host or member", context => withSharedPowerShell(async () => {
  const root = await adoptRoot(context, "setup-during-move-");
  const environment = { HOME: root };
  const saved = resolveSetupAnswersPath(environment);
  await mkdir(dirname(saved), { recursive: true });
  await recordOpenMove({ role: "gateways", machine: "studio", previousMachine: "desk", by: "operator", how: "button" }, environment);
  for (const answers of [hostAnswers(), updateMember]) {
    await writeFile(saved, JSON.stringify(answers), { mode: 0o600 });
    const setupLock = await takePrivateRunLock(resolveSetupLockPath(environment));
    assert.ok(setupLock.kind === "held");
    // Whoever holds the lock is told first, so the move is looked at under it.
    const waiting: string[] = [];
    assert.equal(await runSetupCommand(["agents"], updateSetupOptions(root, environment, waiting)), 1);
    assert.deepEqual(waiting, ["Setup is already running."]);
    setupLock.lock.release();
    const before = await treeBytes(root);
    for (const command of [[], ["install"], ["connect"], ["agents"], [CONFIRM_UPDATE], ["--take-over-herdr"]]) {
      const lines: string[] = [];
      assert.equal(await runSetupCommand(command, { ...updateSetupOptions(root, environment, lines), prompt: question => Promise.reject(new Error(question)) }), 1);
      assert.deepEqual(lines, [`Gateways are moving to studio. ${endMoveByHand(environment)}`], command.join(" "));
      assert.deepEqual(await treeBytes(root), before, command.join(" "));
    }
  }
}));

await test("an update asks again and saves answers when the original answers are unusable", { skip: process.platform === "win32" }, async context => {
  const root = await adoptRoot(context, "setup-update-fallback-");
  const environment = { HOME: root, CAIRN_BOOTSTRAP_DEFER_LAUNCHER: "1" };
  const path = resolveSetupAnswersPath(environment);
  await mkdir(dirname(path), { recursive: true });
  const selection = { role: "member", nodeId: updateMember.nodeId, agents: updateMember.agents, modelGatewayMachine: updateMember.destination.modelGatewayMachine, join: encodeSetupJoin(updateMember.destination) } as const;
  for (const [contents, mode, warning] of [
    [undefined, 0o600, "No saved answers."],
    ["{", 0o600, "Invalid saved answers"],
    [JSON.stringify(selection), 0o600, "Invalid saved answers"],
    [JSON.stringify(updateMember), 0o644, "Cannot read saved answers"],
  ] as const) {
    await rm(path, { force: true });
    if (contents !== undefined) {
      await writeFile(path, contents, { mode: 0o600 });
      await chmod(path, mode);
    }
    if (contents !== undefined) await saveSetupSelection(selection, environment, process.platform);
    const asked = adoptPrompt({ "Use these answers?": "y", [modeQuestion]: "2", "Host or member?": "member", "Node ID": updateMember.nodeId, "Use Gemini": "n",
      "Host's uplink address": selection.join, [SCHEDULED_QUESTION]: "tester/review-runtime", "Continue with host": "y" });
    const lines: string[] = [];
    afterSteps = async (steps, setupContext) => {
      const step = steps.find(candidate => candidate.id === "setup-answers")!;
      const signal = new AbortController().signal;
      assert.equal((await step.check(setupContext, signal)).state, "absent");
      await step.action(setupContext, {} as SetupHandoffs, signal);
    };
    assert.equal(await runSetupCommand([CONFIRM_UPDATE], { ...updateSetupOptions(root, environment, lines), prompt: asked.prompt }), 0, lines.join("\n"));
    assert.ok(lines.includes(contents === undefined ? warning : `${warning}: ${path}`), lines.join("\n"));
    assert.equal(asked.questions[0]?.split(" [")[0], contents === undefined ? modeQuestion : "Use these answers?");
    assert.deepEqual(asked.questions.slice(-3).map(question => question.split(" [")[0]),
      [`${SCHEDULED_QUESTION} (owner/repo, Enter to skip)?`, "Machine name?", `Continue with host ${updateMember.destination.hostNodeId}?`]);
    assert.deepEqual(await readSavedSetupAnswers(environment, process.platform), updateMember);
  }
});

await test("an update refuses options that replace saved answers or bypass setup", async context => {
  const root = await adoptRoot(context, "setup-update-conflicts-");
  for (const flags of [["--join", "host"], ["--answers", "answers.json"], ["--machine-name", "Member"], ["--add-gateway"],
    ["--claude-gateway-port", "1234"], ["--codex-gateway-port", "1234"], ["--gemini-gateway-port", "1234"],
    ["--adopt-connector", "connector"], ["--adopt-herdr", "herdr"], ["--print-join"], ["check"]]) {
    const lines: string[] = [];
    assert.equal(await runSetupCommand([...flags, CONFIRM_UPDATE], { ...updateSetupOptions(root, { HOME: root }, lines),
      prompt: question => Promise.reject(new Error(question)), readJoin: () => Promise.reject(new Error("join lookup ran")) }), 1);
    assert.deepEqual(lines, [`${CONFIRM_UPDATE} cannot be used with ${flags[0] === "check" ? "setup check" : flags[0]}.`]);
  }
});

await test("an update asks about a newer unfinished choice and keeps it on disk when the person stops", { skip: process.platform === "win32" }, async context => {
  const root = await adoptRoot(context, "setup-update-newer-");
  const environment = { HOME: root, CAIRN_BOOTSTRAP_DEFER_LAUNCHER: "1" };
  const path = resolveSetupAnswersPath(environment);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(hostAnswers()), { mode: 0o600 });
  await saveSetupSelection({ role: "host", nodeId: "newer", agents: ["claude"], modelGatewayMachine: null }, environment, process.platform);
  const saved = await readFile(setupSelectionPath(environment), "utf8");
  for (const mode of [0o600, 0o644]) {
    await chmod(setupSelectionPath(environment), mode);
    const lines: string[] = [], questions: string[] = [];
    assert.equal(await runSetupCommand(["install", CONFIRM_UPDATE], { ...updateSetupOptions(root, environment, lines),
      prompt: question => { questions.push(question); return Promise.reject(new Error("stopped here")); } }), 1);
    assert.ok(lines.includes("An unfinished setup choice is newer."), lines.join("\n"));
    assert.equal(questions[0], mode === 0o600 ? "Use these answers?" : modeQuestion);
    assert.equal(await readFile(setupSelectionPath(environment), "utf8"), saved);
  }
});

await test("an update refuses a link or a folder at the answers path before any question", { skip: process.platform === "win32" }, async context => {
  const root = await adoptRoot(context, "setup-update-unreplaceable-");
  const environment = { HOME: root, CAIRN_BOOTSTRAP_DEFER_LAUNCHER: "1" };
  const path = resolveSetupAnswersPath(environment);
  await mkdir(dirname(path), { recursive: true });
  for (const create of [() => symlink(join(root, "elsewhere"), path), () => mkdir(path)]) {
    await rm(path, { recursive: true, force: true });
    await create();
    const lines: string[] = [];
    assert.equal(await runSetupCommand(["install", CONFIRM_UPDATE], { ...updateSetupOptions(root, environment, lines),
      prompt: question => Promise.reject(new Error(question)) }), 1);
    assert.deepEqual(lines, [`Cannot replace saved answers: ${path}`]);
  }
});

await test("an update asks to continue when the installed gateways differ from the saved ones", { skip: process.platform === "win32" }, async context => {
  const root = await adoptRoot(context, "setup-update-gateways-");
  const environment = { HOME: root, CAIRN_BOOTSTRAP_DEFER_LAUNCHER: "1" };
  const path = resolveSetupAnswersPath(environment);
  await mkdir(dirname(path), { recursive: true });
  const host = hostAnswers();
  await writeFile(path, JSON.stringify({ ...host, gatewayKinds: ["claude"], destination: { ...host.destination, modelGatewayMachine: "host" },
    cloudflare: { ...host.cloudflare, relayHostname: `relay.${recorded.zone.name}` } }), { mode: 0o600 });
  await writeFile(join(dirname(path), "config.json"), JSON.stringify({ modelRelay: { gatewayNodeId: "host", balancers: ["claude", "codex"] } }));
  const asked = adoptPrompt({ "Continue with host": "y" });
  const lines: string[] = [];
  assert.equal(await runSetupCommand(["install", CONFIRM_UPDATE], { ...updateSetupOptions(root, environment, lines), prompt: asked.prompt }), 0, lines.join("\n"));
  assert.deepEqual(asked.questions.map(question => question.split(" [")[0]), ["Continue with host host?"]);
});

await test("an update after damaged answers keeps the installed review host and webhook hostname", { skip: process.platform === "win32" }, async context => {
  const root = await adoptRoot(context, "setup-update-review-host-");
  const environment = { HOME: root, CAIRN_BOOTSTRAP_DEFER_LAUNCHER: "1" };
  const path = resolveSetupAnswersPath(environment);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "{", { mode: 0o600 });
  await writeFile(join(dirname(path), "config.json"), JSON.stringify({ sidecar: { fleet: {} }, fleet: { reviewResearchHostNodeId: "reviewer" }, tunnel: { webhookHostname: `hooks.${recorded.zone.name}` } }));
  const host = hostAnswers();
  const asked = adoptPrompt({ "Node ID": "host", "Gateway machine": "none", "Which model gateways": "none", "Your domain": host.cloudflare!.domain,
    "Browser hostname": host.cloudflare!.browserHostname, "Uplink hostname": host.cloudflare!.uplinkHostname,
    "Allowed sign-in email": host.cloudflare!.allowedEmail, "Continue with host": "y" });
  let selected: SetupAnswers | undefined;
  afterSteps = (_steps, setupContext) => { selected = setupContext.answers; return Promise.resolve(); };
  const lines: string[] = [];
  assert.equal(await runSetupCommand(["install", CONFIRM_UPDATE], { ...updateSetupOptions(root, environment, lines), prompt: asked.prompt }), 0, lines.join("\n"));
  assert.equal(selected?.destination.reviewResearchHost, "reviewer");
  assert.equal(selected?.cloudflare?.webhookHostname, `hooks.${recorded.zone.name}`);
});

await test("an update takes --print-admit-line and asks again after damaged answers", { skip: process.platform === "win32" }, async context => {
  const root = await adoptRoot(context, "setup-update-admit-");
  const environment = { HOME: root, CAIRN_BOOTSTRAP_DEFER_LAUNCHER: "1" };
  const path = resolveSetupAnswersPath(environment);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "{", { mode: 0o600 });
  const lines: string[] = [], questions: string[] = [];
  assert.equal(await runSetupCommand(["install", "--print-admit-line", CONFIRM_UPDATE], { ...updateSetupOptions(root, environment, lines),
    prompt: question => { questions.push(question); return Promise.reject(new Error("stopped here")); } }), 1);
  assert.deepEqual(questions, [modeQuestion], lines.join("\n"));
  assert.ok(lines.includes(`Invalid saved answers: ${path}`), lines.join("\n"));
});

function updateSetupOptions(root: string, environment: NodeJS.ProcessEnv, lines: string[]) {
  return { ...OFFLINE, environment, platform: "darwin" as const, repositoryRoot: root, steps: [], isTTY: true, print: (line: string) => lines.push(line),
    resolveAgentCli: fixtureAgentResolution };
}

await test("setup runs every later step when an agent is left out, then ends with exit 5", context => withSharedPowerShell(async () => {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "setup-left-out-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "answers.json");
  await writeFile(file, JSON.stringify({ confirmed: true, answers: { version: 1, role: "member", nodeId: "member", agents: ["codex"], gatewayKinds: [],
    destination: { hostNodeId: "host", uplinkUrl: "wss://127.0.0.1/connector", reviewResearchHost: "host", modelGatewayMachine: null } } }), { mode: 0o600 });
  // The pinned-Node step compares this file with the Node running the test.
  await writeFile(join(root, ".nvmrc"), process.versions.node);
  const ran: string[] = [];
  // These steps stand in for the member install and whatever follows it; the command and its step runner are real.
  const step = (id: string, leaves: boolean): runner.SetupStep<SetupAnswers> => ({ id, applies: () => true,
    check: () => Promise.resolve({ state: ran.includes(id) ? "done-and-ours" as const : "absent" as const }),
    action: input => {
      ran.push(id);
      if (leaves) input.herdrResume?.push({ status: "unconfirmed", paneId: "w1:p1", name: "worker", reason: "Restored shell unconfirmed" });
      return Promise.resolve();
    } });
  const lines: string[] = [];
  runEverySetupStep = true;
  context.after(() => { runEverySetupStep = false; });
  assert.equal(await runSetupCommand(["--answers", file], { ...OFFLINE, environment: { HOME: root, USERPROFILE: root, LOCALAPPDATA: join(root, "data") },
    platform: process.platform, windowsTokenRunner: standardUser, repositoryRoot: root, steps: [step("first", true), step("later", false)], print: line => lines.push(line) }), 5, lines.join("\n"));
  assert.deepEqual(ran, ["first", "later"]);
  assert.equal(lines.at(-1), "1 agent needs a manual resume.");
}));

await test("CAI-4909: --take-over-herdr with the adopt flags refuses before adopting", async context => {
  const root = await adoptRoot(context, "setup-adopt-take-over-");
  const lines: string[] = [];
  let adopted = 0;
  const exitCode = await runSetupCommand([...ADOPT_FLAGS, "--take-over-herdr"], { ...OFFLINE, environment: { HOME: root }, platform: "darwin", repositoryRoot: root,
    steps: [], print: entry => lines.push(entry), isTTY: false, adopt: () => { adopted += 1; return Promise.resolve("adopted"); } });
  assert.deepEqual([exitCode === 0, adopted], [false, 0], lines.join("\n"));
  assert.ok(lines.includes("Adopt first, then rerun with --take-over-herdr."), lines.join("\n"));
  await writeFile(join(root, "answers.json"), JSON.stringify({ confirmed: true, answers: adoptedMember }), { mode: 0o600 });
  lines.length = 0;
  const partCode = await runSetupCommand(["agents", "--take-over-herdr", "--answers", join(root, "answers.json")], { ...OFFLINE, environment: { HOME: root }, platform: "darwin", repositoryRoot: root,
    steps: [], print: entry => lines.push(entry), isTTY: false });
  assert.notEqual(partCode, 0);
  assert.ok(lines.includes("--take-over-herdr goes with install or the full setup."), lines.join("\n"));
});
