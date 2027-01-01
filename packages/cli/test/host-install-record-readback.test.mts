import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ServiceInspection, ServiceManager } from "@cairn/host-service";
import { createLaunchdServiceManager, createWindowsTaskServiceManager } from "@cairn/host-service";
import { MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS } from "@cairn/contract/install-config";
import { applyServicePlan, HostServiceFailure, markApplicationPending, planService, readInstallRecord, verifyPlannedAntigravity, type InstallRecord, type ServicePlan } from "../src/host-install-record.ts";
import { herdrConsentRefusal } from "../src/install-herdr-lanes.ts";
import { ownedDefinitions } from "../src/uninstall-services.ts";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";
import { plutilStyle } from "./support/plutil-layout.mts";

const name = "cairn.corpus-snapshot";
const diagnostic = "Cannot read snapshot launcher; repair its permissions";

void test("a Windows priority upgrade replaces the connector and requires consent to replace Herdr", { skip: process.platform !== "win32" }, async () => {
  const manager = createWindowsTaskServiceManager({ launcherDirectory: "C:\\fixture\\launchers", taskHost: null });
  const digest = "a".repeat(64);
  for (const taskName of ["cairn.connector", "cairn.herdr"]) {
    const target = { kind: "windows-task", taskName } as const;
    const spec: ServicePlan["spec"] = { target, program: "C:\\fixture\\service.exe", arguments: [], workingDirectory: "C:\\fixture",
      environment: {}, agentCommands: [], run: { kind: "always" } };
    const rendered = await manager.render(spec);
    assert.ok(rendered.status === "rendered");
    const previous = rendered.definitions.map(({ path, text }) => ({
      path, text: text.replace(/^Task\/Settings\/Priority=.*$/mu, `Task/Settings/Priority=${Buffer.from("7").toString("base64")}`),
    }));
    const saved = { target, recorded: previous, pending: null, adopted: false, appliedDigest: digest };
    const record: InstallRecord = { version: 1, services: { [taskName]: saved }, pendingRestarts: [], tunnelDigest: null };
    const inspection: ServiceInspection = { status: "present", name: taskName, definitions: previous, loaded: true, running: true, pid: 2101 };
    const problems: string[] = [];
    const plan = await planService(manager, spec, digest, record, false, problems, inspection);
    assert.deepEqual(problems, []);
    assert.equal(plan?.operation, "replace", taskName);
    assert.ok(plan);
    assert.deepEqual(herdrConsentRefusal([plan], [], false)?.reasonCode, taskName === "cairn.herdr"
      ? { code: "herdr-change-needs-herdr-track", cause: "definition-changed" } : undefined);
    assert.equal(herdrConsentRefusal([plan], [], true), undefined);

    saved.recorded = [...rendered.definitions];
    const current = await planService(manager, spec, digest, record, false, problems, { ...inspection, definitions: rendered.definitions });
    assert.equal(current?.operation, "skip", taskName);
    assert.deepEqual(problems, []);
  }
});

for (const operation of ["register", "replace"] as const) {
  for (const inspection of [
    { status: "unreadable", name, message: diagnostic },
    { status: "unreadable", name, message: "" },
    { status: "absent", name },
  ] satisfies ServiceInspection[]) {
    void test(`${operation} preserves ${inspection.status} read-back diagnostics ${"message" in inspection ? inspection.message : ""}`, async () => {
      const directory = await mkdtemp(join(tmpdir(), "cairn-readback-"));
      try {
        const path = join(directory, "install-record.json");
        const plan: ServicePlan = {
          operation, adopted: false, digest: "a".repeat(64),
          definitions: [{ path: `windows-task:\\${name}`, text: "proposed task" }],
          spec: { target: { kind: "windows-task", taskName: name }, program: "C:\\node.exe", arguments: [],
            workingDirectory: "C:\\work", environment: {}, agentCommands: [], run: { kind: "every", intervalSeconds: 300 } },
        };
        const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
        markApplicationPending(record, [plan]);
        const manager: ServiceManager = {
          render: () => assert.fail("unexpected render"),
          inspect: () => Promise.resolve(inspection),
          register: () => Promise.resolve({ outcome: "registered", name, definitionPath: "launcher.ps1", path: "C:\\" }),
          replace: () => Promise.resolve({ outcome: "replaced", name, definitionPath: "launcher.ps1", path: "C:\\" }),
          remove: () => assert.fail("unexpected removal"),
          start: () => assert.fail("unexpected start"),
        };
        await assert.rejects(applyServicePlan(manager, plan, record, path), (error: unknown) => {
          assert.ok(error instanceof HostServiceFailure);
          assert.equal(error.diagnostic, inspection.status === "unreadable" && inspection.message !== ""
            ? diagnostic : "supervisor read-back did not confirm the loaded proposed definition");
          return true;
        });
        const saved = JSON.parse(await readFile(path, "utf8")) as InstallRecord;
        assert.deepEqual(saved.services[name]?.pending, plan.definitions);
        assert.deepEqual(saved.pendingRestarts, [name]);
      } finally { await rm(directory, { recursive: true, force: true }); }
    });
  }
}

void test("final paired verification keeps the Herdr invocation proved before reload", async () => {
  const target = { kind: "systemd-user", unitName: "cairn.herdr" } as const;
  const paths = { binary: "/fixture/agy", launcher: "/fixture/agy-launcher" };
  const definitions = [{ path: "/fixture/cairn.herdr.service", text: "herdr" }];
  const digest = "a".repeat(64);
  const previousInvocation = "b".repeat(32);
  const currentInvocation = "c".repeat(32);
  const saved = { target, recorded: definitions, pending: null, adopted: false, appliedDigest: digest, antigravityInvocation: previousInvocation };
  const record: InstallRecord = { version: 1, services: { [target.unitName]: saved }, pendingRestarts: [], tunnelDigest: null };
  const spec: ServicePlan["spec"] = { target, program: "/fixture/herdr", arguments: [], workingDirectory: "/fixture",
    environment: {}, agentCommands: [], run: { kind: "always" }, antigravityPaths: paths };
  let reloaded = false;
  const manager: ServiceManager = {
    render: () => Promise.resolve({ status: "rendered", name: target.unitName, definitions,
      environment: { PATH: "/fixture" }, revalidate: () => Promise.resolve(undefined) }),
    inspect: (_target, options) => Promise.resolve({ status: "present", name: target.unitName, definitions, loaded: true, running: true, pid: 2101,
      antigravityReady: !reloaded || options?.antigravity?.provenInvocation === currentInvocation, antigravityInvocation: currentInvocation }),
    register: () => assert.fail("unexpected registration"), replace: () => assert.fail("unexpected restart"), remove: () => assert.fail("unexpected removal"), start: () => assert.fail("unexpected start"),
  };
  const plan = await planService(manager, spec, digest, record, false, []);
  assert.ok(plan?.operation === "skip");
  reloaded = true;
  await verifyPlannedAntigravity(manager, [plan], record);
  assert.equal(saved.antigravityInvocation, currentInvocation);
});

void test("a Mac whose start folder is gone stays Cairn's: the connector is replaced, Herdr only started, and both can be removed", { skip: process.platform === "win32" }, async () => {
  const digest = "a".repeat(64);
  const renderer = createLaunchdServiceManager({ platform: "darwin", userId: 501, agentsDirectory: "/fixture/agents" });
  const outcomes = [];
  for (const [label, restartHerdr, home] of [["cairn.connector", false, "/fixture"], ["cairn.herdr", false, "/fixture"], ["cairn.herdr", true, "/fixture"], ["cairn.connector", false, "/elsewhere"]] as const) {
    const target = { kind: "launchd", label } as const;
    const spec: ServicePlan["spec"] = { target, program: "/fixture/node", arguments: ["/fixture/bin.js"], workingDirectory: "/fixture", environment: { HOME: "/fixture" }, agentCommands: [], run: { kind: "always" } };
    const rendered = await renderer.render(spec);
    assert.ok(rendered.status === "rendered");
    const start = `${home}/.local/state/cairn/services/${label}/current/${label.replace(".", "-")}`;
    const text = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>RunAtLoad</key><true/><key>KeepAlive</key><true/>`
      + `<key>ProgramArguments</key><array><string>${start}</string></array></dict></plist>\n`;
    const inspection: ServiceInspection = { status: "present", name: label, definitions: [{ path: rendered.definitions[0]!.path, text }], loaded: true, running: true, pid: 2101, loadedProgram: start };
    const saved = { target, recorded: rendered.definitions, pending: null, adopted: false, appliedDigest: digest };
    const record: InstallRecord = { version: 1, services: { [label]: saved }, pendingRestarts: [], tunnelDigest: null };
    const problems: string[] = [];
    const plan = await planService(renderer, spec, digest, record, false, problems, inspection, restartHerdr);
    outcomes.push([plan?.operation, problems.length, ownedDefinitions(saved, undefined, inspection) === inspection.definitions]);
  }
  assert.deepEqual(outcomes, [["replace", 0, true], ["start", 0, true], ["replace", 0, true], [undefined, 1, false]]);
});

void test("an unverified pair replaces an unchanged service but refuses a kept-winner connector", async () => {
  const target = { kind: "launchd", label: "cairn.connector" } as const;
  const definitions = [{ path: "/fixture/cairn.connector.plist", text: "connector" }];
  const digest = "a".repeat(64);
  const manager: ServiceManager = {
    render: () => Promise.resolve({ status: "rendered", name: target.label, definitions, environment: { PATH: "/fixture" }, revalidate: () => Promise.resolve(undefined) }),
    inspect: () => Promise.resolve({ status: "present", name: target.label, definitions, loaded: true, running: true, pid: 2101, antigravityReady: false }),
    register: () => assert.fail("unexpected registration"), replace: () => assert.fail("unexpected restart"), remove: () => assert.fail("unexpected removal"), start: () => assert.fail("unexpected start"),
  };
  const spec: ServicePlan["spec"] = { target, program: "/fixture/node", arguments: [], workingDirectory: "/fixture", environment: {}, agentCommands: [],
    run: { kind: "always" }, antigravityPaths: { binary: "/fixture/agy", launcher: "/fixture/agy-launcher" } };
  const outcomes = [];
  for (const planned of [spec, { ...spec, connectorSnapshot: { prior: definitions[0]!, kinds: [] } }]) {
    const record: InstallRecord = { version: 1, services: { [target.label]: { target, recorded: definitions, pending: null, adopted: false, appliedDigest: digest } }, pendingRestarts: [], tunnelDigest: null };
    const problems: string[] = [];
    const plan = await planService(manager, planned, digest, record, false, problems);
    outcomes.push({ operation: plan?.operation, problems });
  }
  assert.deepEqual(outcomes, [{ operation: "replace", problems: [] },
    { operation: undefined, problems: ["Antigravity: cairn.connector: the running pair could not be verified"] }]);
});

void test("launchd replacement reports fixed fields without supervisor text", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-launchd-readback-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const target = { kind: "launchd", label: "cairn.connector" } as const;
  const path = join(directory, "install-record.json");
  const definitionPath = join(directory, `${target.label}.plist`);
  const plan: ServicePlan = { operation: "replace", adopted: false, digest: "a".repeat(64),
    definitions: [{ path: definitionPath, text: "replacement" }],
    spec: { target, program: "/fixture/node", arguments: [], workingDirectory: directory, environment: {}, agentCommands: [], run: { kind: "always" } } };
  let stopped = false;
  let readsAfterBootout = 0;
  let deadline: AbortController;
  const manager = createLaunchdServiceManager({ platform: "darwin", userId: 501, agentsDirectory: directory,
    deadline() {
      deadline = new AbortController();
      return deadline.signal;
    },
    pauseBetweenChecks() {
      if (readsAfterBootout === 2) deadline.abort();
      return Promise.resolve();
    },
    runTool(_program, [verb]) {
      if (verb === "bootout") stopped = true;
      if (verb === "print" && stopped) {
        if (++readsAfterBootout === 1) return Promise.resolve({ exitCode: 5, stdout: "private stdout", stderr: 'Bad request. token="private-token hidden-tail\nprivate stderr' });
        return Promise.reject(new Error("Inspection interrupted password='private hidden-tail\nprivate exception detail"));
      }
      return Promise.resolve({ exitCode: 0, stderr: "", stdout: `job = {\n\tpath = ${definitionPath}\n\tstate = waiting\n}\n` });
    },
  });
  const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
  markApplicationPending(record, [plan]);
  await assert.rejects(applyServicePlan(manager, plan, record, path), (error: unknown) => {
    assert.ok(error instanceof HostServiceFailure);
    assert.match(error.message, /step=bootout; previousJob=lost; recovery=failed/u);
    assert.doesNotMatch(error.message, /Bad request|Inspection interrupted|private|hidden-tail/u);
    return true;
  });
});

async function launchdRestoreDiagnostic(context: TestContext, restore: "no PID" | "write fails" | "reload refused" | "reload absent") {
  const directory = await mkdtemp(join(tmpdir(), "cairn-recovery-reason-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const target = { kind: "launchd", label: "cairn.connector" } as const;
  const definitionPath = join(directory, `${target.label}.plist`);
  const spec: ServicePlan["spec"] = { target, program: "/fixture/node", arguments: [], workingDirectory: directory,
    environment: {}, agentCommands: [], run: { kind: "always" } };
  const plan: ServicePlan = { operation: "replace", adopted: false, digest: "a".repeat(64), spec: { ...spec, arguments: ["--upgrade"] },
    definitions: [{ path: definitionPath, text: "replacement" }] };
  let bootstraps = 0;
  let loaded = false;
  const manager = createLaunchdServiceManager({ platform: "darwin", userId: 501, agentsDirectory: directory,
    pauseBetweenChecks: () => Promise.resolve(),
    async runTool(_program, [verb]) {
      if (verb === "bootout") loaded = false;
      if (verb === "bootstrap") {
        if (++bootstraps === 2) {
          assert.match(await readFile(definitionPath, "utf8"), /--upgrade/u);
          return { exitCode: 5, stdout: "", stderr: "Private supervisor detail" };
        }
        if (bootstraps === 3 && restore === "reload refused") return { exitCode: 5, stdout: "", stderr: "Private reload detail" };
        if (bootstraps === 3 && restore === "reload absent") return { exitCode: 0, stdout: "", stderr: "" };
        loaded = true;
      }
      if (verb === "print") {
        return loaded
          ? { exitCode: 0, stdout: `job = {\n\tpath = ${definitionPath}\n\tstate = waiting\n}\n`, stderr: "" }
          : { exitCode: 113, stdout: "", stderr: "Could not find service" };
      }
      return { exitCode: 0, stdout: verb === "-convert" ? '{"KeepAlive":true}' : "", stderr: "" };
    },
  });
  assert.equal((await manager.register(spec)).outcome, "registered");
  const previous = await readFile(definitionPath, "utf8");
  const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
  markApplicationPending(record, [plan]);
  const obstructWrite = async () => {
    await rm(definitionPath);
    await mkdir(definitionPath);
    return undefined;
  };
  const application = applyServicePlan(manager, plan, record, join(directory, "record.json"),
    undefined, undefined, {}, undefined, undefined, restore === "write fails" ? obstructWrite : undefined);
  let diagnostic: string | undefined;
  await assert.rejects(application, (error: unknown) => {
    assert.ok(error instanceof HostServiceFailure);
    assert.doesNotMatch(error.message, /Private supervisor detail|Private reload detail|EISDIR/u);
    diagnostic = error.diagnostic;
    return true;
  });
  if (restore !== "write fails") assert.equal(await readFile(definitionPath, "utf8"), previous);
  if (restore.startsWith("reload")) assert.equal(loaded, false);
  const reason = restore === "write fails" ? "definition write failed" : "definition restored, not running";
  assert.equal(diagnostic, `step=bootstrap; previousJob=lost; recovery=${reason}`);
}

void test("a failed launchd update prints what became of the previous release and no supervisor text", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-previous-release-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const target = { kind: "launchd", label: "cairn.connector" } as const;
  const plan: ServicePlan = { operation: "replace", adopted: false, digest: "a".repeat(64), definitions: [{ path: "/fixture/cairn.connector.plist", text: "proposed" }],
    spec: { target, program: "/fixture/node", arguments: [], workingDirectory: "/fixture", environment: {}, agentCommands: [], run: { kind: "always" } } };
  const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
  markApplicationPending(record, [plan]);
  const said = "could not confirm that the previous release runs";
  const unexpected = () => assert.fail("unexpected call");
  const manager: ServiceManager = { render: unexpected, register: unexpected, remove: unexpected, start: unexpected,
    replace: () => Promise.resolve({ outcome: "failed", name: target.label, step: "start", message: `did not start; ${said}: Private supervisor detail`, previousRelease: said,
      previousJob: "lost", recovery: "definition restored, activation unconfirmed" }),
    inspect: () => Promise.resolve({ status: "absent", name: target.label }) };
  await assert.rejects(applyServicePlan(manager, plan, record, join(directory, "record.json")), (error: unknown) => {
    assert.ok(error instanceof HostServiceFailure);
    assert.equal(error.diagnostic, `${said}; step=start; previousJob=lost; recovery=definition restored, activation unconfirmed`);
    return true;
  });
});

void test("a good launchd change is read again when one reading fails, and is called unread when none works", async context => {
  const target = { kind: "launchd", label: "cairn.sidecar" } as const;
  const definitions = [{ path: "/fixture/cairn.sidecar.plist", text: "proposed" }];
  const unexpected = () => assert.fail("unexpected call");
  for (const operation of ["replace", "start"] as const) for (const failures of [2, Infinity]) {
    const directory = await mkdtemp(join(tmpdir(), "cairn-read-again-"));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const plan: ServicePlan = { operation, adopted: false, digest: "a".repeat(64), definitions,
      spec: { target, program: "/fixture/node", arguments: [], workingDirectory: "/fixture", environment: {}, agentCommands: [], run: { kind: "always" } } };
    const record: InstallRecord = { version: 1, services: { [target.label]: { target, recorded: definitions, pending: null, adopted: false, appliedDigest: "b".repeat(64) } }, pendingRestarts: [], tunnelDigest: null };
    const clock = new SteppedAdmissionClock();
    let readings = 0;
    const manager: ServiceManager = { render: unexpected, register: unexpected, remove: unexpected,
      start: () => Promise.resolve({ outcome: "started", name: target.label, definitionPath: definitions[0]!.path }),
      replace: () => Promise.resolve({ outcome: "replaced", name: target.label, definitionPath: definitions[0]!.path, path: "/fixture" }),
      inspect: () => { readings += 1; return Promise.resolve(readings <= failures ? { status: "unreadable", name: target.label, message: "launchctl print incomplete service block" }
        : { status: "present", name: target.label, definitions, loaded: true, running: true, pid: 2101 }); } };
    const applying = applyServicePlan(manager, plan, record, join(directory, "record.json"), undefined, undefined, { clock });
    if (failures === 2) {
      await applying;
      assert.equal(readings, 3);
    } else {
      const failure = await applying.catch((error: unknown) => error);
      assert.ok(failure instanceof HostServiceFailure);
      assert.equal(failure.inspection, "state-unreadable");
      assert.equal(failure.diagnostic, operation === "start" ? "launchctl print incomplete service block"
        : "could not read the service after the change; step=readiness; previousJob=lost; recovery=not attempted");
      assert.equal(clock.now(), MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS);
    }
  }
});

void test("launchd replacement distinguishes a restored definition from a failed write", async context => {
  await launchdRestoreDiagnostic(context, "no PID");
  await launchdRestoreDiagnostic(context, "write fails");
});

void test("launchd replacement reports the restored definition when reload is refused", context => {
  return launchdRestoreDiagnostic(context, "reload refused");
});

void test("launchd replacement reports the restored definition when reload leaves the label absent", context => {
  return launchdRestoreDiagnostic(context, "reload absent");
});

void test("paired replacement reports fixed fields without supervisor text", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-paired-readback-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const target = { kind: "systemd-user", unitName: "cairn.herdr" } as const;
  const paths = { binary: "/fixture/agy", launcher: "/fixture/agy-launcher" };
  const plan: ServicePlan = { operation: "replace", adopted: false, digest: "a".repeat(64),
    definitions: [{ path: "/fixture/cairn.herdr.service", text: "proposed" }], apply: { expectedDefinitions: [] },
    antigravity: { paths, path: "/fixture" }, spec: { target, program: "/fixture/herdr", arguments: [],
      workingDirectory: "/fixture", environment: {}, agentCommands: [], run: { kind: "always" }, antigravityPaths: paths } };
  const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
  markApplicationPending(record, [plan]);
  const manager: ServiceManager = {
    replace: () => Promise.resolve({ outcome: "failed", name: target.unitName, step: "start", message: "start failed", previousJob: "lost" }),
    inspect: () => Promise.reject(new Error("Could not read unit token=fixture-value")),
    render: () => assert.fail("unexpected render"), register: () => assert.fail("unexpected registration"), remove: () => assert.fail("unexpected removal"), start: () => assert.fail("unexpected start"),
  };
  await assert.rejects(applyServicePlan(manager, plan, record, join(directory, "record.json")),
    (error: Error) => /step=start; previousJob=lost; recovery=failed/u.test(error.message)
      && !/start failed|Could not read unit|fixture-value/u.test(error.message));
});

void test("connector-only refresh clears the marker after startup", (context) => checkConnectorRefresh(context, "starts"));
void test("connector-only refresh keeps the marker when startup fails", (context) => checkConnectorRefresh(context, "stays-absent"));
void test("connector startup ignores a reply completed after the deadline", (context) => checkConnectorRefresh(context, "late-reply"));
void test("connector startup reports unknown when expiry leaves only a stale observation", (context) => checkConnectorRefresh(context, "stalled-read"));

const GRACEFUL_STOP_NOTE = "graceful stop timed out after 12 s, so the program was ended";

async function checkConnectorRefresh(context: TestContext, scenario: "starts" | "stays-absent" | "late-reply" | "stalled-read"): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-connector-readback-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "install-record.json");
  const name = "cairn.connector";
  const target = { kind: "launchd", label: name } as const;
  const definitions = [{ path: join(directory, `${name}.plist`), text: "replacement" }];
  const plan: ServicePlan = { operation: "replace", adopted: false, digest: "b".repeat(64), definitions,
    spec: { target, program: process.execPath, arguments: [], workingDirectory: directory, environment: {}, agentCommands: [], run: { kind: "always" } } };
  const previous = { ...definitions[0]!, text: "previous" };
  const record: InstallRecord = { version: 1, services: { [name]: { target, recorded: [previous], pending: null, adopted: false, appliedDigest: "a".repeat(64) } },
    pendingRestarts: [], tunnelDigest: null };
  const clock = new SteppedAdmissionClock();
  const starts = scenario === "starts";
  const ceiling = MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS;
  const startsAt = 20_000;
  const observedAt: number[] = [];
  const unfinishedRead = Promise.withResolvers<ServiceInspection>();
  context.after(() => unfinishedRead.resolve({ status: "absent", name }));
  let timeDuringRead = 0;
  const halfPoll = 50;
  const waitClock = { now: () => clock.now() + timeDuringRead, schedule: clock.schedule.bind(clock),
    wait: (milliseconds: number, signal: AbortSignal) => clock.wait(scenario === "late-reply" ? Math.min(milliseconds, halfPoll) : milliseconds, signal) };
  const manager: ServiceManager = {
    render: () => assert.fail("unexpected render"), register: () => assert.fail("unexpected registration"), remove: () => assert.fail("unexpected removal"), start: () => assert.fail("unexpected start"),
    replace: () => Promise.resolve({ outcome: "replaced", name, definitionPath: definitions[0]!.path, path: directory, gracefulStop: GRACEFUL_STOP_NOTE }),
    inspect: () => {
      const instant = waitClock.now();
      const hasObservedAbsence = !starts && observedAt.some((previous) => previous > 0);
      observedAt.push(instant);
      if (scenario === "late-reply" && instant === ceiling - halfPoll) {
        timeDuringRead = ceiling + 1 - instant;
        return Promise.resolve({ status: "present", name, definitions, loaded: true, running: true, pid: 56177 });
      }
      if (hasObservedAbsence && scenario === "stalled-read") {
        clock.step(ceiling - instant);
        return unfinishedRead.promise;
      }
      if (!starts && instant > 0) return Promise.resolve({ status: "absent", name });
      const running = starts && instant >= startsAt;
      return Promise.resolve({ status: "present", name, definitions, loaded: true, running, ...(running ? { pid: 56177 } : {}) });
    },
  };
  markApplicationPending(record, [plan]);
  const stderr = context.mock.method(process.stderr, "write", () => true);
  const applying = applyServicePlan(manager, plan, record, path, undefined, undefined, { clock: waitClock });
  if (starts) {
    await applying;
    assert.ok(clock.now() >= startsAt);
  } else {
    const failure = await applying.catch((error: unknown) => error);
    assert.equal(waitClock.now(), scenario === "late-reply" ? ceiling + 1 : ceiling);
    assert.ok(observedAt.at(-1)! < ceiling, "the last inspection began before expiry");
    assert.ok(failure instanceof HostServiceFailure);
    assert.equal(failure.inspection, scenario === "stalled-read" ? "unknown" : "absent");
    assert.equal(failure.diagnostic, "step=readiness; previousJob=lost; recovery=not attempted");
  }
  const warnings = stderr.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.startsWith("Warning: "));
  stderr.mock.restore();
  // CAI-5869: a replace whose stop needed the hard path says so, whatever readiness does next.
  assert.deepEqual(warnings, [`Warning: ${name}: ${GRACEFUL_STOP_NOTE}\n`]);
  assert.equal(observedAt[0], 0);
  assert.ok(observedAt.some((instant) => instant > 0));
  const saved = JSON.parse(await readFile(path, "utf8")) as InstallRecord;
  assert.deepEqual(saved.pendingRestarts, starts ? [] : [name]);
  assert.equal(saved.services[name]?.appliedDigest, starts ? plan.digest : "a".repeat(64));
  assert.deepEqual(saved.services[name]?.pending, starts ? null : definitions);
}

void test("CLI setup refuses Windows pairing before service lookup", async () => {
  const unexpected = () => assert.fail("Windows service manager was called");
  const manager: ServiceManager = { render: unexpected, inspect: unexpected, register: unexpected, replace: unexpected, remove: unexpected, start: unexpected };
  const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
  const spec: ServicePlan["spec"] = { target: { kind: "windows-task", taskName: "cairn.connector" }, program: "C:\\node.exe",
    arguments: [], workingDirectory: "C:\\work", environment: {}, agentCommands: [], run: { kind: "always" },
    antigravityPaths: { binary: "C:\\tools\\agy.exe", launcher: "C:\\tools\\agy-launcher.exe" } };
  const problems: string[] = [];
  assert.equal(await planService(manager, spec, "fixture", record, true, problems), undefined);
  assert.deepEqual(problems, ["Antigravity pairing requires POSIX setup"]);
});

void test("a recorded plist that plutil only reformatted is skipped, and one whose PATH also moved is rewritten with a line naming the change", async (context) => {
  const target = { kind: "launchd", label: "cairn.sidecar" } as const;
  const path = "/agents/cairn.sidecar.plist";
  const environment = (search: string) => `<key>EnvironmentVariables</key><dict><key>HOME</key><string>/home</string><key>PATH</key><string>${search}</string></dict>`;
  const compact = (search: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>cairn.sidecar</string><key>ProgramArguments</key><array><string>/opt/node</string><string>/opt/cairn/sidecar.js</string></array>${environment(search)}<key>KeepAlive</key><true/></dict></plist>\n`;
  const compactText = compact("/shim:/bin");
  const rendered = [{ path, text: compactText }];
  const digest = "a".repeat(64);
  const directory = await mkdtemp(join(tmpdir(), "cairn-plist-drift-"));
  const written: string[] = [];
  context.mock.method(process.stderr, "write", (chunk: string) => { written.push(chunk); return true; });
  try {
    const outcomes = [];
    for (const liveText of [plutilStyle(compact("/shim:/bin")), plutilStyle(compact("/bin:/shim"))]) {
      let live = [{ path, text: liveText }];
      const manager: ServiceManager = {
        render: () => Promise.resolve({ status: "rendered", name: target.label, definitions: rendered }),
        inspect: () => Promise.resolve({ status: "present", name: target.label, definitions: live, loaded: true, running: true, pid: 2101 }),
        replace: () => { live = rendered; return Promise.resolve({ outcome: "replaced", name: target.label, definitionPath: path, path: "/shim:/bin" }); },
        register: () => assert.fail("unexpected registration"), remove: () => assert.fail("unexpected removal"), start: () => assert.fail("unexpected start"),
      };
      const record: InstallRecord = { version: 1, services: { [target.label]: { target, recorded: rendered, pending: null, adopted: false, appliedDigest: digest } }, pendingRestarts: [], tunnelDigest: null };
      const spec: ServicePlan["spec"] = { target, program: "/opt/node", arguments: ["/opt/cairn/sidecar.js"], workingDirectory: "/opt/cairn", environment: {}, agentCommands: [], run: { kind: "always" } };
      const problems: string[] = [];
      const plan = await planService(manager, spec, digest, record, false, problems);
      if (plan !== undefined) await applyServicePlan(manager, plan, record, join(directory, "install-record.json"));
      outcomes.push({ problems, operation: plan?.operation, changed: plan?.changed });
    }
    assert.deepEqual(outcomes, [{ problems: [], operation: "skip", changed: undefined },
      { problems: [], operation: "replace", changed: ["EnvironmentVariables.PATH"] }]);
    assert.deepEqual(written, ["cairn.sidecar differs from its record (EnvironmentVariables.PATH); rewriting it\n"]);
    // A plist that matches the record, exactly or as plutil laid it out, never vouches for another loaded executable.
    const loaded = [];
    for (const [liveText, loadedProgram] of [[compactText, "/opt/node"], [compactText, "/opt/other/node"], [plutilStyle(compactText), "/opt/other/node"]] as const) {
      const manager = { inspect: () => Promise.resolve({ status: "present", name: target.label, definitions: [{ path, text: liveText }], loaded: true, running: true, pid: 2101, loadedProgram }),
        render: () => Promise.resolve({ status: "rendered", name: target.label, definitions: rendered }) } as unknown as ServiceManager;
      const record: InstallRecord = { version: 1, services: { [target.label]: { target, recorded: rendered, pending: null, adopted: false, appliedDigest: digest } }, pendingRestarts: [], tunnelDigest: null };
      const spec: ServicePlan["spec"] = { target, program: "/opt/node", arguments: ["/opt/cairn/sidecar.js"], workingDirectory: "/opt/cairn", environment: {}, agentCommands: [], run: { kind: "always" } };
      const problems: string[] = [];
      const plan = await planService(manager, spec, digest, record, false, problems);
      loaded.push({ loadedProgram, problems, operation: plan?.operation });
    }
    assert.deepEqual(loaded, [{ loadedProgram: "/opt/node", problems: [], operation: "skip" },
      { loadedProgram: "/opt/other/node", problems: [`service-modified cairn.sidecar ${path}`], operation: undefined },
      { loadedProgram: "/opt/other/node", problems: [`service-modified cairn.sidecar ${path}`], operation: undefined }]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

void test("a running Herdr whose live definition drifted from an unchanged record is replaced as a definition change", async () => {
  const target = { kind: "systemd-user", unitName: "cairn.herdr" } as const;
  const unit = (session: string) => [{ path: "/units/cairn.herdr.service", text: `[Service]\nExecStart="/opt/herdr" "--session" "main" "server"\nEnvironment="XDG_CONFIG_HOME=${session}"\n` }];
  const rendered = unit("/config");
  const digest = "a".repeat(64);
  const causes = [];
  for (const live of [rendered, unit("/edited")]) {
    const manager: ServiceManager = {
      render: () => Promise.resolve({ status: "rendered", name: target.unitName, definitions: rendered }),
      inspect: () => Promise.resolve({ status: "present", name: target.unitName, definitions: live, loaded: true, running: true, pid: 2101 }),
      register: () => assert.fail("unexpected registration"), replace: () => assert.fail("unexpected restart"), remove: () => assert.fail("unexpected removal"), start: () => assert.fail("unexpected start"),
    };
    const record: InstallRecord = { version: 1, services: { [target.unitName]: { target, recorded: rendered, pending: null, adopted: false, appliedDigest: digest } }, pendingRestarts: [], tunnelDigest: null };
    const spec: ServicePlan["spec"] = { target, program: "/opt/herdr", arguments: ["--session", "main", "server"], workingDirectory: "/opt", environment: {}, agentCommands: [], run: { kind: "always" } };
    const problems: string[] = [];
    const plan = await planService(manager, spec, digest, record, false, problems);
    causes.push({ problems, operation: plan?.operation, cause: plan?.herdrCause, changed: plan?.changed });
  }
  assert.deepEqual(causes, [{ problems: [], operation: "skip", cause: undefined, changed: undefined },
    { problems: [], operation: "replace", cause: "definition-changed", changed: ["definition"] }]);
});


void test("an invalid gateway engine ID is advisory to the install record", async t => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-engine-record-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "install-record.json");
  for (const engineId of ["", "contains spaces", "x".repeat(129), 32, null, "engine:one", "x".repeat(128)]) {
    const record = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null,
      modelGateway: { resources: [], unfinished: ["codex"], publicCaPath: join(directory, "ca.pem"), engineId } };
    await writeFile(path, JSON.stringify(record));
    const problems: string[] = [];
    const read = await readInstallRecord(path, problems);
    assert.deepEqual(problems, []);
    assert.deepEqual(read.modelGateway?.unfinished, ["codex"]);
    assert.equal(read.modelGateway?.engineId, engineId === "engine:one" || engineId === "x".repeat(128) ? engineId : undefined);
  }
});
