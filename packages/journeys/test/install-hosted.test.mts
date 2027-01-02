#!/usr/bin/env node
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { bundleInstallDrivers } from "../support/install-bundle.mts";
import { fetchPublished } from "../support/install-download.mts";
import { ELEVATED_REFUSAL, STAGE_BODIES, STAGE_MINUTES, checkResult, followRedirects, hostAnswers, hostedMachine, plant, probeGui, refusedElevated, run, runStage, sidecarReady, stageDecision, type DriverStage, type PlanState } from "../support/install-hosted.mts";
import type { HostedOutcome, HostedStage } from "../support/install-hosted-result.mts";
import { isInstallMachine } from "../support/install-stage-receipts.mts";

const build = "b".repeat(40);
const decisions = (platform: "macos" | "windows", state: PlanState, stages: DriverStage[]) =>
  Object.fromEntries(stages.map(stage => { const decision = stageDecision(platform, stage, state); return [stage, decision.run ? "run" : decision.reason]; }));

void test("each stage limit is the reviewed number of minutes, and the table holds no other stage", () => {
  const expected = new Map<string, number>([["plant", 2], ["gui-probe", 1], ["fetch", 8], ["installer-refusal", 5], ["install", 12], ["setup", 12],
    ["health-local", 4], ["product-uninstall", 8], ["checks", 4]]);
  assert.deepEqual(Object.keys(STAGE_MINUTES).sort(), [...expected.keys()].sort());
  for (const [stage, minutes] of expected) assert.equal(STAGE_MINUTES[stage as keyof typeof STAGE_MINUTES], minutes, stage);
});

void test("hosted identities pass receipt validation and never carry RUNNER_NAME", () => {
  const environment = { GITHUB_RUN_ID: "9001", GITHUB_RUN_ATTEMPT: "2", ImageOS: "macos15", ImageVersion: "20261207.0585", RUNNER_NAME: "GitHub Actions 1000000123" };
  const machine = hostedMachine(environment, "macos", build);
  assert.deepEqual(machine, { platform: "macos", run: "9001", attempt: "2", image: "github-hosted:macos15-20261207.0585", instance: "github-hosted:run-9001-2-macos", build });
  assert.ok(isInstallMachine(machine));
  assert.ok(!JSON.stringify(machine).includes("GitHub Actions"));
  assert.throws(() => hostedMachine({ ...environment, ImageVersion: undefined }, "macos", build), /identity is incomplete/u);
});

void test("uninstall and the three checks run after a failed setup", () => {
  const state: PlanState = { installStarted: true, guiDomain: true, outcomes: { fetch: "passed", install: "passed", setup: "failed" } };
  assert.deepEqual(decisions("macos", state, ["health-local", "product-uninstall", "checks"]),
    { "health-local": "setup did not pass", "product-uninstall": "run", checks: "run" });
  assert.deepEqual(decisions("macos", { installStarted: true, outcomes: { fetch: "passed", install: "failed" } }, ["setup", "product-uninstall", "checks"]),
    { setup: "install did not pass", "product-uninstall": "run", checks: "run" });
  assert.deepEqual(decisions("macos", { installStarted: false, outcomes: { fetch: "failed" } }, ["install", "product-uninstall", "checks"]),
    { install: "fetch did not pass", "product-uninstall": "install never started", checks: "install never started" });
});

void test("setup and health-local are not tested without a gui domain", () => {
  const outcomes = { fetch: "passed", install: "passed" } as const;
  assert.deepEqual(decisions("macos", { installStarted: true, guiDomain: false, outcomes }, ["setup", "health-local", "product-uninstall"]),
    { setup: "no gui domain", "health-local": "no gui domain", "product-uninstall": "run" });
  assert.deepEqual(decisions("macos", { installStarted: true, guiDomain: true, outcomes }, ["setup"]), { setup: "run" });
});

void test("on Windows the retired installer refusal stage is not tested on the elevated runner", () => {
  const state: PlanState = { installStarted: false, outcomes: { fetch: "passed" } };
  assert.deepEqual(decisions("windows", state, ["fetch", "installer-refusal", "install", "setup", "health-local", "product-uninstall", "checks"]), {
    fetch: "run", "installer-refusal": "elevated refusal removed", install: "elevated runner", setup: "elevated runner", "health-local": "elevated runner", "product-uninstall": "elevated runner", checks: "elevated runner" });
  assert.deepEqual(decisions("windows", { installStarted: false, outcomes: { fetch: "failed" } }, ["installer-refusal"]), { "installer-refusal": "elevated refusal removed" });
});

void test("the installer red control passes only on the elevated refusal", () => {
  assert.equal(refusedElevated({ code: 1, output: `install.ps1 : ${ELEVATED_REFUSAL}\r\n` }), true);
  assert.equal(refusedElevated({ code: 0, output: ELEVATED_REFUSAL }), false);
  assert.equal(refusedElevated({ code: 1, output: "Extract the whole Cairn ZIP first." }), false);
});

void test("install.ps1 no longer throws the elevated-session refusal and sets elevated token default owner to the user", async () => {
  const script = await readFile(new URL("../../../install.ps1", import.meta.url), "utf8");
  assert.equal(script.includes(ELEVATED_REFUSAL), false);
  const ownerIndex = script.indexOf("$identity = [Security.Principal.WindowsIdentity]::GetCurrent()");
  const createIndex = script.indexOf("[IO.Directory]::CreateDirectory($tools)");
  assert.ok(ownerIndex > script.indexOf("function Write-StageTiming") && ownerIndex < createIndex);
  assert.match(script, /IsInRole\('S-1-5-32-544'\)/u);
  assert.match(script, /SetTokenInformation/u);
  assert.match(script, /TokenOwner\s*=\s*4/u);
  assert.match(script, /TokenUser\s*=\s*1/u);
  assert.match(script, /if \(-not \('CairnTokenOwner' -as \[type\]\)\)/u);
  assert.match(script, /CAIRN_TOKEN_OWNER_USER/u);
});

// Journeys may not import CLI source, so the document is held to the keys selectAnswers accepts in packages/cli/src/setup-command.ts.
void test("the answers file is the document setup reads: answers plus confirmation", () => {
  const document = hostAnswers("hosted");
  assert.deepEqual(Object.keys(document).sort(), ["answers", "confirmed"]);
  assert.equal(document.confirmed, true);
  assert.deepEqual([document.answers.role, document.answers.nodeId, document.answers.destination.hostNodeId], ["host", "hosted", "hosted"]);
});

void test("a check without its pre-install baseline reads not tested, never passed or failed", () => {
  assert.deepEqual(checkResult("security exited 51", true, ""), { outcome: "not tested", reason: "baseline unavailable: security exited 51" });
  assert.deepEqual(checkResult("security exited 51", false, "left"), { outcome: "not tested", reason: "baseline unavailable: security exited 51" });
  assert.deepEqual(checkResult(undefined, false, "Cairn key left"), { outcome: "failed", reason: "Cairn key left" });
  assert.deepEqual(checkResult(undefined, true, ""), { outcome: "passed" });
});

void test("install is marked started and saved before the installer runs, so a killed install still leads to uninstall", async () => {
  const state = { installStarted: false, outcomes: { fetch: "passed" } } as PlanState & Record<string, unknown>;
  const saved: boolean[] = [], recorded: [HostedStage, HostedOutcome][] = [];
  const context = { state, selected: { build, downloads: "https://localhost" }, work: "", home: "", launcher: "", record: (stage: HostedStage, outcome: HostedOutcome) => { recorded.push([stage, outcome]); return Promise.resolve(); } };
  const killed = () => { throw new Error("killed"); };
  await assert.rejects(runStage("macos", "install", context as never, () => { saved.push(state.installStarted); return Promise.resolve(); }, { install: killed } as never), /killed/u);
  assert.deepEqual([saved, recorded], [[true], [["install", "failed"]]]);
  assert.deepEqual(decisions("macos", state, ["product-uninstall", "checks"]), { "product-uninstall": "run", checks: "run" });
});

void test("hosted downloads follow a release's https redirect", async context => {
  const directory = await mkdtemp(join(tmpdir(), "install-hosted-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const name = `cairn-bootstrap-${build}.tar.gz`, bytes = Buffer.from("bootstrap bytes");
  const files = new Map<string, string | Buffer>([[name, bytes], [`${name}.sha256`, `${createHash("sha256").update(bytes).digest("hex")}  ${name}\n`]]);
  const read = (url: URL) => Promise.resolve(url.hostname === "localhost"
    ? new Response(null, { status: 302, headers: { location: `https://127.0.0.1/${url.pathname.split("/").at(-1)}` } })
    : new Response(files.get(url.pathname.slice(1)) ?? null, { status: files.has(url.pathname.slice(1)) ? 200 : 404 }));
  const root = await fetchPublished("bootstrap", { build, downloads: "https://localhost/releases/download" }, directory, followRedirects(read),
    async (_archive, into) => { await mkdir(join(into, `cairn-bootstrap-${build}`)); });
  assert.equal(root, join(directory, `bootstrap-${build}`, `cairn-bootstrap-${build}`));
});

type Recorded = [HostedStage, HostedOutcome, string | undefined];
const recording = (state: object, recorded: Recorded[]) => ({ state, selected: { build, downloads: "https://localhost" }, work: "", home: "", launcher: "/nonexistent/cairn",
  record: (stage: HostedStage, outcome: HostedOutcome, reason?: string) => { recorded.push([stage, outcome, reason]); return Promise.resolve(); } });
const temporary = async (context: { after: (cleanup: () => Promise<void>) => void }) => {
  const directory = await mkdtemp(join(tmpdir(), "install-hosted-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
};

void test("only a missing gui domain reads as absent; any other probe failure keeps its reason", async () => {
  const answered = (code: number, output: string) => probeGui(() => Promise.resolve({ code, output }));
  assert.deepEqual(await answered(0, ""), { guiDomain: true });
  assert.deepEqual(await answered(112, "Bad request.\nCould not find domain for user gui: 501\n"), { guiDomain: false });
  assert.deepEqual(await answered(1, "Operation not permitted\n"), { guiError: "launchctl print exited 1: Operation not permitted" });
  assert.deepEqual(await probeGui(() => Promise.reject(new Error("/bin/launchctl stopped at its time limit"))), { guiError: "/bin/launchctl stopped at its time limit" });
});

void test("setup and health-local fail with the reason when the gui probe failed", async () => {
  const recorded: Recorded[] = [];
  const state = { installStarted: true, guiError: "launchctl print exited 1: no", outcomes: { fetch: "passed", install: "passed" } };
  for (const stage of ["setup", "health-local"] as const) await runStage("macos", stage, recording(state, recorded) as never, () => Promise.resolve());
  assert.deepEqual(recorded, ["setup", "health-local"].map(stage => [stage, "failed", "gui probe failed: launchctl print exited 1: no"]));
});

void test("without a gui domain the checks that depend on setup are not tested", async () => {
  const recorded: Recorded[] = [];
  await runStage("macos", "checks", recording({ installStarted: true, guiDomain: false, outcomes: {} }, recorded) as never, () => Promise.resolve());
  assert.deepEqual(recorded.map(([stage, outcome, reason]) => [stage, outcome, reason || ""]),
    [["nothing-running", "not tested", "setup did not run"], ["keys-removed", "not tested", "setup did not run"], ["owned-files-unchanged", "passed", ""]]);
});

void test("an expired limit starts no process", async context => {
  const marker = join(await temporary(context), "started");
  await assert.rejects(run(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], '')", marker], { signal: AbortSignal.abort() }), /time limit/u);
  await assert.rejects(access(marker), { code: "ENOENT" });
});

void test("a command without its own limit gets no default one", async context => {
  const timeout = context.mock.method(AbortSignal, "timeout");
  await run(process.execPath, ["-e", ""], { signal: new AbortController().signal });
  assert.equal(timeout.mock.callCount(), 0);
});

/** Runs a parent that starts one long-lived child, hits the limit once the child exists, then waits for the child to be gone. */
async function stopsChildAtLimit(context: TestContext, detached: boolean, beforeLimit = () => {}) {
  const marker = join(await temporary(context), "pid"), limit = new AbortController();
  const parent = `const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: ${String(detached)}, stdio: 'ignore' });`
    + "require('node:fs').writeFileSync(process.argv[1], `${child.pid}\\n`); setInterval(() => {}, 1000);";
  const stopped = assert.rejects(run(process.execPath, ["-e", parent, marker], { signal: limit.signal }), /time limit/u);
  let written = "";
  while (!written.endsWith("\n") && !context.signal.aborted) { written = await readFile(marker, "utf8").catch(() => ""); await nextTurn(); }
  // Signalling 0, which an unfinished file reads as, would end the test runner's own process group.
  const pid = Number(written), started = written.endsWith("\n") && Number.isInteger(pid) && pid > 0;
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  context.after(() => { if (started && alive()) process.kill(pid, "SIGKILL"); });
  // Printed too: after a test timeout the runner drops the assertion below.
  const missing = "the child never started: no pid was written";
  if (!started) console.error(missing);
  beforeLimit();
  limit.abort();
  await stopped;
  assert.ok(started, missing);
  while (alive() && !context.signal.aborted) await nextTurn();
}

void test("a stage limit stops a descendant that leads its own process group", { skip: process.platform === "win32" },
  context => stopsChildAtLimit(context, true));

void test("a stage limit still ends the process group when the process listing fails", { skip: process.platform === "win32" }, async context => {
  const restore = () => { context.mock.restoreAll(); syncBuiltinESMExports(); };
  context.after(restore);
  await stopsChildAtLimit(context, false, () => {
    context.mock.method(childProcess, "spawnSync", () => ({ status: null }));
    syncBuiltinESMExports();
  });
});

void test("the health poll ends at the stage limit", async () => {
  const limit = new AbortController();
  let asked = 0;
  const request = () => {
    if (asked++ > 0) return Promise.resolve(new Response(JSON.stringify({ ready: true, build })));
    limit.abort();
    return Promise.reject(new Error("refused"));
  };
  await assert.rejects(sidecarReady(1, build, limit.signal, request), /Loopback health did not pass: refused/u);
  assert.equal(asked, 1);
});

void test("health-local and checks run their commands under the stage limit", async () => {
  const recorded: Recorded[] = [], expired = { signal: AbortSignal.abort() };
  const state = { installStarted: true, guiDomain: true, machine: { build }, nodeId: "hosted", runningBefore: [], keysBefore: [], outcomes: {} };
  await assert.rejects(STAGE_BODIES["health-local"]({ ...recording(state, recorded), ...expired } as never), /stopped at its time limit/u);
  await assert.rejects(STAGE_BODIES.checks({ ...recording(state, recorded), ...expired } as never), /stopped at its time limit/u);
  for (const [, outcome, reason] of recorded.slice(0, 2)) assert.match(`${outcome} ${reason}`, /^failed .*stopped at its time limit/u);
});

void test("plant records a baseline as unavailable once its limit passes", async context => {
  const home = await temporary(context);
  const environment = { GITHUB_RUN_ID: "9001", GITHUB_RUN_ATTEMPT: "1", ImageOS: "macos15", ImageVersion: "1" };
  const state = await plant("macos", build, join(home, "receipts"), home, environment, AbortSignal.abort());
  for (const check of ["nothing-running", "keys-removed"] as const) assert.match(state.unavailable?.[check] ?? "", /stopped at its time limit/u);
});

void test("the install drivers can be bundled for the test machines", async context => {
  const folder = await mkdtemp(join(await realpath(tmpdir()), "cairn-install-bundle-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const out = join(folder, "drivers");
  await bundleInstallDrivers(out);
  const written = await readdir(out);
  for (const driver of ["install-macos-host-guest.mjs", "install-windows.mjs"]) assert.ok(written.includes(driver), driver);
});
