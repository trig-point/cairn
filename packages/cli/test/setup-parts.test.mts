import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createBootstrapTemplate } from "@cairn/corpus-core";
import { legacyCorpusHostname } from "../src/corpus-older-install.ts";
import { recordMoveOutcome, recordOpenMove } from "@cairn/contract/host-record";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import { buildHostInstallConfig, buildInstallConfig, resolveSetupAnswersPath, resolveSetupLockPath } from "@cairn/contract/install-config";
import { withWindowsFixturePowerShell, writeWindowsPrivateFixture } from "./support/windows-private-fixture.mts";
import { runSetupCommand } from "../src/setup-command.ts";
import { setupInvocationSteps, setupPartsPath, type PartStep } from "../src/setup-parts.ts";
import { runSetupSteps, type SetupResult } from "../src/setup-runner.ts";
import { refusePublication } from "./support/publication-refusal.mts";
import type { SetupPlaneReport } from "../src/setup-final-types.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { receiptPath } from "@cairn/contract/install-receipt";
import { createWindowsConfigWriteOperations, takePrivateRunLock } from "@cairn/host-service";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { setupAnswersStep } from "../src/setup-answers.ts";
import { runOutsideCommand } from "../src/outside-command.ts";
import { fixtureAgentResolution } from "../../../test-support/agent-cli.mts";
import { configFile } from "../src/mcp-registration-record.ts";
import { CONFIRM_SAVED_ANSWERS_FLAG } from "@cairn/contract/config-values";

const standardUser = () => Promise.resolve({ exitCode: 0, stdout: "False", stderr: "" });

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const BUILD = "0123456789abcdef0123456789abcdef01234567";
const recorded = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/resources.json", import.meta.url), "utf8")) as {
  testInputs: { uplinkUrl: string; corpusRepository: string }; zone: { name: string }; dns: { name: string }; policy: { include: { email: { email: string } }[] } };
const host: SetupAnswers = { version: 1, role: "host", nodeId: "host", agents: ["codex"], gatewayKinds: [],
  destination: { hostNodeId: "host", ...recorded.testInputs, reviewResearchHost: "host", modelGatewayMachine: null },
  cloudflare: { domain: recorded.zone.name, browserHostname: recorded.dns.name, uplinkHostname: `uplink.${recorded.zone.name}`, allowedEmail: recorded.policy.include[0]!.email.email } };
const local: SetupAnswers = { version: 1, role: "host", hostMode: "local", nodeId: "host", agents: ["codex"], gatewayKinds: [],
  destination: { hostNodeId: "host", reviewResearchHost: "host", modelGatewayMachine: null } };
const LOCAL_PORT = 9417;
const finished = { finishedAt: "2026-11-12T04:00:00.000Z", build: BUILD };
const seeded = (...parts: string[]) => JSON.stringify({ version: 1, parts: Object.fromEntries(parts.map(part => [part, finished])) });

/** `saved` keeps the answers where a finished install leaves them and runs without `--answers`. */
async function machine(context: TestContext, answers: SetupAnswers = host, record?: string, saved = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "setup-parts-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const path = setupPartsPath(environment);
  const writePrivate = async (file: string, text: string) => {
    if (process.platform === "win32") await writeWindowsPrivateFixture(file, text);
    else { await mkdir(dirname(file), { recursive: true, mode: 0o700 }); await writeFile(file, text, { mode: 0o600 }); }
  };
  const answersPath = join(root, "private", "answers.json");
  await Promise.all([writeFile(join(root, ".nvmrc"), "22.23.4\n"), writeFile(join(root, "SOURCE_SHA.txt"), `${BUILD}\n`),
    writePrivate(answersPath, JSON.stringify({ answers, confirmed: true }))]);
  if (record !== undefined) await writePrivate(path, record);
  if (saved) await writePrivate(resolveSetupAnswersPath(environment), JSON.stringify(answers));
  if (process.platform === "win32") await mkdir(join(root, "AppData", "Roaming"), { recursive: true });
  const lock = await takePrivateRunLock(resolveSetupLockPath(environment));
  assert.equal(lock.kind, "held");
  lock.lock.release();
  const ran: string[] = [], lines: string[] = [];
  const step = (part: PartStep<SetupAnswers>["part"], id: string, action = () => Promise.resolve()): PartStep<SetupAnswers> => ({ part, step: { id, applies: () => true,
    check: () => Promise.resolve({ state: ran.includes(id) ? "done-and-ours" : "absent" }), action: async () => { await action(); ran.push(id); } } });
  const run = (argumentsList: readonly string[], partSteps = [step("install", "files"), step("connect", "tunnel"), step("connect-only", "host-connect"), step("agents", "mcp")], signal?: AbortSignal,
    extra: Partial<Parameters<typeof runSetupCommand>[1]> = {}) =>
    runSetupCommand([...argumentsList, ...(saved ? [] : ["--answers", answersPath])], { docker: ABSENT_DOCKER, readSavedKeys: () => Promise.resolve({ github: "saved", linear: "saved" }), environment, platform: process.platform, windowsTokenRunner: standardUser, repositoryRoot: root,
      print: line => lines.push(line), partSteps, now: () => Date.UTC(2026, 10, 12, 4), ...(signal === undefined ? {} : { signal }), ...extra });
  const parts = async () => (JSON.parse(await readFile(path, "utf8")) as { parts: unknown }).parts;
  const tree = async () => Promise.all((await readdir(root, { recursive: true })).sort().map(async name => [name, await readFile(join(root, name)).catch(() => "dir")]));
  return { ran, lines, run, parts, tree, step, path, environment, writePrivate, root };
}

await test("CAI-3910 install alone records its time and build, plain setup records each part and skips finished steps", options, async context => withWindowsFixturePowerShell(async () => {
  const setup = await machine(context);
  assert.equal(await setup.run(["install"]), 0, setup.lines.join("\n"));
  assert.deepEqual([setup.ran, await setup.parts()], [["files"], { install: finished }]);
  assert.equal(await setup.run([]), 0);
  assert.deepEqual([setup.ran, await setup.parts()], [["files", "tunnel", "mcp"], { install: finished, connect: finished, agents: finished }]);
}));

async function writeLocalConfig(setup: Awaited<ReturnType<typeof machine>>) {
  await setup.writePrivate(join(setup.environment.XDG_CONFIG_HOME, "cairn", "config.json"), JSON.stringify(buildHostInstallConfig({
    hostMode: "local", nodeId: local.nodeId, reviewResearchHostNodeId: local.nodeId, environment: setup.environment,
    repositoryRoot: setup.root, nodeProgram: process.execPath, connectorLabel: "cairn.connector", ports: { sidecar: LOCAL_PORT },
  })));
}

await test("check names install when local answers were saved before config", options, async context => withWindowsFixturePowerShell(async () => {
  const setup = await machine(context, local, seeded(), true);
  assert.equal(await setup.run(["check"], undefined, undefined, { isTTY: true }), 1);
  assert.equal(setup.lines.at(-1), "check: Run cairn setup install first.");
}));

await test("connect points to agents when only install is finished", options, async context => withWindowsFixturePowerShell(async () => {
  const setup = await machine(context, host, seeded("install"));
  assert.equal(await setup.run(["connect"]), 0, setup.lines.join("\n"));
  assert.ok(setup.lines.includes("next: cairn setup agents"));
  assert.ok(!setup.lines.includes("next: cairn setup check"));
}));

await test("local setup refuses web options before touching parts", options, async context => withWindowsFixturePowerShell(async () => {
  const saved = await machine(context, local, seeded("install"), true);
  const direct = await machine(context);
  await writeLocalConfig(direct);
  const runDirect = (args: string[]) => runSetupCommand(args, { docker: ABSENT_DOCKER, environment: direct.environment, platform: process.platform,
    windowsTokenRunner: standardUser, repositoryRoot: direct.root, print: line => direct.lines.push(line) });
  for (const args of [["--print-join"], ["--add-gateway"], ["--cloudflare-token-file", "unused"]]) {
    for (const [setup, run] of [[saved, saved.run], [direct, runDirect]] as const) {
      const before = await setup.tree();
      assert.equal(await run(args), 1, setup.lines.join("\n"));
      assert.match(setup.lines.at(-1)!, /requires a web address/u);
      assert.deepEqual(await setup.tree(), before);
    }
  }
  assert.equal(await saved.run(["connect"], undefined, undefined, { isTTY: true }), 1);
  assert.equal(saved.lines.at(-1), "Cannot read installed host config.");
  await writeLocalConfig(saved);
  assert.equal(await saved.run(["connect"], undefined, undefined, { isTTY: false }), 3);
  assert.match(saved.lines.at(-1)!, /Answer the setup questions in a terminal/u);
  assert.deepEqual(await saved.parts(), { install: finished });
}));

await test("setup flushes the answers folder after publishing the file", options, async context => withWindowsFixturePowerShell(async () => {
  const { environment, root } = await machine(context);
  const path = resolveSetupAnswersPath(environment);
  const flushed: string[] = [];
  const writer = process.platform === "win32" ? createWindowsConfigWriteOperations() : nodeConfigWriteOperations;
  const result = await runSetupSteps([setupAnswersStep(local, undefined)], { answers: local, environment, platform: process.platform, repositoryRoot: root,
    writeOperations: { ...writer, async flushFolder(folder) { assert.deepEqual(JSON.parse(await readFile(path, "utf8")), local); flushed.push(folder); } },
  }, { print: () => undefined });
  assert.equal(result.exitCode, 0, result.reason);
  assert.deepEqual(flushed, [dirname(path)]);
}));

await test("recording a finished part stops the step on a refused or unconfirmed write", options, async context => withWindowsFixturePowerShell(async () => {
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) {
    const { environment, path, parts } = await machine(context, host, seeded("install"));
    const finish = setupInvocationSteps<SetupAnswers>("connect", [], () => finished).at(-1)!;
    const result: SetupResult = await runSetupSteps([finish], { answers: host, environment, platform: process.platform, repositoryRoot: environment.HOME,
      writeOperations: refusePublication(path, outcome, process.platform === "win32" ? createWindowsConfigWriteOperations() : undefined) }, { print: () => undefined });
    assert.deepEqual([result.exitCode, result.reason?.split(" Log: ")[0]], [1, outcome + ": move at " + path]);
    assert.deepEqual(await parts(), outcome === "confirmed-refused" ? { install: finished } : { install: finished, connect: finished });
  }
}));

await test("CAI-3910 a part that cannot start refuses in one line and changes nothing", options, async context => withWindowsFixturePowerShell(async () => {
  const member: SetupAnswers = { version: 1, role: "member", nodeId: "member", agents: ["codex"], gatewayKinds: [], destination: host.destination };
  for (const [argumentsList, answers, record, line] of [[["agents"], host, undefined, "agents: Run cairn setup install first."], [["check"], host, undefined, "check takes only --machine and --machine-only."],
    [["connect"], member, seeded("install"), "connect: Run this on the host."], [[], host, "{", "Cannot read PATH."],
    [["install"], host, JSON.stringify({ version: 1, parts: { install: { ...finished, extra: 1 } } }), "Cannot read PATH."]] as const) {
    const setup = await machine(context, answers, record);
    const before = await setup.tree();
    assert.equal(await setup.run(argumentsList), 1);
    assert.deepEqual([setup.lines, setup.ran, await setup.tree()], [[line.replace("PATH", setup.path)], [], before]);
  }
  const savedMember = await machine(context, member, seeded("install"), true);
  assert.deepEqual([await savedMember.run(["connect"]), savedMember.lines, savedMember.ran], [1, ["connect: Run this on the host."], []]);
}));

await test("CAI-3910 a failed or cancelled run leaves its parts unrecorded, even parts whose steps passed", options, async context => withWindowsFixturePowerShell(async () => {
  for (const [argumentsList, cancelled, ran, kept] of [[[], false, ["tunnel"], {}], [[], true, ["tunnel", "host-install"], {}],
    [["install"], false, [], { connect: finished, agents: finished }]] as const) {
    const setup = await machine(context, host, seeded("install", "connect", "agents"));
    const controller = new AbortController();
    const hostInstall = setup.step("install", "host-install", () => cancelled ? Promise.resolve(controller.abort()) : Promise.reject(new Error("install failed")));
    assert.equal(await setup.run(argumentsList, [setup.step("connect", "tunnel"), hostInstall, setup.step("connect", "reachability"), setup.step("agents", "mcp")], controller.signal), cancelled ? 130 : 1);
    assert.deepEqual([setup.ran, await setup.parts()], [ran, kept]);
  }
}));

await test("setup on a machine the record closes ends before any check or step, in the whole setup and in connect", options, async context => withWindowsFixturePowerShell(async () => {
  const closed: SetupAnswers = { ...host, gatewayKinds: ["claude"], destination: { ...host.destination, modelGatewayMachine: host.nodeId },
    cloudflare: { ...host.cloudflare!, relayHostname: `relay.${recorded.zone.name}` } };
  for (const argumentsList of [[], ["connect"]]) {
    const setup = await machine(context, closed, seeded("install"));
    const move = { role: "gateways", number: 1, machine: "new", previousMachine: host.nodeId, by: "operator", how: "button" } as const;
    await recordOpenMove(move, setup.environment);
    await recordMoveOutcome(move, "started", setup.environment);
    await recordMoveOutcome(move, "done", setup.environment);
    const before = await setup.tree();
    const docker = new Proxy({}, { get: () => assert.fail("Docker was asked") }) as never;
    assert.equal(await setup.run(argumentsList, undefined, undefined, { docker }), 1, setup.lines.join("\n"));
    assert.deepEqual([setup.lines.at(-1), setup.ran, await setup.tree()], ["new runs the gateways.", [], before]);
  }
}));

// The probe prints lane-start's own sign-in refusal; check adds no second sign-in test.
const REFUSAL = "spawn not started on host: Codex is not signed in on host; run codex login", SIGNED_OUT = `host codex start: ${REFUSAL}`;
function probe(ok: boolean, nodeId = "host", kind: SetupPlaneReport["results"][number]["kind"] = "codex", tools: SetupPlaneReport["results"][number]["tools"] = "answered") {
  let runs = 0;
  const asked: (string | undefined)[] = [], expected: unknown[] = [];
  const report: SetupPlaneReport = { version: 1, ok, machines: [{ nodeId, kinds: [kind] }], ...(ok ? {} : { failure: { machine: "host", kind: "codex", stage: "start", reason: REFUSAL } }),
    results: [{ machine: nodeId, kind, ok, stage: ok ? "gone" : "start", cleanup: ok ? "gone" : "not-needed", evidence: [{}], ...(ok ? { tools } : { reason: SIGNED_OUT }) }] };
  return { runs: () => runs, asked, expected, finalCheck: { runtime: () => ({ plane: (_signal?: AbortSignal, only?: string, expect?: unknown) => { runs += 1; asked.push(only); expected.push(expect); return Promise.resolve(report); }, save: () => Promise.resolve("/evidence.json") }) } };
}

await test("local check confirms install and agents through the configured localhost address", options, async context => withWindowsFixturePowerShell(async () => {
  const setup = await machine(context, local, seeded("install", "agents"), true);
  await writeLocalConfig(setup);
  const opened: string[] = [];
  assert.equal(await setup.run(["check"], undefined, undefined, {
    finalCheck: probe(true).finalCheck, isTTY: true, prompt: () => Promise.resolve("yes"),
    browser: { open: address => { opened.push(address); return Promise.resolve(true); }, highlight: text => text },
  }), 0, setup.lines.join("\n"));
  const origin = `http://localhost:${LOCAL_PORT}`;
  assert.deepEqual(opened, [origin]);
  assert.ok(setup.lines.includes("Run cairn open to sign in."));
  assert.ok(setup.lines.includes(`Check ${origin}/healthz: HTTP 200, status ok, accessVerification local.`));
  assert.deepEqual(await setup.parts(), { install: finished, agents: finished, check: finished });
}));

async function expectGeminiWarning(context: TestContext, args: string[], saved = true) {
  const answers: SetupAnswers = { ...host, agents: ["claude", "codex"] };
  const setup = await machine(context, answers, seeded("install", "connect", "agents"), saved);
  const resolved = (command: string) => command === "agy" ? fixtureAgentResolution(command)
    : Promise.resolve({ found: false as const, absent: true as const, command, detail: "not found" });
  const file = configFile("gemini", {}, setup.environment.HOME);
  await mkdir(dirname(file), { recursive: true });
  for (const [content, missing] of [
    ["", true], ['{"mcpServers":{"aws-mcp":{"command":"aws"}}}', true],
    ['{"mcpServers":{"cairn-corpus":{"command":"node"}}}', false],
  ] as const) {
    await writeFile(file, content, { mode: 0o600 });
    setup.lines.length = 0;
    assert.equal(await setup.run(args, undefined, undefined, { resolveAgentCli: resolved, finalCheck: probe(true).finalCheck, isTTY: true }), 0, setup.lines.join("\n"));
    assert.equal(setup.lines.some(line => line.includes("Gemini") && line.includes("cairn-corpus") && line.includes("cairn setup")), missing, setup.lines.join("\n"));
    assert.equal(await readFile(file, "utf8"), content);
    const savedAnswers = JSON.parse(await readFile(resolveSetupAnswersPath(setup.environment), "utf8")) as SetupAnswers;
    assert.deepEqual(savedAnswers.agents, answers.agents);
  }
}

await test("setup agents warns about installed Gemini omitted from saved answers", options, context =>
  withWindowsFixturePowerShell(() => expectGeminiWarning(context, ["agents", CONFIRM_SAVED_ANSWERS_FLAG])));

await test("setup warns about installed Gemini omitted from explicit answers without adding it", options, context =>
  withWindowsFixturePowerShell(() => expectGeminiWarning(context, [], false)));

await test("setup check warns about installed Gemini without the corpus registration", options, context =>
  withWindowsFixturePowerShell(() => expectGeminiWarning(context, ["check", "--machine-only"])));

await test("a named check gives the remote machine and repair command when Gemini reports no registration", options, async context => withWindowsFixturePowerShell(async () => {
  const setup = await machine(context, host, seeded("install", "agents"), true);
  const fake = probe(true, "member", "gemini", "not-registered");
  assert.equal(await setup.run(["check", "--machine", "member"], undefined, undefined, { finalCheck: fake.finalCheck }), 0);
  assert.ok(setup.lines.some(line => line.includes("member") && line.includes("Gemini") && line.includes("cairn-corpus") && line.includes("cairn setup")), setup.lines.join("\n"));
}));

await test("a named check says Gemini has not reported its registration yet", options, async context => withWindowsFixturePowerShell(async () => {
  const setup = await machine(context, host, undefined, true);
  const fake = probe(true, "member", "gemini", "none-reported-yet");
  assert.equal(await setup.run(["check", "--machine", "member"], undefined, undefined, { finalCheck: fake.finalCheck }), 0);
  const output = setup.lines.join("\n");
  assert.match(output, /Gemini on member has not reported its cairn-corpus registration yet/u);
  assert.doesNotMatch(output, /lacks cairn-corpus/u);
}));

await test("a failed check still prints confirmed missing registrations from earlier probe results", options, async context => withWindowsFixturePowerShell(async () => {
  const setup = await machine(context, host, undefined, true);
  const failed: SetupPlaneReport = { version: 1, ok: false, machines: [{ nodeId: "member", kinds: ["gemini", "codex"] }],
    results: [{ machine: "member", kind: "gemini", ok: true, stage: "gone", cleanup: "gone", evidence: [{}], tools: "not-registered" }],
    failure: { machine: "member", kind: "codex", stage: "start", reason: REFUSAL } };
  assert.equal(await setup.run(["check", "--machine", "member"], undefined, undefined, {
    finalCheck: { runtime: () => ({ plane: () => Promise.resolve(failed), save: () => Promise.resolve("/evidence.json") }) },
  }), 1);
  assert.match(setup.lines.join("\n"), /Gemini lacks cairn-corpus on member/u);
  assert.doesNotMatch(setup.lines.join("\n"), /member passed/u);
}));

async function legacyCheckFixture(context: TestContext, canonical: boolean, snapshot?: "store" | "marker") {
  const setup = await machine(context, host, seeded("install", "agents"), true);
  const corpusHome = join(setup.environment.HOME, "snapshots-data");
  const root = snapshot === "store" ? join(corpusHome, "snapshots", "checkout") : join(setup.environment.HOME, "authoring");
  const receipt = join(setup.environment.XDG_STATE_HOME, "cairn", "corpus-bootstrap.json");
  const config = join(setup.environment.XDG_CONFIG_HOME, "cairn", "config.json");
  const publisher = join(setup.environment.HOME, ".config", "aidb-corpus", "config.json");
  await mkdir(root, { recursive: true });
  if (snapshot === "marker") await writeFile(join(root, ".snapshot.json"), "{}");
  await setup.writePrivate(receipt, JSON.stringify({ version: 1, completed: true, phase: "complete", nodeId: host.nodeId,
    remote: recorded.testInputs.corpusRepository, root, temporary: join(setup.environment.HOME, "pending"),
    device: "0", inode: "0", template: createBootstrapTemplate(), commit: "a".repeat(40), tree: "b".repeat(40) }));
  if (canonical) {
    await setup.writePrivate(config, JSON.stringify({ daemon: { nodeId: host.nodeId }, corpus: { canonicalNodeId: host.nodeId, authoringRoot: root },
      sidecar: { fleet: { uplink: { bindHost: "127.0.0.1", port: 8422 } } } }));
    await setup.writePrivate(publisher, JSON.stringify({ canonical: { host: await legacyCorpusHostname(process.platform), authoringRoot: root },
      corpusHome, fetchIntervalMinutes: 5, freshnessWindowMinutes: 15 }));
  }
  const fake = probe(true);
  const exit = await setup.run(["check", "--machine-only"], undefined, undefined, { finalCheck: fake.finalCheck });
  return { exit, runs: fake.runs(), lines: setup.lines, root, receipt };
}

await test("machine check reaches the probe for the canonical corpus with a stale receipt identity", options, async context => withWindowsFixturePowerShell(async () => {
  const { exit, runs, lines } = await legacyCheckFixture(context, true);
  assert.deepEqual([exit, runs], [0, 1], lines.join("\n"));
}));

await test("machine check refuses a legacy corpus leftover without move advice", options, async context => withWindowsFixturePowerShell(async () => {
  const { exit, runs, lines, root, receipt } = await legacyCheckFixture(context, false);
  assert.deepEqual([exit, runs, lines.at(-1)], [1, 0, `CORPUS_OLDER_INSTALL: verify ownership of ${root} (receipt: ${receipt})`]);
}));

await test("machine check refuses snapshots even when the receipt and host configs match", options, async context => withWindowsFixturePowerShell(async () => {
  const results = [];
  for (const snapshot of ["store", "marker"] as const) {
    const { exit, runs, lines, root, receipt } = await legacyCheckFixture(context, true, snapshot);
    results.push({ snapshot, actual: [exit, runs, lines.at(-1)], expected: [1, 0, `CORPUS_OLDER_INSTALL: verify ownership of ${root} (receipt: ${receipt})`] });
  }
  assert.deepEqual(results.map(({ snapshot, actual }) => [snapshot, actual]), results.map(({ snapshot, expected }) => [snapshot, expected]));
}));

await test("logged setup closes its receipt and a logged check leaves that receipt unchanged", options, async context => withWindowsFixturePowerShell(async () => {
  const setup = await machine(context, host, seeded("install", "connect", "agents"), true);
  const command = () => runOutsideCommand({ platform: process.platform, environment: setup.environment, signal: new AbortController().signal },
    { tool: "fixture-probe", arguments: [], kind: "local" }, (_signal, record) => { record({ exitCode: 0, stderr: "" }); return Promise.resolve(); });
  assert.equal(await setup.run(["agents"], [setup.step("agents", "mcp", async () => { await command(); })], undefined,
    { isTTY: true, prompt: () => Promise.resolve("yes") }), 0, setup.lines.join("\n"));
  const path = receiptPath(setup.environment, process.platform)!;
  const before = await readFile(path, "utf8");
  assert.equal((JSON.parse(before.trim().split("\n").at(-1)!) as Record<string, unknown>).kind, "end");
  const fake = probe(true), runtime = fake.finalCheck.runtime();
  assert.equal(await setup.run(["check", "--machine-only"], undefined, undefined,
    { finalCheck: { runtime: () => ({ ...runtime, plane: async () => { await command(); return runtime.plane(); } }) } }), 0);
  assert.equal(await readFile(path, "utf8"), before);
}));

await test("CAI-3918 only a person's yes on an unchanged setup records check with its time, and the next setup run clears it", options, async context => withWindowsFixturePowerShell(async () => {
  const setup = await machine(context, host, seeded("install", "connect", "agents"), true);
  assert.equal(await setup.run(["check"], undefined, undefined, { finalCheck: probe(true).finalCheck, isTTY: true, prompt: () => Promise.resolve("yes") }), 0, setup.lines.join("\n"));
  assert.deepEqual([(await setup.parts() as Record<string, unknown>).check, setup.lines.at(-1)], [finished, "check: confirmed"]);
  assert.equal(await setup.run([], undefined, undefined, { isTTY: true, prompt: () => Promise.resolve("yes") }), 0, setup.lines.join("\n"));
  assert.deepEqual([await setup.parts(), setup.lines.slice(-5, -3)], [{ install: finished, connect: finished, agents: finished }, ["check: not run", "next: cairn setup check"]]);
  const rerun = JSON.stringify({ version: 1, parts: { install: { ...finished, finishedAt: "2026-11-12T05:00:00.000Z" }, connect: finished, agents: finished } });
  assert.equal(await setup.run(["check"], undefined, undefined, { finalCheck: probe(true).finalCheck, isTTY: true, prompt: () => writeFile(setup.path, rerun).then(() => "yes") }), 1);
  assert.deepEqual([(await setup.parts() as Record<string, unknown>).check, setup.lines.at(-1)], [undefined, "check: Setup ran during the check; run it again."]);
}));

await test("CAI-6740 unattended checks on a host that setup never set up take both names from the installed config", options, async context => withWindowsFixturePowerShell(async () => {
  const setup = await machine(context);
  const config = join(setup.environment.XDG_CONFIG_HOME, "cairn", "config.json");
  const run = async (argumentsList: readonly string[]) => {
    const fake = probe(true);
    // The harness always passes --answers, which check rejects, so these runs drop it.
    const exit = await runSetupCommand([...argumentsList], { docker: ABSENT_DOCKER, environment: setup.environment, platform: process.platform, windowsTokenRunner: standardUser,
      repositoryRoot: setup.environment.HOME, print: line => setup.lines.push(line), finalCheck: { ...fake.finalCheck, progress: false } });
    return [exit, fake.asked, setup.lines.at(-1)];
  };
  assert.deepEqual(await run(["check", "--machine-only"]), [1, [], `check: No installed host config at ${config}. Run cairn setup install first.`]);
  await setup.writePrivate(config, JSON.stringify(buildInstallConfig({ role: "member", nodeId: "member", uplinkUrl: host.destination.uplinkUrl, environment: setup.environment })));
  assert.deepEqual(await run(["check", "--machine", "member"]), [1, [], "check: Run this on the host."]);
  await rm(config);
  await setup.writePrivate(config, JSON.stringify(buildHostInstallConfig({ nodeId: "host", browserOrigin: `https://${host.cloudflare!.browserHostname}`, uplinkHostname: host.cloudflare!.uplinkHostname, tunnelName: "cairn-host",
    reviewResearchHostNodeId: "host", environment: setup.environment, repositoryRoot: setup.environment.HOME, nodeProgram: process.execPath, connectorLabel: "connector" })));
  const before = await setup.tree();
  assert.deepEqual(await run(["check", "--machine", "host"]), [0, ["host"], "check: host passed (codex)."], setup.lines.join("\n"));
  assert.deepEqual(await run(["check", "--machine-only"]), [0, [undefined], "Check output: /evidence.json"], setup.lines.join("\n"));
  assert.deepEqual(await setup.tree(), before);
}));

await test("a named check says on its pass line when Gemini tools were skipped", options, async context => withWindowsFixturePowerShell(async () => {
  const setup = await machine(context, host, seeded("install", "agents"), true);
  for (const [tools, text] of [["none-reported-yet", "tools not tried"], ["disabled", "tools not tried (switched off)"]] as const) {
    const fake = probe(true, "member", "gemini", tools);
    assert.equal(await setup.run(["check", "--machine", "member"], undefined, undefined, { finalCheck: fake.finalCheck }), 0);
    assert.equal(setup.lines.at(-1), `check: member passed (gemini: ${text}).`);
  }
}));

await test("a named check is unattended, names the machine and saves no confirmation", options, async context => withWindowsFixturePowerShell(async () => {
  const setup = await machine(context, host, seeded("install", "agents"), true), before = await setup.tree();
  for (const extra of [[], ["--machine-only"]]) {
    const written: string[] = [], fake = probe(true, "member");
    const finalCheck = { ...fake.finalCheck, progress: { isTerminal: false, write: (text: string) => { written.push(text); } }, clock: { now: () => 0, schedule: () => () => {} } };
    assert.equal(await setup.run(["check", "--machine", "member", ...extra], undefined, undefined, { finalCheck, isTTY: true, prompt: () => assert.fail("must not ask") }), 0, setup.lines.join("\n"));
    assert.deepEqual([fake.asked, setup.lines.at(-1), await setup.tree()], [["member"], "check: member passed (codex).", before]);
    const named = probe(true, "member"), build = "a".repeat(40);
    await setup.run(["check", "--machine", "member", "--expect-kinds", "codex", "--build", build, ...extra], undefined, undefined, { finalCheck: { ...named.finalCheck, progress: false } });
    assert.deepEqual(named.expected, [{ kinds: ["codex"], build }], setup.lines.join("\n"));
    assert.deepEqual(written.filter(text => text.startsWith("cairn:")),
      ["cairn: reading setup state (0s)\n", "cairn: checking plane agents (0s)\n", "cairn: saving check output (0s)\n"]);
  }
  for (const argumentsList of [["check", "--machine"], ["check", "--machine="], ["agents", "--machine", "member"]]) {
    const fake = probe(true);
    assert.equal(await setup.run(argumentsList, undefined, undefined, { finalCheck: fake.finalCheck }), 1);
    assert.equal(fake.runs(), 0);
    assert.match(setup.lines.at(-1)!, /--machine/u);
  }
}));

await test("CAI-3918 a refused, failed, declined or machine-only check starts no agent it cannot finish and changes no file", options, async context => withWindowsFixturePowerShell(async () => {
  for (const [argumentsList, record, ok, tty, exit, line, runs] of [
    [["check", "--machine-only"], seeded("install", "agents"), true, false, 0, "Check output: /evidence.json", 1],
    [["check", "--machine-only"], seeded("install", "agents"), false, false, 1, "Check output: /evidence.json", 1],
    [["check"], seeded("install", "connect", "agents"), true, true, 1, "check: not confirmed", 1],
    [["check"], seeded("install", "connect", "agents"), true, false, 1, "check: Run this in a terminal, or add --machine-only.", 0],
    [["check"], seeded("install", "agents"), true, true, 1, "check: Run cairn setup connect first.", 0],
    [["check"], undefined, true, true, 1, "check: Run cairn setup install first.", 0]] as const) {
    const setup = await machine(context, host, record, true), before = await setup.tree(), fake = probe(ok);
    assert.equal(await setup.run(argumentsList, undefined, undefined, { finalCheck: fake.finalCheck, isTTY: tty, prompt: () => Promise.resolve("no") }), exit, setup.lines.join("\n"));
    assert.deepEqual([setup.lines.at(-1), fake.runs(), await setup.tree()], [line, runs, before]);
    if (!ok) assert.ok(setup.lines.includes(`${SIGNED_OUT} (uncertain, check-failed)`), setup.lines.join("\n"));
  }
}));
