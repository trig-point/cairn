import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import filesystem from "node:fs/promises";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import pathModule from "node:path";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULT_INSTALL_SIDECAR_PORT, LEGACY_SNAPSHOT_PRODUCER_LABEL, SNAPSHOT_PRODUCER_LABEL } from "@cairn/contract/install-config";
import { darwinOwnerAlive, darwinProcessGone, qualifyDarwinConnector, verifyDarwinHerdrOwner, type DarwinConnectorInspectionOptions } from "../src/darwin-connector-qualification.ts";
import { selectLaunchdLine } from "../src/darwin-launchd-reading.ts";
import { processExited } from "../src/launchd.ts";
import { verifyOwnedDefinitions } from "../src/antigravity-service.ts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { plutilLayout } from "./support/connector-plists.mts";
import {
  connectorAgentKinds,
  createLaunchdServiceManager,
  launchdDaemonRestartInvocation,
  launchdPathStillServes,
  launchdPriorAgents,
  launchdServiceEnvironment,
  readLaunchdPlist,
  priorPathLookups,
  resolveServiceAgentCli,
  validAntigravityPaths,
  type ConnectorSnapshot,
  type ServiceDefinition,
  type AgentCliLookup,
  type AgentCliResolver,
  type LaunchdServiceOptions,
  type ServiceSpec,
  type ToolRun,
} from "../src/index.ts";
import { runToolProcess } from "../src/launchd.ts";
import { launchdStart, readInstalledStart } from "../src/launchd-start.ts";

const LABEL = "test.cairn.host-service";
const USER_ID = 501;

type FakeJob = { path: string; pid?: number | undefined; pathVariable?: string | undefined; program?: string | undefined; username?: string | undefined; runs: number };

type FakeLaunchd = {
  loaded: Set<string>;
  calls: string[][];
  failBootstrapFor: Set<string>;
  /** Job texts whose process ends as soon as launchd starts it. */
  endsAtOnce: Set<string>;
  endProcess: (pid: number) => void;
  lintFails: boolean;
  bootoutIgnored: boolean;
  afterBootout?: (() => Promise<void>) | undefined;
  runTool: (executable: string, argumentList: readonly string[]) => Promise<ToolRun>;
};

function scopedJob(path: string, pid: number, definition: string): FakeJob {
  const plist = readLaunchdPlist(definition);
  const environment = plist?.get("EnvironmentVariables");
  const pathVariable = environment?.kind === "dict" ? environment.entries.get("PATH") : undefined;
  const words = plist?.get("ProgramArguments");
  const program = words?.kind === "array" ? words.items[0] : undefined;
  const username = plist?.get("UserName");
  return { path, pid, runs: 1, pathVariable: pathVariable?.kind === "string" ? pathVariable.value : undefined,
    program: program?.kind === "string" ? program.value : undefined, username: username?.kind === "string" ? username.value : undefined };
}

/** The whole job behind a service file, read the way launchd's next start would reach it. */
function jobBehind(path: string): string {
  const text = readFileSync(path, "utf8");
  const program = scopedJob(path, 0, text).program;
  return program !== undefined && dirname(program).endsWith("/current") ? readFileSync(join(dirname(program), "service.plist"), "utf8") : text;
}

/** What `launchctl print` gave for a running connector on macOS 26.6.2; only the values in angle brackets are the fake's. */
const MACOS_PRINT = `<target> = {
	active count = 1
	path = <path>
	type = LaunchDaemon
	state = running

	program = <program>
	default environment = {
		PATH => /usr/bin:/bin:/usr/sbin:/sbin
	}

	environment = {
		OSLogRateLimit => 64
		PATH => <PATH>
	}

	domain = system
	username = <username>
	group = staff

	minimum runtime = 10
	exit timeout = 5
	runs = <runs>
	pid = <pid>
	immediate reason = inefficient
	last exit code = 1

	resource coalition = {
		ID = 1110
		type = resource
		state = active
		active count = 1
		name = cairn.connector
	}

	spawn type = daemon (3)
}
`;

function scopedJobReading(target: string, job: FakeJob): string {
  const values = new Map(Object.entries({ target, path: job.path, program: job.program, PATH: job.pathVariable, username: job.username, runs: job.runs, pid: job.pid }));
  return MACOS_PRINT.replace("state = running", job.pid === undefined ? "state = spawn scheduled" : "state = running").split("\n")
    .filter(line => ![...values].some(([key, value]) => value === undefined && line.includes(`<${key}>`)))
    .map(line => line.replace(/<(\w+)>/u, (_match, key: string) => String(values.get(key)))).join("\n");
}

function fakeLaunchdPrint(target: string | undefined, loaded: Set<string>, jobs: Map<string, FakeJob> | undefined, missingGui: ToolRun | undefined): ToolRun {
  const missing = { exitCode: 113, stdout: "", stderr: "Could not find service" };
  if (jobs === undefined) {
    const label = target?.split("/").at(-1) ?? "";
    return loaded.has(label) ? { exitCode: 0, stderr: "", stdout: "job = {\n\tpath = /fixture.plist\n\tstate = waiting\n}\n" } : missing;
  }
  if (missingGui !== undefined && target?.startsWith("gui/")) return missingGui;
  const job = jobs.get(String(target));
  return job === undefined ? missing : { exitCode: 0, stderr: "", stdout: scopedJobReading(String(target), job) };
}

const ok = (stdout = ""): ToolRun => ({ exitCode: 0, stdout, stderr: "" });

function fakeLaunchd(scopedJobs?: Map<string, FakeJob>, missingGui?: ToolRun): FakeLaunchd {
  let nextPid = 123;
  const startAgain = (job: FakeJob) => {
    job.runs += 1;
    job.pid = state.endsAtOnce.has(jobBehind(job.path)) ? undefined : nextPid++;
  };
  const state: FakeLaunchd = {
    loaded: new Set(),
    calls: [],
    failBootstrapFor: new Set(),
    endsAtOnce: new Set(),
    endProcess(pid) {
      const job = [...scopedJobs?.values() ?? []].find(candidate => candidate.pid === pid);
      if (job !== undefined) startAgain(job);
    },
    lintFails: false,
    bootoutIgnored: false,
    async runTool(executable, argumentList) {
      state.calls.push([executable, ...argumentList]);
      const [verb, operand, definitionPath] = argumentList;
      if (executable.endsWith("plutil")) {
        if (verb === "-convert") {
          const plist = await readFile(argumentList.at(-1)!, "utf8");
          return ok(JSON.stringify({ KeepAlive: plist.includes("<key>KeepAlive</key><true/>") }));
        }
        return state.lintFails ? { exitCode: 1, stdout: `${String(operand)}: Encountered unknown tag`, stderr: "" } : ok(`${String(operand)}: OK`);
      }
      if (basename(executable) === "cairn-connector" || basename(executable) === "cairn-herdr") return checkedStart(executable);
      if (executable === "/bin/ps") return fakeProcess(argumentList.at(-1), scopedJobs);
      if (verb === "print") {
        const reading = fakeLaunchdPrint(operand, state.loaded, scopedJobs, missingGui);
        const waiting = scopedJobs?.get(String(operand));
        if (waiting !== undefined && waiting.pid === undefined) startAgain(waiting);
        return reading;
      }
      if (verb === "bootout") {
        scopedJobs?.delete(String(operand));
        if (!state.bootoutIgnored) state.loaded.delete(String(operand).split("/").at(-1) ?? "");
        await state.afterBootout?.();
        return ok();
      }
      if (verb === "bootstrap") {
        const definition = await readFile(String(definitionPath), "utf8");
        const label = /<key>Label<\/key><string>([^<]+)<\/string>/u.exec(definition)?.[1] ?? "";
        if (state.failBootstrapFor.has(definition) || state.failBootstrapFor.has(jobBehind(String(definitionPath)))) return { exitCode: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
        state.loaded.add(label);
        const job = scopedJob(String(definitionPath), nextPid++, definition);
        scopedJobs?.set(`${operand}/${label}`, { ...job, pid: state.endsAtOnce.has(jobBehind(String(definitionPath))) ? undefined : job.pid });
        return ok();
      }
      throw new Error(`unexpected tool call ${executable} ${argumentList.join(" ")}`);
    },
  };
  return state;
}

async function checkedStart(program: string): Promise<ToolRun> {
  const words = readLaunchdPlist(await readFile(join(dirname(program), "service.plist"), "utf8"))?.get("ProgramArguments");
  return ok(words?.kind === "array" ? words.items.map(word => word.kind === "string" ? `${word.value}\0` : "").join("") : "");
}

function fakeProcess(pid: string | undefined, jobs: Map<string, FakeJob> | undefined): ToolRun {
  const running = [...jobs?.values() ?? []].some(job => String(job.pid) === pid);
  return running ? ok(`  ${USER_ID} Sat Dec 26 23:00:00 2026\n`) : { exitCode: 1, stdout: "", stderr: "" };
}

const NOBODY_SIGNED_IN = { exitCode: 112, stdout: "", stderr: "Could not find domain for user gui: 70" };
/** What macOS 26.6.2 printed after a restart, before anyone signed in. */
const NOBODY_SIGNED_IN_SINCE_RESTART = { exitCode: 125, stdout: "", stderr: "Could not print domain: 125: Domain does not support specified action\n" };

async function bootServices(context: TestContext, missingGui?: ToolRun) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-boot-services-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const agentsDirectory = join(root, "LaunchAgents");
  const directory = join(root, "LaunchDaemons");
  await mkdir(directory);
  const jobs = new Map<string, FakeJob>();
  const launchd = fakeLaunchd(jobs, missingGui);
  let authorized = true;
  const sudoCalls: string[][] = [];
  const runTool = async (program: string, args: readonly string[], _signal?: AbortSignal, input?: string): Promise<ToolRun> => {
    if (program === "/usr/bin/id") return { exitCode: 0, stdout: "staff\n", stderr: "" };
    if (program !== "/usr/bin/sudo") return launchd.runTool(program, args);
    sudoCalls.push([...args]);
    if (!authorized) return { exitCode: 1, stdout: "", stderr: "sudo: a password is required" };
    const [, command, ...operands] = args;
    switch (command) {
      case "-v": break;
      case "/usr/bin/install": assert.equal(operands.at(-2), "/dev/null"); await writeFile(operands.at(-1)!, ""); break;
      case "/usr/bin/tee": assert.ok(input); await writeFile(operands.at(-1)!, input); break;
      case "/bin/mv": await rename(operands.at(-2)!, operands.at(-1)!); break;
      case "/bin/ln": await link(operands.at(-2)!, operands.at(-1)!); break;
      case "/bin/rm": await rm(operands.at(-1)!, { force: true }); break;
      default: return launchd.runTool(command!, operands);
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  let clock = 0;
  const options = { platform: "darwin" as const, userId: USER_ID, agentsDirectory, runTool, endProcess: launchd.endProcess,
    now: () => clock, pauseBetweenChecks: () => { clock += 1_000; return Promise.resolve(); }, probeProcess: (pid: number) => {
    if (![...jobs.values()].some(job => job.pid === pid)) throw Object.assign(new Error("Process exited"), { code: "ESRCH" });
    return true;
  } };
  const bootOptions = (machine = false) => ({ ...options, boot: { ...(machine ? { start: "machine" as const } : {}), directory,
    labels: ["cairn.connector", "cairn.herdr"], account: { username: "operator", homedir: root } } });
  const manager = (machine = false) => createLaunchdServiceManager(bootOptions(machine));
  /** Puts back the form Cairn wrote before start folders: the whole job in the service file. */
  const oldForm = async (path: string, key: string) => {
    const text = jobBehind(path);
    await writeFile(path, text, { mode: 0o600 });
    await rm(join(root, ".local", "state", "cairn", "services", basename(path, ".plist")), { recursive: true });
    jobs.set(key, { ...scopedJob(path, jobs.get(key)!.pid!, text) });
    return text;
  };
  const job = (label: string) => spec({ target: { kind: "launchd", label }, environment: { HOME: root }, agentCommands: [], logPath: join(root, "logs", `${label}.log`) });
  return { root, oldForm, manager, bootOptions, agents: createLaunchdServiceManager(options), job, jobs, directory, agentsDirectory, launchd, sudoCalls, denySudo: () => { authorized = false; }, allowSudo: () => { authorized = true; } };
}

void test("boot services publish user-scoped daemon plists and load them in system", { skip: process.platform === "win32" }, async context => {
  const { manager, job, jobs, directory } = await bootServices(context, NOBODY_SIGNED_IN);
  const install = manager(true);
  for (const label of ["cairn.connector", "cairn.herdr"]) {
    const service = job(label);
    assert.equal((await install.register(service)).outcome, "registered");
    const path = join(directory, `${label}.plist`);
    const plist = readLaunchdPlist(jobBehind(path));
    assert.deepEqual(plist?.get("UserName"), { kind: "string", value: "operator" });
    assert.deepEqual(plist?.get("GroupName"), { kind: "string", value: "staff" });
    assert.deepEqual(plist?.get("RunAtLoad"), { kind: "boolean", value: true });
    assert.deepEqual(plist?.get("KeepAlive"), { kind: "boolean", value: true });
    const argumentsList = plist?.get("ProgramArguments");
    assert.equal(argumentsList?.kind, "array");
    assert.deepEqual(argumentsList.items.slice(8), [service.logPath, "", service.program, ...service.arguments].map((value) => ({ kind: "string", value })));
    assert.equal(plist?.has("StandardOutPath"), false);
    assert.equal(plist?.has("StandardErrorPath"), false);
    const environment = plist?.get("EnvironmentVariables");
    assert.equal(environment?.kind, "dict");
    assert.deepEqual(Object.fromEntries(environment.entries), {
      HOME: { kind: "string", value: service.environment.HOME }, USER: { kind: "string", value: "operator" },
      PATH: { kind: "string", value: "/opt/node-install/bin:/usr/bin:/bin:/usr/sbin:/sbin" },
    });
    assert.equal(jobs.get(`system/${label}`)?.path, path);
    assert.equal(jobs.has(`gui/${USER_ID}/${label}`), false);
  }
});

void test("boot service upgrade, inspection and removal use the installed domain", { skip: process.platform === "win32" }, async context => {
  const { manager, bootOptions, job, jobs, launchd, directory } = await bootServices(context);
  const connector = job("cairn.connector");
  const herdr = job("cairn.herdr");
  assert.equal((await manager(true).register(connector)).outcome, "registered");
  assert.equal((await manager(true).register(herdr)).outcome, "registered");
  const upgrade = manager();
  const previous = await upgrade.inspect(connector.target);
  const originalHerdr = await upgrade.inspect(herdr.target);
  assert.equal(previous.status, "present");
  assert.equal(originalHerdr.status, "present");
  const changed = { ...connector, arguments: [...connector.arguments, "--changed"] };
  assert.equal((await upgrade.replace(changed, undefined, { expectedDefinitions: previous.definitions })).outcome, "replaced");
  assert.equal((await upgrade.replace(herdr, undefined, { expectedDefinitions: originalHerdr.definitions })).outcome, "refused");
  assert.deepEqual(await upgrade.inspect(herdr.target), originalHerdr);
  assert.deepEqual(launchd.calls.filter(([, verb]) => verb === "bootout"), []);
  assert.equal((await upgrade.replace(herdr, undefined, { expectedDefinitions: originalHerdr.definitions }, undefined, true)).outcome, "replaced");
  for (const service of [connector, herdr]) {
    const installed = await upgrade.inspect(service.target);
    assert.equal(installed.status, "present");
    assert.equal(installed.running, true);
    assert.equal((await upgrade.remove(service.target, installed.definitions)).outcome, "removed");
    assert.equal((await upgrade.inspect(service.target)).status, "absent");
    assert.equal(existsSync(join(directory, `${installed.name}.plist`)), false);
  }
  assert.equal(jobs.size, 0);
  assert.equal(await launchdDaemonRestartInvocation(previous.name, bootOptions()), undefined);
});

void test("restarting a daemon ends the account's own process without sudo", { skip: process.platform === "win32" }, async context => {
  const { manager, bootOptions, job, jobs, sudoCalls, denySudo } = await bootServices(context);
  assert.equal((await manager(true).register(job("cairn.connector"))).outcome, "registered");
  sudoCalls.length = 0;
  denySudo();
  assert.deepEqual(await launchdDaemonRestartInvocation("cairn.connector", bootOptions()), {
    executable: "/bin/kill", arguments: ["-TERM", String(jobs.get("system/cairn.connector")!.pid)],
  });
  assert.deepEqual(sudoCalls, []);
  await assert.rejects(launchdDaemonRestartInvocation("cairn.connector", { ...bootOptions(), userId: USER_ID + 1 }), /belongs to another account/u);
  const { runTool } = bootOptions();
  await assert.rejects(launchdDaemonRestartInvocation("cairn.connector", { ...bootOptions(),
    runTool: (program, args) => program === "/bin/ps" ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "" }) : runTool(program, args) }), /Could not read process \d+ of cairn\.connector/u);
});

const bothKinds = [["LaunchAgent", `gui/${USER_ID}/cairn.connector`], ["LaunchDaemon", "system/cairn.connector"]] as const;

/** A second build of the same service: another Node, release, folder, agent kinds and PATH. */
function nextBuild(service: ServiceSpec): ServiceSpec {
  return { ...service, program: "/opt/node-next/bin/node", arguments: ["/opt/cairn-next/packages/connector/dist/bin.js"], workingDirectory: "/opt/cairn-next",
    environment: { ...service.environment, CAIRN_INSTALLED_AGENT_KINDS: "claude" } };
}

async function installedConnector(context: TestContext, machine: boolean, missingGui?: ToolRun) {
  const services = await bootServices(context, missingGui);
  const connector = services.job("cairn.connector");
  assert.equal((await services.manager(machine).register(connector)).outcome, "registered");
  services.denySudo();
  const manager = services.manager();
  const prior = await manager.inspect(connector.target);
  assert.ok(prior.status === "present");
  const update = (service: ServiceSpec) => manager.replace(service, undefined, { expectedDefinitions: prior.definitions });
  return { ...services, connector, manager, prior, path: prior.definitions[0]!.path, update };
}

for (const [kind, key] of bothKinds) {
  void test(`a ${kind} update keeps the service file and needs no sudo`, { skip: process.platform === "win32" }, async context => {
    const { jobs, launchd, connector, manager, path, update } = await installedConnector(context, kind === "LaunchDaemon");
    const file = await readFile(path, "utf8");
    assert.ok(file.includes("/services/cairn.connector/current/cairn-connector</string>"));
    const before = jobs.get(key)!.pid;
    launchd.calls.length = 0;
    const next = nextBuild(connector);
    const planned = await manager.render(next);
    assert.ok(planned.status === "rendered");
    assert.equal(await manager.preflight?.(next.target, planned.definitions, "replace"), undefined);
    const result = await update(next);
    assert.equal(result.outcome, "replaced", JSON.stringify(result));
    assert.equal(await readFile(path, "utf8"), file);
    assert.notEqual(jobs.get(key)!.pid, before);
    assert.ok(jobBehind(path).includes("/opt/cairn-next/packages/connector/dist/bin.js"));
    const now = await manager.inspect(next.target);
    assert.ok(now.status === "present" && now.running && now.loadedProgram === "/opt/node-next/bin/node");
    assert.deepEqual(now.definitions, planned.definitions);
    assert.deepEqual(launchd.calls.filter(([, verb]) => ["bootout", "bootstrap", "kickstart"].includes(verb!)), []);
  });

  void test(`a ${kind} release that ends at once gives way to the previous one`, { skip: process.platform === "win32" }, async context => {
    const { jobs, launchd, connector, manager, prior, path, update } = await installedConnector(context, kind === "LaunchDaemon");
    const next = nextBuild(connector);
    const planned = await manager.render(next);
    assert.ok(planned.status === "rendered");
    launchd.endsAtOnce.add(planned.definitions[0]!.text);
    const result = await update(next);
    assert.ok(result.outcome === "failed" && result.previousJob === "restored", JSON.stringify(result));
    assert.match(result.message, /ended right after it started; the previous release runs again/u);
    assert.equal(jobBehind(path), prior.definitions[0]!.text);
    const now = await manager.inspect(next.target);
    assert.ok(now.status === "present" && now.running);
    assert.equal(jobs.get(key)!.pid, now.pid);
  });
}

for (const [kind, key] of bothKinds) {
  void test(`a ${kind} whose start folder is gone is repaired by a rerun`, { skip: process.platform === "win32" }, async context => {
    const { root, jobs, connector, manager, path, launchd, bootOptions, allowSudo } = await installedConnector(context, kind === "LaunchDaemon");
    const file = await readFile(path, "utf8");
    await rm(join(root, ".local", "state", "cairn", "services"), { recursive: true });
    const broken = await manager.inspect(connector.target);
    assert.ok(broken.status === "present" && broken.running, JSON.stringify(broken));
    const next = nextBuild(connector);
    const rerun = () => manager.replace(next, undefined, { expectedDefinitions: broken.definitions });
    if (kind === "LaunchDaemon") {
      launchd.calls.length = 0;
      const refused = await rerun();
      assert.ok(refused.outcome === "refused" && "message" in refused && refused.message === "Run sudo -v in this terminal, then run the update again.", JSON.stringify(refused));
      assert.deepEqual(launchd.calls.filter(([, verb]) => verb === "bootout"), []);
      await assert.rejects(launchdDaemonRestartInvocation("cairn.connector", bootOptions()), /start program of cairn\.connector is gone/u);
      allowSudo();
    }
    const result = await rerun();
    assert.equal(result.outcome, "replaced", JSON.stringify(result));
    assert.equal(await readFile(path, "utf8"), file);
    assert.ok(jobBehind(path).includes("/opt/cairn-next/packages/connector/dist/bin.js"));
    assert.ok(jobs.get(key)?.pid !== undefined);
  });

  void test(`a ${kind} whose start folder is gone can be removed`, { skip: process.platform === "win32" }, async context => {
    const { root, jobs, connector, manager, path, allowSudo } = await installedConnector(context, kind === "LaunchDaemon");
    const services = join(root, ".local", "state", "cairn", "services");
    await rm(join(services, "cairn.connector", "current"));
    const broken = await manager.inspect(connector.target);
    assert.ok(broken.status === "present", JSON.stringify(broken));
    allowSudo();
    const result = await manager.remove(connector.target, broken.definitions);
    assert.equal(result.outcome, "removed", JSON.stringify(result));
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(join(services, "cairn.connector")), false);
    assert.equal(jobs.has(key), false);
  });
}

void test("a daemon that lost only its current link is updated without a password", { skip: process.platform === "win32" }, async context => {
  const { root, connector, manager, path, update } = await installedConnector(context, true);
  assert.equal((await update(connector)).outcome, "replaced");
  await rm(join(root, ".local", "state", "cairn", "services", "cairn.connector", "current"));
  const file = await readFile(path, "utf8");
  assert.notEqual(await readInstalledStart(file, "cairn.connector"), undefined);
  const next = nextBuild(connector);
  const [live, planned] = [await manager.inspect(connector.target), await manager.render(next)];
  assert.ok(live.status === "present" && planned.status === "rendered");
  assert.equal(await manager.preflight?.(next.target, planned.definitions, "replace"), undefined);
  const result = await manager.replace(next, undefined, { expectedDefinitions: live.definitions });
  assert.equal(result.outcome, "replaced", JSON.stringify(result));
  assert.equal(await readFile(path, "utf8"), file);
  assert.ok(jobBehind(path).includes("/opt/cairn-next"));
});

void test("starting Herdr puts its missing start folder back and leaves its process alone", { skip: process.platform === "win32" }, async context => {
  const { root, manager, job, jobs, launchd } = await bootServices(context);
  const herdr = job("cairn.herdr");
  assert.equal((await manager().register(herdr)).outcome, "registered");
  const recorded = await manager().inspect(herdr.target);
  assert.ok(recorded.status === "present");
  const { pid } = jobs.get(`gui/${USER_ID}/cairn.herdr`)!;
  await rm(join(root, ".local", "state", "cairn", "services"), { recursive: true });
  launchd.calls.length = 0;
  const started = await manager().start(herdr.target, recorded.definitions);
  assert.ok(started.outcome === "started" && started.alreadyRunning === true, JSON.stringify(started));
  assert.deepEqual(await manager().inspect(herdr.target), recorded);
  assert.equal(jobs.get(`gui/${USER_ID}/cairn.herdr`)?.pid, pid);
  assert.deepEqual(launchd.calls.filter(([, verb]) => ["bootout", "bootstrap", "kickstart"].includes(verb!)), []);
});

void test("a system service file that does not name the Cairn account is never built", { skip: process.platform === "win32" }, () => {
  const job = (user: string) => `<plist version="1.0"><dict><key>Label</key><string>cairn.connector</string>${user}<key>EnvironmentVariables</key><dict><key>HOME</key><string>/fixture</string></dict></dict></plist>`;
  for (const user of ["", "<key>UserName</key><string>root</string>"]) {
    assert.throws(() => launchdStart("cairn.connector", job(user), "operator"), /must name the Cairn account/u);
  }
  assert.ok(launchdStart("cairn.connector", job("<key>UserName</key><string>operator</string>"), "operator").file.includes("<key>UserName</key><string>operator</string>"));
});

/** An update killed at one spot: it reaches the spot and never comes back. */
const KILLED = {
  "between the link and the signal": (_job: () => string, reached: () => boolean) => ({ ps: reached }),
  "in the first ten seconds, then the Mac restarts": (job: () => string, reached: () => boolean) => ({ pause: () => job().includes("/opt/cairn-next") && reached() }),
};

for (const [kind, key] of bothKinds) {
  for (const oldForm of [false, true]) for (const [spot, hang] of Object.entries(KILLED)) {
    if (oldForm && spot === "between the link and the signal") continue;
    void test(`a ${kind} update from the ${oldForm ? "old" : "new"} form killed ${spot} keeps the way back`, { skip: process.platform === "win32" }, async context => {
      const services = await installedConnector(context, kind === "LaunchDaemon");
      const { connector, jobs, launchd, path, bootOptions, manager, allowSudo } = services;
      allowSudo();
      const first = oldForm ? await services.oldForm(path, key) : jobBehind(path);
      const options = bootOptions();
      const replaceWith = async (service: ServiceSpec, changes = {}) => {
        const live = await manager.inspect(service.target);
        assert.ok(live.status === "present", JSON.stringify(live));
        return createLaunchdServiceManager({ ...options, ...changes }).replace(service, undefined, { expectedDefinitions: live.definitions });
      };
      await new Promise<void>((settle, reject) => {
        const never = new Promise<never>(() => undefined);
        const { ps, pause } = { ps: undefined, pause: undefined, ...hang(() => jobBehind(path), () => { settle(); return true; }) };
        replaceWith(nextBuild(connector), {
          runTool: (...call: Parameters<typeof options.runTool>) => call[0] === "/bin/ps" && ps?.() === true ? never : options.runTool(...call),
          pauseBetweenChecks: () => pause?.() === true ? never : options.pauseBetweenChecks(),
        }).then(result => { reject(new Error(`ended before it was killed: ${JSON.stringify(result)}`)); }, reject);
      });
      assert.ok(jobBehind(path).includes("/opt/cairn-next"));
      if (spot.endsWith("restarts")) launchd.endProcess(jobs.get(key)!.pid!);
      const bad = { ...nextBuild(connector), arguments: ["/opt/cairn-bad/bin.js"] };
      const planned = await manager.render(bad);
      assert.ok(planned.status === "rendered");
      launchd.endsAtOnce.add(planned.definitions[0]!.text);
      const failed = await replaceWith(bad);
      assert.ok(failed.outcome === "failed" && failed.previousJob === "restored", JSON.stringify(failed));
      assert.equal(jobBehind(path), first);
      assert.ok(jobs.get(key)?.pid !== undefined);
      assert.equal((await replaceWith(nextBuild(connector))).outcome, "replaced");
      assert.ok(jobBehind(path).includes("/opt/cairn-next"));
    });
  }

  void test(`an old ${kind} whose change-over ends at once runs its old job again`, { skip: process.platform === "win32" }, async context => {
    const { connector, jobs, launchd, path, manager, oldForm, allowSudo } = await installedConnector(context, kind === "LaunchDaemon");
    allowSudo();
    const old = await oldForm(path, key);
    const planned = await manager.render(nextBuild(connector));
    assert.ok(planned.status === "rendered");
    launchd.endsAtOnce.add(planned.definitions[0]!.text);
    const result = await manager.replace(nextBuild(connector), undefined, { expectedDefinitions: [{ path, text: old }] });
    assert.ok(result.outcome === "failed" && result.previousJob === "restored" && result.message.includes("ended right after it started"), JSON.stringify(result));
    assert.equal(await readFile(path, "utf8"), old);
    assert.ok(jobs.get(key)?.pid !== undefined);
  });
}

void test("a release has to run for ten seconds, and one that is still being started has not ended", { skip: process.platform === "win32" }, async context => {
  for (const [endsAfter, outcome] of [[9, "failed"], [undefined, "replaced"]] as const) {
    const { bootOptions, connector, jobs, launchd, path, prior } = await installedConnector(context, true);
    const options = bootOptions();
    let checks = 0;
    let starting = true;
    const next = () => jobBehind(path).includes("/opt/cairn-next");
    const manager = createLaunchdServiceManager({ ...options, async runTool(program, args, signal, input) {
      const result = await options.runTool(program, args, signal, input);
      if (args[0] !== "print" || !next() || jobs.get("system/cairn.connector")?.runs !== 2 || !starting) return result;
      starting = false;
      return { ...result, stdout: result.stdout.replace("state = running", "state = xpcproxy") };
    }, pauseBetweenChecks() {
      if (next() && !starting) checks += 1;
      if (checks === endsAfter) launchd.endProcess(jobs.get("system/cairn.connector")!.pid!);
      return options.pauseBetweenChecks();
    } });
    const result = await manager.replace(nextBuild(connector), undefined, { expectedDefinitions: prior.definitions });
    assert.equal(starting, false);
    assert.equal(result.outcome, outcome, JSON.stringify(result));
  }
});

void test("a switch to starting with the machine that was killed between the two service files still has a way back", { skip: process.platform === "win32" }, async context => {
  const { agentsDirectory, manager, job, jobs, launchd, directory } = await bootServices(context);
  const connector = job("cairn.connector");
  assert.equal((await manager().register(connector)).outcome, "registered");
  const live = await manager().inspect(connector.target);
  assert.ok(live.status === "present");
  assert.equal((await manager().replace(connector, undefined, { expectedDefinitions: live.definitions })).outcome, "replaced");
  const first = jobBehind(join(agentsDirectory, "cairn.connector.plist"));
  await rm(join(agentsDirectory, "cairn.connector.plist"));
  jobs.clear();
  const planned = await manager(true).render(nextBuild(connector));
  assert.ok(planned.status === "rendered");
  launchd.endsAtOnce.add(planned.definitions[0]!.text);
  const result = await manager(true).register(nextBuild(connector));
  assert.ok(result.outcome === "failed" && result.previousJob === "restored", JSON.stringify(result));
  assert.equal(jobBehind(join(directory, "cairn.connector.plist")), first);
  assert.ok(jobs.get("system/cairn.connector")?.pid !== undefined);
});

void test("a waiting Herdr daemon is started again without a password", { skip: process.platform === "win32" }, async context => {
  const { manager, bootOptions, job, denySudo, sudoCalls } = await bootServices(context);
  const herdr = job("cairn.herdr");
  assert.equal((await manager(true).register(herdr)).outcome, "registered");
  const live = await manager().inspect(herdr.target);
  assert.ok(live.status === "present");
  const { definitions } = live;
  denySudo();
  sudoCalls.length = 0;
  const options = bootOptions();
  let waits = 5;
  const waiting = createLaunchdServiceManager({ ...options, async runTool(program, args, signal, input) {
    const result = await options.runTool(program, args, signal, input);
    return waits === 0 ? result : { ...result, stdout: result.stdout.replace("state = running", "state = spawn scheduled").replace(/\tpid = \d+\n/u, "") };
  }, pauseBetweenChecks: () => { waits -= 1; return options.pauseBetweenChecks(); } });
  assert.equal(await waiting.preflight?.(herdr.target, definitions, "start"), undefined);
  assert.equal((await waiting.start(herdr.target, definitions)).outcome, "started");
  assert.equal(waits, 0);
  assert.deepEqual(sudoCalls, []);
});

void test("without sudo the removal of a loaded daemon is refused before anything changes", { skip: process.platform === "win32" }, async context => {
  const { jobs, manager, path, prior } = await installedConnector(context, true);
  const { pid } = jobs.get("system/cairn.connector")!;
  const sentence = "Run sudo -v in this terminal, then run the command again.";
  assert.equal(await manager.preflight?.({ kind: "launchd", label: "cairn.connector" }, prior.definitions), sentence);
  const refused = await manager.remove({ kind: "launchd", label: "cairn.connector" }, prior.definitions);
  assert.ok(refused.outcome === "refused" && "message" in refused && refused.message === sentence, JSON.stringify(refused));
  assert.equal(jobs.get("system/cairn.connector")!.pid, pid);
  assert.equal(jobBehind(path), prior.definitions[0]!.text);
});

const UNREADABLE = { exitCode: 0, stdout: "system/cairn.connector = {\n\tstate", stderr: "" };

for (const [kind, key] of bothKinds) for (const form of ["linked", "old"] as const) for (const until of ["a moment", "the time is up"] as const) {
  void test(`a ${kind} in the ${form} form whose new job cannot be read until ${until} is never stopped for it`, { skip: process.platform === "win32" }, async context => {
    const services = await installedConnector(context, kind === "LaunchDaemon");
    const { connector, jobs, launchd, path, bootOptions, prior, allowSudo } = services;
    allowSudo();
    const first = form === "old" ? await services.oldForm(path, key) : prior.definitions[0]!.text;
    const options = bootOptions();
    const stopped: string[] = [];
    const isNext = () => jobBehind(path).includes("/opt/cairn-next") && jobs.has(key) && jobs.get(key)!.runs === (form === "old" ? 1 : 2);
    // The clock allows about ten readings, so forty outlast it.
    let unread = until === "a moment" ? 3 : 40;
    const manager = createLaunchdServiceManager({ ...options, endProcess(pid) { if (isNext()) stopped.push("signal"); launchd.endProcess(pid); }, async runTool(program, args, signal, input) {
      if (args.includes("bootout") && isNext()) stopped.push("bootout");
      if (args[0] === "print" && isNext() && unread > 0) { unread -= 1; return UNREADABLE; }
      return options.runTool(program, args, signal, input);
    } });
    const result = await manager.replace(nextBuild(connector), undefined, { expectedDefinitions: [{ path, text: first }] });
    assert.deepEqual(stopped, []);
    assert.ok(jobs.get(key)?.pid !== undefined);
    if (until === "a moment") {
      assert.equal(result.outcome, "replaced", JSON.stringify(result));
      return;
    }
    assert.ok(result.outcome === "failed" && result.previousJob === "lost", JSON.stringify(result));
    assert.match(result.message, /^Could not read cairn\.connector from launchd: .*; launchd starts the previous release next time$/u);
    assert.equal(jobBehind(path), first);
  });
}

void test("a switch to starting with the machine whose new job cannot be read leaves the daemon and its way back", { skip: process.platform === "win32" }, async context => {
  const { bootOptions, connector, jobs, launchd, directory, prior, allowSudo } = await installedConnector(context, false);
  allowSudo();
  const options = bootOptions(true);
  const path = join(directory, "cairn.connector.plist");
  const manager = createLaunchdServiceManager({ ...options, runTool: async (program, args, signal, input) =>
    args[0] === "print" && args[1]!.startsWith("system/") && jobs.has("system/cairn.connector") ? UNREADABLE : await options.runTool(program, args, signal, input) });
  launchd.calls.length = 0;
  const result = await manager.replace(nextBuild(connector), undefined, { expectedDefinitions: prior.definitions });
  assert.ok(result.outcome === "failed" && result.previousJob === "lost", JSON.stringify(result));
  assert.match(result.message, /^Could not read cairn\.connector from launchd: .*; launchd starts the previous release next time$/u);
  assert.deepEqual(launchd.calls.filter(([, verb]) => verb === "bootout").map(([, , target]) => target), [`gui/${USER_ID}/cairn.connector`]);
  assert.ok(jobs.get("system/cairn.connector")?.pid !== undefined);
  assert.equal(jobBehind(path), prior.definitions[0]!.text);
});

for (const [kind, key] of bothKinds) {
  void test(`a ${kind} whose environment reading is cut off is not stopped`, { skip: process.platform === "win32" }, async context => {
    const { connector, jobs, launchd, path, bootOptions, prior } = await installedConnector(context, kind === "LaunchDaemon");
    const options = bootOptions();
    let deadline = new AbortController();
    let seenAt: number | undefined;
    let proven = false;
    const ended: number[] = [];
    const manager = createLaunchdServiceManager({ ...options, deadline: () => { deadline = new AbortController(); return deadline.signal; },
      endProcess(pid) { ended.push(pid); launchd.endProcess(pid); },
      pauseBetweenChecks: () => deadline.signal.aborted ? Promise.reject(deadline.signal.reason as Error) : options.pauseBetweenChecks(),
      async runTool(program, args, signal, input) {
        if (args[0] !== "print" || jobs.get(key)!.runs !== 2) return options.runTool(program, args, signal, input);
        if (proven) {
          // What runToolProcess returns for a command its deadline killed.
          deadline.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
          return { exitCode: 1, stdout: "", stderr: "The operation was aborted" };
        }
        seenAt ??= options.now();
        proven = options.now() - seenAt >= 10_000;
        return options.runTool(program, args, signal, input);
      } });
    const old = jobs.get(key)!.pid;
    const result = await manager.replace(nextBuild(connector), undefined, { expectedDefinitions: prior.definitions });
    assert.equal(proven, true);
    assert.deepEqual(ended, [old]);
    assert.ok(result.outcome === "failed", JSON.stringify(result));
    assert.match(result.message, /^Could not read cairn\.connector from launchd: .*; launchd starts the previous release next time$/u);
    assert.equal(jobBehind(path), prior.definitions[0]!.text);
  });
}

void test("a first install and a removal that cannot read the job say so and delete nothing", { skip: process.platform === "win32" }, async context => {
  const { bootOptions, job, jobs, directory } = await bootServices(context);
  const options = bootOptions(true);
  let unread = false;
  const manager = createLaunchdServiceManager({ ...options, runTool: async (program, args, signal, input) => {
    if (args.includes("bootstrap")) unread = true;
    return args[0] === "print" && unread && args[1]!.startsWith("system/") ? UNREADABLE : await options.runTool(program, args, signal, input);
  } });
  const connector = job("cairn.connector");
  const installed = await manager.register(connector);
  assert.ok(installed.outcome === "failed" && /^Could not read cairn\.connector from launchd: .*; the job was left as it is$/u.test(installed.message), JSON.stringify(installed));
  const removed = await createLaunchdServiceManager({ platform: "darwin", userId: USER_ID, now: options.now, pauseBetweenChecks: options.pauseBetweenChecks, agentsDirectory: directory, runTool: (program, args) =>
    args[0] === "print" ? Promise.resolve({ exitCode: 5, stdout: "", stderr: "Input/output error" }) : options.runTool(program, args) }).remove(connector.target);
  assert.ok(removed.outcome === "failed" && removed.message.startsWith("Could not read cairn.connector from launchd"), JSON.stringify(removed));
  assert.equal(jobs.size, 1);
  assert.ok(existsSync(join(directory, "cairn.connector.plist")));
});

void test("a failed update says only what was seen of the previous release", { skip: process.platform === "win32" }, async context => {
  for (const [cause, expected] of [
    ["the old process ignores the signal", /^Process \d+ of cairn\.connector did not end; could not confirm that the previous release runs: Process \d+ of cairn\.connector did not end$/u],
    ["the signal fails", /^kill EPERM; the previous release was not stopped$/u],
  ] as const) {
    const { bootOptions, connector, jobs, path, prior } = await installedConnector(context, true);
    const { pid } = jobs.get("system/cairn.connector")!;
    const manager = createLaunchdServiceManager({ ...bootOptions(), endProcess() { if (cause === "the signal fails") throw Object.assign(new Error("kill EPERM"), { code: "EPERM" }); } });
    const result = await manager.replace(nextBuild(connector), undefined, { expectedDefinitions: prior.definitions });
    assert.ok(result.outcome === "failed", JSON.stringify(result));
    assert.match(result.message, expected);
    assert.match(result.previousRelease ?? "", /^(?:could not confirm that the previous release runs|the previous release was not stopped)$/u);
    assert.equal(jobBehind(path), prior.definitions[0]!.text);
    assert.equal(jobs.get("system/cairn.connector")!.pid, pid);
  }
});

void test("an old daemon changes over once with sudo and refuses first without it", { skip: process.platform === "win32" }, async context => {
  const { manager, job, jobs, directory, oldForm, denySudo, allowSudo } = await bootServices(context);
  const [connector, herdr] = [job("cairn.connector"), job("cairn.herdr")];
  for (const service of [connector, herdr]) assert.equal((await manager(true).register(service)).outcome, "registered");
  const [path, herdrPath] = [join(directory, "cairn.connector.plist"), join(directory, "cairn.herdr.plist")];
  const herdrFile = await oldForm(herdrPath, "system/cairn.herdr");
  const old = await oldForm(path, "system/cairn.connector");
  const running = [...jobs.values()].map(({ pid }) => pid);
  denySudo();
  const update = manager();
  const next = nextBuild(connector);
  const planned = await update.render(next);
  assert.ok(planned.status === "rendered");
  assert.equal(await update.preflight?.(next.target, planned.definitions, "replace"), "Run sudo -v in this terminal, then run the update again.");
  const apply = { expectedDefinitions: [{ path, text: old }] };
  const refusal = await update.replace(next, undefined, apply);
  assert.ok(refusal.outcome === "refused" && refusal.message === "Run sudo -v in this terminal, then run the update again.", JSON.stringify(refusal));
  assert.deepEqual([...jobs.values()].map(({ pid }) => pid), running);
  assert.equal(await readFile(path, "utf8"), old);
  allowSudo();
  assert.equal((await update.replace(next, undefined, apply)).outcome, "replaced");
  assert.equal(await readFile(herdrPath, "utf8"), herdrFile);
  assert.equal(jobs.get("system/cairn.herdr")!.pid, running[1]);
  denySudo();
  const after = await update.inspect(next.target);
  assert.ok(after.status === "present");
  assert.equal((await update.replace(connector, undefined, { expectedDefinitions: after.definitions })).outcome, "replaced");
});

void test("a daemon launchd would run as another account is unloaded, also when launchd still lists it for a moment", { skip: process.platform === "win32" }, async context => {
  const { bootOptions, job, jobs } = await bootServices(context);
  const options = bootOptions(true);
  let listed: Awaited<ReturnType<typeof options.runTool>> | undefined;
  let stillListed = 0;
  const manager = createLaunchdServiceManager({ ...options, async runTool(program, args, signal, input) {
    if (args.includes("bootout")) stillListed = 3;
    if (args[0] === "print" && stillListed > 0 && listed !== undefined) { stillListed -= 1; return listed; }
    const result = await options.runTool(program, args, signal, input);
    const reading = { ...result, stdout: result.stdout.replace("\tusername = operator\n", "") };
    if (args[0] === "print" && result.exitCode === 0) listed = reading;
    return reading;
  } });
  const result = await manager.register(job("cairn.connector"));
  assert.ok(result.outcome === "failed" && /would run cairn\.connector as root, so it was unloaded/u.test(result.message), JSON.stringify(result));
  assert.equal(stillListed, 0);
  assert.equal(jobs.size, 0);
});

void test("a daemon that runs as another account and stays loaded is named with the command that unloads it", { skip: process.platform === "win32" }, async context => {
  const { bootOptions, job, jobs } = await bootServices(context);
  const options = bootOptions(true);
  const manager = createLaunchdServiceManager({ ...options, async runTool(program, args, signal, input) {
    if (args.includes("bootout")) return { exitCode: 5, stdout: "", stderr: "Boot-out failed: 5: Input/output error" };
    const result = await options.runTool(program, args, signal, input);
    return { ...result, stdout: result.stdout.replace("\tusername = operator\n", "") };
  } });
  const result = await manager.register(job("cairn.connector"));
  assert.ok(result.outcome === "failed", JSON.stringify(result));
  assert.match(result.message, /would run cairn\.connector as root, and Cairn could not confirm that it is unloaded \(launchctl bootout exited 5: Boot-out failed: 5: Input\/output error\)\. Run sudo launchctl bootout system\/cairn\.connector/u);
  assert.equal(jobs.size, 1);
});

void test("an update never ends a process of another account", { skip: process.platform === "win32" }, async context => {
  const { bootOptions, connector, prior, jobs, path } = await installedConnector(context, true);
  const before = jobs.get("system/cairn.connector")!.pid;
  const manager = createLaunchdServiceManager({ ...bootOptions(), userId: USER_ID + 1 });
  const result = await manager.replace(nextBuild(connector), undefined, { expectedDefinitions: prior.definitions });
  assert.ok(result.outcome === "failed" && result.previousJob === "untouched", JSON.stringify(result));
  assert.match(result.message, /belongs to another account/u);
  assert.equal(jobs.get("system/cairn.connector")!.pid, before);
  assert.equal(jobBehind(path), prior.definitions[0]!.text);
});

void test("a connector update ends one process and leaves Herdr with its terminals running", { skip: process.platform === "win32" }, async context => {
  const { allowSudo, bootOptions, connector, denySudo, job, jobs, launchd, prior } = await installedConnector(context, true);
  allowSudo();
  assert.equal((await createLaunchdServiceManager(bootOptions(true)).register(job("cairn.herdr"))).outcome, "registered");
  denySudo();
  const pids = () => ["connector", "herdr"].map(name => jobs.get(`system/cairn.${name}`)!.pid);
  const [oldConnector, runningHerdr] = pids();
  const ended: number[] = [];
  const updating = createLaunchdServiceManager({ ...bootOptions(), endProcess(pid) { ended.push(pid); launchd.endProcess(pid); } });
  assert.equal((await updating.replace(nextBuild(connector), undefined, { expectedDefinitions: prior.definitions })).outcome, "replaced");
  assert.deepEqual(ended, [oldConnector]);
  assert.equal(pids()[1], runningHerdr);
});

void test("a Mac that restarted with nobody signed in updates without sudo", { skip: process.platform === "win32" }, async context => {
  const { connector, jobs, update } = await installedConnector(context, true, NOBODY_SIGNED_IN_SINCE_RESTART);
  const before = jobs.get("system/cairn.connector")!.pid;
  const result = await update(nextBuild(connector));
  assert.equal(result.outcome, "replaced", JSON.stringify(result));
  assert.notEqual(jobs.get("system/cairn.connector")!.pid, before);
});

void test("a process number that changes hands before the signal is read again", { skip: process.platform === "win32" }, async context => {
  const { bootOptions, connector, prior, jobs, launchd } = await installedConnector(context, true);
  const options = bootOptions();
  const steps: string[] = [];
  const starts = ["23:00:00", "23:00:01"];
  const manager = createLaunchdServiceManager({ ...options, endProcess(pid) { steps.push("end"); launchd.endProcess(pid); }, async runTool(program, args, signal, input) {
    const result = await options.runTool(program, args, signal, input);
    if (program !== "/bin/ps") return result;
    const start = starts.shift() ?? "23:00:02";
    steps.push(start);
    return { ...result, stdout: result.stdout.replace("23:00:00", start) };
  } });
  const before = jobs.get("system/cairn.connector")!.pid;
  assert.equal((await manager.replace(nextBuild(connector), undefined, { expectedDefinitions: prior.definitions })).outcome, "replaced");
  assert.deepEqual(steps, ["23:00:00", "23:00:01", "23:00:02", "23:00:02", "end"]);
  assert.notEqual(jobs.get("system/cairn.connector")!.pid, before);
});

void test("a start program that fails its check never gets the link", { skip: process.platform === "win32" }, async context => {
  const { root, bootOptions, connector, prior, jobs, path } = await installedConnector(context, true);
  const options = bootOptions();
  const manager = createLaunchdServiceManager({ ...options, runTool(program, args, signal, input) {
    if (basename(program) !== "cairn-connector") return options.runTool(program, args, signal, input);
    return runToolProcess(program, args, signal, input);
  } });
  const apply = { expectedDefinitions: prior.definitions };
  const before = jobs.get("system/cairn.connector")!.pid;
  const entry = join(root, "it's a \"release\" $HOME.js");
  const next = { ...connector, program: process.execPath, arguments: [entry, "it's", "$(exit 7)", ""], workingDirectory: root };
  const refused = await manager.replace(next, undefined, apply);
  assert.ok(refused.outcome === "failed" && refused.previousJob === "untouched" && refused.message.includes(`Cannot read ${entry}`), JSON.stringify(refused));
  assert.equal(jobBehind(path), prior.definitions[0]!.text);
  assert.equal(jobs.get("system/cairn.connector")!.pid, before);
  await writeFile(entry, "");
  const result = await manager.replace(next, undefined, apply);
  assert.equal(result.outcome, "replaced", JSON.stringify(result));
});

void test("removal takes the start folders along, also after a half-finished change-over", { skip: process.platform === "win32" }, async context => {
  const { root, manager, job, directory } = await bootServices(context);
  const connector = job("cairn.connector");
  const folders = join(root, ".local", "state", "cairn", "services", "cairn.connector");
  for (const halfFinished of [false, true]) {
    assert.equal((await manager(true).register(connector)).outcome, "registered");
    const path = join(directory, "cairn.connector.plist");
    if (halfFinished) await writeFile(path, jobBehind(path), { mode: 0o600 });
    assert.equal(existsSync(folders), true);
    const installed = await manager().inspect(connector.target);
    assert.ok(installed.status === "present");
    const removed = await manager().remove(connector.target, installed.definitions);
    assert.equal(removed.outcome, "removed", JSON.stringify(removed));
    assert.equal(existsSync(folders), false);
  }
});

void test("boot service migration removes the owned agent before starting its daemon", { skip: process.platform === "win32" }, async context => {
  const { manager, agents, job, jobs, launchd, agentsDirectory } = await bootServices(context);
  const connector = job("cairn.connector");
  assert.equal((await agents.register(connector)).outcome, "registered");
  const migrate = manager(true);
  const prior = await migrate.inspect(connector.target);
  assert.equal(prior.status, "present");
  assert.equal(prior.definitions[0]?.path, join(agentsDirectory, "cairn.connector.plist"));
  const connectorSnapshot = { prior: prior.definitions[0], kinds: [] };
  const rendered = await migrate.render({ ...connector, connectorSnapshot });
  assert.equal(rendered.status, "rendered");
  const planned = { ...connector, connectorSnapshot: { ...connectorSnapshot, planned: rendered.definitions } };
  const result = await migrate.replace(planned, undefined, { expectedDefinitions: prior.definitions });
  assert.equal(result.outcome, "replaced", JSON.stringify(result));
  assert.equal(existsSync(prior.definitions[0].path), false);
  assert.equal(jobs.size, 1);
  assert.equal(jobs.has("system/cairn.connector"), true);
  assert.deepEqual(launchd.calls.filter(([, verb]) => verb === "bootstrap" || verb === "bootout").map(([, verb, operand]) => [verb, operand]),
    [["bootstrap", `gui/${USER_ID}`], ["bootout", `gui/${USER_ID}/cairn.connector`], ["bootstrap", "system"]]);
});

void test("boot service migration refuses without sudo and leaves the agent running", { skip: process.platform === "win32" }, async context => {
  const { manager, agents, job, jobs, directory, denySudo } = await bootServices(context);
  const connector = job("cairn.connector");
  assert.equal((await agents.register(connector)).outcome, "registered");
  const migrate = manager(true);
  const prior = await migrate.inspect(connector.target);
  assert.equal(prior.status, "present");
  denySudo();
  const result = await migrate.replace(connector, undefined, { expectedDefinitions: prior.definitions });
  assert.equal(result.outcome, "refused");
  assert.match(result.message, /sudo -v/u);
  assert.deepEqual(await agents.inspect(connector.target), prior);
  assert.deepEqual([...jobs.keys()], [`gui/${USER_ID}/cairn.connector`]);
  assert.deepEqual(await readdir(directory), []);
});

void test("boot service migration restores the owned agent when daemon bootstrap fails", { skip: process.platform === "win32" }, async context => {
  const { manager, agents, job, jobs, launchd, directory } = await bootServices(context);
  const connector = job("cairn.connector");
  assert.equal((await agents.register(connector)).outcome, "registered");
  const migrate = manager(true);
  const prior = await migrate.inspect(connector.target);
  const desired = await migrate.render(connector);
  assert.equal(prior.status, "present");
  assert.equal(desired.status, "rendered");
  launchd.failBootstrapFor.add(desired.definitions[0]!.text);
  const result = await migrate.replace(connector, undefined, { expectedDefinitions: prior.definitions });
  assert.equal(result.outcome, "failed");
  assert.equal(result.previousJob, "restored");
  const restored = await agents.inspect(connector.target);
  assert.equal(restored.status, "present");
  assert.equal(restored.running, true);
  assert.deepEqual(restored.definitions, prior.definitions);
  assert.deepEqual([...jobs.keys()], [`gui/${USER_ID}/cairn.connector`]);
  assert.deepEqual(await readdir(directory), []);
});

void test("boot migration restores the agent when sudo expires before daemon publication", { skip: process.platform === "win32" }, async context => {
  const { manager, agents, job, jobs, directory, denySudo } = await bootServices(context);
  const connector = job("cairn.connector");
  assert.equal((await agents.register(connector)).outcome, "registered");
  const prior = await agents.inspect(connector.target);
  assert.equal(prior.status, "present");
  const result = await manager(true).replace(connector, () => { denySudo(); return Promise.resolve(undefined); },
    { expectedDefinitions: prior.definitions });
  assert.equal(result.outcome, "failed");
  assert.equal(result.previousJob, "restored");
  const restored = await agents.inspect(connector.target);
  assert.equal(restored.status, "present");
  assert.equal(restored.running, true);
  assert.deepEqual(restored.definitions, prior.definitions);
  assert.deepEqual([...jobs.keys()], [`gui/${USER_ID}/cairn.connector`]);
  assert.deepEqual(await readdir(directory), []);
});

void test("boot migration restores the agent after an unreadable second teardown", { skip: process.platform === "win32" }, async context => {
  const { agents, bootOptions, job, jobs, launchd } = await bootServices(context);
  const connector = job("cairn.connector");
  assert.equal((await agents.register(connector)).outcome, "registered");
  const prior = await agents.inspect(connector.target);
  assert.equal(prior.status, "present");
  const options = bootOptions(true);
  const guiJob = `gui/${USER_ID}/cairn.connector`;
  let failedReads = 0;
  const manager = createLaunchdServiceManager({ ...options, runTool(program, args, signal, input) {
    if (args[0] === "print" && args[1] === guiJob && !existsSync(prior.definitions[0]!.path) && failedReads === 0) {
      failedReads += 1;
      return Promise.resolve({ exitCode: 1, stdout: "", stderr: "Transient launchctl print failure" });
    }
    return options.runTool(program, args, signal, input);
  } });
  const result = await manager.replace(connector, undefined, { expectedDefinitions: prior.definitions });
  assert.equal(failedReads, 1);
  assert.ok(result.outcome === "failed" && result.step === "bootout", JSON.stringify(result));
  assert.equal(result.previousJob, "restored", result.message);
  const restored = await agents.inspect(connector.target);
  assert.ok(restored.status === "present" && restored.running);
  assert.deepEqual(restored.definitions, prior.definitions);
  assert.deepEqual([...jobs.keys()], [guiJob]);
  assert.equal(launchd.calls.filter(([, verb]) => verb === "bootout").length, 1);
});

void test("boot migration restores the agent when sudo expires after daemon publication", { skip: process.platform === "win32" }, async context => {
  const { agents, bootOptions, job, jobs, directory, denySudo } = await bootServices(context);
  const connector = job("cairn.connector");
  assert.equal((await agents.register(connector)).outcome, "registered");
  const prior = await agents.inspect(connector.target);
  assert.equal(prior.status, "present");
  const options = bootOptions(true);
  let published = false;
  let triedDaemonBootstrap = false;
  const manager = createLaunchdServiceManager({ ...options, async runTool(program, args, signal, input) {
    if (program === "/usr/bin/sudo" && args[1] === "/bin/launchctl" && args[2] === "bootstrap") triedDaemonBootstrap = true;
    const result = await options.runTool(program, args, signal, input);
    if (program === "/usr/bin/sudo" && args[1] === "/bin/ln" && result.exitCode === 0) {
      published = true;
      denySudo();
    }
    return result;
  } });
  const result = await manager.replace(connector, undefined, { expectedDefinitions: prior.definitions });
  assert.equal(published, true);
  assert.equal(result.outcome, "failed");
  assert.equal(result.previousJob, "restored", result.message);
  assert.equal(triedDaemonBootstrap, true);
  const restored = await agents.inspect(connector.target);
  assert.ok(restored.status === "present" && restored.running);
  assert.deepEqual(restored.definitions, prior.definitions);
  assert.deepEqual([...jobs.keys()], [`gui/${USER_ID}/cairn.connector`]);
  const daemonPath = join(directory, "cairn.connector.plist");
  assert.equal(existsSync(daemonPath), true);
  assert.ok(result.message.includes(`/usr/bin/sudo /bin/rm -f '${daemonPath}'`), result.message);
  const staging = (await readdir(directory)).find(name => name.startsWith("cairn.connector.plist.next-"));
  assert.ok(staging !== undefined);
  assert.ok(result.message.includes(`/usr/bin/sudo /bin/rm -f '${join(directory, staging)}'`), result.message);
});

void test("boot manager restores a daemon owned by a different UID after bootout reports failure", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async context => {
  const { bootOptions, job, jobs, directory, oldForm } = await bootServices(context);
  const connector = job("cairn.connector");
  const options = bootOptions(true);
  const daemonPath = join(directory, "cairn.connector.plist");
  const owner = 0;
  const nativeJoin = pathModule.join.bind(pathModule);
  const nativeLstat = filesystem.lstat;
  const nativeOpen = filesystem.open;
  const rootOwned = <Reading extends { uid: number | bigint }>(reading: Reading): Reading =>
    Object.assign(reading, { uid: typeof reading.uid === "bigint" ? BigInt(owner) : owner });
  context.mock.method(pathModule, "join", (first: string, ...rest: string[]) =>
    nativeJoin(first === "/Library/LaunchDaemons" ? directory : first, ...rest));
  context.mock.method(filesystem, "lstat", async (path: string, flags?: { bigint: true }) => {
    const reading = flags === undefined ? await nativeLstat(path) : await nativeLstat(path, flags);
    return path === daemonPath ? rootOwned(reading) : reading;
  });
  context.mock.method(filesystem, "open", async (path: string, flags: number | string, mode?: number) => {
    const handle = await nativeOpen(path, flags, mode);
    if (path === daemonPath) {
      const nativeStat = handle.stat.bind(handle);
      context.mock.method(handle, "stat", async (options: { bigint: true }) => rootOwned(await nativeStat(options)));
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    const { labels, account } = options.boot;
    const manager = createLaunchdServiceManager({ ...options, boot: { labels, account, start: "machine" }, async runTool(program, args, signal, input) {
      const result = await options.runTool(program, args, signal, input);
      return program === "/usr/bin/sudo" && args[1] === "/bin/launchctl" && args[2] === "bootout"
        ? { ...result, exitCode: 1, stderr: "bootout failed after unloading the job" } : result;
    } });
    const registered = await manager.register(connector);
    assert.equal(registered.outcome, "registered", JSON.stringify(registered));
    await oldForm(daemonPath, "system/cairn.connector");
    const prior = await manager.inspect(connector.target);
    assert.ok(prior.status === "present" && prior.running);
    const result = await manager.replace({ ...connector, arguments: ["--new"] }, undefined, { expectedDefinitions: prior.definitions });
    assert.ok(result.outcome === "failed" && result.step === "bootout", JSON.stringify(result));
    assert.equal(result.previousJob, "restored", result.message);
    assert.deepEqual([...jobs.keys()], ["system/cairn.connector"]);
    assert.deepEqual((await manager.inspect(connector.target)).status, "present");
    assert.equal(await readFile(daemonPath, "utf8"), prior.definitions[0]!.text);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

void test("the definition guard accepts the recorded numeric owner and rejects a different owner", { skip: process.platform === "win32" }, async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-service-owner-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "cairn.connector.plist");
  const text = "fixture";
  await writeFile(path, text, { mode: 0o600 });
  const definition = [{ path, text }];
  const { uid } = await stat(path);
  await verifyOwnedDefinitions(definition, definition, false, uid);
  await assert.rejects(verifyOwnedDefinitions(definition, definition, false, uid + 1), /definition ownership changed/u);
});

void test("boot service detection refuses an unreadable account and does not use the agent", { skip: process.platform === "win32" }, async context => {
  const { manager, agents, job, jobs, directory } = await bootServices(context);
  const connector = job("cairn.connector");
  assert.equal((await agents.register(connector)).outcome, "registered");
  await writeFile(join(directory, "cairn.connector.plist"), "");
  const onDisk = await manager().inspect(connector.target);
  assert.equal(onDisk.status, "unreadable");
  assert.match(onDisk.message, /UserName/u);
  assert.equal((await manager().remove(connector.target)).outcome, "refused");
  assert.deepEqual([...jobs.keys()], [`gui/${USER_ID}/cairn.connector`]);
});

const installed: ReadonlyMap<string, string> = new Map([
  ["codex", "/opt/codex-install/bin"],
  ["claude", "/opt/claude-install/bin"],
]);

const lookedUp: string[] = [];

function resolveInstalled(command: string): Promise<AgentCliLookup> {
  lookedUp.push(command);
  const directory = installed.get(command);
  return Promise.resolve(directory === undefined
    ? { found: false, command, detail: "login shell printed nothing" }
    : { found: true, command, directory });
}

function spec(overrides: Partial<ServiceSpec> = {}): ServiceSpec {
  return {
    target: { kind: "launchd", label: LABEL },
    program: "/opt/node-install/bin/node",
    arguments: ["/opt/cairn/packages/connector/dist/bin.js"],
    workingDirectory: "/opt/cairn",
    environment: { XDG_STATE_HOME: "/opt/state" },
    agentCommands: ["codex", "claude"],
    run: { kind: "always" },
    logPath: "/opt/state/connector.log",
    ...overrides,
  };
}

async function harness(context: TestContext, resolveAgentCli: AgentCliResolver = resolveInstalled, options?: (fake: FakeLaunchd) => LaunchdServiceOptions) {
  // macOS puts tmpdir under a /var symlink, and the ownership check compares real paths.
  const agentsDirectory = await realpath(await mkdtemp(join(tmpdir(), "cairn-launchd-")));
  const launchd = fakeLaunchd();
  const manager = createLaunchdServiceManager({
    platform: "darwin",
    userId: USER_ID,
    agentsDirectory,
    resolveAgentCli,
    runTool: launchd.runTool,
    pauseBetweenChecks: async () => {},
    ...options?.(launchd),
  });
  const definitionPath = join(agentsDirectory, `${LABEL}.plist`);
  context.after(() => rm(agentsDirectory, { recursive: true, force: true }));
  return { agentsDirectory, launchd, manager, definitionPath };
}

function writtenPath(definition: string): string[] {
  const path = /<key>PATH<\/key><string>([^<]*)<\/string>/u.exec(definition)?.[1];
  assert.ok(path !== undefined, "the job definition carries a PATH");
  return path.split(":");
}

void test("launchd registers exact Antigravity paths without changing PATH priority", { skip: process.platform === "win32" }, async context => {
  const { agentsDirectory, manager, launchd } = await harness(context);
  const tools = await realpath(agentsDirectory);
  const programDirectory = join(tools, "node");
  await mkdir(programDirectory);
  const antigravityPaths = { binary: join(tools, "agy"), launcher: join(tools, "agy-launcher") };
  for (const path of Object.values(antigravityPaths)) await writeFile(path, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const plain = spec({ program: join(programDirectory, "node") });
  const baseline = await manager.render(plain);
  assert.equal(baseline.status, "rendered");
  const paired = { ...plain, antigravityPaths };
  const rendered = await manager.render(paired);
  assert.equal(rendered.status, "rendered");
  assert.deepEqual(rendered.environment, { ...baseline.environment, PATH: `${baseline.environment?.PATH}:${tools}`,
    CAIRN_AGY_PATH: antigravityPaths.binary, CAIRN_AGY_LAUNCHER_PATH: antigravityPaths.launcher });
  await chmod(tools, 0o770);
  const unsafe = await manager.render(paired);
  assert.ok(unsafe.status === "refused" && /untrusted/u.test(unsafe.message), JSON.stringify(unsafe));
  await writeFile(join(programDirectory, "agy"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  assert.equal((await manager.register(paired)).outcome, "refused");
  assert.deepEqual(launchd.calls, []);
});

void test("a kept PATH order that runs a different agy gives way to the rendered order", { skip: process.platform === "win32" }, async context => {
  const lookups = new Map<string, string>();
  const { agentsDirectory, manager } = await harness(context, command => Promise.resolve(lookups.has(command)
    ? { found: true, command, directory: lookups.get(command)! } : { found: false, command, detail: "login shell printed nothing" }));
  const tools = await realpath(agentsDirectory);
  const [registered, other] = [join(tools, "registered"), join(tools, "other")];
  for (const directory of [registered, other]) await mkdir(directory);
  await writeFile(join(registered, "agy"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  lookups.set("codex", registered).set("claude", other);
  const plain = spec({ antigravityPaths: { binary: join(registered, "agy") } });
  const fresh = await manager.render(plain);
  assert.ok(fresh.status === "rendered" && fresh.environment !== undefined, JSON.stringify(fresh));
  const renderedPath = fresh.environment.PATH;
  const keptPath = renderedPath.replace(`${registered}:${other}`, `${other}:${registered}`);
  assert.notEqual(keptPath, renderedPath);
  for (const [row, otherAgy, expected] of [["other has no agy", false, keptPath], ["other has its own agy", true, renderedPath]] as const) {
    if (otherAgy) await writeFile(join(other, "agy"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    const rendered = await manager.render({ ...plain, keptPath });
    assert.deepEqual({ row, status: rendered.status, path: rendered.status === "rendered" ? rendered.environment?.PATH : rendered.message },
      { row, status: "rendered", path: expected });
  }
});

void test("launchdServiceEnvironment accepts a single agy binary without agy-launcher", () => {
  const binary = "/opt/antigravity/bin/agy";
  assert.equal(validAntigravityPaths({ binary }), true);
  assert.equal(validAntigravityPaths({ binary, launcher: "" }), false);
  const environment = launchdServiceEnvironment(spec({ antigravityPaths: { binary } }), ["/opt/bin"]);
  assert.equal(environment.CAIRN_AGY_PATH, binary);
  assert.equal("CAIRN_AGY_LAUNCHER_PATH" in environment, false);
  assert.ok(environment.PATH.split(":").includes("/opt/antigravity/bin"));
});

void test("launchd registers a single agy binary without agy-launcher", { skip: process.platform === "win32" }, async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-agy-single-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const binary = join(root, "agy");
  await writeFile(binary, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  let loaded = false;
  let environment: Readonly<Record<string, string>> = {};
  const manager = createLaunchdServiceManager({
    platform: "darwin", userId: USER_ID, agentsDirectory: root, resolveAgentCli: resolveInstalled,
    probeProcess: () => loaded,
    runTool(_tool, args) {
      if (args[0] === "-convert") return Promise.resolve({ exitCode: 0, stdout: '{"KeepAlive":true}', stderr: "" });
      if (args[0] === "bootstrap") loaded = true;
      if (args[0] === "bootout") loaded = false;
      if (args[0] === "print") {
        if (!loaded) return Promise.resolve({ exitCode: 113, stdout: "", stderr: "Could not find service" });
        const entries = Object.entries(environment).map(([key, value]) => `\t\t${key} => ${value}`).join("\n");
        return Promise.resolve({ exitCode: 0, stderr: "", stdout: `gui/${USER_ID}/${LABEL} = {\n\tpath = ${join(root, LABEL + ".plist")}\n\tstate = running\n\tpid = 2102\n\tenvironment = {\n${entries}\n\t}\n}\n` });
      }
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
    },
  });
  const single = spec({ agentCommands: [], antigravityPaths: { binary } });
  const rendered = await manager.render(single);
  assert.ok(rendered.status === "rendered" && rendered.environment !== undefined, JSON.stringify(rendered));
  assert.equal(rendered.environment.CAIRN_AGY_PATH, binary);
  assert.equal("CAIRN_AGY_LAUNCHER_PATH" in rendered.environment, false);
  environment = rendered.environment;
  const registered = await manager.register(single);
  assert.equal(registered.outcome, "registered", JSON.stringify(registered));
  const inspected = await manager.inspect(single.target, { antigravity: { paths: { binary }, path: rendered.environment.PATH } });
  assert.ok(inspected.status === "present" && inspected.antigravityReady, JSON.stringify(inspected));
  environment = { ...rendered.environment, CAIRN_AGY_LAUNCHER_PATH: join(root, "stray") };
  const stray = await manager.inspect(single.target, { antigravity: { paths: { binary }, path: rendered.environment.PATH } });
  assert.ok(stray.status === "present" && stray.antigravityReady === false, JSON.stringify(stray));
});

void test("launchd refuses an executable registered for the wrong Antigravity role", { skip: process.platform === "win32" }, async context => {
  const { agentsDirectory, manager } = await harness(context);
  const binary = join(agentsDirectory, "agy");
  const launcher = join(agentsDirectory, "unrelated");
  await writeFile(binary, "", { mode: 0o700 });
  await writeFile(launcher, "", { mode: 0o700 });
  const result = await manager.render(spec({ antigravityPaths: { binary, launcher } }));
  assert.equal(result.status, "refused", JSON.stringify(result));
  assert.match(result.message, /agy-launcher/u);
});

void test("launchd refuses an Antigravity executable changed during bootstrap", { skip: process.platform === "win32" }, async context => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "cairn-agy-launchd-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const antigravityPaths = { binary: join(root, "agy"), launcher: join(root, "agy-launcher") };
  const replacement = join(root, "replacement");
  for (const path of [...Object.values(antigravityPaths), replacement]) {
    await writeFile(path, "", { mode: 0o700 });
  }
  let loaded = false;
  let swapDuringBootout = false;
  const bootstrapped: string[] = [];
  let environment: Readonly<Record<string, string>> = {};
  const manager = createLaunchdServiceManager({
    platform: "darwin", userId: USER_ID, agentsDirectory: root, resolveAgentCli: resolveInstalled,
    probeProcess() {
      if (!loaded) throw Object.assign(new Error("Process exited"), { code: "ESRCH" });
      return true;
    },
    async runTool(_tool, args) {
      if (args[0] === "-convert") return { exitCode: 0, stdout: '{"KeepAlive":true}', stderr: "" };
      if (args[0] === (swapDuringBootout ? "bootout" : "bootstrap") && existsSync(replacement)) await rename(replacement, antigravityPaths.binary);
      if (args[0] === "bootstrap") {
        bootstrapped.push(await readFile(String(args[2]), "utf8"));
        loaded = true;
      }
      if (args[0] === "bootout") loaded = false;
      if (args[0] === "print") {
        if (!loaded) return { exitCode: 113, stdout: "", stderr: "Could not find service" };
        const entries = Object.entries(environment).map(([key, value]) => `\t\t${key} => ${value}`).join("\n");
        return { exitCode: 0, stderr: "", stdout: `gui/${USER_ID}/${LABEL} = {\n\tpath = ${join(root, LABEL + ".plist")}\n\tstate = running\n\tpid = 2101\n\tenvironment = {\n${entries}\n\t}\n}\n` };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const paired = spec({ agentCommands: [], antigravityPaths });
  const rendered = await manager.render(paired);
  assert.ok(rendered.status === "rendered" && rendered.environment);
  environment = rendered.environment;
  const result = await manager.register(paired);
  assert.ok(result.outcome === "failed" && result.step === "verify", JSON.stringify(result));
  assert.match(result.message, /Antigravity paths changed/u);
  swapDuringBootout = true;
  assert.equal((await manager.register(spec())).outcome, "registered");
  await writeFile(replacement, "", { mode: 0o700 });
  const path = join(root, LABEL + ".plist");
  const text = await readFile(path, "utf8");
  const replaced = await manager.replace(paired, undefined, { expectedDefinitions: [{ path, text }] });
  assert.ok(replaced.outcome === "failed" && replaced.previousJob === "restored", JSON.stringify(replaced));
  assert.deepEqual(bootstrapped.slice(2), [text]);
});

void test("guarded launchd registration retries past an abandoned staging file", { skip: process.platform === "win32" }, async context => {
  const { definitionPath, manager } = await harness(context, resolveInstalled, fake => ({
    async runTool(executable, args) {
      const result = await fake.runTool(executable, args);
      return { ...result, stdout: result.stdout.replace("/fixture.plist", definitionPath) };
    },
  }));
  const abandoned = `${definitionPath}.next`;
  await writeFile(abandoned, "abandoned", { mode: 0o600 });
  const result = await manager.register(spec(), { expectedDefinitions: [] });
  assert.equal(result.outcome, "registered", JSON.stringify(result));
  assert.equal(await readFile(abandoned, "utf8"), "abandoned");
  assert.deepEqual((await readdir(dirname(definitionPath))).sort(), [basename(definitionPath), basename(abandoned)]);
});

void test("launchd checks ownership before inspecting an Antigravity definition", { skip: process.platform === "win32" }, async context => {
  const { manager, definitionPath } = await harness(context);
  await writeFile(definitionPath, "<key>CAIRN_AGY_PATH</key>");
  await chmod(definitionPath, 0o666);
  const paths = { binary: "/fixture/agy", launcher: "/fixture/agy-launcher" };
  const result = await manager.inspect(spec().target, { antigravity: { paths, path: "/fixture" } });
  assert.equal(result.status, "unreadable");
  assert.match(result.message, /definition ownership changed/u);
});

void test("a registered job's PATH contains each agent CLI's directory", async (context) => {
  const { launchd, manager, definitionPath } = await harness(context);

  const result = await manager.register(spec());

  assert.equal(result.outcome, "registered");
  const pathEntries = writtenPath(await readFile(definitionPath, "utf8"));
  assert.ok(pathEntries.includes("/opt/codex-install/bin"), pathEntries.join(":"));
  assert.ok(pathEntries.includes("/opt/claude-install/bin"), pathEntries.join(":"));
  assert.equal(pathEntries[0], "/opt/node-install/bin", "the program's own directory leads the PATH");
  assert.ok(result.outcome === "registered" && result.path === pathEntries.join(":"));
  assert.ok(launchd.loaded.has(LABEL));
  assert.deepEqual(
    launchd.calls.find((call) => call[1] === "bootstrap"),
    ["launchctl", "bootstrap", `gui/${String(USER_ID)}`, definitionPath],
  );
});

void test("a failed CLI lookup refuses registration naming the CLI and writes nothing", async (context) => {
  const { launchd, manager, agentsDirectory, definitionPath } = await harness(context);

  const result = await manager.register(spec({ agentCommands: ["codex", "gemini", "claude"] }));

  assert.equal(result.outcome, "refused");
  assert.ok(result.outcome === "refused" && result.reason === "agent-cli-unresolved");
  assert.deepEqual(result.reason === "agent-cli-unresolved" ? result.commands : [], ["gemini"]);
  assert.match(result.message, /gemini/u);
  assert.equal(existsSync(definitionPath), false);
  assert.equal(existsSync(`${definitionPath}.next`), false);
  assert.deepEqual(await readdir(agentsDirectory), []);
  assert.equal(launchd.calls.some((call) => call[1] === "bootstrap"), false);
});

void test("a failed CLI lookup during replace leaves the running job and its definition untouched", async (context) => {
  let companionFailure: "returned" | "thrown" | undefined;
  const { launchd, manager, definitionPath } = await harness(context, async (command) => {
    if (command !== "codex-native") return resolveInstalled(command);
    if (companionFailure === "thrown") throw new Error("lookup timed out");
    return companionFailure === "returned" ? { found: false, command, detail: "exit 2" }
      : { found: true, command, directory: "/opt/codex-native/bin" };
  });
  const connector = spec({ optionalAgentCommands: ["codex-native"] });
  assert.equal((await manager.register(connector)).outcome, "registered");
  const before = await readFile(definitionPath, "utf8");
  assert.ok(writtenPath(before).includes("/opt/codex-native/bin"));

  for (companionFailure of [undefined, "returned", "thrown"] as const) {
    const result = await manager.replace(companionFailure === undefined ? spec({ agentCommands: ["codex", "missing-cli"] }) : connector);
    assert.ok(result.outcome === "refused" && result.reason === "agent-cli-unresolved", JSON.stringify(result));
    assert.match(result.message, companionFailure === undefined ? /missing-cli/u : /codex-native \((?:exit 2|lookup timed out)\)/u);
    assert.equal(await readFile(definitionPath, "utf8"), before);
    assert.ok(launchd.loaded.has(LABEL));
    assert.equal(launchd.calls.some((call) => call[1] === "bootout"), false);
  }
});

void test("replace rewrites the definition and reloads the job", async (context) => {
  const { launchd, manager, definitionPath } = await harness(context);
  assert.equal((await manager.register(spec())).outcome, "registered");

  const result = await manager.replace(spec({ arguments: ["/opt/cairn-next/packages/connector/dist/bin.js"] }));

  assert.equal(result.outcome, "replaced");
  const definition = await readFile(definitionPath, "utf8");
  assert.match(definition, /cairn-next/u);
  assert.ok(writtenPath(definition).includes("/opt/codex-install/bin"));
  assert.ok(launchd.loaded.has(LABEL));
  const verbs = launchd.calls.filter((call) => call[0] === "launchctl").map((call) => call[1]);
  assert.deepEqual(verbs.slice(verbs.lastIndexOf("bootout")), ["bootout", "print", "bootstrap", "print"]);
});

void test("a stop-boundary refusal keeps a job that loaded during staging and removes the staged definition", async (context) => {
  const { launchd, manager, definitionPath } = await harness(context, resolveInstalled, (fake) => ({
    // The job reads as unloaded, then loads while the new definition is linted.
    runTool: (executable, argumentList) => {
      if (executable.endsWith("plutil")) fake.loaded.add(LABEL);
      return fake.runTool(executable, argumentList);
    },
  }));
  assert.equal((await manager.register(spec())).outcome, "registered");
  const before = await readFile(definitionPath, "utf8");
  launchd.loaded.delete(LABEL);
  const bootouts = launchd.calls.filter((call) => call[1] === "bootout").length;

  const result = await manager.replace(spec({ arguments: ["/opt/cairn-next/packages/connector/dist/bin.js"] }), () => Promise.resolve("lanes running"));

  assert.deepEqual(result, { outcome: "refused", name: LABEL, reason: "replacement-blocked", message: "lanes running" });
  assert.equal(launchd.calls.filter((call) => call[1] === "bootout").length, bootouts);
  assert.ok(launchd.loaded.has(LABEL));
  assert.equal(await readFile(definitionPath, "utf8"), before);
  assert.equal(existsSync(`${definitionPath}.next`), false);
});

void test("a lane check that outlasts the boot-out deadline still boots out and replaces the job", async (context) => {
  const deadlines: AbortController[] = [];
  const { launchd, manager } = await harness(context, resolveInstalled, () => ({
    deadline: () => { const deadline = new AbortController(); deadlines.push(deadline); return deadline.signal; },
  }));
  assert.equal((await manager.register(spec())).outcome, "registered");
  const bootouts = launchd.calls.filter((call) => call[1] === "bootout").length;
  // Every deadline started so far fires while the lane check is still reading.
  const slowCheck = () => { for (const deadline of deadlines) deadline.abort(new Error("boot-out deadline")); return Promise.resolve(undefined); };

  const result = await manager.replace(spec({ arguments: ["/opt/cairn-next/packages/connector/dist/bin.js"] }), slowCheck);

  assert.equal(result.outcome, "replaced", result.outcome === "failed" ? result.message : "");
  assert.equal(launchd.calls.filter((call) => call[1] === "bootout").length, bootouts + 1);
});

void test("bootstrap waits for the old job's removal when print already reports it gone", async (context) => {
  for (const scenario of ["early absence", "later PID", "later PID exits first", "later PID SIGTERMed", "normal exit", "malformed", "missing PID", "PID now another user's", "timeout"]) {
    const live = new Set([2101]);
    const deadline = new AbortController();
    const laterState = scenario === "later PID SIGTERMed" ? "SIGTERMed" : "xpcproxy";
    const later = scenario.startsWith("later PID");
    let stopped = false;
    let bootstraps = 0;
    function print(loaded: boolean, signal?: AbortSignal): ToolRun | undefined {
      if (stopped && scenario === "timeout") {
        assert.equal(signal, deadline.signal);
        live.clear();
        deadline.abort(new Error("teardown deadline"));
      }
      if (stopped && scenario === "malformed") return { exitCode: 0, stdout: "truncated", stderr: "" };
      if (!loaded) return undefined;
      const state = stopped && later ? laterState : "running";
      const pid = scenario === "missing PID" ? "" : `\tpid = ${stopped && later ? 2102 : 2101}\n`;
      return { exitCode: 0, stdout: `job = {\n\tpath = /fixture.plist\n\tstate = ${state}\n${pid}}\n`, stderr: "" };
    }
    const { manager, definitionPath } = await harness(context, resolveInstalled, fake => ({
      deadline: () => deadline.signal,
      probeProcess(pid) {
        const code = scenario === "PID now another user's" && stopped ? "EPERM" : live.has(pid) ? undefined : "ESRCH";
        if (code !== undefined) throw Object.assign(new Error(code), { code });
        return true;
      },
      pauseBetweenChecks() {
        if (scenario === "malformed") deadline.abort(new Error("teardown deadline"));
        if (fake.loaded.delete(LABEL) && later) live.delete(scenario === "later PID exits first" ? 2102 : 2101);
        else live.clear();
        return Promise.resolve();
      },
      async runTool(program, args, signal) {
        if (args[0] === "bootout") {
          assert.equal(signal, deadline.signal);
          stopped = true;
          if (later) live.add(2102);
          else if (scenario === "normal exit" || scenario === "PID now another user's") live.clear();
          else fake.loaded.delete(LABEL);
          return { exitCode: 5, stdout: "", stderr: "Boot-out failed" };
        }
        if (args[0] === "bootstrap" && stopped) {
          bootstraps += 1;
          assert.equal(fake.loaded.has(LABEL), false, scenario);
          assert.equal(live.size, 0, scenario);
        }
        return (args[0] === "print" ? print(fake.loaded.has(LABEL), signal) : undefined) ?? fake.runTool(program, args);
      },
    }));
    assert.equal((await manager.register(spec())).outcome, "registered");
    const old = await readFile(definitionPath, "utf8");
    const result = await manager.replace(spec({ arguments: ["/opt/next/bin.js"] }));
    if (["malformed", "missing PID", "timeout"].includes(scenario)) {
      assert.ok(result.outcome === "failed" && result.step === "bootout", scenario);
      assert.equal(result.previousJob, "lost", scenario);
      if (scenario === "timeout") assert.match(result.message, /teardown deadline/u);
      assert.equal(bootstraps, 0, scenario);
      assert.equal(await readFile(definitionPath, "utf8"), old, scenario);
    } else {
      assert.equal(result.outcome, "replaced", scenario);
      assert.equal(bootstraps, 1, scenario);
    }
  }
});

void test("a replace whose bootstrap fails restores and reloads the previous definition", async (context) => {
  let bootstraps = 0;
  const { launchd, manager, definitionPath } = await harness(context, resolveInstalled, fake => ({
    probeProcess: () => true,
    async runTool(program, args) {
      if (args[0] === "bootstrap") bootstraps += 1;
      if (args[0] === "print" && bootstraps === 3 && fake.loaded.has(LABEL)) {
        return { exitCode: 0, stdout: `job = {\n\tpath = ${definitionPath}\n\tstate = running\n\tpid = 2101\n}\n`, stderr: "" };
      }
      return fake.runTool(program, args);
    },
  }));
  assert.equal((await manager.register(spec())).outcome, "registered");
  const before = await readFile(definitionPath, "utf8");
  const broken = spec({ arguments: ["/opt/broken/bin.js"] });
  launchd.failBootstrapFor.add(before.replace("/opt/cairn/packages/connector/dist/bin.js", "/opt/broken/bin.js"));

  const result = await manager.replace(broken);

  assert.ok(result.outcome === "failed" && result.step === "bootstrap", JSON.stringify(result));
  assert.match(result.message, /previous definition restored/u);
  assert.equal(result.previousJob, "restored");
  assert.equal(await readFile(definitionPath, "utf8"), before);
  assert.equal(launchd.calls.filter(([, verb]) => verb === "bootout").length, 1);
  const restored = await manager.inspect(spec().target);
  assert.ok(restored.status === "present" && restored.running);
});

for (const starts of [true, false]) {
  void test(`launchd post-start recovery reports ${starts ? "restored after a PID appears" : "the restored definition is not running"}`, async context => {
    let bootstraps = 0;
    let restoreReads = 0;
    const { manager, launchd, definitionPath } = await harness(context, resolveInstalled, fake => ({
      async runTool(program, args) {
        const result = await fake.runTool(program, args);
        if (args[0] === "bootstrap" && ++bootstraps === 2) {
          assert.equal(result.exitCode, 0);
          return { ...result, exitCode: 1, stderr: "Injected failure after bootstrap" };
        }
        if (args[0] === "print" && result.exitCode === 0) {
          if (bootstraps === 3 && (++restoreReads === 1 || !starts)) {
            return { ...result, stdout: `job = {\n\tpath = ${definitionPath}\n\tstate = waiting\n}\n` };
          }
          return { ...result, stdout: `job = {\n\tpath = ${definitionPath}\n\tstate = running\n\tpid = 2101\n}\n` };
        }
        return result;
      },
      probeProcess() {
        if (!fake.loaded.has(LABEL)) throw Object.assign(new Error("Exited"), { code: "ESRCH" });
        return true;
      },
    }));
    assert.equal((await manager.register(spec())).outcome, "registered");
    const previous = await readFile(definitionPath, "utf8");
    const apply = process.platform === "win32" ? undefined : { expectedDefinitions: [{ path: definitionPath, text: previous }] };
    const result = await manager.replace(spec({ arguments: ["/opt/next/bin.js"] }), undefined, apply);
    assert.ok(result.outcome === "failed" && result.step === "bootstrap", JSON.stringify(result));
    assert.equal(result.previousJob, starts ? "restored" : "lost", result.message);
    if (!starts) assert.match(result.message, /definition was restored but is not running/u);
    assert.ok(restoreReads > 1, "read the restored job again after a missing PID");
    assert.equal(await readFile(definitionPath, "utf8"), previous);
    assert.equal(launchd.calls.filter(([, verb]) => verb === "bootout").length, 2);
    const running = await manager.inspect(spec().target);
    assert.ok(running.status === "present" && running.running === starts);
  });
}

for (const reads of ["one transient read", "only transient reads", "a timed-out first read"] as const) {
  void test(`launchd post-start recovery with ${reads} keeps unconfirmed activation apart from absence`, async context => {
    let bootstraps = 0;
    let restoreReads = 0;
    let deadline = new AbortController();
    const { manager, definitionPath } = await harness(context, resolveInstalled, fake => ({
      deadline: () => (deadline = new AbortController()).signal,
      async runTool(program, args) {
        const result = await fake.runTool(program, args);
        if (args[0] === "bootstrap" && ++bootstraps === 2) return { ...result, exitCode: 1, stderr: "Injected failure after bootstrap" };
        if (args[0] !== "print" || result.exitCode !== 0) return result;
        // The second print after the restore is the first process read, on the newest deadline.
        if (bootstraps === 3 && ++restoreReads === 2 && reads === "a timed-out first read") deadline.abort(new Error("process read deadline"));
        else if (bootstraps === 3 && restoreReads > 1 && (reads === "only transient reads" || restoreReads === 2)) {
          return { exitCode: 5, stdout: "", stderr: "Transient read error" };
        }
        return { ...result, stdout: `job = {\n\tpath = ${definitionPath}\n\tstate = running\n\tpid = 2101\n}\n` };
      },
      probeProcess() {
        if (!fake.loaded.has(LABEL)) throw Object.assign(new Error("Exited"), { code: "ESRCH" });
        return true;
      },
    }));
    assert.equal((await manager.register(spec())).outcome, "registered");
    const previous = await readFile(definitionPath, "utf8");
    const apply = process.platform === "win32" ? undefined : { expectedDefinitions: [{ path: definitionPath, text: previous }] };
    const result = await manager.replace(spec({ arguments: ["/opt/next/bin.js"] }), undefined, apply);
    assert.ok(result.outcome === "failed" && result.step === "bootstrap", JSON.stringify(result));
    if (reads === "one transient read") assert.equal(result.previousJob, "restored", result.message);
    else assert.ok(result.previousJob === "lost" && result.recovery === "definition restored, activation unconfirmed", JSON.stringify(result));
    if (reads === "a timed-out first read") assert.match(result.message, /did not finish before the deadline/u);
    assert.equal(await readFile(definitionPath, "utf8"), previous);
  });
}

for (const path of ["failed bootstrap", "interrupted stop"] as const) {
  void test(`launchd rollback after the ${path} retries a transient print once teardown is confirmed`, { skip: process.platform === "win32" }, async context => {
    const restoreBootstrap = path === "failed bootstrap" ? 3 : 2;
    let bootstraps = 0;
    let stoppedForRestore = false;
    let interrupted = false;
    let confirmedGone = false;
    let transientSent = false;
    const { manager, definitionPath } = await harness(context, resolveInstalled, fake => ({
      async runTool(program, args) {
        if (args[0] === "bootstrap") bootstraps += 1;
        if (args[0] === "bootout" && bootstraps === restoreBootstrap - 1) stoppedForRestore = true;
        if (args[0] === "print" && stoppedForRestore && bootstraps < restoreBootstrap) {
          if (path === "interrupted stop" && !interrupted) {
            interrupted = true;
            throw new Error("Interrupted stop readback");
          }
          if (confirmedGone && !transientSent) {
            transientSent = true;
            return { exitCode: 5, stdout: "", stderr: "Transient read error" };
          }
          confirmedGone = !fake.loaded.has(LABEL);
        }
        const result = await fake.runTool(program, args);
        if (args[0] === "bootstrap" && bootstraps === 2 && path === "failed bootstrap") return { ...result, exitCode: 1, stderr: "Injected failure" };
        if (args[0] !== "print" || result.exitCode !== 0) return result;
        return { ...result, stdout: `job = {\n\tpath = ${definitionPath}\n\tstate = running\n\tpid = 2101\n}\n` };
      },
      probeProcess() {
        if (!fake.loaded.has(LABEL)) throw Object.assign(new Error("Exited"), { code: "ESRCH" });
        return true;
      },
    }));
    assert.equal((await manager.register(spec())).outcome, "registered");
    const previous = await readFile(definitionPath, "utf8");
    const apply = { expectedDefinitions: [{ path: definitionPath, text: previous }] };
    const result = await manager.replace(spec({ arguments: ["/opt/next/bin.js"] }), undefined, apply);
    assert.ok(result.outcome === "failed" && result.previousJob === "restored", JSON.stringify(result));
    assert.equal(result.step, path === "failed bootstrap" ? "bootstrap" : "bootout");
    if (path === "interrupted stop") assert.ok(transientSent, "the confirmation read saw the transient error");
    assert.equal(await readFile(definitionPath, "utf8"), previous);
    const running = await manager.inspect(spec().target);
    assert.ok(running.status === "present" && running.running);
  });
}

void test("launchd restores the running job after a failed stop readback", async context => {
  for (const unloading of [false, true]) {
    let stopped = false;
    let reads = 0;
    let restored = false;
    let throwOnce = true;
    const { manager, launchd, definitionPath } = await harness(context, resolveInstalled, fake => ({
      async runTool(program, args) {
        if (args[0] === "bootout") stopped = true;
        if (args[0] === "print" && stopped && !restored) {
          reads += 1;
          if (unloading && reads === 2) {
            return { exitCode: 0, stdout: "job = {\n\tpath = /fixture.plist\n\tstate = waiting\n}\n", stderr: "" };
          }
        }
        if (args[0] === "bootstrap" && stopped) {
          assert.ok(reads >= (unloading ? 3 : 2), "waited for launchctl to report exit 113");
          restored = true;
        }
        if (args[0] === "print" && fake.loaded.has(LABEL)) {
          return { exitCode: 0, stdout: `job = {\n\tpath = ${definitionPath}\n\tstate = running\n\tpid = 2101\n}\n`, stderr: "" };
        }
        return fake.runTool(program, args);
      },
      probeProcess() {
        if (!stopped || restored) return true;
        if (throwOnce) {
          throwOnce = false;
          throw new Error("late stop readback failed");
        }
        throw Object.assign(new Error("Exited"), { code: "ESRCH" });
      },
    }));
    assert.equal((await manager.register(spec())).outcome, "registered");
    const previous = await readFile(definitionPath, "utf8");
    const result = await manager.replace(spec({ arguments: ["/opt/next/bin.js"] }));
    assert.ok(result.outcome === "failed" && result.step === "bootout" && result.previousJob === "restored", JSON.stringify(result));
    assert.equal(await readFile(definitionPath, "utf8"), previous);
    assert.equal(launchd.calls.filter(([, verb]) => verb === "bootout").length, 1);
    const running = await manager.inspect(spec().target);
    assert.ok(running.status === "present" && running.running);
  }
});

async function assertTeardownRecovery(context: TestContext, state: "SIGTERMed" | "xpcproxy" | "transient error", exitAt = 300) {
  let stopped = false;
  let restored = false;
  let elapsed = 0;
  let stopSignal: AbortSignal | undefined;
  const signals = new Set<AbortSignal | undefined>();
  const deadlines = new Map<AbortController, number>();
  const { manager, definitionPath } = await harness(context, resolveInstalled, fake => ({
    deadline(milliseconds) {
      const controller = new AbortController();
      deadlines.set(controller, elapsed + milliseconds);
      return controller.signal;
    },
    pauseBetweenChecks() {
      elapsed += 100;
      for (const [controller, deadline] of deadlines) if (elapsed >= deadline) controller.abort();
      return Promise.resolve();
    },
    async runTool(program, args, signal) {
      if (args[0] === "bootout") {
        stopped = true;
        stopSignal = signal;
      }
      if (args[0] === "bootstrap" && stopped) {
        assert.equal(elapsed, exitAt, "both teardown PIDs exited before bootstrap");
        assert.equal(await readFile(definitionPath, "utf8"), previous);
        restored = true;
      }
      if (args[0] === "print" && stopped && !restored) {
        signals.add(signal);
        if (signals.size === 1 && elapsed === 0) throw new Error("Interrupted stop readback");
        if (state === "transient error" && elapsed < 200) return { exitCode: 5, stdout: "", stderr: "Transient read error" };
        if (state !== "transient error" && elapsed < 200) {
          return { exitCode: 0, stdout: `job = {\n\tpath = ${definitionPath}\n\tstate = ${state}\n\tpid = 2102\n}\n`, stderr: "" };
        }
      }
      if (args[0] === "print" && fake.loaded.has(LABEL)) {
        return { exitCode: 0, stdout: `job = {\n\tpath = ${definitionPath}\n\tstate = running\n\tpid = 2101\n}\n`, stderr: "" };
      }
      return fake.runTool(program, args);
    },
    probeProcess(pid) {
      if (stopped && !restored && (elapsed >= exitAt || (pid === 2101 && state !== "transient error"))) {
        throw Object.assign(new Error("Exited"), { code: "ESRCH" });
      }
      return true;
    },
  }));
  assert.equal((await manager.register(spec())).outcome, "registered");
  const previous = await readFile(definitionPath, "utf8");
  const result = await manager.replace(spec({ arguments: ["/opt/next/bin.js"] }));
  assert.ok(result.outcome === "failed" && result.previousJob === "restored", JSON.stringify(result));
  assert.ok(stopSignal !== undefined);
  assert.deepEqual(signals, new Set([stopSignal]));
  assert.equal(await readFile(definitionPath, "utf8"), previous);
  const inspection = await manager.inspect(spec().target);
  assert.ok(inspection.status === "present" && inspection.running);
}

void test("launchd recovery waits for the SIGTERMed job and its teardown PID to exit", context => assertTeardownRecovery(context, "SIGTERMed"));

void test("launchd recovery waits for an xpcproxy teardown PID after the job disappears", context => assertTeardownRecovery(context, "xpcproxy"));

void test("launchd recovery waits 6.2 seconds within the original teardown deadline", context => assertTeardownRecovery(context, "SIGTERMed", 6200));

void test("launchd recovery retries a transient print error before confirming absence", context => {
  return assertTeardownRecovery(context, "transient error");
});

void test("launchd restores a scheduled definition without a PID after an always-on replacement fails", async context => {
  let bootstraps = 0;
  const { launchd, manager, definitionPath } = await harness(context, resolveInstalled, fake => ({
    async runTool(program, args) {
      const result = await fake.runTool(program, args);
      if (args[0] === "bootstrap" && ++bootstraps === 2) {
        assert.equal(result.exitCode, 0);
        return { ...result, exitCode: 1, stderr: "Injected failure after bootstrap" };
      }
      if (args[0] === "print" && result.exitCode === 0) {
        return { ...result, stdout: `job = {\n\tpath = ${definitionPath}\n\tstate = waiting\n}\n` };
      }
      return result;
    },
  }));
  assert.equal((await manager.register(spec({ run: { kind: "every", intervalSeconds: 300 } }))).outcome, "registered");
  const previous = await readFile(definitionPath, "utf8");
  const result = await manager.replace(spec());
  assert.ok(result.outcome === "failed" && result.step === "bootstrap", JSON.stringify(result));
  assert.equal(result.previousJob, "restored", result.message);
  assert.equal(await readFile(definitionPath, "utf8"), previous);
  assert.equal(launchd.calls.filter(([, verb]) => verb === "bootout").length, 2);
  const inspection = await manager.inspect(spec().target);
  assert.ok(inspection.status === "present" && inspection.loaded && !inspection.running && inspection.pid === undefined);
});

void test("register refuses a label that already exists and replace refuses one that does not", async (context) => {
  const { manager } = await harness(context);

  const replaceAbsent = await manager.replace(spec());
  assert.ok(replaceAbsent.outcome === "refused" && replaceAbsent.reason === "not-registered");
  assert.equal((await manager.register(spec())).outcome, "registered");
  const registerAgain = await manager.register(spec());
  assert.ok(registerAgain.outcome === "refused" && registerAgain.reason === "already-registered");
});

void test("remove boots the job out and deletes its definition; removing it again is refused", async (context) => {
  const { launchd, manager, definitionPath } = await harness(context);
  assert.equal((await manager.register(spec())).outcome, "registered");

  const removed = await manager.remove({ kind: "launchd", label: LABEL });

  assert.equal(removed.outcome, "removed");
  assert.equal(launchd.loaded.has(LABEL), false);
  assert.equal(existsSync(definitionPath), false);
  const again = await manager.remove({ kind: "launchd", label: LABEL });
  assert.ok(again.outcome === "refused" && again.reason === "not-registered");
});

void test("guarded launchd removal leaves the job and plist on unreadable status or program mismatch, and removes a job running its own program", async (context) => {
  const { definitionPath } = await harness(context);
  const target = { kind: "launchd" as const, label: LABEL };
  const changes = [];
  const loaded = (program: string) => ({ exitCode: 0, stdout: "job = {\n\tpath = " + definitionPath + "\n\tstate = waiting\n\tprogram = " + program + "\n}\n", stderr: "" });
  // launchd runs Program when the plist names one, so ProgramArguments[0] is only argv[0] there.
  const withProgram = (text: string) => text.replace("<key>ProgramArguments</key>", "<key>Program</key><string>/opt/override/node</string><key>ProgramArguments</key>");
  for (const [status, edit] of [
    [{ exitCode: 77, stdout: "", stderr: "Permission denied" }, undefined],
    [loaded("/foreign/node"), undefined],
    [loaded(spec().program), undefined],
    [loaded(spec().program), withProgram],
    [loaded("/opt/override/node"), withProgram],
  ] as const) {
    let bootedOut = false;
    const manager = createLaunchdServiceManager({ platform: "darwin", userId: USER_ID, agentsDirectory: dirname(definitionPath),
      runTool(_executable, [verb]) {
        if (verb === "bootout") bootedOut = true;
        return Promise.resolve(bootedOut ? { exitCode: 113, stdout: "", stderr: "Could not find service" } : status);
      },
    });
    const rendered = await manager.render(spec({ agentCommands: [] }));
    assert.equal(rendered.status, "rendered");
    const definitions = rendered.definitions.map((definition) => edit === undefined ? definition : { ...definition, text: edit(definition.text) });
    await writeFile(definitionPath, definitions[0]!.text, { mode: 0o600 });
    const outcome = await manager.remove(target, definitions);
    changes.push({ bootedOut, plistKept: existsSync(definitionPath), removed: outcome.outcome === "removed" });
  }
  const refused = { bootedOut: false, plistKept: true, removed: false };
  // The owned-plist guard needs POSIX O_NOFOLLOW, which Node on Windows lacks, so there it refuses the owned job too.
  const removed = process.platform === "win32" ? refused : { bootedOut: true, plistKept: false, removed: true };
  assert.deepEqual(changes, [refused, refused, removed, refused, removed]);
});

void test("inspect reports the program launchd loaded for a waiting job that has no PID", async (context) => {
  const { manager, definitionPath } = await harness(context, resolveInstalled, fake => ({
    async runTool(program, args) {
      const result = await fake.runTool(program, args);
      return args[0] === "print" && result.exitCode === 0 ? { ...result, stdout: `job = {\n\tpath = ${definitionPath}\n\tstate = waiting\n\tprogram = /opt/other/node\n}\n` } : result;
    },
  }));
  assert.equal((await manager.register(spec({ run: { kind: "every", intervalSeconds: 300 } }))).outcome, "registered");
  const inspection = await manager.inspect(spec().target);
  assert.deepEqual(inspection.status === "present" ? { loaded: inspection.loaded, running: inspection.running, pid: inspection.pid, loadedProgram: inspection.loadedProgram } : inspection,
    { loaded: true, running: false, pid: undefined, loadedProgram: "/opt/other/node" });
});

void test("an interval job starts on a schedule instead of being kept alive", async (context) => {
  const { manager, definitionPath } = await harness(context);

  const result = await manager.register(spec({ agentCommands: [], run: { kind: "every", intervalSeconds: 3600 } }));

  assert.equal(result.outcome, "registered");
  const definition = await readFile(definitionPath, "utf8");
  assert.match(definition, /<key>StartInterval<\/key><integer>3600<\/integer>/u);
  assert.doesNotMatch(definition, /KeepAlive/u);
});

void test("the spec is refused before any lookup when it sets PATH, targets Windows, or runs off macOS", async (context) => {
  const { launchd, manager, agentsDirectory } = await harness(context);
  lookedUp.length = 0;

  const pathOverride = await manager.register(spec({ environment: { PATH: "/usr/bin" } }));
  assert.ok(pathOverride.outcome === "refused" && pathOverride.reason === "invalid-spec");
  assert.match(pathOverride.message, /PATH/u);

  const colonDirectory = await manager.register(spec({ program: "/opt/odd:dir/bin/node" }));
  assert.ok(colonDirectory.outcome === "refused" && colonDirectory.reason === "invalid-spec");

  const windowsTarget = await manager.register(spec({ target: { kind: "windows-task", taskName: "cairn-connector" } }));
  assert.ok(windowsTarget.outcome === "refused" && windowsTarget.reason === "unsupported-target");

  const linux = createLaunchdServiceManager({ platform: "linux", userId: USER_ID, agentsDirectory, resolveAgentCli: resolveInstalled, runTool: launchd.runTool });
  const offMac = await linux.register(spec());
  assert.ok(offMac.outcome === "refused" && offMac.reason === "unsupported-target");
  const removeOffMac = await linux.remove({ kind: "launchd", label: LABEL });
  assert.ok(removeOffMac.outcome === "refused" && removeOffMac.reason === "unsupported-target");

  assert.deepEqual(lookedUp, [], "no CLI lookup ran for a refused spec");
  assert.deepEqual(launchd.calls, [], "no launchctl call ran for a refused spec");
  assert.deepEqual(await readdir(agentsDirectory), []);
});

void test("values that are XML-special are escaped in the definition", async (context) => {
  const { manager, definitionPath } = await harness(context);

  const result = await manager.register(spec({ arguments: ["--note", "a<b & \"c\">"] }));

  assert.equal(result.outcome, "registered");
  assert.match(await readFile(definitionPath, "utf8"), /a&lt;b &amp; &quot;c&quot;&gt;/u);
});

void test("an environment variable outside the allowlist is refused before anything is written", async (context) => {
  const { launchd, manager, agentsDirectory } = await harness(context);

  const result = await manager.register(spec({ environment: { XDG_STATE_HOME: "/opt/state", ANTHROPIC_API_KEY: "placeholder-provider-value" } }));

  assert.ok(result.outcome === "refused" && result.reason === "invalid-spec", JSON.stringify(result));
  assert.match(result.message, /ANTHROPIC_API_KEY/u);
  assert.deepEqual(await readdir(agentsDirectory), []);
  assert.equal(launchd.calls.length, 0);
});

void test("a replace whose restore also fails returns a named failure saying the job is lost", async (context) => {
  const { launchd, manager, definitionPath } = await harness(context);
  assert.equal((await manager.register(spec())).outcome, "registered");
  launchd.afterBootout = async () => {
    launchd.afterBootout = undefined;
    await rm(definitionPath);
    await mkdir(definitionPath);
    await writeFile(join(definitionPath, "occupant"), "");
  };

  const result = await manager.replace(spec({ arguments: ["/opt/cairn-next/bin.js"] }));

  assert.ok(result.outcome === "failed" && result.step === "install", JSON.stringify(result));
  assert.equal(result.previousJob, "lost");
  assert.match(result.message, /restoring the previous definition failed/u);
  assert.equal(launchd.loaded.has(LABEL), false);
});

void test("a definition plutil rejects never stops the running job", async (context) => {
  const { launchd, manager, definitionPath } = await harness(context);
  assert.equal((await manager.register(spec())).outcome, "registered");
  const before = await readFile(definitionPath, "utf8");
  launchd.lintFails = true;

  const result = await manager.replace(spec({ arguments: ["/opt/cairn-next/bin.js"] }));

  assert.ok(result.outcome === "failed" && result.step === "lint", JSON.stringify(result));
  assert.equal(result.previousJob, "untouched");
  assert.equal(await readFile(definitionPath, "utf8"), before);
  assert.equal(existsSync(`${definitionPath}.next`), false);
  assert.ok(launchd.loaded.has(LABEL));
});

void test("inspect gives up on a launchctl print that never returns", { timeout: HOST_SERVICE_TEST_HANG_CEILING_MS }, async (context) => {
  const agentsDirectory = await mkdtemp(join(tmpdir(), "cairn-inspect-"));
  context.after(() => rm(agentsDirectory, { recursive: true, force: true }));
  const deadline = new AbortController();
  const manager = createLaunchdServiceManager({ platform: "darwin", userId: USER_ID, agentsDirectory, deadline: () => deadline.signal,
    runTool: (_program, _args, signal) => new Promise(settle => {
      const timedOut = () => settle({ exitCode: 1, stdout: "", stderr: "timed out" });
      if (signal?.aborted === true) timedOut(); else signal?.addEventListener("abort", timedOut);
    }) });
  const reading = manager.inspect({ kind: "launchd", label: LABEL });
  deadline.abort();
  assert.equal((await reading).status, "unreadable");
});

void test("a running launchd job after bootout is left alone", async (context) => {
  let deadline: AbortController;
  let elapsed = 0;
  const { launchd, manager, definitionPath } = await harness(context, resolveInstalled, fake => ({
    deadline(milliseconds) {
      assert.equal(milliseconds, 10_000);
      deadline = new AbortController();
      return deadline.signal;
    },
    pauseBetweenChecks() {
      elapsed += 100;
      if (elapsed === 10_000) deadline.abort();
      return Promise.resolve();
    },
    probeProcess: () => true,
    async runTool(program, args) {
      if (args[0] === "print" && fake.bootoutIgnored) {
        return { exitCode: 0, stdout: `job = {\n\tpath = ${definitionPath}\n\tstate = running\n\tpid = 2101\n}\n`, stderr: "" };
      }
      return fake.runTool(program, args);
    },
  }));
  assert.equal((await manager.register(spec())).outcome, "registered");
  const before = await readFile(definitionPath, "utf8");
  launchd.bootoutIgnored = true;

  const replaced = await manager.replace(spec({ arguments: ["/opt/cairn-next/bin.js"] }));
  assert.ok(replaced.outcome === "failed" && replaced.step === "bootout", JSON.stringify(replaced));
  assert.equal(replaced.previousJob, "untouched");
  assert.equal(replaced.recovery, "still running");
  assert.equal(elapsed, 10_000);
  assert.match(replaced.message, /still running/u);
  assert.equal(launchd.calls.filter(([, verb]) => verb === "bootout").length, 1);
  assert.equal(await readFile(definitionPath, "utf8"), before);

  elapsed = 0;
  const removed = await manager.remove({ kind: "launchd", label: LABEL });
  assert.ok(removed.outcome === "failed" && removed.step === "bootout", JSON.stringify(removed));
  assert.ok(existsSync(definitionPath));
});

type AdoptionCapture = { herdr: Record<string, unknown>; connector: Record<string, unknown> };

function replayPlist(capture: Record<string, unknown> | undefined, values: Record<string, unknown>) {
  return capture === undefined ? values : Object.fromEntries(Object.entries(capture).map(([key, value]) => [key, values[key] ?? value]));
}

function bootedAt(seconds: number): string {
  return `{ sec = ${seconds}, usec = 0 }\n`;
}

type Job = { label: string; pid: number; path: string; programArguments: readonly [string, string, ...string[]]; environment?: Readonly<Record<string, string>>; workingDirectory?: string };

async function writeJobFixtures(jobs: Map<string, Job>, connectorLabel: string, herdr: Pick<Job, "label" | "programArguments">,
  root: string, environment: Record<string, string>, shellHerdr: boolean, capture: AdoptionCapture | undefined) {
  const connectorJob = jobs.get(connectorLabel)!;
  if (capture !== undefined) {
    const declared = capture.connector.EnvironmentVariables as Record<string, string>;
    const values = new Map(Object.entries({ ...environment, CAIRN_INSTALLED_AGENT_KINDS: "claude,codex" }));
    connectorJob.environment = Object.fromEntries(Object.keys(declared).map(key => {
      const value = values.get(key);
      assert.ok(value, key);
      return [key, value];
    }));
    connectorJob.workingDirectory = root;
  }
  const herdrValues = { Label: herdr.label, ProgramArguments: herdr.programArguments, RunAtLoad: true, KeepAlive: false,
    LimitLoadToSessionType: "Aqua", StandardOutPath: join(root, "herdr.out"), StandardErrorPath: join(root, "herdr.err") };
  const herdrDefinition = replayPlist(capture?.herdr, herdrValues);
  const herdrMode = capture === undefined ? 0o600 : 0o644;
  const writeHerdrDefinition = (additional: Record<string, unknown> = {}) =>
    writeFile(jobs.get(herdr.label)!.path, JSON.stringify({ ...herdrDefinition, ...additional }), { mode: herdrMode });
  for (const job of jobs.values()) {
    if (shellHerdr && job.label === herdr.label) await writeHerdrDefinition();
    else {
      await mkdir(dirname(job.programArguments[1]), { recursive: true });
      await writeFile(job.programArguments[1], "");
      const values = { Label: job.label, ProgramArguments: job.programArguments, EnvironmentVariables: job.environment ?? environment,
        WorkingDirectory: job.workingDirectory, StandardOutPath: join(root, "connector.out"), StandardErrorPath: join(root, "connector.err") };
      await writeFile(job.path, JSON.stringify(replayPlist(job === connectorJob ? capture?.connector : undefined, values)), { mode: 0o600 });
    }
  }
  return writeHerdrDefinition;
}

async function qualificationFixture(context: TestContext, wrapper: boolean | AdoptionCapture = false) {
  const capture = typeof wrapper === "object" ? wrapper : undefined;
  const shellHerdr = wrapper !== false;
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-qualify-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const uid = process.getuid!();
  const domain = `gui/${uid}`;
  const connector = { label: "test.cai-4450.connector", programArguments: [process.execPath, join(root, "packages", "connector", "dist", "bin.js")] as const };
  const herdrProgram = join(root, ".local", "bin", "herdr");
  const herdrScript = capture === undefined ? `exec ${herdrProgram} server`
    : `${herdrProgram} server stop 2>/dev/null; sleep 1; exec ${herdrProgram} server`;
  const shell = capture !== undefined || process.platform === "darwin" ? "/bin/zsh" : "/bin/sh";
  const shellFlag = capture !== undefined ? "-lc" : shell === "/bin/zsh" ? "-fc" : "-c";
  const herdr = { label: "test.cai-4450.herdr", programArguments: shellHerdr
    ? [shell, shellFlag, herdrScript] as [string, string, string]
    : [process.execPath, join(root, "herdr-fixture.js"), "server"] as [string, string, string] };
  if (shellHerdr) {
    await mkdir(dirname(herdrProgram), { recursive: true });
    await symlink(process.execPath, herdrProgram);
  }
  const request = { connector, herdr, configPath: join(root, "cairn", "config.json"), sockets: [join(root, "state.sock"), join(root, "client.sock")] as const,
    managedLabels: ["test-cai-4450-managed-connector", "test-cai-4450-managed-herdr"] as const, hostPaths: [join(root, "fleet-state.json")], hostPorts: [45123] };
  const environment = { HOME: root, XDG_CONFIG_HOME: root, XDG_STATE_HOME: root, PATH: "/usr/bin:/bin" };
  const socketPid = new Map(request.sockets.map((path) => [path, 2102]));
  const jobs = new Map<string, Job>([connector, herdr].map((job, index) => [job.label, { ...job, pid: 2101 + index, path: join(root, job.label + ".plist") }]));
  jobs.get(connector.label)!.environment = { ...environment, CAIRN_AGY_PATH: "/opt/bin/agy", CAIRN_AGY_LAUNCHER_PATH: "/opt/bin/agy-launcher" };
  const writeHerdrDefinition = await writeJobFixtures(jobs, connector.label, herdr, root, environment, shellHerdr, capture);
  const loadedCapture = readFileSync(new URL("fixtures/launchd/connector-qualification.txt", import.meta.url), "utf8");
  const loadedPlist = (job: Job) => loadedCapture
    .replaceAll("<UID>", String(uid)).replaceAll("<LABEL>", job.label).replaceAll("<PID>", String(job.pid))
    .replaceAll("<NODE_BIN>", dirname(process.execPath)).replaceAll("<NODE>", job.programArguments[0]).replaceAll("<ROOT>", root)
    .replace(/^\tpath = .*$/mu, () => "\tpath = " + job.path)
    .replace(/^\targuments = \{[\s\S]*?^\t\}$/mu, () => "\targuments = {\n" + job.programArguments.map(arg => "\t\t" + arg + "\n").join("") + "\t}")
    .replace(/^\tenvironment = \{[\s\S]*?^\t\}$/mu, () => "\tenvironment = {\n" + Object.entries(job.environment ?? (shellHerdr && job.label === herdr.label ? {} : environment)).map(([key, value]) => "\t\t" + key + " => " + value + "\n").join("") + "\t}")
    .replace(/^\tworking directory = .*\n/mu, () => job.workingDirectory === undefined ? "" : `\tworking directory = ${job.workingDirectory}\n`);
  let inherited = "";
  let changingBirth = false;
  let bootSeconds = 0;
  let connectorReads = 0;
  let extraScalars = "";
  const userJobs = new Map<string, string>();
  const guiJobs = new Map<string, string>();
  const systemJobs = new Map<string, string>();
  const liveArguments = new Map<number, readonly string[]>(shellHerdr ? [[2102, [herdrProgram, "server"]]] : []);
  const livePrograms = new Map<number, string>();
  const socketInodes = new Map<string, number>();
  const listener = { pid: 2103, port: request.hostPorts[0], program: process.execPath, arguments: [process.execPath, "./bin.js"], present: false, changed: false, reads: 0 };
  const native = JSON.parse(
    readFileSync(new URL("fixtures/launchd/qualification-native-rows.json", import.meta.url), "utf8"),
  ) as { census: string; extensionCensus: string; ps: string; cwd: string; listener: string };
  const launchdRow = (label: string, pid: number, row = native.census) => row.replace("<LABEL>", label).replace("<PID>", String(pid)) + "\n";
  const servers = request.sockets.map(() => createServer());
  try {
    await Promise.all(servers.map(async (server, index) => {
      server.listen(request.sockets[index]);
      await once(server, "listening");
    }));
  } catch (error) {
    for (const server of servers) server.close();
    throw error;
  }
  const ok = (stdout: string): Promise<ToolRun> => Promise.resolve({ exitCode: 0, stdout, stderr: "" });
  const empty = { exitCode: 1, stdout: "", stderr: "" };
  function launchctl(target: string): Promise<ToolRun> {
    if (target === "system" || target === `user/${uid}`) {
      const labels = [...(target === "system" ? systemJobs : userJobs).keys()];
      return ok(`${target} = {\n\tservice count = ${labels.length}\n\tservices = {
${labels.map(label => launchdRow(label, 0, native.extensionCensus)).join("")}	}\n}
`);
    }
    if (target === domain) {
      return ok(`${domain} = {\n\tservice count = ${jobs.size + guiJobs.size}\n\tservices = {
${[...jobs.values()].map(job => launchdRow(job.label, job.pid)).join("")}${[...guiJobs.keys()].map(label => launchdRow(label, 0)).join("")}	}\n}
`);
    }
    const systemJob = target.startsWith("system/") ? systemJobs.get(target.slice("system/".length)) : undefined;
    if (systemJob !== undefined) return ok(systemJob);
    const userJob = target.startsWith(`user/${uid}/`) ? userJobs.get(target.split("/").at(-1)!) : undefined;
    if (userJob !== undefined) return ok(userJob);
    const guiLabel = target.slice(domain.length + 1);
    const guiJob = guiJobs.get(guiLabel);
    if (guiJob !== undefined) return ok(guiJob);
    const job = jobs.get(guiLabel);
    if (job === undefined) return Promise.resolve({ exitCode: 113, stdout: "", stderr: "Could not find service" });
    const reading = loadedPlist(job);
    return ok(job.label === connector.label
      ? reading.replace("SSH_AUTH_SOCK => <SSH_SOCKET>", "SSH_AUTH_SOCK => <SSH_SOCKET>" + inherited)
        .replace("\tprogram = ", extraScalars + "\tprogram = ")
      : reading);
  }
  function plutil(args: readonly string[], input: Buffer): Promise<ToolRun> {
    const value = JSON.parse(input.toString()) as Record<string, string | string[]>;
    if (args[0] === "-convert") return ok(input.toString());
    if (args[0] === "-lint") return Array.isArray(value) ? Promise.resolve(empty) : ok("<stdin>: OK\n");
    const key = args[1]!;
    const item = key.split(".").reduce<unknown>((object, part) => (object as Record<string, unknown> | undefined)?.[part], value);
    if (item === undefined) return Promise.resolve({ ...empty, stderr: "No value at that key path or invalid key path: " + key });
    if (args.includes("dictionary")) return ok(Object.keys(item as object).join("\n"));
    if (args[2] === "json") return ok(JSON.stringify(item));
    assert.ok(typeof item === "string");
    return ok(item);
  }
  async function ruby(args: readonly string[], target: string): Promise<ToolRun> {
    if (args.includes("-rsocket") && socketPid.has(target)) {
      const info = await stat(target, { bigint: true });
      return ok(`${socketPid.get(target)} ${uid} ${info.dev} ${info.ino + BigInt(socketInodes.get(target) ?? 0)}\n`);
    }
    const pid = Number(args.at(-2));
    const job = [...jobs.values()].find(candidate => candidate.pid === pid);
    const vector = liveArguments.get(pid) ?? job?.programArguments ?? listener.arguments;
    const moved = changingBirth && pid === jobs.get(connector.label)!.pid && connectorReads++ > 0
      || listener.changed && pid === listener.pid && listener.reads++ > 1;
    const argv = target === "argv" ? JSON.stringify(vector) + "\n" : "";
    const program = pid === listener.pid ? listener.program : livePrograms.get(pid) ?? process.execPath;
    return ok(`2 ${pid} ${uid} 1795461590 ${moved ? 345679 : 345678}\n${program}\n${argv}`);
  }
  const unrelatedShell = wrapper === true;
  function processList(args: readonly string[], target: string) {
    if (unrelatedShell && target === "uid=,args=" && args[2] === "2104") return ok(`0 ${shell} -c unrelated\n`);
    assert.equal(target, "pid=,uid=,comm=");
    const pids = [...jobs.values()].map(job => job.pid).concat(listener.present ? [listener.pid] : []);
    const rows = pids.map(pid => native.ps.replace("<PID>", String(pid)).replace("<UID>", String(uid))
      .replace("<PROGRAM>", basename(pid === listener.pid ? listener.program : process.execPath)));
    if (unrelatedShell) rows.push(`  2104 0 ${basename(shell)}`);
    return ok(rows.join("\n") + "\n");
  }
  function listeners(args: readonly string[]) {
    if (args.includes("cwd")) return ok(native.cwd.replace("<PID>", String(listener.pid)).replace("<CWD>", root));
    assert.ok(args.includes("-sTCP:LISTEN"));
    const ports = args.filter(arg => arg.startsWith("-iTCP:"));
    const port = String(listener.port);
    if (!listener.present || !ports.includes("-iTCP:" + port)) return empty;
    return { exitCode: ports.length === 1 ? 0 : 1, stderr: "",
      stdout: native.listener.replace("<PID>", String(listener.pid)).replace("<PORT>", port) };
  }
  const options: DarwinConnectorInspectionOptions = {
    platform: "darwin", userId: uid, agentsDirectory: root, systemAgentsDirectory: join(root, "system-agents"), systemDaemonsDirectory: join(root, "system-daemons"),
    async runTool(executable, args, input, selected) {
      const target = args.at(-1)!;
      if (executable.endsWith("/launchctl")) {
        const reply = await launchctl(target);
        const stdout = selected === undefined ? reply.stdout
          : reply.stdout.split("\n").map(selectLaunchdLine(selected)).filter(line => line !== undefined).join("\n");
        return { ...reply, stdout };
      }
      if (executable.endsWith("/plutil") && input !== undefined) return plutil(args, input);
      if (executable.endsWith("/sysctl")) return ok(bootedAt(bootSeconds));
      if (executable.endsWith("/ps")) return processList(args, target);
      if (executable.endsWith("/ruby")) return unrelatedShell && args.at(-2) === "2104" ? empty : ruby(args, target);
      if (executable.endsWith("/lsof")) return listeners(args);
      throw Error(`unexpected tool ${executable} ${args.join(" ")}`);
    },
  };
  context.after(() => Promise.all(servers.map(server => new Promise<void>(settle => server.close(() => settle())))));
  return { request, options, root, jobs, loadedPlist, socketPid, socketInodes, userJobs, guiJobs, systemJobs, liveArguments, livePrograms, writeHerdrDefinition, listener,
    setInherited: (value: string) => { inherited = value; }, setExtraScalars: (value: string) => { extraScalars = value; },
    setChangingBirth: (value: boolean) => { changingBirth = value; }, setBootSeconds: (value: number) => { bootSeconds = value; } };
}

const unixQualificationTest = { skip: process.platform === "win32" };

const unusedPid = 99_999_999;

void test("a process probe that fails reads as unknown, never as a live process", async () => {
  for (const failed of [{ exitCode: 1, stdout: "", stderr: "timed out" }, { exitCode: 0, stdout: "truncated", stderr: "" }]) {
    await assert.rejects(darwinProcessGone(process.pid, "darwin:100:2", () => Promise.resolve(failed)), /Cannot read process/u);
    assert.equal(await darwinProcessGone(unusedPid, "darwin:100:2", () => Promise.resolve(failed)), true);
    assert.equal(await darwinOwnerAlive({ pid: unusedPid, entrypoint: "/fixture/connector.js", startTime: "Thu Jan  1 00:01:40 1970" },
      () => Promise.resolve(failed)), false);
  }
  assert.equal(await darwinProcessGone(42, "darwin:100:2", () => Promise.resolve({ exitCode: 0, stdout: "2 42 501 100 2\n/fixture\n", stderr: "" })), false);
});

void test("an owner record names only the live process with its start second and entrypoint", unixQualificationTest, async () => {
  const owner = { pid: 42, entrypoint: "/fixture/connector.js", startTime: "Thu Jan  1 00:01:40 1970" };
  const probe = (seconds: number) => () => Promise.resolve({ exitCode: 0, stderr: "",
    stdout: `2 42 ${String(process.getuid!())} ${String(seconds)} 7\n/node\n["/node","/fixture/connector.js"]\n` });
  assert.equal(await darwinOwnerAlive(owner, probe(100)), true);
  assert.equal(await darwinOwnerAlive(owner, probe(101)), false);
  await assert.rejects(darwinOwnerAlive({ pid: 42, entrypoint: owner.entrypoint }, probe(100)), /start time/u);
});

void test("another user's process is never ours", { skip: process.platform !== "darwin" }, async () => {
  assert.equal(await darwinOwnerAlive({ pid: 1, entrypoint: "/fixture/connector.js", startTime: "Thu Jan  1 00:00:00 1970" }), false);
  assert.equal(await darwinProcessGone(1, "darwin:1:1"), true);
  assert.equal(processExited(1), true);
});

void test("Darwin qualifies an Aqua Herdr job without an environment only for supported Herdr wrappers", unixQualificationTest, async (context) => {
  const fixture = await qualificationFixture(context, true);
  const outcome = await qualifyDarwinConnector(fixture.request, fixture.options);
  assert.equal(outcome.status, "qualified", JSON.stringify(outcome));
  assert.equal(outcome.herdr.program, await realpath(process.execPath));
  const extraPlist = join(fixture.root, "extra-host.plist");
  await writeFile(extraPlist, JSON.stringify({ Label: "extra-host",
    ProgramArguments: ["/bin/sh", "-c", "exec /opt/other/bin/herdr server"] }), { mode: 0o600 });
  assert.deepEqual(await qualifyDarwinConnector(fixture.request, fixture.options),
    { status: "refused", reason: "job-unreadable", subject: extraPlist, jobLabel: "extra-host" });
  await rm(extraPlist);
  const { programArguments } = fixture.request.herdr;
  const script = programArguments[2];
  const prefixed = script.replace(/^exec (\S+) /u, "$1 server stop 2>/dev/null; sleep 1; exec $1 ");
  const { label, plistPath, plistDigest, pid, program } = outcome.herdr;
  let loadedProgram = programArguments[0];
  let loadedPid = pid;
  const manager = { inspect: () => Promise.resolve({ status: "present", name: label, definitions: [{ path: plistPath, text: "" }],
    loaded: true, running: true, pid: loadedPid, loadedProgram } as const) };
  const verify = (expected: typeof outcome.herdr | "requalify" | undefined = outcome.herdr) =>
    verifyDarwinHerdrOwner(manager, { label, plistPath, definitionDigest: plistDigest, programPath: program },
      outcome.sockets, { runTool: fixture.options.runTool, runPlist: fixture.options.runTool }, expected);
  assert.equal(await verify(), true);
  const herdrJob = fixture.jobs.get(label)!;
  loadedPid = herdrJob.pid = pid + 3;
  fixture.liveArguments.set(loadedPid, fixture.liveArguments.get(pid)!);
  for (const path of fixture.request.sockets) fixture.socketPid.set(path, loadedPid);
  assert.equal(await verify("requalify"), true, "recovery can prove a new Herdr PID");
  assert.equal(await verify(), false, "handoff still requires the original PID");
  programArguments[2] = prefixed;
  assert.equal(await verify("requalify"), false, "recovery checks the loaded wrapper");
  programArguments[2] = script;
  await context.test("Darwin Herdr requalification refuses two paths to one live socket", async () => {
    const [primarySocket, secondarySocket] = fixture.request.sockets;
    const savedSocket = join(fixture.root, "saved.sock");
    await rename(secondarySocket, savedSocket);
    await link(primarySocket, secondarySocket);
    try {
      assert.equal(await verify("requalify"), false);
    } finally {
      await rename(savedSocket, secondarySocket);
    }
  });
  loadedPid = herdrJob.pid = pid;
  for (const path of fixture.request.sockets) fixture.socketPid.set(path, pid);
  loadedProgram = program;
  assert.equal(await verify(), false, "loaded direct job differs from the checked wrapper");
  const refusal = { status: "refused", reason: "job-unreadable", subject: fixture.request.herdr.label };
  for (const additional of [{ Program: "/bin/echo" }, { LimitLoadToSessionType: ["Aqua", "System"] }, { EnvironmentVariables: "invalid" }]) {
    await fixture.writeHerdrDefinition(additional);
    assert.deepEqual(await qualifyDarwinConnector(fixture.request, fixture.options), refusal);
  }
  await fixture.writeHerdrDefinition({ LimitLoadToSessionType: ["Aqua", "Background", "LoginWindow"] });
  assert.equal((await qualifyDarwinConnector(fixture.request, fixture.options)).status, "qualified");
  fixture.livePrograms.set(2102, "/bin/echo");
  assert.deepEqual(await qualifyDarwinConnector(fixture.request, fixture.options), refusal);
  fixture.livePrograms.clear();
  if (process.platform === "darwin") programArguments[1] = "-lc";
  for (const unsupported of [
    prefixed.replaceAll(/\/[^ ]+\/herdr/gu, "/other/bin/herdr"),
    prefixed.replace(/(exec )\S+/u, "$1/other/bin/herdr"),
    prefixed.replace("sleep 1", "sleep 1; /bin/echo"),
  ]) {
    programArguments[2] = unsupported;
    await fixture.writeHerdrDefinition();
    assert.deepEqual(await qualifyDarwinConnector(fixture.request, fixture.options), refusal);
  }
});

void test("Darwin qualifies the captured Mac jobs with an execed Herdr", unixQualificationTest, async context => {
  for (const machine of ["m5", "host-mac"]) {
    const capture = JSON.parse(readFileSync(new URL(`fixtures/launchd/adoption-${machine}.json`, import.meta.url), "utf8")) as AdoptionCapture;
    const fixture = await qualificationFixture(context, capture);
    const qualify = () => qualifyDarwinConnector(fixture.request, fixture.options);
    const result = await qualify();
    assert.equal(result.status, "qualified", `${machine}: ${JSON.stringify(result)}`);
    assert.equal(result.herdr.pid, 2102, machine);
    assert.equal(result.sockets.length, 2, machine);
  }
});

void test("Darwin qualifies the expected loaded connector", unixQualificationTest, async (context) => {
  const fixture = await qualificationFixture(context);
  const label = "printer-status";
  const target = `user/${fixture.options.userId}/${label}`;
  fixture.userJobs.set(label, `${target} = {\n\tpath = ${fixture.root}/restricted/missing.plist\n\tprogram = /usr/bin/true\n}\n`);
  await writeFile(join(fixture.root, "schedule.plist"), '[{"Minute":12},{"Hour":9,"Weekday":2}]');
  fixture.listener.present = true;
  const outcome = await qualifyDarwinConnector(fixture.request, fixture.options);
  assert.equal(outcome.status, "qualified", JSON.stringify(outcome));
  assert.equal(outcome.connector.pid, 2101);
  assert.equal(outcome.connector.birth, "darwin:1795461590:345678");
  assert.deepEqual(outcome.sockets, await Promise.all(fixture.request.sockets.map(async path => {
    const info = await stat(path, { bigint: true });
    return { path, device: String(info.dev), inode: String(info.ino) };
  })));
  fixture.listener.changed = true;
  assert.deepEqual(await qualifyDarwinConnector(fixture.request, fixture.options),
    { status: "refused", reason: "inventory-unreadable", subject: "PID 2103 host listener" });
});

void test("Darwin requires a foreign launchd record for an unreadable system plist", {
  skip: unixQualificationTest.skip || process.getuid?.() === 0,
}, async context => {
  const fixture = await qualificationFixture(context);
  const label = "com.example.foreign.helper";
  const target = `system/${label}`;
  const directory = fixture.options.systemDaemonsDirectory!;
  const path = join(directory, label + ".plist");
  await mkdir(directory);
  await writeFile(path, "unreadable system definition", { mode: 0o000 });
  await assert.rejects(readFile(path), { code: "EACCES" });
  const setRecord = (program: string, definition = path) => fixture.systemJobs.set(label,
    `${target} = {\n\tpath = ${definition}\n\ttype = LaunchDaemon\n\tstate = spawn scheduled\n\tprogram = ${program}\n}\n`);
  setRecord("/Library/PrivilegedHelperTools/com.example.foreign.helper");
  fixture.setBootSeconds(Math.ceil((await stat(path)).ctimeMs / 1_000) + 1);
  const qualify = () => qualifyDarwinConnector(fixture.request, fixture.options);
  assert.equal((await qualify()).status, "qualified");
  const unreadable = { status: "refused", reason: "inventory-unreadable", subject: path, jobLabel: label };
  for (const [name, change] of [
    ["wrong plist", () => setRecord("/Library/PrivilegedHelperTools/com.example.foreign.helper", path + ".other")],
    ["wrong helper", () => setRecord("/opt/unrelated/helper")],
    ["missing job", () => fixture.systemJobs.delete(label)],
    ["post-boot change", () => { setRecord("/Library/PrivilegedHelperTools/com.example.foreign.helper"); fixture.setBootSeconds(1); }],
  ] as const) {
    change();
    assert.deepEqual(await qualify(), unreadable, name);
  }
  setRecord("/opt/tools/herdr");
  assert.deepEqual(await qualify(), { ...unreadable, reason: "host-present" });
});

void test("Darwin qualifies a standalone publisher job but refuses a Cairn-managed publisher", unixQualificationTest, async context => {
  const fixture = await qualificationFixture(context);
  const label = LEGACY_SNAPSHOT_PRODUCER_LABEL;
  const path = join(fixture.root, label + ".plist");
  const publisherScript = join(fixture.root, "tools", "aidb-corpus", "bin", "install.mts");
  await mkdir(dirname(publisherScript), { recursive: true });
  await writeFile(publisherScript, "");
  const programArguments = [process.execPath, publisherScript] as const;
  const job = { label, pid: 2104, path, programArguments };
  fixture.jobs.set(label, job);
  const definition = { Label: label, ProgramArguments: programArguments, EnvironmentVariables: { HOME: fixture.root } };
  await writeFile(path, JSON.stringify(definition), { mode: 0o600 });
  const forwarder = "com.cairn.corpus-forward-interim";
  const forwarderTarget = `user/${fixture.options.userId}/${forwarder}`;
  fixture.userJobs.set(forwarder, `${forwarderTarget} = {\n\tprogram = /usr/bin/ssh\n\targuments = {\n\t\t/usr/bin/ssh\n\t\t-n\n\t\t-N\n\t\t-T\n\t\t-L\n\t\t127.0.0.1:${DEFAULT_INSTALL_SIDECAR_PORT}:127.0.0.1:${DEFAULT_INSTALL_SIDECAR_PORT}\n\t\tcorpus-host\n\t}\n}\n`);
  await writeFile(join(fixture.root, "com.aidb.backup.watch.plist"),
    JSON.stringify({ Label: "com.aidb.backup.watch", ProgramArguments: ["/usr/bin/true"] }));
  fixture.listener.present = true;
  fixture.listener.port = DEFAULT_INSTALL_SIDECAR_PORT;
  fixture.listener.program = "/usr/bin/ssh";
  let publisherCurrent = true;
  const standalonePublisher = { home: fixture.root, path: join(fixture.root, "publisher.json"), verify: () => Promise.resolve(publisherCurrent) };
  const qualify = () => qualifyDarwinConnector({ ...fixture.request, standalonePublisher }, fixture.options);
  const outcome = await qualify();
  assert.equal(outcome.status, "qualified", JSON.stringify(outcome));
  const guiJob = `gui/${fixture.options.userId}/${label}`;
  const userJob = `user/${fixture.options.userId}/${label}`;
  const redirectedEnvironments: [string, Readonly<Record<string, string>>][] = [
    ["corpus config", { HOME: fixture.root, AIDB_CORPUS_CONFIG: "/fixture/other.json" }],
    ["Node startup", { HOME: fixture.root, NODE_OPTIONS: "--import=/fixture/preload.mjs" }],
    ["dynamic loader", { HOME: fixture.root, DYLD_INSERT_LIBRARIES: "/fixture/inert.dylib" }],
    ["different home", { HOME: join(fixture.root, "other-home") }],
  ];
  for (const [name, environment] of redirectedEnvironments) {
    fixture.jobs.set(label, { ...job, environment });
    assert.deepEqual(await qualify(), { status: "refused", reason: "host-present", subject: guiJob }, name);
  }
  fixture.jobs.delete(label);
  fixture.userJobs.set(label, fixture.loadedPlist(job).replace(guiJob, userJob));
  assert.deepEqual(await qualify(), { status: "refused", reason: "host-present", subject: userJob });
  fixture.userJobs.delete(label);
  fixture.jobs.set(label, { ...job, path: join(fixture.root, "other", label + ".plist") });
  assert.deepEqual(await qualify(), { status: "refused", reason: "host-present", subject: `gui/${fixture.options.userId}/${label}` });
  fixture.jobs.set(label, job);
  fixture.liveArguments.set(job.pid, [process.execPath, "/other/bin.js"]);
  assert.deepEqual(await qualify(), { status: "refused", reason: "job-unreadable", subject: `gui/${fixture.options.userId}/${label}` });
  fixture.liveArguments.delete(job.pid);
  fixture.jobs.delete(label);
  assert.equal((await qualify()).status, "qualified");
  const hostScript = join(fixture.root, "packages", "sidecar", "dist", "bin.js");
  await mkdir(dirname(hostScript), { recursive: true });
  await writeFile(hostScript, "");
  await rm(publisherScript);
  await symlink(hostScript, publisherScript);
  assert.deepEqual(await qualify(), { status: "refused", reason: "host-present", subject: path, jobLabel: label });
  fixture.jobs.set(label, job);
  assert.deepEqual(await qualify(), { status: "refused", reason: "host-present", subject: guiJob });
  fixture.jobs.delete(label);
  await rm(publisherScript);
  await writeFile(publisherScript, "");
  assert.deepEqual(await qualifyDarwinConnector(fixture.request, fixture.options), { status: "refused", reason: "host-present", subject: path, jobLabel: label });
  publisherCurrent = false;
  assert.deepEqual(await qualify(), { status: "refused", reason: "host-present", subject: standalonePublisher.path });
  publisherCurrent = true;
  const wrongDefinitions: readonly (readonly [string, { Label: string; ProgramArguments: readonly string[] }])[] = [
    ...redirectedEnvironments.map(([name, environment]) => [name, { ...definition, EnvironmentVariables: environment }] as const),
    ["foreign label", { ...definition, Label: "foreign-label", ProgramArguments: ["/usr/bin/true"] }],
    ["wrong command", { ...definition, ProgramArguments: [process.execPath, "/other/bin.js"] }],
  ];
  for (const [name, plist] of wrongDefinitions) {
    await writeFile(path, JSON.stringify(plist));
    assert.deepEqual(await qualify(), { status: "refused", reason: "host-present", subject: path, jobLabel: plist.Label }, name);
  }
  const managed = join(fixture.root, SNAPSHOT_PRODUCER_LABEL + ".plist");
  await rm(path);
  await writeFile(managed, JSON.stringify({ Label: SNAPSHOT_PRODUCER_LABEL, ProgramArguments: ["/usr/bin/true"] }));
  assert.deepEqual(await qualify(), { status: "refused", reason: "host-present", subject: managed, jobLabel: SNAPSHOT_PRODUCER_LABEL });
  await rm(managed);
  const custom = join(fixture.root, "custom-publisher.plist");
  await writeFile(custom, JSON.stringify(definition));
  assert.deepEqual(await qualify(), { status: "refused", reason: "host-present", subject: custom, jobLabel: label });
  await rm(custom);
  const systemJob = join(fixture.options.systemDaemonsDirectory!, label + ".plist");
  await mkdir(dirname(systemJob));
  await writeFile(systemJob, JSON.stringify(definition));
  assert.deepEqual(await qualify(), { status: "refused", reason: "host-present", subject: systemJob, jobLabel: label });
});

void test("Darwin refuses a stopped custom host", unixQualificationTest, async (context) => {
  const fixture = await qualificationFixture(context);
  const plist = join(fixture.root, "custom-host.plist");
  await writeFile(plist, JSON.stringify({ Label: "printer-helper", ProgramArguments: [process.execPath, join(fixture.root, "packages", "sidecar", "dist", "bin.js")] }));
  assert.deepEqual(await qualifyDarwinConnector(fixture.request, fixture.options), { status: "refused", reason: "host-present", subject: plist, jobLabel: "printer-helper" });
  await rm(plist);
  const target = `user/${fixture.options.userId}/printer-helper`;
  fixture.userJobs.set("printer-helper", `${target} = {\n\tprogram = ${process.execPath}\n\tworking directory = ${fixture.root}\n\targuments = {\n\t\t${process.execPath}\n\t\t--conditions\n\t\tproduction\n\t\t--enable-source-maps\n\t\tpackages/notify/dist/bin.js\n\t}\n}\n`);
  assert.deepEqual(await qualifyDarwinConnector(fixture.request, fixture.options), { status: "refused", reason: "host-present", subject: target });
  fixture.userJobs.clear();
  fixture.listener.present = true;
  fixture.listener.arguments = [process.execPath, "--inspect=0", "other checkout/packages/model-relay/dist/bin.js"];
  assert.deepEqual(await qualifyDarwinConnector(fixture.request, fixture.options),
    { status: "refused", reason: "host-present", subject: "PID 2103" });
  fixture.listener.program = join(fixture.root, "cloudflared");
  fixture.listener.arguments = [fixture.listener.program, "--config=cairn/cloudflared.yml", "tunnel", "run", "test"];
  assert.deepEqual(await qualifyDarwinConnector(fixture.request, fixture.options),
    { status: "refused", reason: "host-present", subject: "PID 2103" });
});

void test("Darwin refuses a foreign socket", unixQualificationTest, async (context) => {
  const fixture = await qualificationFixture(context);
  const path = fixture.request.sockets[0];
  fixture.socketPid.set(path, 2101);
  assert.deepEqual(await qualifyDarwinConnector(fixture.request, fixture.options), { status: "refused", reason: "socket-unqualified", subject: path });
  fixture.socketPid.set(path, 2102);
  fixture.socketInodes.set(path, 1);
  assert.deepEqual(await qualifyDarwinConnector(fixture.request, fixture.options), { status: "refused", reason: "socket-unqualified", subject: path });
});

void test("Darwin refuses when relevant evidence is unreadable", unixQualificationTest, async (context) => {
  const fixture = await qualificationFixture(context);
  const path = join(fixture.root, fixture.request.connector.label + ".plist");
  const outcome = { status: "refused", reason: "job-unreadable", subject: fixture.request.connector.label };
  for (const inherited of ["PATH => /first\n\t\tPATH => /second", "MODELS_ENV => /other", "CODEX_HOME => /other",
    "CLAUDE_CONFIG_DIR => /other", "PROCESS_LAUNCHED_BY_Q => 1", "ANTHROPIC_API_KEY => fixture-secret"]) {
    fixture.setInherited("\n\t\t" + inherited);
    assert.deepEqual(await qualifyDarwinConnector(fixture.request, fixture.options), outcome, inherited.split(" => ")[0]);
  }
  fixture.setInherited("");
  fixture.setExtraScalars("\tworking directory = /first\n\tworking directory = /second\n");
  assert.deepEqual(await qualifyDarwinConnector(fixture.request, fixture.options),
    { ...outcome, subject: `gui/${fixture.options.userId}/${fixture.request.connector.label}` });
  fixture.setExtraScalars("");
  const [program, ...args] = fixture.request.herdr.programArguments;
  fixture.liveArguments.set(2102, [program, args.join(" ")]);
  assert.deepEqual(await qualifyDarwinConnector(fixture.request, fixture.options),
    { ...outcome, subject: fixture.request.herdr.label });
  fixture.liveArguments.clear();
  fixture.setChangingBirth(true);
  assert.deepEqual(await qualifyDarwinConnector(fixture.request, fixture.options),
    { status: "refused", reason: "job-changed", subject: fixture.request.connector.label });
  fixture.setChangingBirth(false);
  await writeFile(path, "malformed plist");
  assert.deepEqual(await qualifyDarwinConnector(fixture.request, fixture.options), { status: "refused", reason: "job-unreadable", subject: fixture.request.connector.label });
});

void test("Darwin launchd capture retains override names and drops unrelated values", () => {
  const select = selectLaunchdLine(new Set(["pid", "arguments", "inherited environment"]));
  const output = [ "gui/501/fixture = {", "\tenvironment = {", "\t\tUNRELATED_TOKEN => fixture-secret", "\t}",
    "\tinherited environment = {", "\t\tCODEX_HOME => /fixture-secret", "\t}", "\tpid = 2101", "}" ]
    .map(select).filter(line => line !== undefined);
  assert.deepEqual(output, [ "gui/501/fixture = {", "\tinherited environment = {", "\t\tCODEX_HOME => ", "\t}", "\tpid = 2101", "}" ]);
});

type WinnerLayout = Readonly<{ root: string; shim: string; native: string; node: string; tools: string }>;

async function winnerLayout(context: TestContext): Promise<WinnerLayout> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-winners-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const layout = { root, shim: join(root, "shim"), native: join(root, "local-bin"), node: join(root, "node"), tools: join(root, "tools") };
  for (const directory of [layout.shim, layout.native, layout.node, layout.tools]) await mkdir(directory);
  for (const executable of [join(layout.shim, "claude"), join(layout.native, "claude"), join(layout.tools, "codex")]) {
    await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  }
  return layout;
}

/** A login shell whose PATH lists `order`; each command resolves to the first directory holding it. */
function loginLookup(order: readonly string[]): AgentCliResolver {
  return command => {
    const directory = order.find(entry => existsSync(join(entry, command)));
    return Promise.resolve(directory === undefined ? { found: false, command, absent: true, detail: "not found" }
      : { found: true, command, directory, executable: join(directory, command), searchPath: order });
  };
}

/** Launchd that reports the loaded job's PATH from the definition it bootstrapped. */
async function winnerLaunchd(context: TestContext, layout: WinnerLayout, lookup: { current: AgentCliResolver }, onBootstrap?: () => Promise<void>) {
  const agentsDirectory = join(layout.root, "agents");
  await mkdir(agentsDirectory);
  const calls: string[] = [];
  let loadedPath: string | undefined;
  const manager = createLaunchdServiceManager({
    platform: "darwin", userId: USER_ID, agentsDirectory, resolveAgentCli: command => lookup.current(command), pauseBetweenChecks: async () => {},
    probeProcess() {
      if (loadedPath === undefined) throw Object.assign(new Error("Process exited"), { code: "ESRCH" });
      return true;
    },
    async runTool(_tool, args) {
      calls.push(String(args[0]));
      if (args[0] === "-convert") return { exitCode: 0, stdout: '{"KeepAlive":true}', stderr: "" };
      if (args[0] === "bootstrap") {
        await onBootstrap?.();
        const plist = await readFile(String(args[2]), "utf8");
        // Echo the loaded job's PATH and any Antigravity pair the definition carries.
        loadedPath = [writtenPath(plist).join(":"), ...[...plist.matchAll(/<key>(CAIRN_AGY_(?:LAUNCHER_)?PATH)<\/key><string>([^<]*)<\/string>/gu)].map(([, key, value]) => `\t\t${key} => ${value}`)].join("\n");
      }
      if (args[0] === "bootout") loadedPath = undefined;
      if (args[0] === "print") {
        if (loadedPath === undefined) return { exitCode: 113, stdout: "", stderr: "Could not find service" };
        return { exitCode: 0, stderr: "", stdout: `gui/${USER_ID}/${LABEL} = {\n\tpath = ${join(agentsDirectory, LABEL + ".plist")}\n\tstate = running\n\tpid = 2101\n\tenvironment = {\n\t\tPATH => ${loadedPath}\n\t}\n}\n` };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  context.after(() => { loadedPath = undefined; });
  return { manager, calls, definitionPath: join(agentsDirectory, `${LABEL}.plist`) };
}

function winnerSpec(layout: WinnerLayout, overrides: Partial<ServiceSpec> = {}): ServiceSpec {
  return spec({ program: join(layout.node, "node"), environment: { XDG_STATE_HOME: "/fixture-secret-state" }, ...overrides });
}

/** The snapshot an upgrade reads: the prior definition plus each kind from the login PATH `after` and the prior PATH. */
async function upgradeSnapshot(prior: ServiceDefinition, after: readonly string[]): Promise<ConnectorSnapshot> {
  const login = await Promise.all(["claude", "codex"].map(command => loginLookup(after)(command)));
  const agents = launchdPriorAgents(prior.text);
  assert.ok(agents !== undefined, "the prior definition has a readable PATH");
  return { prior, kinds: connectorAgentKinds(login, agents, priorPathLookups(agents, login)) };
}

async function upgradeWith(context: TestContext, layout: WinnerLayout, before: readonly string[], after: readonly string[], overrides: Partial<ServiceSpec> = {}) {
  const lookup = { current: loginLookup(before) };
  const launchd = await winnerLaunchd(context, layout, lookup);
  assert.equal((await launchd.manager.register(winnerSpec(layout, overrides))).outcome, "registered");
  const prior = { path: launchd.definitionPath, text: await readFile(launchd.definitionPath, "utf8") };
  lookup.current = loginLookup(after);
  const snapshot = await upgradeSnapshot(prior, after);
  const upgrade = winnerSpec(layout, { ...overrides, connectorSnapshot: snapshot });
  const rendered = await launchd.manager.render(upgrade);
  launchd.calls.length = 0;
  const planned = (definitions: readonly ServiceDefinition[]) => ({ ...upgrade, connectorSnapshot: { ...snapshot, planned: definitions } });
  return { ...launchd, prior, snapshot, upgrade, rendered, planned };
}

void test("a member upgrade keeps the claude that the connector's PATH already resolved", { skip: process.platform === "win32" }, async context => {
  const cases = [
    { name: "login PATH now lists the native directory first", after: (l: WinnerLayout) => [l.native, l.shim, l.tools], outcome: "kept" },
    { name: "login PATH no longer lists the shim", after: (l: WinnerLayout) => [l.native, l.tools], outcome: "kept" },
  ];
  for (const { name, after, outcome } of cases) {
    const layout = await winnerLayout(context);
    const { manager, prior, planned, rendered, calls } = await upgradeWith(context, layout, [layout.shim, layout.native, layout.tools], after(layout));
    assert.ok(rendered.status === "rendered", `${name}: ${JSON.stringify(rendered)}`);
    const replaced = await manager.replace(planned(rendered.definitions));
    assert.equal(replaced.outcome, "replaced", `${name}: ${JSON.stringify(replaced)}`);
    const path = writtenPath(await readFile(prior.path, "utf8"));
    const claude = resolveServiceAgentCli("claude", { PATH: path.join(":") });
    assert.equal(claude.found ? claude.executable : claude.detail, join(layout.shim, "claude"), name);
    assert.deepEqual(rendered.agentWinners?.find(winner => winner.command === "claude"),
      { command: "claude", executable: join(layout.shim, "claude"), outcome }, name);
    assert.ok(path.includes(layout.native) && path.indexOf(layout.shim) < path.indexOf(layout.native), `${name}: the native claude stays reachable behind the shim`);
    assert.ok(calls.includes("print"), `${name}: the loaded PATH was read back`);
  }
});

void test("a node directory that now holds a claude does not take over the connector's claude", { skip: process.platform === "win32" }, async context => {
  const layout = await winnerLayout(context);
  const order = [layout.shim, layout.native, layout.tools];
  const lookup = { current: loginLookup(order) };
  const { manager, definitionPath } = await winnerLaunchd(context, layout, lookup);
  assert.equal((await manager.register(winnerSpec(layout))).outcome, "registered");
  const prior = { path: definitionPath, text: await readFile(definitionPath, "utf8") };
  // A Node upgrade moves the program to a new prefix, which may hold its own global claude.
  const upgradedNode = join(layout.root, "node-next");
  lookup.current = loginLookup([layout.native, layout.tools]);
  await mkdir(upgradedNode);
  await writeFile(join(upgradedNode, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const rendered = await manager.render(winnerSpec(layout, { program: join(upgradedNode, "node"), connectorSnapshot: await upgradeSnapshot(prior, [layout.native, layout.tools]) }));
  assert.ok(rendered.status === "rendered" && rendered.environment !== undefined, JSON.stringify(rendered));
  assert.deepEqual(rendered.agentWinners?.find(winner => winner.command === "claude"), { command: "claude", executable: join(layout.shim, "claude"), outcome: "kept" });
  const path = rendered.environment.PATH.split(":");
  assert.ok(path.indexOf(layout.shim) < path.indexOf(upgradedNode));
});

void test("an upgrade that cannot keep every prior agent CLI refuses before stopping the connector", { skip: process.platform === "win32" }, async context => {
  const layout = await winnerLayout(context);
  await writeFile(join(layout.shim, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const { manager, prior, upgrade, calls } = await upgradeWith(context, layout, [layout.tools, layout.shim, layout.native], [layout.native, layout.tools, layout.shim]);
  // The codex the snapshot read is gone by the time the connector is rendered.
  await rm(join(layout.tools, "codex"));
  const rendered = await manager.render(upgrade);
  calls.length = 0;
  assert.ok(rendered.status === "refused", JSON.stringify(rendered));
  const refusal = await manager.replace(upgrade);
  assert.ok(refusal.outcome === "refused" && refusal.reason === "agent-cli-changed", JSON.stringify(refusal));
  assert.deepEqual({ command: refusal.command, from: refusal.from, to: refusal.to }, { command: "codex", from: join(layout.tools, "codex"), to: join(layout.shim, "codex") });
  assert.equal(await readFile(prior.path, "utf8"), prior.text);
  assert.ok(!calls.includes("bootout") && !calls.includes("bootstrap"), calls.join(","));
  const priorPath = writtenPath(prior.text).join(":");
  for (const output of [rendered.message, JSON.stringify(refusal)]) {
    assert.ok(!output.includes("/fixture-secret-state") && !output.includes(priorPath), output);
  }
});

void test("a codex-only connector upgrades without a claude", { skip: process.platform === "win32" }, async context => {
  const layout = await winnerLayout(context);
  await rm(join(layout.shim, "claude"));
  await rm(join(layout.native, "claude"));
  const codexOnly = { agentCommands: ["codex"], environment: { XDG_STATE_HOME: "/fixture-secret-state", CAIRN_INSTALLED_AGENT_KINDS: "codex" } };
  const { manager, planned, rendered } = await upgradeWith(context, layout, [layout.tools], [layout.native, layout.tools], codexOnly);
  assert.ok(rendered.status === "rendered", JSON.stringify(rendered));
  assert.deepEqual(rendered.agentWinners, [{ command: "codex", executable: join(layout.tools, "codex"), outcome: "unchanged" }]);
  const replaced = await manager.replace(planned(rendered.definitions));
  assert.equal(replaced.outcome, "replaced", JSON.stringify(replaced));
});

void test("a kept-winner replacement refuses when the definition or its render moved after planning", { skip: process.platform === "win32" }, async context => {
  const layout = await winnerLayout(context);
  const { manager, prior, snapshot, upgrade, rendered, calls } = await upgradeWith(context, layout, [layout.shim, layout.native, layout.tools], [layout.native, layout.shim, layout.tools]);
  assert.ok(rendered.status === "rendered");
  const moved = [
    { ...snapshot, prior: { ...prior, text: prior.text.replace("RunAtLoad", "RunAtLoad ") }, planned: rendered.definitions },
    { ...snapshot, planned: [{ ...rendered.definitions[0]!, text: rendered.definitions[0]!.text.replace("RunAtLoad", "RunAtLoad ") }] },
  ];
  for (const connectorSnapshot of moved) {
    const result = await manager.replace({ ...upgrade, connectorSnapshot });
    assert.ok(result.outcome === "refused" && result.reason === "replacement-blocked", JSON.stringify(result));
  }
  assert.equal(await readFile(prior.path, "utf8"), prior.text);
  assert.ok(!calls.includes("bootout") && !calls.includes("bootstrap") && !calls.includes("-lint"), calls.join(","));
});

void test("a kept claude refuses when the login shell no longer lists the claude it may wrap", { skip: process.platform === "win32" }, async context => {
  const layout = await winnerLayout(context);
  const { rendered } = await upgradeWith(context, layout, [layout.shim, layout.native, layout.tools], [layout.tools]);
  assert.ok(rendered.status === "refused", JSON.stringify(rendered));
  assert.equal(rendered.message, `${LABEL}: keeping ${join(layout.shim, "claude")} needs ${layout.native} on PATH`);
});

void test("a paired upgrade reads its kept claude back from the loaded job", { skip: process.platform === "win32" }, async context => {
  const layout = await winnerLayout(context);
  const antigravityPaths = { binary: join(layout.tools, "agy"), launcher: join(layout.tools, "agy-launcher") };
  for (const path of Object.values(antigravityPaths)) await writeFile(path, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const lookup = { current: loginLookup([layout.shim, layout.native, layout.tools]) };
  let removeShim = false;
  const { manager, definitionPath } = await winnerLaunchd(context, layout, lookup, async () => { if (removeShim) await rm(join(layout.shim, "claude"), { force: true }); });
  assert.equal((await manager.register(winnerSpec(layout, { antigravityPaths }))).outcome, "registered");
  const prior = { path: definitionPath, text: await readFile(definitionPath, "utf8") };
  lookup.current = loginLookup([layout.native, layout.shim, layout.tools]);
  const snapshot = await upgradeSnapshot(prior, [layout.native, layout.shim, layout.tools]);
  const upgrade = winnerSpec(layout, { antigravityPaths, connectorSnapshot: snapshot });
  const rendered = await manager.render(upgrade);
  assert.ok(rendered.status === "rendered", JSON.stringify(rendered));
  removeShim = true;
  const replaced = await manager.replace({ ...upgrade, connectorSnapshot: { ...snapshot, planned: rendered.definitions } }, undefined, { expectedDefinitions: [prior] });
  assert.ok(replaced.outcome === "failed" && replaced.step === "verify", JSON.stringify(replaced));
  assert.match(replaced.message, /does not resolve claude/u);
});

void test("a kept claude shim keeps the claude it finds next", { skip: process.platform === "win32" }, async context => {
  const layout = await winnerLayout(context);
  const [older, newer] = [join(layout.root, "old-bin"), join(layout.root, "new-bin")];
  for (const directory of [older, newer]) {
    await mkdir(directory);
    await writeFile(join(directory, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  }
  const { rendered } = await upgradeWith(context, layout, [layout.shim, older, newer, layout.tools], [layout.shim, newer, older, layout.tools]);
  assert.ok(rendered.status === "rendered" && rendered.environment !== undefined, JSON.stringify(rendered));
  const path = rendered.environment.PATH.split(":");
  assert.ok(path.indexOf(older) < path.indexOf(newer), `the shim's next claude moved: ${path.join(":")}`);
});

void test("an upgrade snapshot answers each kind from one login and one prior PATH read", () => {
  const prior = { path: "/prior/bin:/usr/bin", kinds: ["claude"] };
  const login = {
    found: { found: true, command: "claude", directory: "/login/bin", executable: "/login/bin/claude", searchPath: ["/login/bin"] },
    absent: { found: false, command: "claude", absent: true, detail: "not found" },
    unknown: { found: false, command: "claude", timedOut: true, detail: "lookup timed out" },
    deselected: { found: false, command: "claude", deselected: true, detail: "Not selected" },
  } as const;
  const priorRead = {
    found: { found: true, command: "claude", directory: "/prior/bin", executable: "/prior/bin/claude", environment: {}, alternates: ["/usr/bin/claude"] },
    absent: { found: false, command: "claude", absent: true, detail: "Service PATH did not contain claude" },
    unknown: { found: false, command: "claude", detail: "/prior/bin/claude is not an executable file" },
    unread: undefined,
  } as const;
  const kept = { executable: "/prior/bin/claude", alternateDirectories: ["/usr/bin"] };
  const viaLogin = { status: "found", via: "login", lookup: login.found };
  const rows: readonly (readonly [keyof typeof login, keyof typeof priorRead | "unlisted", unknown])[] = [
    ["found", "unlisted", viaLogin],
    ["absent", "unlisted", { status: "absent", command: "claude" }],
    ["unknown", "unlisted", { status: "absent", command: "claude" }],
    ["deselected", "found", { status: "absent", command: "claude" }],
    ["deselected", "absent", { status: "absent", command: "claude" }],
    ["found", "found", { ...viaLogin, prior: kept }],
    ["found", "absent", viaLogin],
    ["found", "unknown", { status: "unknown", command: "claude", detail: priorRead.unknown.detail }],
    ["unknown", "found", { status: "unknown", command: "claude", detail: login.unknown.detail }],
    ["absent", "unknown", { status: "unknown", command: "claude", detail: priorRead.unknown.detail }],
    ["absent", "found", { status: "found", via: "prior", lookup: { found: true, command: "claude", directory: "/prior/bin", executable: "/prior/bin/claude" }, prior: kept }],
    ["absent", "absent", { status: "absent", command: "claude" }],
    ["found", "unread", { status: "unknown", command: "claude", detail: "the prior PATH was not read" }],
  ];
  for (const [loginCell, priorCell, expected] of rows) {
    const read = priorCell === "unlisted" ? undefined : priorRead[priorCell];
    const kinds = connectorAgentKinds([login[loginCell]], priorCell === "unlisted" ? undefined : prior, read === undefined ? [] : [read]);
    assert.deepEqual(kinds, [expected], `${loginCell} login, ${priorCell} prior`);
  }
  assert.deepEqual(priorPathLookups(prior, [login.deselected]), [], "a deselected kind skips the prior PATH read");
});

void test("an upgrade render takes claude and codex only from its snapshot and still looks up docker live", { skip: process.platform === "win32" }, async context => {
  const layout = await winnerLayout(context);
  await writeFile(join(layout.tools, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const gateway = { agentCommands: ["codex", "claude", "docker"], optionalAgentCommands: ["claude-native"] };
  const { manager, rendered, snapshot, upgrade } = await upgradeWith(context, layout, [layout.shim, layout.native, layout.tools], [layout.native, layout.tools], gateway);
  assert.ok(rendered.status === "rendered" && rendered.environment !== undefined, JSON.stringify(rendered));
  assert.ok(rendered.environment.PATH.split(":").includes(layout.tools));
  const looked: string[] = [];
  const counted = createLaunchdServiceManager({ platform: "darwin", userId: USER_ID, agentsDirectory: join(layout.root, "agents"),
    resolveAgentCli: command => { looked.push(command); return loginLookup([layout.native, layout.tools])(command); } });
  assert.equal((await counted.render(upgrade)).status, "rendered");
  assert.deepEqual(looked.sort(), ["claude-native", "docker"]);
  const withoutCodex = { ...snapshot, kinds: snapshot.kinds.filter(kind => kind.status !== "found" || kind.lookup.command !== "codex") };
  const refused = await manager.render({ ...upgrade, connectorSnapshot: withoutCodex });
  assert.ok(refused.status === "refused" && refused.message.includes("codex"), JSON.stringify(refused));
});

void test("launchd start bootstraps an unloaded job, kickstarts a stopped one without -k, leaves a running one alone and never boots out", async (context) => {
  let plistPath = "";
  let running = false;
  const { manager, launchd, definitionPath } = await harness(context, resolveInstalled, (fake) => ({ runTool: async (executable, argumentList) => {
    if (argumentList[0] === "kickstart") {
      fake.calls.push([executable, ...argumentList]);
      return fake.loaded.has(LABEL) ? { exitCode: 0, stdout: "", stderr: "" } : { exitCode: 113, stdout: "", stderr: "Could not find service" };
    }
    const reply = await fake.runTool(executable, argumentList);
    if (argumentList[0] !== "print" || reply.exitCode !== 0) return reply;
    const stdout = reply.stdout.replace("/fixture.plist", plistPath);
    return { ...reply, stdout: running ? stdout.replace("state = waiting", "state = running\n\tpid = 4242") : stdout };
  } }));
  plistPath = definitionPath;
  assert.equal((await manager.register(spec())).outcome, "registered");
  const expected = [{ path: definitionPath, text: await readFile(definitionPath, "utf8") }];
  const verbs = () => launchd.calls.filter((call) => call[0]!.endsWith("launchctl")).map((call) => call.slice(1, 2).concat(call.slice(2).filter((word) => word.startsWith("-"))).join(" "));

  launchd.loaded.delete(LABEL);
  launchd.calls.length = 0;
  assert.deepEqual(await manager.start({ kind: "launchd", label: LABEL }, expected), { outcome: "started", name: LABEL, definitionPath });
  assert.deepEqual(verbs(), ["print", "bootstrap", "print", "kickstart"], "an unloaded job is bootstrapped, then kickstarted without -k");

  launchd.calls.length = 0;
  assert.deepEqual(await manager.start({ kind: "launchd", label: LABEL }, expected), { outcome: "started", name: LABEL, definitionPath });
  assert.deepEqual(verbs(), ["print", "kickstart"], "a loaded, stopped job is only kickstarted");

  running = true;
  launchd.calls.length = 0;
  assert.deepEqual(await manager.start({ kind: "launchd", label: LABEL }, expected), { outcome: "started", name: LABEL, definitionPath, alreadyRunning: true });
  assert.deepEqual(verbs(), ["print"], "a running job is left alone");

  launchd.calls.length = 0;
  const differs = await manager.start({ kind: "launchd", label: LABEL }, [{ path: definitionPath, text: "another definition" }]);
  assert.equal(differs.outcome, "failed");
  assert.equal(differs.outcome === "failed" ? differs.step : "", "ownership");
  assert.deepEqual(verbs(), [], "start never rewrites or reloads a definition that differs");
  assert.equal(await readFile(definitionPath, "utf8"), expected[0]!.text);

  await writeFile(definitionPath, plutilLayout(expected[0]!.text), { mode: 0o600 });
  assert.equal((await manager.start({ kind: "launchd", label: LABEL }, expected)).outcome, "started", "plutil's layout of the expected plist is the same definition");
  await writeFile(definitionPath, plutilLayout(expected[0]!.text.replace("<key>KeepAlive</key><true/>", "<key>KeepAlive</key><false/>")), { mode: 0o600 });
  const edited = await manager.start({ kind: "launchd", label: LABEL }, expected);
  assert.equal(edited.outcome === "failed" ? edited.step : edited.outcome, "ownership", "a changed value still differs");
});

// The two texts agent-config's installer writes, spelled out here so the product's pattern is not its own oracle.
const quotedPath = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const installedShim = (kind: "claude" | "codex") =>
  `#!/bin/sh\nexec ${quotedPath("/opt/o'neil/bin/node")} ${quotedPath(`/opt/o'neil/shim/bin/${kind}-launch-shim.mts`)} "$@"\n`;
const installedUnmarkedClaudeShim = '#!/bin/sh\nexec node "$(dirname "$0")/claude-launch-shim.mts" "$@"\n';

/** Folders named as on a Mac: the start scripts' folder, then where each CLI itself lives. Each file is named by its content. */
async function shimFolders(context: TestContext, files: Readonly<Record<string, string>>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-shim-path-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content, { mode: 0o755 });
  }
  return (...folders: string[]) => folders.map(folder => join(root, folder)).join(":");
}

const PROGRAM = "#!/bin/sh\nexit 0\n";
const MACOS_ONLY = { skip: process.platform === "win32" ? "launchd paths are POSIX" : false };

void test("CAI-6951: a start script of agent-config before the same claude or codex changes nothing for Herdr", MACOS_ONLY, async (context) => {
  for (const [kind, script] of [["claude", installedShim("claude")], ["claude", installedUnmarkedClaudeShim], ["codex", installedShim("codex")]] as const) {
    const path = await shimFolders(context, { [`.claude-shim/bin/${kind}`]: script, [`.local/bin/${kind}`]: PROGRAM });
    assert.equal(launchdPathStillServes(path(".local/bin"), path(".claude-shim/bin", ".local/bin"), [], undefined), true, script);
    // A nested shell lists the script's folder twice.
    assert.equal(launchdPathStillServes(path(".local/bin"), path(".claude-shim/bin", ".claude-shim/bin", ".local/bin"), [], undefined), true, script);
  }
});

void test("CAI-6951: a really different, missing or unknown program in front still needs the restart", MACOS_ONLY, async (context) => {
  for (const [label, front, real, expected] of [
    ["the same program behind the script", installedShim("claude"), ".local/bin/claude", true],
    ["another program behind the script", installedShim("claude"), "other/bin/claude", false],
    ["a script that is not agent-config's", `#!/bin/sh\nexec /opt/wrapper "$@"\n`, ".local/bin/claude", false],
    ["the script for the other CLI", installedShim("codex"), ".local/bin/claude", false],
  ] as const) {
    // Herdr's recorded PATH finds .local/bin first; today's PATH finds the front script, then the folder holding `real`.
    const path = await shimFolders(context, { ".claude-shim/bin/claude": front, ".local/bin/claude": PROGRAM, "other/bin/claude": PROGRAM });
    const behind = real.slice(0, real.lastIndexOf("/"));
    const recorded = path(".local/bin", "other/bin");
    const today = path(".claude-shim/bin", behind, ...[".local/bin", "other/bin"].filter(folder => folder !== behind));
    assert.equal(launchdPathStillServes(recorded, today, [], undefined), expected, label);
  }
  // The recorded PATH finds the program; today's has the script and nothing behind it.
  const path = await shimFolders(context, { ".claude-shim/bin/claude": installedShim("claude"), ".local/bin/claude": PROGRAM });
  assert.equal(launchdPathStillServes(path(".local/bin"), path(".claude-shim/bin"), [path(".local/bin")], undefined), false, "nothing behind the script");
});

void test("CAI-6951: the last connector's claude behind a start script is not an addition", MACOS_ONLY, async (context) => {
  const path = await shimFolders(context, { ".claude-shim/bin/claude": installedShim("claude"), ".local/bin/claude": PROGRAM, "other/bin/claude": PROGRAM, "system/true": PROGRAM });
  const today = path(".claude-shim/bin", ".local/bin", "system");
  for (const [connector, expected] of [[".local/bin", true], ["other/bin", false]] as const) {
    assert.equal(launchdPathStillServes(path("system"), today, [], { path: path(connector), kinds: ["claude"] }), expected, connector);
  }
});

void test("removeSelf unlinks the plist before calling launchctl bootout without polling own PID", MACOS_ONLY, async (context) => {
  const events: string[] = [];
  const { launchd, manager, definitionPath } = await harness(context, resolveInstalled, fake => ({
    runTool(program, args) {
      if (args[0] === "bootout") events.push(`bootout:plistExists=${String(existsSync(definitionPath))}`);
      return fake.runTool(program, args);
    },
  }));
  assert.equal((await manager.register(spec({ agentCommands: [], run: { kind: "every", intervalSeconds: 60 } }))).outcome, "registered");
  assert.equal(existsSync(definitionPath), true);

  const removed = await manager.removeSelf!(spec().target);
  assert.deepEqual(removed, { outcome: "removed", name: LABEL, definitionPath });
  assert.equal(existsSync(definitionPath), false);
  assert.equal(launchd.loaded.has(LABEL), false);
  assert.deepEqual(events, ["bootout:plistExists=false"]);

  const again = await manager.removeSelf!(spec().target);
  assert.equal(again.outcome, "refused");
  assert.equal(again.outcome === "refused" && again.reason, "not-registered");
});
