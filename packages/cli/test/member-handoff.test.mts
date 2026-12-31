import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { recordMoveOutcome, recordOpenMove } from "@cairn/contract/host-record";
import { endMoveByHand } from "@cairn/contract/program-run";
import { installMoveRefusal } from "../src/install-move-refusal.ts";
import { createLaunchdServiceManager, LAUNCHD_SYSTEM_PATH, resolveDarwinExecutable, tryTakeRunLock, type QualifiedDarwinConnector, type ServiceManager, type ToolRunner } from "@cairn/host-service";
import { digest, type InstallRecord } from "../src/host-install-record.ts";
import { handoffLaunchd } from "../src/member-handoff-launchd.ts";
import { handoffDeadline, prepareHandoffCa, probeMemberQualification, waitForHandoff } from "../src/member-handoff-readiness.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { readRunningInstall } from "@cairn/host-service";
import { adoptedMemberConfig, handoffAnswersIdentity, handoffSavedAnswers, runMemberHandoff, underHandoffLocks } from "../src/member-handoff.ts";
import type { CairnConfigInput } from "@cairn/contract/config";
import { prepareAdoptedMemberRecord } from "../src/adopted-member-record.ts";
import { effectiveMemberConfigText, parseEffectiveMemberConfigText, renderMemberConfig } from "../src/member-config-render.ts";
import { planMemberConfig } from "../src/member-install-config.ts";
import { resolveMemberContext } from "../src/install-member.ts";
import { memberFixture, memberRequest, memberVersionCliFixture } from "./member-install-fixture.mts";
import { runMemberInstall } from "./support/isolated-install-commands.mts";
import { memberHandoffPath } from "../src/member-handoff-guard.ts";
import { parseSetupAnswers, type SetupAnswers } from "../src/setup-answer-schema.ts";
import { resolveInstallLockPath, resolveMemberInstallPaths, resolveSetupAnswersPath, resolveSetupLockPath } from "@cairn/contract/install-config";
import { isDeepStrictEqual } from "node:util";
import { checkSetupMember, type SetupMemberRuntime } from "../src/setup-member-runtime.ts";
import { setupMemberSteps } from "../src/setup-member.ts";
import { setupAnswersStep } from "../src/setup-answers.ts";
import { createSetupHandoffs } from "../src/setup-handoffs.ts";
import { SYSTEM_TOOL_CLOCK } from "../src/herdr-signing/mac-tools.ts";
import type { MemberInstallRequest } from "../src/member-install-types.ts";

function handoffRequest(root: string): Parameters<typeof runMemberHandoff>[0] {
  return { environment: { HOME: root }, repositoryRoot: root, preservedPaths: [], print: () => assert.fail("unexpected progress"),
    qualification: { connector: { label: "legacy", programArguments: ["/fixture"] }, herdr: { label: "herdr", programArguments: ["/fixture"] },
      configPath: join(root, "config"), sockets: ["/feed", "/client"], managedLabels: ["managed", "managed-herdr"], hostPaths: [] },
    answers: { version: 1, role: "member", nodeId: "member", agents: ["claude", "codex"], gatewayKinds: [],
      destination: { hostNodeId: "host", uplinkUrl: "wss://127.0.0.1:8422/connector", reviewResearchHost: "host", modelGatewayMachine: "host" } } };
}

const reply = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });

async function fixture() {
  return { root: await mkdtemp(join(tmpdir(), "cairn-handoff-")) };
}

void test("handoff on an unqualified platform refuses before opening a lock", async () => {
  const state = await fixture();
  try {
    await assert.rejects(runMemberHandoff({ ...handoffRequest(state.root), platform: "linux" }), /requires macOS/u);
    await assert.rejects(readFile(join(state.root, ".local/state/cairn/setup-lock.db")), { code: "ENOENT" });
  } finally { await rm(state.root, { recursive: true, force: true }); }
});

void test("a handoff looks at the move under both locks and runs only while none is open", async (context) => {
  const { root } = await fixture();
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const setup = resolveSetupLockPath(environment), install = resolveInstallLockPath(environment);
  const isBusy = async (path: string) => { const attempt = await tryTakeRunLock(path); if (attempt.kind === "held") attempt.lock.release(); return attempt.kind === "busy"; };
  const handoff = () => underHandoffLocks(environment, install, () => Promise.all([setup, install].map(isBusy)));
  assert.deepEqual(await handoff(), [true, true]);
  const move = await recordOpenMove({ role: "gateways", machine: "studio", previousMachine: "desk", by: "operator", how: "button" }, environment);
  await assert.rejects(handoff(), { message: `Gateways are moving to studio. ${endMoveByHand(environment)}` });
  const attempt = await tryTakeRunLock(install);
  assert.ok(attempt.kind === "held", "the refused handoff gave its locks back");
  attempt.lock.release();
  await assert.rejects(installMoveRefusal(environment, attempt.lock, install), { message: "Install lock is not held" });
  await recordMoveOutcome(move, "went-back", environment);
  assert.deepEqual(await handoff(), [true, true]);
});

void test("launchd handoff waits for the qualified legacy birth and checks the staged definition", { skip: process.platform === "win32" }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-job-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const job = { label: "legacy", plistPath: join(root, "legacy.plist"), plistDigest: digest("legacy"),
    pid: 42, birth: "darwin:100:2", startedAt: "1970-01-01T00:01:40.000002Z", program: process.execPath };
  const saved: QualifiedDarwinConnector = { status: "qualified", uid: 501, domain: "gui/501", configPath: join(root, "config"),
    connector: job, herdr: job, sockets: ["/feed", "/client"].map(path => ({ path, device: "0", inode: "1" })) };
  await writeFile(job.plistPath, "legacy", { mode: 0o600 });
  const staged = join(root, "managed.plist");
  await writeFile(staged, "foreign", { mode: 0o600 });
  let birth = 2, started = false;
  const run: ToolRunner = (_program, args) => {
    if (args[0] === "print") return Promise.resolve({ exitCode: 113, stdout: "", stderr: "Could not find service" });
    if (args[0] === "print-disabled") return Promise.resolve(reply('disabled services = {\n "legacy" => disabled\n}\n'));
    assert.equal(args[0], "bootstrap");
    started = true;
    return Promise.resolve(reply(""));
  };
  const manager = createLaunchdServiceManager({ platform: "darwin", agentsDirectory: root, userId: 501, runTool: run });
  const service = handoffLaunchd(saved, "managed", manager, () => Promise.resolve(undefined), {}, digest("managed"), undefined,
    run, () => Promise.resolve(reply(`2 42 501 100 ${birth}\n${process.execPath}\n`)));
  const expired = handoffLaunchd(saved, "managed", manager, () => Promise.resolve(undefined), { signal: AbortSignal.abort() }, digest("managed"), undefined,
    run, () => Promise.resolve(reply(`2 42 501 100 ${birth}\n${process.execPath}\n`)));
  await assert.rejects(expired.stopLegacy(), /time limit/u);
  assert.equal(await service.legacyGone(), false);
  birth += 1;
  assert.equal(await service.legacyGone(), true);
  await assert.rejects(service.startManaged(), /Managed job changed/u);
  assert.equal(started, false);
  await writeFile(staged, "managed");
  await assert.rejects(expired.startManaged(), /time limit/u);
  assert.equal(started, false);
  await service.startManaged();
  assert.equal(started, true);
});

void test("a stalled qualification socket is retried, then closed at the deadline with progress", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening", { signal: context.signal });
  context.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const timers: Array<() => void> = [];
  let now = 0;
  const output: string[] = [];
  const clock = { now: () => now, schedule(callback: () => void) { timers.push(callback); return () => undefined; }, wait: () => Promise.resolve() };
  const accept = async () => {
    const [socket] = await once(server, "connection", { signal: context.signal }) as [Socket];
    context.after(() => { socket.destroy(); });
    socket.resume();
    return socket;
  };
  const first = accept();
  const result = waitForHandoff(signal => probeMemberQualification(`wss://127.0.0.1:${address.port}/connector`,
    { nodeId: "fixture", secret: "fixture-secret" }, undefined, signal).then(() => true, () => false),
  "Waiting for the managed connector", "Managed connector readiness unconfirmed.", { elapsed: true, progress: { isTerminal: false, write: line => output.push(line) } }, clock);
  await first;
  const retried = accept();
  timers[1]!();
  const closed = once(await retried, "close", { signal: context.signal });
  now = 3_000;
  timers[0]!();
  await assert.rejects(result, /readiness unconfirmed/u);
  await closed;
  assert.deepEqual(output, ["cairn: Waiting for the managed connector (0s)\n", "cairn: Waiting for the managed connector (3s)\n"]);
});

void test("handoff seeds a missing Claude CA and keeps a runtime rotation", { skip: process.platform === "win32" }, async () => {
  const state = await fixture();
  try {
    const path = join(state.root, "gateway", "ca");
    const bundle = await readFile(new URL("./fixtures/gateway-ca.pem", import.meta.url), "utf8");
    const newer = await readFile(new URL("./fixtures/gateway-ca-b.pem", import.meta.url), "utf8");
    const gateway = { gatewayNodeId: "host", claudeCa: bundle };
    await prepareHandoffCa(state.root, path, gateway);
    assert.match(await readFile(path, "utf8"), /^# cairn-gateway-node: host\n/u);
    await writeFile(path, "# cairn-gateway-node: host\n" + newer);
    await prepareHandoffCa(state.root, path, gateway);
    assert.equal(await readFile(path, "utf8"), "# cairn-gateway-node: host\n" + newer);
  } finally { await rm(state.root, { recursive: true, force: true }); }
});

void test("handoff refuses without a qualified receipt before any staging", { skip: process.platform !== "darwin" }, async (context) => {
  const state = await fixture();
  context.after(() => rm(state.root, { recursive: true, force: true }));
  await writeFile(join(state.root, ".nvmrc"), "1.0.0\n");
  await assert.rejects(runMemberHandoff(handoffRequest(state.root)), /pinned Node/u);
  await writeFile(join(state.root, ".nvmrc"), process.versions.node + "\n");
  await assert.rejects(runMemberHandoff(handoffRequest(state.root)), /readable install receipt/u);
  await assert.rejects(readFile(memberHandoffPath({ HOME: state.root })), { code: "ENOENT" });
});

void test("an unsafe install record does not block recovery from the journal", { skip: process.platform !== "darwin" }, async (context) => {
  const state = await fixture();
  context.after(() => rm(state.root, { recursive: true, force: true }));
  const paths = resolveMemberInstallPaths({ HOME: state.root }, "member");
  await mkdir(dirname(paths.recordPath), { recursive: true, mode: 0o700 });
  await writeFile(paths.recordPath, "{}", { mode: 0o644 });
  await writeFile(memberHandoffPath({ HOME: state.root }), "{}");
  await assert.rejects(runMemberHandoff(handoffRequest(state.root)), /Invalid handoff journal/u);
});

void test("setup connector handoff recovery refuses after a move checks the locks", { skip: process.platform !== "darwin" }, async (context) => {
  const { root } = await fixture();
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const journal = memberHandoffPath(environment);
  await mkdir(dirname(journal), { recursive: true, mode: 0o700 });
  await writeFile(journal, "{}");
  await recordOpenMove({ role: "gateways", machine: "next", previousMachine: "old", by: "operator", how: "button" }, environment);
  assert.equal(await readRunningInstall(environment), undefined);
  await assert.rejects(runMemberHandoff(handoffRequest(root)), /Gateways are moving to next/u);
  assert.equal(await readFile(journal, "utf8"), "{}");
  assert.equal(await readRunningInstall(environment), undefined);
});

void test("a journal without its copy path refuses instead of crashing", { skip: process.platform !== "darwin" }, async (context) => {
  const state = await fixture();
  context.after(() => rm(state.root, { recursive: true, force: true }));
  const paths = resolveMemberInstallPaths({ HOME: state.root }, "member");
  const job = (label: string) => ({ label, pid: 42, birth: "darwin:1:1", plistPath: join(state.root, label + ".plist") });
  const evidence = { status: "qualified", uid: process.getuid!(), domain: `gui/${String(process.getuid!())}`, configPath: paths.configPath,
    connector: job("legacy"), herdr: job("herdr") };
  const files = Array.from({ length: 7 }, (_, index) => ({ path: join(state.root, `file-${String(index)}`) }));
  await mkdir(dirname(paths.lockPath), { recursive: true, mode: 0o700 });
  await writeFile(memberHandoffPath({ HOME: state.root }), JSON.stringify({ id: "00000000-0000-0000-0000-000000000000", phase: "staging", files,
    service: { evidence, stateRoot: join(paths.cairnState, "connector"), route: { source: "/legacy" } } }));
  await assert.rejects(runMemberHandoff(handoffRequest(state.root)), /^Error: Invalid handoff copy path\.$/u);
});

void test("rollback treats a stale owner record whose PID now belongs to another process as gone", { skip: process.platform !== "darwin" }, async () => {
  const stale = { pid: process.pid, entrypoint: "/fixture/connector.js", ownerId: "stale", cwd: "/", startTime: "Thu Jan  1 00:00:00 1970" };
  const manager = { inspect: () => Promise.resolve({ status: "absent" }) };
  const job = { label: "legacy", plistPath: "/fixture/legacy.plist", plistDigest: "", pid: 42, birth: "darwin:100:2", startedAt: "", program: "/fixture" };
  const saved = { uid: 501, domain: "gui/501", connector: job, herdr: job } as unknown as QualifiedDarwinConnector;
  const clock = { now: () => 0, schedule: () => () => undefined, wait(): Promise<void> { assert.fail("waited on a stale owner record"); } };
  await handoffLaunchd(saved, "managed", manager as never, () => Promise.resolve(stale), {}, undefined, undefined, undefined, undefined, clock).stopManaged(true);
});

void test("rollback requalifies a Herdr that restarted with a new process and socket", { skip: process.platform !== "darwin" }, async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-herdr-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const uid = process.getuid!();
  const program = await resolveDarwinExecutable(process.execPath);
  const plistPath = join(root, "herdr.plist");
  assert.ok(program);
  const programArguments = [program, "server"];
  const definition = JSON.stringify({ Label: "herdr", ProgramArguments: programArguments });
  await writeFile(plistPath, definition, { mode: 0o600 });
  const socketPath = join(root, "herdr.sock");
  const server = createServer().listen(socketPath);
  await once(server, "listening", { signal: context.signal });
  context.after(() => { server.close(); });
  const herdr = { label: "herdr", plistPath, plistDigest: digest(definition), pid: 42, birth: "darwin:100:2", startedAt: "1970-01-01T00:01:40.000002Z", program };
  const saved = { status: "qualified", uid, domain: `gui/${uid}`, configPath: join(root, "config"), connector: { ...herdr, label: "legacy" }, herdr,
    sockets: [{ path: socketPath, device: "0", inode: "1" }] } as unknown as QualifiedDarwinConnector;
  const manager = { inspect: () => Promise.resolve({ status: "present", loaded: true, running: true, pid: 77, definitions: [{ path: plistPath }], loadedProgram: program }) };
  const runner: ToolRunner = async (executable, args, signal?: AbortSignal) => {
    assert.equal(executable, "/usr/bin/ruby");
    assert.equal(signal, undefined);
    if (!args.includes("-rsocket")) return reply(`2 77 ${uid} 100 9\n${program}\n`);
    const entry = await lstat(socketPath, { bigint: true });
    return reply(`77 ${uid} ${entry.dev} ${entry.ino}\n`);
  };
  const service = handoffLaunchd(saved, "managed", manager as never, () => Promise.resolve(undefined), {}, undefined, undefined, runner, runner);
  await assert.rejects(service.verifyHerdr());
  await service.verifyHerdr(true);
});

void test("rollback reads the legacy host route back after restarting the legacy job", { skip: process.platform === "win32" }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-route-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const job = { label: "legacy", plistPath: join(root, "legacy.plist"), plistDigest: digest("legacy"),
    pid: 42, birth: "darwin:100:2", startedAt: "1970-01-01T00:01:40.000002Z", program: process.execPath };
  await writeFile(job.plistPath, "legacy", { mode: 0o600 });
  const saved = { status: "qualified", uid: 501, domain: "gui/501", configPath: join(root, "config"), connector: job, herdr: job, sockets: [] } as unknown as QualifiedDarwinConnector;
  let loaded = false, running = false, disabled = true;
  const calls: string[] = [];
  const manager = { inspect: () => Promise.resolve({ status: "present", loaded, running, ...(running ? { pid: 99 } : {}), definitions: [{ path: job.plistPath }] }) };
  const run: ToolRunner = (_program, args) => {
    if (args[0] === "print-disabled") return Promise.resolve(reply(`disabled services = {\n "legacy" => ${disabled ? "disabled" : "enabled"}\n}\n`));
    calls.push(args[0]!);
    if (args[0] === "enable") disabled = false;
    if (args[0] === "bootstrap") loaded = true;
    if (args[0] === "kickstart") running = loaded;
    return Promise.resolve(reply(""));
  };
  const output: string[] = [];
  const progress = { elapsed: true, progress: { isTerminal: false, write: (line: string) => output.push(line) } };
  const clock = { now: () => 0, schedule: () => () => undefined, wait: () => Promise.reject(Error("the legacy job never started")) };
  const restore = (verifyRoute: () => Promise<void>) => handoffLaunchd(saved, "managed", manager as never, () => Promise.resolve(undefined), progress, undefined,
    verifyRoute, run, () => Promise.resolve(reply("5 42 501 100 2\n")), clock).restoreLegacy(() => Promise.resolve());
  let routeChecks = 0;
  await restore(() => { assert.equal(loaded, true); routeChecks += 1; return Promise.resolve(); });
  assert.deepEqual(calls, ["enable", "bootstrap", "kickstart"]);
  assert.equal(routeChecks, 1);
  assert.deepEqual(output.map(line => line.replace(/\(\d+s\)/u, "(elapsed)")),
    ["cairn: Waiting for legacy connector exit (elapsed)\n", "cairn: Restarting the legacy connector (elapsed)\n"]);
  loaded = false; running = false; disabled = true;
  await assert.rejects(restore(() => Promise.reject(Error("Legacy host route unconfirmed."))), /route unconfirmed/u);
});

void test("the shared handoff deadline refuses a later wait with progress shown", async () => {
  const timers: Array<() => void> = [];
  const clock = { now: () => 0, schedule(callback: () => void) { timers.push(callback); return () => undefined; },
    wait(): Promise<void> { assert.fail("waited past the shared deadline"); } };
  const deadline = handoffDeadline(clock);
  const output: string[] = [];
  const progress = { elapsed: true, signal: deadline.signal, progress: { isTerminal: false, write: (line: string) => output.push(line) } };
  await waitForHandoff(() => Promise.resolve(true), "Waiting for legacy connector exit", "The legacy connector still runs.", progress, clock);
  timers[0]!();
  await assert.rejects(waitForHandoff(() => Promise.resolve(false), "Waiting for the managed connector", "Managed connector readiness unconfirmed.", progress, clock),
    /readiness unconfirmed/u);
  assert.deepEqual(output, ["cairn: Waiting for legacy connector exit (0s)\n", "cairn: Waiting for the managed connector (0s)\n"]);
});

void test("the handoff saves no scheduled review repository, keeps the legacy config value and ignores the field in saved answers", { skip: process.platform === "win32" }, async (context) => {
  const fixture = await memberFixture("darwin", "/tmp");
  context.after(() => fixture.close());
  fixture.control.admission = { kind: "admitted", nodeId: "member-node", canonicalCorpusNodeId: "host-node" };
  assert.equal((await runMemberInstall({ ...memberRequest, scheduledReviewRepository: "tester/legacy-runtime" }, fixture.context)).status, "written");
  const legacy = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as CairnConfigInput;
  const resolved = resolveMemberContext(fixture.context);
  const gateway = { kind: "client" as const, relayUrl: "wss://localhost:18443", gatewayNodeId: "host-node", balancers: ["codex" as const] };
  const config = adoptedMemberConfig(structuredClone(legacy), fixture.paths, resolved.repositoryRoot, resolved.nodeProgram!, gateway, "host-node");
  assert.equal(config.connector?.scheduledReviewRepository, "tester/legacy-runtime");
  const answers = handoffRequest(fixture.root).answers;
  const withRepository = parseSetupAnswers({ ...answers, scheduledReviewRepository: "Tester/Review-Runtime" });
  assert.equal(Object.hasOwn(handoffSavedAnswers(withRepository), "scheduledReviewRepository"), false);
  assert.deepEqual(handoffSavedAnswers(withRepository), parseSetupAnswers(answers));
  // Answers a later plain setup saved with the field must not read as changed answers.
  assert.equal(isDeepStrictEqual(handoffAnswersIdentity(withRepository), handoffAnswersIdentity(parseSetupAnswers(answers))), true);
});

void test("a just-adopted member plans the same config and digest the handoff wrote", { skip: process.platform === "win32" }, async (context) => {
  const fixture = await memberFixture("darwin", "/tmp");
  context.after(() => fixture.close());
  fixture.control.admission = { kind: "admitted", nodeId: "member-node", canonicalCorpusNodeId: "host-node" };
  assert.equal((await runMemberInstall(memberRequest, fixture.context)).status, "written");
  const { configPath, recordPath } = fixture.paths;
  const legacy = JSON.parse(await readFile(configPath, "utf8")) as CairnConfigInput;
  delete legacy.connector!.allowBypass;
  const resolved = resolveMemberContext(fixture.context);
  const gateway = { kind: "client" as const, relayUrl: "wss://localhost:18443", gatewayNodeId: "host-node", balancers: ["codex" as const] };
  const answers = parseSetupAnswers({ ...handoffRequest(fixture.root).answers, gatewayClientPorts: { codex: 23455 } });
  assert.equal(answers.role, "member");
  const config = adoptedMemberConfig(structuredClone(legacy), fixture.paths, resolved.repositoryRoot, resolved.nodeProgram!, gateway, "host-node", answers.gatewayClientPorts);
  assert.equal(config.connector?.modelGateway?.codex?.port, 23455);
  const job = (label: string, program: string) => ({ label, plistPath: `/fixture/${label}.plist`, plistDigest: "0".repeat(64), program, pid: 4416, birth: "darwin:1:1", startedAt: "2026-11-25T00:00:00Z" });
  const sockets = [legacy.daemon.stateFeedUrl, legacy.connector!.daemon.clientSocketUrl].map((url, index) => ({ path: decodeURIComponent(new URL(url).pathname), device: "1", inode: String(index) }));
  const { uplinkUrl, reviewResearchHost } = memberRequest as Required<typeof memberRequest>;
  const agents = await memberVersionCliFixture(fixture.root, true);
  fixture.launchctl.control.resolveCli = agents.resolveCli;
  const planAdoption = (kinds = answers.agents) => prepareAdoptedMemberRecord({ paths: fixture.paths, context: { ...resolved, nodeProgram: join(agents.real.codex, "node") }, manager: fixture.launchctl.manager, config, preservedPaths: [],
    answers: { ...answers, agents: kinds, nodeId: "member-node", destination: { hostNodeId: "host-node", uplinkUrl, reviewResearchHost, modelGatewayMachine: "host-node" } },
    evidence: { connector: job("legacy.connector", resolved.nodeProgram!), herdr: job("legacy.herdr", "/opt/herdr"), sockets },
    receiptPath: "/fixture/install-receipt.jsonl", sourceCredentialPath: "/fixture/legacy-credential.json" });
  const { record, spec, definition, answers: savedAnswers } = await planAdoption();
  assert.deepEqual(savedAnswers.gatewayClientPorts, { codex: 23455 });
  const written = renderMemberConfig(config, JSON.stringify(legacy), configPath);
  await writeFile(configPath, written);
  await writeFile(recordPath, JSON.stringify(record), { mode: 0o600 });
  const problems: string[] = [];
  const plan = await planMemberConfig({ role: "member", nodeId: "member-node", uplinkUrl, reviewResearchHost, overwrite: false }, resolved, problems, { resolvePrograms: false });
  const planned = effectiveMemberConfigText(plan!.config, configPath);
  assert.deepEqual([problems, parseEffectiveMemberConfigText(written, configPath), record.memberApplication?.configDigest], [[], planned, digest(planned)]);
  const path = /<key>PATH<\/key><string>([^<]+)<\/string>/u.exec(definition.text)?.[1]?.split(":") ?? [];
  assert.deepEqual(path, [agents.shims, agents.real.claude, agents.real.codex, ...LAUNCHD_SYSTEM_PATH]);
  for (const agent of ["claude", "codex"]) assert.equal(await readFile(join(fixture.paths.home, `${agent}-version-read`), "utf8"), `${path.slice(1).join(":")}\n`);

  const before = await readFile(recordPath);
  fixture.launchctl.calls.length = 0;
  const claude = join(agents.real.claude, "claude");
  const claudeScript = await readFile(claude);
  await rm(claude);
  await assert.rejects(planAdoption(), /member-agent-version-unreadable: claude \(not-installed\)/u);
  assert.deepEqual(fixture.launchctl.calls, []);
  assert.deepEqual(await readFile(recordPath), before);
  await writeFile(claude, claudeScript, { mode: 0o700 });
  const withGemini = await planAdoption(["claude", "codex", "gemini"]);
  assert.deepEqual([withGemini.record.agentKinds, withGemini.answers.agents], [["claude", "codex"], ["claude", "codex", "gemini"]]);
  await assertAdoptedAntigravityApply(context, fixture, record, spec);
});

async function assertAdoptedAntigravityApply(context: import("node:test").TestContext,
  fixture: Awaited<ReturnType<typeof memberFixture>>, record: InstallRecord, spec: Parameters<ServiceManager["register"]>[0]): Promise<void> {
  const base = fixture.launchctl.manager;
  const herdr = { kind: "launchd", label: "cairn.herdr" } as const;
  assert.equal((await base.remove(herdr)).outcome, "removed");
  assert.equal((await base.remove(spec.target)).outcome, "removed");
  fixture.launchctl.control.proveAntigravity = true;
  assert.equal((await base.register(spec)).outcome, "registered");

  const program = await realpath(process.execPath);
  const pid = 4416;
  const uid = process.getuid!();
  const metadata = record.member!;
  const oldHerdr = metadata.externalHerdr!;
  const priorConnector = metadata.retainedAdmission!.legacyConnector;
  const externalPlist = join(fixture.root, "external-herdr.plist");
  const externalDefinition = JSON.stringify([program, "server"]);
  await writeFile(externalPlist, externalDefinition, { mode: 0o600 });
  record.member = { ...metadata, externalHerdr: { ...oldHerdr, programPath: program, plistPath: externalPlist, definitionDigest: digest(externalDefinition) } };
  for (const socket of oldHerdr.sockets) {
    const path = decodeURIComponent(new URL(socket.url).pathname);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const server = createServer().listen(path);
    context.after(() => { server.close(); });
    await once(server, "listening", { signal: context.signal });
  }
  let pairReadsBeforeSwap = 0;
  let swapAfterPlanning: (() => Promise<void>) | undefined;
  const manager: ServiceManager = { ...base, inspect: async (target, detail) => {
    if (target.kind === "launchd" && target.label === oldHerdr.label) return Promise.resolve({
      status: "present", name: oldHerdr.label, loaded: true, running: true, pid, loadedProgram: program,
      definitions: [{ path: externalPlist, text: externalDefinition }],
    });
    if (target.kind === "launchd" && target.label === priorConnector.label) return Promise.resolve({
      status: "present", name: priorConnector.label, loaded: false, running: false,
      definitions: [{ path: priorConnector.plistPath, text: "retired" }],
    });
    const state = await base.inspect(target, detail);
    if (detail?.antigravity !== undefined && swapAfterPlanning !== undefined && --pairReadsBeforeSwap === 0) {
      const swap = swapAfterPlanning;
      swapAfterPlanning = undefined;
      await swap?.();
    }
    return state;
  } };
  const observeExternal: ToolRunner = async (_tool, args) => {
    if (!args.includes("-rsocket")) return reply(`2 ${pid} ${uid} 100 9\n${program}\n`);
    const info = await lstat(args.at(-1)!, { bigint: true });
    return reply(`${pid} ${uid} ${info.dev} ${info.ino}\n`);
  };
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  const paths = { binary: join(fixture.root, "agy"), launcher: join(fixture.root, "agy-launcher") };
  for (const path of Object.values(paths)) await writeFile(path, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  fixture.launchctl.calls.length = 0;
  const installContext = {
    ...fixture.context, member: { ...fixture.context.member, manager, runTool: observeExternal,
      runHerdrPlist: () => Promise.resolve(reply(externalDefinition)), resolveCli: command =>
        command === "agy" || command === "agy-launcher"
          ? Promise.resolve({ found: true, command, directory: fixture.root, executable: join(fixture.root, command) })
          : (fixture.launchctl.control.resolveCli ?? fixture.context.member!.resolveCli!)(command) },
  } satisfies Parameters<typeof runMemberInstall>[1];
  const outcome = await runMemberInstall(memberRequest, installContext);
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  const saved = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  assert.deepEqual(saved.antigravityPaths, paths);
  assert.deepEqual(Object.keys(saved.services), ["cairn.connector"]);
  assert.ok(fixture.output.includes("Antigravity registered for the connector only (external Herdr)."));
  assert.equal(fixture.launchctl.calls.filter(([, verb]) => verb === "bootstrap").length, 1);
  assert.equal(await readFile(externalPlist, "utf8"), externalDefinition);
  await context.test("refused retained admit line omits Antigravity registration notice", async () => {
    fixture.output.length = 0;
    const refused = await runMemberInstall({ ...memberRequest, printAdmitLine: true }, installContext);
    assert.equal(refused.status, "refused");
    assert.ok(!fixture.output.some(line => line.includes("Antigravity registered")));
  });
  await context.test("settled retained member refuses an executable swapped after rendering", async () => {
    const replacement = join(fixture.root, "replacement");
    await writeFile(replacement, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    pairReadsBeforeSwap = 2;
    swapAfterPlanning = () => rename(replacement, paths.binary);
    fixture.output.length = 0;
    const retry = await runMemberInstall(memberRequest, installContext);
    assert.equal(swapAfterPlanning, undefined);
    assert.equal(retry.status, "refused", JSON.stringify(retry));
    assert.match(retry.reason, /Antigravity paths changed/u);
    assert.equal(fixture.launchctl.calls.filter(([, verb]) => verb === "bootstrap").length, 1);
    assert.deepEqual(JSON.parse(await readFile(fixture.paths.recordPath, "utf8")), saved);
  });
  await assertLaterScheduledReviewSetup(context, fixture, installContext);
}

/** Later plain setup runs on the adopted member: check, install, check through the real member install. */
async function assertLaterScheduledReviewSetup(context: import("node:test").TestContext, fixture: Awaited<ReturnType<typeof memberFixture>>,
  installContext: Parameters<typeof runMemberInstall>[1]): Promise<void> {
  const signal = new AbortController().signal;
  const handoffs = createSetupHandoffs({ clock: SYSTEM_TOOL_CLOCK, signal, print: () => undefined, mode: "answers", isTTY: false });
  const adoptedAnswers: SetupAnswers = parseSetupAnswers({ version: 1, role: "member", nodeId: memberRequest.nodeId, agents: ["claude", "codex"], gatewayKinds: [],
    destination: { hostNodeId: "host-node", uplinkUrl: memberRequest.uplinkUrl, reviewResearchHost: memberRequest.reviewResearchHost, modelGatewayMachine: null } });
  const savedPath = resolveSetupAnswersPath(installContext.environment);
  await mkdir(dirname(savedPath), { recursive: true, mode: 0o700 });
  await writeFile(savedPath, `${JSON.stringify(handoffSavedAnswers(adoptedAnswers), null, 2)}\n`, { mode: 0o600 });
  const setup = (answers: SetupAnswers) => ({ ...installContext, answers });
  const memberSteps = (adopted = false) => {
    const requests: MemberInstallRequest[] = [];
    const notices: string[] = [];
    const runtime = { check: (request: MemberInstallRequest, incoming: AbortSignal) => { requests.push(request); return checkSetupMember(request, installContext, incoming); },
      install: (request: MemberInstallRequest) => runMemberInstall(request, installContext) } as unknown as SetupMemberRuntime;
    const install = setupMemberSteps({ print: line => notices.push(line), adopted, runtime: () => runtime }).find(step => step.id === "member-install")!;
    return { install, requests, notices: () => notices.filter(line => line.startsWith("Scheduled reviews")) };
  };
  const plainRerun = async (answers: SetupAnswers, previous: SetupAnswers) => {
    const step = setupAnswersStep(answers, previous);
    assert.equal((await step.check(setup(answers), signal)).state, "absent");
    await step.action(setup(answers), handoffs, signal);
    const member = memberSteps();
    assert.equal((await member.install.check(setup(answers), signal)).state, "absent");
    await member.install.action(setup(answers), handoffs, signal);
    assert.equal((await member.install.check(setup(answers), signal)).state, "done-and-ours");
    return member;
  };
  const installed = async () => (JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as CairnConfigInput).connector?.scheduledReviewRepository;
  const savedRepository = async () => (JSON.parse(await readFile(savedPath, "utf8")) as SetupAnswers).scheduledReviewRepository;
  const typed = parseSetupAnswers({ ...adoptedAnswers, scheduledReviewRepository: "Tester/Review-Runtime" });
  await context.test("a later plain setup writes the typed scheduled review repository to the adopted member", async () => {
    const helper = join(fixture.paths.home, ".claude", "bin", "install-models-env.mts");
    const spawned = join(fixture.paths.home, "registry-helper-spawned");
    const saved = await readFile(fixture.paths.recordPath, "utf8");
    const adoptedRecord = JSON.parse(saved) as InstallRecord;
    delete adoptedRecord.modelRegistry;
    await writeFile(fixture.paths.recordPath, JSON.stringify(adoptedRecord));
    await mkdir(dirname(helper), { recursive: true });
    await writeFile(helper, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(spawned)}, "ran");`);
    try {
      for (const adopted of [true, false]) {
        const { install } = memberSteps(adopted);
        assert.equal((await install.check(setup(adoptedAnswers), signal)).state, "done-and-ours");
        await install.action(setup(adoptedAnswers), handoffs, signal);
      }
      assert.equal(Object.hasOwn(JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord, "modelRegistry"), false);
      await assert.rejects(lstat(spawned), { code: "ENOENT" });
    } finally {
      await rm(helper);
      await writeFile(fixture.paths.recordPath, saved);
    }
    const before = memberSteps();
    assert.equal((await before.install.check(setup(adoptedAnswers), signal)).state, "done-and-ours");
    assert.deepEqual(before.notices(), ["Scheduled reviews not set up."]);
    const member = await plainRerun(typed, adoptedAnswers);
    assert.equal(member.requests.at(-1)?.scheduledReviewRepository, "tester/review-runtime");
    assert.deepEqual([await installed(), await savedRepository()], ["tester/review-runtime", "tester/review-runtime"]);
    assert.deepEqual(member.notices(), []);
  });
  await context.test("a later plain setup with a different scheduled review repository refuses and changes no file", async () => {
    const changed = parseSetupAnswers({ ...adoptedAnswers, scheduledReviewRepository: "tester/other-runtime" });
    const files = [fixture.paths.configPath, savedPath];
    const before = await Promise.all(files.map(file => readFile(file)));
    const refusal = await setupAnswersStep(changed, typed).check(setup(changed), signal);
    assert.ok("reason" in refusal && refusal.reason.startsWith("Scheduled review repository cannot change after installation."), JSON.stringify(refusal));
    await assert.rejects(setupAnswersStep(changed, typed).action(setup(changed), handoffs, signal), { message: "Scheduled review repository cannot change after installation." });
    const member = memberSteps();
    assert.notEqual((await member.install.check(setup(changed), signal)).state, "done-and-ours");
    assert.equal((await runMemberInstall(member.requests.at(-1)!, installContext)).status, "refused");
    assert.notEqual((await member.install.check(setup(changed), signal)).state, "done-and-ours");
    assert.deepEqual(await Promise.all(files.map(file => readFile(file))), before);
  });
  await context.test("a later plain setup that changes an unrelated answer keeps a hand-set scheduled review repository", async () => {
    assert.equal((await runMemberInstall({ ...memberRequest, overwrite: true, scheduledReviewRepository: "tester/hand-set" }, installContext)).status, "written");
    await writeFile(savedPath, `${JSON.stringify(adoptedAnswers, null, 2)}\n`, { mode: 0o600 });
    const unrelated = parseSetupAnswers({ ...adoptedAnswers, destination: { ...adoptedAnswers.destination, reviewDataHost: "host-node" } });
    const member = await plainRerun(unrelated, adoptedAnswers);
    assert.equal(Object.hasOwn(member.requests.at(-1)!, "scheduledReviewRepository"), false);
    assert.equal(await installed(), "tester/hand-set");
    assert.equal((JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as CairnConfigInput).reviewHistory?.dataHostNodeId, "host-node");
  });
}
