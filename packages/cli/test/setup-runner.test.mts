import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import fc from "fast-check";
import { SteppedClock } from "./support/setup-clock.mts";
import { setupProcessTree } from "./support/setup-process-tree.mts";
import { waitFor } from "./support/processes.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS, REPOSITORY } from "./support/backup-sandbox.mts";
import { tryTakeRunLock } from "@cairn/host-service";
import { resolveSetupLockPath } from "@cairn/contract/install-config";
import { setupMemberSteps } from "../src/setup-member.ts";
import { createSetupHostRuntime } from "../src/setup-host-runtime.ts";
import { runMemberInstall } from "../src/install-member.ts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import type { SetupMemberRuntime } from "../src/setup-member-runtime.ts";
import type { SetupHandoffs } from "../src/setup-handoffs.ts";
import type { SetupCheck, SetupStep, SetupResult } from "../src/setup-runner.ts";
import { memberHandoffPath } from "../src/member-handoff-guard.ts";
import { HostLauncherUpdateFailed, SetupStepFailed } from "../src/setup-types.ts";
import { SetupToolConflict } from "../src/setup-tool-spec.ts";
import { ConfigResolutionError } from "@cairn/contract/config";
import { ConfigPublicationError } from "@cairn/contract/config-writer";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { readInstallRecord, writeInstallRecord } from "../src/host-install-record.ts";
import { OutsideCommandFailure } from "../src/outside-command.ts";
import { checkSetupMember } from "../src/setup-member-runtime.ts";
import { memberFixture, memberRequest } from "./member-install-fixture.mts";

const { pinnedNodeStep, runSetupSteps } = await import("../src/setup-runner.ts");
const { runToolProgram } = await import("../src/setup-tool-platform.ts");

const done: SetupCheck = { state: "done-and-ours" };
const absent: SetupCheck = { state: "absent" };
const quiet = { print: () => undefined };
function deferred<Value = void>() { return Promise.withResolvers<Value>(); }
async function fixture(context: { after(cleanup: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "cairn-setup-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, ".nvmrc"), "22.23.4\n");
  return { answers: {}, environment: { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") }, platform: process.platform, repositoryRoot: root };
}
async function waitForSetupUnlock(input: Awaited<ReturnType<typeof fixture>>, signal: AbortSignal): Promise<void> {
  const lockPath = resolveSetupLockPath(input.environment);
  const lock = await waitFor(async () => {
    const attempt = await tryTakeRunLock(lockPath);
    if (attempt.kind === "busy") return undefined;
    if (attempt.kind !== "held") assert.fail(attempt.message);
    return attempt.lock;
  }, "cancelled setup to release its lock", signal);
  lock.release();
}
function step(reading: SetupCheck, action: SetupStep["action"] = () => Promise.resolve()): SetupStep {
  return { id: "sample", applies: () => true, check: () => Promise.resolve(reading), action };
}

await test("each check state determines whether action is allowed", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const input = await fixture(context);
  for (const reading of [done, absent, { state: "conflicting", reason: "Other owner." }, { state: "unknown", reason: "Offline." }] as const) {
    let actions = 0;
    const result = await runSetupSteps([step(reading, () => { actions += 1; return Promise.resolve(); })], input, quiet);
    assert.equal(actions, reading.state === "absent" ? 1 : 0);
    assert.equal(result.exitCode, reading.state === "done-and-ours" ? 0 : 1);
  }
});
await test("unknown exceptions and malformed checks never act; stop prevents later steps", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const input = await fixture(context);
  for (const value of [new Error("secret server output credential=synthetic-secret"), "credential=synthetic-secret", new SetupStepFailed(" "), null, {}, { state: "unknown", reason: 42 }, { state: "unknown", reason: "" }]) {
    const lines: string[] = [];
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the string case checks a non-Error rejection
    const probe = () => value instanceof Error || typeof value === "string" ? Promise.reject(value) : Promise.resolve(value as SetupCheck);
    const result: SetupResult = await runSetupSteps([{ ...step(absent), check: probe, action: () => assert.fail("must not act") }, { ...step(done), id: "later", check: () => assert.fail("must stop") }], input, { print: line => lines.push(line) });
    assert.equal(result.exitCode, 1);
    assert.equal(result.check?.state, "unknown");
    assert.doesNotMatch(JSON.stringify({ result, lines }), /secret server|synthetic-secret/);
  }
});
await test("public check and action failures retain the step and reason without exposing causes", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const input = await fixture(context);
  const diagnostics: { phase: string; actual: string | undefined; expected: string }[] = [];
  for (const failure of [new SetupStepFailed("Check the installed member key."), new SetupToolConflict("Profile is not writable"), new ConfigResolutionError("Set HOME to an absolute directory.")]) {
    Object.defineProperty(failure, "cause", { value: new Error("credential=synthetic-secret") });
    for (const phase of ["check", "action"] as const) {
      const lines: string[] = [];
      const candidate: SetupStep = { ...step(absent), ...(phase === "check" ? { check: () => Promise.reject(failure) } : { action: () => Promise.reject(failure) }) };
      const result: SetupResult = await runSetupSteps([candidate, { ...step(done), id: "later", check: () => assert.fail("must stop") }], input, { print: line => lines.push(line) });
      assert.equal(result.exitCode, 1);
      assert.equal(result.stepId, "sample");
      diagnostics.push({ phase, actual: result.reason, expected: failure.message });
      assert.deepEqual(lines, [`sample: ${result.reason}`]);
      assert.doesNotMatch(JSON.stringify({ result, lines }), /synthetic-secret/);
    }
  }
  assert.deepEqual(diagnostics.map(({ phase, actual }) => ({ phase, reason: actual })), diagnostics.map(({ phase, expected }) => ({ phase, reason: expected })));
});
await test("a failed action reads back once, never retries, and reports the read-back's reason or a generic one", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const input = await fixture(context);
  for (const after of [done, absent, { state: "unknown", reason: "Check the installed member key." }, { state: "conflicting", reason: "Different owner." }] as const) {
    const lines: string[] = [];
    let checks = 0;
    let actions = 0;
    const result: SetupResult = await runSetupSteps([{ ...step(absent), check: () => Promise.resolve(++checks === 1 ? absent : after), action: () => { actions += 1; return Promise.reject(new Error("credential=synthetic-secret")); } }], input, { print: line => lines.push(line) });
    assert.deepEqual([checks, actions, result.exitCode], [2, 1, after.state === "done-and-ours" ? 0 : 1]);
    assert.deepEqual(lines, [`sample: ${"reason" in after ? after.reason : after.state === "absent" ? "Step action failed." : "Checked"}`]);
    assert.doesNotMatch(JSON.stringify({ result, lines }), /synthetic-secret/);
  }
});
await test("setup reports a failed launcher refresh even if another writer repairs it before read-back", async context => {
  const input = await fixture(context);
  let checks = 0;
  const action = () => Promise.reject(new HostLauncherUpdateFailed("Cannot update the Cairn launcher."));
  const result = await runSetupSteps([{ ...step(absent, action), check: () => Promise.resolve(++checks === 1 ? absent : done) }], input, quiet);
  assert.deepEqual([result.exitCode, result.check?.state, result.reason], [1, "unknown", "Cannot update the Cairn launcher."]);
});
await test("CAI-6940 the gateway step stops without a read-back on an unconfirmed record write", async (context) => {
  const input = await fixture(context);
  const setup = { ...input, answers: {} as SetupAnswers, platform: "darwin" as const };
  const request = { role: "host" as const, nodeId: "host", overwrite: false };
  const recordPath = resolveHostInstallPaths(setup.environment, request.nodeId).recordPath;
  await writeInstallRecord(recordPath, { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null,
    modelGateway: { publicCaPath: join(input.repositoryRoot, "ca.pem"), resources: [{ kind: "volume", name: "fixture-data", created: true }] } });
  const failure = new ConfigPublicationError("unconfirmed", `unconfirmed: move at ${recordPath}`);
  const host = createSetupHostRuntime({ ...setup, docker: ABSENT_DOCKER }, () => undefined, {
    gatewayCheck: () => Promise.resolve(absent), install: () => Promise.reject(failure) });
  let checks = 0;
  const result = await runSetupSteps([{ id: "host-gateway", applies: () => true, check: () => { checks += 1; return Promise.resolve(absent); },
    action: (_input, _handoffs, signal) => host.gateway!.finish(request, () => host.install(request, () => undefined, signal), signal) }], setup, quiet);
  assert.deepEqual([result.exitCode, result.reason, checks], [1, failure.message, 1]);
});
await test("installer refusals reach setup output without replaying credentials or suggesting a blind retry", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const input = await fixture(context);
  const answers: SetupAnswers = { version: 1, role: "member", nodeId: "member-node", agents: ["codex"], gatewayKinds: [],
    destination: { hostNodeId: "host", uplinkUrl: "ws://127.0.0.1:8422/connector", reviewResearchHost: "host", corpusRepository: REPOSITORY, modelGatewayMachine: null } };
  const setup = { ...input, answers, platform: "darwin" as const };
  const refusal = { status: "refused" as const, reason: "AIDB_* overrides are refused before any member writes" };
  const member: SetupMemberRuntime = { check: () => Promise.resolve(absent), admission: () => assert.fail("must not wait for admission"),
    readCorpus: () => assert.fail("No corpus read expected"), legacySnapshots: () => assert.fail("No cleanup expected"), removeLegacySnapshots: () => assert.fail("No cleanup expected"),
    install: (request) => runMemberInstall(request, { ...setup, docker: ABSENT_DOCKER, runningNodeVersion: process.versions.node,
      environment: { ...setup.environment, AIDB_TEST_OVERRIDE: "private-override-value" }, print: () => assert.fail("must refuse before printing credentials") }) };
  const install = setupMemberSteps({ runtime: () => member, print: () => assert.fail("must not print credentials") }).find(candidate => candidate.id === "member-install")!;
  const host = createSetupHostRuntime({ ...setup, docker: ABSENT_DOCKER }, () => assert.fail("must not print credentials"), { install: () => Promise.resolve(refusal) });
  const candidates: SetupStep<SetupAnswers>[] = [install, { ...install, id: "host-install", action: (_input, _handoffs, signal) => host.install({ role: "host", nodeId: "host", overwrite: false }, () => undefined, signal) }];
  for (const candidate of candidates) {
    const lines: string[] = [];
    const result = await runSetupSteps([candidate], setup, { print: line => lines.push(line) });
    assert.equal(result.exitCode, 1, candidate.id);
    assert.equal(result.reason, refusal.reason, candidate.id);
    assert.deepEqual(lines, [`${candidate.id}: ${refusal.reason}`]);
    assert.doesNotMatch(JSON.stringify({ result, lines }), /private-override-value|Rerun setup|passphrase|cairn admit/u);
  }
});
async function memberApproval(context: TestContext, approve: boolean) {
  const input = await fixture(context);
  const answers: SetupAnswers = { version: 1, role: "member", nodeId: "member-node", agents: ["codex"], gatewayKinds: [],
    destination: { hostNodeId: "host", uplinkUrl: "ws://127.0.0.1:8422/connector", reviewResearchHost: "host", corpusRepository: REPOSITORY, modelGatewayMachine: null } };
  const clock = new SteppedClock();
  const waiting = deferred();
  const observing = deferred();
  let reading = absent;
  const member: SetupMemberRuntime = {
    check: () => Promise.resolve(reading), admission: () => assert.fail("No terminal handoff expected"),
    readCorpus: () => assert.fail("No corpus read expected"), legacySnapshots: () => assert.fail("No cleanup expected"), removeLegacySnapshots: () => assert.fail("No cleanup expected"),
    install: async (_request, signal, _print, waitForApproval) => {
      const prepare = deferred();
      const abortPreparation = () => prepare.reject(signal.reason as Error);
      signal.addEventListener("abort", abortPreparation, { once: true });
      clock.set(prepare.resolve, 595_000);
      waiting.resolve();
      try { await prepare.promise; } finally { signal.removeEventListener("abort", abortPreparation); }
      const wait = () => new Promise<Awaited<ReturnType<SetupMemberRuntime["install"]>>>((resolve, reject) => {
        const abort = () => { clock.clear(timer); reject(signal.reason as Error); };
        const timer = clock.set(() => {
          signal.removeEventListener("abort", abort);
          if (approve) {
            reading = done;
            resolve({ status: "written", role: "member", configPath: join(input.repositoryRoot, "config"), nodeId: answers.nodeId });
          } else resolve({ status: "refused", admissionKind: "approval-pending", reason: "Approval pending." });
        }, 55_000 + (approve ? 599_999 : 600_000));
        signal.addEventListener("abort", abort, { once: true });
      });
      const result = waitForApproval ? waitForApproval(wait) : wait();
      observing.resolve();
      return result;
    },
  };
  const install = setupMemberSteps({ runtime: () => member, print: quiet.print }).find(candidate => candidate.id === "member-install")!;
  const lines: string[] = [];
  const running = runSetupSteps([install], { ...input, answers }, { clock, print: line => lines.push(line) });
  await waiting.promise;
  clock.advance(595_000);
  await observing.promise;
  clock.advance(655_000);
  return { result: await running, lines };
}
async function registrySetup(context: TestContext) {
  const input = await memberFixture();
  context.after(input.close);
  const answers: SetupAnswers = { version: 1, role: "member", nodeId: memberRequest.nodeId!, agents: ["codex"], gatewayKinds: [],
    destination: { hostNodeId: "host", uplinkUrl: memberRequest.uplinkUrl!, reviewResearchHost: memberRequest.reviewResearchHost!, corpusRepository: REPOSITORY, modelGatewayMachine: null } };
  input.control.admission = { kind: "admitted", nodeId: answers.nodeId };
  const helper = join(input.paths.home, ".claude", "bin", "install-models-env.mts");
  const registry = join(input.context.environment.XDG_CONFIG_HOME!, "cairn", "models.env");
  await mkdir(dirname(helper), { recursive: true });
  await mkdir(dirname(registry), { recursive: true });
  const model = "gpt-6.2-sol";
  await writeFile(registry, `MODEL_LANE_X=${model}\n`);
  await writeFile(registry + ".installed.json", JSON.stringify({ version: 1, template: registry, host: "fixture-member",
    templateCommit: null, writtenAt: new Date().toISOString(), values: { MODEL_LANE_X: model } }));
  const check = (admissionOnly = false) => checkSetupMember(memberRequest, input.context, new AbortController().signal, admissionOnly);
  const record = () => readInstallRecord(input.paths.recordPath, []);
  const run = async (runTool?: NonNullable<typeof input.context.member>["runTool"]) => {
    const member: SetupMemberRuntime = {
      check: (request, signal) => checkSetupMember(request, input.context, signal),
      install: (request, signal) => runMemberInstall(request, { ...input.context, member: { ...input.context.member, signal, guidedSetup: true,
        ...(runTool === undefined ? {} : { runTool }) } }),
      admission: () => assert.fail("Already admitted"), readCorpus: () => assert.fail("No corpus read expected"),
      legacySnapshots: () => assert.fail("No cleanup expected"), removeLegacySnapshots: () => assert.fail("No cleanup expected"),
    };
    const install = setupMemberSteps({ runtime: () => member, print: quiet.print }).find(candidate => candidate.id === "member-install")!;
    const lines: string[] = [];
    const result = await runSetupSteps([install], { ...input.context, answers }, { print: line => lines.push(line) });
    return { ...result, lines };
  };
  return { input, helper, check, record, run };
}

for (const failure of [4, 5, 6, "spawn failure", "cancelled", "killed"] as const) {
  await test(`member setup retries registry failure: ${failure}`, async context => {
    const fixture = await registrySetup(context);
    const logPath = join(fixture.input.root, "command.log");
    const checkpoint = join(fixture.input.root, "registry-checkpoint");
    await writeFile(fixture.helper, failure === "killed" ? `
      import { readFileSync, writeFileSync } from "node:fs";
      const record = JSON.parse(readFileSync(${JSON.stringify(fixture.input.paths.recordPath)}, "utf8"));
      writeFileSync(${JSON.stringify(checkpoint)}, String(record.modelRegistry));
      process.kill(process.pid, "SIGKILL");
    `
      : `process.exitCode = ${typeof failure === "number" ? failure : 4};\n`);
    const runTool = failure === "spawn failure" || failure === "cancelled" ? async (_program: string, args: readonly string[]) => {
      assert.deepEqual(args, [fixture.helper]);
      assert.equal((await fixture.record()).modelRegistry, "pending");
      const cause = failure === "cancelled" ? new DOMException("Cancelled", "AbortError") : new Error("Cannot spawn");
      throw new OutsideCommandFailure(failure, logPath, cause);
    } : undefined;
    const failed = await fixture.run(runTool);
    assert.deepEqual([failed.exitCode, failed.lines.includes("member-install: Checked")], [1, false]);
    assert.match(failed.reason!, typeof failure === "number" ? new RegExp(`exited ${failure}.*Log: `, "u") : /Log: /u);
    if (runTool !== undefined) assert.ok(failed.reason!.endsWith(logPath));
    if (failure === "killed") assert.equal(await readFile(checkpoint, "utf8"), "pending");
    assert.equal((await fixture.record()).modelRegistry, "pending");
    assert.equal((await fixture.check()).state, "absent");
    assert.equal((await fixture.check(true)).state, "done-and-ours");
    await writeFile(fixture.helper, "");
    assert.deepEqual([(await fixture.run()).exitCode, (await fixture.record()).modelRegistry], [0, "installed"]);
  });
}

await test("member setup checks legacy and skipped records against helper presence and retries pending", async context => {
  const fixture = await registrySetup(context);
  assert.equal((await fixture.run()).exitCode, 0);
  const skipped = await fixture.record();
  assert.equal(skipped.modelRegistry, "skipped");
  const legacy = { ...skipped };
  delete legacy.modelRegistry;
  await writeInstallRecord(fixture.input.paths.recordPath, legacy);
  assert.equal((await fixture.check()).state, "done-and-ours");
  await writeFile(fixture.helper, "");
  assert.equal((await fixture.check()).state, "absent");
  await writeInstallRecord(fixture.input.paths.recordPath, skipped);
  assert.equal((await fixture.check()).state, "absent");
  assert.deepEqual([(await fixture.run()).exitCode, (await fixture.record()).modelRegistry], [0, "installed"]);
  const { input, helper } = fixture;
  await writeFile(helper, "process.exitCode = 6;");
  const again = await runMemberInstall(memberRequest, { ...input.context, print: quiet.print, member: { ...input.context.member, guidedSetup: true } });
  assert.equal(again.status, "written", again.status === "refused" ? again.reason : "");
  assert.equal((await fixture.record()).modelRegistry, "installed");
  await writeInstallRecord(fixture.input.paths.recordPath, { ...skipped, modelRegistry: "pending" });
  await rm(fixture.helper);
  assert.equal((await fixture.check()).state, "absent");
  assert.equal((await fixture.check(true)).state, "done-and-ours");
  assert.deepEqual([(await fixture.run()).exitCode, (await fixture.record()).modelRegistry], [0, "skipped"]);
  await rm(dirname(fixture.helper), { recursive: true });
  await writeFile(dirname(fixture.helper), "");
  assert.equal((await fixture.check()).state, "done-and-ours", "ENOTDIR means the helper is absent");
});

await test("member setup admits approval near the end of the window", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const { result, lines } = await memberApproval(context, true);
  assert.deepEqual([result.exitCode, lines], [0, ["member-install: Checked"]]);
});
await test("member setup reports expiry when the approval window closes", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const { result, lines } = await memberApproval(context, false);
  assert.deepEqual([result.exitCode, lines], [3, ["member-install: Approval timed out. Rerun setup and approve the new request."]]);
});
await test("answers mode and missing TTY return human exit with step and action", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const input = await fixture(context);
  for (const options of [{ mode: "answers" as const, isTTY: true }, { isTTY: false }]) {
    const lines: string[] = [];
    const result: SetupResult = await runSetupSteps([step(absent, async (_input, handoffs) => { await handoffs.terminal("Sign in to Codex.", "never-start-this", []); })], input, { ...options, print: (line) => lines.push(line) });
    assert.equal(result.exitCode, 3);
    assert.equal(result.stepId, "sample");
    assert.match(lines.join("\n"), /sample: Sign in to Codex\./);
  }
});
await test("cancelled write reads back and keeps lock until the writer settles", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const input = await fixture(context);
  const started = deferred();
  const finish = deferred();
  const controller = new AbortController();
  let checks = 0;
  const running = runSetupSteps([{ ...step(absent), check: () => Promise.resolve(++checks === 1 ? absent : done), action: async () => { started.resolve(); await finish.promise; } }], input, { ...quiet, signal: controller.signal });
  await started.promise;
  controller.abort();
  const result = await running;
  assert.equal(result.exitCode, 130);
  assert.equal(result.check?.state, "done-and-ours");
  assert.equal((await tryTakeRunLock(resolveSetupLockPath(input.environment))).kind, "busy");
  finish.resolve();
  await finish.promise;
  await waitForSetupUnlock(input, context.signal);
  assert.equal((await runSetupSteps([step(done)], input, quiet)).exitCode, 0);
});
await test("CAI-4909: a cancelled step that undoes its own work is waited for before setup returns", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const input = await fixture(context);
  const started = deferred();
  const undo = deferred();
  const controller = new AbortController();
  const order: string[] = [];
  let checks = 0;
  const running = runSetupSteps([{ ...step(absent), finishesAfterCancel: true, check: () => Promise.resolve(++checks === 1 ? absent : done),
    action: async () => { started.resolve(); await undo.promise; order.push("undone"); } }], input, { ...quiet, signal: controller.signal });
  const returned = running.then(result => { order.push("returned"); return result; });
  await started.promise;
  controller.abort();
  // The runner abandons an ordinary step within these turns.
  for (let turn = 0; turn < 20; turn += 1) await new Promise<void>(resolve => setImmediate(resolve));
  undo.resolve();
  assert.equal((await returned).exitCode, 130);
  assert.deepEqual(order, ["undone", "returned"]);
  await waitForSetupUnlock(input, context.signal);
});
await test("CAI-4909: a cancelled setup still prints that the old Herdr could not be restarted", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const reason = "Take-over failed: cancelled. The old Herdr could not be restarted: Bootstrap failed. Rerun with --take-over-herdr.";
  const lines: string[] = [];
  const controller = new AbortController();
  const answers: SetupAnswers = { version: 1, role: "member", nodeId: "member-node", agents: ["codex"], gatewayKinds: [],
    destination: { hostNodeId: "host", uplinkUrl: "ws://127.0.0.1:8422/connector", reviewResearchHost: "host", corpusRepository: REPOSITORY, modelGatewayMachine: null } };
  const runtime = { check: () => Promise.resolve(absent), install: () => { controller.abort(); return Promise.resolve({ status: "refused", reason }); } } as unknown as SetupMemberRuntime;
  const install = setupMemberSteps({ print: line => lines.push(line), runtime: () => runtime }).find(step => step.id === "member-install")!;
  await assert.rejects(install.action({ environment: {}, platform: "darwin", repositoryRoot: ".", answers }, {} as SetupHandoffs, controller.signal), { name: "AbortError" });
  assert.deepEqual(lines, [reason]);
});
await test("SIGHUP cancels setup and stops every process in the running tool group", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const cleanups: Array<() => Promise<void>> = [];
  const cleanup = { after: (callback: () => Promise<void>) => { cleanups.push(callback); } };
  context.after(async () => {
    const results = await Promise.allSettled(cleanups.map(async (callback) => callback()));
    const failures = results.flatMap(result => result.status === "rejected" ? [result.reason as unknown] : []);
    if (failures.length > 0) throw new AggregateError(failures, "Setup fixture cleanup failed");
  });
  const input = await fixture(cleanup);
  const tree = await setupProcessTree(cleanup);
  const actionSignal = deferred<AbortSignal>();
  const running = runSetupSteps([{ ...step(absent), action: async (_input, _handoffs, signal) => {
    actionSignal.resolve(signal);
    await runToolProgram({ platform: process.platform, architecture: process.arch, environment: process.env, signal }, process.execPath, ["--input-type=module", "-e", tree.program], process.env);
  } }], input, quiet);
  let signal: AbortSignal | undefined;
  let observer: (() => void) | undefined;
  try {
    signal = await actionSignal.promise;
    await tree.connected;
    const observed = deferred<boolean>();
    observer = () => observed.resolve(signal?.aborted === true);
    process.once("SIGHUP", observer);
    tree.expectInterruption();
    process.emit("SIGHUP");
    assert.equal(await observed.promise, true);
    assert.equal((await running).exitCode, 130);
    await tree.waitForStopped();
    await waitForSetupUnlock(input, context.signal);
  } finally {
    if (observer !== undefined) process.off("SIGHUP", observer);
    process.emit("SIGTERM");
    await running;
  }
});
await test("stepped deadline bounds a hung check; no action and no early unlock", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const input = await fixture(context);
  const clock = new SteppedClock();
  const started = deferred();
  const finish = deferred<SetupCheck>();
  const running = runSetupSteps([{ ...step(absent), check: () => { started.resolve(); return finish.promise; }, action: () => assert.fail("unknown must not act") }], input, { ...quiet, clock });
  await started.promise;
  clock.step();
  assert.equal((await running).check?.state, "unknown");
  assert.equal((await tryTakeRunLock(resolveSetupLockPath(input.environment))).kind, "busy");
  finish.resolve(done);
  await finish.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
});
await test("the setup runner preserves the recovery instruction when the journal appears before lock acquisition", async context => {
  const input = await fixture(context);
  const attempt = await tryTakeRunLock(resolveSetupLockPath(input.environment));
  assert.equal(attempt.kind, "held");
  try { await writeFile(memberHandoffPath(input.environment), "{}"); }
  finally { attempt.lock.release(); }
  const result = await runSetupSteps([step(absent, () => assert.fail("Setup wrote during recovery"))], input, quiet);
  assert.equal(result.exitCode, 1);
  assert.equal(result.reason, "Recover the connector handoff first.");
});

await test("busy lock refuses; process death releases stale ownership", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const input = await fixture(context);
  const lockPath = resolveSetupLockPath(input.environment);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `import { tryTakeRunLock } from ${JSON.stringify(import.meta.resolve("@cairn/host-service"))}; const result = await tryTakeRunLock(process.argv[1]); process.send(result.kind); process.on('message', () => {});`, lockPath], { stdio: ["ignore", "ignore", "inherit", "ipc"], windowsHide: true });
  context.after(() => { child.kill("SIGKILL"); });
  assert.deepEqual(await once(child, "message"), ["held", undefined]);
  assert.equal((await runSetupSteps([step(done)], input, quiet)).exitCode, 1);
  const closed = once(child, "close");
  child.kill("SIGKILL");
  await closed;
  assert.equal((await runSetupSteps([step(done)], input, quiet)).exitCode, 0);
});
await test("real pinned Node check distinguishes matching, mismatched, missing and malformed pin", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const input = await fixture(context);
  assert.equal((await runSetupSteps([pinnedNodeStep("22.23.4")], input, quiet)).exitCode, 0);
  assert.equal((await runSetupSteps([pinnedNodeStep("26.3.0")], input, quiet)).check?.state, "conflicting");
  await writeFile(join(input.repositoryRoot, ".nvmrc"), "not-a-version");
  assert.equal((await runSetupSteps([pinnedNodeStep()], input, quiet)).check?.state, "unknown");
  await rm(join(input.repositoryRoot, ".nvmrc"));
  assert.equal((await runSetupSteps([pinnedNodeStep()], input, quiet)).check?.state, "unknown");
});
await test("timed-out local writer stays unresolved even when readback sees its resource", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const input = await fixture(context);
  const clock = new SteppedClock();
  const started = deferred();
  const finish = deferred();
  let reading = absent;
  const running = runSetupSteps([{ ...step(absent), check: () => Promise.resolve(reading), action: async () => { reading = done; started.resolve(); await finish.promise; } }], input, { ...quiet, clock });
  await started.promise;
  clock.step();
  const result = await running;
  assert.equal(result.exitCode, 1);
  assert.equal(result.check?.state, "unknown");
  assert.equal((await tryTakeRunLock(resolveSetupLockPath(input.environment))).kind, "busy");
  finish.resolve();
  await finish.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal((await runSetupSteps([step(done)], input, quiet)).exitCode, 0);
});
await test("raw Ctrl-C at a setup secret prompt ends the runner with exit 130", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const input = await fixture(context);
  const prompted = deferred();
  const terminal = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; if (raw) prompted.resolve(); return this; } });
  const original = Object.getOwnPropertyDescriptor(process, "stdin")!;
  Object.defineProperty(process, "stdin", { configurable: true, value: terminal });
  context.after(() => { Object.defineProperty(process, "stdin", original); terminal.destroy(); });
  const running = runSetupSteps([step(absent, async (_input, handoffs) => { await handoffs.secret("Token", () => assert.fail("must not consume")); })], input, { ...quiet, isTTY: true });
  await prompted.promise;
  terminal.write("\u0003");
  assert.equal((await running).exitCode, 130);
  assert.equal(terminal.isRaw, false);
  await waitForSetupUnlock(input, context.signal);
});
await test("generated completed step lists never repeat actions on a rerun", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const input = await fixture(context);
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }), async (initiallyDone) => {
    let actions = 0;
    const steps = initiallyDone.map((complete, index): SetupStep => ({ id: `step-${index}`, applies: () => true, check: () => Promise.resolve(complete ? done : absent), action: () => { complete = true; actions += 1; return Promise.resolve(); } }));
    assert.equal((await runSetupSteps(steps, input, quiet)).exitCode, 0);
    assert.equal((await runSetupSteps(steps, input, quiet)).exitCode, 0);
    assert.equal(actions, initiallyDone.filter((complete) => !complete).length);
  }), { numRuns: 20 });
});

function personWait(clock: SteppedClock, running: Promise<SetupResult>) {
  let polled = deferred();
  const set = clock.set.bind(clock);
  clock.set = (callback, milliseconds) => { const handle = set(callback, milliseconds); if (milliseconds === 1_000) polled.resolve(); return handle; };
  return async (): Promise<boolean> => {
    const outcome = await Promise.race([polled.promise.then(() => "polled"), running.then(() => "ended")]);
    polled = deferred();
    return outcome === "polled";
  };
}
await test("CAI-3195 a step waiting on the person, such as marker promotion, outlasts the step ceiling", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const input = await fixture(context);
  const clock = new SteppedClock();
  let promoted = false;
  const reading = () => Promise.resolve(promoted ? done : absent);
  const running = runSetupSteps([{ ...step(absent), check: reading, action: (_input, handoffs) => handoffs.human("Promote the setup marker.", reading) }],
    input, { ...quiet, clock, ceilingMs: 5_000, mode: "interactive", isTTY: true });
  const nextPoll = personWait(clock, running);
  for (let poll = 0; poll < 30 && await nextPoll(); poll += 1) clock.advance(1_000);
  promoted = true;
  if (await nextPoll()) clock.advance(1_000);
  assert.equal((await running).exitCode, 0);
});
await test("CAI-3195 a check that hangs inside a person wait still times out", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const input = await fixture(context);
  const clock = new SteppedClock();
  const hung = deferred<SetupCheck>();
  const entered = deferred();
  let checks = 0;
  const human = () => { checks += 1; if (checks === 1) return Promise.resolve(absent); entered.resolve(); return hung.promise; };
  const running = runSetupSteps([step(absent, (_input, handoffs) => handoffs.human("Promote the setup marker.", human))],
    input, { ...quiet, clock, ceilingMs: 5_000, mode: "interactive", isTTY: true });
  const nextPoll = personWait(clock, running);
  assert.equal(await nextPoll(), true);
  clock.advance(1_000);
  await entered.promise;
  clock.advance(5_000);
  const result = await running;
  assert.equal(result.exitCode, 1);
  assert.ok(result.reason === "Step timed out. Rerun setup." || result.reason === "Step is still running.");
  hung.resolve(done);
  await hung.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
});
await test("each step run writes one timing line with its start, exit and duration, and a stopped step is timed too", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const input = await fixture(context);
  const lines: string[] = [];
  let clock = Date.parse("2026-11-09T04:00:00.000Z");
  let written = false;
  const steps = [{ ...step(done), id: "checked" }, { ...step(absent), id: "written", check: () => Promise.resolve(written ? done : absent), action: () => { written = true; return Promise.resolve(); } },
    { ...step(done), id: "skipped", applies: () => false }, { ...step({ state: "conflicting", reason: "Other owner." }), id: "stopped" }];
  const result = await runSetupSteps(steps, input, { ...quiet, timing: line => lines.push(line), now: () => (clock += 250) });
  assert.deepEqual([result.exitCode, lines], [1, ["[timing] 2026-11-09T04:00:00.500Z exit=0 ms=250 setup checked: check", "[timing] 2026-11-09T04:00:00.250Z exit=0 ms=750 setup checked", "[timing] 2026-11-09T04:00:01.500Z exit=0 ms=250 setup written: check",
    "[timing] 2026-11-09T04:00:02.000Z exit=0 ms=250 setup written: read-back", "[timing] 2026-11-09T04:00:01.250Z exit=0 ms=1250 setup written", "[timing] 2026-11-09T04:00:03.000Z exit=failed ms=250 setup stopped: check", "[timing] 2026-11-09T04:00:02.750Z exit=1 ms=750 setup stopped"]]);
});
