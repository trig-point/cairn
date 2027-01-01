#!/usr/bin/env node
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { appendFileSync, existsSync, watch } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import fileSystem from "node:fs/promises";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { savedLoginLine, chooseGuestAgent, guestAgentEnvironment, macGuestReadiness, prepareGuestAgents, approveWhileMemberRuns, installStagesThenJoin, execute, exportJoin, launchFailed, launchPhase, launchReceipt, stageLaunchReceipt, finishGuest, finishMemberBeforeTeardown, requireHostCleanup, hostStagesWithMemberCleanup, memberBeforeHostCleanup, cleanupCapture, destroy, guestAgents, guestConfig, guestPath, guestReport, hostPhaseAllowed, recordHostStage, recordGuestStage, shouldExportFailureCaptures, memberJobFinished, publish, removeRunFolder, requiredEvidence, shutDownCapture, sidecarSecret, sweep, sweepTargets } from "../support/install-macos-host-guest.mts";
import { typeTerminalTask, waitForDesktop } from "../support/install-macos-terminal.mts";
import { captureOnFailure, failureReceipt, saveCapture, startReadinessCapture } from "../support/install-failure-evidence.mts";
import { readCaptureOutcome, TRANSFER_EVIDENCE, transferErrorSummary } from "../support/install-windows-evidence-export.mts";
import { forcedBrowserFailureLine, inspectInstalledOutput } from "../support/install-access.mts";
import { selectInstallBuild } from "../support/install-build.mts";
import { captureNodeId, captureResults, finishCapture, LEFTOVER_UNRESOLVED, recoverCaptureDns, requireLocalCaptureCommand, TUNNEL_UNCONFIRMED } from "../support/install-macos-capture.mts";
import { bundleInstallDrivers } from "../support/install-bundle.mts";
import { macInventoryProbes } from "../support/install-inventory.mts";
import { HANG_CEILING_MS } from "../support/processes.mts";
import { harnessRoot } from "../support/driver-entry.mts";
import { STAND_IN_TOKEN } from "../support/stand-in-model.mts";
import { dayParts } from "../support/one-computer.mts";
import { approveMacMember, balancerSkipped, EVIDENCE, installedAgents, keepMachineCheck, macHostInstallStages, runBrowserCases, writeRunEvidence } from "../support/install-macos.mts";
import { keepServiceLogs, keepSetupCommandLogs, keepUninstallCommandLog, prepareRunAnswers, requireSetupCommandLog } from "../support/install-run-files.mts";
import { choosePreviousInstall, previousReceipt, previousReleaseMode, savePreviousReceipt, selectPreviousRelease, uninstallEntry } from "../support/install-previous-release.mts";
import { publishWindowsInstallEvidence, setupCommandLogEvidence, skipPreviousWindowsStep, windowsAccountEvidenceSecrets, windowsSignInPaths, windowsStepRows } from "../support/install-windows.mts";
import { GITHUB_API_ORIGIN, resolveConfigFilePath, SETUP_CLOUDFLARE_API, SETUP_CLOUDFLARE_TUNNEL_SUFFIX } from "@cairn/contract/config";
import { MANAGED_CODEX_VERSION } from "@cairn/contract/fleet";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { bootstrapKeys, publicKeys, RELEASE_DOWNLOADS } from "../../../scripts/archive-names.mts";
import { oneComputerResults } from "../../../ci/one-computer-result.mts";
import { installedProductResults, memberResults, recordMacPairOutcome, recordPairFixture, recordProductBrowser, recordProductStep, requireProductDispatch, writeMacProductReceiptBundle, writeMemberResults } from "../../../ci/installed-product.mts";
import { decryptInstallScreen, encryptInstallScreen } from "../../../ci/install-screens.mts";
import { teardown } from "../support/install-macos-host-guest.mts";

import { duringReceiptPublication, launchReceiptController, publishInstallStages, recordMacReadiness, withInstallReceiptDirectory } from "../../../ci/install-stage-artifacts.mts";
import { installResultLines, readInstallBundle, reduceInstall, writeReceiptFile, type InstallMachine, type InstallStage, type StageReceipt, type StageResult } from "../support/install-stage-receipts.mts";
import { privateBootstrap, recordInstallStages, recordMacUninstall, runMacCleanupStages } from "../support/install-macos.mts";
import { runUninstallChecks } from "../support/install-inventory.mts";

const guestTool = fileURLToPath(new URL("../support/install-guests.mts", import.meta.url));
const config = { root: "/tart", image: "example/macos@sha256:abc", namePrefix: "cai3840-host-", home: "/guest-home",
  workDirectory: "/guest-home/cairn-task", stateDirectory: "/state", node: "/usr/local/bin/node", gh: "/opt/homebrew/bin/gh", codex: "/usr/local/bin/codex",
  claude: "/usr/local/bin/claude", vncModule: "/tools/vnc.mts", uvx: "/opt/homebrew/bin/uvx", path: "/guest-home/.local/bin:/usr/bin:/bin", provision: [] };

void test("capture export diagnostics retain the OS error without exception text", () => {
  const denied = { operation: "locate capture folder", category: "PermissionDenied", type: "UnauthorizedAccessException", hresult: -2147024891, message: "private original exception" };
  assert.equal(transferErrorSummary([denied, denied]), "locate capture folder: PermissionDenied/UnauthorizedAccessException (-2147024891)");
  assert.equal(transferErrorSummary([{ ...denied, operation: "unsafe/operation" }]), "invalid transfer diagnostic");
});

void test("Windows evidence screens the Cloudflare certificate and refuses an unreadable copy", async context => {
  const certificate = windowsSignInPaths(homedir())[1];
  const blockBody = "fixture-cloudflare-certificate\nfixture-second-line";
  const blockLabel = "ARGO TUNNEL TOKEN";
  const certificateText = `-----BEGIN ${blockLabel}-----\n${blockBody}\n-----END ${blockLabel}-----\n`;
  let certificateFault = "ENOENT";
  context.mock.method(fileSystem, "readFile", (path: string) => {
    if (path === certificate && !certificateFault) return Promise.resolve(certificateText);
    return Promise.reject(Object.assign(new Error("fixture account file unavailable"), { code: path === certificate ? certificateFault : "ENOENT" }));
  });
  syncBuiltinESMExports();
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.deepEqual(await windowsAccountEvidenceSecrets(), []);
  certificateFault = "";
  const secrets = await windowsAccountEvidenceSecrets();
  for (const text of [certificateText, blockBody, blockBody.replace("\n", "")]) {
    assert.throws(() => inspectInstalledOutput([Buffer.from(text)], secrets), /ACCESS_OUTPUT_REFUSED/u);
  }
  certificateFault = "EACCES";
  assert.deepEqual(await windowsAccountEvidenceSecrets(), [""]);
});

void test("Windows install uploads checked diagnostics even when required evidence is missing", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-windows-evidence-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const staging = join(root, "staging"), upload = join(root, "upload"), output = join(root, "output");
  await mkdir(staging);
  await writeFile(join(staging, EVIDENCE.stepTimes), "setup failed\n");
  const publish = (secrets: string[], base?: string, captures?: { directory: string; required: boolean }) =>
    publishWindowsInstallEvidence(staging, upload, output, secrets, undefined, captures, base);
  await assert.rejects(publish([""]), /secret check could not run/u);
  await assert.rejects(publishWindowsInstallEvidence(join(root, "absent"), upload, output, ["synthetic-secret"]), { code: "ENOENT" });
  await assert.rejects(readFile(output), { code: "ENOENT" });
  await assert.rejects(publish(["synthetic-secret"]), /Install evidence incomplete: .*defender\.txt is missing/u);
  assert.equal(await readFile(output, "utf8"), "upload_ready=true\n");
  assert.equal(await readFile(join(upload, EVIDENCE.stepTimes), "utf8"), "setup failed\n");
  assert.match(await readFile(join(upload, "bundle-status.txt"), "utf8"), /Incomplete bundle:[\s\S]*defender\.txt is missing[\s\S]*collection-errors\.txt is missing/u);
  const folder = await mkdtemp(join(root, "private-harness-")), base = join(folder, "panes-browser-41-2.log");
  for (const kind of ["claude", "codex"]) await writeFile(base.replace(".log", `-${kind}.log`), "\x1b[32mprivate", { mode: 0o600 });
  for (const name of [EVIDENCE.defender, EVIDENCE.services, EVIDENCE.processes, EVIDENCE.errors]) await writeFile(join(staging, name), "fixture");
  await publish(["synthetic-secret"], base);
  assert.ok((await readdir(upload)).includes("panes-browser-claude.enc"));
  await assert.rejects(publish(["synthetic-secret"], base), /BROWSER_PANE_READ_FAILED panes-browser-claude.log/u);
  assert.equal(await readFile(join(upload, "bundle-status.txt"), "utf8"), "Incomplete bundle:\nBROWSER_PANE_READ_FAILED panes-browser-claude.log\nBROWSER_PANE_READ_FAILED panes-browser-codex.log\n");
  assert.ok((await readdir(upload)).every(name => !name.endsWith(".enc")));
  const desktop = "readiness-2026-11-27t12-00-00-000z-12345678-1234-1234-1234-123456789abc-desktop.png";
  const receipt = join(folder, "failure-captures.jsonl");
  const deliver = () => publish(["synthetic-secret"], undefined, { directory: folder, required: true });
  await assert.rejects(deliver(), /Missing or unreadable capture receipt: failure-captures\.jsonl/u);
  for (const malformed of ["", "{", JSON.stringify({ results: [{ status: "saved", file: "../desktop.png" }] })]) {
    await writeFile(receipt, malformed);
    await assert.rejects(deliver(), /Invalid capture receipt: failure-captures\.jsonl/u);
  }
  const page = desktop.replace("desktop.png", "page.png");
  await writeFile(join(folder, page), "private browser screenshot");
  await writeFile(receipt, JSON.stringify({ label: "readiness", timestamp: "2026-11-27T12:00:00.000Z",
    results: [{ target: "desktop.png", status: "saved", file: desktop }, { target: "page.png", status: "saved", file: page }] }) + "\n");
  await assert.rejects(deliver(), new RegExp(`Missing capture: ${desktop}`, "u"));
  assert.match(await readFile(join(upload, "bundle-status.txt"), "utf8"), new RegExp(desktop, "u"));
  assert.ok((await readFile(join(upload, `${page}.enc`))).length > 0);
  await writeFile(join(folder, desktop), Buffer.from("private screenshot"));
  await deliver();
  assert.ok((await readFile(join(upload, `${desktop}.enc`))).subarray(0, 8).equals(Buffer.from("CAIRNS01")));
  await assert.rejects(readFile(join(upload, desktop)), { code: "ENOENT" });
});

async function windowsCaptureFixture(root: string) {
  const staging = join(root, "staging"), upload = join(root, "upload"), output = join(root, "output"), base = join(root, "panes.log");
  await mkdir(staging);
  for (const name of [EVIDENCE.stepTimes, EVIDENCE.defender, EVIDENCE.services, EVIDENCE.processes, EVIDENCE.errors]) await writeFile(join(staging, name), "fixture");
  return { upload, output, base, receipt: join(root, failureReceipt), publish: (panes?: string) =>
    publishWindowsInstallEvidence(staging, upload, output, ["synthetic-secret"], undefined, { directory: root, required: true }, panes) };
}

void test("Windows browser evidence requires final desktops and names receipt write failures", async context => {
  const root = await mkdtemp(join(tmpdir(), "windows-final-desktop-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const fixture = await windowsCaptureFixture(root), targets = { "desktop.png": (file: string) => writeFile(file, "desktop") };
  const writePanes = () => Promise.all(["claude", "codex"].map(kind => writeFile(fixture.base.replace(".log", `-${kind}.log`), "pane")));
  await writePanes();
  for (const label of ["readiness", "browser-claude-spawn"]) await saveCapture(root, label, targets);
  await assert.rejects(fixture.publish(fixture.base), /Missing capture: browser-codex-spawn desktop\.png/u);
  await Promise.all([writePanes(), saveCapture(root, "browser-codex-spawn", targets)]);
  await fixture.publish(fixture.base);
  assert.equal(await readFile(join(fixture.upload, "bundle-status.txt"), "utf8"), "Complete bundle\n");
  await rm(fixture.receipt);
  await mkdir(fixture.receipt);
  await context.test("Failed-stage capture logs the receipt error and preserves the primary failure", async subtest => {
    const logged = subtest.mock.method(console, "log", () => {});
    const primary = new Error("Browser stage failed");
    await assert.rejects(captureOnFailure(() => Promise.reject(primary), root, "browser-codex-spawn", targets), error => error === primary);
    assert.deepEqual(logged.mock.calls[0]?.arguments, [`Could not write ${failureReceipt}: browser-codex-spawn`]);
  });
});

void test("Windows browser evidence is complete with only Claude's screen when the guest has only Claude", async context => {
  const root = await mkdtemp(join(tmpdir(), "windows-one-computer-"));
  process.env.CAIRN_INSTALLED_AGENT = "claude";
  context.after(() => { delete process.env.CAIRN_INSTALLED_AGENT; return rm(root, { recursive: true, force: true }); });
  const fixture = await windowsCaptureFixture(root);
  await writeFile(fixture.base.replace(".log", "-claude.log"), "pane");
  await saveCapture(root, "browser-claude-spawn", { "desktop.png": (file: string) => writeFile(file, "desktop") });
  await fixture.publish(fixture.base);
  assert.equal(await readFile(join(fixture.upload, "bundle-status.txt"), "utf8"), "Complete bundle\n");
});

void test("Windows evidence publishes only validated capture receipt metadata", async context => {
  const root = await mkdtemp(join(tmpdir(), "windows-receipt-validation-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const fixture = await windowsCaptureFixture(root);
  await writeFile(fixture.receipt, '{"unreviewed":"private text"}\n');
  await assert.rejects(fixture.publish(), /Invalid capture receipt: failure-captures\.jsonl/u);
  assert.equal(await readFile(fixture.output, "utf8"), "upload_ready=true\n");
  await assert.rejects(readFile(join(fixture.upload, failureReceipt)), { code: "ENOENT" });
  const row = { label: "readiness", timestamp: "2026-11-27T12:00:00.000Z", results: [{ target: "desktop.png", status: "missing" }] };
  await writeFile(fixture.receipt, JSON.stringify({ ...row, unreviewed: true, results: [{ ...row.results[0], unreviewed: true }] }) + "\n");
  await fixture.publish();
  assert.equal(await readFile(join(fixture.upload, failureReceipt), "utf8"), JSON.stringify(row) + "\n");
  await context.test("Windows evidence publishes health capture receipts", async () => {
    await saveCapture(root, "health", { "desktop.png": file => writeFile(file, "desktop") });
    await fixture.publish();
    assert.match(await readFile(join(fixture.upload, failureReceipt), "utf8"), /"label":"health"/u);
  });
});

void test("capture receipt survives a failed PowerShell session close", {
  skip: process.platform !== "win32" && !(process.platform === "darwin" && existsSync("/opt/homebrew/bin/pwsh")),
}, async context => {
  const folder = await mkdtemp(join(tmpdir(), "capture-close-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const script = join(folder, "transfer.ps1");
  await writeFile(script, String.raw`param($destination,$source)
$ErrorActionPreference = 'Stop'
$vm = 'fixture'; $cred = 'unused'; $relative = 'fixture'; $stageScript = 'fixture'; $receipt = 'failure-captures.jsonl'
function Emit($value) { Write-Output ('RESULT ' + ($value | ConvertTo-Json -Compress -Depth 5)) }
function New-PSSession($VMName,$Credential) { 'fixture session' }
function Invoke-Command($Session,$ScriptBlock,$ArgumentList) {
  if ($ArgumentList.Count -ne 4) { return }
  if ($source -eq 'denied') { throw [UnauthorizedAccessException]::new('synthetic source denial') }
  $file = Get-Item (Join-Path $destination $receipt)
  @{saved=@(@{name=$receipt;length=$file.Length;hash=(Get-FileHash $file.FullName).Hash});missing=@();errors=@()}
}
function Remove-PSSession($Session) { throw [InvalidOperationException]::new('synthetic close failure') }
` + TRANSFER_EVIDENCE);
  const output = join(folder, "export-receipt.json");
  const results = [];
  for (const source of ["saved", "denied"]) {
    await writeFile(join(folder, failureReceipt), "synthetic capture receipt");
    const execution = childProcess.spawnSync(process.platform === "win32" ? "powershell.exe" : "/opt/homebrew/bin/pwsh",
      ["-NoProfile", "-NonInteractive", "-File", script, folder, source], { encoding: "utf8", windowsHide: true });
    assert.ifError(execution.error);
    const receipt = JSON.parse(await readFile(output, "utf8")) as {
      status: string; saved?: string[]; errors?: { operation: string; hresult: number }[];
    };
    results.push({ exit: execution.status, emitted: execution.stdout.includes("RESULT "), status: receipt.status,
      saved: receipt.saved, errors: receipt.errors?.map(({ operation, hresult }) => [operation, hresult]) });
  }
  const close = ["close export session", -2146233079];
  assert.deepEqual(results, [
    { exit: 0, emitted: true, status: "incomplete", saved: [failureReceipt], errors: [close] },
    { exit: 0, emitted: true, status: "incomplete", saved: [], errors: [["capture export", -2147024891], close] },
  ]);
});

void test("Mac Install uninstalls after install or health fails", async () => {
  for (const [failed, joined] of [["install", false], ["health", false], ["health", true], ["approval", true]] as const) {
    const cleanup: string[] = [], failure = new Error(failed);
    await assert.rejects(hostStagesWithMemberCleanup(joined ? { "member-join": 0 } : {},
      () => failed === "approval" ? Promise.resolve() : Promise.reject(failure), () => {
      cleanup.push("approval");
      return failed === "approval" ? Promise.reject(failure) : Promise.resolve();
    }, () => runMacCleanupStages(() => Promise.resolve(true), stage => { cleanup.push(stage); return Promise.resolve(); }).then(() => undefined)), { message: failed });
    assert.deepEqual(cleanup, [...(joined ? ["approval"] : []), "uninstall", "verify", "restore", "summary"]);
  }
});

void test("host teardown waits for terminal member completion", async () => {
  const pending = Promise.withResolvers<void>(), completed = Promise.withResolvers<void>();
  let polls = 0, cleaned = false;
  const cleanup = memberBeforeHostCleanup(() => Promise.resolve(polls++ === 0 ? undefined : { conclusion: "failure" }),
    async () => { pending.resolve(); await completed.promise; }, result => { assert.equal(result.conclusion, "failure"); cleaned = true; return Promise.resolve(); });
  assert.equal(await Promise.race([pending.promise.then(() => "waiting"), cleanup.then(() => "cleaned")]), "waiting");
  assert.equal(cleaned, false);
  completed.resolve();
  await cleanup;
  assert.equal(cleaned, true);
});

void test("host teardown skips the member wait when the join upload did not succeed", async context => {
  const log = context.mock.method(console, "log", () => undefined);
  const identity = { run: "1", attempt: "1", sha: "a".repeat(40) };
  const guest = guestConfig(config);
  const failures: string[] = [];
  let waits = 0;
  const finish = () => { waits++; return Promise.resolve(); };
  for (const uploadOutcome of ["skipped", "failure", "cancelled", "", undefined]) {
    await finishMemberBeforeTeardown(guest, identity, failures, { requested: true, uploadOutcome }, finish);
    assert.equal(waits, 0);
  }
  assert.equal(log.mock.callCount(), 5);
  assert.equal(log.mock.calls[0]?.arguments[0], "Skipping Windows member wait: no join line was uploaded.");
  await finishMemberBeforeTeardown(guest, identity, failures, { requested: true, uploadOutcome: "success" }, finish);
  assert.equal(waits, 1);
  assert.deepEqual(failures, []);
});

void test("a browser timeout still starts ready member approval with no browser state", async () => {
  const stages: Record<string, number> = { install: 0, access: 0, "member-join": 0 };
  const approvalCalls: unknown[][] = [];
  let uninstallRan = false;
  await assert.rejects(hostStagesWithMemberCleanup(stages,
    () => recordGuestStage(stages, "browser", () => Promise.reject(new DOMException("Browser timed out", "TimeoutError")),
      async () => {}, async () => {}),
    (...args: unknown[]) => { approvalCalls.push(args); return Promise.resolve(); },
    async () => { await runMacCleanupStages(() => Promise.resolve(true), name => {
      if (name === "uninstall") uninstallRan = true;
      return Promise.resolve();
    }); },
  ), /Browser timed out/u);
  assert.deepEqual([stages.browser, approvalCalls, uninstallRan], [1, [[]], true]);
});

const joinExportReport = { run: "1", attempt: "1", sha: "a".repeat(40), image: config.image, desktop: true, stages: { install: 1 }, finished: false };

void test("join export waits through install and writes the published address", async context => {
  const directory = await mkdtemp(join(tmpdir(), "host-join-export-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const address = ["join", "example"].join(".");
  let published = false;
  await exportJoin(guestConfig(config), joinExportReport, directory, {
    read: (_config, path) => Promise.resolve(
      basename(path) === "report.json" ? Buffer.from(JSON.stringify(joinExportReport))
        : basename(path) === "join-address.txt" && published ? Buffer.from(`${address}\n`) : undefined),
    finish: () => assert.fail("the install is still running"),
    now: () => 0,
    pause: () => { assert.equal(published, false); published = true; return Promise.resolve(); },
  });
  assert.equal(await readFile(join(directory, "join-address.txt"), "utf8"), address);
});

void test("join export stops polling when the guest exits without an address", async () => {
  const cases = [
    ["finished report", { ...joinExportReport, finished: true }],
    ["failed install", joinExportReport],
    ["missing install stage", { ...joinExportReport, stages: {} }],
    ["successful install", { ...joinExportReport, stages: { install: 0 } }],
    ["missing report", undefined],
  ] as const;
  for (const [scenario, report] of cases) {
    let checkedExit = false;
    await assert.rejects(exportJoin(guestConfig(config), joinExportReport, config.workDirectory, {
      read: (_config, path) => Promise.resolve(
        basename(path) === "report.json" && report ? Buffer.from(JSON.stringify(report))
          : basename(path) === "exit-code" && !report?.finished ? Buffer.from("1\n") : undefined),
      finish: () => { checkedExit = true; return Promise.resolve(); },
      now: () => 0,
      pause: () => assert.fail(`${scenario}: polled after the guest exited`),
    }), /finished without a join address/u);
    assert.equal(checkedExit, true, scenario);
  }
});

void test("host completion rejects a task that never started or missed its exit deadline", async context => {
  const originalSpawn = childProcess.spawn;
  let started = false;
  context.mock.method(childProcess, "spawn", (_program: string, argumentsList: string[], options: Parameters<typeof originalSpawn>[2]) => {
    const output = started && argumentsList.at(-1)?.endsWith("started.json") ? Buffer.from('{"pid":123}').toString("base64") : "ABSENT";
    return originalSpawn(process.execPath, ["-e", "process.stdout.write(process.argv[1])", output], options);
  });
  syncBuiltinESMExports();
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
  const identity = { run: "1", attempt: "1", sha: "a".repeat(40) };
  await assert.rejects(finishGuest(guestConfig({ ...config }), identity, 0), /never started; host cleanup is unconfirmed/u);
  started = true;
  await assert.rejects(finishGuest(guestConfig({ ...config }), identity, 0), /did not exit before the cleanup deadline/u);
});

void test("a Mac guest's one-computer result reaches the results job before the driver judges the guest, and a missing day is named", async context => {
  const root = await mkdtemp(join(tmpdir(), "one-computer-result-"));
  const job = { GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1", CAIRN_INSTALL_BUILD: "a".repeat(40), CAIRN_ONE_COMPUTER_ACCOUNT: "claude" };
  const settings = { ...job, CAIRN_PRODUCT_BROWSER_FAILURE: "off", CAIRN_PAIR_STARTED: "", GITHUB_STEP_SUMMARY: join(root, "summary"), GITHUB_OUTPUT: join(root, "output") };
  const before = Object.keys(settings).map(name => [name, process.env[name]] as const);
  context.after(() => { for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value; return rm(root, { recursive: true, force: true }); });
  Object.assign(process.env, settings);
  const identity = { run: "1", attempt: "1", sha: "a".repeat(40) };
  const report = { ...identity, image: config.image, desktop: true, finished: true, stages: { install: 0, "machine-check": 0, journey: 1, "cleanup-complete": 0 } };
  let day: string | undefined = JSON.stringify([{ part: "page opened", outcome: "failed" }]);
  mockCaptureCommands(context, (_program, args) => {
    const contents = ({ "started.json": "{}", "exit-code": "1", "report.json": JSON.stringify(report), "one-computer.json": day } as Record<string, string | undefined>)[basename(args.at(-1) ?? "")];
    return [contents === undefined ? "ABSENT" : Buffer.from(contents).toString("base64"), 0];
  });
  for (const first of ["failed", "not tested (no result)"]) {
    await writeFile(settings.GITHUB_OUTPUT, "");
    await assert.rejects(finishGuest(guestConfig({ ...config }), identity), /Guest stages failed/u);
    const system = /^one_computer=(.+)$/mu.exec(await readFile(settings.GITHUB_OUTPUT, "utf8"))?.[1];
    assert.deepEqual(oneComputerResults({ ...job, MACOS_SYSTEM: system, MACOS_JOB: "failure" }).summary.split("\n").slice(1, 6), ["claude, macos, setup: passed", "claude, macos, agent started and stopped: passed",
      "claude, macos, agent started by command: failed", "claude, macos, agent answered in the browser: not tested", `claude, macos, page opened: ${first}`]);
    day = undefined;
  }
});

void test("a finished host without persisted cleanup proof cannot be destroyed", async () => {
  for (const name of ["install", "reinstall"]) {
    const stages: Record<string, number> = { inventory: 0, save: 0 };
    const persisted: Record<string, number>[] = [];
    await assert.rejects(recordHostStage(stages, name, () => Promise.reject(new Error("command rejected")), () => { persisted.push({ ...stages }); return Promise.resolve(); }), /command rejected/u);
    assert.equal(persisted.at(-1)?.[name], 1);
  }
  assert.equal(hostPhaseAllowed({ "member-join": 0 }, "member-approval"), true);
  assert.equal(hostPhaseAllowed({ install: 0 }, "member-approval"), false);
  const report = { run: "1", attempt: "1", sha: "a".repeat(40), image: "image", desktop: true, finished: true, stages: { uninstall: 0, verify: 0, restore: 0, summary: 0 } };
  assert.throws(() => requireHostCleanup(undefined), /cleanup proof is missing/u);
  assert.throws(() => requireHostCleanup(report), /cleanup proof is missing/u);
  const complete = { ...report, stages: { ...report.stages, "cleanup-complete": 0, uninstall: 1 } };
  assert.doesNotThrow(() => requireHostCleanup(complete));
  assert.throws(() => requireHostCleanup({ ...complete, finished: false }), /cleanup proof is missing/u);
});

void test("host cleanup waits for this attempt's Windows member job, and unreadable results fail", () => {
  const member = { name: "windows-member / windows-member", status: "completed", conclusion: "success" };
  assert.deepEqual(memberJobFinished([{ jobs: [member] }]), { conclusion: "success" });
  assert.deepEqual(memberJobFinished([{ jobs: [] }, { jobs: [{ ...member, conclusion: "failure" }] }]), { conclusion: "failure" });
  for (const jobs of [[], [{ ...member, status: "queued", conclusion: null }], [{ ...member, status: "in_progress", conclusion: null }], [{ ...member, name: "windows / windows-install" }]]) {
    assert.equal(memberJobFinished([{ jobs }]), undefined);
  }
  for (const listing of [null, [], [{}], [{ jobs: [{}] }], [{ jobs: [null] }], [{ jobs: [{ ...member, conclusion: null }] }], [{ jobs: [member, member] }]]) {
    assert.throws(() => memberJobFinished(listing));
  }
});

void test("a finished member cancels the approval process before host cleanup", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-approval-"));
  const watcher = watch(root);
  context.after(() => { watcher.close(); return rm(root, { recursive: true, force: true }); });
  const ready = new Promise<void>(resolveReady => watcher.on("change", (_event, filename) => { if (filename === "ready") resolveReady(); }));
  let stopped = false;
  const program = 'import { writeFileSync } from "node:fs"; import { createServer } from "node:net"; createServer().listen(0, "127.0.0.1", () => writeFileSync(process.argv[1], "ready"));';
  await assert.rejects(approveWhileMemberRuns(async signal => {
    try { await execute(process.execPath, ["--input-type=module", "-e", program, join(root, "ready")], { signal }); }
    finally { stopped = true; }
  }, async () => { await ready; return { conclusion: "failure" }; }), /Windows member finished before approval: failure/u);
  assert.equal(stopped, true);
  await approveWhileMemberRuns(() => Promise.resolve(), signal => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("Approval completed")), { once: true });
  }));
});

void test('execute rejects at timeout even when a descendant keeps inherited pipes open', async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-execute-timeout-"));
  const watcher = watch(root);
  const ready = new Promise<void>(resolveReady => watcher.on('change', (_event, name) => { if (name === 'ready') resolveReady(); }));
  const controller = new AbortController();
  context.mock.method(AbortSignal, 'timeout', () => controller.signal);
  const originalSpawn = childProcess.spawn;
  let running: ReturnType<typeof childProcess.spawn> | undefined;
  context.mock.method(childProcess, 'spawn', (...args: Parameters<typeof originalSpawn>) => { running = originalSpawn(...args); return running; });
  syncBuiltinESMExports();
  const processState: { grandchildPid?: number } = {};
  context.after(async () => { controller.abort(); if (processState.grandchildPid) { try { process.kill(processState.grandchildPid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; } } watcher.close(); context.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }); });
  const descendant = 'require("node:net").createServer().listen(0,"127.0.0.1")';
  const program = 'const fs=require("node:fs"),cp=require("node:child_process");const child=cp.spawn(process.execPath,["-e",process.argv[2]],{stdio:["ignore",process.stdout,process.stderr]});fs.writeFileSync(process.argv[1],String(child.pid));require("node:net").createServer().listen(0,"127.0.0.1");';
  let rejected = false;
  const execution = execute(process.execPath, ['-e', program, join(root, 'ready'), descendant]).then(() => ({ error: undefined }), (error: unknown) => { rejected = true; return { error }; });
  await ready;
  processState.grandchildPid = Number(await readFile(join(root, 'ready'), 'utf8'));
  const exited = new Promise<void>(resolveExit => running!.once('exit', () => resolveExit()));
  controller.abort(new Error('controlled timeout'));
  await exited;
  assert.equal(rejected, true, 'timeout must reject without waiting for descendant pipe closure');
  assert.match(String((await execution).error), /abort|controlled timeout/iu);
});

void test("install selection uses the public page and refuses an unpublished build before guest startup", async () => {
  const sha = "a".repeat(40), calls: string[] = [];
  let marker = `<meta name="cairn-build" content="${sha}">`, status = 200;
  const request: typeof fetch = (input, options) => {
    calls.push(input instanceof Request ? input.url : String(input)); assert.equal(options?.headers, undefined); assert.equal(options?.redirect, "error");
    return Promise.resolve(new Response(options?.method === "HEAD" ? null : marker, { status: options?.method === "HEAD" ? status : 200 }));
  };
  assert.equal(await selectInstallBuild("https://localhost/page", "https://localhost/downloads", "", request), sha);
  assert.deepEqual(calls, ["https://localhost/page", `https://localhost/downloads/build-${sha}/cairn-${sha}.tar.gz`, `https://localhost/downloads/build-${sha}/cairn-${sha}.tar.gz.sha256`]);
  marker = ""; await assert.rejects(selectInstallBuild("https://localhost/page", "https://localhost/downloads", "", request), /missing or invalid/u);
  marker = `<meta name="cairn-build" content="${"b".repeat(40)}">`; status = 404; await assert.rejects(selectInstallBuild("https://localhost/page", "https://localhost/downloads", sha, request), /not published.*HTTP 404/u);
  assert.equal(calls.at(-1), `https://localhost/downloads/build-${sha}/cairn-${sha}.tar.gz`);
  await assert.rejects(selectInstallBuild("https://user@localhost/page", "https://localhost/downloads", sha, request), /anonymous HTTPS/u);
});

void test("Mac capture requires an explicit build with published runtime and bootstrap pairs", async () => {
  const build = "a".repeat(40), requests: string[] = [];
  let missing = "cairn-bootstrap-";
  const request: typeof fetch = url => {
    const address = url instanceof Request ? url.url : String(url);
    requests.push(address);
    return Promise.resolve(new Response(null, { status: address.includes(missing) ? 404 : 200 }));
  };
  const fixtureOrigin = new URL("https://localhost");
  const select = (requested: string) => selectInstallBuild(new URL("/page", fixtureOrigin).href,
    new URL("/downloads", fixtureOrigin).href, requested, request, undefined, true);
  await assert.rejects(select(""), /explicit published build/u);
  assert.deepEqual(requests, []);
  await assert.rejects(select(build), /cairn-bootstrap-.*HTTP 404/u);
  requests.length = 0;
  missing = ".missing";
  assert.equal(await select(build), build);
  assert.deepEqual(requests.map(url => basename(url)), [publicKeys(build), bootstrapKeys(build)]
    .flatMap(({ archive, checksum }) => [basename(archive), basename(checksum)]));
});

void test("Mac capture refuses unproven stage results", async context => {
  const folder = await mkdtemp(join(await realpath(tmpdir()), "cairn-capture-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const pass = { status: "passed" }, skip = { status: "not-applicable", gatewayKinds: [] };
  const expected = { inventory: pass, save: skip, install: pass, signins: skip, "machine-check": pass };
  const path = (stage: string) => join(folder, `capture-${stage}.json`);
  for (const [stage, result] of Object.entries(expected)) await writeFile(path(stage), JSON.stringify(result));
  for (const result of ["0", '{ "status": "not-applicable", "gatewayKinds": ["codex"] }']) {
    await writeFile(path("signins"), result);
    await assert.rejects(captureResults(folder), /refused: signins/u);
  }
  await writeFile(path("signins"), JSON.stringify(skip));
  await writeFile(path("machine-check"), JSON.stringify(skip));
  await assert.rejects(captureResults(folder), /refused: machine-check/u);
  await writeFile(path("machine-check"), JSON.stringify(pass));
  assert.deepEqual(await captureResults(folder), expected);
});

void test("Mac capture allows local clones and refuses external or linked image paths", async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-capture-image-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = join(root, "tart-home/vms");
  await mkdir(join(store, "base-image"), { recursive: true, mode: 0o700 });
  const clone = (destination: string) => requireLocalCaptureCommand({ root, image: "base-image", namePrefix: "capture-" },
    "tart", ["clone", "base-image", destination]);
  await assert.doesNotReject(clone("capture-base"));
  await assert.rejects(clone(root), /MAC_CAPTURE_IMAGE_NOT_LOCAL/u);
  for (const name of ["capture-base", "base-image"]) {
    const entry = join(store, name);
    await rm(entry, { recursive: true, force: true });
    await symlink(root, entry, "junction");
    await assert.rejects(clone("capture-base"), /MAC_CAPTURE_IMAGE_NOT_LOCAL/u);
    await rm(entry);
  }
});

void test("Mac capture deletes its own exact tunnel and requires a conclusive readback", { skip: process.platform === "win32" }, async context => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "cairn-capture-finish-")));
  context.after(() => rm(home, { recursive: true, force: true }));
  const capture = { run: "42", attempt: "1", sha: "a".repeat(40), build: "b".repeat(40), capture: "a0e9be8b-79b4-4ab0-b756-29cfa991ce21" };
  const node = captureNodeId(capture.capture), directory = join(home, "run"), baseline = join(directory, "capture-baseline.json");
  const axes = { HOME: home, XDG_CONFIG_HOME: join(directory, "config"), XDG_STATE_HOME: join(directory, "state") };
  const root = join(resolveHostInstallPaths(axes, node).cairnState, "setup-cloudflare", node);
  const credentials = join(root, "credentials.json"), agents = join(home, "Library/LaunchAgents");
  const agentPaths = [".codex/config.toml", ".claude/settings.json", ".claude.json"].map(path => join(home, path));
  const labels = ["sidecar", "herdr", "connector", "tunnel"].map(label => "cairn." + label);
  const put = async (path: string, bytes: string) => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, bytes, { mode: 0o600 });
  };
  const original = "saved fixture\n";
  await Promise.all(agentPaths.map(path => put(path, original)));
  for (const label of labels) await put(join(agents, label + ".plist"), label);
  const accountId = "a".repeat(32), tunnelId = "11111111-aaaa-bbbb-cccc-123456789012";
  const intent = { version: 1, attempted: true, name: "cairn-" + node, accountId, tunnelId };
  await put(resolveConfigFilePath(axes), JSON.stringify({ daemon: { nodeId: node }, tunnel: { id: tunnelId, credentialsFile: credentials } }));
  await put(credentials, JSON.stringify({ AccountTag: accountId, TunnelID: tunnelId }));
  await put(join(home, "cloudflare-token"), "fixture");
  const endpoint = SETUP_CLOUDFLARE_API + "/accounts/" + accountId + "/cfd_tunnel/" + tunnelId;
  const success = (deleted_at: string | null, id = tunnelId, errors: unknown[] = []) => reply({ id, account_tag: accountId, deleted_at }, errors);
  const deleted = "2026-11-26T00:00:00Z", leftover = "22222222-aaaa-bbbb-cccc-123456789012", zone = "localhost";
  const hosts = ["b-nightly-macos-capture.", "u-nightly-macos-capture."].map(prefix => prefix + zone);
  const reply = (result: unknown, errors: unknown[] = []) => Response.json({ success: true, errors, result });
  const cases = [
    { recovery: "empty", writes: ["create"], read: () => Response.json({ success: false, result: null, errors: [{ code: 1003 }] }, { status: 404 }), accepted: true },
    { read: () => success(null) }, { read: () => success(deleted, "different") },
    { read: () => success(deleted, tunnelId, [{ code: 1003 }]) }, { read: () => success("2026-02-30T00:00:00Z") },
    { read: () => Response.json({ success: false }, { status: 404 }) }, { read: () => Response.json({ success: false }, { status: 429 }) },
    { read: () => { throw new DOMException("fixture deadline", "TimeoutError"); } },
    { intentPatch: { reused: true } }, { intentPatch: { tunnelId: "22222222-aaaa-bbbb-cccc-123456789012" } },
    { invalid: true, refusal: /launch agent is unsafe/u },
    { recovery: "idle", writes: ["DELETE " + leftover, "DELETE " + "b".repeat(32), "DELETE " + "c".repeat(32), "create"], read: () => success(deleted), accepted: true },
    { recovery: "active" }, { recovery: "active", attempts: 3 }, { recovery: "unconfirmed", writes: ["DELETE " + leftover] }, { recovery: "foreign" }, { linked: true, refusal: /launch agent is unsafe/u },
  ];
  const sidecar = join(agents, "cairn.sidecar.plist"), linkedPlist = join(home, "same-label.plist");
  const absent = () => assert.rejects(stat(baseline), { code: "ENOENT" });
  for (const scenario of cases) {
    await put(join(root, "intent.json"), JSON.stringify({ ...intent, ...scenario.intentPatch }));
    if (scenario.linked) { await put(linkedPlist, "cairn.sidecar"); await rm(sidecar); await symlink(linkedPlist, sidecar); }
    const calls: string[] = [];
    const fetcher: typeof fetch = async (url, options) => {
      await absent();
      assert.equal(url, endpoint);
      calls.push(options?.method ?? "");
      return options?.method === "DELETE" ? Response.json({ success: true, errors: [], result: {} }) : scenario.read!();
    };
    const loaded = new Set(labels);
    const execute = async (program: string, [command, target, ...args]: string[]) => {
      const label = target?.split("/").at(-1) ?? "", ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
      if (program === "/bin/ps") return ok("1 0 /sbin/launchd\n");
      switch (command) {
        case "bootout": loaded.delete(label); return ok();
        case "print": return loaded.has(label) ? ok(target + " = {\n state = waiting\n path = /fixture\n}") : { code: 113, stdout: "", stderr: "Could not find service" };
        case "-extract": return ok(scenario.invalid ? "" : await readFile(args.at(-1)!, "utf8"));
        case "print-disabled": return ok(labels.map(name => '"' + name + '" => true').join("\n"));
        case "list": return ok(["PID Status Label", "- 0 fixture", ...[...loaded].map(name => "- 0 " + name)].join("\n"));
        default: return ok();
      }
    };
    const network: string[] = [];
    const recovery: typeof fetch = (url, options) => {
      assert(typeof url === "string");
      const { pathname, searchParams } = new URL(url), method = options?.method ?? "GET";
      const name = searchParams.get("name"), id = pathname.split("/").at(-1)!;
      if (pathname.endsWith("/zones")) return Promise.resolve(reply([{ name: zone, id: accountId, account: { id: accountId } }]));
      const recordId = (name === hosts[0] ? "b" : "c").repeat(32);
      if (name) return Promise.resolve(reply(scenario.recovery === "empty" || network.includes("DELETE " + recordId) ? [] : [{ name, id: recordId, type: "CNAME", content: leftover + SETUP_CLOUDFLARE_TUNNEL_SUFFIX }]));
      network.push(method + " " + id);
      if (id === "connections") return Promise.resolve(reply(scenario.recovery === "active" ? [{}] : []));
      return Promise.resolve(reply({ id, account_tag: accountId, name: scenario.recovery === "foreign" ? "cairn-regular" : "cairn-" + captureNodeId(leftover), status: "down",
        deleted_at: id === leftover && network.includes("DELETE " + leftover) && scenario.recovery !== "unconfirmed" ? deleted : null }));
    };
    const prepare = () => scenario.recovery ? recoverCaptureDns(zone, hosts, accountId, join(home, "cloudflare-token"), recovery) : Promise.resolve();
    const start = () => prepare().then(async () => { network.push("create"); await finishCapture(home, home, directory, capture, execute, fetcher); });
    for (let attempt = 1; attempt < (scenario.attempts ?? 1); attempt++) await assert.rejects(start(), { message: LEFTOVER_UNRESOLVED });
    const result = start();
    if (scenario.accepted) {
      await result;
      assert.equal((JSON.parse(await readFile(baseline, "utf8")) as { deletedTunnelId?: string }).deletedTunnelId, tunnelId);
      assert.equal((await stat(baseline)).mode & 0o777, 0o600);
      assert.deepEqual(await Promise.all(agentPaths.map(path => readFile(path))), agentPaths.map(() => Buffer.from(original)));
      await rm(baseline);
    } else {
      await assert.rejects(result, scenario.refusal ?? { message: scenario.recovery ? LEFTOVER_UNRESOLVED : TUNNEL_UNCONFIRMED });
      await absent();
    }
    assert.deepEqual(network.filter(event => event === "create" || event.startsWith("DELETE")), scenario.writes ?? (scenario.recovery ? [] : ["create"]));
    if (scenario.attempts) assert.equal(network.filter(event => event === "GET connections").length, scenario.attempts);
    assert.deepEqual(calls, scenario.read ? ["DELETE", "GET"] : []);
  }
});

void test("Built Mac capture refuses missing runner inputs, and the built guest tool runs by itself", async context => {
  const folder = await mkdtemp(join(await realpath(tmpdir()), "cairn-capture-refusal-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const entry = join(folder, "drivers", "install-macos-host-guest.mjs");
  await bundleInstallDrivers(dirname(entry));
  assert.ok((await stat(join(dirname(entry), "corpus-backup", "aidb-conventions.md"))).isFile());
  const result = childProcess.spawnSync(process.execPath, [entry, "capture"],
    { env: { ...process.env, CAIRN_MACOS_GUEST_CONFIG: "", CAIRN_TELEMETRY_HELPER: "" }, encoding: "utf8", timeout: HANG_CEILING_MS, windowsHide: true });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, process.platform === "darwin" ? /Missing CAIRN_MACOS_GUEST_CONFIG/u : /requires macOS/u);
  // The guest tool runs from its own bundle, and stays quiet inside the driver that imports it.
  assert.doesNotMatch(result.stderr, /Usage:/u);
  const tool = childProcess.spawnSync(process.execPath, [join(dirname(entry), "install-guests.mjs")], { encoding: "utf8", timeout: HANG_CEILING_MS, windowsHide: true });
  assert.equal(tool.status, 2, tool.stderr);
  assert.match(tool.stderr, /Usage:/u);
});

function mockCaptureCommands(context: TestContext, respond: (program: string, args: string[]) => [string, number | null]) {
  const spawn = childProcess.spawn;
  context.mock.method(childProcess, "spawn", (program: string, args: string[]) => {
    const [output, code] = respond(program, args);
    const script = code === null ? 'process.kill(process.pid, "SIGTERM")' : "process.stdout.write(process.argv[1]); process.exitCode = Number(process.argv[2])";
    return spawn(process.execPath, ["-e", script, output, String(code)], { windowsHide: true });
  });
  syncBuiltinESMExports();
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
}

void test("Mac host guest reset gets a 900,000 ms timeout", { skip: process.platform === "win32" }, async context => {
  const folder = await mkdtemp(join(await realpath(tmpdir()), "cairn-host-reset-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const settings = join(folder, "guest.json"), output = join(folder, "output");
  await writeFile(settings, JSON.stringify({ ...config, stateDirectory: folder }), { mode: 0o600 });
  const original = { env: process.env, argv: process.argv, platform: process.platform, exitCode: process.exitCode };
  const driver = new URL("../support/install-macos-host-guest.mts?reset-timeout", import.meta.url);
  let currentTimeout: number | undefined, resetTimeout: number | undefined;
  context.mock.method(AbortSignal, "timeout", (timeoutMs: number) => {
    currentTimeout = timeoutMs;
    return new AbortController().signal;
  });
  mockCaptureCommands(context, (program, args) => {
    if (args[0] === "clone") return ["", 0];
    assert.equal(program, process.execPath);
    assert.deepEqual(args, [guestTool, "mac", "reset", `${config.namePrefix}base`, `${config.namePrefix}run`]);
    resetTimeout = currentTimeout;
    return ["", 1];
  });
  try {
    Object.defineProperty(process, "platform", { value: "darwin" });
    process.argv = [process.execPath, fileURLToPath(driver), "run"];
    process.env = { PATH: original.env.PATH, RUNNER_TEMP: folder, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: join(folder, "summary"),
      GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1", GITHUB_SHA: "a".repeat(40), CAIRN_MACOS_GUEST_CONFIG: settings,
      CAIRN_INSTALL_BUILD: "a".repeat(40), CAIRN_INSTALL_DOWNLOADS: "https://localhost/downloads" };
    await import(driver.href);
    assert.equal(process.exitCode, original.exitCode);
  } finally {
    Object.defineProperty(process, "platform", { value: original.platform });
    process.argv = original.argv;
    process.env = original.env;
    process.exitCode = original.exitCode;
  }
  assert.match(await readFile(output, "utf8"), /^not_tested=true$/mu);
  assert.equal(resetTimeout, 900_000);
});

void test("Mac capture shutdown requires a fresh guest stop and a completed process probe", { timeout: HANG_CEILING_MS }, async context => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "cairn-capture-stop-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const candidate = "fixture-run", pid = "123", marker = "guest has stopped the virtual machine\n";
  const log = join(root, "runs", `${candidate}-boot.log`);
  await mkdir(dirname(log));
  await writeFile(join(root, "capture-boot.json"), JSON.stringify({ pid, log }), { mode: 0o600 });
  let stopped = false, fault = "";
  mockCaptureCommands(context, (program, args) => {
    if (program === "/bin/ps") return stopped ? ["", fault === "interrupted" ? null : 1] : [pid, 0];
    if (args[0] === "list") return [JSON.stringify(stopped && fault === "missing" ? [] : [{ Name: candidate, Running: !stopped }]), 0];
    assert.equal(args[0], "exec");
    appendFileSync(log, fault === "unclean" ? `${marker.trimEnd()} due to error: fixture\n` : marker);
    stopped = true;
    return ["", 0];
  });
  const shutdown = async () => {
    stopped = false;
    await writeFile(log, "boot\n", { mode: 0o600 });
    return shutDownCapture(guestConfig({ ...config, root }), candidate, root);
  };
  assert.deepEqual(await shutdown(), { method: "tart-guest-stop", pid, logOffset: 5,
    logSha256: createHash("sha256").update(marker).digest("hex") });
  for (const [scenario, reason] of [["interrupted", /shutdown state is unreadable/u], ["missing", /shutdown state is unreadable/u],
    ["unclean", /lacks a clean Tart guest stop/u]] as const) {
    fault = scenario;
    await assert.rejects(shutdown(), reason, scenario);
  }
});

void test("Mac capture evidence records failed inventory probes without accepting their output", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-capture-evidence-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const launchdOutput = "PID Status Label\n- 0 cairn.sidecar\n";
  const collect = async (capture: boolean) => {
    const probes = macInventoryProbes(program => Promise.resolve(program === "/bin/launchctl"
      ? { code: 2, stdout: launchdOutput, output: launchdOutput } : { code: 2, stdout: "", output: "fixture process error\n" }), capture);
    const folder = join(root, String(capture));
    await writeRunEvidence(folder, {}, { [EVIDENCE.services]: probes.services, [EVIDENCE.processes]: probes.processes });
    return { files: (await readdir(folder)).sort(), errors: await readFile(join(folder, EVIDENCE.errors), "utf8") };
  };
  assert.deepEqual(await collect(true), { files: [EVIDENCE.errors, EVIDENCE.stepTimes],
    errors: "services.txt: launchctl exited 2; output withheld\nprocesses.txt: ps exited 2; output withheld\n" });
  assert.deepEqual(await collect(false), { files: [EVIDENCE.errors, EVIDENCE.processes, EVIDENCE.services, EVIDENCE.stepTimes], errors: "none\n" });
});

const scheduledRevision = "a".repeat(40);
const scheduledBuild = { revision: scheduledRevision, repository: "owner/repo", apiUrl: "https://localhost:4321", token: "fixture" };
const selectScheduled = (request: typeof fetch, wait?: (signal: AbortSignal) => Promise<void>) =>
  selectInstallBuild("https://localhost/page", "https://localhost/downloads", scheduledRevision, request, wait ? { ...scheduledBuild, wait } : scheduledBuild);
const scheduledRun = { head_sha: scheduledRevision, head_branch: "main", event: "push", status: "in_progress", id: 42, run_attempt: 2 };
function publisherResponse(url: URL, conclusion: "success" | "failure" | null): Response {
  if (url.pathname.endsWith("/workflows/build-archive.yml/runs")) return Response.json({ workflow_runs: [scheduledRun] });
  assert.equal(url.pathname, "/repos/owner/repo/actions/runs/42/attempts/2/jobs");
  return Response.json({ jobs: [{ name: "publish", status: conclusion ? "completed" : "in_progress", conclusion }] });
}

void test("scheduled install selection refuses missing bootstrap evidence", async () => {
  let bootstrapMissing = true;
  const request: typeof fetch = input => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === scheduledBuild.apiUrl) return Promise.resolve(publisherResponse(url, "failure"));
    const missing = bootstrapMissing && url.pathname.includes("/cairn-bootstrap-") && url.pathname.endsWith(".sha256");
    return Promise.resolve(new Response(null, { status: missing ? 404 : 200 }));
  };
  await assert.rejects(selectScheduled(request), /bootstrap-.*\.tar\.gz\.sha256.*404/u);
  bootstrapMissing = false;
  await assert.rejects(selectScheduled(request), /no active or verified public publisher/u);
});

void test("scheduled selection waits for both archive pairs within its budget", async context => {
  let waits = 0;
  const request: typeof fetch = input => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === scheduledBuild.apiUrl) return Promise.resolve(publisherResponse(url, waits >= 1 ? "success" : null));
    const published = waits >= 2 || waits === 1 && !url.pathname.endsWith(".sha256");
    return Promise.resolve(new Response(null, { status: published ? 200 : 404 }));
  };
  assert.equal(await selectScheduled(request, () => { waits++; return Promise.resolve(); }), scheduledRevision);
  assert.equal(waits, 2);

  context.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = Promise.withResolvers<AbortSignal | null | undefined>();
  waits = 0;
  const selection = assert.rejects(selectScheduled((input, options) => {
    if (!waits || options?.method !== "HEAD") return request(input, options);
    const signal = options.signal;
    pending.resolve(signal);
    return new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("Probe aborted")), { once: true });
    });
  }, () => {
    waits++;
    context.mock.timers.tick(100_000);
    return Promise.resolve();
  }), /unavailable within the selection budget/u);
  const signal = await pending.promise;
  context.mock.timers.tick(19_999);
  assert.equal(signal?.aborted, false);
  context.mock.timers.tick(1);
  assert.equal(signal?.aborted, true);
  await selection;
});

void test("pre-build host entry points load in both modes without workspace packages", async context => {
  const originalMode = process.env.CAIRN_INSTALL_MODE, support = new URL("../support/", import.meta.url).href;
  context.after(() => { if (originalMode === undefined) delete process.env.CAIRN_INSTALL_MODE; else process.env.CAIRN_INSTALL_MODE = originalMode; });
  for (const mode of ["current", "previous-release"]) {
    process.env.CAIRN_INSTALL_MODE = mode;
    const hooks = registerHooks({ resolve(specifier, parent, nextResolve) {
      if (specifier.startsWith("@cairn/")) throw new Error(`Workspace package unavailable: ${specifier}`);
      const resolved = nextResolve(specifier, parent);
      if (!resolved.url.startsWith(support)) return resolved;
      const fresh = new URL(resolved.url);
      fresh.searchParams.set("prebuild", mode);
      return { ...resolved, url: fresh.href };
    } });
    try {
      const blocked = "@cairn/contract/config?prebuild";
      await assert.rejects(import(blocked), /Workspace package unavailable/u);
      const host = await import("../support/install-macos-host-guest.mts");
      assert.equal(typeof host.sweepTargets, "function");
      assert.equal(typeof host.destroy, "function");
    } finally { hooks.deregister(); }
  }
});

const releaseCommit = (index: number) => index.toString(16).repeat(40);
const CANDIDATE = "c".repeat(40), DOWNLOADS = "https://localhost/downloads", DIGEST = "d".repeat(64), API = `${GITHUB_API_ORIGIN}/repos/trig-point/cairn`;
type Listed = { tag: string; commit: string; draft?: boolean; prerelease?: boolean; digest?: string; state?: string };

/** GitHub's public pages for a release list; `apart` names the commits the candidate does not contain, `refused` answers for one address. */
function releaseSource(listed: readonly Listed[], { apart = [] as readonly string[], compare = "diverged", checksum = DIGEST, served = DIGEST, status = 200, refused = undefined as readonly [part: string, status: number, headers?: Record<string, string>, body?: string] | undefined, broken = undefined as Error | undefined } = {}) {
  const read: string[] = [], archive = (commit: string) => `cairn-${commit}.tar.gz`;
  const answer = (url: string): Response => {
    if (refused && url.includes(refused[0])) return new Response(refused[3] ?? "{}", { status: refused[1], ...refused[2] && { headers: refused[2] } });
    const page = Number(url.startsWith(`${API}/releases?per_page=100&page=`) && url.split("&page=")[1]);
    if (page) return Response.json(listed.slice((page - 1) * 100, page * 100).map(({ tag, commit, draft = false, prerelease = false, digest = DIGEST, state = "uploaded" }) => ({
      tag_name: tag, target_commitish: commit, draft, prerelease, assets: [{ name: archive(commit), state, digest: `sha256:${digest}` }] })));
    const release = listed.find(({ tag, commit }) => url === `${RELEASE_DOWNLOADS}/${tag}/${archive(commit)}.sha256`);
    if (release) return new Response(`${checksum}  ${archive(release.commit)}\n`);
    const compared = listed.find(({ commit }) => url === `${API}/compare/${commit}...${CANDIDATE}?per_page=1`);
    if (compared) return Response.json({ status: apart.includes(compared.commit) ? compare : "ahead" });
    const installed = listed.find(({ commit }) => url === `${DOWNLOADS}/build-${commit}/${archive(commit)}.sha256`);
    if (installed) return new Response(`${served}  ${archive(installed.commit)}\n`, { status });
    throw new Error(`Unexpected request: ${url}`);
  };
  const fetchFile: typeof fetch = (url, options) => {
    assert.equal(options?.headers, undefined, "read without a sign-in");
    read.push(url as string);
    return broken ? Promise.reject(broken) : Promise.resolve(answer(url as string));
  };
  const candidate = { build: CANDIDATE, downloads: DOWNLOADS };
  return { read, select: () => selectPreviousRelease(candidate, fetchFile), choose: () => choosePreviousInstall(candidate, fetchFile) };
}

void test("the previous release is the highest public version below the candidate that the candidate contains", async () => {
  const [low, middle, high] = [{ tag: "v0.9.9", commit: releaseCommit(1) }, { tag: "v0.26.2", commit: releaseCommit(2) }, { tag: "v0.26.10", commit: releaseCommit(3) }] as const;
  const builds = { tag: "builds", commit: "main", prerelease: true }, own = (tag: string) => ({ tag, commit: CANDIDATE });
  for (const [name, listed, apart, expected, passedOver] of [
    ["by version, not by list order", [middle, low, high, builds], [], high, []],
    ["a released candidate starts below its own version", [own("v0.26.11"), middle, high], [], high, ["v0.26.11 is the candidate"]],
    ["a later patch of an older candidate is not older", [high, own("v0.26.3"), middle], [], middle, ["v0.26.10 is above the candidate's version", "v0.26.3 is the candidate"]],
    ["a release the candidate does not contain", [high, middle, low], [high.commit], middle, ["v0.26.10 is not in the candidate's history"]],
    ["drafts, pre-releases and build entries", [{ ...high, draft: true }, { ...middle, prerelease: true }, { tag: `build-${releaseCommit(4)}`, commit: releaseCommit(4) }, low], [], low, []],
  ] as const) for (const compare of ["diverged", "behind", "identical"]) assert.deepEqual(await releaseSource(listed, { apart, compare }).select(), { ...expected, digest: DIGEST, passedOver }, name);
  const none = `previous-release: no public release is older than ${CANDIDATE}`;
  for (const listed of [[], [builds]]) await assert.rejects(releaseSource(listed).select(), { message: none });
  await assert.rejects(releaseSource([own("v0.1.0"), low], { apart: [low.commit] }).select(), { message: `${none}; v0.9.9 is above the candidate's version; v0.1.0 is the candidate` });
  await assert.rejects(releaseSource([low], { apart: [low.commit] }).select(), { message: `${none}; v0.9.9 is not in the candidate's history` });
  const list = `${API}/releases?per_page=100&page=1`, limited = `too many requests to ${new URL(API).host} from this address`;
  for (const [name, listed, answers, message] of [
    ["an unknown answer", [own("v0.26.11"), high], { apart: [high.commit], compare: "odd" }, "cannot verify v0.26.10: GitHub compare returned an unknown status: odd; v0.26.11 is the candidate"],
    ["a branch in place of the commit", [{ ...middle, commit: "main" }], {}, "cannot verify v0.26.2: it names no commit"],
    ["an unreadable list", [middle], { refused: ["/releases?", 500] }, `cannot read the public releases: ${list} answered HTTP 500`],
    ["an answer that is no list", [middle], { refused: ["/releases?", 200] }, `cannot read the public releases: ${list} is not a list of releases`],
    ["an empty answer", [middle], { refused: ["/releases?", 200, {}, ""] }, `cannot read the public releases: ${list} did not answer with JSON`],
    ["no connection", [middle], { broken: new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" }) }) }, `cannot read the public releases: cannot read ${list}: fetch failed (ENOTFOUND)`],
    ["a timeout", [middle], { broken: new DOMException("The operation was aborted due to timeout", "TimeoutError") }, `cannot read the public releases: cannot read ${list}: The operation was aborted due to timeout`],
    ["a plain refusal", [middle], { refused: ["/releases?", 403, { "x-ratelimit-remaining": "57" }] }, `cannot read the public releases: ${list} answered HTTP 403`],
    ["the second limit with a wait", [middle], { refused: ["/releases?", 403, { "x-ratelimit-remaining": "57", "x-ratelimit-reset": "1798405604", "retry-after": "60" }] }, `cannot read the public releases: ${limited}, free again in 60 s`],
    ["the second limit named only in the body", [middle], { refused: ["/releases?", 403, { "x-ratelimit-remaining": "57", "x-ratelimit-reset": "1798405604" }, '{"message":"You have exceeded a secondary rate limit."}'] }, `cannot read the public releases: ${limited}`],
    ["too many requests for the list", [middle], { refused: ["/releases?", 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1798405604" }] }, `cannot read the public releases: ${limited}, free again at 2026-12-27T21:06:44.000Z`],
    ["too many requests for a compare", [own("v0.26.11"), high, middle], { refused: ["/compare/", 429] }, `cannot verify v0.26.10: ${limited}; v0.26.11 is the candidate`],
  ] as const) await assert.rejects(releaseSource(listed, answers).select(), { message: `previous-release: ${message}` }, name);
  await assert.rejects(releaseSource([own("v0.26.11"), middle], { status: 404 }).select(), /cannot verify v0\.26\.2: .*HTTP 404; v0\.26\.11 is the candidate$/u);
});

void test("the previous release is read from GitHub's public pages without gh, and every page of its list", async () => {
  const newest = { tag: "v0.26.3", commit: releaseCommit(3) }, older = { tag: "v0.26.2", commit: releaseCommit(2) };
  for (const [entries, pages] of [[2, 1], [99, 1], [101, 2]] as const) {
    const source = releaseSource([...Array.from({ length: entries - 1 }, () => older), newest]);
    assert.equal((await source.select()).tag, "v0.26.3");
    assert.deepEqual(source.read.filter(url => url.startsWith(API)).map(url => url.slice(API.length + 1)),
      [...Array.from({ length: pages }, (_, index) => `releases?per_page=100&page=${index + 1}`), `compare/${newest.commit}...${CANDIDATE}?per_page=1`]);
  }
});

void test("a previous release whose files don't name one digest stops the run, also with an older one behind it", async () => {
  const newest = { tag: "v0.26.2", commit: releaseCommit(2) }, older = { tag: "v0.26.1", commit: releaseCommit(1) }, other = "e".repeat(64);
  for (const [name, listed, answers, reason] of [
    ["archive digest", { ...newest, digest: other }, {}, /GitHub lists another digest/u],
    ["unfinished upload", { ...newest, state: "starter" }, {}, /GitHub lists another digest/u],
    ["checksum file", newest, { checksum: other }, /GitHub lists another digest/u],
    ["malformed checksum file", newest, { checksum: "no digest" }, /checksum is malformed/u],
    ["the installer's checksum", newest, { served: other }, /names another digest/u],
    ["the installer's file is gone", newest, { status: 404 }, /HTTP 404/u],
  ] as const) await assert.rejects(releaseSource([listed, older], answers).select(), (error: Error) => {
    assert.match(error.message, /^previous-release: cannot verify v0\.26\.2: /u, name);
    assert.match(error.message, reason, name);
    return true;
  });
});

void test("the stage says which release it installs, and the candidate uninstalls it", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-previous-entry-")), launcher = join(root, "cairn"), said: string[] = [];
  context.after(() => rm(root, { recursive: true, force: true }));
  context.mock.method(console, "log", (line: string) => { said.push(line); });
  const commit = releaseCommit(2), previous = await releaseSource([{ tag: "v0.26.3", commit: CANDIDATE }, { tag: "v0.26.2", commit }]).choose();
  assert.deepEqual(previous, { release: { tag: "v0.26.2", commit, digest: DIGEST, passedOver: ["v0.26.3 is the candidate"] }, head: CANDIDATE });
  assert.deepEqual(said, [`Previous release: v0.26.2 (${commit}), the newest one older than ${CANDIDATE}; v0.26.3 is the candidate`]);
  const candidate = { build: CANDIDATE, downloads: DOWNLOADS }, environment = { CAIRN_INSTALL_BUILD: CANDIDATE, CAIRN_INSTALL_DOWNLOADS: DOWNLOADS };
  assert.deepEqual(uninstallEntry(undefined, launcher, environment), { candidate }, "no launcher");
  await writeFile(launcher, "");
  assert.deepEqual(uninstallEntry(previous, launcher, environment), { candidate });
  assert.deepEqual(uninstallEntry(undefined, launcher, environment), { launcher });
});

void test("previous-release mode is explicit and its receipt names the release and both commits", async context => {
  assert.equal(previousReleaseMode({}), false);
  assert.equal(previousReleaseMode({ CAIRN_INSTALL_MODE: "previous-release" }), true);
  assert.throws(() => previousReleaseMode({ CAIRN_INSTALL_MODE: "typo" }), /Unknown install mode/u);
  const root = await mkdtemp(join(tmpdir(), "cairn-previous-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const outcomes: Record<string, string> = { "nothing-running": "success" };
  assert.equal(skipPreviousWindowsStep("journey", outcomes, {}), false);
  assert.equal(skipPreviousWindowsStep("uninstall", outcomes, { CAIRN_INSTALL_MODE: "previous-release" }), false);
  assert.equal(skipPreviousWindowsStep("journey", outcomes, { CAIRN_INSTALL_MODE: "previous-release" }), true);
  const release = { tag: "v0.26.2", commit: releaseCommit(2), digest: DIGEST, passedOver: ["v0.26.3 is the candidate"] };
  await savePreviousReceipt(root, { release, head: CANDIDATE }, outcomes);
  assert.deepEqual(JSON.parse(await readFile(join(root, previousReceipt), "utf8")), { installHead: release.commit, uninstallHead: CANDIDATE, release, head: CANDIDATE, outcomes: { "nothing-running": "success", journey: "not run" } });
  assert.match(windowsStepRows(outcomes), /\| journey \| not run \|/u);
});

void test("run answers use a local corpus on both platforms without a repository or child process", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-run-answers-")), source = join(root, "source.json");
  context.after(() => rm(root, { recursive: true, force: true }));
  for (const launcher of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const) context.mock.method(childProcess, launcher, () => { throw new Error("Unexpected process during run preparation"); });
  syncBuiltinESMExports(); context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
  for (const platform of ["macos", "windows", "macos-guest"]) {
    const directory = join(root, platform); await mkdir(directory);
    const destination = platform === "macos" ? { corpusRepository: "git@example.invalid:old/corpus.git" } : {};
    const bytes = JSON.stringify({ answers: { nodeId: "fixture", destination } }); await writeFile(source, bytes);
    const answersFile = await prepareRunAnswers(source, directory);
    assert.deepEqual(JSON.parse(await readFile(answersFile, "utf8")), { answers: { nodeId: "fixture", destination: {}, corpus: { authoringRoot: join(directory, "authoring"), databasePath: join(directory, "corpus.db") } } });
    assert.equal(await readFile(source, "utf8"), bytes);
    if (process.platform !== "win32") assert.equal((await stat(answersFile)).mode & 0o777, 0o600);
  }
});

void test("with only Claude chosen, the setup answers name Claude and no gateway; otherwise they stay as they are", async context => {
  const root = await mkdtemp(join(tmpdir(), "one-computer-answers-")), source = join(root, "source.json");
  context.after(() => { delete process.env.CAIRN_ONE_COMPUTER_ACCOUNT; return rm(root, { recursive: true, force: true }); });
  const saved = { nodeId: "fixture", agents: ["claude", "codex"], gatewayKinds: ["codex"], destination: { modelGatewayMachine: "fixture" }, cloudflare: { domain: "localhost", relayHostname: "fixture" } };
  await writeFile(source, JSON.stringify({ answers: saved }));
  for (const [choice, expected] of [
    ["claude", { nodeId: "fixture", agents: ["claude"], gatewayKinds: [], destination: { modelGatewayMachine: null }, cloudflare: { domain: "localhost" } }],
    ["", saved],
  ] as const) {
    process.env.CAIRN_ONE_COMPUTER_ACCOUNT = choice;
    const { answers } = JSON.parse(await readFile(await prepareRunAnswers(source, root, join(root, `answers-${choice}.json`)), "utf8")) as { answers: Record<string, unknown> };
    delete answers.corpus;
    assert.deepEqual(answers, expected, choice);
  }
});

void test("guest settings and the sweep prefix fail closed, the configured path leads PATH, and the sweep selects only this harness's guests and run folders", () => {
  // Runner settings from before the guest tool moved here still name a path for it.
  assert.equal(guestConfig({ ...config, tool: "/tools/install-guests.mts" }).agent, "codex");
  assert.deepEqual(guestAgents(guestConfig({ ...config, agent: "both" })), ["claude", "codex"]);
  assert.equal(guestPath(guestConfig({ ...config }), "/usr/local/bin"), "/guest-home/.local/bin:/usr/bin:/bin:/usr/local/bin");
  for (const path of [undefined, "", "/guest-home/.local/bin:bin"]) assert.throws(() => guestConfig({ ...config, path }), /path/u, String(path));
  for (const namePrefix of [undefined, "", "cai3840-host", "short-", "cairn-", "cairn-member-host-"]) {
    assert.throws(() => guestConfig({ ...config, namePrefix }), /prefix/u, String(namePrefix));
  }
  assert.throws(() => guestConfig({ ...config, image: "cai3840-host-golden" }), /overlaps cai3840-host-golden/u);
  assert.throws(() => guestConfig({ ...config, workDirectory: "/guest-home/Documents/task" }), /protected/u);
  const inventory = [{ Name: "cai3840-host-run", Running: true }, { Name: "cai3840-host-base", Running: false }, { Name: "cairn-member-run", Running: true }, { Name: config.image, Running: false }];
  assert.deepEqual(sweepTargets(config.namePrefix, inventory, ["cai3840-host-41-2", "cai3840-host-41-2.tmp", "cai3840-host-41-2.journey.log", "cairn-member-41-2", "other"]),
    { guests: inventory.slice(0, 2), folders: ["cai3840-host-41-2"] });
  assert.throws(() => sweepTargets(config.namePrefix, [{ Name: "cai3840-host-run" }], []), /unreadable/u);
});

void test("the Mac member sweep clears host leftovers before checking bundle capacity", async context => {
  const root = await mkdtemp(join(tmpdir(), "guest-sweep-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const vms = join(root, "tart-home", "vms"), binary = join(root, "distribution/tart.app/Contents/MacOS");
  const host = guestConfig({ ...config, root, stateDirectory: join(root, "host-state") });
  const member = guestConfig({ ...config, root, namePrefix: "cairn-member-nightly-", image: "cairn-member-base", stateDirectory: join(root, "member-state") }, []);
  await mkdir(binary, { recursive: true });
  await writeFile(join(binary, "tart"), `#!${process.execPath}
const { readdirSync, rmSync } = require("node:fs");
const { join } = require("node:path");
const vms = join(process.env.TART_HOME, "vms");
const [command, name] = process.argv.slice(2);
if (command === "list") console.log(JSON.stringify(readdirSync(vms).map(Name => ({ Name, Running: false }))));
else if (command === "delete") rmSync(join(vms, name), { recursive: true });
else process.exitCode = 1;
`, { mode: 0o755 });
  const cancelledHostRun = join(host.stateDirectory, "cai3840-host-41-2");
  const cancelledMemberRun = join(member.stateDirectory, "cairn-member-nightly-42-1");
  await mkdir(cancelledHostRun, { recursive: true });
  await mkdir(cancelledMemberRun, { recursive: true });
  for (const name of ["cai3840-host-base", "cai3840-host-run", "cairn-member-nightly-run", "cairn-member-base", "operator-guest"]) {
    await mkdir(join(vms, name), { recursive: true });
    await writeFile(join(vms, name, "config.json"), JSON.stringify({ os: name === "operator-guest" ? "linux" : "darwin" }));
  }
  await sweep(member, host).catch((error: unknown) => {
    if (!(error instanceof AggregateError)) throw error;
    assert.fail(error.errors.map((cause: unknown) => cause instanceof Error ? cause.message : String(cause)).join("\n"));
  });
  assert.deepEqual((await readdir(vms)).sort(), ["cairn-member-base", "operator-guest"]);
  assert.deepEqual(await readdir(host.stateDirectory), []);
  assert.deepEqual(await readdir(member.stateDirectory), []);
});

void test("sweep targets spare the member base image within the member prefix", () => {
  const base = { Name: "cairn-member-base", Running: false }, leftover = { Name: "cairn-member-run", Running: false };
  const configuredImage = { Name: "cairn-member-image", Running: false };
  assert.deepEqual(sweepTargets("cairn-member-", [base, configuredImage, leftover], [], [configuredImage.Name]).guests, [leftover]);
});

void test("each launch phase is logged with its time, and a launch that fails leaves a receipt naming the last phase, the error and the private captures", async context => {
  const root = await mkdtemp(join(tmpdir(), "launch-phases-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, "cai3840-host-41-1");
  await mkdir(folder);
  const lines: string[] = [];
  context.mock.method(console, "log", (line: string) => { lines.push(line); });
  let second = 0;
  const clock = () => new Date(Date.UTC(2026, 10, 19, 2, 33, 50) + 1000 * (second += 60));
  assert.equal(await launchReceipt(folder), undefined);
  for (const phase of ["start", "clone", "reset", "boot"]) await launchPhase(folder, phase, clock);
  await launchFailed(folder, new Error("The intended guest Terminal window is not frontmost"), clock);
  assert.deepEqual(lines, ["Launch phase start at 2026-11-19T02:34:50.000Z (+0 s)", "Launch phase clone at 2026-11-19T02:35:50.000Z (+60 s)",
    "Launch phase reset at 2026-11-19T02:36:50.000Z (+120 s)", "Launch phase boot at 2026-11-19T02:37:50.000Z (+180 s)",
    "Launch failed after boot at 2026-11-19T02:38:50.000Z (+240 s)"]);
  assert.deepEqual(JSON.parse((await launchReceipt(folder))!), { lastPhase: "boot", lastPhaseAt: "2026-11-19T02:37:50.000Z", error: "The intended guest Terminal window is not frontmost",
    failedAt: "2026-11-19T02:38:50.000Z", phases: ["start", "clone", "reset", "boot"], privateCaptures: { folder: `${folder}.boot-desktop`, files: [] } });
  await mkdir(`${folder}.boot-desktop`);
  await writeFile(join(`${folder}.boot-desktop`, "terminal.png"), "desktop");
  assert.deepEqual((JSON.parse((await launchReceipt(folder))!) as { privateCaptures: { files: string[] } }).privateCaptures.files, ["terminal.png"]);
  const receipt = async (where: string) => JSON.parse((await launchReceipt(where))!) as Record<string, unknown> & { privateCaptures: Record<string, unknown> };
  // A failure before the run folder exists still leaves a receipt.
  const early = join(root, "state", "cai3840-host-42-1");
  await launchFailed(early, new Error("Missing CAIRN_REPLICA_INPUT"), clock);
  assert.deepEqual(await receipt(early), { lastPhase: null, lastPhaseAt: null, error: "Missing CAIRN_REPLICA_INPUT", failedAt: "2026-11-19T02:39:50.000Z", phases: [],
    privateCaptures: { folder: `${early}.boot-desktop`, files: [] } });
  // A failed phase write keeps the phase in memory, so the next write carries it.
  const kept = join(root, "cai3840-host-43-1");
  await mkdir(kept);
  await launchPhase(kept, "start", clock);
  await chmod(kept, 0o500);
  await launchPhase(kept, "clone", clock);
  await chmod(kept, 0o700);
  await launchPhase(kept, "reset", clock);
  assert.deepEqual((await receipt(kept)).phases, ["start", "clone", "reset"]);
  // A record that exists but cannot be read is never overwritten, and the receipt says so.
  const malformed = join(root, "cai3840-host-44-1"), unreadable = join(root, "cai3840-host-45-1");
  await mkdir(malformed);
  await writeFile(join(malformed, "launch.json"), "{not json");
  await mkdir(join(unreadable, "launch.json"), { recursive: true });
  for (const where of [malformed, unreadable]) {
    await launchPhase(where, "start", clock);
    await launchFailed(where, new Error("boom"), clock);
    assert.match(String((await receipt(where)).recordError), /^launch\.json unreadable: /u);
  }
  assert.equal(await readFile(join(malformed, "launch.json"), "utf8"), "{not json");
  assert.ok(lines.includes("Missing record: launch.json unreadable, left as is"));
  // A captures folder that cannot be listed is reported, not shown as empty.
  await writeFile(`${kept}.boot-desktop`, "not a folder");
  assert.deepEqual((await receipt(kept)).privateCaptures, { folder: `${kept}.boot-desktop`, files: null, error: "ENOTDIR" });
  // Staging the receipt never throws, even when the staging folder cannot be made.
  await writeFile(join(root, "blocked"), "");
  await stageLaunchReceipt(folder, join(root, "blocked", "staging"));
  assert.ok(lines.includes("Missing record: launch receipt not staged"));
  await stageLaunchReceipt(folder, join(root, "staging"));
  assert.equal((JSON.parse(await readFile(join(root, "staging", "launch-receipt.json"), "utf8")) as { lastPhase: string }).lastPhase, "boot");
});

void test("an owned guest run folder without a repository is removed, and foreign names and links are kept", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-guest-folder-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, "cai3840-host-41-1");
  await mkdir(folder); await writeFile(join(folder, "carry.json"), "{}");
  await assert.rejects(removeRunFolder(folder, "another-prefix-"), /run identity differs/u);
  assert.equal(await readFile(join(folder, "carry.json"), "utf8"), "{}");
  const link = join(root, "cai3840-host-42-1"); await symlink(folder, link);
  await assert.rejects(removeRunFolder(link, config.namePrefix), /not a runner-owned folder/u);
  await removeRunFolder(folder, config.namePrefix);
  await assert.rejects(readdir(folder), { code: "ENOENT" });
});

void test("required evidence follows the stages the guest reached", () => {
  const identity = { run: "41", attempt: "1", sha: "a".repeat(40) };
  const report = (stages: Record<string, number>) => guestReport(JSON.stringify({ ...identity, image: "image", desktop: true, finished: true, stages }), identity);
  assert.deepEqual(requiredEvidence(undefined), []);
  assert.deepEqual(requiredEvidence(report({ inventory: 0, save: 0, install: 1 })), ["report.json", "summary.md", "step-times.md", "collection-errors.txt", "before-uninstall-receipt.jsonl", "install-bootstrap.log"]);
  assert.deepEqual(requiredEvidence(report({ install: 0, reinstall: 0, uninstall: 0 })), ["report.json", "summary.md", "install-receipt.jsonl", "reinstall-receipt.jsonl", "before-uninstall-receipt.jsonl", "install-bootstrap.log", "setup-commands.jsonl", "uninstall-commands.jsonl"]);
  assert.deepEqual(requiredEvidence(report({ access: 0, browser: 1 })), ["report.json", "summary.md"]);
  assert.deepEqual(requiredEvidence(report({ access: 0, browser: 0 })), ["report.json", "summary.md"]);
  assert.throws(() => guestReport(JSON.stringify({ ...identity, attempt: "2", image: "image", desktop: true, finished: true, stages: {} }), identity), /identity/u);
});

void test("evidence publishes only files whose exact bytes pass the secret check", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-guest-publish-")), staging = join(root, "staging"), upload = join(root, "upload");
  const previous = process.env.GITHUB_STEP_SUMMARY;
  context.after(() => { if (previous === undefined) delete process.env.GITHUB_STEP_SUMMARY; else process.env.GITHUB_STEP_SUMMARY = previous; return rm(root, { recursive: true, force: true }); });
  process.env.GITHUB_STEP_SUMMARY = join(root, "job-summary.md");
  await mkdir(staging);
  await writeFile(join(staging, "summary.md"), "Guest uninstall: success\n");
  await writeFile(join(staging, "stages.log"), "token=sidecar-secret-value\n");
  assert.equal(await publish(staging, upload, ["cloudflare-value", ""]), undefined);
  await assert.rejects(readdir(upload), { code: "ENOENT" });
  assert.deepEqual(await publish(staging, upload, ["cloudflare-value", "sidecar-secret-value"]), ["stages.log"]);
  assert.deepEqual(await readdir(upload), ["summary.md"]);
  assert.equal(await readFile(join(staging, "stages.log"), "utf8"), "token=sidecar-secret-value\n");
  assert.match(await readFile(process.env.GITHUB_STEP_SUMMARY, "utf8"), /Guest uninstall: success/u);
  const pane = "panes-browser-claude.enc", plain = "panes-browser-codex.log";
  const envelope = encryptInstallScreen(Buffer.from("fixture"), await readFile(new URL("../../../ci/install-screens-public.pem", import.meta.url)));
  await Promise.all([writeFile(join(staging, pane), Buffer.concat([envelope, Buffer.from("trailing fixture")])), writeFile(join(staging, plain), "private fixture")]);
  assert.deepEqual((await publish(staging, upload, ["sidecar-secret-value"]))?.sort(), [pane, plain, "stages.log"]);
  assert.deepEqual(await readdir(upload), ["summary.md"]);
});

void test("install screen encryption preserves ANSI bytes and detects tampering", () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
  const screen = Buffer.from("\x1b[32m<ready>\x1b[0m\xff", "latin1"), envelope = encryptInstallScreen(screen, publicKey);
  assert.deepEqual(decryptInstallScreen(envelope, privateKey), screen);
  for (const offset of [8 + 384 + 12, envelope.length - 1]) assert.throws(() =>
    decryptInstallScreen(Buffer.from(envelope.map((byte, index) => index === offset ? byte ^ 1 : byte)), privateKey), `Changed byte at ${offset}`);
});

void test("an unread sidecar token refuses publication unless the guest task never started, never reached install, or found no config", () => {
  const reached = (stages: Record<string, number>) => ({ run: "41", attempt: "1", sha: "a".repeat(40), image: "image", desktop: true, finished: true, stages });
  assert.equal(sidecarSecret(undefined, true, false, reached({ install: 1 })), "");
  assert.equal(sidecarSecret(undefined, true, false, undefined), "");
  assert.equal(sidecarSecret(undefined, false, false, undefined), "absent");
  assert.equal(sidecarSecret(undefined, true, true, reached({ install: 1 })), "absent");
  assert.equal(sidecarSecret(undefined, true, false, reached({ inventory: 0, save: 1 })), "absent");
  assert.equal(sidecarSecret("sidecar-secret-value", true, true, undefined), "sidecar-secret-value");
});

void test("destroy deletes each clone even when its stop fails, and past its deadline names what the next sweep removes", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-guest-destroy-")), binary = join(root, "distribution/tart.app/Contents/MacOS"), calls = join(root, "calls");
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(binary, { recursive: true });
  await writeFile(join(binary, "tart"), `#!/bin/sh\necho "$*" >> "${calls}"\ncase "$1" in list) echo '[{"Name":"cai3840-host-run","Running":true},{"Name":"cai3840-host-base","Running":false}]';; stop) exit 1;; esac\n`, { mode: 0o755 });
  const failures: string[] = [], folder = join(root, "cai3840-host-41-1");
  await destroy(guestConfig({ ...config, root }), folder, failures, Date.now() + 60_000);
  assert.deepEqual((await readFile(calls, "utf8")).trim().split("\n").filter(line => !line.startsWith("list")), ["stop --timeout 120 cai3840-host-run", "delete cai3840-host-run", "delete cai3840-host-base"]);
  assert.deepEqual(failures, ["Guest cai3840-host-run did not stop"]);
  failures.length = 0; await rm(calls);
  await destroy(guestConfig({ ...config, root }), folder, failures, Date.now() - 1);
  assert.deepEqual(failures, ["Teardown deadline passed; the next sweep removes: cai3840-host-run, cai3840-host-base, cai3840-host-41-1"]);
  await assert.rejects(readFile(calls), { code: "ENOENT" });
});

void test("Mac capture cleanup retains its retry marker until it can remove the interrupted screenshot", async context => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "cairn-capture-cleanup-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const id = { run: "41", attempt: "1", sha: "a".repeat(40) };
  const folder = join(root, `${config.namePrefix}${id.run}-${id.attempt}`), desktop = `${folder}.boot-desktop`;
  const marker = join(folder, "capture-owned"), screenshot = join(desktop, "terminal.png");
  mockCaptureCommands(context, (_program, args) => {
    assert.deepEqual(args, ["list", "--format", "json"]);
    return ["[]", 0];
  });
  const cleanup = () => cleanupCapture(guestConfig({ ...config, root, stateDirectory: root }), id);
  await mkdir(join(root, "tart-home", "vms"), { recursive: true, mode: 0o700 });
  await mkdir(folder, { mode: 0o700 });
  await mkdir(desktop, { mode: 0o700 });
  await writeFile(marker, "fixture", { mode: 0o600 });
  await symlink(marker, screenshot);
  await assert.rejects(cleanup(), error => error instanceof AggregateError &&
    error.errors.some(cause => cause instanceof Error && cause.message === "Capture desktop cleanup failed"));
  assert.equal(await readFile(marker, "utf8"), "fixture");
  await rm(screenshot);
  await writeFile(screenshot, "");
  await chmod(screenshot, 0o644);
  await cleanup();
  await assert.rejects(stat(desktop), { code: "ENOENT" });
  await assert.rejects(stat(folder), { code: "ENOENT" });
});

void test("only a disposable guest with no gateway skips balancer sign-ins, and an unset agent keeps both", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-guest-answers-"));
  context.after(() => { delete process.env.CAIRN_MACOS_GUEST; delete process.env.CAIRN_INSTALLED_AGENT; return rm(root, { recursive: true, force: true }); });
  const answers = async (gatewayKinds: string[]) => { const path = join(root, `${gatewayKinds.length}.json`); await writeFile(path, JSON.stringify({ answers: { gatewayKinds } })); return path; };
  assert.equal(await balancerSkipped(await answers([])), false);
  process.env.CAIRN_MACOS_GUEST = "1";
  assert.equal(await balancerSkipped(await answers([])), true);
  assert.equal(await balancerSkipped(await answers(["codex"])), false);
  assert.deepEqual(installedAgents(), ["claude", "codex"]);
  process.env.CAIRN_INSTALLED_AGENT = "codex";
  assert.deepEqual(installedAgents(), ["codex"]);
});

void test("the sweep names each saved login file as there, not there or unknown, and never what is in it", async context => {
  const store = await mkdtemp(join(tmpdir(), "saved-login-")), folder = join(store, "cai3840-host-run"), line = (settings: object) => savedLoginLine(guestConfig({ ...config, ...settings }));
  context.after(() => rm(store, { recursive: true, force: true }));
  await context.test("reports a missing Codex login", async () => {
    assert.match(await line({ store }), /codex-auth\.json not there/u);
  });
  assert.equal(await line({ store }), "Saved logins for cai3840-host-run: gh-hosts.yml not there, gh-hosts.yml.previous not there, codex-auth.json not there");
  await mkdir(folder);
  await context.test("reports a saved Codex login without its contents", async () => {
    await writeFile(join(folder, "codex-auth.json"), "private text");
    const result = await line({ store });
    assert.equal(result, "Saved logins for cai3840-host-run: gh-hosts.yml not there, gh-hosts.yml.previous not there, codex-auth.json there");
    assert.doesNotMatch(result, /private text/u);
    await rm(join(folder, "codex-auth.json"));
  });
  const notAFolder = join(folder, "gh-hosts.yml.previous");
  await writeFile(notAFolder, "private text");
  await context.test("reports an unreadable Codex login as unknown", async () => {
    assert.equal(await line({ store: notAFolder }), "Saved logins for cai3840-host-run: gh-hosts.yml unknown (ENOTDIR), gh-hosts.yml.previous unknown (ENOTDIR), codex-auth.json unknown (ENOTDIR)");
  });
  assert.equal(await line({ store }), "Saved logins for cai3840-host-run: gh-hosts.yml not there, gh-hosts.yml.previous there, codex-auth.json not there");
  assert.match(await line({}), /gh-hosts\.yml unknown \(no store in the settings\)/u);
  assert.match(await line({ store: notAFolder }), /gh-hosts\.yml unknown \(ENOTDIR\)/u);
  assert.match(await line({ store: join(store, "gone") }), /gh-hosts\.yml unknown \(ENOENT\), gh-hosts\.yml\.previous unknown \(ENOENT\)/u);
  for (const wrong of ["signins", "", 7]) assert.throws(() => guestConfig({ ...config, store: wrong }), /Invalid guest setting: store/u);
});

void test("service logs are kept privately before uninstall and a missing one is reported", async context => {
  const root = await mkdtemp(join(tmpdir(), "service-logs-")), logs = join(root, "logs"), kept = (name: string) => join(root, "private", `41-2-${name}`);
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(logs);
  await writeFile(join(logs, "connector.log"), "connector started\n");
  assert.deepEqual(await keepServiceLogs(logs, kept), [`Service log connector.log: kept privately at ${kept("connector.log")}`, `Service log sidecar.log: missing at ${join(logs, "sidecar.log")}`]);
  assert.equal(await readFile(kept("connector.log"), "utf8"), "connector started\n");
  if (process.platform !== "win32") assert.equal((await stat(kept("connector.log"))).mode & 0o777, 0o600);
});

void test("setup command evidence follows receipt paths and rejects missing, empty or malformed rows", async context => {
  const root = await mkdtemp(join(tmpdir(), "setup-command-evidence-")), destination = join(root, "evidence", "setup-commands.jsonl");
  context.after(() => rm(root, { recursive: true, force: true }));
  const receipts = [join(root, "install-receipt.jsonl"), join(root, "reinstall-receipt.jsonl")];
  const source = join(root, "recorded-only", "setup-commands.jsonl");
  await mkdir(join(root, "recorded-only"));
  const row = { tool: "git", limit: { kind: "local", milliseconds: 300000 }, exitCode: 0 };
  const entry = `${JSON.stringify({ kind: "file", writer: "setup", path: source })}\n`;
  const unrelated = join(root, "other.log"), folderLog = join(root, "folder", "setup-commands.jsonl");
  await mkdir(join(root, "folder"));
  await writeFile(unrelated, "unrelated"); await writeFile(folderLog, "not a file receipt");
  await writeFile(receipts[0]!, `${JSON.stringify({ kind: "begin" })}\n${JSON.stringify({ kind: "file", path: unrelated })}\n${JSON.stringify({ kind: "folder", path: folderLog })}\n${entry}${JSON.stringify({ kind: "end" })}\n`);
  await writeFile(receipts[1]!, entry);
  await assert.rejects(keepSetupCommandLogs(receipts, destination), /setup-commands.jsonl: cannot read/u);
  await writeFile(source, `${JSON.stringify(row)}\n`);
  await keepSetupCommandLogs(receipts, destination);
  assert.equal(await requireSetupCommandLog(destination), 1);
  assert.equal(await readFile(destination, "utf8"), `${JSON.stringify(row)}\n`);
  const stagingReceipt = join(root, "raw-evidence"), uploadReceipt = join(root, "raw-upload");
  const rawReceipt = await readFile(receipts[0]!);
  await writeRunEvidence(stagingReceipt, { stageTimes: {} }, setupCommandLogEvidence(receipts, stagingReceipt));
  await rm(receipts[0]!);
  assert.deepEqual(await publish(stagingReceipt, uploadReceipt, ["receipt-secret-sentinel"]), []);
  assert.deepEqual(await readFile(join(uploadReceipt, "install-receipt.jsonl")), rawReceipt);
  await writeFile(receipts[0]!, rawReceipt);
  await rm(join(uploadReceipt, "install-receipt.jsonl"));
  await writeFile(receipts[0]!, `${rawReceipt.toString()}receipt-secret-sentinel`);
  await writeRunEvidence(stagingReceipt, { stageTimes: {} }, setupCommandLogEvidence(receipts, stagingReceipt));
  assert.deepEqual(await publish(stagingReceipt, uploadReceipt, ["receipt-secret-sentinel"]), ["install-receipt.jsonl"]);
  await assert.rejects(readFile(join(uploadReceipt, "install-receipt.jsonl")), { code: "ENOENT" });
  await writeFile(receipts[0]!, rawReceipt);
  if (process.platform !== "win32") assert.equal((await stat(destination)).mode & 0o777, 0o600);
  const reinstallSource = join(root, "reinstall", "setup-commands.jsonl");
  await mkdir(join(root, "reinstall"));
  await writeFile(receipts[1]!, `${entry}${JSON.stringify({ kind: "file", writer: "setup", path: reinstallSource })}\n`);
  for (const text of ["", " \r\n"]) {
    await writeFile(reinstallSource, text);
    await assert.rejects(keepSetupCommandLogs(receipts, destination), /setup-commands.jsonl: empty/u);
    await assert.rejects(readFile(destination), { code: "ENOENT" });
  }
  await writeFile(reinstallSource, `${JSON.stringify({ ...row, tool: "node" })}\n`);
  await keepSetupCommandLogs(receipts, destination);
  assert.equal(await requireSetupCommandLog(destination), 2);
  assert.deepEqual((await readFile(destination, "utf8")).trim().split("\n").map(line => JSON.parse(line) as unknown), [row, { ...row, tool: "node" }]);
  for (const [text, message] of [["", /empty/u], [`\n${JSON.stringify(row)}\n`, /malformed row 1/u], [`${JSON.stringify(row)}\n\n`, /malformed row 2/u], ["bad json", /malformed row 1/u], ["null", /needs tool, limit and exitCode/u], ...Object.keys(row).map(key => [JSON.stringify(Object.fromEntries(Object.entries(row).filter(([name]) => name !== key))), /needs tool, limit and exitCode/u] as const)] as const) {
    await writeFile(destination, text);
    await assert.rejects(requireSetupCommandLog(destination), message);
  }
  await rm(destination);
  await assert.rejects(requireSetupCommandLog(destination), /setup-commands.jsonl: missing/u);
  await keepSetupCommandLogs(receipts, destination);
  await writeFile(receipts[0]!, ""); await writeFile(receipts[1]!, "");
  await assert.rejects(keepSetupCommandLogs(receipts, destination), /setup-commands.jsonl: missing from install receipts/u);
  await assert.rejects(readFile(destination), { code: "ENOENT" });
  await writeFile(receipts[0]!, "broken");
  await assert.rejects(keepSetupCommandLogs(receipts, destination), /setup-commands.jsonl: malformed receipt/u);
  const staging = join(root, "collection");
  await writeRunEvidence(staging, { stageTimes: {} }, setupCommandLogEvidence(receipts, staging));
  assert.match(await readFile(join(staging, EVIDENCE.errors), "utf8"), /setup-commands.jsonl:.*malformed receipt/u);
  await rm(receipts[0]!);
  await writeRunEvidence(staging, { stageTimes: {} }, setupCommandLogEvidence(receipts, staging));
  assert.match(await readFile(join(staging, EVIDENCE.errors), "utf8"), /install-receipt.jsonl:.*ENOENT/u);
});

void test("uninstall command evidence uses only the final output pointer and rejects absent logs", async context => {
  const root = await mkdtemp(join(tmpdir(), "uninstall-command-evidence-")), source = join(root, "arbitrary-log.jsonl"), destination = join(root, "evidence", "uninstall-commands.jsonl");
  context.after(() => rm(root, { recursive: true, force: true }));
  for (const [output, pattern] of [["", /missing Command log pointer/u], ["Command log: none (no commands)", /no absolute Command log path/u], ["Command log: relative.jsonl", /no absolute Command log path/u]] as const) {
    await assert.rejects(keepUninstallCommandLog(output, destination), pattern);
  }
  if (process.platform !== "win32") for (const path of ["C:/relative.jsonl", "\\relative.jsonl"]) {
    await assert.rejects(keepUninstallCommandLog(`Command log: ${path}`, destination), /no absolute Command log path/u);
  }
  await assert.rejects(keepUninstallCommandLog(`Command log: ${source}`, destination), /uninstall-commands.jsonl: missing/u);
  await writeFile(source, "");
  await assert.rejects(keepUninstallCommandLog(`Command log: ${source}`, destination), /uninstall-commands.jsonl: empty/u);
  await writeFile(source, '{"tool":"launchctl","limit":{},"exitCode":1}\n');
  await assert.rejects(keepUninstallCommandLog(`Command log: ${source}\nnot the last line`, destination), /missing Command log pointer/u);
  assert.equal(await keepUninstallCommandLog(`failed\r\nCommand log: ${source}\r\n`, destination), source);
  assert.equal(await readFile(destination, "utf8"), await readFile(source, "utf8"));
  await assert.rejects(keepUninstallCommandLog("Command log: none (no commands)", destination), /no absolute Command log path/u);
  await assert.rejects(readFile(destination), { code: "ENOENT" });
});

void test("readiness failure retains timestamped desktop and pane samples", async context => {
  const folder = await mkdtemp(join(tmpdir(), "readiness-capture-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  let tick: (() => Promise<void>) | undefined, second = 0;
  const save = (file: string) => writeFile(file, "sample");
  const stop = startReadinessCapture(folder, { "desktop.png": save, "panes.txt": save }, run => { tick = run; return () => { tick = undefined; }; },
    () => new Date(Date.UTC(2026, 10, 17, 12, 0, second)));
  second = 5;
  await tick?.();
  second = 10;
  void tick?.();
  await assert.rejects(async () => { await stop(); throw new Error("delivery unconfirmed"); }, /delivery unconfirmed/u);
  assert.equal(tick, undefined);
  const rows = (await readFile(join(folder, failureReceipt), "utf8")).trim().split("\n").map(line => JSON.parse(line) as { timestamp: string; results: { status: string; file?: string }[] });
  assert.deepEqual(rows.map(row => [row.timestamp, row.results.map(({ status }: { status: string }) => status)]),
    [["2026-11-17T12:00:00.000Z", ["saved", "saved"]], ["2026-11-17T12:00:05.000Z", ["missing", "missing"]], ["2026-11-17T12:00:10.000Z", ["saved", "saved"]]]);
  for (const row of rows) for (const { file } of row.results) if (file) assert.equal(await readFile(join(folder, file), "utf8"), "sample");
});

type GuestCall = { command: string[]; input: unknown; timeoutMs: number | undefined };
const GUEST_AGENTS = { agent: "codex" as const, codex: "/opt/agents/bin/codex", gh: "/opt/agents/bin/gh", provision: [["/usr/bin/brew", "install", "jq"], ["npm", "install", "old-codex"]] };
const CODEX_INSTALL = ["npm", "install", "--global", "--ignore-scripts", "--prefix", "/opt/agents", `@openai/codex@${MANAGED_CODEX_VERSION}`];

/** Each command takes a minute; the one whose name holds `failing` ends as `ended` says. */
function guestCommands(failing = "none", ended = () => Promise.resolve(1)) {
  const calls: GuestCall[] = [];
  let left = 14 * 60_000;
  const run: typeof execute = async (program, args, options) => {
    calls.push({ command: [program, ...args], input: options?.input, timeoutMs: options?.timeoutMs });
    left -= 60_000;
    const code = [program, ...args].join(" ").includes(failing) ? await ended() : 0;
    return { code, exitCode: code, stdout: "", stderr: "" };
  };
  return { calls, run, left: () => left };
}

void test("a guest gets Cairn's Codex over the one it was provisioned with, then the stand-in key, all within one end time", async context => {
  const home = await mkdtemp(join(tmpdir(), "guest-agents-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const { calls, run, left } = guestCommands();
  await prepareGuestAgents({ home, ...GUEST_AGENTS }, 1, left, run);
  assert.deepEqual(calls.slice(0, 4).map(({ command }) => command), [...GUEST_AGENTS.provision, CODEX_INSTALL, ["/opt/agents/bin/codex", "login", "--with-api-key"]]);
  assert.deepEqual(calls.map(({ input }) => input), [undefined, undefined, undefined, `${STAND_IN_TOKEN}\n`, undefined]);
  assert.deepEqual(calls.map(({ timeoutMs }) => timeoutMs), [14, 13, 12, 11, 10].map(minutes => minutes * 60_000));
  assert.match(calls[4]!.command.join(" "), /^\/bin\/zsh -lc .*command -v codex.*codex --version/u);
});

void test("a run that chooses only Claude overrides the Mac's configuration, and its guest loses Codex after provisioning", async context => {
  for (const [environment, agent] of [[{}, "codex"], [{ CAIRN_ONE_COMPUTER_ACCOUNT: "" }, "codex"], [{ CAIRN_PRODUCT_BROWSER_FAILURE: "off" }, "both"],
    [{ CAIRN_ONE_COMPUTER_ACCOUNT: "claude", CAIRN_PRODUCT_BROWSER_FAILURE: "off" }, "claude"]] as const) {
    const chosen: Parameters<typeof chooseGuestAgent>[0] = { agent: "codex" };
    chooseGuestAgent(chosen, environment);
    assert.equal(chosen.agent, agent);
  }
  const home = await mkdtemp(join(tmpdir(), "guest-agents-"));
  // The last three name the real sign-in folder of the computer that runs this test.
  const settings = { CAIRN_ONE_COMPUTER_ACCOUNT: "claude", CAIRN_MACOS_GUEST: "1", GH_CONFIG_DIR: "", XDG_CONFIG_HOME: "", APPDATA: "" };
  const before = Object.keys(settings).map(name => [name, process.env[name]] as const);
  Object.assign(process.env, settings);
  // The nightly runs this file on Linux.
  const system = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...system, value: "linux" });
  context.after(() => {
    Object.defineProperty(process, "platform", system);
    for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    return rm(home, { recursive: true, force: true });
  });
  const repository = { CAIRN_ONE_COMPUTER_ACCOUNT: "claude", CAIRN_ONE_COMPUTER_REPOSITORY: "fixture/repo", CAIRN_ONE_COMPUTER_REPOSITORY_ID: "7" };
  assert.deepEqual(guestAgentEnvironment({ agent: "claude" }, repository), { CAIRN_INSTALLED_AGENT: "claude", ...repository });
  const { calls, run: guestRun, left } = guestCommands("auth token");
  const signedOut = (run: typeof execute): typeof execute => async (program, args, options) => ({ ...await run(program, args, options), ...(program === "git" ? { exitCode: 128, stderr: "fatal: could not read Username: terminal prompts disabled" } : {}) });
  const run = signedOut(guestRun);
  await mkdir(join(home, ".config/gh"), { recursive: true });
  await writeFile(join(home, ".config/gh/hosts.yml"), "oauth_token: fixture");
  await prepareGuestAgents({ home, ...GUEST_AGENTS, agent: "claude" }, 1, left, run, () => Promise.resolve(calls.length < 5
    ? { found: true, command: "codex", directory: "/opt/agents/bin", executable: "/opt/agents/bin/codex", environment: {} }
    : { found: false, command: "codex", absent: true, detail: "absent" }), "darwin");
  const commands = calls.map(({ command }) => command);
  assert.deepEqual([...commands.slice(0, 2), ...commands.slice(4)], [...GUEST_AGENTS.provision, ["npm", "uninstall", "--global", "--prefix", "/opt/agents", "@openai/codex"], ["/opt/agents/bin/gh", "--version"], ["/opt/agents/bin/gh", "auth", "token"], ["git", "credential", "fill"]]);
  assert.deepEqual(await readdir(join(home, ".config/gh")), []);
  const killed: typeof execute = async (program, args, options) => ({ ...await guestRun(program, args, options), ...(args[0] === "auth" ? { code: 1, exitCode: null } : {}) });
  for (const [guest, refusal] of [[signedOut(guestCommands().run), /The guest still has a GitHub sign-in/u], [killed, /it ended with a signal/u], [guestRun, /Git in the guest still has a GitHub sign-in/u]] as const)
    await assert.rejects(prepareGuestAgents({ home, ...GUEST_AGENTS, agent: "claude" }, 1, () => 60_000, guest, () => Promise.resolve({ found: false, command: "codex", absent: true, detail: "absent" }), "darwin"), refusal);
  assert.match(commands[2]!.join(" "), /^\/bin\/bash -c .*install\.sh \| bash$/u);
  assert.match(commands[3]!.join(" "), /claude --version/u);
  assert.deepEqual((await readdir(home)).sort(), [".claude", ".claude.json", ".config"]);
});

void test("a Mac configured for Claude keeps its Codex when the run didn't choose otherwise", async context => {
  const home = await mkdtemp(join(tmpdir(), "guest-agents-"));
  const passedOn = guestAgentEnvironment({ agent: "claude" });
  assert.deepEqual(passedOn, { CAIRN_INSTALLED_AGENT: "claude", CAIRN_ONE_COMPUTER_ACCOUNT: "" });
  Object.assign(process.env, passedOn);
  context.after(() => { for (const name of Object.keys(passedOn)) delete process.env[name]; return rm(home, { recursive: true, force: true }); });
  const { calls, run, left } = guestCommands();
  await prepareGuestAgents({ home, ...GUEST_AGENTS, agent: "claude" }, 1, left, run, () => { throw new Error("Unexpected search for Codex"); }, "darwin");
  assert.ok(calls.some(({ command }) => command.join(" ") === CODEX_INSTALL.join(" ")));
});

void test("a Mac capture refuses a one-computer run before it reads its configuration", async () => {
  const mac = `data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "platform", { value: "darwin" });')}`;
  const result = await execute(process.execPath, ["--import", mac, join(harnessRoot, "packages/journeys/support/install-macos-host-guest.mts"), "capture"], { timeoutMs: HANG_CEILING_MS,
    env: { PATH: process.env.PATH, CAIRN_ONE_COMPUTER_ACCOUNT: "claude" } });
  assert.deepEqual([result.code, result.stderr], [1, "A Mac capture can't run with CAIRN_ONE_COMPUTER_ACCOUNT\n"]);
});

void test("the Mac driver refuses an account without steps before it starts a guest", async context => {
  const root = await mkdtemp(join(tmpdir(), "guest-choice-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "guest.json");
  await writeFile(file, JSON.stringify(config), { mode: 0o600 });
  const mac = `data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "platform", { value: "darwin" });')}`;
  const result = await execute(process.execPath, ["--import", mac, join(harnessRoot, "packages/journeys/support/install-macos-host-guest.mts"), "run"], { timeoutMs: HANG_CEILING_MS,
    env: { PATH: process.env.PATH, HOME: root, CAIRN_MACOS_GUEST_CONFIG: file, CAIRN_ONE_COMPUTER_ACCOUNT: "codex" } });
  assert.deepEqual([result.code, result.stderr], [1, "The account codex has no steps on macos yet\n"]);
});

void test("a guest that uses Claude gets the Claude Code a new person gets, over the one it was provisioned with, and its log names the version", async context => {
  const home = await mkdtemp(join(tmpdir(), "guest-agents-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  for (const agent of ["both", "claude", "codex"] as const) {
    const { calls, run, left } = guestCommands();
    await prepareGuestAgents({ home, ...GUEST_AGENTS, agent }, 1, left, run);
    const commands = calls.map(({ command }) => command.join(" "));
    const codex = commands.indexOf(CODEX_INSTALL.join(" "));
    assert.deepEqual(commands.slice(0, 2), GUEST_AGENTS.provision.map(command => command.join(" ")));
    assert.equal(codex, agent === "codex" ? 2 : 4);
    if (agent === "codex") continue;
    assert.match(commands[2]!, /^\/bin\/bash -c set -o pipefail; curl -fsSL \S+\/install\.sh \| bash$/u);
    assert.match(commands[3]!, /^\/bin\/zsh -lc .*Claude Code in the login shell.*claude --version/u);
  }
});

void test("a guest step that fails, runs out of time or cannot start is named, and nothing runs after it", async context => {
  const home = await mkdtemp(join(tmpdir(), "guest-agents-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const npm = `npm install @openai/codex@${MANAGED_CODEX_VERSION}`;
  for (const [failing, ended, count, message] of [
    ["brew", () => Promise.resolve(1), 1, "Provisioning command 1 (brew) failed in the guest: exit 1"],
    [CODEX_INSTALL.at(-1)!, () => Promise.resolve(243), 3, `${npm} failed in the guest: exit 243`],
    [CODEX_INSTALL.at(-1)!, () => execute(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 1 }).then(({ code }) => code), 3, `${npm} failed in the guest: timed out`],
    [CODEX_INSTALL.at(-1)!, () => execute(join(home, "no-npm"), []).then(({ code }) => code), 3, `${npm} failed in the guest: spawn ${join(home, "no-npm")} ENOENT`],
    ["login", () => Promise.resolve(1), 4, "Codex sign-in failed in the guest: exit 1"],
  ] as const) {
    const { calls, run, left } = guestCommands(failing, ended);
    await assert.rejects(prepareGuestAgents({ home, ...GUEST_AGENTS }, 1, left, run), { message });
    assert.equal(calls.length, count, message);
  }
});

void test("a guest whose agents could not be prepared is not ready, and the controller reads which step failed", async context => {
  const home = await mkdtemp(join(tmpdir(), "guest-readiness-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const { run } = guestCommands(CODEX_INSTALL.at(-1));
  const ready = await macGuestReadiness({ ...config, home, ...GUEST_AGENTS, agent: "codex" }, home, 1, () => Promise.resolve(), "Mac member guest", () => "guest-preparation",
    { desktop: () => Promise.resolve(), run });
  assert.equal(ready, false);
  assert.deepEqual(JSON.parse(await readFile(join(home, "ready.json"), "utf8")),
    { ready: false, reason: `npm install @openai/codex@${MANAGED_CODEX_VERSION} failed in the guest: exit 1`, check: "guest-preparation" });
});

void test("missing capture preserves the original stage failure", async context => {
  const folder = await mkdtemp(join(tmpdir(), "stage-capture-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const original = new Error("installer exit 7");
  const stages: Record<string, number> = {};
  let persisted: number | undefined;
  await assert.rejects(recordGuestStage(stages, "journey", () => Promise.reject(original),
    () => Promise.reject(new Error("capture setup failed")), () => { persisted = stages.journey; return Promise.resolve(); }), error => error === original);
  assert.equal(persisted, 1);
  assert.equal(shouldExportFailureCaptures({ finished: false, stages: {} }, []), true);
  assert.equal(shouldExportFailureCaptures({ finished: true, stages: {} }, [failureReceipt]), true);
  assert.equal(shouldExportFailureCaptures({ finished: true, stages: { install: 0 } }, []), false);
  const missingTargets = ["desktop.png", "page.png", "panes.txt", "trust.json", "cpu.txt"];
  assert.deepEqual(readCaptureOutcome(JSON.stringify({ results: missingTargets.map(target => ({ target, status: "missing" })) })),
    { status: "incomplete", missingTargets });

  await assert.rejects(captureOnFailure(() => Promise.reject(original), folder, "install", {
    "desktop.png": () => Promise.reject(new Error("desktop unavailable")),
    "panes.txt": file => writeFile(file, ""),
    "cpu.txt": file => writeFile(file, "processes"),
  }), error => error === original);
  const { results } = JSON.parse(await readFile(join(folder, failureReceipt), "utf8")) as { results: { target: string; status: string }[] };
  assert.deepEqual(results.map(({ target, status }: { target: string; status: string }) => [target, status]),
    [["desktop.png", "missing"], ["panes.txt", "missing"], ["cpu.txt", "saved"]]);
});

void test("the task window waits until the guest desktop has finished starting, and a desktop that never finishes names what is missing", async context => {
  const logged: string[] = [];
  context.mock.method(console, "log", (line: string) => { logged.push(line); });
  const state = (missing: string, terminal: string) => `missing: ${missing}\nterminal: ${terminal}`;
  const run = async (reads: (string | Error)[], deadline = 30) => {
    let clock = 0, read = 0;
    const scripts: string[] = [];
    const result = await waitForDesktop({
      runGuest: script => { scripts.push(script); const next = reads[Math.min(read++, reads.length - 1)]!; return next instanceof Error ? Promise.reject(next) : Promise.resolve(next); },
      pause: () => { clock += 5; return Promise.resolve(); }, now: () => clock,
    }, deadline).then(() => "ready", (error: Error) => error.message);
    return { result, reads: read, clock, script: scripts[0]! };
  };
  const one = '[[40,"",false]]', two = '[[40,"",false],[41,"admin",true]]', secret = '[[42,"build secret value",true]]';
  // Login still starting, then Terminal's restored windows change once, then hold still.
  const ready = await run([state("Dock Finder", "[]"), state("", one), state("", two), state("", two)]);
  assert.deepEqual([ready.result, ready.reads, ready.clock], ["ready", 4, 15]);
  // Each poll is logged with its time, so the job log shows when and in which order Terminal's windows appear.
  assert.deepEqual(logged.slice(0, 2), ["Desktop check at 1970-01-01T00:00:00.000Z: missing Dock, Finder; Terminal windows []",
    'Desktop check at 1970-01-01T00:00:00.005Z: missing none; Terminal windows [[40,"",false]]']);
  logged.length = 0;
  await run([state("", secret), state("", secret)]);
  assert.equal(logged[0], 'Desktop check at 1970-01-01T00:00:00.000Z: missing none; Terminal windows [[42,"build",true]]');
  assert.ok(ready.script.includes("if (!Array.isArray(windows)) throw"), "a null window list is unreadable, never an empty list");
  for (const part of ["stat -f %Su /dev/console", "pgrep -qx -u \"$user\" \"$name\"", "Dock Finder SystemUIServer", "CGWindowListCopyWindowInfo(0, 0)"]) assert.ok(ready.script.includes(part), part);
  // Every read must be stable on its own: a desktop that is never stable never passes.
  for (const [reads, message] of [
    [[state("Dock", "[]")], "The guest desktop did not finish starting: Dock not running for the console user"],
    [[state("", one), state("", two), state("", one)], "The guest desktop did not finish starting: Terminal's restored windows were still changing"],
    [[state("", "unreadable")], "The guest desktop did not finish starting: Terminal's windows could not be read"],
    [[new Error("tart exec failed")], "The guest desktop did not finish starting: the desktop check failed: tart exec failed"],
    [[state("", two), state("SystemUIServer", two), state("", two)], "The guest desktop did not finish starting: Terminal's restored windows were still changing"],
    [[state("Dock", "[]"), state("", two), state("", two)], "The guest desktop finished starting only after the start deadline"],
  ] as const) {
    const failed = await run([...reads], 10);
    assert.equal(failed.result, message);
    assert.equal(failed.clock, 10, "it polls until the start deadline, never past it");
  }
  // A start deadline that passes after the desktop wait stops the run before anything is typed.
  const lateFolder = await mkdtemp(join(tmpdir(), "late-"));
  context.after(() => rm(lateFolder, { recursive: true, force: true }));
  const typed: string[] = [];
  const late = typeTerminalTask({
    runGuest: (script, args) => Promise.resolve(args?.[0] === "/guest" ? "/guest/terminal.Abc123" : script.includes("/bin/stty") ? "ready" : !args ? JSON.stringify({ app: "com.apple.Terminal", id: 42, title: "Cairn task terminal.Abc123" }) : ""),
    typeLine: line => { typed.push(line); return Promise.resolve(); }, sendKeys: () => Promise.resolve(), report: () => Promise.resolve(),
  }, "/guest", "echo marker", lateFolder, 0);
  await assert.rejects(late, /^Error: The guest task start deadline passed before typing$/u);
  assert.deepEqual(typed, []);
});

const targetWindow = { app: "com.apple.Terminal", id: 42, title: "Cairn task terminal.Abc123" };
const other = { ...targetWindow, id: 41, title: "decoy" }, finder = { ...other, app: "com.apple.finder" };
const secretTitle = { ...targetWindow, id: 43, title: "build secret value" }, bellTitle = { ...targetWindow, id: 44, title: "a\u0007b" };
function exerciseTerminalFocus(folder: string, windows: typeof targetWindow[], shell = "ready", receipt = "accepted") {
  const calls: string[] = [];
  let currentWindow = 0;
  const result = typeTerminalTask({
    runGuest: (script, args) => {
      if (args?.[0] === "/guest") {
        assert.match(script, /EnableStandardClickToShowDesktop -bool false/u);
        assert.match(script, /open -b com\.apple\.Terminal/u);
        assert.equal(args[1], "echo marker");
        calls.push("focus");
        return Promise.resolve("/guest/terminal.Abc123");
      }
      if (!args) {
        calls.push("frontmost");
        return Promise.resolve(JSON.stringify(windows[currentWindow++]));
      }
      if (script.includes("/bin/ps -axo")) {
        assert.deepEqual(args, ["/guest/terminal.Abc123"]);
        for (const part of ["CGWindowListCopyWindowInfo(0, 0)", "onScreen", "windows exit: $?", "processes attached to Terminal ttys:", "processes exit: ${pipestatus[1]}"]) assert.ok(script.includes(part), part);
        calls.push("windows");
        return Promise.resolve('{"front":"com.apple.Terminal","windows":[{"id":42}]}\nttys001 77 1 Wed Nov 18 21:39:19 2026 -zsh');
      }
      const ready = script.includes("/bin/stty");
      calls.push(ready ? "shell ready" : "ack");
      if (ready && shell === "reject") return Promise.reject(new Error("tart exec failed"));
      return Promise.resolve(ready ? shell : receipt);
    },
    typeLine: line => { calls.push(line); return Promise.resolve(); },
    sendKeys: async () => { calls.push("capture"); await writeFile(join(folder, "terminal.png"), "desktop"); },
    report: () => Promise.resolve(),
  }, "/guest", "echo marker", folder);
  return { calls, result };
}

void test("Terminal focus is checked before typing and immediately after the boot capture", async context => {
  const folder = await mkdtemp(join(tmpdir(), "boot-focus-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const complete = ["focus", "shell ready", "windows", "frontmost", "source ./start-terminal.Abc123.zsh", "capture", "frontmost", "ack"];
  for (const [windows, shell, receipt, message, length] of [
    [[targetWindow], "timeout", "", /shell did not become ready/u, 4],
    [[targetWindow], "reject", "", /^Error: tart exec failed$/u, 4],
    [[other], "ready", "", /^Error: The intended guest Terminal window is not frontmost before typing \(front: id 41, title "decoy"\)$/u, 5],
    [[secretTitle], "ready", "", /^Error: The intended guest Terminal window is not frontmost before typing \(front: id 43, title "build"\)$/u, 5],
    [[bellTitle], "ready", "", /^Error: The intended guest Terminal window is not frontmost before typing \(front: id 44, title "\[withheld\]"\)$/u, 5],
    [[finder], "ready", "", /^Error: Guest Terminal is not frontmost before typing \(frontmost: com\.apple\.finder, id 41, title "decoy"\)$/u, 5],
    [[targetWindow, other], "ready", "", /^Error: The intended guest Terminal window is not frontmost after typing \(front: id 41, title "decoy"\)$/u, 7],
    [[targetWindow, finder], "ready", "", /^Error: Guest Terminal is not frontmost after typing \(frontmost: com\.apple\.finder, id 41, title "decoy"\)$/u, 7],
    [[targetWindow, targetWindow], "ready", "missing", /did not acknowledge/u, 8],
  ] as const) {
    const { calls, result } = exerciseTerminalFocus(folder, [...windows], shell, receipt);
    await assert.rejects(result, error => message.test(String(error)));
    assert.equal(calls.length, length);
    assert.ok(calls.includes("capture"));
    assert.match(await readFile(join(folder, "terminal-windows.txt"), "utf8"), /"id":42[\s\S]*ttys001 77 1 Wed Nov 18 21:39:19 2026 -zsh/u);
    await rm(join(folder, "terminal-windows.txt"));
  }
  const { calls, result } = exerciseTerminalFocus(folder, [targetWindow, targetWindow]);
  await result;
  assert.deepEqual(calls, complete);
  if (process.platform !== "win32") assert.equal((await stat(join(folder, "terminal-windows.txt"))).mode & 0o777, 0o600);
});

void test("Terminal types into the accepted window with its native title", async context => {
  const folder = await mkdtemp(join(tmpdir(), "boot-focus-native-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const native = { ...targetWindow, title: "terminal.Abc123 \u2014 cat ◂ -zsh" };
  const { calls, result } = exerciseTerminalFocus(folder, [native, { ...native, title: "-zsh" }]);
  await result;
  assert.ok(calls.includes("source ./start-terminal.Abc123.zsh"));
  assert.equal(calls.at(-1), "ack");
});

void test("Terminal refuses to type into the restored window", async context => {
  const folder = await mkdtemp(join(tmpdir(), "boot-focus-restored-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const restored = { ...targetWindow, id: 26, title: "admin \u2014 -zsh" };
  const { calls, result } = exerciseTerminalFocus(folder, [restored, restored]);
  await assert.rejects(result, /The intended guest Terminal window is not frontmost before typing \(front: id 26,/u);
  assert.ok(!calls.some(call => call.startsWith("source ")));
});

void test("Mac host member approval passes the staged handoff to the installed launcher", async () => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-mac-approval-"));
  try {
    const key = Buffer.alloc(32, 17);
    const keyFile = join(folder, "key");
    await writeFile(keyFile, key);
    const requests: unknown[] = [];
    const environment = { CAIRN_MEMBER_HANDOFF_FILE: join(folder, "member.enc"), CAIRN_MEMBER_HANDOFF_KEY_FILE: keyFile,
      CAIRN_MEMBER_MACHINE: "windows-member", CAIRN_MEMBER_APPROVAL_LOG: join(folder, "member-approval.log"), GITHUB_STEP_SUMMARY: join(folder, "summary.md") };
    await approveMacMember("77-2", folder, environment, input => { requests.push(input); return Promise.resolve(); });
    assert.deepEqual(requests, [{ launcher: join(folder, ".local", "bin", "cairn"), handoff: environment.CAIRN_MEMBER_HANDOFF_FILE,
      evidence: environment.CAIRN_MEMBER_APPROVAL_LOG, summary: environment.GITHUB_STEP_SUMMARY, machineName: "windows-member", run: "77-2", key }]);
    await assert.rejects(readFile(keyFile), { code: "ENOENT" });
  } finally { await rm(folder, { recursive: true, force: true }); }
});

void test("the paired host publishes its join once after the last install stage, and never when install failed", async () => {
  const names = ["inventory", "save", "install", "signins", "machine-check", "journey", "access", "browser", "reinstall", "machine-check-reinstall"];
  const sequence = async (installCode: number, skip: string[] = [], throwAt?: string) => {
    const stages = Object.create(null) as Record<string, number>, seen: string[] = [];
    await installStagesThenJoin(stages, names, name => {
      if (skip.includes(name)) return Promise.resolve(undefined);
      if (name === throwAt) return Promise.reject(new Error(`${name} threw`));
      stages[name] = name === "install" ? installCode : 0; seen.push(name);
      return Promise.resolve(name === "install" && installCode !== 0 ? "stop" : undefined);
    }, () => { seen.push("join"); return Promise.resolve(); }).catch((error: Error) => seen.push(error.message));
    return seen;
  };
  assert.deepEqual(await sequence(0), [...names, "join"]);
  assert.deepEqual(await sequence(0, ["browser"]), [...names.filter(name => name !== "browser"), "join"]);
  assert.deepEqual(await sequence(0, [], "reinstall"), [...names.slice(0, -2), "join", "reinstall threw"]);
  assert.deepEqual(await sequence(1), names.slice(0, 3));
});

const receiptMachine: InstallMachine = { platform: "macos", run: "12", attempt: "2", build: "a".repeat(40), image: "mac-clean", instance: "clone-1" };
const stages: InstallStage[] = ["install", "machine-ready", "setup", "health", "product-uninstall", "nothing-running", "keys-removed", "owned-files-unchanged"];
const passes = stages.map(stage => ({ ...receiptMachine, stage, outcome: "passed" }) satisfies StageReceipt);

void test("Mac install failure keeps its first result and runs only owned cleanup", async context => {
  const parent = await mkdtemp(join(tmpdir(), "partial-install-"));
  context.after(() => rm(parent, { recursive: true, force: true }));
  const privateText = "private fixture /guest/path";
  const cases = ["marker write failed", "missing executable", "marker clear failed", "partial setup", "previous start"] as const;
  const cleanup = ["product-uninstall", "nothing-running", "keys-removed", "owned-files-unchanged"];
  for (const scenario of cases) {
    const starts = scenario === "partial setup", previous = scenario === "previous start";
    const cleans = starts || previous || scenario === "marker clear failed";
    const folder = join(parent, scenario), marker = join(folder, "started"), written = join(folder, "written");
    const program = starts || scenario === "marker write failed" ? process.execPath : join(folder, "absent-shell");
    await writeReceiptFile(folder, "machine.json", receiptMachine);
    if (previous) await writeFile(marker, "this attempt");
    const record = (stage: StageResult) => writeReceiptFile(folder, `${stage.stage}.json`, { ...receiptMachine, ...stage });
    const steps: string[] = [];
    let primary: unknown;
    await assert.rejects(hostStagesWithMemberCleanup({}, async () => {
      let log: string | undefined;
      try {
        await privateBootstrap(program, ["-e", 'const fs = require("node:fs"); if (process.argv[4]) fs.readFileSync(process.argv[4]); fs.writeFileSync(process.argv[1], "partial"); console.error(process.argv[2]); console.log("Cairn commit: "+process.argv[3]); process.exitCode=3;', written, privateText, receiptMachine.build, starts ? marker : ""],
          folder, folder, undefined, { recordLog: path => { log = path; }, protectedOutput: true, marker: {
            alreadyStarted: previous,
            write: () => writeFile(scenario === "marker write failed" ? join(marker, "missing") : marker, "this attempt"),
            clear: () => rm(scenario === "marker clear failed" ? join(marker, "missing") : marker),
          } });
      } catch (error) {
        primary = error;
        await recordInstallStages(record, [], log, receiptMachine.build, { error }, () => Promise.resolve(existsSync(written)
          ? [{ writer: "bootstrap", run: "one", at: "", ended: true }, { writer: "setup", run: "one", at: "", ended: false }] : []));
        throw error;
      }
    }, async () => {}, async () => {
      const failures = await runMacCleanupStages(() => Promise.resolve(existsSync(marker)), async stage => {
        steps.push(stage);
        if (stage === "uninstall") await recordMacUninstall(() => Promise.reject(new Error("fallback unavailable")), false, record);
        if (stage === "verify") await runUninstallChecks({
          "nothing-running": () => { throw new Error("process probe failed"); },
          "keys-removed": () => Promise.resolve([]),
          "owned-files-unchanged": () => Promise.resolve([]),
        }, {}, (name, passed) => record({ stage: name, outcome: passed ? "passed" : "failed" }));
      });
      if (failures.length) throw new AggregateError(failures);
    }), error => cleans ? error instanceof AggregateError && error.errors[0] === primary : error === primary);
    assert.equal(existsSync(written), starts, scenario);
    assert.deepEqual([existsSync(marker), steps], [cleans, cleans ? ["uninstall", "verify", "restore", "summary"] : ["restore", "summary"]], scenario);
    const bundle = (await readInstallBundle(folder, receiptMachine))!;
    const details = starts
      ? ["setup", ["ACCESS", "INSTALL", "FAILED"].join("_"), "macos-guest-evidence-2"]
      : ["install", ["INSTALL", "NOT", "STARTED"].join("_")];
    const outcomes = cleans ? ["failed", "failed", "passed", "passed"] : cleanup.map(() => "not tested");
    assert.deepEqual(installResultLines(reduceInstall(receiptMachine, [bundle], false), receiptMachine.attempt, bundle.receipts),
      [`macOS: failed (${details.join(", ")})`, ...cleanup.map((stage, index) => `${stage}: ${outcomes[index]}`)], scenario);
    assert.doesNotMatch(await readFile(join(folder, starts ? "setup.json" : "install.json"), "utf8"), /private fixture|guest\/path/u);
  }
});

void test("skipped Windows still reports a complete Mac result", async context => {
  const directory = await mkdtemp(join(tmpdir(), "install-receipts-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  await writeReceiptFile(directory, "machine.json", receiptMachine);
  for (const receipt of passes) await writeReceiptFile(directory, `${receipt.stage}.json`, receipt);
  assert.equal(await readInstallBundle(directory, { ...receiptMachine, image: "wrong", instance: "wrong" }), undefined);
  await writeReceiptFile(directory, "duplicate.json", { ...receiptMachine, stage: "setup", outcome: "failed" });
  const macBundle = await readInstallBundle(directory, receiptMachine);
  assert.ok(macBundle);
  assert.deepEqual([reduceInstall(receiptMachine, [macBundle], true), reduceInstall({ ...receiptMachine, platform: "windows" }, [], false)], [
    { platform: "macos", outcome: "passed" }, { platform: "windows", outcome: "not tested", stage: "machine-ready" },
  ]);
  assert.deepEqual(reduceInstall(receiptMachine, [macBundle], false), { platform: "macos", outcome: "not tested", check: "producer-completion" });
  await writeFile(join(directory, "setup.json"), "{torn");
  assert.deepEqual(reduceInstall(receiptMachine, [(await readInstallBundle(directory, receiptMachine))!], true), { platform: "macos", outcome: "not tested", stage: "setup" });
});

void test("stage receipts require matching identity and unambiguous terminal outcomes", async context => {
  const setup = { ...receiptMachine, stage: "setup", outcome: "passed" } as const;
  const other = passes.filter(receipt => receipt.stage !== "setup");
  const cases = [
    ["wrong build", [...other, { ...setup, build: "b".repeat(40) }], "not tested", "setup"],
    ["old attempt", [...other, { ...setup, attempt: "1" }], "not tested", "setup"],
    ["wrong machine", [...other, { ...setup, image: "other", instance: "clone-2" }], "not tested", "setup"],
    ["conflicting stage rows", [...passes, { ...setup, outcome: "failed" }], "failed", "setup"],
    ["stage failure and later gap", [...other.filter(receipt => receipt.stage !== "health"), { ...setup, outcome: "failed" }], "failed", "setup"],
    ["blocked machine and stage failure", [...passes, { ...receiptMachine, stage: "machine-ready", outcome: "blocked", check: "desktop-session" }, { ...setup, outcome: "failed" }], "not tested", "machine-ready"],
    ["all passing", passes, "passed", undefined],
  ] as const;
  for (const [name, receipts, outcome, stage] of cases) await context.test(name, () => {
    const result = reduceInstall(receiptMachine, [{ machine: receiptMachine, receipts: [...receipts] }], name === "all passing");
    assert.deepEqual(result, { platform: "macos", outcome, ...(stage ? { stage } : {}), ...(stage === "machine-ready" ? { check: "desktop-session" } : {}) });
  });
  const bundle = { machine: receiptMachine, receipts: passes };
  assert.deepEqual(reduceInstall(receiptMachine, [bundle, bundle], true), { platform: "macos", outcome: "not tested", stage: "install" });
});

void test("published stages survive interruption and cannot be replaced", async context => {
  const directory = await mkdtemp(join(tmpdir(), "install-live-receipts-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const expected = passes.slice(0, 2);
  let rows = expected.map(receipt => ({ stage: receipt.stage, json: JSON.stringify(receipt) }));
  const uploaded = new Map<string, string>(), polled = Promise.withResolvers<void>();
  const publish = () => publishInstallStages(directory, receiptMachine, rows, async (name, file) => {
    uploaded.set(name, await readFile(file, "utf8"));
  });
  await assert.rejects(duringReceiptPublication(publish, async () => {
    await polled.promise;
    assert.equal(uploaded.size, expected.length);
    rows = [];
    throw new Error("guest stopped");
  }, signal => {
    polled.resolve();
    return new Promise(resolve => signal.addEventListener("abort", () => resolve(undefined), { once: true }));
  }), /guest stopped/u);
  rows = [{ stage: "install", json: JSON.stringify({ ...receiptMachine, stage: "install", outcome: "failed" }) }];
  await publish();
  assert.deepEqual([...uploaded.values()].map(row => JSON.parse(row) as unknown), expected);
});

void test("Mac receipt controller and its descendants exclude action credentials", async () => {
  const program = 'if (Object.keys(process.env).some(name => /^(ACTIONS_|INPUT_)|TOKEN/i.test(name)) || !process.env.CAIRN_PRODUCT_BROWSER_FAILURE || process.env.CAIRN_ONE_COMPUTER_ACCOUNT !== "claude" || !process.env.CAIRN_ONE_COMPUTER_REPOSITORY || !process.env.CAIRN_ONE_COMPUTER_REPOSITORY_ID) process.exit(4);';
  const controller = program + 'const child = require("node:child_process").spawnSync(process.execPath, ["-e", process.argv[1]]); process.exit(child.status ?? 5);';
  const credentials = Object.fromEntries(["ACTIONS_RUNTIME_TOKEN", "ACTIONS_RUNTIME_URL", "ACTIONS_RESULTS_URL", "INPUT_GITHUB-TOKEN", "GITHUB_TOKEN", "GH_TOKEN"].map(name => [name, "fixture"]));
  await assert.doesNotReject(launchReceiptController(["-e", controller, program], () => Promise.resolve(undefined),
    { ...credentials, PATH: process.env.PATH, CAIRN_PRODUCT_BROWSER_FAILURE: "off", CAIRN_ONE_COMPUTER_ACCOUNT: "claude", CAIRN_ONE_COMPUTER_REPOSITORY: "fixture/repo", CAIRN_ONE_COMPUTER_REPOSITORY_ID: "7" }));
});

void test("Mac receipts reject a valid health payload in setup.json", async context => {
  const directory = await mkdtemp(join(tmpdir(), "install-receipt-stage-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  let count = 0;
  await publishInstallStages(directory, receiptMachine, [{ stage: "setup", json: JSON.stringify({ ...receiptMachine, stage: "health", outcome: "passed" }) }], () => { count++; return Promise.resolve(); });
  assert.equal(count, 0);
});

void test("An unacknowledged Mac guest publishes only blocked readiness", async context => {
  const directory = await mkdtemp(join(tmpdir(), "install-receipt-readiness-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  await writeReceiptFile(directory, "machine.json", receiptMachine);
  const uploaded: unknown[] = [], readGuest = Promise.withResolvers<void>();
  const guestRows = [{ stage: "machine-ready", json: JSON.stringify({ ...receiptMachine, stage: "machine-ready", outcome: "passed" }) }];
  await withInstallReceiptDirectory(directory, receiptMachine, () => {
    readGuest.resolve();
    return Promise.resolve(guestRows);
  }, (root, machine, rows) => publishInstallStages(root, machine, rows, async (_name, file) => { uploaded.push(JSON.parse(await readFile(file, "utf8"))); }), async flush => {
    await readGuest.promise;
    await assert.rejects(recordMacReadiness(directory, receiptMachine, phase => {
      phase("guest-preparation");
      return Promise.reject(new Error("Guest provisioning did not confirm readiness"));
    }), /did not confirm readiness/u);
    await flush();
  });
  const output = join(directory, "outputs"), ready = join(directory, "machine-ready.json");
  for (const hasControllerReceipt of [true, false]) {
    if (!hasControllerReceipt) await rm(ready);
    await writeFile(output, "");
    await writeMacProductReceiptBundle(directory, receiptMachine, guestRows, output);
    assert.deepEqual((await readFile(output, "utf8")).split("\n").slice(1, -2), [join(directory, "machine.json"), ...(hasControllerReceipt ? [ready] : [])]);
    if (hasControllerReceipt) assert.deepEqual(JSON.parse(await readFile(ready, "utf8")), uploaded[0]);
  }
  assert.deepEqual(uploaded, [{ ...receiptMachine, stage: "machine-ready", outcome: "blocked", check: "guest-preparation" }]);
});

void test("Mac cleanup can proceed when the final receipt upload stalls", async () => {
  const deadline = new AbortController(), started = Promise.withResolvers<void>();
  const publication = Promise.withResolvers<void>();
  let cleaned = false;
  const teardown = duringReceiptPublication(() => { started.resolve(); return publication.promise; }, async flush => {
    await flush();
    cleaned = true;
  }, undefined, () => deadline.signal);
  await started.promise;
  deadline.abort();
  const next = await Promise.race([teardown.then(() => "cleanup"), new Promise(resolve => setImmediate(resolve, "still waiting"))]);
  publication.resolve();
  await teardown;
  assert.deepEqual([next, cleaned], ["cleanup", true]);
});

void test("product dispatch requires an exact build and a new attempt on main", () => {
  const env = { REQUESTED_BUILD: receiptMachine.build, GITHUB_REF: "refs/heads/main", GITHUB_RUN_ATTEMPT: "1", PRODUCT_BROWSER_FAILURE: "off" };
  assert.doesNotThrow(() => requireProductDispatch(env));
  for (const override of [{ REQUESTED_BUILD: "" }, { REQUESTED_BUILD: "abc" }, { GITHUB_RUN_ATTEMPT: "2" },
    { GITHUB_REF: "refs/heads/other" }, { PRODUCT_BROWSER_FAILURE: "codex" }]) {
    assert.throws(() => requireProductDispatch({ ...env, ...override }), /exact build/u);
  }
});

void test("Install build selection and product summary run from a clean checkout", async context => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "install-source-")));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const checkout = await execute("git", ["-C", harnessRoot, "checkout-index", "--all", `--prefix=${directory}/`], { timeoutMs: HANG_CEILING_MS });
  assert.equal(checkout.code, 0, checkout.stderr);
  const env = { GITHUB_OUTPUT: join(directory, "output"), GITHUB_STEP_SUMMARY: join(directory, "summary"), GITHUB_RUN_ATTEMPT: "1",
    DOWNLOADS_HOST: "localhost", DOWNLOAD_PAGE_HOST: "localhost", REQUESTED_BUILD: receiptMachine.build };
  const runs = await Promise.all([["--import", "data:text/javascript,globalThis.fetch=async()=>new Response(null,{status:200})", join(directory, "ci/select-install-build.mts")],
    [join(directory, "ci/installed-product.mts"), directory, directory]].map(args => execute(process.execPath, args, { env, timeoutMs: HANG_CEILING_MS })));
  assert.deepEqual(runs.map(run => [run.code, run.stderr]), [[0, ""], [1, ""]]);
  assert.match(await readFile(env.GITHUB_OUTPUT, "utf8"), new RegExp(`^build=${receiptMachine.build}`, "u"));
  assert.match(await readFile(env.GITHUB_STEP_SUMMARY, "utf8"), /^macos agent-start-stop: not tested$/mu);
});

void test("Mac Install keeps health independent of the browser", () => {
  const route = { capture: false, previousRelease: false, recorded: true }, start = ["inventory", "save", "install"];
  assert.deepEqual(macHostInstallStages(route), [...start, "health"]);
  assert.deepEqual(macHostInstallStages({ ...route, reinstall: true }), [...start, "health", "signins", "reinstall", "machine-check-reinstall"]);
  assert.deepEqual(macHostInstallStages({ ...route, product: true }), [...start, "signins", "machine-check", "journey", "access", "browser"]);
  assert.deepEqual(macHostInstallStages({ ...route, product: true, oneComputer: true }), [...start, "signins", "machine-check", "journey", "access", "browser", "one-computer"]);
  assert.deepEqual(macHostInstallStages({ ...route, product: true, pair: true }), start);
});

void test("product receipts distinguish each browser and fail on missing evidence", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-product-receipts-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const windows: InstallMachine = { ...receiptMachine, platform: "windows", image: "windows-clean", instance: "clone-2" };
  const env = { GITHUB_RUN_ID: receiptMachine.run, GITHUB_RUN_ATTEMPT: receiptMachine.attempt, CAIRN_INSTALL_BUILD: receiptMachine.build,
    MACOS_MACHINE: JSON.stringify(receiptMachine), WINDOWS_MACHINE: JSON.stringify(windows), RECEIPT_DOWNLOAD: "success" };
  const macArtifact = join(directory, "product-receipts-12-2-macos");
  const browserEnv = { ...env, GITHUB_STEP_SUMMARY: join(directory, "summary"), CAIRN_INSTALL_RECEIPT_DIR: macArtifact,
    CAIRN_INSTALL_RECEIPT_MACHINE: env.MACOS_MACHINE, CAIRN_PRODUCT_BROWSER_FAILURE: "claude", CAIRN_INSTALLED_AGENT: "" };
  const original = Object.entries(browserEnv).map(([key]) => [key, process.env[key]] as const);
  context.after(() => { for (const [key, value] of original) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  Object.assign(process.env, browserEnv);
  delete process.env.CAIRN_INSTALLED_AGENT;
  const result = () => installedProductResults(directory, env);
  assert.equal((await result()).passed, false);
  const reportPath = join(directory, "check.json"), log = join(directory, "private.log"), agentRows = [];
  const claude = { machine: "host", kind: "claude", ok: true, stage: "gone", cleanup: "gone", evidence: [{}] };
  const codex = { ...claude, kind: "codex" };
  const reply = { machine: "host", kind: "codex", stage: "reply", reason: "reply missing" };
  const cases = [["", [claude, codex]], [undefined, [claude]],
    [undefined, [claude, { ...codex, cleanup: "unconfirmed" }]], [undefined, [claude, codex]], ["claude", [claude]], [undefined, undefined],
    [undefined, [claude, { ...codex, ...reply, ok: false }], reply]] as const;
  for (const [selection, results, failed] of cases) {
    if (selection === undefined) delete process.env.CAIRN_INSTALLED_AGENT;
    else process.env.CAIRN_INSTALLED_AGENT = selection;
    const plane = { version: 1, ok: !failed, machines: [{ nodeId: "host", kinds: results?.map(row => row.kind) }], results, failure: failed };
    await writeFile(reportPath, results === undefined ? "{torn" : JSON.stringify({ verification: { plane } }));
    const failure = await keepMachineCheck("machine-check", { code: failed ? 1 : 0, output: `Check output: ${reportPath}` }, log).catch((error: unknown) => ({ error }));
    await recordProductStep("machine-check", failure !== undefined, failure?.error);
    agentRows.push((await result()).summary.split("\n").find(line => line.startsWith("macos agent-start-stop:")));
    if (failed) agentRows.push((failure?.error as Error | undefined)?.message.includes(`private output: ${log}`) ? "private log named" : "private log missing");
  }
  delete process.env.CAIRN_INSTALLED_AGENT;
  assert.deepEqual(agentRows, ["macos agent-start-stop: failed (no-agents-selected)", "macos agent-start-stop: failed (codex-not-started)",
    "macos agent-start-stop: failed (codex-not-stopped)", "macos agent-start-stop: passed", "macos agent-start-stop: passed", "macos agent-start-stop: failed (agent-report-unreadable)",
    "macos agent-start-stop: failed (codex-check-failed)", "private log named"]);
  const windowsArtifact = join(directory, "product-receipts-12-2-windows");
  for (const stage of ["access", "agent-start-stop", "cli-lifecycle"]) {
    const receipt = { ...receiptMachine, stage, outcome: "passed" };
    await writeReceiptFile(macArtifact, `${stage}.json`, receipt);
    await writeReceiptFile(windowsArtifact, `${stage}.json`, { ...receipt, ...windows });
  }
  const claudeReceipt = join(macArtifact, "browser-claude.json"), codexReceipt = join(macArtifact, "browser-codex.json");
  const refuseBrowser = (privateOutput?: string) => {
    const failure = Object.assign(new Error("browser command failed"), { privateOutput });
    return assert.rejects(runBrowserCases(work => work(() => Promise.reject(failure)), undefined, recordProductBrowser), error => error === failure);
  };
  await refuseBrowser();
  const noOutput = await result();
  assert.equal(noOutput.passed, false);
  assert.match(noOutput.summary, /macos browser-claude: not tested\nmacos browser-codex: not tested/u);
  process.env.CAIRN_ONE_COMPUTER_ACCOUNT = "claude";
  await recordProductStep("access", false);
  delete process.env.CAIRN_ONE_COMPUTER_ACCOUNT;
  assert.match((await result()).summary, /The results job has no account, but this run started with the account claude/u);
  await recordProductStep("access", false);
  assert.doesNotMatch((await result()).summary, /The results job has/u);
  await assert.rejects(readFile(claudeReceipt), { code: "ENOENT" });
  await assert.rejects(readFile(codexReceipt), { code: "ENOENT" });
  const codexPass = "INSTALLED browser=codex running=observed reply=observed stopped=confirmed";
  await refuseBrowser(codexPass);
  assert.match((await result()).summary, /macos browser-claude: not tested\nmacos browser-codex: passed/u);
  await rm(codexReceipt);
  const forcedClaude = forcedBrowserFailureLine("installed browser: start a claude lane");
  await refuseBrowser(forcedClaude);
  assert.match((await result()).summary, /macos browser-claude: failed \(forced\)\nmacos browser-codex: not tested/u);
  await rm(claudeReceipt);
  await refuseBrowser(`${forcedClaude}\n${codexPass}`);
  const stale = { ...receiptMachine, stage: "access", instance: "clone-99", outcome: "passed" };
  await writeReceiptFile(macArtifact, "access.json", stale);
  await writeFile(join(macArtifact, "agent-start-stop.json"), "{torn");
  const reduced = await result();
  assert.equal(reduced.passed, false);
  assert.match(reduced.summary, /macos access: not tested\nmacos browser-claude: failed \(forced\)\nmacos browser-codex: passed\nmacos agent-start-stop: not tested/u);
  assert.equal(reduced.summary.split("\n").filter(line => line.startsWith("windows ") && line.endsWith("not tested (fixture identity unavailable)")).length, 5);
  assert.doesNotMatch(reduced.summary, /^pair-(?:windows|macos)-host(?: cleanup)?:/mu);
  const bothPassed = `INSTALLED browser=claude running=observed reply=observed stopped=confirmed\n${codexPass}`;
  const lateFailure = new Error("browser verification failed");
  for (const failsInSwap of [true, false]) {
    await rm(codexReceipt);
    const refuse = async () => {
      await assert.rejects(readFile(codexReceipt), { code: "ENOENT" });
      throw lateFailure;
    };
    await assert.rejects(runBrowserCases(async work => {
      const output = await work(() => Promise.resolve(bothPassed));
      return failsInSwap ? refuse() : output;
    }, failsInSwap ? undefined : refuse, recordProductBrowser), error => error === lateFailure);
    assert.match((await result()).summary, /macos browser-claude: failed\nmacos browser-codex: failed/u);
  }
});

async function everyLoginProblemIsNamed(teardownPrints: (stages: Record<string, number>, lines: string[]) => Promise<string[]>): Promise<void> {
  const start = "GitHub login at the start:", end = "GitHub login at the end:";
  for (const [stages, lines, told] of [
    [{ inventory: 0, verify: 0 }, [`${start} no`, `${end} no`], []], [{ inventory: 0, verify: 0 }, [`${start} no`], [`${end} not reported`]],
    // A guest that says yes ends that stage with 1; a stage can also fail before it asks.
    [{ inventory: 1 }, [`${start} yes`], [`${start} yes`]], [{ inventory: 0, verify: 1 }, [`${start} no`, `${end} yes`], [`${end} yes`]], [{ inventory: 1 }, [], []],
  ] as const) {
    const errors = (await teardownPrints(stages, [...lines])).filter(line => line.startsWith("::error::") && line.includes("GitHub login"));
    assert.deepEqual(errors, told.map(line => `::error::${line}`));
  }
}

async function checkDayScreenFailures(run: (record: string | undefined) => Promise<string[]>): Promise<void> {
  const passed = ["page opened", "GitHub key saved", "agent started on the page", "file changed and committed", "pull request opened"];
  const completedDay = dayParts().map(part => passed.includes(part.part) ? { ...part, outcome: "passed" } : part);
  const beforeAgent = dayParts().map(part => part.part === "GitHub key saved" ? { ...part, outcome: "failed" } : part);
  const agentFailure = completedDay.map(part => part.part === "file changed and committed" ? { ...part, outcome: "failed" } : part);
  const observed: string[][] = [];
  for (const parts of [beforeAgent, completedDay, undefined, completedDay, agentFailure]) {
    observed.push(await run(parts === undefined ? undefined : JSON.stringify(parts)));
  }
  assert.deepEqual(observed, [[], [], [], [], ["::warning::BROWSER_PANE_READ_FAILED panes-one-computer-claude.log"]]);
}

function blockSecondMacImport(counter: { imports: number }) {
  return registerHooks({ resolve(specifier, parent, nextResolve) {
    if (specifier === "./install-macos.mts" && parent.parentURL?.includes("install-macos-host-guest.mts")) {
      counter.imports++;
      if (counter.imports > 1) throw new Error("unexpected second import");
    }
    return nextResolve(specifier, parent);
  } });
}

void test("Mac teardown isolates fixture evidence and records failed host pair stages", async context => {
  const printed = context.mock.method(console, "log", () => undefined);
  const root = await mkdtemp(join(tmpdir(), "cairn-pair-teardown-")), exitCode = process.exitCode;
  const id = { run: "41", attempt: "1", sha: "a".repeat(40) }, folder = join(root, `${config.namePrefix}41-1`);
  const guest = guestConfig({ ...config, root, stateDirectory: root });
  const settings = { GITHUB_RUN_ID: id.run, GITHUB_RUN_ATTEMPT: id.attempt, GITHUB_REPOSITORY: "fixture/repo", RUNNER_TEMP: root,
    CAIRN_INSTALL_BUILD: id.sha, CAIRN_PRODUCT_BROWSER_FAILURE: "off", CAIRN_ONE_COMPUTER_ACCOUNT: "", CAIRN_REPLICA_INPUT: join(root, "replica"),
    NIGHTLY_M1_CLOUDFLARE_TOKEN_FILE: join(root, "token"), CAIRN_REPLICA_ACCESS_FILE: join(root, "access"),
    CAIRN_MEMBER_MACHINE: "member", CAIRN_MEMBER_JOIN_UPLOAD_OUTCOME: "", CAIRN_PAIR_STARTED: "", CAIRN_INSTALL_CONTROLLER_RECEIPTS: "", GITHUB_OUTPUT: "", GITHUB_STEP_SUMMARY: join(root, "summary") };
  const previous = Object.entries(settings).map(([key]) => [key, process.env[key]] as const);
  context.after(async () => {
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    process.exitCode = exitCode;
    await rm(root, { recursive: true, force: true });
  });
  Object.assign(process.env, settings);
  await writeReceiptFile(root, "machine.json", { platform: "macos", run: id.run, attempt: id.attempt, build: id.sha, image: config.image, instance: "fixture" });
  for (const [path, contents] of [[settings.CAIRN_REPLICA_INPUT, "{}"], [settings.NIGHTLY_M1_CLOUDFLARE_TOKEN_FILE, "test-cloudflare-secret"],
    [settings.CAIRN_REPLICA_ACCESS_FILE, '{"clientSecret":"test-access-secret"}']]) {
    await writeFile(path!, contents!, { mode: 0o600 });
  }
  const report = { ...id, image: config.image, desktop: true, finished: true, stages: {} as Record<string, number> };
  let loginLines: string[] = [], dayRecord: string | undefined;
  const guestFiles = { "report.json": () => JSON.stringify(report), "exit-code": () => "1", "started.json": () => '{"pid":123}',
    "summary.md": () => `Fixture summary\n${loginLines.join("\n")}`, "sidecar-token.absent": () => "", "41-1-sidecar.log": () => "service log", "failure-captures.jsonl": () => "{}",
    "panes-browser-claude.log": () => "\x1b[32mready\x1b[0m", "one-computer.json": () => dayRecord };
  mockCaptureCommands(context, (program, args) => {
    if (program === "gh") return ['[{"jobs":[{"name":"windows-member / windows-member","status":"completed","conclusion":"failure"}]}]', 0];
    if (args[0] === "list") return [JSON.stringify([{ Name: `${config.namePrefix}run`, Running: true }]), 0];
    const command = args[4] ?? "", target = basename(args.at(-1) ?? "");
    if (command.includes("base64")) {
      const contents = guestFiles[target as keyof typeof guestFiles]?.();
      return [contents === undefined ? "ABSENT" : Buffer.from(contents).toString("base64"), 0];
    }
    if (args.some(arg => arg.includes("shasum"))) return [`600\n${createHash("sha256").update('{"conclusion":"failure"}').digest("hex")}`, 0];
    return [target === "failure-captures" ? "failure-captures.jsonl" : "", 0];
  });
  const outputs: string[] = [];
  const finish = () => teardown(guest, id, () => Promise.resolve());
  for (const [job, cleanup] of [["macos", true], ["mac-pair", true], ["mac-pair", false]] as const) {
    const paired = job === "mac-pair";
    report.stages = paired ? cleanup ? { "member-join": 1, "cleanup-complete": 0 } : { "member-join": 0, "member-approval": 1 } : { browser: 1 };
    Object.assign(process.env, { CAIRN_PAIR_STARTED: paired ? "1" : "", GITHUB_OUTPUT: join(root, `output-${outputs.length}`),
      CAIRN_MEMBER_JOIN_UPLOAD_OUTCOME: cleanup ? "skipped" : "success", CAIRN_INSTALL_CONTROLLER_RECEIPTS: paired ? root : "" });
    await writeFile(process.env.GITHUB_OUTPUT!, "");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "carried"), "");
    if (cleanup) {
      await finish();
      assert.equal(process.exitCode, exitCode, job);
      await assert.rejects(stat(folder), { code: "ENOENT" });
    } else await assert.rejects(finish(), /Host guest retained: Host cleanup proof is missing/u);
    outputs.push(await readFile(process.env.GITHUB_OUTPUT!, "utf8"));
  }
  assert.deepEqual((await readdir(root)).filter(name => name.endsWith(".sidecar.log") || name.endsWith(".failure-captures")).sort(),
    ["mac-pair", "macos"].flatMap(job => [`${basename(folder)}-${job}.failure-captures`, `${basename(folder)}-${job}.sidecar.log`]));
  for (const marker of ["fixture_clean=true", "upload_ready=true"]) assert.ok(outputs[0]?.includes(marker), marker);
  assert.ok((await readFile(join(root, "cairn-guest-evidence-41-1-macos", "panes-browser-claude.enc"))).length > 0);
  assert.match(await readFile(join(root, "cairn-guest-evidence-41-1-macos", "bundle-status.txt"), "utf8"), /Incomplete bundle:\nBROWSER_PANE_READ_FAILED panes-browser-codex\.log/u);
  assert.ok(printed.mock.calls.some(call => call.arguments[0] === "::warning::BROWSER_PANE_READ_FAILED panes-browser-codex.log"));
  for (const [index, output] of outputs.slice(1).entries()) assert.match(output, /pair_receipt=.*"stage":"pair-macos-host","role":"host","outcome":"failed"/u, index === 0 ? "failed join" : "missing cleanup proof");
  await rm(join(root, "cairn-guest-evidence-41-1-macos"), { recursive: true });
  await rm(join(root, "cairn-guest-staging-41-1-macos"), { recursive: true, force: true });
  Object.assign(process.env, { CAIRN_ONE_COMPUTER_ACCOUNT: "", CAIRN_PAIR_STARTED: "", CAIRN_MEMBER_JOIN_UPLOAD_OUTCOME: "skipped", CAIRN_INSTALL_CONTROLLER_RECEIPTS: "", GITHUB_OUTPUT: join(root, "output-one-computer") });
  report.stages = { browser: 1 };
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "carried"), "");
  await writeFile(join(folder, "one-computer-account"), "claude");
  await finish();
  assert.deepEqual((await readdir(join(root, "cairn-guest-evidence-41-1-macos"))).filter(name => name.startsWith("panes-browser")), ["panes-browser-claude.enc"]);
  assert.equal(printed.mock.calls.filter(call => call.arguments[0] === "::warning::BROWSER_PANE_READ_FAILED panes-browser-codex.log").length, 1, "only the run with both agents misses Codex's screen");
  assert.ok(printed.mock.calls.some(call => call.arguments[0] === "::error::Mac teardown has no account, but this run started with the account claude"));
  assert.equal(process.exitCode, 1);
  await everyLoginProblemIsNamed(async (stages, lines) => {
    report.stages = stages;
    loginLines = lines;
    printed.mock.resetCalls();
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "carried"), "");
    await finish();
    return printed.mock.calls.map(call => String(call.arguments[0]));
  });
  await checkDayScreenFailures(async record => {
    dayRecord = record;
    report.stages = { "one-computer": 1 };
    printed.mock.resetCalls();
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "carried"), "");
    await finish();
    return printed.mock.calls.map(call => String(call.arguments[0])).filter(line => line.includes("PANE_READ_FAILED"));
  });

  report.stages = {};
  printed.mock.resetCalls();
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "carried"), "");
  const counter = { imports: 0 }, hooks = blockSecondMacImport(counter);
  try { await finish(); } finally { hooks.deregister(); }
  assert.equal(counter.imports, 1);
  assert.ok(printed.mock.calls.every(call => !String(call.arguments[0]).includes("Export interrupted")));
});

void test("member result keeps the first failure and requires current receipts", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-pair-receipts-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { GITHUB_RUN_ID: receiptMachine.run, GITHUB_RUN_ATTEMPT: "1", CAIRN_INSTALL_BUILD: receiptMachine.build,
    PAIR_WINDOWS_HOST_CLEANUP: "true", PAIR_MACOS_HOST_CLEANUP: "true",
    PAIR_WINDOWS_HOST_PRODUCERS_PASSED: "true", PAIR_MACOS_HOST_PRODUCERS_PASSED: "true" };
  for (const [stage, role, prefix, steps] of [
    ["pair-windows-host", "member", "PAIR_WINDOWS_HOST_MEMBER", ["install", "uninstall", "verify"]],
    ["pair-macos-host", "host", "PAIR_MACOS_HOST_HOST", ["member-join", "member-approval", "member-finished"]],
  ] as const) {
    const fixtureEnv = { ...env, GITHUB_OUTPUT: join(directory, stage) };
    await recordPairFixture("mac-image", stage, fixtureEnv);
    const fixture = await readFile(fixtureEnv.GITHUB_OUTPUT, "utf8");
    const identity = fixture.trim().replace(/^pair_machine=/u, "");
    env[`${prefix}_MACHINE`] = identity;
    for (const partial of [{}, { [steps[0]]: 0 }]) {
      await recordMacPairOutcome(identity, role, { image: "mac-image", stages: partial }, false, fixtureEnv);
      assert.equal(await readFile(fixtureEnv.GITHUB_OUTPUT, "utf8"), fixture);
    }
    const stages = Object.fromEntries(steps.map(step => [step, 0]));
    await recordMacPairOutcome(identity, role, { image: "mac-image", stages }, true, fixtureEnv);
    env[`${prefix}_RECEIPT`] = (await readFile(fixtureEnv.GITHUB_OUTPUT, "utf8")).trim().split("\n")[1]!.replace(/^pair_receipt=/u, "");
  }
  const current = JSON.parse(env.PAIR_WINDOWS_HOST_MEMBER_RECEIPT!) as Record<string, unknown>;
  const evidence = (detail: string) => JSON.stringify({ run: receiptMachine.run, attempt: "1", build: receiptMachine.build, detail });
  assert.equal(memberResults(env).outcome, "not tested");
  env.PAIR_WINDOWS_HOST_REVOKE = evidence("failed");
  assert.equal(memberResults({ ...env, PAIR_WINDOWS_HOST_MEMBER_RECEIPT: "" }).pairs[0]?.outcome, "failed");
  assert.match(memberResults(env).summary, /^Member lifecycle: failed\npair-windows-host: failed \(Member revoke unconfirmed\)/u);
  env.PAIR_WINDOWS_HOST_REVOKE = evidence("passed");
  assert.equal(memberResults(env).outcome, "passed");
  for (const field of ["PAIR_MACOS_HOST_PRODUCERS_PASSED", "PAIR_MACOS_HOST_CLEANUP", "PAIR_WINDOWS_HOST_PRODUCERS_PASSED", "PAIR_WINDOWS_HOST_CLEANUP"])
    assert.equal(memberResults({ ...env, [field]: "false" }).outcome, "not tested", field);
  const windowsError = "Uninstall did not confirm completion";
  const hostFailure = (failedStage: string, firstError: string) => JSON.stringify({
    ...JSON.parse(env.PAIR_MACOS_HOST_HOST_RECEIPT!), outcome: "failed", failedStage, firstError,
  });
  const windowsFailed = { ...env, PAIR_MACOS_HOST_MEMBER_ERROR: evidence(windowsError), PAIR_MACOS_HOST_CLEANUP: "false", PAIR_MACOS_HOST_PRODUCERS_PASSED: "false" };
  assert.equal(memberResults({ ...windowsFailed, PAIR_MACOS_HOST_HOST_RECEIPT: hostFailure("member-finished", "Windows member finished with failure") }).pairs[1]?.detail, windowsError);
  assert.equal(memberResults({ ...windowsFailed, PAIR_MACOS_HOST_HOST_RECEIPT: hostFailure("member-approval", "member-approval failed") }).pairs[1]?.detail, "member-approval failed");
  const staleDirectory = join(directory, "rerun");
  assert.equal((await writeMemberResults(staleDirectory, { ...windowsFailed, GITHUB_RUN_ATTEMPT: "2" })).outcome, "not tested");
  const saved = JSON.parse(await readFile(join(staleDirectory, "member-result.json"), "utf8")) as Record<string, unknown>;
  assert.deepEqual([saved.attempt, saved.windowsHostRevoke, saved.windowsMemberError], ["2", undefined, undefined]);
  for (const mismatch of [{ run: "99" }, { attempt: "2" }, { build: "b".repeat(40) }, { detail: "unknown" }]) {
    const invalid = (detail: string) => JSON.stringify({ ...JSON.parse(evidence(detail)), ...mismatch });
    const result = memberResults({ ...env, PAIR_WINDOWS_HOST_REVOKE: invalid("failed"), PAIR_MACOS_HOST_MEMBER_ERROR: invalid(windowsError) });
    assert.deepEqual([result.outcome, result.windowsHostRevoke, result.windowsMemberError], ["not tested", undefined, undefined]);
  }
  const firstError = "Mac member uninstall failed (receipt check, exit code 0): Member uninstall did not confirm host revocation";
  const output = join(directory, "failed-member");
  await recordMacPairOutcome(env.PAIR_WINDOWS_HOST_MEMBER_MACHINE, "member",
    { image: "mac-image", stages: { install: 0, uninstall: 1, verify: 1 }, uninstallFailure: firstError }, false, { ...env, GITHUB_OUTPUT: output });
  const failed = JSON.parse((await readFile(output, "utf8")).trim().replace(/^pair_receipt=/u, "")) as Record<string, unknown>;
  env.PAIR_WINDOWS_HOST_MEMBER_RECEIPT = JSON.stringify(failed);
  env.PAIR_WINDOWS_HOST_REVOKE = evidence("failed");
  assert.equal(memberResults(env).pairs[0]?.detail, firstError);
  assert.equal(memberResults(env).outcome, "failed");
  env.PAIR_WINDOWS_HOST_REVOKE = evidence("passed");
  for (const stale of [{ missing: true }, { attempt: "2" }, { run: "18" }, { build: "b".repeat(40) }, { image: "other" }, { instance: "other" },
    { role: "host" }, { stage: "pair-macos-host" }, { platform: "windows" }, { extra: "unlisted" }]) {
    env.PAIR_WINDOWS_HOST_MEMBER_RECEIPT = "missing" in stale ? "" : JSON.stringify({ ...current, ...stale });
    const result = memberResults(env);
    assert.deepEqual([result.outcome, result.pairReceipts.map(receipt => receipt.role)], ["not tested", ["host"]]);
  }
  assert.deepEqual(memberResults(env).pairs.map(pair => pair.cleanup), ["confirmed", "confirmed"]);
});
