import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import { linkDirectory } from "../../../test-support/symlink.mts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { SYSTEM_TOOL_CLOCK } from "../src/herdr-signing/mac-tools.ts";
import { test, type TestContext } from "node:test";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import { ensureSetupProbeDirectory, runSetupPlaneProbe, setupProbeDirectoryStep } from "../src/setup-final-check.ts";
import { createSetupFinalRuntime } from "../src/setup-final-runtime.ts";
import { SETUP_FINAL_CHECK_TIMEOUT_MS, SETUP_TOOLS_WAIT_LINE, parseSetupPlaneReport, readInterruptedSetupPlaneOutput, type SetupPlaneReport, type SetupFinalRuntime } from "../src/setup-final-types.ts";
import type { SetupContext } from "../src/setup-runner.ts";
import { withOutsideCommands } from "../src/outside-command.ts";
import type { AdmissionClock } from "../src/admission-probe.ts";
import { runSetupCheck } from "../src/setup-check.ts";
import { recordFirstHost, resolveHostRecordPaths, saveFaultTaker, writeHostFault } from "@cairn/contract/host-record";
import { setupPartsPath } from "../src/setup-parts.ts";
import { buildHostInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { withWindowsFixturePowerShell, writeWindowsPrivateFixture } from "./support/windows-private-fixture.mts";
import { inspectNativeFile, protectedAccessEntries, runWindowsServiceTool, type NativeAccessEntry, type NativeFileReading } from "@cairn/host-service";
import { receiptSite, recordNewFolders } from "../src/install-receipt-writes.ts";

await test("probe directory check retains the missing-home reason", async () => {
  assert.deepEqual(await setupProbeDirectoryStep().check({ answers: {} as SetupAnswers, environment: {}, platform: "darwin", repositoryRoot: "/unused" }, new AbortController().signal),
    { state: "unknown", reason: "Home directory missing." });
});
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { waitFor } from "./support/processes.mts";
import { windowsChildVariables } from "@cairn/host-service/windows-child-environment";
import { receiptPath } from "@cairn/contract/install-receipt";
import type { ConfigEnvironment } from "@cairn/contract/config";

const TEST = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const recorded = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/resources.json", import.meta.url), "utf8")) as {
  dns: { name: string }; testInputs: { uplinkUrl: string; corpusRepository: string };
};
function report(): SetupPlaneReport {
  return { version: 1, ok: true, machines: [{ nodeId: "host", kinds: ["claude", "codex"] }],
    results: ["claude", "codex"].map(kind => ({ machine: "host", kind: kind as "claude" | "codex", ok: true, stage: "gone", cleanup: "gone", evidence: [{}] })) };
}
async function fixture(testContext: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "setup-final-")));
  testContext.after(() => rm(root, { recursive: true, force: true }));
  const environment = { ...process.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const context: SetupContext<SetupAnswers> = { platform: process.platform, repositoryRoot: root,
    environment,
    answers: { version: 1, role: "host", nodeId: "host", agents: ["claude", "codex"], gatewayKinds: [], destination: {
      hostNodeId: "host", uplinkUrl: recorded.testInputs.uplinkUrl, reviewResearchHost: "host", corpusRepository: recorded.testInputs.corpusRepository, modelGatewayMachine: null,
    } },
  };
  const lines: string[] = [];
  const saved: unknown[] = [];
  const runtime: SetupFinalRuntime = { plane: () => Promise.resolve(report()), save: evidence => { saved.push(evidence); return Promise.resolve(join(root, "evidence.json")); } };
  const options = { print: (line: string) => lines.push(line), runtime: () => runtime };
  return { root, context, lines, runtime, options, saved };
}

await test("the probe passes only on a good, saved report, and names the failure otherwise", TEST, async context => {
  for (const [outcome, line] of [["pass", "Check output: EVIDENCE"], ["machine-failure", "host codex gone: Still running (uncertain, check-failed)"],
    ["write-failure", "host unknown start: Check output not saved: Cannot keep evidence (uncertain, check-failed)"]] as const) {
    const world = await fixture(context);
    if (outcome === "machine-failure") world.runtime.plane = () => Promise.resolve({ ...report(), ok: false, failure: { machine: "host", kind: "codex", stage: "gone", reason: "Still running" } });
    if (outcome === "write-failure") world.runtime.save = () => Promise.reject(new Error("Cannot keep evidence"));
    const passed = await runSetupPlaneProbe(world.context, world.options, new AbortController().signal);
    assert.deepEqual([passed !== undefined, world.lines.includes(line.replace("EVIDENCE", join(world.root, "evidence.json")))], [outcome === "pass", true], world.lines.join("\n"));
    assert.equal(world.lines.some(line => line.startsWith("{")), false, world.lines.join("\n"));
    if (outcome !== "write-failure") assert.deepEqual(world.saved, [{ plane: await world.runtime.plane(new AbortController().signal) }]);
  }
});

await test("the probe prints a notice of the check once", TEST, async context => {
  const world = await fixture(context);
  const noticed: SetupPlaneReport = { ...report(), notices: ["Gemini is not signed in on host; run agy and sign in"] };
  world.runtime.plane = () => Promise.resolve(noticed);
  const passed = await runSetupPlaneProbe(world.context, world.options, new AbortController().signal);
  assert.deepEqual(passed, noticed);
  assert.equal(world.lines.filter(line => line === "Gemini is not signed in on host; run agy and sign in").length, 1, world.lines.join("\n"));
  assert.throws(() => parseSetupPlaneReport({ ...report(), notices: [""] }, ["host"]), /Invalid final check output/u);
});

await test("readProgress accepts a Gemini progress line on interruption", TEST, () => {
  const interrupted = readInterruptedSetupPlaneOutput({
    exitCode: 1, outputLimitExceeded: false, stdinCancelSent: false, stderr: "",
    stdout: `${JSON.stringify({ version: 1, progress: { machine: "host", kind: "gemini", name: "setup-check-0123456789abcdef0123" } })}\n`,
  }, ["host"]);
  assert.equal(interrupted.ok, false);
  assert.deepEqual(interrupted.failure, {
    machine: "host", kind: "gemini", stage: "start",
    reason: "Agent setup-check-0123456789abcdef0123 may still be running: cleanup unconfirmed.", fault: "uncertain",
    code: "interrupted", name: "setup-check-0123456789abcdef0123",
  });
});

await test("plane check progress names each wait, updates elapsed time, and stops on pass, error or cancellation", TEST, async context => {
  for (const outcome of ["pass", "error", "cancel"] as const) {
    const world = await fixture(context);
    let now = 0;
    const timers = new Set<() => void>();
    const clock: Pick<AdmissionClock, "now" | "schedule"> = { now: () => now, schedule: (callback, milliseconds) => { assert.equal(milliseconds, 1_000); timers.add(callback); return () => { timers.delete(callback); }; } };
    const lines: string[] = [];
    const pending = Promise.withResolvers<SetupPlaneReport>();
    const controller = new AbortController();
    world.runtime.plane = signal => {
      assert.equal(signal, controller.signal);
      return pending.promise;
    };
    const running = runSetupPlaneProbe(world.context, { ...world.options, clock, progress: { isTerminal: true, write: text => { lines.push(text); } } }, controller.signal);
    assert.deepEqual(lines, ["cairn: checking plane agents (0s)"]);
    now = 1_000;
    for (const callback of [...timers]) { timers.delete(callback); callback(); }
    assert.equal(lines.at(-1), "\rcairn: checking plane agents (1s)");
    if (outcome === "pass") pending.resolve(report());
    else if (outcome === "error") pending.reject(new Error("Probe failed"));
    else { controller.abort(new Error("Probe cancelled")); assert.equal(timers.size, 0); pending.reject(controller.signal.reason); }
    assert.deepEqual(await running, outcome === "pass" ? report() : undefined);
    assert.equal(timers.size, 0);
    assert.equal(lines.includes("cairn: saving check output (0s)"), outcome === "pass");
    assert.equal(world.lines.some(line => line.includes("Probe cancelled")), outcome === "cancel");
  }
  const quiet = await fixture(context);
  assert.deepEqual(await runSetupPlaneProbe(quiet.context, { ...quiet.options, progress: false,
    clock: { now: () => { throw new Error("Quiet check started progress"); }, schedule: () => { throw new Error("Quiet check scheduled progress"); } } }, new AbortController().signal), report());
});

await test("setup check shows machine-only progress and stops progress before confirmation", TEST, async context => {
  for (const machineOnly of [true, false]) {
    const world = await fixture(context);
    const stamp = { finishedAt: "2026-11-16T00:00:00.000Z", build: "0123456789abcdef0123456789abcdef01234567" };
    const path = setupPartsPath(world.context.environment);
    const text = JSON.stringify({ version: 1, parts: { install: stamp, connect: stamp, agents: stamp } });
    if (process.platform === "win32") await writeWindowsPrivateFixture(path, text);
    else { await mkdir(dirname(path), { recursive: true }); await writeFile(path, text, { mode: 0o600 }); }
    let planeCalls = 0;
    let now = 0;
    world.runtime.plane = () => { planeCalls += 1; if (machineOnly) { now = 4_000; for (const tick of [...timers]) { timers.delete(tick); tick(); } } return Promise.resolve(report()); };
    const events: string[] = [];
    const timers = new Set<() => void>();
    const asked = Promise.withResolvers<void>();
    const confirmation = Promise.withResolvers<boolean>();
    const running = runSetupCheck({ ...world.context, machineOnly, interactive: true,
      answers: { ...world.context.answers, role: "host", hostMode: "web-address", destination: {
        hostNodeId: "host", uplinkUrl: recorded.testInputs.uplinkUrl, reviewResearchHost: "host", modelGatewayMachine: null,
      }, cloudflare: { domain: recorded.dns.name, browserHostname: recorded.dns.name, uplinkHostname: recorded.dns.name, allowedEmail: "fixture@example.invalid" } },
      print: line => { world.lines.push(line); events.push(`print:${line}`); }, signal: new AbortController().signal, stamp: () => stamp,
      browser: { open: () => Promise.resolve(true), highlight: text => text },
      confirm: () => { asked.resolve(); return confirmation.promise; },
      finalCheck: { runtime: () => world.runtime, clock: { now: () => now, schedule: callback => { timers.add(callback); return () => { timers.delete(callback); }; } },
        progress: { isTerminal: !machineOnly, write: text => { events.push(text); } } } });
    if (!machineOnly) {
      await asked.promise;
      assert.equal(timers.size, 0);
      const opened = events.findIndex(line => line.startsWith("print:Opened Cairn"));
      assert.equal(events[opened - 1], "\n");
      confirmation.resolve(true);
    }
    assert.equal(await running, 0);
    assert.equal(planeCalls, 1);
    assert.equal(timers.size, 0);
    assert.deepEqual(events.filter(line => line.startsWith("cairn:")), machineOnly
      ? ["cairn: reading setup state (0s)\n", "cairn: checking plane agents (0s)\n", "cairn: checking plane agents (4s)\n", "cairn: saving check output (0s)\n"]
      : ["cairn: reading setup state (0s)", "cairn: checking plane agents (0s)",
      "cairn: saving check output (0s)", "cairn: opening Cairn (0s)", "cairn: saving check confirmation (0s)"]);
    assert.equal(Object.hasOwn((JSON.parse(await readFile(path, "utf8")) as { parts: object }).parts, "check"), !machineOnly);
  }
});

await test("setup check on a stopped host starts no agent and says whether the host was told", TEST, async context => {
  const world = await fixture(context);
  const { environment } = world.context;
  await recordFirstHost("host", environment);
  const fault = await writeHostFault("other", 3, environment);
  world.runtime.plane = () => assert.fail("started an agent");
  const check = async () => {
    world.lines.length = 0;
    const code = await runSetupCheck({ ...world.context, machineOnly: true, interactive: false, print: line => { world.lines.push(line); }, signal: new AbortController().signal,
      stamp: () => assert.fail("recorded a check"), confirm: () => assert.fail("asked"), finalCheck: { runtime: () => world.runtime, progress: false } });
    assert.equal(code, 1);
    assert.match(world.lines[0]!, /^check: Stopped: other answers as host \(number 3\)/u);
    return world.lines.slice(1);
  };
  assert.deepEqual(await check(), ["Reported to other: not yet"]);
  await saveFaultTaker(fault, "newer", environment);
  assert.deepEqual(await check(), ["Reported to newer: yes"]);
  await writeFile(resolveHostRecordPaths(environment).reportedPath, "{");
  const [problem, reported] = await check();
  assert.match(problem!, /^check: Can't read .*host-fault-reported\.json/u);
  assert.equal(reported, "Reported to other: not yet");
});

await test("empty, missing, malformed, duplicate and incomplete reports never pass", TEST, () => {
  for (const value of [undefined, {}, { ...report(), failure: { machine: "host", kind: "codex", stage: "reply", reason: "Failed" } }, { ...report(), machines: [] }, { ...report(), results: [] },
    { ...report(), results: [report().results[0], report().results[0]] },
    { ...report(), results: [{ ...report().results[0], stage: "kill" }, report().results[1]] }]) {
    assert.throws(() => parseSetupPlaneReport(value, ["host"]));
  }
  assert.throws(() => parseSetupPlaneReport(report(), ["member"]), /inventory/u);
});

await test("runtime crosses a real child process and retains raw output with the confirmation", TEST, async context => {
  const world = await fixture(context);
  const token = randomBytes(24).toString("hex");
  const environment = { ...world.context.environment, SETUP_TEST_TOKEN: token };
  await mkdir(join(world.root, "packages/cli/dist"), { recursive: true });
  await writeFile(join(world.root, "packages/cli/dist/setup-plane-check.js"), `import assert from 'node:assert/strict'; assert.deepEqual(process.argv.slice(2), ['--machine','host','--host','host','--cancel-via-stdin']); assert.equal(process.env.SETUP_TEST_TOKEN, ${JSON.stringify(token)}); console.log(${JSON.stringify(JSON.stringify(report()))});`);
  const runtime = createSetupFinalRuntime({ ...world.context, environment });
  const signal = new AbortController().signal;
  const logPath = join(world.root, "final-runtime.jsonl");
  assert.equal((await withOutsideCommands(world.context, () => runtime.plane(signal), { path: logPath, recordReceipt: false })).ok, true);
  assert.deepEqual((JSON.parse((await readFile(logPath, "utf8")).trim()) as Record<string, unknown>).limit, { kind: "local", milliseconds: 540_000 });
  const path = await runtime.save({ browser: { kind: "person-confirmed" } }, signal);
  const saved = JSON.parse(await readFile(path, "utf8")) as { output: { exitCode: number; stdout: string }; verification: unknown };
  assert.equal(saved.output.exitCode, 0);
  assert.deepEqual(JSON.parse(saved.output.stdout), report());
  assert.deepEqual(saved.verification, { browser: { kind: "person-confirmed" } });
  assert.equal(JSON.stringify(saved).includes(token), false);
  assert.equal(JSON.stringify(saved).includes(Buffer.from(token).toString("base64url")), false);
  const cancelled = new AbortController(); cancelled.abort();
  await assert.rejects(runtime.plane(cancelled.signal), /Final check interrupted/u);
  const reset = JSON.parse(await readFile(await runtime.save({}, signal), "utf8")) as Record<string, unknown>;
  assert.equal(Object.hasOwn(reset, "output"), false);
});

await test("the final runtime opts into EOF cancellation, and the screen says once that the check waits for the tool reports, while its time goes on", TEST, async context => {
  const member: SetupPlaneReport = { ...report(), machines: [{ nodeId: "member", kinds: ["codex"] }],
    results: [{ machine: "member", kind: "codex", ok: true, stage: "gone", cleanup: "gone", evidence: [{}] }] };
  // On Windows both are one run, which keeps this file within its PowerShell start allowance.
  for (const platform of new Set([process.platform, "win32"] as const)) {
    const world = await fixture(context);
    await mkdir(join(world.root, "packages/cli/dist"), { recursive: true });
    const machineWait = JSON.stringify({ version: 1, progress: { machine: "member", kind: "codex", name: "setup-check-0123456789abcdef0123",
      waiting: { step: "Waiting for member during cleanup", seconds: 2 } } });
    await writeFile(join(world.root, "packages/cli/dist/setup-plane-check.js"), `import assert from 'node:assert/strict'; assert.deepEqual(process.argv.slice(2), ['--machine','host','--host','host','--only','member','--expect-kinds','codex','--build','${"a".repeat(40)}','--cancel-via-stdin']); for (const line of ${JSON.stringify([SETUP_TOOLS_WAIT_LINE, SETUP_TOOLS_WAIT_LINE, machineWait, JSON.stringify(member)])}) console.log(line);`);
    const environment = { ...world.context.environment, ...(platform === "win32" ? { SystemRoot: "C:\\Windows", ...windowsChildVariables(process.env) } : {}) };
    const runtime = createSetupFinalRuntime({ ...world.context, platform, environment });
    const shown: string[] = [];
    let now = 0, tick: (() => void) | undefined;
    const passed = await runSetupPlaneProbe(world.context, { ...world.options, runtime: () => runtime, machine: "member", expect: { kinds: ["codex"], build: "a".repeat(40) },
      clock: { now: () => now, schedule: callback => { tick = callback; return () => undefined; } },
      progress: { isTerminal: true, write: text => { shown.push(text); if (text.includes("tool reports")) { now = 5_000; tick!(); } } } }, new AbortController().signal);
    assert.deepEqual(passed, member, world.lines.join("\n"));
    assert.deepEqual(shown.slice(0, 4), ["cairn: checking plane agents (0s)", "\n", "cairn: waiting up to 30s for the machines' tool reports\n", "cairn: checking plane agents (5s)"], platform);
    assert.equal(shown.filter(text => text.includes("tool reports")).length, 1, platform);
    assert.ok(shown.includes("cairn: Waiting for member during cleanup (2s)\n"), JSON.stringify(shown));
  }
});

await test("a check the time limit ends says time-limit, not interrupted", TEST, async context => {
  const world = await fixture(context);
  await mkdir(join(world.root, "packages/cli/dist"), { recursive: true });
  const marker = join(world.root, "started");
  await writeFile(join(world.root, "packages/cli/dist/setup-plane-check.js"), `import { writeFileSync } from 'node:fs';
console.log(JSON.stringify({ version: 1, progress: { machine: 'host', kind: 'codex', name: 'setup-check-0123456789abcdef0123' } }));
writeFileSync(${JSON.stringify(marker)}, '');
process.stdin.on('end', () => process.exit(1)); process.stdin.resume();`);
  const environment = { ...world.context.environment, ...(process.platform === "win32" ? { SystemRoot: "C:\\Windows", ...windowsChildVariables(process.env) } : {}) };
  let fire: (() => void) | undefined;
  const clock = { set: (callback: () => void, milliseconds: number) => {
    if (milliseconds !== SETUP_FINAL_CHECK_TIMEOUT_MS) return SYSTEM_TOOL_CLOCK.set(callback, milliseconds);
    fire = callback;
    return undefined;
  }, clear: (handle: unknown) => { if (handle !== undefined) SYSTEM_TOOL_CLOCK.clear(handle); } };
  const running = createSetupFinalRuntime({ ...world.context, platform: process.platform, environment }, { clock }).plane(new AbortController().signal);
  await waitFor(() => Promise.resolve(fire !== undefined && existsSync(marker) ? true : undefined), "the check helper to start");
  fire!();
  assert.equal((await running).failure?.code, "time-limit");
});

const SETUP_USER = "S-1-5-21-1-2-3-1001";
/** A profile whose setup-check folder exists with one more read entry, for the built-in Guests group, than Cairn writes. */
async function extraEntryFolder(testContext: TestContext, { flags, recorded: ours }: { flags: number; recorded: boolean }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "setup-probe-")));
  testContext.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, USERPROFILE: root, LOCALAPPDATA: join(root, "local") };
  const context: SetupContext<SetupAnswers> = { answers: {} as SetupAnswers, environment, platform: "win32", repositoryRoot: root };
  const folder = join(root, ".cairn", "setup-check");
  if (ours) await recordNewFolders(receiptSite(environment, "win32", "setup"), folder, root);
  await mkdir(folder, { recursive: true });
  const extra: NativeAccessEntry = { type: 0, flags, sid: "S-1-5-32-546", mask: 0x12_00a9 };
  let entries = [...protectedAccessEntries(SETUP_USER), extra];
  let writes = 0;
  const step = setupProbeDirectoryStep({
    inspect: (path): Promise<NativeFileReading> => Promise.resolve({ kind: "read", private: !entries.includes(extra), reparse: false, owner: SETUP_USER, user: SETUP_USER,
      realPath: path, identity: { volume: "0A00004F", fileId: "00000000004295A5" }, accessList: { present: true, protected: !entries.includes(extra), entries } }),
    protect: () => { writes += 1; entries = [...protectedAccessEntries(SETUP_USER)]; return Promise.resolve("protected" as const); },
  });
  const check = () => step.check(context, new AbortController().signal);
  const act = () => step.action(context, {} as never, new AbortController().signal);
  return { check, act, writes: () => writes };
}
const INHERITED = 0x13;
const EXPLICIT = 0x03;

await test("the setup check folder Cairn made is narrowed when its only extra entry is inherited", TEST, async context => {
  const world = await extraEntryFolder(context, { flags: INHERITED, recorded: true });
  assert.deepEqual(await world.check(), { state: "absent" });
  await world.act();
  assert.deepEqual([world.writes(), await world.check()], [1, { state: "done-and-ours" }]);
});

await test("a setup check folder with an explicit entry for another account is refused unchanged", TEST, async context => {
  const world = await extraEntryFolder(context, { flags: EXPLICIT, recorded: true });
  assert.equal((await world.check()).state, "unknown");
  await assert.rejects(world.act(), /unsafe protected directory/u);
  assert.equal(world.writes(), 0);
});

await test("a setup check folder the receipt does not show Cairn made is refused unchanged", TEST, async context => {
  const world = await extraEntryFolder(context, { flags: INHERITED, recorded: false });
  assert.equal((await world.check()).state, "unknown");
  await assert.rejects(world.act(), /unsafe protected directory/u);
  assert.equal(world.writes(), 0);
});

await test("an administrator window setup creates the setup check folder owned by this user so a normal window accepts it later", TEST, async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "setup-probe-admin-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, USERPROFILE: root, LOCALAPPDATA: join(root, "local") };
  const setupContext: SetupContext<SetupAnswers> = { answers: {} as SetupAnswers, environment, platform: "win32", repositoryRoot: root };
  // Folders created via securePrivateDirectory get this user as owner; plain mkdir in an elevated window defaults to Administrators.
  const securedOwners = new Map<string, string>();
  const securedDirectories: string[] = [];
  let elevated = true;
  const administratorsSid = "S-1-5-32-544";
  const step = setupProbeDirectoryStep({
    inspect: (path): Promise<NativeFileReading> => Promise.resolve({
      kind: "read", private: true, reparse: false, owner: securedOwners.get(path) ?? administratorsSid, user: SETUP_USER, elevated,
      realPath: path, identity: { volume: "0A00004F", fileId: "00000000004295A6" },
      accessList: { present: true, protected: true, entries: [{ type: 0, flags: 0x03, sid: SETUP_USER, mask: 0x1f_01ff }] },
    }),
    secure: async (directories) => {
      for (const directory of directories) {
        securedDirectories.push(directory);
        await mkdir(directory, { recursive: true });
        securedOwners.set(directory, SETUP_USER);
      }
    },
  });
  await step.action(setupContext, {} as never, new AbortController().signal);
  elevated = false;
  assert.deepEqual(await step.check(setupContext, new AbortController().signal), { state: "done-and-ours" });
  assert.deepEqual(securedDirectories, [join(root, ".cairn"), join(root, ".cairn", "setup-check")]);
});

/** The receipt lines that name the setup check folder, as written; reading them back would merge a second record into the first. */
async function probeFolderRecords(environment: ConfigEnvironment, platform: NodeJS.Platform): Promise<unknown[]> {
  const lines = (await readFile(receiptPath(environment, platform)!, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { path?: string; ownership?: string });
  return lines.filter(line => line.path === join(environment.HOME!, ".cairn", "setup-check")).map(line => line.ownership);
}
await test("CAI-6740 setup after an install finds the folder made and records it no second time", TEST, async context => {
  const root = await realpath(await privateTempDirectory(join(tmpdir(), "setup-probe-install-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, XDG_STATE_HOME: join(root, "state") };
  const machine = { environment, platform: process.platform, repositoryRoot: root };
  const warned: string[] = [];
  await ensureSetupProbeDirectory(machine, line => warned.push(line));
  assert.equal(warned.length, 0, warned.join("\n"));
  const step = setupProbeDirectoryStep();
  assert.deepEqual(await step.check({ ...machine, answers: {} as SetupAnswers }, new AbortController().signal), { state: "done-and-ours" });
  await ensureSetupProbeDirectory(machine, line => warned.push(line));
  assert.deepEqual([await probeFolderRecords(environment, process.platform), warned], [["created"], []]);
  // A file where the folder belongs is refused: one line, and the install goes on.
  await rm(join(root, ".cairn", "setup-check"), { recursive: true });
  await writeFile(join(root, ".cairn", "setup-check"), "");
  await ensureSetupProbeDirectory(machine, line => warned.push(line));
  // A receipt that cannot be written stops the folder being made, which is one line too.
  await rm(join(root, ".cairn"), { recursive: true });
  await rm(receiptPath(environment, process.platform)!);
  await mkdir(receiptPath(environment, process.platform)!);
  await ensureSetupProbeDirectory(machine, line => warned.push(line));
  assert.deepEqual(warned.map(line => line.split(":")[0]), ["Setup check folder left as it is", "Setup check folder not made"], warned.join("\n"));
});

/** An installed host config, with the connector's own spawn root when one is given. */
async function installedMachine(testContext: TestContext, spawnRoot?: (home: string) => string) {
  const home = await realpath(await privateTempDirectory(join(tmpdir(), "setup-probe-root-")));
  testContext.after(() => rm(home, { recursive: true, force: true }));
  const environment = { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") };
  const config = buildHostInstallConfig({ nodeId: "host", browserOrigin: `https://${recorded.dns.name}`, uplinkHostname: new URL(recorded.testInputs.uplinkUrl).hostname,
    tunnelName: "test", reviewResearchHostNodeId: "host", environment, repositoryRoot: home, nodeProgram: process.execPath, connectorLabel: "test-connector" });
  const root = spawnRoot?.(home);
  const connector = config.connector!;
  const path = resolveHostInstallPaths(environment, "host").configPath;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify(root === undefined ? config : { ...config, connector: { ...connector, paths: { ...connector.paths, spawnRoot: root } } }), { mode: 0o600 });
  const warned: string[] = [];
  const machine = { environment, platform: process.platform, repositoryRoot: home };
  const install = () => ensureSetupProbeDirectory(machine, line => warned.push(line));
  return { home, root, warned, install, machine, configPath: path };
}

await test("the setup check folder is made under the connector's spawn root when the config sets one", TEST, async context => {
  const set = await installedMachine(context, home => join(home, "agents"));
  await mkdir(set.root!, { mode: 0o700 });
  await set.install();
  assert.ok((await stat(join(set.root!, ".cairn", "setup-check"))).isDirectory(), set.warned.join("\n"));
  await assert.rejects(stat(join(set.home, ".cairn", "setup-check")), { code: "ENOENT" });
  const unset = await installedMachine(context);
  await unset.install();
  assert.ok((await stat(join(unset.home, ".cairn", "setup-check"))).isDirectory(), unset.warned.join("\n"));
  assert.deepEqual([set.warned, unset.warned], [[], []]);
});

await test("a configured spawn root that is missing is one warning and is not made", TEST, async context => {
  const machine = await installedMachine(context, home => join(home, "gone"));
  await machine.install();
  assert.deepEqual(machine.warned, [`Setup check folder left as it is: connector.paths.spawnRoot is not a folder: ${machine.root!}`]);
  await assert.rejects(stat(machine.root!), { code: "ENOENT" });
});

await test("a start folder behind a link gets its check folder at the real path, and the receipt names that path", TEST, async context => {
  const machine = await installedMachine(context, home => join(home, "link"));
  const real = join(machine.home, "agents");
  await mkdir(real, { mode: 0o700 });
  await linkDirectory(real, machine.root!);
  await machine.install();
  await machine.install();
  const folder = join(real, ".cairn", "setup-check");
  assert.ok((await stat(folder)).isDirectory(), machine.warned.join("\n"));
  assert.deepEqual(machine.warned, []);
  // This fixture has no LOCALAPPDATA, so on Windows it has no receipt.
  if (process.platform === "win32") return;
  const receipt = await readFile(receiptPath(machine.machine.environment, process.platform)!, "utf8");
  assert.deepEqual(receipt.trim().split("\n").map(line => (JSON.parse(line) as { path?: string }).path).filter(path => path?.endsWith("setup-check")), [folder]);
});

await test("setup names the check folder it cannot make", { ...TEST, skip: process.platform === "win32" }, async context => {
  const machine = await installedMachine(context, home => join(home, "agents"));
  await mkdir(machine.root!);
  await chmod(machine.root!, 0o777);
  await machine.install();
  const folder = join(machine.root!, ".cairn", "setup-check");
  assert.deepEqual(machine.warned, [`Setup check folder not made: Cannot use ${folder}: unsafe protected directory`]);
  await mkdir(folder, { recursive: true });
  const given = { ...machine.machine, answers: {} as SetupAnswers };
  assert.deepEqual(await setupProbeDirectoryStep().check(given, new AbortController().signal), { state: "unknown", reason: `Cannot use ${folder}: unsafe protected directory` });
});

await test("setup says that it has no permission for the check folder", { ...TEST, skip: process.platform === "win32" || process.getuid?.() === 0 }, async context => {
  const machine = await installedMachine(context, home => join(home, "agents"));
  await mkdir(machine.root!);
  await chmod(machine.root!, 0o500);
  await machine.install();
  assert.deepEqual(machine.warned, [`Setup check folder not made: Cannot use ${join(machine.root!, ".cairn", "setup-check")}: no permission`]);
});

await test("setup refuses a start folder that is not an absolute path", TEST, async context => {
  const machine = await installedMachine(context, () => ".");
  await machine.install();
  assert.deepEqual(machine.warned, ["Setup check folder left as it is: connector.paths.spawnRoot is not an absolute path: ."]);
});

await test("an unreadable config leaves setup's folder step on the home folder", TEST, async context => {
  const world = await installedMachine(context);
  await writeFile(world.configPath, "{");
  const step = setupProbeDirectoryStep();
  const given = { ...world.machine, answers: {} as SetupAnswers };
  const signal = new AbortController().signal;
  assert.deepEqual(await step.check(given, signal), { state: "absent" });
  await step.action(given, {} as never, signal);
  assert.ok((await stat(join(world.home, ".cairn", "setup-check"))).isDirectory());
});

await test("under a spawn root with inherited wide access the made folders are private, and an older .cairn keeps its rules",
  { ...TEST, skip: process.platform !== "win32" }, async context => withWindowsFixturePowerShell(async () => {
    const icacls = async (...given: string[]) => { const run = await runWindowsServiceTool("icacls.exe", given); assert.equal(run.exitCode, 0, run.stdout); return run.stdout; };
    const rules = (folders: string[]) => Promise.all(folders.map(folder => icacls(folder)));
    const isPrivate = async (path: string) => { const read = await inspectNativeFile(path, "directory"); return read.kind === "read" && read.private && read.owner === read.user; };
    for (const older of [false, true]) {
      const world = await installedMachine(context, home => join(home, "agents"));
      const shared = join(world.root!, ".cairn");
      await mkdir(world.root!);
      // What a second drive hands down: Authenticated Users may change and Users may read.
      await icacls(world.root!, "/grant", "*S-1-5-11:(OI)(CI)M", "*S-1-5-32-545:(OI)(CI)RX");
      if (older) await mkdir(shared);
      const kept = older ? [world.root!, shared] : [world.root!];
      const before = await rules(kept);
      await world.install();
      await world.install();
      assert.deepEqual(world.warned, []);
      assert.deepEqual([await isPrivate(join(shared, "setup-check")), await isPrivate(shared)], [true, !older]);
      assert.deepEqual(await rules(kept), before);
    }
  }));
