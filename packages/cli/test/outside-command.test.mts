import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import filesystem from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { readWindowsFileDescriptor, runScript, serviceCommandPolicy, withSharedPowerShell, createWindowsConfigWriteOperations } from "@cairn/host-service";
import { LOCAL_TOOL_HANG_CEILING_MS, OutsideCommandFailure, outsideCommandDeadlineFailure, runOutsideCommand, setupCommandLog, withOutsideCommands, withOutsideCommandStep } from "../src/outside-command.ts";
import { captureReadinessProgram, createSetupReadinessRuntime } from "../src/setup-readiness-runtime.ts";
import { captureLoggedToolProcess } from "../src/setup-tool-process.ts";
import { createSetupCommandRunner, createSetupCliResolver, createLoggedSetupBrowser, createLoggedMacToolRunner, withLoggedServiceCommands, createLoggedDockerAdapter } from "../src/setup-command-runner.ts";
import { planContainers, stageGatewayContainers } from "../src/gateway-move-plan.ts";
import { PrivateEnvironment } from "../src/gateway-move-source-types.ts";
import { runDockerProgramWithInput } from "../src/model-gateway-install.ts";
import { limited, survivingSignals } from "../src/model-gateway-update.ts";
import { admissionClock } from "../src/admission-probe.ts";
import { SETUP_FINAL_CHECK_TIMEOUT_MS } from "../src/setup-final-types.ts";
import { createSetupToolRuntime } from "../src/setup-tool-runtime.ts";
import { runSetupSteps } from "../src/setup-runner.ts";
import { ConfigPublicationError, nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { SteppedClock } from "./support/setup-clock.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { fatalShellHoldingStdout } from "../../../test-support/agent-cli.mts";
import { withEmptyPath } from "../../../test-support/empty-path.mts";
import { windowsChildVariables } from "@cairn/host-service/windows-child-environment";

async function sandbox(context: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "outside-command-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  return { platform: process.platform, environment: { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_STATE_HOME: home, ...windowsChildVariables(process.env) }, signal: new AbortController().signal, commandLog: setupCommandLog };
}

void test("staged Docker arguments are private by position in command logs and failures", async context => {
  const local = await sandbox(context);
  const name = "gateway1", image = "registry.example/gateway:1", id = "a".repeat(64), volume = "gateway-data";
  const check = async (index: number, value: string, wsl = false, throws = false) => {
    const logPath = join(local.environment.HOME, `docker-${index}.jsonl`);
    const ports = [{ hostPort: 2455, containerPort: 2455 }], environment = { CAIRN_DEFAULT: "16" };
    const [plan] = planContainers({ containers: [{ kind: "codex", id, image, imageId: id, transfer: { pull: image }, ports, stopTimeout: 60,
      plan: { kind: "codex-lb", name, image, volume, mountPath: "/data", command: [], ports, environment, restartPolicy: "always" },
      environment: new PrivateEnvironment(new Map([["CAIRN_DEFAULT", "16"], ["OWNER", "xy"]])), command: [value], entrypoint: "private-entrypoint", restartPolicy: "always" }] });
    const diagnostic = `bad argument at private-entrypoint: 16, 60, 127.0.0.1:2455:2455, OWNER=xy and xy: ${value}`;
    const adapter = createLoggedDockerAdapter({ ...local, platform: wsl ? "win32" : local.platform, architecture: process.arch },
      { withInput: runDockerProgramWithInput, run: (program, args, _mode, _signal, record) => {
      if (args.includes("info")) return Promise.resolve({ exitCode: program === "wsl.exe" ? 0 : 1, stdout: "27.0" });
      if (throws && args.includes("create")) return Promise.reject(new Error(diagnostic));
      const result = args.includes("create") ? { exitCode: 7, stdout: "", stderr: diagnostic }
        : args.includes("volume") ? { exitCode: 0, stdout: id } : { exitCode: 1, stdout: "", stderr: "No such container" };
      record?.(result);
      return Promise.resolve(result);
    } }, () => wsl ? undefined : "ssh://fixture@docker");
    const guarded = survivingSignals({ context: { adapter: limited(adapter, admissionClock) }, signals: { count: 0 } });
    const error = await withOutsideCommands(local, () => stageGatewayContainers(guarded, [plan!],
      { complete: true, volumes: [{ name: volume, containerId: id }], files: [] }, [], () => Promise.resolve()),
    { path: logPath, recordReceipt: false }).catch((cause: unknown) => cause);
    const row = (await readFile(logPath, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { tool: string; arguments: string[]; stderrTail: string })
      .find(item => item.arguments.includes("create"))!;
    assert.deepEqual([row.tool, row.arguments.at(-2), row.arguments.at(-1), row.arguments[row.arguments.indexOf("--name") + 1]],
      [wsl ? "wsl.exe" : "docker", image, "[redacted]", name]);
    for (const flag of ["--entrypoint", "--publish", "--stop-timeout", "--env"]) assert.equal(row.arguments[row.arguments.indexOf(flag) + 1], "[redacted]");
    assert.equal(row.arguments[row.arguments.lastIndexOf("--env") + 1], "[redacted]");
    assert.ok(error instanceof Error);
    if (throws) {
      assert.ok(error.cause instanceof OutsideCommandFailure && error.cause.message.startsWith("docker failed."));
      assert.ok(error.cause.cause instanceof Error);
      const expected = "bad argument at [redacted]: 16, 60, 127.0.0.1:2455:2455, [redacted] and [redacted]: [redacted]";
      assert.equal(error.cause.cause.message, expected);
      assert.equal(row.stderrTail, expected);
    }
    else {
      const shown = value === "1" ? "[redacted]6, 60, [redacted]27.0.0.[redacted]:2455:2455" : "16, 60, 127.0.0.1:2455:2455";
      const expected = `bad argument at [redacted]: ${shown}, [redacted] and [redacted]: [redacted]`;
      assert.equal(row.stderrTail, expected);
      assert.equal(error.message, `Could not create container ${name}: ${expected}`);
    }
  };
  await context.test("a plain private argument stays out of logs and errors", () => check(0, "fixture-private-argument"));
  await context.test("a one-character private argument keeps the image and name readable", () => check(1, "1"));
  await context.test("private values are redacted before trimming with public Docker diagnostics intact", () => check(2, " padded value \n", true));
  await context.test("a thrown Docker failure preserves its already-redacted cause", () => check(3, "docker", false, true));
  await context.test("a private logs argument keeps the redacted Docker diagnostic", () => check(4, "logs"));
});

void test("a local hang names the tool, ceiling and elapsed time", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  for (const stop of ["local", "step", "caller"] as const) {
    const local = await sandbox(context);
    const caller = new AbortController();
    local.signal = caller.signal;
    const controller = new AbortController();
    context.after(() => controller.abort());
    const clock = new SteppedClock();
    let elapsed = 0;
    const ready = Promise.withResolvers<AbortSignal>();
    const pending = withOutsideCommandStep({ clock, now: () => elapsed, milliseconds: stop === "step" ? 40_000 : 600_000, signal: controller.signal }, () =>
      runOutsideCommand(local, { tool: "hung-tool", arguments: ["cairn-sidecar"], kind: "local" }, async (signal) => {
        assert.match(outsideCommandDeadlineFailure(new Error("Step deadline"))?.message ?? "", /cairn-sidecar/u);
        ready.resolve(signal);
        await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => { assert.ok(signal.reason instanceof Error); reject(signal.reason); }, { once: true }));
      })).then(() => assert.fail("hung command succeeded"), (error: unknown) => error);
    const signal = await ready.promise;
    elapsed = stop === "local" ? LOCAL_TOOL_HANG_CEILING_MS : 40_000;
    if (stop === "step") controller.abort(new Error("Step deadline"));
    else if (stop === "caller") caller.abort(new Error("Caller cancelled"));
    clock.advance(stop === "local" ? elapsed : 0);
    assert.equal(signal.aborted, true);
    const error = await pending;
    assert.ok(error instanceof OutsideCommandFailure);
    assert.match(error.message, stop === "local" ? /hung-tool stopped at 300000 ms after 300000 ms/u
      : stop === "step" ? /hung-tool stopped at the step deadline \(40000 ms\) after 40000 ms/u : /hung-tool cancelled after 40000 ms/u);
    const row = JSON.parse((await readFile(error.logPath, "utf8")).trim()) as Record<string, unknown>;
    assert.deepEqual([row.elapsedMs, row.limit, row.exitCode], [elapsed, { kind: stop === "step" ? "step" : "local", milliseconds: stop === "step" ? 40_000 : 300_000 }, null]);
  }
});

void test("failure logs redact argument and stderr secrets and setup prints the log path", async (context) => {
  const local = await sandbox(context);
  const cause = new Error("private exception text");
  const lines: string[] = [];
  let failure: OutsideCommandFailure | undefined;
  const result = await runSetupSteps([{ id: "tool-install", applies: () => true, check: () => Promise.resolve({ state: "absent" as const }),
    action: async (_context, _handoffs, signal) => {
      try { await runOutsideCommand({ ...local, signal }, { tool: "installer", arguments: ["--token", "short-argument-secret"], kind: "local" }, (_signal, record) => {
        record({ exitCode: 7, stderr: `${"word".repeat(20_000)} failed: short-argument-secret; token=stderr-only-secret` }); throw cause;
      }); } catch (error) { assert.ok(error instanceof OutsideCommandFailure); failure = error; throw error; }
    },
  }], { ...local, answers: {}, repositoryRoot: "/fixture" }, { print: (line) => lines.push(line) });
  assert.equal(result.exitCode, 1);
  assert.ok(failure);
  assert.equal(failure.cause, cause);
  assert.ok(lines.some((line) => line.includes(failure!.logPath)));
  const text = await readFile(failure.logPath, "utf8");
  assert.doesNotMatch(text + lines.join("\n"), /short-argument-secret|stderr-only-secret|private exception text/u);
  const row = JSON.parse(text.trim()) as Record<string, unknown>;
  assert.deepEqual([row.tool, row.arguments, row.exitCode], ["installer", ["--token", "[redacted]"], 7]);
  assert.equal(typeof row.stderrTail, "string");
  assert.match(row.stderrTail as string, /failed: \[redacted\]; /u);
  assert.equal(typeof row.elapsedMs, "number");
  assert.deepEqual(row.limit, { kind: "local", milliseconds: 300_000 });
  if (process.platform !== "win32") assert.equal((await stat(failure.logPath)).mode & 0o777, 0o600);
});

void test("an unwritable log returns a note while the command succeeds", async (context) => {
  const local = await sandbox(context);
  const blocked = join(local.environment.HOME, "blocked");
  await writeFile(blocked, "keep");
  const result = await runOutsideCommand({ ...local, environment: { ...local.environment, XDG_STATE_HOME: blocked, LOCALAPPDATA: blocked } },
    { tool: "working-tool", arguments: [], kind: "local" }, (_signal, record) => { record({ exitCode: 0, stderr: "" }); return Promise.resolve("done"); });
  assert.equal(result.value, "done");
  assert.match(result.note ?? "", /Cannot write setup log/u);
  assert.equal(await readFile(blocked, "utf8"), "keep");
});

void test("a log publication failure keeps the work outcome", async context => {
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) {
    const local = await sandbox(context);
    const path = join(local.environment.HOME, outcome + ".jsonl");
    const warning = outcome + ": move at " + path;
    const warnings: string[] = [];
    const workFailure = new Error("The logged work failed");
    let attempts = 0;
    // Windows publishes a command's lines when a scope ends, so each command gets its own.
    const command = (tool: string) => withOutsideCommands(local, () => runOutsideCommand(local, { tool, arguments: [], kind: "local" },
      (_signal, record) => { record({ exitCode: 0, stderr: "" }); return Promise.resolve(tool); }));
    const work = withOutsideCommands(local, async () => {
      await command("first");
      await command("second");
      const third = await command("third");
      if (outcome === "unconfirmed") throw workFailure;
      return third.value;
    }, { path, report: note => { if (note.startsWith(outcome)) warnings.push(note); }, writeOperations: {
      ...nodeConfigWriteOperations,
      async commitReplacing(source, target) {
        attempts += 1;
        if (outcome === "unconfirmed") await nodeConfigWriteOperations.commitReplacing(source, target);
        throw new ConfigPublicationError(outcome, warning);
      },
    } });
    if (outcome === "unconfirmed") await assert.rejects(work, error => error === workFailure);
    else assert.equal(await work, "third");
    assert.deepEqual(warnings, [warning]);
    assert.equal(attempts, 1);
    const tools = (await readFile(path, "utf8")).trim().split("\n").map(line => (JSON.parse(line) as { tool: string }).tool);
    assert.deepEqual(tools, outcome === "confirmed-refused" ? ["first"] : ["first", "second"]);
  }
});

void test("profile-shell lookup logs stderr bytes without profile text", { skip: process.platform === "win32" }, async (context) => {
  const local = await sandbox(context);
  const secret = "unlabelled-shell-startup-value";
  await writeFile(join(local.environment.HOME, ".bash_profile"), 'printf \'%s\' "$SHELL_PROFILE_SECRET" >&2\n');
  await createSetupToolRuntime({ ...local, architecture: process.arch,
    environment: { ...local.environment, SHELL: "/bin/bash", SHELL_PROFILE_SECRET: secret },
  }, setupCommandLog).resolve("herdr");
  const path = (await readdir(local.environment.HOME, { recursive: true })).find((entry) => entry.endsWith("setup-commands.jsonl"));
  assert.ok(path);
  const text = await readFile(join(local.environment.HOME, path), "utf8");
  assert.equal(text.includes(secret), false);
  const row = JSON.parse(text.trim()) as Record<string, unknown>;
  assert.deepEqual([row.tool, row.exitCode, row.stderrTail], ["bash", 0, ""]);
  assert.equal(typeof row.stderrBytes, "number");
  assert.ok((row.stderrBytes as number) >= Buffer.byteLength(secret));
});

void test("migrated captures log slow results, handled failures and the final-check ceiling outside the receipt", async context => {
  const local = await sandbox(context);
  const path = join(local.environment.HOME, "uninstall.jsonl");
  const reports: string[] = [];
  const clock = new SteppedClock();
  let elapsed = 0;
  await withOutsideCommands({ ...local }, () => withOutsideCommandStep({ clock, now: () => elapsed, milliseconds: 600_000, signal: local.signal }, async () => {
    await runOutsideCommand(local, { tool: "slow-tool", arguments: [], kind: "local" }, (_signal, record) => {
      elapsed += 20_000; record({ exitCode: 0, stderr: "" }); return Promise.resolve();
    });
    const tool = { ...local, architecture: process.arch };
    const result = await captureReadinessProgram(tool, process.execPath, ["-e", "process.stderr.write('failure cause');process.exitCode=7"]);
    assert.equal(result.exitCode, 7);
    assert.equal((await createSetupCommandRunner(tool)(join(local.environment.HOME, "missing-tool"), [])).exitCode, 127);
    await captureLoggedToolProcess(tool, process.execPath, ["-e", ""], local.environment, { limitMs: SETUP_FINAL_CHECK_TIMEOUT_MS });
  }), { path, report: line => reports.push(line) });
  const rows = (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(rows.map(row => [row.exitCode, row.limit]), [[0, { kind: "local", milliseconds: 300_000 }],
    [7, { kind: "local", milliseconds: 300_000 }], [null, { kind: "local", milliseconds: 300_000 }], [0, { kind: "local", milliseconds: 540_000 }]]);
  assert.equal(rows[0]!.elapsedMs, 20_000);
  assert.equal(rows[1]!.stderrTail, "failure cause");
  assert.match(String(rows[2]!.stderrTail), /ENOENT/u);
  assert.deepEqual(reports, [`Log: ${path}`]);
  assert.deepEqual(await readdir(local.environment.HOME), ["uninstall.jsonl"]);
  await withOutsideCommands(local, () => runOutsideCommand(local, { tool: "probe", arguments: [], kind: "local" }, () => Promise.resolve()), { path });
  assert.deepEqual(await readdir(local.environment.HOME), ["uninstall.jsonl"]);
  assert.equal((await readFile(path, "utf8")).trim().split("\n").length, 4);
});

void test("injected Windows service commands share their helper and log named script failures", async context => {
  const local = await sandbox(context);
  const path = join(local.environment.HOME, "service.jsonl");
  let starts = 0;
  const tool = { ...local, platform: "win32" as const, architecture: process.arch, environment: { ...local.environment, SystemRoot: "C:\\Windows", ...windowsChildVariables(process.env) } };
  const outcomes = await withOutsideCommands(local, () => withLoggedServiceCommands(tool, () => withSharedPowerShell(async () => {
    const runner = createSetupCommandRunner(tool);
    const outcomes = [await runScript(runner, "inspect", "", undefined, ["cairn-sidecar"]), await runScript(runner, "remove", "", undefined, ["cairn-sidecar"])];
    await createSetupReadinessRuntime(tool, options => ({
      inspect: async () => { await runScript(options.runTool, "inspect", "", undefined, ["cairn-wsl-holder"]); return { status: "unreadable", name: "cairn-wsl-holder", message: "Access denied" }; },
      render: () => assert.fail("unreadable holder"), register: () => assert.fail("unreadable holder"), replace: () => assert.fail("unreadable holder"), remove: () => assert.fail("unreadable holder"), stop: () => assert.fail("unreadable holder"), start: () => assert.fail("unreadable holder"),
    })).holder();
    await assert.rejects(createWindowsConfigWriteOperations().createPrivateDirectory("C:\\private"), /Private ACL refused/u);
    const lookup = await createSetupCliResolver(tool)("herdr");
    assert.equal(lookup.found, false);
    if (!lookup.found) assert.match(lookup.detail, /Access denied/u);
    assert.equal((await readWindowsFileDescriptor(join(local.environment.HOME, "descriptor-fixture"))).kind, "unreadable");
    return outcomes;
  }, { platform: "win32", startProcess: () => {
    starts += 1;
    const helper = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => { queueMicrotask(() => helper.emit("exit")); return true; } });
    createInterface({ input: helper.stdin }).on("line", line => {
      const { id } = JSON.parse(line) as { id: number };
      const stdout = id === 4 ? 'cairn-private-publication:{"status":"failed","message":"Private ACL refused"}' : 'cairn-task-result:{"status":"failed","step":"read","message":"Access denied"}';
      helper.stdout.write(`cairn-task-result:${JSON.stringify({ id, exitCode: 1, stdout, stderr: "" })}\n`);
    });
    return helper;
  } })), { path, recordReceipt: false });
  assert.equal(starts, 1);
  assert.ok(outcomes.every(outcome => "failure" in outcome && outcome.failure.message === "Access denied"));
  const rows = (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual([rows[2]!.arguments, rows[2]!.stderrTail], [["inspect", "cairn-wsl-holder"], "Access denied"]);
  assert.equal(rows[3]!.stderrTail, "Private ACL refused");
  assert.deepEqual(rows.at(-1)?.arguments, ["key-acl"]);
  assert.deepEqual(rows.at(-1)?.limit, { kind: "local", milliseconds: 120_000 });
  assert.deepEqual(rows.slice(0, 2).map(row => [row.arguments, row.exitCode, row.stderrTail, row.limit]), ["inspect", "remove"].map(operation =>
    [[operation, "cairn-sidecar"], 1, "Access denied", { kind: "local", milliseconds: 300_000 }]));
});

void test("a log with only a successful Windows file check prints no Log line, while a tool or failed check does", async context => {
  const local = await sandbox(context);
  const tool = { ...local, platform: "win32" as const, architecture: process.arch, environment: { ...local.environment, SystemRoot: "C:\\Windows", ...windowsChildVariables(process.env) } };
  const validDescriptor = JSON.stringify({
    status: "read", reparse: false, directory: false, readable: true, openFailure: "",
    daclPresent: true, daclNull: false, owner: "S-1-5-21-1-1001", user: "S-1-5-21-1-1001",
    groups: [], entries: [], label: "none",
  });
  let starts = 0;
  let failNext = false;
  const unexpected: string[] = [];
  await withLoggedServiceCommands(tool, () => withSharedPowerShell(async () => {
    const quietPath = join(local.environment.HOME, "quiet.jsonl");
    const quietReports: string[] = [];
    const quietReading = await withOutsideCommands(tool, () => readWindowsFileDescriptor(join(local.environment.HOME, "answers.json")),
      { path: quietPath, recordReceipt: false, report: line => quietReports.push(line), writeOperations: nodeConfigWriteOperations });
    assert.equal(quietReading.kind, "read");
    assert.deepEqual(quietReports, []);
    await assert.rejects(stat(quietPath), { code: "ENOENT" });

    const toolPath = join(local.environment.HOME, "tool.jsonl");
    const toolReports: string[] = [];
    await withOutsideCommands(tool, async () => {
      assert.equal((await readWindowsFileDescriptor(join(local.environment.HOME, "answers.json"))).kind, "read");
      await runOutsideCommand(tool, { tool: "git", arguments: ["--version"], kind: "local" },
        (_signal, record) => { record({ exitCode: 0, stderr: "" }); return Promise.resolve(); });
    }, { path: toolPath, recordReceipt: false, report: line => toolReports.push(line), writeOperations: nodeConfigWriteOperations });
    assert.deepEqual(toolReports, [`Log: ${toolPath}`]);
    const toolRows = (await readFile(toolPath, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { tool: string });
    assert.deepEqual(toolRows.map(row => row.tool), ["git"]);

    failNext = true;
    const failedPath = join(local.environment.HOME, "failed.jsonl");
    const failedReports: string[] = [];
    const failedReading = await withOutsideCommands(tool, () => readWindowsFileDescriptor(join(local.environment.HOME, "answers.json")),
      { path: failedPath, recordReceipt: false, report: line => failedReports.push(line), writeOperations: nodeConfigWriteOperations });
    assert.equal(failedReading.kind, "unreadable");
    assert.deepEqual(failedReports, [`Log: ${failedPath}`]);
    const failedRows = (await readFile(failedPath, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { arguments: string[]; exitCode: number; stderrTail: string });
    assert.deepEqual(failedRows.map(row => [row.arguments, row.exitCode, row.stderrTail]), [[["key-acl"], 1, "Access denied"]]);
  }, { platform: "win32", startProcess: () => {
    starts += 1;
    const helper = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => { queueMicrotask(() => helper.emit("exit")); return true; } });
    createInterface({ input: helper.stdin }).on("line", line => {
      const { id, script } = JSON.parse(line) as { id: number; script?: string };
      const operation = script?.match(/^# cairn-operation:\s*(\S+)/u)?.[1] ?? "unknown";
      if (operation !== "key-acl") {
        unexpected.push(operation);
        helper.stdout.write(`cairn-task-result:${JSON.stringify({ id, exitCode: 1, stdout: "", stderr: `unexpected PowerShell operation: ${operation}` })}\n`);
        return;
      }
      const stdout = failNext
        ? 'cairn-task-result:{"status":"failed","step":"read","message":"Access denied"}'
        : `cairn-task-result:${validDescriptor}`;
      helper.stdout.write(`cairn-task-result:${JSON.stringify({ id, exitCode: failNext ? 1 : 0, stdout, stderr: "" })}\n`);
    });
    return helper;
  } }));
  assert.deepEqual(unexpected, []);
  assert.equal(starts, 1);
});

void test("a cancelled Windows session leaves log publication outside its request queue", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const local = await sandbox(context), controller = new AbortController(), clock = new SteppedClock();
  const started = Promise.withResolvers<void>();
  let inRequest = false, prematureWrites = 0;
  const mkdir = filesystem.mkdir;
  context.mock.method(filesystem, "mkdir", (...args: Parameters<typeof mkdir>) => {
    if (inRequest) { prematureWrites += 1; throw new Error("Publication still holds the request queue"); }
    return Reflect.apply(mkdir, filesystem, args);
  });
  syncBuiltinESMExports();
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
  const tool = { ...local, platform: "win32" as const, architecture: process.arch, signal: controller.signal };
  const path = join(local.environment.HOME, "cancelled.jsonl");
  await withOutsideCommands(local, () => withLoggedServiceCommands(tool, () => withSharedPowerShell(async () => {
    inRequest = true;
    const pending = withOutsideCommandStep({ signal: controller.signal, clock, now: () => 0, milliseconds: 600_000 }, () =>
      runScript(createSetupCommandRunner(tool), "inspect", "", undefined, ["cairn-sidecar"]));
    await started.promise;
    clock.advance(LOCAL_TOOL_HANG_CEILING_MS);
    const outcome = await pending;
    inRequest = false;
    assert.ok("failure" in outcome);
    assert.match(outcome.failure.message, /300000 ms/u);
  }, { platform: "win32", startProcess: () => {
    const helper = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => { queueMicrotask(() => helper.emit("exit")); return true; } });
    createInterface({ input: helper.stdin }).on("line", () => started.resolve());
    return helper;
  } })), { path });
  assert.equal(prematureWrites, 0);
  assert.match(await readFile(path, "utf8"), /cancelled/u);
});

void test("injected runners keep refreshed environments and missing shells stay absent", { skip: process.platform === "win32" }, async context => {
  const local = await sandbox(context);
  const tool = { ...local, platform: "win32" as const, architecture: process.arch };
  const result = await withOutsideCommands(local, () => withLoggedServiceCommands(tool, () => createSetupCommandRunner({ ...tool,
    environment: { ...local.environment, SystemRoot: "C:\\Windows", PATH: "refreshed-path" } })(process.execPath, ["-e", "process.stdout.write(process.env.PATH)"])), { path: join(local.environment.HOME, "environment.jsonl") });
  assert.equal(result.stdout, "refreshed-path");
  assert.equal((await createSetupCliResolver({ ...local, architecture: process.arch,
    environment: { ...local.environment, SHELL: join(local.environment.HOME, "missing-shell") } })("herdr")).found, false);
  await assert.rejects(createLoggedMacToolRunner({ ...local, architecture: process.arch })({ program: join(local.environment.HOME, "missing-signing-tool"), arguments: [] }));
  const files = (await readdir(local.environment.HOME, { recursive: true })).filter(file => file.endsWith("setup-commands.jsonl"));
  const logs = (await Promise.all(files.map(file => readFile(join(local.environment.HOME, file), "utf8")))).join("");
  assert.match(logs, /missing-shell/u);
  assert.match(logs, /missing-signing-tool/u);
  const shell = logs.trim().split("\n").map(line => JSON.parse(line) as { tool: string; errorCode?: string }).find(row => row.tool === "missing-shell");
  assert.equal(shell?.errorCode, "ENOENT");
  assert.match(logs, /missing-signing-tool ENOENT/u);
});

void test("a logged opener releases the detached browser on cancellation or its ceiling", async context => {
  for (const ceiling of [false, true]) {
    const local = await sandbox(context), clock = new SteppedClock(), controller = new AbortController();
    const launched = Promise.withResolvers<void>();
    let unrefs = 0;
    const child = Object.assign(new EventEmitter(), { unref: () => { unrefs += 1; } });
    const pending = createLoggedSetupBrowser({ ...local, platform: "darwin" }, true, { clock, start: () => { launched.resolve(); return child; } }).open("http://127.0.0.1:1/", controller.signal);
    await launched.promise;
    if (ceiling) clock.advance(5_000); else controller.abort();
    assert.equal(await pending, false);
    assert.equal(unrefs, 1);
    assert.equal(clock.callbacks.size, 0);
  }
});

void test("the setup desktop opener records its local ceiling without opening a browser", { skip: process.platform === "win32" }, async context => {
  const local = await sandbox(context);
  const path = join(local.environment.HOME, "opener.jsonl");
  const environment = { ...local.environment, DISPLAY: ":fixture" };
  const child = Object.assign(new EventEmitter(), { unref: () => undefined });
  const opened = await withOutsideCommands(local, () => createLoggedSetupBrowser({ ...local, environment }, true, {
    start: () => { queueMicrotask(() => child.emit("exit", 0)); return child; },
  }).open("http://127.0.0.1:1/", local.signal), { path, recordReceipt: false });
  assert.equal(opened, true);
  const row = JSON.parse((await readFile(path, "utf8")).trim()) as Record<string, unknown>;
  assert.deepEqual([row.arguments, row.exitCode, row.limit], [["http://127.0.0.1:1/"], 0, { kind: "local", milliseconds: 5_000 }]);
});

void test("browser spawn errors retain their OS cause in the private log", async context => {
  const local = await sandbox(context), path = join(local.environment.HOME, "browser-errors.jsonl");
  await withOutsideCommands(local, async () => {
    for (const code of ["EACCES", "ENOENT"]) {
      const child = Object.assign(new EventEmitter(), { unref: () => undefined });
      assert.equal(await createLoggedSetupBrowser({ ...local, platform: "darwin" }, true, {
        start: () => { queueMicrotask(() => child.emit("error", Object.assign(new Error(`spawn open ${code}`), { code }))); return child; },
      }).open("http://127.0.0.1:1/", local.signal), false);
    }
  }, { path });
  const rows = (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { stderrTail: string });
  assert.deepEqual(rows.map(row => row.stderrTail), ["spawn open EACCES", "spawn open ENOENT"]);
});

void test("service captures give input-free tools EOF without a POSIX pipe", async context => {
  const local = await sandbox(context);
  const result = await createSetupCommandRunner({ ...local, architecture: process.arch })(process.execPath, ["-e", "process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(process.stdin.constructor.name))"]);
  assert.deepEqual([result.exitCode, result.stdout], [0, process.platform === "win32" ? "Socket" : "ReadStream"]);
});

void test("service captures reject when a tool closes stdin before reading its input", async context => {
  const local = await sandbox(context);
  await withLoggedServiceCommands({ ...local, architecture: process.arch }, async () => {
    const capture = serviceCommandPolicy()!.capture;
    const result = await capture(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], undefined, "input");
    assert.deepEqual([result.exitCode, result.stdout], [0, "input"]);
    await assert.rejects(capture(process.execPath, ["-e", "process.exit(0)"], undefined, "x".repeat(1024 * 1024)), OutsideCommandFailure);
  });
});

void test("a direct setup command named powershell.exe runs the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  const local = await sandbox(context);
  await withEmptyPath(context);
  const tool = { ...local, platform: "win32" as const, architecture: process.arch, environment: { ...local.environment, PATH: process.env.Path } };
  const result = await withOutsideCommands(local, () => createSetupCommandRunner(tool)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[Console]::Out.Write('ran')"]), { recordReceipt: false });
  assert.deepEqual([result.exitCode, result.stdout], [0, "ran"]);
});

void test("setup's lookup returns a fatal login-shell exit while a profile worker holds stdout", { skip: process.platform === "win32", timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const local = await sandbox(context);
  const shell = join(local.environment.HOME, "login-shell");
  const { environment, worker } = await fatalShellHoldingStdout(context, local.environment.HOME, shell);
  const lines: string[] = [];
  const lookup = await createSetupCliResolver({ ...local, architecture: process.arch, commandLog: line => lines.push(line),
    environment: { ...local.environment, ...environment } })("herdr");
  assert.deepEqual(lookup, { found: false, command: "herdr", detail: `${shell} lookup failed (exit 2)` });
  assert.ok(process.kill(await worker(), 0), "the profile worker is left running");
  assert.deepEqual(lines.map(line => JSON.parse(line) as { tool: string; exitCode: number }).map(row => [row.tool, row.exitCode]), [["login-shell", 2]]);
});

void test("a value given with --env stands in no log line and no error", async (context) => {
  const local = await sandbox(context);
  const logPath = join(local.environment.HOME, "setup-482", "setup-commands.jsonl");
  // Each row: what is given, and how the log shows it.
  const given: readonly (readonly [string, string])[] = [["run", "run"],
    ["--env", "--env"], ["a.b-c=first-made-up-value", "a.b-c=[redacted]"],
    ["-e", "-e"], ["SHORT=made-up", "SHORT=[redacted]"],
    // A script keeps its text, and "$&" in a name must not bring the value back.
    ["-e", "-e"], ["const answer = 1", "const answer = 1"],
    ["--env", "--env"], ["$&=dollar-made-up", "$&=[redacted]"],
    ["--env=LONG=made-up-and-longer", "--env=LONG=[redacted]"],
    ["--env", "--env"], ["PIN=z~q", "PIN=[redacted]"],
    ["--env", "--env"], ["PASSED_THROUGH", "PASSED_THROUGH"]];
  let failure: unknown;
  await withOutsideCommands(local, () => runOutsideCommand({ ...local, signal: new AbortController().signal }, { tool: "docker", arguments: given.map(([value]) => value), kind: "local" }, (_signal, record) => {
    record({ exitCode: 1, stderr: "made-up-and-longer|first-made-up-value|made-up|PIN=z~q" });
    throw new Error("made up");
  }), { path: logPath, recordReceipt: false }).catch((error: unknown) => { failure = error; });
  assert.ok(failure instanceof OutsideCommandFailure);
  assert.equal(failure.logPath, logPath);
  assert.ok(failure.message.includes(logPath));
  const text = await readFile(failure.logPath, "utf8");
  assert.doesNotMatch(text + failure.message, /made-up|z~q/u);
  const row = JSON.parse(text.trim()) as Record<string, unknown>;
  assert.deepEqual([row.arguments, row.stderrTail], [given.map(([, shown]) => shown), "[redacted]|[redacted]|[redacted]|PIN=[redacted]"]);
});
