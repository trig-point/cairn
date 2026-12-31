import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { installChromium } from "../ci/install-chromium.mts";

const playwright = ["pnpm", "--filter", "@cairn/web", "exec", "playwright"];
const dependencyCheck = [...playwright, "install-deps", "--dry-run", "chromium"];
const runnerImage = { CAIRN_BROWSER_SYSTEM_DEPS: "preinstalled" };
const packageStatus = ["dpkg-query", "-W", "-f", "${db:Status-Status}\\n", "--"];

function fakeCommands(reportedPackages: string[] = [], installedPackages: string[] = []) {
  const calls: string[][] = [];
  const launch: NonNullable<Parameters<typeof installChromium>[2]> = (command, args, options) => {
    calls.push([command, ...args]);
    const checkingDependencies = args.includes("install-deps");
    const queryingPackage = command === "dpkg-query";
    const hasReports = reportedPackages.length > 0;
    const isInstalled = installedPackages.includes(args.at(-1) ?? "");
    const status = (checkingDependencies && hasReports) || (queryingPackage && !isInstalled) ? 1 : 0;
    const stdout = checkingDependencies && hasReports
      ? `Missing system dependencies (${reportedPackages.length}):\n  ${reportedPackages.join("\n  ")}\n`
      : (queryingPackage && isInstalled ? "installed\n" : "");
    assert.equal(options.detached, true);
    assert.deepEqual(options.stdio, ["ignore", checkingDependencies || queryingPackage ? "pipe" : "inherit", "inherit"]);
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, stdout: Readable.from([stdout]) });
    child.stdout.on("end", () => child.emit("close", status, null));
    queueMicrotask(() => child.stdout.resume());
    return child;
  };
  return { calls, launch };
}

function forbidSudo(): never {
  assert.fail("The preinstalled path must never call sudo");
}

await test("preinstalled runners check dependencies and install Chromium without sudo", async () => {
  const { calls, launch } = fakeCommands();
  assert.equal(await installChromium(runnerImage, forbidSudo, launch), 0);
  assert.deepEqual(calls, [dependencyCheck, [...playwright, "install", "chromium"]]);
});

await test("runners without the flag still set up APT and install Chromium with dependencies", async () => {
  const { calls, launch } = fakeCommands();
  const aptPath = "/etc/apt/apt.conf.d/zzz-cairn-playwright-fixture";
  const aptOutput = 'Acquire::ForceIPv4 "true";\nAcquire::Retries "3";\n';
  const runSudo = (args: string[], input?: string) => {
    calls.push(["sudo", ...args]);
    if (args[0] === "mktemp") return `${aptPath}\n`;
    if (args[0] === "tee") assert.equal(input, aptOutput);
    if (args[0] === "apt-config") return aptOutput;
    return "";
  };
  assert.equal(await installChromium({}, runSudo, launch), 0);
  assert.deepEqual(calls, [
    ["sudo", "mktemp", "/etc/apt/apt.conf.d/zzz-cairn-playwright-XXXXXXXX"],
    ["sudo", "chmod", "0644", aptPath],
    ["sudo", "tee", aptPath],
    ["sudo", "apt-config", "dump", "Acquire::ForceIPv4", "Acquire::Retries"],
    [...playwright, "install", "--with-deps", "chromium"],
    ["sudo", "rm", "-f", "--", aptPath],
  ]);
});

await test("an available package upgrade does not block the Chromium download", async () => {
  const { calls, launch } = fakeCommands(["libnspr4"], ["libnspr4"]);
  assert.equal(await installChromium(runnerImage, forbidSudo, launch), 0);
  assert.deepEqual(calls, [dependencyCheck, [...packageStatus, "libnspr4"], [...playwright, "install", "chromium"]]);
});

await test("missing system packages fail the step before Chromium downloads", async (context) => {
  const { calls, launch } = fakeCommands(["libnspr4", "libnss3"], ["libnspr4"]);
  const report = context.mock.method(console, "error", () => {});
  assert.equal(await installChromium(runnerImage, forbidSudo, launch), 1);
  assert.deepEqual(calls, [dependencyCheck, [...packageStatus, "libnspr4"], [...packageStatus, "libnss3"]]);
  assert.deepEqual(report.mock.calls.map(({ arguments: args }) => args), [["Missing Chromium system packages: libnss3"]]);
});

await test("cancelling a preinstalled runner waits for the installer group without sudo", async (context) => {
  const { launch } = fakeCommands();
  const signal = context.mock.method(process, "kill", () => true);
  const readProcesses = context.mock.fn(() => "");
  const status = await installChromium(runnerImage, forbidSudo, (command, args, options) => {
    if (args.includes("install")) queueMicrotask(() => process.emit("SIGTERM", "SIGTERM"));
    return Object.assign(launch(command, args, options), { pid: 12345 });
  }, readProcesses);
  assert.equal(status, 1);
  assert.deepEqual(signal.mock.calls.map(({ arguments: args }) => args), [[-12345, "SIGTERM"]]);
  assert.equal(readProcesses.mock.callCount(), 1);
});

function stalledInstaller(recovery: "success" | "failure" | "manual" = "success") {
  const children: (EventEmitter & { pid: number; exitCode: number | null; signalCode: NodeJS.Signals | null })[] = [];
  const recoveries: (EventEmitter & { pid: number; exitCode: number | null; signalCode: NodeJS.Signals | null })[] = [];
  const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const recoveryStarted = Promise.withResolvers<void>();
  const groupChecked = Promise.withResolvers<void>();
  const calls: string[][] = [];
  let groupAlive = false;
  const launch: NonNullable<Parameters<typeof installChromium>[2]> = (command, args) => {
    calls.push([command, ...args]);
    if (command === "sudo") {
      const child = Object.assign(new EventEmitter(), { pid: 54321, exitCode: null, signalCode: null, stdout: null });
      recoveries.push(child);
      recoveryStarted.resolve();
      if (recovery !== "manual") queueMicrotask(() => child.emit("close", recovery === "success" ? 0 : 2, null));
      return child;
    }
    const child = Object.assign(new EventEmitter(), {
      pid: 12345 + children.length, exitCode: null, signalCode: null, stdout: null,
    });
    children.push(child);
    started[children.length - 1]?.resolve();
    return child;
  };
  const runSudo = (args: string[]) => {
    calls.push(["sudo", ...args]);
    if (args[0] === "mktemp") return "/etc/apt/apt.conf.d/fixture\n";
    if (args[0] === "apt-config") return 'Acquire::ForceIPv4 "true";\nAcquire::Retries "3";\n';
    if (args[0] === "ps") {
      groupChecked.resolve();
      return groupAlive ? "12346 12345 S\n" : "";
    }
    return "";
  };
  return { children, recoveries, started, recoveryStarted, groupChecked, calls, launch, runSudo, setGroupAlive: (alive: boolean) => { groupAlive = alive; } };
}

await test("a stalled install waits for its process group before retrying", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const report = context.mock.method(console, "error", () => {});
  const fixture = stalledInstaller();
  fixture.setGroupAlive(true);
  const result = installChromium({}, fixture.runSudo, fixture.launch);
  await fixture.started[0]!.promise;
  context.mock.timers.tick(6 * 60 * 1000);
  assert.deepEqual(fixture.calls.at(-1), ["sudo", "kill", "-TERM", "--", "-12345"]);
  fixture.children[0]!.emit("close", null, "SIGTERM");
  await Promise.race([fixture.groupChecked.promise, fixture.started[1]!.promise]);
  assert.equal(fixture.children.length, 1);
  fixture.setGroupAlive(false);
  context.mock.timers.tick(50);
  await fixture.started[1]!.promise;
  fixture.children[1]!.emit("close", 0, null);
  assert.equal(await result, 0);
  assert.deepEqual(report.mock.calls.map(({ arguments: args }) => args), [
    ["Chromium install stalled after 6 minutes: pnpm --filter @cairn/web exec playwright install --with-deps chromium"],
  ]);
});

await test("a second stalled install fails after reporting both stalls", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const report = context.mock.method(console, "error", () => {});
  const fixture = stalledInstaller();
  const result = installChromium({}, fixture.runSudo, fixture.launch);
  for (const attempt of [0, 1]) {
    await fixture.started[attempt]!.promise;
    context.mock.timers.tick(6 * 60 * 1000);
    assert.deepEqual(fixture.calls.at(-1), ["sudo", "kill", "-TERM", "--", `-${12345 + attempt}`]);
    fixture.children[attempt]!.emit("close", null, "SIGTERM");
  }
  assert.equal(await result, 1);
  assert.equal(fixture.children.length, 2);
  assert.deepEqual(report.mock.calls.map(({ arguments: args }) => args), [
    ["Chromium install stalled after 6 minutes: pnpm --filter @cairn/web exec playwright install --with-deps chromium"],
    ["Chromium install stalled after 6 minutes: pnpm --filter @cairn/web exec playwright install --with-deps chromium"],
  ]);
});

await test("a stalled installer that ignores termination is killed before retrying", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(console, "error", () => {});
  const fixture = stalledInstaller();
  const result = installChromium({}, fixture.runSudo, fixture.launch);
  await fixture.started[0]!.promise;
  context.mock.timers.tick(6 * 60 * 1000);
  context.mock.timers.tick(5_000);
  assert.deepEqual(fixture.calls.at(-1), ["sudo", "kill", "-KILL", "--", "-12345"]);
  assert.equal(fixture.children.length, 1);
  fixture.children[0]!.emit("close", null, "SIGKILL");
  await fixture.started[1]!.promise;
  fixture.children[1]!.emit("close", 0, null);
  assert.equal(await result, 0);
});

await test("an interrupted package configuration is repaired before retrying", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(console, "error", () => {});
  const fixture = stalledInstaller();
  const result = installChromium({}, fixture.runSudo, fixture.launch);
  await fixture.started[0]!.promise;
  context.mock.timers.tick(6 * 60 * 1000);
  fixture.children[0]!.emit("close", null, "SIGTERM");
  await fixture.started[1]!.promise;
  assert.deepEqual(fixture.calls.slice(-2), [
    ["sudo", "-n", "dpkg", "--configure", "-a"],
    [...playwright, "install", "--with-deps", "chromium"],
  ]);
  fixture.children[1]!.emit("close", 0, null);
  await result;
});

await test("a process group that survives termination reports its members and stops", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(console, "error", () => {});
  const fixture = stalledInstaller();
  fixture.setGroupAlive(true);
  const result = installChromium({}, fixture.runSudo, fixture.launch).then(
    () => "completed", (error: unknown) => error instanceof Error ? error.message : String(error),
  );
  await fixture.started[0]!.promise;
  context.mock.timers.tick(6 * 60 * 1000);
  fixture.children[0]!.emit("close", null, "SIGTERM");
  await fixture.groupChecked.promise;
  context.mock.timers.tick(10_000);
  const outcome = await Promise.race([result, new Promise<string>((resolve) => setImmediate(() => resolve("still waiting")))]);
  assert.match(outcome, /process.*12346/iu);
  assert.equal(fixture.children.length, 1);
});

await test("a stalled installer that never closes has a bounded group wait", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(console, "error", () => {});
  const fixture = stalledInstaller();
  fixture.setGroupAlive(true);
  const result = installChromium({}, fixture.runSudo, fixture.launch).then(
    () => "completed", (error: unknown) => error instanceof Error ? error.message : String(error),
  );
  await fixture.started[0]!.promise;
  context.mock.timers.tick(6 * 60 * 1000);
  context.mock.timers.tick(10_000);
  const outcome = await Promise.race([result, new Promise<string>((resolve) => setImmediate(() => resolve("still waiting")))]);
  assert.match(outcome, /process.*12346/iu);
  assert.equal(fixture.children.length, 1);
});

await test("cancellation during process group cleanup prevents a retry", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(console, "error", () => {});
  const fixture = stalledInstaller();
  fixture.setGroupAlive(true);
  const result = installChromium({}, fixture.runSudo, fixture.launch);
  await fixture.started[0]!.promise;
  context.mock.timers.tick(6 * 60 * 1000);
  fixture.children[0]!.exitCode = 0;
  fixture.children[0]!.emit("close", null, "SIGTERM");
  await fixture.groupChecked.promise;
  process.emit("SIGTERM", "SIGTERM");
  context.mock.timers.tick(5_000);
  assert.ok(fixture.calls.some((call) => call.join(" ") === "sudo kill -KILL -- -12345"));
  fixture.setGroupAlive(false);
  context.mock.timers.tick(50);
  assert.equal(await Promise.race([result, fixture.started[1]!.promise.then(() => 99)]), 1);
  assert.equal(fixture.children.length, 1);
  assert.equal(fixture.recoveries.length, 0);
});

await test("failed package recovery prevents a retry", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(console, "error", () => {});
  const fixture = stalledInstaller("failure");
  const result = installChromium({}, fixture.runSudo, fixture.launch);
  await fixture.started[0]!.promise;
  context.mock.timers.tick(6 * 60 * 1000);
  fixture.children[0]!.emit("close", null, "SIGTERM");
  await Promise.race([fixture.recoveryStarted.promise, fixture.started[1]!.promise]);
  assert.equal(fixture.recoveries.length, 1);
  assert.equal(await Promise.race([result, fixture.started[1]!.promise.then(() => 99)]), 2);
  assert.equal(fixture.children.length, 1);
});

await test("cancellation during package recovery stops its process group", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(console, "error", () => {});
  const fixture = stalledInstaller("manual");
  const result = installChromium({}, fixture.runSudo, fixture.launch);
  await fixture.started[0]!.promise;
  context.mock.timers.tick(6 * 60 * 1000);
  fixture.children[0]!.emit("close", null, "SIGTERM");
  await Promise.race([fixture.recoveryStarted.promise, fixture.started[1]!.promise]);
  assert.equal(fixture.recoveries.length, 1);
  process.emit("SIGTERM", "SIGTERM");
  assert.deepEqual(fixture.calls.at(-1), ["sudo", "kill", "-TERM", "--", "-54321"]);
  fixture.recoveries[0]!.emit("close", null, "SIGTERM");
  assert.equal(await Promise.race([result, fixture.started[1]!.promise.then(() => 99)]), 1);
  assert.equal(fixture.children.length, 1);
});

await test("stalled package recovery stops and fails without another install", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const report = context.mock.method(console, "error", () => {});
  const fixture = stalledInstaller("manual");
  const result = installChromium({}, fixture.runSudo, fixture.launch);
  await fixture.started[0]!.promise;
  context.mock.timers.tick(6 * 60 * 1000);
  fixture.children[0]!.emit("close", null, "SIGTERM");
  await Promise.race([fixture.recoveryStarted.promise, fixture.started[1]!.promise]);
  assert.equal(fixture.recoveries.length, 1);
  context.mock.timers.tick(60_000);
  assert.deepEqual(fixture.calls.at(-1), ["sudo", "kill", "-TERM", "--", "-54321"]);
  fixture.recoveries[0]!.emit("close", null, "SIGTERM");
  assert.equal(await result, 1);
  assert.equal(fixture.children.length, 1);
  assert.deepEqual(report.mock.calls.at(-1)?.arguments, ["Chromium package configuration stalled after 1 minute: sudo -n dpkg --configure -a"]);
});

await test("an installer failure is returned without retrying", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = stalledInstaller();
  const launch: NonNullable<Parameters<typeof installChromium>[2]> = (command, args, options) => {
    const child = fixture.launch(command, args, options);
    if (fixture.children.length === 2) queueMicrotask(() => child.emit("close", 2, null));
    return child;
  };
  const result = installChromium({}, fixture.runSudo, launch);
  await fixture.started[0]!.promise;
  fixture.children[0]!.emit("close", 2, null);
  assert.equal(await result, 2);
  assert.equal(fixture.children.length, 1);
});

async function checkCancellation(context: TestContext, cancelAttempt: 0 | 1) {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(console, "error", () => {});
  const fixture = stalledInstaller();
  const result = installChromium({}, fixture.runSudo, fixture.launch);
  await fixture.started[0]!.promise;
  if (cancelAttempt === 1) {
    context.mock.timers.tick(6 * 60 * 1000);
    fixture.children[0]!.emit("close", null, "SIGTERM");
    await fixture.started[1]!.promise;
  }
  process.emit("SIGTERM", "SIGTERM");
  assert.deepEqual(fixture.calls.at(-1), ["sudo", "kill", "-TERM", "--", `-${12345 + cancelAttempt}`]);
  fixture.children[cancelAttempt]!.emit("close", null, "SIGTERM");
  assert.equal(await result, 1);
  context.mock.timers.tick(6 * 60 * 1000);
  assert.equal(fixture.children.length, cancelAttempt + 1);
}

await test("cancellation during install attempt 1 stops without another retry", async (context) => {
  await checkCancellation(context, 0);
});

await test("cancellation during install attempt 2 stops without another retry", async (context) => {
  await checkCancellation(context, 1);
});
