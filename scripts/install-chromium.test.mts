import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { test } from "node:test";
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
