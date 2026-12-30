import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { assertPrivateFixture } from "../../../test-support/private-directory.mts";
import { registerDarwinFixtureDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import { makePrivateFixtureDirectory, setFixturePrivacy } from "../../../test-support/fixture-privacy.mts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { linkDirectory } from "../../../test-support/symlink.mts";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST, resolveFleetStatePath, resolveRegistryReloadPaths, readSidecarRuntimeDigest } from "@cairn/contract/config";
import { nodeConfigWriteOperations, serializeConfig } from "@cairn/contract/config-writer";
import { buildHostInstallConfig, HOST_INSTALL_BUILT_FILES, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { machineSecretHash, type RegistrySnapshot } from "@cairn/sidecar/registry-install";
import type { ServiceManager } from "@cairn/host-service";
import { runAdmit } from "../src/admit.ts";
import { revokeMachine } from "../src/revoke.ts";
import { readAdmitInput } from "../src/admit-arguments.ts";
import { Readable } from "node:stream";
import { runHostInstall } from "./support/isolated-install-commands.mts";
import type { InstallContext } from "../src/install-types.ts";
import type { AdmissionClock } from "../src/admission-probe.ts";
import { applyRegistryReload, type ReloadReportOutcome } from "../src/admission-reload-client.ts";
import { digest, writeInstallRecord, type InstallRecord } from "../src/host-install-record.ts";
import { tryTakeRunLock } from "../src/backup/run-lock.ts";
import { fixtureCliResolver, treeBytes } from "./host-install-fixture.mts";
import { stdinAdmitReport } from "../src/cli-main.ts";
import { ProtectedFileError, readProtectedText } from "../src/admission-files.ts";

function steppedClock() {
  let current = 0;
  const scheduled = new Map<() => void, number>();
  const durations: number[] = [];
  const clock: AdmissionClock = {
    now: () => current,
    schedule(callback, milliseconds) {
      durations.push(milliseconds);
      scheduled.set(callback, current + milliseconds);
      return () => { scheduled.delete(callback); };
    },
    wait: (milliseconds) => { advance(milliseconds); return Promise.resolve(); },
  };
  function advance(milliseconds: number) {
    current += milliseconds;
    for (const [callback, due] of scheduled) if (due <= current) { scheduled.delete(callback); callback(); }
  }
  return { clock, advance, durations };
}

async function fixture() {
  const root = await makePrivateFixtureDirectory("admit-entry-");
  await registerDarwinFixtureDirectory(root);
  const environment = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const paths = resolveHostInstallPaths(environment, "member");
  const repositoryRoot = join(root, "release");
  await mkdir(repositoryRoot, { recursive: true });
  await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
  for (const entry of HOST_INSTALL_BUILT_FILES) {
    await mkdir(dirname(join(repositoryRoot, entry)), { recursive: true });
    await writeFile(join(repositoryRoot, entry), "");
  }
  await writeFile(join(repositoryRoot, "packages/sidecar/package.json"), JSON.stringify({ name: "@cairn/sidecar", bin: { "cairn-sidecar": "./dist/bin.js" } }));
  await writeFile(join(repositoryRoot, "packages/connector/package.json"), JSON.stringify({ name: "@cairn/connector" }));
  const secret = randomBytes(32).toString("base64url");
  const hostSecret = randomBytes(32).toString("base64url");
  const raw = buildHostInstallConfig({ nodeId: "host", browserOrigin: `https://${BACKUP_GITHUB_SSH_HOST}`, uplinkHostname: BACKUP_GITHUB_SSH_HOST, tunnelName: "scratch", reviewResearchHostNodeId: "research", environment, repositoryRoot, nodeProgram: process.execPath, connectorLabel: "fixture-connector" });
  raw.sidecar.authToken = randomBytes(32).toString("base64url");
  const original = serializeConfig(raw, paths.configPath);
  const target = { kind: "launchd" as const, label: "cairn-smoke-2056-host.sidecar" };
  const definitions = [{ path: join(root, "agents", `${target.label}.plist`), text: "owned-definition" }];
  const service = { target, definitions, environment, programArguments: [process.execPath, join(repositoryRoot, "packages/sidecar/dist/bin.js")], loaded: true, running: true, processFree: false, pid: 12345 };
  const record: InstallRecord = { version: 1, services: { [target.label]: { target, recorded: definitions, pending: null, adopted: false, appliedDigest: digest(original) } }, pendingRestarts: [], tunnelDigest: null };
  for (const path of [paths.configPath, paths.credentialPath]) await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(paths.configPath, original, { mode: 0o600 });
  await writeFile(resolveHostInstallPaths(environment, "host").credentialPath, JSON.stringify({ nodeId: "host", secret: hostSecret }), { mode: 0o600 });
  await writeInstallRecord(paths.recordPath, record);
  const manager: ServiceManager = { render: () => Promise.reject(new Error("unexpected render")), inspect: () => Promise.reject(new Error("unexpected inspect")), register: () => Promise.reject(new Error("unexpected register")), replace: () => Promise.reject(new Error("unexpected replace")), remove: () => Promise.reject(new Error("unexpected remove")), start: () => Promise.reject(new Error("unexpected start")) };
  let snapshot: RegistrySnapshot = { generation: 2, admitted: [{ nodeId: "host", secretHash: machineSecretHash(hostSecret), credentialGeneration: 1 }], revokedHashes: [] };
  let reloadOutcome: ReloadReportOutcome = "applied";
  let reloads = 0, hellos = 0, rosters = 0;
  const output: string[] = [];
  const timer = steppedClock();
  const context: InstallContext = { docker: ABSENT_DOCKER, environment, platform: "darwin", repositoryRoot, runningNodeVersion: "v22.23.4", print: (line) => output.push(line), host: { resolveCli: fixtureCliResolver }, hostAdmission: {
    manager, clock: timer.clock, inspectService: () => Promise.resolve(service), snapshot: () => Promise.resolve({ kind: "present" as const, snapshot }),
    reload: () => { reloads++; if (reloadOutcome === "applied" || reloadOutcome === "failed-effects") admitSnapshot(); return Promise.resolve(reloadOutcome); },
    hello: () => { hellos++; return Promise.resolve({ kind: "admitted" as const, nodeId: "member" }); },
    roster: () => { rosters++; return Promise.resolve({ ready: true }); },
  } };
  function admitSnapshot() { snapshot = { ...snapshot, generation: snapshot.generation + 1, admitted: [...snapshot.admitted.filter((entry) => entry.nodeId !== "member"), { nodeId: "member", secretHash: machineSecretHash(secret), credentialGeneration: 3 }] }; }
  const request = { nodeId: "member", secret, reviewResearchHost: "research" };
  return { root, environment, repositoryRoot, paths, original, secret, hostSecret, raw, service, context, request, output, timer, admitSnapshot,
    setReload(value: ReloadReportOutcome) { reloadOutcome = value; },
    snapshot: () => snapshot,
    setSnapshot(value: RegistrySnapshot) { snapshot = value; },
    counts: () => ({ reloads, hellos, rosters }),
    saved: async () => JSON.parse(await readFile(paths.recordPath, "utf8")) as InstallRecord,
  };
}

async function sandbox(body: (state: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const state = await fixture();
  try { await body(state); } finally { await rm(state.root, { recursive: true, force: true }); }
}

void test("stdin admission rejects empty, missing, malformed and oversized requests", async () => {
  const invalidBudgets = [null, "180000", 0, -1, 0.5, 2_147_483_648].map((runBudgetMilliseconds) =>
    JSON.stringify({ nodeId: "member", reviewResearchHost: "research", secret: "a".repeat(32), runBudgetMilliseconds }));
  for (const input of ["", "{}", "null", "broken", JSON.stringify({ nodeId: "member", reviewResearchHost: "research", secret: "a".repeat(4_097) }), Buffer.from([255]), ...invalidBudgets]) {
    await assert.rejects(readAdmitInput(Readable.from([input])), { name: "AdmitUsageError", message: "Invalid admission request" });
  }
});

void test("a refused stdin admission keeps its fixed stdout and names the reason on stderr without the secret", async () => {
  const outcome = await runAdmit(await readAdmitInput(Readable.from([JSON.stringify({ nodeId: "member", reviewResearchHost: "research", secret: randomBytes(32).toString("base64url") })])),
    { environment: {}, platform: "linux", repositoryRoot: tmpdir(), runningNodeVersion: process.version });
  assert.deepEqual(stdinAdmitReport(outcome), { stdout: '{"status":"failed","reason":"Admission failed"}\n',
    stderr: "cairn: host admission is qualified only on macOS and Windows; nothing was written\n" });
});

void test("stdin admission refuses management roles and member crews before any write", async () => {
  const request = { nodeId: "member", reviewResearchHost: "research", secret: "fixture member credential" };
  for (const [assignment, reason] of [
    [{ role: "director", crew: "ops" }, "Only members can join"],
    [{ role: "orchestrator", crew: "ops" }, "Only members can join"],
    [{ crew: "ops" }, "Members cannot have a crew"],
  ] as const) {
    const input = await readAdmitInput(Readable.from([JSON.stringify({ ...request, ...assignment })]));
    const result = await runAdmit(input, { get environment(): never { throw new Error("unexpected host access"); },
      platform: "win32", repositoryRoot: tmpdir(), runningNodeVersion: process.version });
    assert.deepEqual(result, { status: "refused", reason });
  }
});

void test("admission stdout contains only the fixed public reason", async (testCases) => {
  const denied = { kind: "unreadable", protectedError: new ProtectedFileError("Unsafe protected file") } as const;
  const cases: [string, string | undefined, (state: Awaited<ReturnType<typeof fixture>>) => InstallContext["hostAdmission"] | Promise<InstallContext["hostAdmission"] | void>][] = [
    ["unsafe config", "Unsafe protected file", ({ paths }) => setFixturePrivacy(paths.configPath, "file", false)],
    ["unsafe record", "Unsafe protected file", ({ paths }) => setFixturePrivacy(paths.recordPath, "file", false)],
    ["malformed record", "Invalid protected JSON", ({ paths }) => writeFile(paths.recordPath, "{PRIVATE_RECORD")],
    ["changed record", "Install record changed", ({ paths }) => ({ readText: (path) => path === paths.recordPath ? Promise.resolve("{}") : readProtectedText(path) })],
    ["mismatched credential", "Member credential conflict", ({ environment, secret }) => writeFile(resolveHostInstallPaths(environment, "host").credentialPath, JSON.stringify({ nodeId: "other", secret }), { mode: 0o600 })],
    ["snapshot ACL", "Unsafe protected file", () => ({ snapshot: () => Promise.resolve(denied) })],
    ["protected read exception", "Protected read failed", ({ hostSecret }) => ({ readText: () => Promise.reject(new Error(`PRIVATE_CONFIG_BYTES ${hostSecret}`)) })],
    ["unexpected error", undefined, ({ secret }) => ({ inspectService: () => Promise.reject(new Error(`service inspection failed ${secret}`)) })],
  ];
  for (const [stage, failedRead] of [["front door", 1], ["locked front door", 2], ["completion recheck", 3], ["resumed admission proof", 4]] as const) {
    cases.push([`snapshot ACL during ${stage}`, "Unsafe protected file", async (state) => {
      state.setReload("validation");
      assert.equal((await runAdmit(state.request, state.context)).status, "refused");
      state.admitSnapshot();
      let reads = 0;
      return { inspect: () => Promise.resolve(state.service), snapshot: () => Promise.resolve(++reads === failedRead ? denied : { kind: "present", snapshot: state.snapshot() }) };
    }]);
  }
  for (const [name, refusal, prepare] of cases) await testCases.test(name, () => sandbox(async (state) => {
    const options = await prepare(state);
    const outcome = await runAdmit(state.request, { ...state.context, hostAdmission: { ...state.context.hostAdmission, ...options } }, { includeRefusal: true });
    const report = stdinAdmitReport(outcome);
    assert.equal(report.stdout, JSON.stringify({ status: "failed", reason: "Admission failed", refusal }) + "\n", name);
    const unsafePath = name === "unsafe config" ? state.paths.configPath : state.paths.recordPath;
    if (name.startsWith("unsafe")) assert.equal(report.stderr, `cairn: admission-unconfirmed: ${unsafePath}: unsafe protected file\n`, name);
    if (name === "protected read exception") assert.equal(report.stderr, `cairn: admission-unconfirmed: ${state.paths.configPath}: protected read failed\n`);
    if (name === "unexpected error") assert.equal(report.stderr, "cairn: admission-unconfirmed: service inspection failed [redacted]\n");
  }));
});

for (const refusal of ["validation", "commit"] as const) for (const caller of (["admit", "host"] as const).filter((item) => refusal === "validation" || item === "admit")) void test(`retained ${refusal} receipt gates ${caller} after refusal-record publication fails`, async () => {
  await sandbox(async (state) => {
    let reloadFinished = false;
    const first = await runAdmit(state.request, { ...state.context,
      writeOperations: { ...nodeConfigWriteOperations, commitReplacing: async (temporary, target) => {
        if (target === state.paths.recordPath && reloadFinished) throw new Error("fixture publication failure");
        await nodeConfigWriteOperations.commitReplacing(temporary, target);
      } },
      hostAdmission: { ...state.context.hostAdmission, reload: async (inputs) => {
        const receipt = resolveRegistryReloadPaths(state.environment, inputs.attemptId);
        await mkdir(receipt.directory, { recursive: true, mode: 0o700 });
        await writeFile(receipt.resultPath, JSON.stringify({ version: 1, attemptId: inputs.attemptId, configDigest: inputs.configDigest,
          pid: inputs.service.pid, releaseDigest: readSidecarRuntimeDigest(state.repositoryRoot), outcome: refusal }), { mode: 0o600 });
        reloadFinished = true;
        return refusal;
      } },
    });
    assert.equal(first.status, "refused");
    const pending = (await state.saved()).admissions![0]!;
    assert.equal(pending.blocking, false);
    assert.notEqual(pending.executionId, undefined);
    await rm(state.paths.lockPath);
    const before = await treeBytes(state.root);
    const counts = state.counts();
    const context = { ...state.context, hostAdmission: { ...state.context.hostAdmission, inspect: () => Promise.resolve(state.service) } };
    const result = caller === "admit" ? await runAdmit(state.request, context)
      : await runHostInstall({ role: "host", nodeId: "host", overwrite: false }, context);
    assert.equal(result.status, "refused");
    if (result.status === "refused") assert.match(result.reason, /repair-unconfirmed.*loaded/u);
    assert.equal(JSON.stringify(await treeBytes(state.root)) === JSON.stringify(before), true, "receipt recovery must precede every ordinary write, including the lock");
    assert.deepEqual(state.counts(), counts, "receipt recovery must precede every reload or proof");
    await assert.rejects(stat(state.paths.lockPath), { code: "ENOENT" });
    state.service.loaded = false;
    state.service.running = false;
    state.service.processFree = true;
    await writeFile(state.paths.configPath, state.original, { mode: 0o600 });
    await rm(state.paths.credentialPath);
    const repaired = caller === "admit" ? await runAdmit(state.request, context)
      : await runHostInstall({ role: "host", nodeId: "host", overwrite: false }, context);
    assert.equal(repaired.status, caller === "admit" ? "repaired" : "refused");
    if (repaired.status === "refused") assert.match(repaired.reason, /host install unfinished.*launchctl bootstrap/u);
    const completed = (await state.saved()).admissions![0]!;
    assert.equal(completed.refusal?.kind, refusal);
    assert.equal(completed.resolution?.kind, "repaired");
    assert.equal(completed.blocking, false);
    assert.deepEqual(state.counts(), counts, "unloaded recovery must not reload or observe admission");
  });
});

void test("admission and reload refuse symlinked directories before any write or signal", async (testCases) => {
  for (const operation of ["admit root", "reload root", "reload attempt"]) await testCases.test(operation, () => sandbox(async (state) => {
    const executionId = randomUUID();
    const paths = resolveRegistryReloadPaths(state.environment, executionId);
    const outside = join(state.root, "outside-admission");
    await mkdir(outside, { mode: 0o700 });
    if (operation === "reload attempt") await mkdir(paths.root, { mode: 0o700 });
    await linkDirectory(outside, operation === "reload attempt" ? paths.directory : paths.root);
    const before = await treeBytes(state.root);
    let signals = 0;
    if (operation === "admit root") {
      assert.equal((await runAdmit(state.request, state.context)).status, "refused");
      assert.deepEqual(state.counts(), { reloads: 0, hellos: 0, rosters: 0 });
      await assert.rejects(stat(state.paths.lockPath), { code: "ENOENT" });
    } else {
      const outcome = await applyRegistryReload({ service: state.service, attemptId: executionId, configDigest: digest(state.original),
        repositoryRoot: state.repositoryRoot, clock: state.timer.clock, inspect: () => Promise.resolve(state.service),
        command: () => { signals++; return Promise.resolve({ code: 0, stdout: "" }); },
      });
      assert.equal(outcome, "unconfirmed");
      assert.equal(signals, 0);
    }
    assert.deepEqual(await treeBytes(state.root), before);
  }));
});

void test("ordinary admit records its original baseline before credential and candidate publication and obtains fresh proof on every rerun", async () => {
  await sandbox(async (state) => {
    const publications: string[] = [];
    const observe = async (target: string) => {
      if (target === state.paths.credentialPath || target === state.paths.configPath) {
        const attempt = (await state.saved()).admissions?.[0];
        assert.deepEqual(attempt?.baseline, { path: resolveFleetStatePath(undefined, state.environment), generation: 2, absentFromBoth: true });
        assert.equal(attempt?.secretHash === machineSecretHash(state.secret), true, "binding must precede publication");
        if (publications.length === 0) {
          assert.equal(attempt?.phase, "intent");
          assert.equal((await readFile(state.paths.configPath, "utf8")) === state.original, true);
          await assert.rejects(stat(state.paths.credentialPath), { code: "ENOENT" });
        }
        publications.push(target);
      }
    };
    const operations = { ...nodeConfigWriteOperations,
      commitWithoutReplacing: async (temporary: string, target: string) => { await observe(target); await nodeConfigWriteOperations.commitWithoutReplacing(temporary, target); },
      commitReplacing: async (temporary: string, target: string) => { await observe(target); await nodeConfigWriteOperations.commitReplacing(temporary, target); },
    };
    assert.deepEqual([(await runAdmit(state.request, { ...state.context, writeOperations: operations })).status, state.output], ["admitted", ["Checking host admission", "Reloading host registry", "Confirming host admission", "admitted: member"]]);
    assert.deepEqual(publications, [state.paths.credentialPath, state.paths.configPath]);
    const credential = JSON.parse(await readFile(state.paths.credentialPath, "utf8")) as { nodeId: string; secret: string };
    assert.equal(credential.nodeId, "member");
    assert.equal(credential.secret === state.secret, true);
    await assertPrivateFixture(state.paths.credentialPath, "file");
    assert.equal((await state.saved()).admissions?.[0]?.phase, "applied");
    const before = await treeBytes(state.root);
    assert.equal((await runAdmit(state.request, state.context)).status, "admitted");
    assert.deepEqual(state.counts(), { reloads: 1, hellos: 2, rosters: 2 });
    assert.equal(JSON.stringify(await treeBytes(state.root)) === JSON.stringify(before), true, "idempotence must preserve credentials, config and original attempt");
    assert.equal([state.secret, machineSecretHash(state.secret)].some((secret) => state.output.join("\n").includes(secret)), false);
  });
});

void test("failed original baseline record publication cannot expose the credential or candidate config", async () => {
  await sandbox(async (state) => {
    const result = await runAdmit(state.request, { ...state.context, writeOperations: { ...nodeConfigWriteOperations,
      commitReplacing: async (temporary, target) => {
        if (target === state.paths.recordPath) throw new Error(state.secret);
        await nodeConfigWriteOperations.commitReplacing(temporary, target);
      },
    } });
    assert.equal(result.status, "refused");
    assert.equal((await readFile(state.paths.configPath, "utf8")) === state.original, true);
    await assert.rejects(stat(state.paths.credentialPath), { code: "ENOENT" });
    assert.equal((await state.saved()).admissions, undefined);
    assert.deepEqual(state.counts(), { reloads: 0, hellos: 0, rosters: 0 });
    assert.equal(JSON.stringify(result).includes(state.secret), false);
  });
});

void test("an interrupted stdin admission resumes only with the saved role and crew", () => sandbox(async (state) => {
  const request = await readAdmitInput(Readable.from([JSON.stringify({ ...state.request, role: "member" })]));
  const interrupted = await runAdmit(request, { ...state.context, writeOperations: { ...nodeConfigWriteOperations,
    commitReplacing: async (temporary, target) => {
      if (target === state.paths.configPath) throw new Error("interrupted config publication");
      await nodeConfigWriteOperations.commitReplacing(temporary, target);
    },
  } });
  assert.equal(interrupted.status, "refused");
  const attempt = (await state.saved()).admissions?.[0];
  assert.deepEqual([attempt?.phase, Reflect.get(attempt ?? {}, "role"), Reflect.get(attempt ?? {}, "crew")], ["credential", "member", undefined]);
  const before = await treeBytes(state.root);
  for (const assignment of [{ role: "director", crew: "ops" }, { crew: "ops" }] as const) {
    const result = await runAdmit({ ...request, ...assignment }, state.context);
    assert.equal(result.status, "refused");
    assert.deepEqual(await treeBytes(state.root), before);
  }
  assert.equal((await runAdmit(request, state.context)).status, "admitted");
  const config = JSON.parse(await readFile(state.paths.configPath, "utf8")) as typeof state.raw;
  assert.deepEqual(config.sidecar.fleet?.machines.find(({ nodeId }) => nodeId === request.nodeId),
    { nodeId: request.nodeId, credentialPath: state.paths.credentialPath });
}));

void test("a live role or crew binding refuses member admission before publication", () => sandbox(async (state) => {
  state.raw.sidecar.fleet!.crews = [{ id: "ops", repositories: ["test/repository"] }];
  state.raw.sidecar.fleet!.machines.push({ nodeId: state.request.nodeId, credentialPath: state.paths.credentialPath, role: "director", crew: "ops" });
  await writeFile(state.paths.configPath, serializeConfig(state.raw, state.paths.configPath), { mode: 0o600 });
  await writeFile(state.paths.credentialPath, JSON.stringify({ nodeId: state.request.nodeId, secret: state.secret }), { mode: 0o600 });
  const snapshot = state.snapshot();
  state.setSnapshot({ ...snapshot, admitted: [...snapshot.admitted, { nodeId: state.request.nodeId, secretHash: machineSecretHash(state.secret), credentialGeneration: 2, role: "director", crew: "ops" }] });
  const before = await treeBytes(state.root);
  assert.deepEqual(await runAdmit(state.request, state.context), { status: "refused", reason: "Revoke before changing role or crew" });
  assert.deepEqual(await treeBytes(state.root), before);
  assert.deepEqual(state.counts(), { reloads: 0, hellos: 0, rosters: 0 });
}));

for (const lost of ["hello", "roster", "committed-admission", "owned-pid", "reload effects", "completion record"] as const) void test(`ordinary admit cannot finish after losing ${lost} evidence`, async () => sandbox(async (state) => {
  if (lost === "reload effects") state.setReload("failed-effects");
  const result = await runAdmit(state.request, { ...state.context,
    writeOperations: { ...nodeConfigWriteOperations, commitReplacing: async (temporary, target) => {
      if (state.counts().reloads > 0 && lost === "completion record" && target === state.paths.recordPath) throw new Error("fixture completion write failed");
      await nodeConfigWriteOperations.commitReplacing(temporary, target);
    } }, hostAdmission: { ...state.context.hostAdmission,
    hello: () => {
      if (lost === "committed-admission") state.setSnapshot({ generation: 5, admitted: [], revokedHashes: [machineSecretHash(state.secret)] });
      if (lost === "owned-pid") state.service.pid++;
      return Promise.resolve(lost === "hello" ? { kind: "admitted" as const, nodeId: "other" } : { kind: "admitted" as const, nodeId: "member" });
    },
    roster: () => Promise.resolve({ ready: lost !== "roster" }),
    inspectService: () => Promise.resolve({ ...state.service }),
  } }, { includeRefusal: true });
  assert.equal(result.status, "refused");
  const completed = lost !== "reload effects" && lost !== "completion record";
  assert.equal((await state.saved()).admissions?.[0]?.phase, completed ? "applied" : "published");
  assert.equal((JSON.parse(stdinAdmitReport(result).stdout) as { completionRecorded?: true }).completionRecorded, lost === "hello" || lost === "roster" ? true : undefined);
  assert.equal((JSON.parse(await readFile(state.paths.credentialPath, "utf8")) as { secret: string }).secret === state.secret, true);
}));

for (const browser of [false, true]) void test(`late applied reload leaves fresh hello and roster proof time for ${browser ? "browser" : "terminal"} admission`, async () => {
  await sandbox(async (state) => {
    const reload = state.context.hostAdmission!.reload!;
    let reloadFinished = false;
    const observed: string[] = [];
    const result = await runAdmit({ ...state.request, ...(browser ? { runBudgetMilliseconds: 240_000 } : {}) }, { ...state.context, hostAdmission: {
      ...state.context.hostAdmission,
      reload: async (inputs) => {
        assert.equal(state.output.at(-1), "Reloading host registry");
        state.timer.advance(inputs.deadline! - state.timer.clock.now() - 1);
        const outcome = await reload(inputs);
        reloadFinished = true;
        return outcome;
      },
      hello: ({ signal }) => {
        assert.equal(state.output.at(-1), "Confirming host admission");
        assert.equal(reloadFinished, true);
        state.timer.advance(2);
        assert.equal(signal?.aborted, false, "a committed admission must still allow fresh proof");
        observed.push("matching hello");
        return Promise.resolve({ kind: "admitted" as const, nodeId: "member" });
      },
      roster: async (_config, _nodeId, signal) => {
        assert.equal(reloadFinished, true);
        assert.equal(signal.aborted, false);
        const competing = await tryTakeRunLock(state.paths.lockPath);
        if (competing.kind === "held") competing.lock.release();
        assert.equal(competing.kind, "held");
        observed.push("new roster");
        return { ready: true };
      },
    } });
    assert.deepEqual(result, { status: "admitted", nodeId: "member" });
    assert.deepEqual(observed.sort(), ["matching hello", "new roster"]);
    assert.equal((await state.saved()).admissions?.[0]?.phase, "applied");
  });
});

void test("admit shares the pre-request budget and reserves reload and proof", async () => {
  for (const inLock of [109_000, 110_000]) await sandbox(async (state) => {
    const options = state.context.hostAdmission!;
    const progress: string[] = [];
    let inspections = 0;
    const request = { ...state.request, runBudgetMilliseconds: 240_000 };
    const outcome = await runAdmit(request, { ...state.context, progress: { isTerminal: false, write: line => progress.push(line) }, hostAdmission: {
      ...options,
      inspectService: () => {
        if (++inspections === 1) state.timer.advance(10_000);
        if (inspections === 2) state.timer.advance(inLock);
        return Promise.resolve(state.service);
      },
      reload: inputs => applyRegistryReload({ ...inputs, clock: { ...state.timer.clock, wait: async milliseconds => {
        state.timer.advance(milliseconds);
        if (state.timer.clock.now() === 178_500) {
          const paths = resolveRegistryReloadPaths(state.environment, inputs.attemptId);
          const payload = JSON.parse(await readFile(paths.requestPath, "utf8")) as Record<string, unknown>;
          await writeFile(paths.resultPath, JSON.stringify({ ...payload, outcome: "applied" }), { mode: 0o600 });
          state.admitSnapshot();
        }
      } }, command: () => Promise.resolve({ code: 0, stdout: "" }) }),
      hello: ({ signal }) => {
        state.timer.advance(59_999);
        assert.equal(signal?.aborted, false);
        return Promise.resolve({ kind: "admitted" as const, nodeId: "member" });
      },
    } });
    if (inLock === 109_000) {
      assert.deepEqual(outcome, { status: "admitted", nodeId: "member" });
      assert.equal(state.timer.clock.now(), 238_499);
      assert.ok(progress.includes("cairn: Checking host admission (119s)\n"));
      assert.ok(progress.includes("cairn: Reloading host registry (59s)\n"));
      assert.ok(progress.includes("cairn: Confirming host admission (59s)\n"));
    } else {
      const report = stdinAdmitReport(outcome);
      assert.equal(report.stdout, '{"status":"failed","reason":"Admission failed"}\n');
      assert.match(report.stderr, /reload stopped before request: time already spent \(110s under lock\)/u);
      await assert.rejects(readFile(resolveRegistryReloadPaths(state.environment, randomUUID()).requestPath), { code: "ENOENT" });
      assert.equal(state.timer.clock.now(), 120_000);
    }
  });
});

void test("browser admission reserves the full proof budget before taking the host lock", async () => {
  for (const elapsed of [120_001, 240_001]) await sandbox(async (state) => {
    const before = await treeBytes(state.root);
    const request = await readAdmitInput(Readable.from([JSON.stringify({ ...state.request, runBudgetMilliseconds: 240_000 })]));
    const result = await runAdmit(request, { ...state.context,
      hostAdmission: { ...state.context.hostAdmission, inspectService: () => {
        state.timer.advance(elapsed);
        return Promise.resolve({ ...state.service });
      } },
    });
    assert.deepEqual(result, { status: "refused", reason: "admission-unconfirmed: admission budget exhausted; nothing was written" });
    assert.deepEqual(state.counts(), { reloads: 0, hellos: 0, rosters: 0 });
    assert.deepEqual(await treeBytes(state.root), before, "the commit gate must leave the registry, record and lock untouched");
  });
});

void test("member revoke succeeds while admit waits for the roster after publication", async () => {
  await sandbox(async (state) => {
    const options = state.context.hostAdmission!;
    const hash = machineSecretHash(state.secret);
    let revoked: Awaited<ReturnType<typeof revokeMachine>> | undefined;
    const result = await runAdmit(state.request, { ...state.context, hostAdmission: { ...options,
      roster: async () => {
        const snapshot = state.snapshot();
        const remaining = snapshot.admitted.filter((entry) => entry.secretHash !== hash);
        revoked = await revokeMachine(state.request.nodeId, { ...state.context, revocation: { health: () => Promise.resolve(true) }, hostAdmission: { ...options,
          inspectService: () => Promise.resolve({ ...state.service, processIds: [state.service.pid] }),
          reload: () => {
            state.setSnapshot({ generation: snapshot.generation + 1, admitted: remaining, revokedHashes: [hash] });
            return Promise.resolve("applied");
          },
          command: () => {
            state.service.pid++;
            state.setSnapshot({ ...state.snapshot(), generation: snapshot.generation + 2 });
            return Promise.resolve({ code: 0, stdout: "" });
          },
        } });
        return { ready: true };
      },
    } });
    assert.equal(revoked?.registry, "revoked", revoked?.reason);
    assert.equal(revoked?.complete, true, revoked?.reason);
    assert.deepEqual(result, { status: "refused", reason: "admission-unconfirmed: committed admission changed during observation" });
  });
});

void test("pure registry validation refuses a revoked secret with no writes or secret-bearing diagnostic", async () => {
  await sandbox(async (state) => {
    state.setSnapshot({ generation: 4, admitted: [], revokedHashes: [machineSecretHash(state.secret)] });
    const before = await treeBytes(state.root);
    const result = await runAdmit(state.request, state.context);
    assert.equal(result.status, "refused");
    if (result.status === "refused") assert.match(result.reason, /registry-validation-refused/u);
    assert.equal(JSON.stringify(await treeBytes(state.root)) === JSON.stringify(before), true);
    assert.deepEqual(state.counts(), { reloads: 0, hellos: 0, rosters: 0 });
    assert.equal(JSON.stringify(result).includes(state.secret), false);
    assert.equal(JSON.stringify(result).includes(machineSecretHash(state.secret)), false);
  });
});

for (const outcome of ["validation", "commit"] as const) void test(`late ${outcome} refusal retains candidate, credential, protected copies and blocking history`, async () => {
  await sandbox(async (state) => {
    state.setReload(outcome);
    const result = await runAdmit(state.request, state.context);
    assert.equal(result.status, "refused");
    if (result.status === "refused") assert.match(result.reason, /refused-live/u);
    const attempt = (await state.saved()).admissions![0]!;
    assert.equal(attempt.blocking, true);
    assert.equal(attempt.refusal?.kind, outcome);
    assert.equal((await readFile(state.paths.configPath, "utf8")) === state.original, false);
    assert.equal((await readFile(attempt.repairPath, "utf8")) === state.original, true);
    assert.equal((await readFile(attempt.candidatePath, "utf8")) === (await readFile(state.paths.configPath, "utf8")), true);
    assert.equal((JSON.parse(await readFile(state.paths.credentialPath, "utf8")) as { secret: string }).secret === state.secret, true);
    for (const path of [attempt.repairPath, attempt.candidatePath, state.paths.recordPath]) await assertPrivateFixture(path, "file");
    assert.match(state.output.join("\n"), /launchctl bootout gui\/\d+\/cairn-smoke-2056-host.sidecar/u);
    assert.equal(state.output.join("\n").includes(state.secret), false);
    assert.equal(state.output.join("\n").includes(attempt.secretHash), false);
    const before = await treeBytes(state.root);
    assert.equal((await runAdmit(state.request, state.context)).status, "refused");
    assert.equal(JSON.stringify(await treeBytes(state.root)) === JSON.stringify(before), true);
    assert.deepEqual(state.counts(), { reloads: 1, hellos: 0, rosters: 0 });
  });
});

for (const receipt of ["corrupt", "stale", "false-applied", "absent"] as const) void test(`${receipt} reload receipt cannot authorize success or file restoration`, async () => {
  await sandbox(async (state) => {
    let signals = 0;
    const command = async () => {
      signals++;
      const attempt = (await state.saved()).admissions![0]!;
      const paths = resolveRegistryReloadPaths(state.environment, attempt.executionId!);
      const request = JSON.parse(await readFile(paths.requestPath, "utf8")) as Record<string, unknown>;
      const document = receipt === "corrupt" ? "{" : JSON.stringify({ ...request, attemptId: receipt === "stale" ? randomUUID() : request.attemptId, outcome: "applied" });
      if (receipt !== "absent") await writeFile(paths.resultPath, document, { mode: 0o600 });
      return { code: 0, stdout: "" };
    };
    const options = { ...state.context.hostAdmission };
    delete options.reload;
    const clock = process.platform === "win32" ? { ...state.timer.clock, wait: () => {
      state.timer.advance(60_000 - state.timer.clock.now());
      return Promise.resolve();
    } } : state.timer.clock;
    const result = await runAdmit(state.request, { ...state.context, hostAdmission: { ...options, command, clock } });
    assert.equal(signals, 1, "the receipt test must cross the real reload request and signal path");
    assert.equal(result.status, "refused");
    const attempt = (await state.saved()).admissions![0]!;
    assert.equal(attempt.blocking, false);
    assert.equal(attempt.phase, "published");
    assert.equal(attempt.resolution, undefined);
    assert.equal((await readFile(state.paths.configPath, "utf8")) === state.original, false);
    assert.equal((JSON.parse(await readFile(state.paths.credentialPath, "utf8")) as { secret: string }).secret === state.secret, true);
    assert.deepEqual(state.counts(), { reloads: 0, hellos: 0, rosters: 0 });
    assert.equal(JSON.stringify(result).includes(state.secret), false);
    assert.equal(state.output.join("\n").includes(attempt.secretHash), false);
    if (receipt === "stale" || receipt === "absent") assert.equal(state.timer.clock.now(), 60_000);
  });
});

async function retainRevokedCredential(state: Awaited<ReturnType<typeof fixture>>, nodeId = "member") {
  const retained = randomBytes(32).toString("base64url");
  await writeFile(state.paths.credentialPath, JSON.stringify({ nodeId, secret: retained }), { mode: 0o600 });
  const snapshot: RegistrySnapshot = { generation: 3, admitted: [{ nodeId: "host", secretHash: machineSecretHash(state.hostSecret), credentialGeneration: 1 }], revokedHashes: [machineSecretHash(retained)] };
  state.setSnapshot(snapshot);
  return { retained, snapshot };
}

void test("CAI-3247: admit replaces a retained credential whose secret is already revoked", async () => sandbox(async (state) => {
  const { retained } = await retainRevokedCredential(state);
  const outcome = await runAdmit(state.request, state.context);
  assert.deepEqual(outcome, { status: "admitted", nodeId: "member" });
  const credential = JSON.parse(await readFile(state.paths.credentialPath, "utf8")) as { nodeId: string; secret: string };
  assert.equal(credential.nodeId, "member");
  assert.equal(credential.secret === state.secret, true);
  await assertPrivateFixture(state.paths.credentialPath, "file");
  const attempt = (await state.saved()).admissions![0]!;
  assert.equal(attempt.phase, "applied");
  assert.equal(attempt.createdCredential, true, "the attempt wrote the credential bytes it now owns");
  assert.equal(state.output.join("\n").includes(retained), false);
}));

void test("CAI-3247: a crash before the revoked credential is replaced completes on the same rerun", async () => sandbox(async (state) => {
  const { retained } = await retainRevokedCredential(state);
  const before = await readFile(state.paths.credentialPath);
  const failed = await runAdmit(state.request, { ...state.context, writeOperations: { ...nodeConfigWriteOperations,
    commitReplacing: async (temporary, target) => {
      if (target === state.paths.credentialPath) throw new Error("fixture crash before credential replacement");
      await nodeConfigWriteOperations.commitReplacing(temporary, target);
    },
  } });
  assert.equal(failed.status, "refused");
  const admissions = (await state.saved()).admissions;
  assert.equal(admissions?.length, 1, "the crashed attempt is recorded before the credential is touched");
  const pending = admissions[0]!;
  assert.equal(pending.phase, "intent");
  assert.equal(pending.createdCredential, true);
  assert.equal((await readFile(state.paths.credentialPath)).equals(before), true, "the retained file is untouched before its replacement");
  assert.deepEqual(await runAdmit(state.request, state.context), { status: "admitted", nodeId: "member" });
  const completed = (await state.saved()).admissions![0]!;
  assert.equal(completed.attemptId, pending.attemptId);
  assert.equal(completed.phase, "applied");
  assert.equal((JSON.parse(await readFile(state.paths.credentialPath, "utf8")) as { secret: string }).secret === state.secret, true);
  assert.equal(JSON.stringify(failed).includes(retained), false);
}));

const retainedCredentialControls = ["not-revoked", "admitted-by-node", "admitted-by-hash", "row-present", "other-node", "unparseable", "pending-other-secret", "pending-kept-credential", "snapshot-missing"] as const;
for (const control of retainedCredentialControls) void test(`CAI-3247 control: a differing retained credential still refuses when ${control}`, async () => sandbox(async (state) => {
  if (control === "pending-other-secret" || control === "pending-kept-credential") {
    if (control === "pending-kept-credential") await writeFile(state.paths.credentialPath, JSON.stringify({ nodeId: "member", secret: state.secret }), { mode: 0o600 });
    state.setReload("unconfirmed");
    const secret = control === "pending-other-secret" ? randomBytes(32).toString("base64url") : state.secret;
    assert.equal((await runAdmit({ ...state.request, secret }, state.context)).status, "refused");
    assert.equal((await state.saved()).admissions![0]!.createdCredential, control === "pending-other-secret");
    await writeFile(state.paths.configPath, state.original, { mode: 0o600 });
    state.setReload("applied");
  }
  const { retained, snapshot } = await retainRevokedCredential(state, control === "other-node" ? "other" : "member");
  const retainedHash = machineSecretHash(retained);
  if (control === "not-revoked") state.setSnapshot({ ...snapshot, revokedHashes: [] });
  if (control === "admitted-by-node") state.setSnapshot({ ...snapshot, admitted: [...snapshot.admitted, { nodeId: "member", secretHash: machineSecretHash(randomBytes(32).toString("base64url")), credentialGeneration: 2 }] });
  if (control === "admitted-by-hash") state.setSnapshot({ ...snapshot, admitted: [...snapshot.admitted, { nodeId: "elsewhere", secretHash: retainedHash, credentialGeneration: 2 }] });
  if (control === "unparseable") await writeFile(state.paths.credentialPath, "{", { mode: 0o600 });
  if (control === "row-present") {
    state.raw.sidecar.fleet!.machines.push({ nodeId: "member", credentialPath: state.paths.credentialPath });
    await writeFile(state.paths.configPath, serializeConfig(state.raw, state.paths.configPath), { mode: 0o600 });
  }
  const context = control === "snapshot-missing" ? { ...state.context, hostAdmission: { ...state.context.hostAdmission, snapshot: () => Promise.resolve({ kind: "missing" as const }) } } : state.context;
  const before = await treeBytes(state.root);
  const counts = state.counts();
  const outcome = await runAdmit(state.request, context);
  const reason = control === "snapshot-missing" ? "admission-unconfirmed: durable snapshot missing"
    : control === "pending-other-secret" ? "credential-conflict: original attempt binding retained" : "credential-conflict: pre-existing credential differs";
  assert.deepEqual(outcome, { status: "refused", reason });
  assert.equal(JSON.stringify(await treeBytes(state.root)) === JSON.stringify(before), true, "a refused retained credential leaves every file unchanged");
  assert.deepEqual(state.counts(), counts);
  assert.equal(JSON.stringify(outcome).includes(retained), false);
}));

void test("admit refuses a local-only host because it accepts no other machines", async () => sandbox(async (state) => {
  const local = buildHostInstallConfig({
    hostMode: "local",
    nodeId: "host",
    reviewResearchHostNodeId: "research",
    environment: state.environment,
    repositoryRoot: state.repositoryRoot,
    nodeProgram: process.execPath,
    connectorLabel: "fixture-connector",
  });
  local.sidecar.authToken = randomBytes(32).toString("base64url");
  await writeFile(state.paths.configPath, serializeConfig(local, state.paths.configPath), { mode: 0o600 });
  const outcome = await runAdmit(state.request, state.context, { includeRefusal: true });
  assert.deepEqual(outcome, { status: "refused", reason: "a local-only host accepts no other machines" });
}));
