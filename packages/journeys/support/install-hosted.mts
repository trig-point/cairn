#!/usr/bin/env node
// The hosted install check: one stage per workflow step on a fresh GitHub-hosted runner, with no secrets and no tunnel.
import { spawn } from "node:child_process";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { GITHUB_HOST, resolveConfigFilePath } from "@cairn/contract/config";
import { resolveSetupLockPath } from "@cairn/contract/install-config";
import { readReceipt, receiptPath, type ReceiptRun } from "@cairn/contract/install-receipt";
import { REPOSITORY } from "../../../scripts/archive-names.mts";
import { fetchDownload } from "../../../scripts/bootstrap-checkout.mts";
import { isEntry } from "./driver-entry.mts";
import { FIXTURE_EMAIL } from "./install-fixture-identity.mts";
import { captureCommandOutput, fetchPublished, publishedCli, type PublishedBuild } from "./install-download.mts";
import { oneLine, type HostedOutcome, type HostedStage } from "./install-hosted-result.mts";
import { cairnKeyPaths, changedOwnedFiles, existingPaths, keychainLabels, macRunning, plantOwnedFiles, runUninstallChecks, unnamedKeys, type CheckStage, type Planted } from "./install-inventory.mts";
import { isInstallMachine, writeInstallJson, writeReceiptFile, type InstallMachine, type InstallPlatform } from "./install-stage-receipts.mts";

export const DOWNLOADS = `https://${GITHUB_HOST}/${REPOSITORY}/releases/download`;
export const ELEVATED_REFUSAL = "Open a normal PowerShell window and rerun.";
export const DRIVER_STAGES = ["fetch", "installer-refusal", "install", "setup", "health-local", "product-uninstall", "checks"] as const;
export type DriverStage = typeof DRIVER_STAGES[number];
export type PlanState = { installStarted: boolean; guiDomain?: boolean; outcomes: Partial<Record<HostedStage, HostedOutcome>> };
type State = PlanState & { machine: InstallMachine; nodeId: string; bootstrap?: string; cli?: string; planted?: Planted;
  runningBefore?: string[]; keysBefore?: string[]; uninstallOutput?: string };
type Run = (program: string, args: string[], options?: { cwd?: string; timeout?: number }) => Promise<{ code: number; stdout: string; output: string }>;

const CHECKS: readonly CheckStage[] = ["nothing-running", "keys-removed", "owned-files-unchanged"];
const NODE_ID = "hosted";
const notTested = (reason: string) => ({ run: false as const, reason });

/** Whether a stage runs on this platform given what earlier stages left; uninstall and its checks run whenever install began writing. */
export function stageDecision(platform: InstallPlatform, stage: DriverStage, state: PlanState): { run: true } | { run: false; reason: string } {
  const passed = (prior: HostedStage) => state.outcomes[prior] === "passed";
  if (stage === "fetch") return { run: true };
  if (platform === "windows") return stage !== "installer-refusal" ? notTested("elevated runner") : passed("fetch") ? { run: true } : notTested("fetch did not pass");
  if (stage === "installer-refusal") return notTested("Windows only");
  if (stage === "install") return passed("fetch") ? { run: true } : notTested("fetch did not pass");
  if (stage === "product-uninstall" || stage === "checks") return state.installStarted ? { run: true } : notTested("install never started");
  if (!passed("install")) return notTested("install did not pass");
  if (state.guiDomain !== true) return notTested(state.guiDomain === false ? "no gui domain" : "gui domain not probed");
  return stage === "health-local" && !passed("setup") ? notTested("setup did not pass") : { run: true };
}

/** A hosted runner's identity in the receipt format; RUNNER_NAME holds spaces, so the run, attempt and platform name the instance. */
export function hostedMachine(environment: NodeJS.ProcessEnv, platform: InstallPlatform, build: string): InstallMachine {
  const { GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, ImageOS: image, ImageVersion: version } = environment;
  const machine = { platform, run: run ?? "", attempt: attempt ?? "", image: `github-hosted:${image ?? ""}-${version ?? ""}`, instance: `github-hosted:run-${run ?? ""}-${attempt ?? ""}-${platform}`, build };
  if (!image || !version || !isInstallMachine(machine)) throw new Error("Hosted runner identity is incomplete");
  return machine;
}

/** The red control passes only when the installer stops with the elevated-session refusal. */
export const refusedElevated = (result: { code: number; output: string }) => result.code !== 0 && result.output.includes(ELEVATED_REFUSAL);

/** GitHub Releases answer with an https redirect; the shared journey downloads refuse redirects, so hosted fetches follow them here. */
export const followRedirects = (read: Parameters<typeof fetchDownload>[2] = fetch): typeof fetch => (input, init) =>
  fetchDownload(input instanceof Request ? input.url : String(input), init?.signal ?? AbortSignal.timeout(600_000), read);

export function hostAnswers(nodeId: string) {
  const domain = FIXTURE_EMAIL.slice(FIXTURE_EMAIL.indexOf("@") + 1);
  return { version: 1, role: "host", nodeId, agents: ["codex"], gatewayKinds: [],
    destination: { hostNodeId: nodeId, uplinkUrl: `wss://uplink.${domain}/connector`, reviewResearchHost: nodeId, modelGatewayMachine: null },
    cloudflare: { domain, browserHostname: `browser.${domain}`, uplinkHostname: `uplink.${domain}`, allowedEmail: FIXTURE_EMAIL } };
}

const run: Run = (program, args, { cwd, timeout = 1_200_000 } = {}) => new Promise((resolveRun, reject) => {
  const child = spawn(program, args, { cwd, stdio: ["ignore", "pipe", "pipe"], signal: AbortSignal.timeout(timeout), windowsHide: true });
  const captured = captureCommandOutput(child.stdout, child.stderr);
  child.once("error", reject);
  child.once("close", code => resolveRun({ code: code ?? 1, ...captured() }));
});
const checked = async (program: string, args: string[]) => {
  const result = await run(program, args, { timeout: 120_000 });
  if (result.code !== 0) throw new Error(`${program} exited ${result.code}`);
  return result.stdout;
};
const lastLine = (text: string) => oneLine(text.trim().split(/\r?\n/u).at(-1) ?? "");

async function launcherVersion(launcher: string, build: string): Promise<void> {
  const version = await run(launcher, ["--version"], { timeout: 60_000 });
  if (version.code !== 0 || version.stdout.trim() !== `cairn ${build}`) throw new Error(`Installed launcher reported "${lastLine(version.stdout)}", expected "cairn ${build}"`);
}

async function installRuns(home: string): Promise<readonly ReceiptRun[]> {
  const receipt = await readReceipt(receiptPath({ HOME: home }, "darwin")!);
  if (receipt && (receipt.torn || receipt.unreadable.length > 0)) throw new Error("Install receipt is unreadable");
  return receipt?.runs ?? [];
}

async function localHealth(state: State, home: string, uid: number): Promise<void> {
  const build = state.machine.build, launcher = join(home, ".local/bin/cairn");
  await launcherVersion(launcher, build);
  const receipt = await readReceipt(receiptPath({ HOME: home }, "darwin")!);
  const services = receipt?.entries.filter(entry => entry.kind === "launchd") ?? [];
  if (services.length === 0) throw new Error("Install receipt lists no launchd services");
  for (const { label } of services) {
    const service = await run("/bin/launchctl", ["print", `gui/${uid}/${label}`], { timeout: 60_000 });
    if (service.code !== 0 || !/^\s*state = running\s*$/mu.test(service.stdout)) throw new Error(`Service is not running: ${label}`);
  }
  const config = JSON.parse(await readFile(resolveConfigFilePath(process.env), "utf8")) as { sidecar?: { port?: unknown } };
  const port = config.sidecar?.port;
  if (typeof port !== "number") throw new Error("Installed config names no sidecar port");
  const started = Date.now();
  let last = "no answer";
  // The sidecar reports ready a little after launchd starts it; poll its own answer rather than wait a fixed time.
  while (Date.now() - started < 120_000) {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, { redirect: "error", signal: AbortSignal.timeout(10_000) }).catch((error: unknown) => error as Error);
    if (!(response instanceof Error)) {
      const body = await response.json().catch(() => ({})) as { ready?: unknown; build?: unknown };
      if (response.status === 200 && body.ready === true && body.build === build) return;
      last = `HTTP ${response.status}, ready ${String(body.ready)}, build ${String(body.build)}`;
    } else last = response.message;
    console.log(`Waiting for loopback health (${Math.round((Date.now() - started) / 1000)}s): ${last}`);
    await new Promise(resolveWait => setTimeout(resolveWait, 3_000));
  }
  throw new Error(`Loopback health did not pass: ${last}`);
}

type Context = { state: State; selected: PublishedBuild; work: string; home: string; launcher: string;
  record: (stage: HostedStage, outcome: HostedOutcome, reason?: string) => Promise<void> };
const bundle = ({ state }: Context) => { if (!state.bootstrap) throw new Error("Bootstrap bundle was not fetched"); return state.bootstrap; };
const ran = (name: string, result: { code: number; output: string }) => {
  console.log(result.output);
  if (result.code !== 0) throw new Error(`${name} exited ${result.code}: ${lastLine(result.output)}`);
};

async function setup({ state, selected, work, home, launcher }: Context): Promise<void> {
  const answers = join(work, "answers.json");
  await writeFile(answers, JSON.stringify(hostAnswers(state.nodeId)), { mode: 0o600 });
  const before = (await installRuns(home)).map(({ writer, run: id }) => `${writer}/${id}`);
  ran("cairn setup install", await run(launcher, ["setup", "install", "--answers", answers]));
  const fresh = (await installRuns(home)).filter(entry => entry.writer === "setup" && !before.includes(`${entry.writer}/${entry.run}`));
  if (fresh.length !== 1 || !fresh[0]!.ended) throw new Error(`Expected one ended setup run, found ${fresh.length}`);
  const parts = JSON.parse(await readFile(join(dirname(resolveSetupLockPath(process.env)), "setup-parts.json"), "utf8")) as { parts?: { install?: { build?: unknown } } };
  if (parts.parts?.install?.build !== selected.build) throw new Error("setup-parts.json does not record install at the selected build");
}

async function productUninstall({ state, launcher }: Context): Promise<void> {
  const installed = (await existingPaths([launcher])).length > 0;
  if (!installed && !state.cli) throw new Error("Neither the installed launcher nor the published CLI is available");
  const result = installed ? await run(launcher, ["uninstall", "--yes"])
    : await run(process.execPath, ["--disable-warning=ExperimentalWarning", state.cli!, "uninstall", "--yes"]);
  console.log(result.output);
  state.uninstallOutput = result.output;
  if (result.code !== 0 || !result.output.split(/\r?\n/u).includes("Cairn uninstall completed.")) throw new Error(`cairn uninstall did not complete (exit ${result.code}): ${lastLine(result.output)}`);
}

async function uninstallChecks({ state, home, record }: Context): Promise<void> {
  const stateHome = process.env.XDG_STATE_HOME || join(home, ".local/state"), reasons = new Map<CheckStage, string>();
  const found = (stage: CheckStage, check: () => Promise<string[]>) => async () => {
    try { const lines = await check(); reasons.set(stage, lines.join("; ")); return lines; }
    catch (error) { reasons.set(stage, `check could not run: ${error instanceof Error ? error.message : String(error)}`); throw error; }
  };
  await runUninstallChecks({
    "nothing-running": found("nothing-running", async () => {
      if (!state.runningBefore) throw new Error("Pre-install running baseline is missing");
      return (await macRunning(home, checked)).filter(line => !state.runningBefore!.includes(line));
    }),
    "keys-removed": found("keys-removed", async () => {
      if (!state.keysBefore) throw new Error("Pre-install key baseline is missing");
      const left = [...await existingPaths(cairnKeyPaths(stateHome, home, state.nodeId)), ...keychainLabels(await checked("/usr/bin/security", ["dump-keychain"]))];
      return unnamedKeys(left, state.keysBefore, state.uninstallOutput ?? "");
    }),
    "owned-files-unchanged": found("owned-files-unchanged", async () => {
      if (!state.planted) throw new Error("Pre-install file record is missing");
      return changedOwnedFiles(state.planted);
    }),
  }, {}, (check, passed) => record(check, passed ? "passed" : "failed", reasons.get(check)));
}

const STAGE_BODIES: Record<DriverStage, (context: Context) => Promise<void>> = {
  fetch: async context => {
    context.state.bootstrap = await fetchPublished("bootstrap", context.selected, context.work, followRedirects());
    context.state.cli = await publishedCli(context.selected, context.work, (program, args) => run(program, args, { timeout: 120_000 }), followRedirects());
  },
  "installer-refusal": async context => {
    const result = await run("cmd.exe", ["/d", "/c", "install.cmd", "--ref", context.selected.build, "--downloads", context.selected.downloads], { cwd: bundle(context), timeout: 300_000 });
    if (!refusedElevated(result)) throw new Error(`install.cmd did not refuse the elevated session (exit ${result.code}): ${lastLine(result.output)}`);
  },
  install: async context => {
    ran("install.sh", await run("/bin/sh", ["install.sh", "--cli-only", "--ref", context.selected.build, "--downloads", context.selected.downloads], { cwd: bundle(context) }));
    await launcherVersion(context.launcher, context.selected.build);
  },
  setup,
  "health-local": context => localHealth(context.state, context.home, process.getuid?.() ?? -1),
  "product-uninstall": productUninstall,
  checks: uninstallChecks,
};

async function plant(platform: InstallPlatform, build: string, work: string, receipts: string, home: string): Promise<State> {
  const machine = hostedMachine(process.env, platform, build);
  await writeReceiptFile(receipts, "machine.json", machine);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `machine=${JSON.stringify(machine)}\n`);
  const state: State = { machine, nodeId: NODE_ID, installStarted: false, outcomes: {} };
  if (platform === "windows") return state;
  const errors: string[] = [];
  const baseline = async (name: string, read: () => Promise<void>) => { await read().catch((error: unknown) => { errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`); }); };
  await baseline("owned files", async () => { state.planted = await plantOwnedFiles(home, machine.run, join(home, ".zprofile")); });
  await baseline("running", async () => { state.runningBefore = await macRunning(home, checked); });
  await baseline("keys", async () => {
    state.keysBefore = [...await existingPaths(cairnKeyPaths(process.env.XDG_STATE_HOME || join(home, ".local/state"), home, NODE_ID)),
      ...keychainLabels(await checked("/usr/bin/security", ["dump-keychain"]))];
  });
  if (errors.length > 0) console.error(`Baseline incomplete: ${errors.join("; ")}`);
  return state;
}

async function runStage(platform: InstallPlatform, stage: DriverStage, context: Context, save: () => Promise<void>): Promise<void> {
  const { state, record } = context, named: readonly HostedStage[] = stage === "checks" ? CHECKS : [stage];
  const decision = stageDecision(platform, stage, state);
  if (!decision.run) { for (const name of named) await record(name, "not tested", decision.reason); return; }
  // Saved before the installer runs, so a step killed mid-install still leads to uninstall and its checks.
  if (stage === "install") { state.installStarted = true; await save(); }
  try {
    await STAGE_BODIES[stage](context);
    if (stage !== "checks") await record(stage, "passed");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    for (const name of named) if (state.outcomes[name] === undefined || stage !== "checks") await record(name, "failed", reason);
    throw error;
  }
}

async function main(platform: InstallPlatform, stages: string[]): Promise<void> {
  const home = homedir(), work = join(process.env.RUNNER_TEMP ?? home, "install-hosted"), receipts = join(work, "receipts"), statePath = join(work, "state.json");
  await mkdir(work, { recursive: true, mode: 0o700 });
  for (const stage of stages) {
    if (stage === "plant") { await writeFile(statePath, JSON.stringify(await plant(platform, process.env.HOSTED_BUILD ?? "", work, receipts, home)), { mode: 0o600 }); continue; }
    const state = JSON.parse(await readFile(statePath, "utf8")) as State, save = () => writeFile(statePath, JSON.stringify(state), { mode: 0o600 });
    const record = async (name: HostedStage, outcome: HostedOutcome, reason?: string) => {
      state.outcomes[name] = outcome;
      await writeInstallJson(receipts, `${name}.json`, { ...state.machine, stage: name, outcome, ...(reason ? { reason: oneLine(reason) } : {}) });
      console.log(`${name}: ${outcome}${reason ? ` (${oneLine(reason)})` : ""}`);
    };
    try {
      if (stage === "gui-probe") {
        state.guiDomain = (await run("/bin/launchctl", ["print", `gui/${process.getuid?.() ?? -1}`], { timeout: 60_000 })).code === 0;
        console.log(`gui domain: ${state.guiDomain ? "present" : "absent"}`);
      } else if (DRIVER_STAGES.some(name => name === stage)) {
        await runStage(platform, stage as DriverStage, { state, selected: { build: state.machine.build, downloads: DOWNLOADS }, work, home, launcher: join(home, ".local/bin/cairn"), record }, save);
      } else throw new Error(`Unknown stage: ${stage}`);
    } finally { await save(); }
  }
}

if (isEntry(import.meta.url, "install-hosted")) {
  const [platform, ...stages] = process.argv.slice(2);
  if ((platform !== "macos" && platform !== "windows") || stages.length === 0) throw new Error("Usage: install-hosted.mts <macos|windows> <stage>...");
  await main(platform, stages);
}
