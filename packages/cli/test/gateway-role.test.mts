import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { configSchema } from "@cairn/contract/config";
import { nodeConfigWriteOperations, readConfigFileSnapshot } from "@cairn/contract/config-writer";
import { MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { recordFirstHost, recordLostMove, recordMoveOutcome, recordOpenMove } from "@cairn/contract/host-record";
import { resolveHostInstallPaths, resolveSetupAnswersPath, resolveSetupLockPath } from "@cairn/contract/install-config";
import { followEndedMove, openProgramRun, removeProgramRun, ROLE_MOVE_RUN, saveProgramRun } from "@cairn/contract/program-run";
import { gatewayRestartPath, readGatewayRestartFile } from "@cairn/contract/host-move";
import { GATEWAY_RESTART_SERVICE_NAME, roleMoveServiceSpec, roleMoveServiceTarget, tryTakeRunLock } from "@cairn/host-service";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { fakeContainerId, fakeDocker } from "./support/uninstall-fixture.mts";
import { prepareGatewayMachine } from "../src/gateway-move-prepare.ts";
import { gatewayClientPorts } from "../src/fleet-model-gateway.ts";
import type { InstallRecord } from "../src/install-shared-types.ts";
import { recordedGateway, removeGateway } from "../src/uninstall-gateway.ts";
import { prepareHostFixture } from "./host-install-fixture.mts";
import * as roleFiles from "../src/gateway-role-files.ts";
import { planGatewayRoleChange, RoleRefusal, type GatewayRolePlan, type GatewayRoleRequest, type NewGatewayMachine } from "../src/gateway-role-files.ts";
import { gatewayMoveRoleStep } from "../src/gateway-move-role-step.ts";
import { memberHandoffPath } from "../src/member-handoff-guard.ts";
import { runRoleMoveCommand } from "../src/role-move-command.ts";
import { fleetModeRecordPath } from "@cairn/sidecar/registry-install";
import { resolveMemberContext } from "../src/install-member.ts";
import { planMemberServices } from "../src/member-install-services.ts";
import { restartGatewayRoleServices } from "../src/gateway-role-restart.ts";
import { runInstall, runMemberInstall } from "./support/isolated-install-commands.mts";
import { agentDesk, memberFixture, memberRequest, SteppedAdmissionClock } from "./member-install-fixture.mts";

const skip = { skip: process.platform === "win32" ? "the member fixture's launchd files are read as bytes" : false };
const CA = await readFile(new URL("./fixtures/gateway-ca.pem", import.meta.url), "utf8");
const RELAY_URL = "wss://127.0.0.1";
const ID = (digit: string) => digit.repeat(64);
const NODE = memberRequest.nodeId!;

type Move = GatewayRoleRequest["move"];
const applyGatewayRoleFiles = (plan: GatewayRolePlan, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, writes = nodeConfigWriteOperations) =>
  roleFiles.applyGatewayRoleFiles(plan, platform, env, writes);
const undoGatewayRoleFiles = (env: NodeJS.ProcessEnv, move: Move, platform: NodeJS.Platform, writes = nodeConfigWriteOperations) =>
  roleFiles.undoGatewayRoleFiles(env, move, platform, writes);
const confirmGatewayRoleRollback = (env: NodeJS.ProcessEnv, move: Move) => roleFiles.confirmGatewayRoleRollback(env, move, nodeConfigWriteOperations);
const forgetGatewayRoleChange = (env: NodeJS.ProcessEnv, move: Move, outcome: "done" | "went-back", writes = nodeConfigWriteOperations) =>
  roleFiles.forgetGatewayRoleChange(env, move, outcome, writes);

type Fixture = Awaited<ReturnType<typeof memberFixture>>;

/** A member a real install left as a client of `gateway-node`. */
async function clientMember(body: (fixture: Fixture) => Promise<void>, prepare?: (fixture: Fixture) => Promise<Fixture["context"]>): Promise<void> {
  const fixture = await memberFixture("darwin");
  try {
    const context = await prepare?.(fixture) ?? fixture.context;
    fixture.control.admission = { kind: "denied" };
    await runMemberInstall(memberRequest, context);
    fixture.control.admission = { kind: "admitted", nodeId: NODE, modelGateway: { mode: "gateway", gatewayNodeId: "gateway-node", relayUrl: RELAY_URL, claudeCa: CA } };
    const installed = await runMemberInstall(memberRequest, context);
    assert.equal(installed.status, "written", installed.status === "refused" ? installed.reason : "");
    await body(fixture);
  } finally { await fixture.close(); }
}

const newGateway: NewGatewayMachine = {
  codexOnboarded: true, codexReader: true, codexGatewayImage: `sha256:${ID("c")}`, dockerHost: "ssh://someone@docker-machine",
  resources: [
    { kind: "volume", name: "teamclaude", created: true },
    { kind: "volume", name: "codex-lb", created: true },
    { kind: "container", name: "codex-lb", image: MODEL_GATEWAY_IMAGES.codex.reference, volume: "codex-lb", ports: [2455], containerId: ID("b"), created: true },
  ],
};

const answersOn = (nodeId: string, machine: string, extra: object = {}) => ({ version: 1, role: "member", nodeId, agents: ["claude"], gatewayKinds: [],
  destination: { hostNodeId: "host-node", uplinkUrl: `wss://uplink.${["example", "test"].join(".")}/connector`, reviewResearchHost: "research-node", modelGatewayMachine: machine }, ...extra });

async function saveAnswers(environment: NodeJS.ProcessEnv, answers: object): Promise<void> {
  const path = resolveSetupAnswersPath(environment);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(answers, null, 2)}\n`, { mode: 0o600 });
}

const move = (from: string, to: string) => ({ from, to, number: 7, recordAt: "2026-12-31T10:00:00.000Z" });
const toNewGateway = (fixture: Fixture): GatewayRoleRequest => ({ move: move("gateway-node", NODE), environment: fixture.context.environment, platform: "darwin", claudeCa: CA, newGateway });
const back = (fixture: Fixture): GatewayRoleRequest => ({ move: move(NODE, "gateway-node"), environment: fixture.context.environment, platform: "darwin", claudeCa: CA });

async function planned(request: GatewayRoleRequest): Promise<GatewayRolePlan> {
  const result = await planGatewayRoleChange(request);
  assert.equal(result.status, "planned", result.status === "refused" ? result.reason : "");
  return result.plan;
}

const bytes = (plan: GatewayRolePlan) => Promise.all(plan.files.map(async (file) => [file.path, await readFile(file.path, "utf8").catch((error: NodeJS.ErrnoException) => error.code)]));
const json = async (path: string) => JSON.parse(await readFile(path, "utf8")) as unknown;

async function openRoleMove(request: GatewayRoleRequest) {
  const entry = await recordOpenMove({ role: "gateways", machine: request.move.to, previousMachine: request.move.from,
    by: "operator", how: "terminal" }, request.environment);
  return { entry, request: { ...request, move: { ...request.move, number: entry.number, recordAt: entry.at } } };
}

void test("gateway cleanup resumes a given-up move and lets the next move apply", skip, () => clientMember(async (fixture) => {
  const output: string[] = [];
  let interrupt = true, restarts = 0;
  const { environment } = fixture.context;
  const command = (...args: string[]) => runRoleMoveCommand(args, {
    environment, platform: "darwin", manager: fixture.launchctl.manager, checkDocker: ABSENT_DOCKER,
    restartGateways: () => { restarts++; return interrupt ? Promise.resolve({ status: "refused", reason: "The connector did not start." }) : restartGatewayRoleServices(fixture.context); },
    print: line => output.push(line), warn: line => output.push(line), emitTelemetry: () => Promise.resolve(),
  });
  const first = await openRoleMove(toNewGateway(fixture));
  const plan = await planned(first.request);
  const before = await bytes(plan);
  const step = gatewayMoveRoleStep({ ...first.request, operations: nodeConfigWriteOperations });
  assert.equal((await step.apply()).status, "written");
  const journal = await openProgramRun({ run: ROLE_MOVE_RUN, id: `gateways-${first.entry.number}`, steps: ["open"] }, environment);
  await saveProgramRun({ ...journal, recordAt: first.entry.at }, environment);
  assert.equal(await command("end", "--cleanup-gateways"), 1);
  assert.match(output.at(-1)!, /shows the move as open.*local journal/u);
  assert.equal(await command("end", "--give-up", journal.id), 0);
  assert.ok(output.some(line => line.includes("--cleanup-gateways") && line.includes("the host") && line.includes(NODE) && line.includes("gateway-node")));
  assert.equal(await command("end", "--cleanup-gateways"), 1);
  assert.deepEqual(await bytes(plan), before);
  assert.equal((await json(plan.savedPath) as GatewayRolePlan).rollback, "restart-pending");
  assert.match(output.at(-1)!, /Services may be down.*Run cleanup again.*The connector did not start/u);
  interrupt = false;
  assert.equal(await command("end", "--cleanup-gateways"), 0, output.join("\n"));
  assert.equal(existsSync(plan.savedPath), false);
  assert.deepEqual(await bytes(plan), before);
  const next = await openRoleMove(toNewGateway(fixture));
  const nextStep = gatewayMoveRoleStep({ ...next.request, operations: nodeConfigWriteOperations });
  assert.equal((await nextStep.apply()).status, "written");
  await recordMoveOutcome(next.entry, "started", environment);
  await recordMoveOutcome(next.entry, "done", environment);
  assert.equal(await command("end", "--cleanup-gateways"), 0);
  assert.equal(existsSync(plan.savedPath), false);
  assert.equal(restarts, 2);
}));

void test("gateway prepare refuses saved and unreadable plans on both peers", skip, () => clientMember(async (fixture) => {
  const request = toNewGateway(fixture);
  const plan = await planned(request);
  const base = { ...request.move, phase: "pre-open", attempt: 1, runStartedAt: request.move.recordAt } as const;
  const signal = new AbortController().signal;
  await mkdir(dirname(plan.savedPath), { recursive: true });
  await writeFile(plan.savedPath, "{private malformed plan");
  const expected = { refused: `${NODE} has a saved gateway role plan; run cairn role-move end --cleanup-gateways there.` };
  assert.deepEqual(await prepareGatewayMachine({ ...base, step: "prepare-destination", old: request.move.from,
    destination: NODE, sourceProbe: { engineId: "engine", containers: [] } }, request.environment, "darwin", signal, ABSENT_DOCKER), expected);
  await rm(plan.savedPath);
  assert.equal((await applyGatewayRoleFiles(plan, "darwin", request.environment)).status, "written");
  assert.deepEqual(await prepareGatewayMachine({ ...base, number: base.number + 1, step: "prepare-source", old: NODE,
    destination: request.move.from }, request.environment, "darwin", signal, ABSENT_DOCKER), expected);
}));

void test("gateway cleanup names foreign files and discard preserves every role file", skip, () => clientMember(async (fixture) => {
  const { request, entry } = await openRoleMove(toNewGateway(fixture));
  const plan = await planned(request);
  const warnings: string[] = [], lines: string[] = [];
  let failWrite = false, raceWrite = false;
  const writeOperations = { ...nodeConfigWriteOperations, commitReplacing: async (...args: Parameters<typeof nodeConfigWriteOperations.commitReplacing>) => {
    if (failWrite && args[1] === fixture.paths.configPath) throw Object.assign(new Error("private write error"), { code: "EBUSY" });
    if (raceWrite && args[1] === fixture.paths.configPath) await writeFile(args[1], "private racing file contents");
    await nodeConfigWriteOperations.commitReplacing(...args);
  } };
  const command = (flag: string) => runRoleMoveCommand(["end", flag], { ...request,
    manager: fixture.launchctl.manager, writeOperations, warn: line => warnings.push(line),
    print: line => { if (line.includes("may need a restart")) assert.ok(existsSync(plan.savedPath)); lines.push(line); },
    emitTelemetry: () => Promise.resolve(),
  });
  const step = gatewayMoveRoleStep({ ...request, operations: nodeConfigWriteOperations });
  assert.equal((await step.apply()).status, "written");
  assert.equal(await command("--discard-gateway-role-plan"), 1);
  assert.match(warnings.at(-1)!, /shows the move as open.*Connect it to the host/u);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "host-1", steps: ["open"] }, request.environment);
  assert.equal(await command("--cleanup-gateways"), 1);
  assert.match(warnings.at(-1)!, /shows the move as open.*Connect it to the host/u);
  await removeProgramRun(ROLE_MOVE_RUN, request.environment);
  assert.ok(existsSync(plan.savedPath));
  assert.equal(await followEndedMove({ role: entry.role, at: entry.at, number: entry.number, machine: entry.machine, outcome: "went-back" },
    request.environment), true);
  failWrite = true;
  assert.equal(await command("--cleanup-gateways"), 1);
  assert.match(warnings.at(-1)!, /EBUSY/u);
  assert.ok(warnings.at(-1)!.includes(fixture.paths.configPath));
  failWrite = false;
  raceWrite = true;
  assert.equal(await command("--cleanup-gateways"), 1);
  assert.equal(await readFile(fixture.paths.configPath, "utf8"), "private racing file contents");
  raceWrite = false;
  await writeFile(fixture.paths.configPath, plan.files.find(file => file.path === fixture.paths.configPath)!.after!);
  assert.equal((await step.undo()).status, "restart-pending");
  await writeFile(fixture.paths.configPath, "private foreign file contents");
  const changed = await bytes(plan);
  assert.equal(await command("--cleanup-gateways"), 1);
  assert.ok(warnings.at(-1)!.includes(fixture.paths.configPath));
  assert.match(warnings.at(-1)!, /--discard-gateway-role-plan/u);
  assert.ok(!warnings.at(-1)!.includes("private foreign file contents"));
  assert.deepEqual(await bytes(plan), changed);
  assert.ok(existsSync(plan.savedPath));
  const saved = await readFile(plan.savedPath, "utf8");
  await writeFile(plan.savedPath, "{private malformed plan");
  for (const option of ["--cleanup-gateways", "--discard-gateway-role-plan"]) {
    assert.equal(await command(option), 1);
    assert.equal(warnings.at(-1), `Could not read the gateway role plan at ${plan.savedPath}. Deleting that file clears the plan and leaves the role files as they are.`);
  }
  await writeFile(plan.savedPath, JSON.stringify({ ...JSON.parse(saved), rollback: undefined }));
  assert.equal(await command("--discard-gateway-role-plan"), 0);
  assert.ok(plan.files.every(file => lines.some(line => line.includes(file.path))));
  assert.ok(lines.includes("The gateway role services may need a restart."));
  assert.deepEqual(await bytes(plan), changed);
  assert.equal(existsSync(plan.savedPath), false);
}));

void test("gateway cleanup restarts a plan restored before give-up", skip, () => clientMember(async (fixture) => {
  const { request, entry } = await openRoleMove(toNewGateway(fixture));
  const { environment } = request;
  const plan = await planned(request);
  const before = await bytes(plan);
  const step = gatewayMoveRoleStep({ ...request, operations: nodeConfigWriteOperations });
  const journal = await openProgramRun({ run: ROLE_MOVE_RUN, id: `gateways-${entry.number}`, steps: ["open"] }, environment);
  assert.equal((await step.apply()).status, "written");
  await saveProgramRun({ ...journal, recordAt: entry.at, direction: "back", reason: "Going back." }, environment);
  assert.equal((await step.undo()).status, "restart-pending");
  let restarts = 0;
  const warnings: string[] = [];
  const { manager, removalFailureLabels } = fixture.launchctl;
  const target = roleMoveServiceTarget("darwin", GATEWAY_RESTART_SERVICE_NAME);
  const command = (...args: string[]) => runRoleMoveCommand(args, {
    environment, platform: "darwin", manager, checkDocker: ABSENT_DOCKER,
    restartGateways: async () => {
      restarts += 1;
      return restartGatewayRoleServices(fixture.context);
    },
    print: () => undefined, warn: line => warnings.push(line), emitTelemetry: () => Promise.resolve(),
  });
  await recordMoveOutcome(entry, "went-back", environment);
  assert.equal(await command("end", "--cleanup-gateways"), 1);
  assert.match(warnings.at(-1)!, /local journal.*role-move end/u);
  assert.equal(await command("end", "--give-up", journal.id), 0, warnings.join("\n"));
  const saved = await readFile(plan.savedPath, "utf8");
  const restartPath = gatewayRestartPath(environment);
  const attempt = {
    connector: "7c812a83-3f63-4a7a-8345-1b91fe430e67", expiresAt: Date.parse("2099-01-01T00:00:00Z"),
    request: { number: entry.number, recordAt: entry.at, old: request.move.from, destination: request.move.to,
      step: "restart", phase: "went-back", attempt: 1, runStartedAt: entry.at },
  };
  const queue = async () => {
    await writeFile(restartPath, JSON.stringify({ version: 1, result: { status: "running" }, attempt }));
    assert.equal((await manager.register(roleMoveServiceSpec({ target, nodeProgram: process.execPath, cliPath: join(fixture.root, "cli.js"),
      homeDirectory: fixture.root, restartPayload: Buffer.from(JSON.stringify(attempt)).toString("base64url") }))).outcome, "registered");
  };
  await queue();
  removalFailureLabels.add(GATEWAY_RESTART_SERVICE_NAME);
  assert.equal(await command("end", "--cleanup-gateways"), 1);
  assert.match(warnings.at(-1)!, /remove the gateway restart job/u);
  removalFailureLabels.delete(GATEWAY_RESTART_SERVICE_NAME);
  const config = fixture.paths.configPath;
  const restored = await readFile(config, "utf8");
  await writeFile(config, "private edit after restore");
  assert.equal(await command("end", "--cleanup-gateways"), 1);
  assert.match(warnings.at(-1)!, /changed after the check/u);
  assert.ok(warnings.at(-1)!.includes(config));
  assert.equal(await readFile(plan.savedPath, "utf8"), saved);
  assert.equal((await manager.inspect(target)).status, "present");
  assert.equal(restarts, 0);
  await writeFile(config, restored);
  assert.equal((await manager.remove(target)).outcome, "removed");
  attempt.request.number += 1;
  await queue();
  assert.equal(await command("end", "--cleanup-gateways"), 0, warnings.join("\n"));
  assert.equal((await manager.inspect(target)).status, "present");
  assert.deepEqual(await readGatewayRestartFile(environment), { version: 1, result: { status: "running" }, attempt });
  assert.equal(restarts, 1);
  assert.deepEqual(await bytes(plan), before);
  assert.equal(existsSync(plan.savedPath), false);
  const next = await openRoleMove(request);
  assert.equal((await gatewayMoveRoleStep({ ...next.request, operations: nodeConfigWriteOperations }).apply()).status, "written");
}));

void test("gateway cleanup waits for setup and a Windows host update", skip, () => clientMember(async (fixture) => {
  const { request, entry } = await openRoleMove(toNewGateway(fixture));
  const { environment } = request;
  const plan = await planned(request);
  assert.equal((await gatewayMoveRoleStep({ ...request, operations: nodeConfigWriteOperations }).apply()).status, "written");
  await recordMoveOutcome(entry, "went-back", environment);
  const applied = await bytes(plan);
  const saved = await readFile(plan.savedPath, "utf8");
  const warnings: string[] = [];
  let updating = true;
  const command = (platform: NodeJS.Platform) => runRoleMoveCommand(["end", "--cleanup-gateways"], {
    environment, platform, writeOperations: nodeConfigWriteOperations,
    manager: { ...fixture.launchctl.manager, inspect: () => Promise.resolve({ status: "absent", name: "absent" }) },
    isTaskRunning: prefix => { assert.equal(prefix, "Cairn-deploy-"); return Promise.resolve(updating); },
    restartGateways: () => Promise.resolve({ status: "running", services: [] }),
    print: () => undefined, warn: line => warnings.push(line), emitTelemetry: () => Promise.resolve(),
  });
  const lock = await tryTakeRunLock(resolveSetupLockPath(environment), "cairn setup");
  assert.equal(lock.kind, "held");
  try {
    assert.equal(await command("darwin"), 1);
    assert.match(warnings.at(-1)!, /cairn setup is running/u);
  } finally { lock.lock.release(); }
  assert.equal(await command("win32"), 1);
  assert.match(warnings.at(-1)!, /host update.*running/u);
  assert.deepEqual(await bytes(plan), applied);
  assert.equal(await readFile(plan.savedPath, "utf8"), saved);
  updating = false;
  assert.equal(await command("win32"), 0, warnings.join("\n"));
  assert.equal(existsSync(plan.savedPath), false);
}));

void test("gateway cleanup keeps a completed plan after the destination is lost", skip, () => clientMember(async (fixture) => {
  const { environment } = fixture.context;
  await recordFirstHost(NODE, environment);
  const { request, entry } = await openRoleMove(toNewGateway(fixture));
  const plan = await planned(request);
  const step = gatewayMoveRoleStep({ ...request, operations: nodeConfigWriteOperations });
  assert.equal((await step.apply()).status, "written");
  await recordMoveOutcome(entry, "started", environment);
  await recordLostMove({ ...entry, outcome: "started" }, environment);
  const warnings: string[] = [];
  const command = (flag: string) => runRoleMoveCommand(["end", flag], { ...request, manager: fixture.launchctl.manager,
    print: () => undefined, warn: line => warnings.push(line), emitTelemetry: () => Promise.resolve() });
  assert.equal(await command("--cleanup-gateways"), 1);
  assert.match(warnings.at(-1)!, new RegExp(`no longer shows the gateway role on ${NODE}.*--discard-gateway-role-plan`, "u"));
  assert.ok(existsSync(plan.savedPath));
  assert.equal(await command("--discard-gateway-role-plan"), 0);
}));

void test("cleanup archives the old gateway's done plan with a stale record", skip, () => clientMember(async fixture => {
  await arrive(fixture, ownCodex(true));
  const { entry, request } = await openRoleMove(back(fixture));
  const { environment } = request;
  const plan = await planned(request);
  assert.equal((await applyGatewayRoleFiles(plan, "darwin", environment)).status, "written");
  await recordMoveOutcome(entry, "started", environment);
  await recordMoveOutcome(entry, "done", environment);
  const saved = await readFile(plan.savedPath, "utf8");
  const archive = `${plan.savedPath}.${entry.number}`;
  const lines: string[] = [];
  const cleanup = () => runRoleMoveCommand(["end", "--cleanup-gateways"], { ...request, manager: fixture.launchctl.manager,
    print: line => lines.push(line), warn: line => lines.push(line), emitTelemetry: () => Promise.resolve() });
  await writeFile(archive, "existing archive");
  assert.equal(await cleanup(), 1);
  assert.equal(await readFile(archive, "utf8"), "existing archive");
  await rm(archive);
  assert.equal(await cleanup(), 0);
  assert.ok(lines.some(line => line.includes(archive)));
  assert.equal(await readFile(archive, "utf8"), saved);
  assert.equal(await cleanup(), 0);
  assert.equal(lines.at(-1), "No saved gateway role plan.");
}));

void test("the local role step resumes after saving the plan and between files", skip, () => clientMember(async (fixture) => {
  const { request } = await openRoleMove(toNewGateway(fixture));
  await saveAnswers(request.environment, answersOn(NODE, "gateway-node"));
  const plan = await planned(request);
  const original = await bytes(plan);
  let stopAt = plan.files[0]!.path;
  const operations = { ...nodeConfigWriteOperations, commitReplacing: async (temporary: string, path: string) => {
    if (path === stopAt) throw Object.assign(new Error("private contents"), { code: "EACCES" });
    await nodeConfigWriteOperations.commitReplacing(temporary, path);
  } };
  assert.deepEqual(await gatewayMoveRoleStep({ ...request, operations }).apply(),
    { status: "refused", reason: "Could not change the gateway role files (EACCES)." });
  assert.deepEqual(await bytes(plan), original);
  assert.deepEqual(await json(plan.savedPath), plan);
  stopAt = plan.files[1]!.path;
  assert.equal((await gatewayMoveRoleStep({ ...request, operations }).apply()).status, "refused");
  const mixed = await bytes(plan);
  assert.equal(mixed[0]![1], plan.files[0]!.after);
  assert.deepEqual(mixed.slice(1), original.slice(1));
  const { newGateway: supplied, ...retry } = request;
  assert.ok(supplied);
  assert.equal((await gatewayMoveRoleStep({ ...retry, operations: nodeConfigWriteOperations }).apply()).status, "written");
  assert.deepEqual(await bytes(plan), plan.files.map((file) => [file.path, file.after ?? "ENOENT"]));
}));

void test("the local role step refuses foreign file bytes in either direction and keeps the plan", skip, () => clientMember(async (fixture) => {
  const { request, entry } = await openRoleMove(toNewGateway(fixture));
  const plan = await planned(request);
  const step = gatewayMoveRoleStep({ ...request, operations: nodeConfigWriteOperations });
  assert.equal((await step.apply()).status, "written");
  const path = fixture.paths.configPath;
  const applied = await readFile(path, "utf8");
  const foreign = "invalid JSON with private file content";
  await writeFile(path, foreign);
  const refusal = { status: "refused", reason: `${path} changed after the check.` };
  assert.deepEqual(await step.apply(), refusal);
  await recordMoveOutcome(entry, "went-back", request.environment);
  assert.deepEqual(await step.undo(), refusal);
  assert.equal(await readFile(path, "utf8"), foreign);
  assert.deepEqual(await json(plan.savedPath), plan);
  await writeFile(path, applied);
  assert.equal((await step.undo()).status, "restart-pending");
}));

void test("the local role step preserves restart fields and refuses unrelated install record changes", skip, () => clientMember(async (fixture) => {
  const { request, entry } = await openRoleMove(toNewGateway(fixture));
  const plan = await planned(request);
  const path = fixture.paths.recordPath;
  const initial = await json(path) as InstallRecord;
  const step = gatewayMoveRoleStep({ ...request, operations: nodeConfigWriteOperations });
  assert.equal((await step.apply()).status, "written");
  assert.equal((await restartGatewayRoleServices(fixture.context)).status, "running");
  const forward = await json(path) as InstallRecord;
  assert.notDeepEqual(forward.services, initial.services);
  assert.equal((await step.apply()).status, "written");
  assert.deepEqual(await json(path), forward);
  await recordMoveOutcome(entry, "went-back", request.environment);
  await writeFile(path, JSON.stringify({ ...forward, tunnelDigest: ID("d") }));
  assert.deepEqual(await step.undo(), { status: "refused", reason: `${path} changed after the check.` });
  assert.deepEqual(await json(plan.savedPath), plan);
  await writeFile(path, JSON.stringify(forward));
  assert.equal((await step.undo()).status, "restart-pending");
  const restored = await json(path) as InstallRecord;
  assert.deepEqual(restored.modelGateway, initial.modelGateway);
  assert.deepEqual(restored.services, forward.services);
  assert.equal((await restartGatewayRoleServices(fixture.context)).status, "running");
  assert.equal((await step.confirmRestart()).status, "restarted");
  assert.deepEqual(await json(path), initial);
}));

void test("the local role step retries a pending rollback restart and keeps a confirmed restart through cleanup", skip, () => clientMember(async (fixture) => {
  const { request, entry } = await openRoleMove(toNewGateway(fixture));
  const plan = await planned(request);
  const before = await bytes(plan);
  let interrupted = false;
  const operations = { ...nodeConfigWriteOperations, flushFolder: async (folder: string) => {
    if (interrupted && folder === dirname(plan.savedPath) && existsSync(plan.savedPath)
      && (await json(plan.savedPath) as GatewayRolePlan).rollback === "restarted") throw new Error("interrupted after restart");
    await nodeConfigWriteOperations.flushFolder!(folder);
  } };
  const step = gatewayMoveRoleStep({ ...request, operations });
  assert.equal((await step.apply()).status, "written");
  await recordMoveOutcome(entry, "went-back", request.environment);
  assert.deepEqual(await step.confirmRestart(), { status: "refused", reason: "No gateway role restart is pending." });
  assert.equal((await step.undo()).status, "restart-pending");
  assert.deepEqual(await bytes(plan), before);
  assert.equal((await step.undo()).status, "restart-pending");
  assert.deepEqual(await bytes(plan), before);
  assert.equal((await json(plan.savedPath) as GatewayRolePlan).rollback, "restart-pending");
  assert.equal((await step.forget()).status, "refused");
  const lock = await tryTakeRunLock(fixture.paths.lockPath, "fixture restart job");
  assert.equal(lock.kind, "held");
  try { assert.equal((await restartGatewayRoleServices(fixture.context)).status, "running"); }
  finally { lock.lock.release(); }
  assert.equal((await json(plan.savedPath) as GatewayRolePlan).rollback, "restart-pending");
  interrupted = true;
  assert.equal((await step.confirmRestart()).status, "refused");
  assert.equal((await json(plan.savedPath) as GatewayRolePlan).rollback, "restarted");
  const retry = gatewayMoveRoleStep({ ...request, operations: nodeConfigWriteOperations });
  assert.equal((await retry.confirmRestart()).status, "restarted");
  assert.equal((await retry.confirmRestart()).status, "nothing-saved");
  assert.equal((await step.undo()).status, "nothing-saved");
  assert.deepEqual(await bytes(plan), before);
}));

void test("the local role step checks the install lock, move identity and phase before changing files", skip, () => clientMember(async (fixture) => {
  const { request, entry } = await openRoleMove(toNewGateway(fixture));
  const plan = await planned(request);
  const operations = nodeConfigWriteOperations;
  const step = gatewayMoveRoleStep({ ...request, operations });
  const lock = await tryTakeRunLock(resolveHostInstallPaths(request.environment, NODE).lockPath, "fixture install");
  assert.equal(lock.kind, "held");
  try {
    for (const perform of [step.apply, step.undo, step.confirmRestart, step.forget]) {
      assert.deepEqual(await perform(), { status: "refused", reason: "Model gateway is busy." });
    }
  } finally { lock.lock.release(); }
  assert.equal((await step.undo()).status, "refused");
  assert.equal((await step.forget()).status, "refused");
  const different = { ...request, move: { ...request.move, recordAt: toNewGateway(fixture).move.recordAt } };
  assert.equal((await gatewayMoveRoleStep({ ...different, operations }).apply()).status, "refused");
  await assert.rejects(readFile(plan.savedPath), { code: "ENOENT" });
  assert.equal((await step.apply()).status, "written");
  await recordMoveOutcome(entry, "started", request.environment);
  for (const perform of [step.apply, step.undo, step.confirmRestart, step.forget]) assert.equal((await perform()).status, "refused");
  await recordMoveOutcome(entry, "done", request.environment);
  const stateRoot = configSchema.parse(await json(fixture.paths.configPath)).connector!.paths.stateRoot;
  const fleetMode = fleetModeRecordPath(stateRoot);
  const followed = { ...await json(fleetMode) as object, recorded: [{ role: entry.role, machine: entry.machine, number: entry.number }] };
  await writeFile(fleetMode, JSON.stringify(followed));
  await openRoleMove(back(fixture));
  assert.equal((await step.forget()).status, "forgotten");
  assert.deepEqual(await json(fleetMode), followed);
  await assert.rejects(readFile(plan.savedPath), { code: "ENOENT" });
}));

void test("an open move going back refuses a different saved plan and waits for went-back before cleanup", skip, () => clientMember(async (fixture) => {
  const { request, entry } = await openRoleMove(toNewGateway(fixture));
  const { environment } = request;
  const plan = await planned(request);
  const step = gatewayMoveRoleStep({ ...request, operations: nodeConfigWriteOperations });
  const other = { ...plan, move: { ...plan.move, number: plan.move.number + 1 } };
  await writeFile(plan.savedPath, JSON.stringify(other), { mode: 0o600 });
  assert.deepEqual(await step.apply(), { status: "refused", reason: "Another gateway change is saved here; undo first." });
  assert.deepEqual(await json(plan.savedPath), other);
  await rm(plan.savedPath);
  assert.equal((await step.apply()).status, "written");
  const journal = await openProgramRun({ run: ROLE_MOVE_RUN, id: `gateways-${entry.number}`, steps: ["open"] }, environment);
  await saveProgramRun({ ...journal, recordAt: entry.at, direction: "back", reason: "Going back." }, environment);
  assert.equal((await step.apply()).status, "refused");
  assert.equal((await step.undo()).status, "restart-pending");
  assert.equal((await restartGatewayRoleServices(fixture.context)).status, "running");
  assert.equal((await step.confirmRestart()).status, "restarted");
  assert.equal((await json(plan.savedPath) as GatewayRolePlan).rollback, "restarted");
  assert.equal((await step.forget()).status, "refused");
  await recordMoveOutcome(entry, "went-back", environment);
  assert.equal((await step.forget()).status, "forgotten");
  await assert.rejects(readFile(plan.savedPath), { code: "ENOENT" });
}));

void test("terminal backup cleanup leaves newer gateway files alone", skip, () => clientMember(async (fixture) => {
  const { request, entry } = await openRoleMove(toNewGateway(fixture));
  const plan = await planned(request);
  const step = gatewayMoveRoleStep({ ...request, operations: nodeConfigWriteOperations });
  assert.equal((await step.apply()).status, "written");
  await recordMoveOutcome(entry, "went-back", request.environment);
  const newer = await openRoleMove(back(fixture));
  const current = await bytes(plan);
  assert.equal(newer.entry.outcome, "open");
  assert.deepEqual(await step.undo(), { status: "refused", reason: "A newer gateway move owns the role files and the earlier rollback never started." });
  await writeFile(plan.savedPath, JSON.stringify({ ...plan, rollback: "restart-pending" }));
  const pending = { status: "refused", reason: "A newer gateway move owns the role files and the earlier rollback restart was never confirmed." };
  assert.deepEqual(await step.confirmRestart(), pending);
  assert.deepEqual(await step.forget(), pending);
  await writeFile(plan.savedPath, JSON.stringify({ ...plan, rollback: "restarted" }));
  assert.equal((await step.forget()).status, "forgotten");
  assert.deepEqual(await bytes(plan), current);
}));

void test("rollback confirmation survives connector cleanup after the files return", skip, () => clientMember(async (fixture) => {
  const { request, entry } = await openRoleMove(toNewGateway(fixture));
  const stateRoot = configSchema.parse(await json(fixture.paths.configPath)).connector!.paths.stateRoot;
  const leftover = join(stateRoot, "fleet-gateway-change.json");
  await writeFile(leftover, "{}");
  const step = gatewayMoveRoleStep({ ...request, operations: nodeConfigWriteOperations });
  assert.equal((await step.apply()).status, "written");
  await openProgramRun({ run: ROLE_MOVE_RUN, id: `gateways-${entry.number}`, steps: ["open"] }, request.environment);
  await recordMoveOutcome(entry, "went-back", request.environment);
  await removeProgramRun(ROLE_MOVE_RUN, request.environment);
  assert.equal((await step.undo()).status, "restart-pending");
  await rm(leftover);
  assert.deepEqual([await step.undo(), await step.confirmRestart()], [{ status: "restart-pending" }, { status: "restarted" }]);
  assert.equal(existsSync(leftover), false);
}));

void test("the local role step reports how to clear a pending handoff", skip, () => clientMember(async (fixture) => {
  const { request } = await openRoleMove(toNewGateway(fixture));
  await writeFile(memberHandoffPath(request.environment), "{}");
  const step = gatewayMoveRoleStep({ ...request, operations: nodeConfigWriteOperations });
  assert.deepEqual(await step.apply(), { status: "refused", reason: "Recover the connector handoff first." });
}));

void test("a client member becomes the gateway machine, its service plan then changes nothing, and undo gives the old bytes", skip, () => clientMember(async (fixture) => {
  const request = toNewGateway(fixture);
  const unfinished = join(configSchema.parse(await json(fixture.paths.configPath)).connector!.paths.stateRoot, "fleet-gateway-change.json");
  await writeFile(unfinished, "{}");
  const plan = await planned(request);
  const before = await bytes(plan);
  assert.equal((await applyGatewayRoleFiles(plan, "darwin", fixture.context.environment)).status, "written");
  assert.equal(existsSync(unfinished), false, "the connector's next start would undo the move");
  assert.deepEqual(await restartGatewayRoleServices(fixture.context), { status: "running", services: ["cairn.connector"] });
  const connector = (await json(fixture.paths.configPath) as { connector: { modelGateway: { mode: string; dockerHost?: string }; providerUsage?: object } }).connector;
  assert.equal(connector.modelGateway.mode, "gateway");
  assert.equal(connector.modelGateway.dockerHost, newGateway.dockerHost);
  assert.ok(connector.providerUsage);
  const stateRoot = configSchema.parse(await json(fixture.paths.configPath)).connector!.paths.stateRoot;
  assert.equal((await json(fleetModeRecordPath(stateRoot)) as { gatewayNodeId: string }).gatewayNodeId, NODE);
  const application = (await json(fixture.paths.recordPath) as { memberApplication: { configDigest: string } }).memberApplication;
  assert.equal(application.configDigest, createHash("sha256").update(await readFile(fixture.paths.configPath, "utf8")).digest("hex"));
  const record = await json(fixture.paths.recordPath) as { modelGateway?: { codexOnboarding?: { containerId: string } } };
  assert.equal(record.modelGateway?.codexOnboarding?.containerId, ID("b"));
  const later = await planMemberServices(await json(fixture.paths.configPath) as never, fixture.paths, resolveMemberContext(fixture.context), fixture.launchctl.manager,
    await json(fixture.paths.recordPath) as never, "herdr", false, []);
  assert.deepEqual(later.map((service) => service.operation), ["skip"]);
  assert.equal((await undoGatewayRoleFiles(fixture.context.environment, plan.move, "darwin")).status, "restart-pending");
  const calls = fixture.launchctl.calls.length;
  assert.equal((await restartGatewayRoleServices(fixture.context)).status, "running");
  // Rollback still has to restart the connector after its old config returns.
  assert.ok(fixture.launchctl.calls.slice(calls).some((call) => call[1] === "bootstrap"));
  assert.deepEqual(await bytes(plan), before);
  await confirmGatewayRoleRollback(request.environment, plan.move);
  await forgetGatewayRoleChange(request.environment, plan.move, "went-back");
  assert.equal((await undoGatewayRoleFiles(fixture.context.environment, plan.move, "darwin")).status, "nothing-saved");
  assert.deepEqual(await bytes(plan), before);
}));

void test("an undo after a break at any single file gives the old bytes, a removed file included", skip, () => clientMember(async (fixture) => {
  const answers = fixture.context.environment.XDG_CONFIG_HOME!;
  // An unfinished setup choice, which the change removes.
  await mkdir(`${answers}/cairn`, { recursive: true });
  await writeFile(`${answers}/cairn/setup-selection.json`, "{}\n", { mode: 0o600 });
  const stateRoot = configSchema.parse(await json(fixture.paths.configPath)).connector!.paths.stateRoot;
  const unfinished = join(stateRoot, "fleet-gateway-change.json");
  await writeFile(unfinished, "{}");
  const plan = await planned(toNewGateway(fixture));
  assert.ok(plan.files.some((file) => file.after === null), "the leftover choice is planned for removal");
  assert.ok(plan.files.some((file) => file.before === null), "a file that did not exist is planned");
  const before = await bytes(plan);
  for (let written = 0; written <= plan.files.length; written += 1) {
    assert.equal((await applyGatewayRoleFiles({ ...plan, files: plan.files.slice(0, written) }, "darwin", fixture.context.environment)).status, "written", `partial write of ${written} files`);
    const moved = (await json(fleetModeRecordPath(stateRoot)) as { gatewayNodeId: string }).gatewayNodeId === NODE;
    assert.ok(!moved || !existsSync(unfinished), `break after ${written} files: the next start would undo the move`);
    await writeFile(plan.savedPath, JSON.stringify(plan), { mode: 0o600 });
    await undoGatewayRoleFiles(fixture.context.environment, plan.move, "darwin");
    assert.deepEqual(await bytes(plan), before, `break after ${written} files`);
    await rm(plan.savedPath);
  }
}));

void test("the gateway goes there and back, the old place keeps its volume names and certificate, and an install changes nothing", skip, () => clientMember(async (fixture) => {
  const { environment } = fixture.context;
  const answersPath = resolveSetupAnswersPath(environment);
  await saveAnswers(environment, answersOn(NODE, "gateway-node", { gatewayClientPorts: { codex: 20000 } }));
  await applyGatewayRoleFiles(await planned(toNewGateway(fixture)), "darwin", fixture.context.environment);
  await restartGatewayRoleServices(fixture.context);
  assert.deepEqual(await json(answersPath), answersOn(NODE, NODE));
  await forgetGatewayRoleChange(environment, toNewGateway(fixture).move, "done");
  // The old machine keeps a port it had saved for itself.
  // Answers an earlier setup left, from before this machine took the gateway.
  await saveAnswers(environment, answersOn(NODE, "gateway-node", { gatewayClientPorts: { codex: 21000 } }));
  const restored = await json(fixture.paths.recordPath) as InstallRecord;
  restored.keptGatewayRestore = { digest: "a".repeat(64), phase: "pending" };
  await writeFile(fixture.paths.recordPath, JSON.stringify(restored));
  assert.deepEqual(await planGatewayRoleChange(back(fixture)), {
    status: "refused", reason: "Finish the pending gateway takeover before moving gateways." });
  const request = { ...back(fixture).move, step: "prepare-source", phase: "pre-open", attempt: 1,
    old: NODE, destination: "gateway-node", runStartedAt: back(fixture).move.recordAt } as const;
  assert.deepEqual(await prepareGatewayMachine(request, environment, "darwin", new AbortController().signal, ABSENT_DOCKER),
    { refused: "Finish the pending gateway takeover before moving gateways." });
  const answersText = await readFile(answersPath);
  await writeFile(answersPath, '{ "private": "made-up-secret"');
  assert.deepEqual(await prepareGatewayMachine(request, environment, "darwin", new AbortController().signal, ABSENT_DOCKER),
    { refused: "Could not check the setup answers during gateway prepare." });
  await writeFile(answersPath, answersText);
  restored.keptGatewayRestore = { ...restored.keptGatewayRestore, phase: "swept" };
  await writeFile(fixture.paths.recordPath, JSON.stringify(restored));
  const local = await openRoleMove(back(fixture));
  const plan = await planned(local.request);
  assert.equal((await gatewayMoveRoleStep({ ...local.request, operations: nodeConfigWriteOperations }).apply()).status, "written");
  await restartGatewayRoleServices(fixture.context);
  const record = await json(fixture.paths.recordPath) as InstallRecord;
  assert.equal(record.modelGateway, undefined);
  assert.equal(record.keptGatewayRestore, undefined);
  const connector = (await json(fixture.paths.configPath) as { connector: { codexGatewayImage?: string; providerUsage?: object; modelGateway: { dockerHost?: string } } }).connector;
  assert.deepEqual([connector.codexGatewayImage, connector.providerUsage, connector.modelGateway.dockerHost], [undefined, undefined, undefined]);
  assert.equal((connector.modelGateway as { codex?: { port: number } }).codex?.port, 21000);
  const state = (await json(fixture.paths.configPath) as { connector: { paths?: { stateRoot?: string } } });
  const fleetMode = await json(fleetModeRecordPath(configSchema.parse(state).connector!.paths.stateRoot)) as { gatewayNodeId: string };
  assert.equal(fleetMode.gatewayNodeId, "gateway-node");
  assert.deepEqual(record.movedGateways, [{ resources: newGateway.resources, dockerHost: newGateway.dockerHost }]);
  assert.equal(await readFile(`${dirname(plan.savedPath)}/model-gateway/teamclaude-ca.pem`, "utf8").then(() => "kept"), "kept");
  await recordMoveOutcome(local.entry, "started", environment);
  await recordMoveOutcome(local.entry, "done", environment);
  const files = await bytes(plan);
  const calls = fixture.launchctl.calls.length;
  const rerun = await runMemberInstall(memberRequest, fixture.context);
  assert.equal(rerun.status, "written", rerun.status === "refused" ? rerun.reason : "");
  assert.deepEqual(await bytes(plan), files);
  assert.equal(fixture.launchctl.calls.slice(calls).filter((call) => call[1] === "bootstrap" || call[1] === "bootout").length, 0);
}));

void test("the check refuses by name and writes nothing, and an apply refuses a file that changed after it", skip, () => clientMember(async (fixture) => {
  const request = toNewGateway(fixture);
  const { claudeCa, ...uncertified } = request;
  assert.ok(claudeCa);
  const refusals: [string, GatewayRoleRequest, RegExp][] = [
    ["no certificate", uncertified, /certificate/u],
    ["another machine's move", { ...request, move: move("gateway-node", "third-node") }, /no part/u],
    ["not the gateway machine", { ...back(fixture) }, /does not run the gateway/u],
  ];
  for (const [name, asked, reason] of refusals) {
    const result = await planGatewayRoleChange(asked);
    assert.match(result.status === "refused" ? result.reason : "planned", reason, name);
  }
  const plan = await planned(request);
  await writeFile(fixture.paths.configPath, `${await readFile(fixture.paths.configPath, "utf8")}\n`);
  const before = await bytes(plan);
  assert.equal((await applyGatewayRoleFiles(plan, "darwin", fixture.context.environment)).status, "refused");
  assert.deepEqual(await bytes(plan), before);
  await assert.rejects(readFile(plan.savedPath), { code: "ENOENT" });
}));

void test("role file edits wait for a durable backup and retries use its move identity", skip, () => clientMember(async (fixture) => {
  const request = toNewGateway(fixture);
  const plan = await planned(request);
  const before = await bytes(plan);
  const outside = join(dirname(fixture.paths.configPath), "other-config.json");
  await writeFile(outside, "original");
  assert.equal((await applyGatewayRoleFiles({ ...plan, savedPath: outside }, "darwin", request.environment)).status, "refused");
  assert.equal((await applyGatewayRoleFiles({ ...plan, files: [{ path: outside, before: "original", after: "changed", mode: 0o600 }] },
    "darwin", request.environment)).status, "refused");
  assert.equal(await readFile(outside, "utf8"), "original");
  await assert.rejects(readFile(plan.savedPath), { code: "ENOENT" });
  const operations = { ...nodeConfigWriteOperations, flushFolder: () => Promise.reject(new Error("flush failed")) };
  await assert.rejects(applyGatewayRoleFiles(plan, "darwin", fixture.context.environment, operations), /may not survive/u);
  assert.deepEqual(await bytes(plan), before);
  assert.deepEqual(await json(plan.savedPath), plan);
  await assert.rejects(applyGatewayRoleFiles(plan, "darwin", fixture.context.environment, operations), /may not survive/u);
  assert.deepEqual(await bytes(plan), before);

  assert.equal((await applyGatewayRoleFiles(await planned(request), "darwin", fixture.context.environment)).status, "written");
  assert.deepEqual(await planned(request), plan);
  const target = plan.files.find(file => file.path === fixture.paths.recordPath)!;
  const copy = join(dirname(target.path), "role-config-copy");
  await writeFile(copy, target.after!, { mode: 0o400 });
  await rm(target.path);
  await symlink(copy, target.path);
  assert.equal((await applyGatewayRoleFiles(plan, "darwin", fixture.context.environment)).status, "refused");
  await assert.rejects(undoGatewayRoleFiles(request.environment, plan.move, "darwin"), /not a regular file/u);
  assert.equal((await stat(copy)).mode & 0o777, 0o400);
  await rm(target.path);
  await writeFile(target.path, target.after!, { mode: target.mode });
  assert.equal((await applyGatewayRoleFiles(plan, "darwin", request.environment)).status, "written");
  const after = await bytes(plan);
  const later = { ...plan.move, recordAt: "2026-12-31T10:01:00.000Z" };
  assert.equal((await applyGatewayRoleFiles({ ...plan, move: later }, "darwin", fixture.context.environment)).status, "refused");
  await assert.rejects(undoGatewayRoleFiles(request.environment, later, "darwin"), (error: unknown) => error instanceof RoleRefusal && /undo first/u.test(error.message));
  await assert.rejects(undoGatewayRoleFiles(request.environment, plan.move, "darwin", operations), /may not survive/u);
  assert.deepEqual(await bytes(plan), after);
  const deletionFlush = { ...nodeConfigWriteOperations, flushFolder: (folder: string) => {
    if (folder === dirname(plan.savedPath) && !existsSync(plan.savedPath)) return Promise.reject(new Error("deletion flush failed"));
    return nodeConfigWriteOperations.flushFolder!(folder);
  } };
  await undoGatewayRoleFiles(request.environment, plan.move, "darwin", deletionFlush);
  assert.deepEqual(await bytes(plan), before);
  await confirmGatewayRoleRollback(request.environment, plan.move);
  await assert.rejects(forgetGatewayRoleChange(request.environment, plan.move, "went-back", deletionFlush), /may not survive/u);
  await assert.rejects(forgetGatewayRoleChange(request.environment, plan.move, "went-back", deletionFlush), /may not survive/u);
  await applyGatewayRoleFiles(plan, "darwin", fixture.context.environment);
  await assert.rejects(forgetGatewayRoleChange(request.environment, plan.move, "done", deletionFlush), /may not survive/u);
  await assert.rejects(forgetGatewayRoleChange(request.environment, plan.move, "done", deletionFlush), /may not survive/u);
  await forgetGatewayRoleChange(request.environment, plan.move, "done");
}));

void test("a new try after an undo writes the plan it was handed, and another plan is refused until then", skip, () => clientMember(async (fixture) => {
  const { environment } = fixture.context;
  const first = await planned(toNewGateway(fixture));
  await applyGatewayRoleFiles(first, "darwin", fixture.context.environment);
  const containers = newGateway.resources.map((resource) => resource.kind === "container" ? { ...resource, containerId: ID("d") } : resource);
  const retry = { ...toNewGateway(fixture), newGateway: { ...newGateway, resources: containers } };
  const other = await applyGatewayRoleFiles({ ...first, move: move("gateway-node", "third-node") }, "darwin", fixture.context.environment);
  assert.match(other.status === "refused" ? other.reason : other.status, /undo first/iu);
  // The undo breaks at a folder it cannot write, so the saved bytes stay for the next one.
  const stateRoot = configSchema.parse(await json(fixture.paths.configPath)).connector!.paths.stateRoot;
  await chmod(stateRoot, 0o500);
  await assert.rejects(undoGatewayRoleFiles(environment, first.move, "darwin"));
  await chmod(stateRoot, 0o700);
  assert.equal((await undoGatewayRoleFiles(environment, first.move, "darwin")).status, "restart-pending");
  await confirmGatewayRoleRollback(environment, first.move);
  await forgetGatewayRoleChange(environment, first.move, "went-back");
  await writeFile(fixture.paths.configPath, `${await readFile(fixture.paths.configPath, "utf8")}\n`);
  const changed = await readFile(fixture.paths.configPath, "utf8");
  assert.equal((await applyGatewayRoleFiles(await planned(retry), "darwin", fixture.context.environment)).status, "written");
  const record = await json(fixture.paths.recordPath) as { modelGateway: { codexOnboarding: { containerId: string } } };
  assert.equal(record.modelGateway.codexOnboarding.containerId, ID("d"));
  await undoGatewayRoleFiles(environment, first.move, "darwin");
  assert.equal(await readFile(fixture.paths.configPath, "utf8"), changed);
}));

void test("an old machine with unfinished gateway work is refused with what to finish first", skip, () => clientMember(async (fixture) => {
  await applyGatewayRoleFiles(await planned(toNewGateway(fixture)), "darwin", fixture.context.environment);
  await forgetGatewayRoleChange(fixture.context.environment, toNewGateway(fixture).move, "done");
  const saved = await readFile(fixture.paths.recordPath, "utf8");
  const cases: [string, object, RegExp][] = [
    ["sign-in", { unfinished: ["codex"] }, /sign-in.*cairn model-gateway login/u],
    ["missing image", { missingImages: { codex: MODEL_GATEWAY_IMAGES.codex.reference } }, /container.*cairn install/u],
    ["removal", { removingGemini: true }, /Gemini.*cairn install/u],
    ["open TeamClaude update", { move: openMove }, /TeamClaude update is not finished/u],
    ["accepted TeamClaude update", { move: { ...openMove, step: "accepted", newId: ID("2") } }, /TeamClaude update is not finished/u],
    ["Codex sign-in owed", { codexOnboarding: undefined }, /codex-lb sign-in.*cairn model-gateway login/u],
  ];
  for (const [name, work, reason] of cases) {
    const record = JSON.parse(saved) as { modelGateway: object };
    record.modelGateway = { ...record.modelGateway, ...work };
    await writeFile(fixture.paths.recordPath, JSON.stringify(record));
    const result = await planGatewayRoleChange(back(fixture));
    assert.match(result.status === "refused" ? result.reason : result.status, reason, name);
  }
}));

const openMove = { step: "creating", oldId: ID("1"), oldImage: MODEL_GATEWAY_IMAGES.claude.reference, oldDigest: MODEL_GATEWAY_IMAGES.claude.reference,
  newImage: MODEL_GATEWAY_IMAGES.claude.reference, newDigest: MODEL_GATEWAY_IMAGES.claude.reference, accounts: [], keyRequired: false };

const volume = (name: string, created = true) => ({ kind: "volume" as const, name, created });
const container = (name: string, image: string, mounted: string, created = true) =>
  ({ kind: "container" as const, name, image, volume: mounted, ports: [], containerId: fakeContainerId(name), created });
const CLAUDE_IMAGE = MODEL_GATEWAY_IMAGES.claude.reference, CODEX_IMAGE = MODEL_GATEWAY_IMAGES.codex.reference;
/** A real gateway's record: Cairn made TeamClaude, and codex-lb with its data was there before. */
const ownCodex = (created: boolean) => [container("teamclaude", CLAUDE_IMAGE, "teamclaude-data"), volume("teamclaude-data"),
  container("codex-lb", CODEX_IMAGE, "codex-lb-data", created), volume("codex-lb-data", created)];

/** Writes this machine's files for the gateway arriving, then leaving, without the restarts. */
async function arrive(fixture: Fixture, resources: NewGatewayMachine["resources"], dockerHost = newGateway.dockerHost!) {
  const request = { ...toNewGateway(fixture), newGateway: { ...newGateway, resources, dockerHost } };
  assert.equal((await applyGatewayRoleFiles(await planned(request), "darwin", fixture.context.environment)).status, "written");
  await forgetGatewayRoleChange(fixture.context.environment, toNewGateway(fixture).move, "done");
}
async function leave(fixture: Fixture) {
  assert.equal((await applyGatewayRoleFiles(await planned(back(fixture)), "darwin", fixture.context.environment)).status, "written");
  await forgetGatewayRoleChange(fixture.context.environment, back(fixture).move, "done");
}
const kept = async (fixture: Fixture) => (await json(fixture.paths.recordPath) as InstallRecord).movedGateways;

/** Uninstall's gateway step on what the record now holds, against one fake Docker for every address. */
async function removeRecorded(fixture: Fixture, containers: Map<string, string>, volumes: Set<string>) {
  const docker = fakeDocker(containers, volumes, new Set());
  const record = await json(fixture.paths.recordPath) as InstallRecord;
  const recorded = recordedGateway(record, "/ca.pem", undefined, () => docker);
  const problems: string[] = [], lines: string[] = [];
  for (const { gateway } of [recorded, ...recorded.keptGateways]) await removeGateway(gateway, docker, (line) => lines.push(line), problems);
  assert.deepEqual(problems, []);
  return lines;
}

void test("data that was there before Cairn survives the gateway going away, coming back and going again, then uninstall", skip, () => clientMember(async (fixture) => {
  await arrive(fixture, ownCodex(false));
  await leave(fixture);
  // The new install found codex-lb there and may report it as its own.
  await arrive(fixture, ownCodex(true));
  await leave(fixture);
  assert.deepEqual(await kept(fixture), [{ resources: ownCodex(false), dockerHost: newGateway.dockerHost }]);
  const volumes = new Set(["teamclaude-data", "codex-lb-data"]);
  await removeRecorded(fixture, new Map([["teamclaude", CLAUDE_IMAGE], ["codex-lb", CODEX_IMAGE]]), volumes);
  assert.deepEqual([...volumes], ["codex-lb-data"]);
}));

void test("a moved volume that an owner's container mounts stays at uninstall", skip, () => clientMember(async (fixture) => {
  await arrive(fixture, [container("teamclaude", CLAUDE_IMAGE, "teamclaude-data", false), volume("teamclaude-data"), ...ownCodex(true).slice(2)]);
  await leave(fixture);
  const volumes = new Set(["teamclaude-data", "codex-lb-data"]);
  await removeRecorded(fixture, new Map([["teamclaude", CLAUDE_IMAGE], ["codex-lb", CODEX_IMAGE]]), volumes);
  assert.deepEqual([...volumes], ["teamclaude-data"]);
}));

void test("what a new gateway does not take stays on the list, under its own Docker address", skip, () => clientMember(async (fixture) => {
  const gemini = [container("cliproxyapi", CODEX_IMAGE, "cliproxyapi-data"), volume("cliproxyapi-data")];
  await arrive(fixture, [...ownCodex(true), ...gemini]);
  await leave(fixture);
  // Gemini was removed on the machine that had the gateway meanwhile.
  await arrive(fixture, ownCodex(true));
  assert.deepEqual(await kept(fixture), [{ resources: gemini, dockerHost: newGateway.dockerHost }]);
  await leave(fixture);
  assert.deepEqual(await kept(fixture), [{ resources: [...gemini, ...ownCodex(true)], dockerHost: newGateway.dockerHost }]);
  const elsewhere = "ssh://someone@other-docker";
  await arrive(fixture, ownCodex(true), elsewhere);
  await leave(fixture);
  assert.deepEqual((await kept(fixture))?.map((moved) => [moved.dockerHost, moved.resources.length]), [[newGateway.dockerHost, 6], [elsewhere, 4]]);
}));

/** As an install on this machine would record it. */
async function record(fixture: Fixture, resources: NewGatewayMachine["resources"]) {
  const saved = await json(fixture.paths.recordPath) as InstallRecord;
  const signedIn = resources.some((resource) => resource.name === "codex-lb");
  saved.modelGateway = { resources, publicCaPath: join(dirname(fixture.paths.recordPath), "model-gateway", "teamclaude-ca.pem"),
    ...(signedIn ? { codexOnboarding: { confirmed: true, containerId: fakeContainerId("codex-lb") } } : {}) };
  await writeFile(fixture.paths.recordPath, JSON.stringify(saved));
}

void test("an owner's codex-lb made after Cairn's left stays, through another move and the uninstall", skip, () => clientMember(async (fixture) => {
  const teamclaude = ownCodex(true).slice(0, 2);
  await arrive(fixture, ownCodex(true));
  await leave(fixture);
  await arrive(fixture, teamclaude);
  await record(fixture, [...teamclaude, ...ownCodex(false).slice(2)]);
  await leave(fixture);
  const containers = new Map([["teamclaude", CLAUDE_IMAGE], ["codex-lb", CODEX_IMAGE]]);
  const volumes = new Set(["teamclaude-data", "codex-lb-data"]);
  await removeRecorded(fixture, containers, volumes);
  assert.deepEqual([[...containers.keys()], [...volumes]], [["codex-lb"], ["codex-lb-data"]]);
}));

void test("a gateway entry a client still records is kept when the gateway arrives", skip, () => clientMember(async (fixture) => {
  const gemini = [container("cliproxyapi", CODEX_IMAGE, "cliproxyapi-data"), volume("cliproxyapi-data")];
  await record(fixture, gemini);
  await arrive(fixture, ownCodex(true));
  assert.deepEqual(await kept(fixture), [{ resources: gemini, dockerHost: newGateway.dockerHost }]);
}));

void test("the same plan applied again after a partial write finishes it", skip, () => clientMember(async (fixture) => {
  const plan = await planned(toNewGateway(fixture));
  const stateRoot = configSchema.parse(await json(fixture.paths.configPath)).connector!.paths.stateRoot;
  await chmod(stateRoot, 0o500);
  await assert.rejects(applyGatewayRoleFiles(plan, "darwin", fixture.context.environment));
  await chmod(stateRoot, 0o700);
  assert.equal((await applyGatewayRoleFiles(plan, "darwin", fixture.context.environment)).status, "written");
  assert.deepEqual(await bytes(plan), plan.files.map((file) => [file.path, file.after ?? "ENOENT"]));
}));

void test("an old machine with no saved ports gets the default client ports", skip, () => clientMember(async (fixture) => {
  const ports = async () => gatewayClientPorts(configSchema.parse(await json(fixture.paths.configPath)).connector!.modelGateway);
  const defaults = await ports();
  await arrive(fixture, ownCodex(true));
  await leave(fixture);
  assert.ok(Object.keys(defaults).length > 0);
  assert.deepEqual(await ports(), defaults);
}));

void test("an undo whose last removal fails says so and can be run again", skip, () => clientMember(async (fixture) => {
  const { environment } = fixture.context;
  const plan = await planned(toNewGateway(fixture));
  const before = await bytes(plan);
  await applyGatewayRoleFiles(plan, "darwin", fixture.context.environment);
  const removed = plan.files.find(file => file.before === null)!;
  let reads = 0;
  await assert.rejects(undoGatewayRoleFiles(environment, plan.move, "darwin", { ...nodeConfigWriteOperations,
    readSnapshot: async (path, decode) => {
      if (path === removed.path && ++reads === 3) await writeFile(path, "foreign bytes before unlink");
      return readConfigFileSnapshot(path, decode);
    },
  }), /changed after the check/u);
  assert.equal(await readFile(removed.path, "utf8"), "foreign bytes before unlink");
  await writeFile(removed.path, removed.after!);
  await undoGatewayRoleFiles(environment, plan.move, "darwin");
  await confirmGatewayRoleRollback(environment, plan.move);
  await chmod(dirname(plan.savedPath), 0o500);
  await assert.rejects(forgetGatewayRoleChange(environment, plan.move, "went-back"));
  await chmod(dirname(plan.savedPath), 0o700);
  await forgetGatewayRoleChange(environment, plan.move, "went-back");
  assert.deepEqual(await bytes(plan), before);
  assert.equal((await undoGatewayRoleFiles(environment, plan.move, "darwin")).status, "nothing-saved");
}));

void test("a member restart shows its step while it waits", skip, () => clientMember(async (fixture) => {
  await applyGatewayRoleFiles(await planned(toNewGateway(fixture)), "darwin", fixture.context.environment);
  const written: string[] = [];
  await restartGatewayRoleServices({ ...fixture.context, progress: { isTerminal: false, write: (text) => written.push(text) } });
  assert.ok(written.includes("cairn: waiting for services to start\n"), written.join(""));
}));

void test("gateway restart names an invalid config without printing its contents", skip, () => clientMember(async (fixture) => {
  const { configPath } = fixture.paths;
  await writeFile(configPath, "private malformed config");
  const result = await restartGatewayRoleServices(fixture.context);
  assert.deepEqual(result, { status: "refused", reason: `The config at ${configPath} is not valid JSON.` });
}));

void test("a member restart that the supervisor refuses, or that never comes up, is refused", skip, () => clientMember(async (fixture) => {
  await applyGatewayRoleFiles(await planned(toNewGateway(fixture)), "darwin", fixture.context.environment);
  const down = await restartGatewayRoleServices({ ...fixture.context, member: { ...fixture.context.member, readiness: () => Promise.resolve(false) } });
  assert.match(down.status === "refused" ? down.reason : down.status, /did not start/u);
  fixture.launchctl.bootstrapFailureLabels.add("cairn.connector");
  const failed = await restartGatewayRoleServices(fixture.context);
  assert.match(failed.status === "refused" ? failed.reason : failed.status, /cairn\.connector/u);
}));

void test("a member restart keeps the claude its connector ran when the login shell now finds another", skip, async () => {
  let root = "";
  await clientMember(async (fixture) => {
    const moved = agentDesk(root);
    await moved.install({ claude: "b" });
    fixture.launchctl.control.resolveCli = moved.resolveCli;
    await applyGatewayRoleFiles(await planned(toNewGateway(fixture)), "darwin", fixture.context.environment);
    const restarted = await restartGatewayRoleServices({ ...fixture.context, member: { ...fixture.context.member, resolveCli: moved.resolveCli } });
    assert.equal(restarted.status, "running", restarted.status === "refused" ? restarted.reason : "");
    const plist = await readFile(join(fixture.root, "agents", "cairn.connector.plist"), "utf8");
    const folders = /<key>PATH<\/key><string>([^<]*)<\/string>/u.exec(plist)![1]!.split(":");
    assert.equal(folders.find((folder) => folder === moved.folder("a") || folder === moved.folder("b")), moved.folder("a"));
  }, async (fixture) => {
    root = fixture.root;
    const desk = agentDesk(root);
    await desk.install({ claude: "a" });
    fixture.launchctl.control.resolveCli = desk.resolveCli;
    return { ...fixture.context, member: { ...fixture.context.member, resolveCli: desk.resolveCli } };
  });
});

type Host = Readonly<{ fixture: Awaited<ReturnType<typeof prepareHostFixture>>; context: Parameters<typeof runInstall>[1]; environment: NodeJS.ProcessEnv;
  paths: ReturnType<typeof resolveHostInstallPaths>; servicePrefix: string }>;

/** A host a real install left with its gateway on `gateway-node`. */
async function gatewayHost(body: (host: Host) => Promise<void>, desk?: (root: string) => Promise<ReturnType<typeof agentDesk>>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-role-host-")));
  try {
    const repositoryRoot = join(root, "repository");
    await mkdir(repositoryRoot);
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const environment = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
    const servicePrefix = `cairn-sandbox-${randomUUID().slice(0, 8)}.`;
    const fixture = await prepareHostFixture({ docker: ABSENT_DOCKER, platform: "darwin", repositoryRoot, runningNodeVersion: "v22.23.4", environment, host: { servicePrefix } });
    const agents = await desk?.(root);
    if (agents !== undefined) fixture.launchctl.control.resolveCli = agents.resolveCli;
    const context = { ...fixture.context, host: { ...fixture.context.host, ...(agents === undefined ? {} : { resolveCli: agents.resolveCli }), modelRelayDigest: () => "a".repeat(64),
      tunnelStrays: () => Promise.resolve({ outcomes: [], reported: [] }) } };
    const credentials = join(root, "tunnel.json");
    await writeFile(credentials, "{}");
    const domain = ["example", "test"].join(".");
    const installed = await runInstall({ role: "host", nodeId: "host-node", browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`,
      reviewResearchHost: "research-node", overwrite: false, tunnelId: randomUUID(), tunnelCredentialsFile: credentials,
      modelGatewayMachine: "gateway-node", relayHostname: `relay.${domain}`, modelGatewayKinds: ["claude", "codex"] }, context);
    assert.equal(installed.status, "written", installed.status === "refused" ? installed.reason : "");
    await body({ fixture, context, environment, paths: resolveHostInstallPaths(environment, "host-node"), servicePrefix });
  } finally { await rm(root, { recursive: true, force: true }); }
}

void test("a host names the new gateway machine, takes it over and hands it back, and a rerun changes nothing", skip, () => gatewayHost(async ({ fixture, context, environment, paths, servicePrefix }) => {
    const relay = async () => (await json(paths.configPath) as { modelRelay: { gatewayNodeId: string } }).modelRelay.gatewayNodeId;
    const { dockerHost, ...localGateway } = newGateway;
    assert.ok(dockerHost);
    for (const request of [
      { move: move("gateway-node", "host-node"), environment, platform: "darwin" as const, claudeCa: CA, newGateway: localGateway },
      { move: move("host-node", "gateway-node"), environment, platform: "darwin" as const, claudeCa: CA },
    ]) {
      const plan = await planned(request);
      assert.equal((await applyGatewayRoleFiles(plan, "darwin", environment)).status, "written");
      const restarted = await restartGatewayRoleServices(context);
      assert.deepEqual(restarted, { status: "running", services: ["sidecar", "connector", "relay"].map((name) => `${servicePrefix}${name}`) });
      const files = await bytes(plan);
      const calls = fixture.launchctl.calls.length;
      const rerun = await runInstall({ role: "host", nodeId: "host-node", overwrite: false }, context);
      assert.equal(rerun.status, "written", rerun.status === "refused" ? rerun.reason : "");
      assert.equal(await relay(), request.move.to);
      assert.deepEqual(await bytes(plan), files);
      assert.equal(fixture.launchctl.calls.slice(calls).filter((call) => call[1] === "bootstrap" || call[1] === "bootout").length, 0);
      await rm(plan.savedPath);
    }
}));

void test("a host that is neither side moves its relay, its answers, its certificate line and an explicit usage machine", skip, () => gatewayHost(async ({ context, environment, paths }) => {
  const config = await json(paths.configPath) as { sidecar: { providerUsage?: object } };
  config.sidecar.providerUsage = { codex: { mode: "explicit", nodeId: "gateway-node" } };
  await writeFile(paths.configPath, JSON.stringify(config));
  const caPath = join(paths.cairnState, "model-gateway", "fleet-claude-ca.pem");
  await mkdir(dirname(caPath), { recursive: true });
  await writeFile(caPath, `# cairn-gateway-node: gateway-node\n${CA}`);
  const domain = ["example", "test"].join(".");
  await saveAnswers(environment, { version: 1, role: "host", nodeId: "host-node", agents: ["claude"], gatewayKinds: ["claude", "codex"],
    destination: { hostNodeId: "host-node", uplinkUrl: `wss://uplink.${domain}/connector`, reviewResearchHost: "research-node", modelGatewayMachine: "gateway-node" },
    cloudflare: { domain, browserHostname: `browser.${domain}`, uplinkHostname: `uplink.${domain}`, relayHostname: `relay.${domain}`, allowedEmail: `someone@${domain}` } });
  const { entry, request } = await openRoleMove({ move: move("gateway-node", "third-node"), environment, platform: "darwin" });
  const step = gatewayMoveRoleStep({ ...request, operations: nodeConfigWriteOperations });
  assert.equal((await step.apply()).status, "written");
  const after = await json(paths.configPath) as { modelRelay: { gatewayNodeId: string }; sidecar: { providerUsage: object } };
  assert.equal(after.modelRelay.gatewayNodeId, "third-node");
  assert.deepEqual(after.sidecar.providerUsage, { codex: { mode: "explicit", nodeId: "third-node" } });
  assert.match(await readFile(caPath, "utf8"), /^# cairn-gateway-node: third-node\n/u);
  await recordMoveOutcome(entry, "went-back", environment);
  assert.equal((await step.undo()).status, "restart-pending");
  assert.equal((await restartGatewayRoleServices(context)).status, "running");
  assert.equal((await step.confirmRestart()).status, "restarted");
  await rm(caPath);
  const bare = await planGatewayRoleChange({ move: move("gateway-node", "third-node"), environment, platform: "darwin" });
  assert.match(bare.status === "refused" ? bare.reason : bare.status, /certificate/u);
  await applyGatewayRoleFiles(await planned({ move: move("gateway-node", "third-node"), environment, platform: "darwin", claudeCa: CA }), "darwin", environment);
  assert.match(await readFile(caPath, "utf8"), /^# cairn-gateway-node: third-node\n/u);
  assert.equal((await json(resolveSetupAnswersPath(environment)) as { destination: { modelGatewayMachine: string } }).destination.modelGatewayMachine, "third-node");
}));

void test("a host restart is refused when the host is not ready, or its sidecar is not a new process", skip, () => gatewayHost(async ({ context, environment }) => {
  await applyGatewayRoleFiles(await planned({ move: move("gateway-node", "third-node"), environment, platform: "darwin", claudeCa: CA }), "darwin", environment);
  const unready = await restartGatewayRoleServices({ ...context, host: { ...context.host, readiness: () => Promise.resolve({ ready: false, reason: "the sidecar keeps ending" }) } });
  assert.match(unready.status === "refused" ? unready.reason : unready.status, /keeps ending/u);
  const stale = await restartGatewayRoleServices({ ...context, host: { ...context.host, clock: new SteppedAdmissionClock() },
    hostAdmission: { ...context.hostAdmission, inspectService: (() => Promise.resolve({ loaded: true, running: true, pid: 7 })) as never } });
  assert.match(stale.status === "refused" ? stale.reason : stale.status, /new owned running process/u);
}));

void test("a host restart keeps the claude its connector ran when the login shell now finds another", skip, async () => {
  let desk: ReturnType<typeof agentDesk> | undefined;
  await gatewayHost(async ({ fixture, context, environment, servicePrefix }) => {
    // A second desk, so the old program stays on disk.
    const moved = agentDesk(dirname(desk!.folder("a")));
    await moved.install({ claude: "b" });
    fixture.launchctl.control.resolveCli = moved.resolveCli;
    await applyGatewayRoleFiles(await planned({ move: move("gateway-node", "third-node"), environment, platform: "darwin", claudeCa: CA }), "darwin", environment);
    const restarted = await restartGatewayRoleServices({ ...context, host: { ...context.host, resolveCli: moved.resolveCli } });
    assert.equal(restarted.status, "running", restarted.status === "refused" ? restarted.reason : "");
    const call = fixture.launchctl.calls.findLast((entry) => entry[1] === "bootstrap" && entry.at(-1)!.endsWith(`${servicePrefix}connector.plist`))!;
    const folders = /<key>PATH<\/key><string>([^<]*)<\/string>/u.exec(await readFile(call.at(-1)!, "utf8"))![1]!.split(":");
    assert.equal(folders.find((folder) => folder === desk!.folder("a") || folder === desk!.folder("b")), desk!.folder("a"));
  }, async (root) => {
    desk = agentDesk(root);
    await desk.install({ claude: "a" });
    return desk;
  });
});
