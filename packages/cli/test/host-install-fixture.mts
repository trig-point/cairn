import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile, readFile, readdir, lstat, rename, rm } from "node:fs/promises";
import { once } from "node:events";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createLaunchdServiceManager, recordedLaunchCommand, type ToolRun, type AgentCliResolver, type ServiceManager } from "@cairn/host-service";
import { HOST_INSTALL_SERVICE_PREFIX, HOST_INSTALL_BUILT_FILES } from "@cairn/contract/install-config";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { readSidecarRuntimeDigest } from "@cairn/contract/config";
import type { InstallContext } from "../src/install.ts";
import { launchdSidecarCommand } from "./support/launchd-sidecar-host.mts";
import { fixtureAgentResolution } from "../../../test-support/agent-cli.mts";
import { fakeTaskScheduler } from "./support/windows-member-fixture.mts";
import { SteppedClock } from "./support/setup-clock.mts";
import { windowsChildVariables } from "@cairn/host-service/windows-child-environment";
const RUNNING_OUTPUT = readFileSync(new URL("fixtures/launchd/host-install-running.txt", import.meta.url), "utf8");
export const fixtureNodeProgram = process.platform === "win32" ? process.execPath.slice(2).replaceAll("\\", "/") : process.execPath;
export const fixtureInstallPlatform = process.platform === "win32" ? "win32" : "darwin";
export const fixtureCliResolver: AgentCliResolver = (command) =>
  command === "agy" ? Promise.resolve({ found: false, command, absent: true, detail: "Fixture has no agy" })
    : fixtureAgentResolution(command, dirname(fixtureNodeProgram));
export function fixtureLaunchctl(agentsDirectory: string, servicePrefix = HOST_INSTALL_SERVICE_PREFIX) {
  const loaded = new Set<string>();
  const environments = new Map<string, { environment: Record<string, string>; pid: number }>();
  const loadedPaths = new Map<string, string>();
  const loadedPrograms = new Map<string, string>();
  let nextPairPid = 23000;
  const calls: string[][] = [];
  const bootstrapFailures = new Set<string>();
  const bootstrapOnceFailures = new Set<string>();
  const bootstrapFailureLabels = new Set<string>();
  const removalFailureLabels = new Set<string>();
  const control: {
    proveAntigravity?: boolean;
    resolveCli?: AgentCliResolver;
    afterBootstrap?: (name: string) => Promise<void>;
    beforeReplace?: (name: string) => void;
    programOverrides: Map<string, string>;
    printOverride?: (name: string) => ToolRun | undefined;
    inventorySteps?: readonly Readonly<{ inventory: Readonly<{ code: number; stdout: string }>; statusPid: number }>[];
    /** How many `pgrep -P` reads after the sidecar's bootstrap find the runner with no child yet. */
    unspawnedChildReads?: number;
  } = { programOverrides: new Map() };
  const defaultInventorySteps = [
    { inventory: { code: 0, stdout: "22230\n" }, statusPid: 22230 },
    { inventory: { code: 0, stdout: "22231\n" }, statusPid: 22231 },
  ];
  const processSteps = () => control.inventorySteps ?? defaultInventorySteps;
  const inventoryReads: string[] = [];
  let inventoryIndex = 0;
  let currentStatusPid = 22230;
  let unspawnedChildReads = 0;
  // An inspection reads launchctl print and the runner's child before the inventory, which then consumes the step.
  const nextStep = () => processSteps()[inventoryIndex] ?? (control.inventorySteps === undefined ? undefined : control.inventorySteps.at(-1));
  const statusPid = () => nextStep()?.statusPid ?? currentStatusPid;
  const runTool = async (executable: string, argumentsList: readonly string[]): Promise<ToolRun> => {
    calls.push([executable, ...argumentsList]);
    const [verb, operand, path] = argumentsList;
    // Source: host-service/test/launchd.test.mts fakeLaunchd's successful plutil reply.
    if (executable.endsWith("plutil")) {
      control.beforeReplace?.(basename(String(operand)).replace(/\.plist\.next(?:-[0-9a-f-]+)?$/u, ""));
      return { exitCode: 0, stdout: `${String(operand)}: OK`, stderr: "" };
    }
    const name = String(operand).split("/").at(-1)!;
    if (verb === "print") {
      const override = control.printOverride?.(name);
      if (override !== undefined) return override;
      // Source: real retained-HOME smoke recapture on 2026-10-01; absent reply mirrors launchd.test.mts.
      return loaded.has(name) ? { exitCode: 0, stdout: withTestEnvironment(RUNNING_OUTPUT, name, environments.get(name), loadedPaths.get(name)).replace("<SCRATCH>/agents/cairn-smoke-2055.sidecar.plist", join(agentsDirectory, `${name}.plist`))
        .replace(/program = [^\n]+/u, () => `program = ${control.programOverrides.get(name) ?? loadedPrograms.get(name) ?? fixtureNodeProgram}`), stderr: "" } : { exitCode: 113, stdout: "", stderr: "Could not find service" };
    }
    if (verb === "bootout") {
      if (removalFailureLabels.has(name)) return { exitCode: 5, stdout: "", stderr: "Boot-out failed: 5: Input/output error" };
      loaded.delete(name);
      environments.delete(name);
      loadedPaths.delete(name);
      loadedPrograms.delete(name);
    }
    else if (verb === "bootstrap") {
      const label = basename(String(path), ".plist");
      const definition = await readFile(String(path), "utf8");
      // Source: host-service/test/launchd.test.mts fakeLaunchd's failed bootstrap reply.
      if (bootstrapFailures.has(definition) || bootstrapFailureLabels.has(label) || bootstrapOnceFailures.delete(label)) return { exitCode: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
      loaded.add(label);
      const program = recordedLaunchCommand([{ path: String(path), text: definition }], "launchd")?.[0] ?? fixtureNodeProgram;
      loadedPrograms.set(label, program);
      // launchd reports the PATH of the definition it loaded.
      const searchPath = /<key>PATH<\/key><string>([^<]*)<\/string>/u.exec(definition)?.[1];
      if (searchPath !== undefined) loadedPaths.set(label, unescapePlist(searchPath));
      if (control.proveAntigravity === true) {
        const environment = parseFixturePlist(definition).EnvironmentVariables as Record<string, string>;
        environments.set(label, { environment, pid: nextPairPid++ });
      }
      if (label === `${servicePrefix}sidecar`) {
        currentStatusPid = processSteps()[inventoryIndex]?.statusPid ?? currentStatusPid + 1;
        unspawnedChildReads = control.unspawnedChildReads ?? 0;
      }
      await control.afterBootstrap?.(label);
    } else throw new Error(`unexpected fixture tool ${executable} ${argumentsList.join(" ")}`);
    // Source: host-service/test/launchd.test.mts fakeLaunchd's successful bootout/bootstrap reply.
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  // Source: launchctl kickstart without -k prints nothing and exits 0 for a loaded job; the absent reply mirrors print's.
  const withKickstart = (executable: string, argumentsList: readonly string[]): Promise<ToolRun> => {
    if (argumentsList[0] !== "kickstart") return runTool(executable, argumentsList);
    calls.push([executable, ...argumentsList]);
    return Promise.resolve(loaded.has(String(argumentsList[1]).split("/").at(-1)!) ? { exitCode: 0, stdout: "", stderr: "" } : { exitCode: 113, stdout: "", stderr: "Could not find service" });
  };
  const clock = new SteppedClock();
  const darwinManager = createLaunchdServiceManager({ platform: "darwin", userId: 501, agentsDirectory, resolveAgentCli: (command) => (control.resolveCli ?? fixtureCliResolver)(command), runTool: withKickstart,
    deadline(milliseconds) {
      const controller = new AbortController();
      clock.set(() => controller.abort(), milliseconds);
      return controller.signal;
    },
    pauseBetweenChecks() {
      clock.advance(100);
      return Promise.resolve();
    },
    probeProcess: pid => { if ([...environments.values()].some(job => job.pid === pid)) return true; throw Object.assign(new Error("Fixture process exited"), { code: "ESRCH" }); } });
  // On Windows, the launchd renderer refuses a drive-letter PATH entry, so the running Node becomes its driveless spelling.
  const fixtureSpec = (spec: Parameters<typeof darwinManager.render>[0]): Parameters<typeof darwinManager.render>[0] => process.platform !== "win32" ? spec : {
    ...spec, program: spec.program === process.execPath ? fixtureNodeProgram : spec.program,
    ...(spec.pathLead === dirname(process.execPath) ? { pathLead: dirname(fixtureNodeProgram) } : {}) };
  const manager: ServiceManager = { ...darwinManager,
    render: (spec) => darwinManager.render(fixtureSpec(spec)),
    register: (spec, apply) => darwinManager.register(fixtureSpec(spec), apply),
    replace: (spec, ...apply) => darwinManager.replace(fixtureSpec(spec), ...apply) };
  // The sidecar job runs through the log runner: launchd reports the runner, whose argv also names the entrypoint, and the sidecar is its child.
  const runnerPid = (sidecarPid: number) => sidecarPid + 100_000;
  const command = launchdSidecarCommand((input) => parseFixturePlist(input), {
    job: () => runnerPid(statusPid()),
    children: (job) => {
      if (unspawnedChildReads > 0) {
        unspawnedChildReads -= 1;
        return [];
      }
      return job === runnerPid(statusPid()) ? [statusPid()] : [];
    },
    inventory: () => {
      const step = nextStep();
      inventoryIndex += 1;
      if (step !== undefined) currentStatusPid = step.statusPid;
      const result = step?.inventory ?? { code: 0, stdout: `${String(currentStatusPid)}\n` };
      inventoryReads.push(result.stdout.trim());
      return result.code === 0 && result.stdout.trim() !== "" ? { ...result, stdout: `${String(runnerPid(currentStatusPid))}\n${result.stdout}` } : result;
    },
  });
  return { manager, runTool, loaded, calls, bootstrapFailures, bootstrapFailureLabels, bootstrapOnceFailures, removalFailureLabels, control, command, inventoryReads };
}

function withTestEnvironment(output: string, name: string, job: { environment: Record<string, string>; pid: number } | undefined, path: string | undefined): string {
  if (job === undefined) {
    if (path === undefined) return output;
    return output.replace(/^gui\/501\/[^ ]+/u, `gui/501/${name}`)
      .replace(/^(\tenvironment = \{\n(?:\t\t.*\n)*?\t\tPATH => )[^\n]*/mu, (_block, opening: string) => `${opening}${path}`);
  }
  const lines = output.split("\n");
  const opening = lines.indexOf("\tenvironment = {");
  const closing = lines.indexOf("\t}", opening + 1);
  lines.splice(opening + 1, closing - opening - 1, ...Object.entries(job.environment).map(([key, value]) => `\t\t${key} => ${value}`));
  return lines.join("\n").replace(/^gui\/501\/[^ ]+/u, `gui/501/${name}`).replace("pid = 22230", `pid = ${job.pid}`);
}

function parseFixturePlist(text: string): Record<string, unknown> {
  const scalar = (key: string): string => {
    const match = new RegExp(`<key>${key}</key><string>(.*?)</string>`, "u").exec(text);
    if (match?.[1] === undefined) throw new Error(`fixture plist missing ${key}`);
    return unescapePlist(match[1]);
  };
  const argumentsMatch = /<key>ProgramArguments<\/key><array>(.*?)<\/array>/u.exec(text)?.[1];
  const environmentMatch = /<key>EnvironmentVariables<\/key><dict>(.*?)<\/dict>/u.exec(text)?.[1];
  if (argumentsMatch === undefined || environmentMatch === undefined) throw new Error("fixture plist is incomplete");
  const programArguments = [...argumentsMatch.matchAll(/<string>(.*?)<\/string>/gu)].map((match) => unescapePlist(match[1] ?? ""));
  const entries = [...environmentMatch.matchAll(/<key>(.*?)<\/key><string>(.*?)<\/string>/gu)];
  return {
    Label: scalar("Label"),
    ProgramArguments: programArguments,
    EnvironmentVariables: Object.fromEntries(entries.map((entry) => [unescapePlist(entry[1] ?? ""), unescapePlist(entry[2] ?? "")])),
  };
}

function unescapePlist(value: string): string {
  return value.replaceAll("&quot;", '"').replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&");
}

export async function prepareHostFixture(context: InstallContext) {
  for (const relative of HOST_INSTALL_BUILT_FILES) {
    const path = join(context.repositoryRoot, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, relative.endsWith("index.html") ? "<html>test</html>" : "");
  }
  const sidecarPackage = join(context.repositoryRoot, "packages", "sidecar");
  const sidecarRuntimeEntry = join(sidecarPackage, "dist", "bin.js");
  await mkdir(dirname(sidecarRuntimeEntry), { recursive: true });
  await writeFile(join(sidecarPackage, "package.json"), JSON.stringify({ name: "@cairn/sidecar", bin: { "cairn-sidecar": "dist/bin.js" } }));
  await writeFile(sidecarRuntimeEntry, "fixture sidecar runtime v1\n");
  await writeFile(join(context.repositoryRoot, "packages", "connector", "package.json"), JSON.stringify({ name: "@cairn/connector" }));
  const agents = join(context.repositoryRoot, "agents");
  const servicePrefix = context.host?.servicePrefix ?? HOST_INSTALL_SERVICE_PREFIX;
  const launchctl = fixtureLaunchctl(agents, servicePrefix);
  const scheduler = context.platform === "win32" ? fakeTaskScheduler({
    inspect: (name) => {
      const reply = launchctl.control.printOverride?.(name);
      return reply !== undefined && (reply.exitCode !== 0 || reply.stdout === "")
        ? { status: "unreadable", name, message: "Task Scheduler inspection is unconfirmed" } : undefined;
    },
    afterRegister: async (name) => { await launchctl.control.afterBootstrap?.(name); },
    beforeReplace: (name) => launchctl.control.beforeReplace?.(name),
    interruptsReplacement: (name) => launchctl.bootstrapOnceFailures.delete(name),
    refusesRegistration: (name, definitions) => launchctl.bootstrapFailureLabels.has(name) || definitions.some((definition) => launchctl.bootstrapFailures.has(definition.text)),
    refusesRemoval: (name) => launchctl.removalFailureLabels.has(name),
  }) : undefined;
  let resolveCli = fixtureCliResolver;
  if (scheduler !== undefined) {
    launchctl.manager = scheduler.manager;
    launchctl.loaded = scheduler.loaded;
    const tools = join(context.repositoryRoot, "fixture-tools");
    await mkdir(tools, { recursive: true });
    for (const command of ["herdr", "cloudflared", "claude", "codex"]) {
      await writeFile(join(tools, command), "");
      await writeFile(join(tools, `${command}.exe`), "");
    }
    resolveCli = (command) => launchctl.control.resolveCli?.(command) ?? Promise.resolve({ found: true, command, directory: tools });
  }
  const output: string[] = [];
  const warnings: string[] = [];
  const configured: InstallContext = {
    ...context, print: (line) => output.push(line), warn: (line) => warnings.push(line), stdoutIsTerminal: false,
    environment: scheduler === undefined ? context.environment : { ...context.environment,
      PATH: process.env.PATH, ...windowsChildVariables(process.env), WINDIR: process.env.WINDIR,
      ProgramData: process.env.ProgramData, LOCALAPPDATA: context.environment.LOCALAPPDATA ?? join(context.repositoryRoot, "local-app-data"), APPDATA: process.env.APPDATA,
      USERPROFILE: context.environment.HOME,
      TEMP: context.environment.HOME, TMP: context.environment.HOME },
    ...(scheduler === undefined ? {} : { writeOperations: context.writeOperations ?? nodeConfigWriteOperations }),
    // The fixtures' Herdr program is not on disk.
    herdrVersion: () => Promise.resolve("herdr 0.9.5"),
    host: { manager: launchctl.manager, resolveCli, nodeProgram: process.execPath,
      herdrRead: () => Promise.resolve({ type: "agent_list", agents: [] }),
      ...(scheduler === undefined ? {} : { windowsTokenRunner: () => Promise.resolve({ exitCode: 0, stdout: "False\r\n", stderr: "" }) }),
      // Never the real port: a live sidecar may be listening on this machine.
      sidecarHealth: (_config, signal) => new Promise((resolve) => { if (signal.aborted) resolve(false); else signal.addEventListener("abort", () => resolve(false), { once: true }); }),
      readiness: () => Promise.resolve({ ready: true }), releaseDigest: readSidecarRuntimeDigest,
      releaseProcesses: () => Promise.resolve({ failure: { step: "read-job-processes", message: "the fixture reads no real task" } }), ...context.host },
    hostAdmission: { ...context.hostAdmission, command: launchctl.command },
  };
  const rendered = await launchctl.manager.render({
    target: context.platform === "win32" ? { kind: "windows-task", taskName: `${servicePrefix}sidecar` } : { kind: "launchd", label: `${servicePrefix}sidecar` },
    program: context.platform === "win32" ? process.execPath : fixtureNodeProgram, arguments: [], workingDirectory: context.repositoryRoot,
    environment: {}, agentCommands: [], run: { kind: "always" },
  });
  if (rendered.status !== "rendered") throw new Error("fixture sidecar rendering refused");
  return { context: configured, launchctl, scheduler, output, warnings, agents, sidecarDefinitionPath: rendered.definitions[0]!.path, sidecarRuntimeEntry, runtimeDigest: () => readSidecarRuntimeDigest(context.repositoryRoot) };
}

export async function treeBytes(root: string): Promise<Record<string, string>> {
  const entries = Object.create(null) as Record<string, string>;
  async function visit(path: string): Promise<void> {
    let names: string[];
    try { names = await readdir(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    for (const name of names.sort()) {
      const child = join(path, name);
      const stats = await lstat(child);
      if (stats.isDirectory()) await visit(child);
      else if (stats.isFile()) entries[child.slice(root.length)] = (await readFile(child)).toString("base64");
    }
  }
  await visit(root);
  return entries;
}

/** Every file under root, outside the two release folders, that still names the old one; a saved release path that does not move shows up here. */
export async function filesNamingOldRelease(root: string, oldRelease: string, newRelease: string): Promise<string[]> {
  const spellings = (path: string) => [path, JSON.stringify(path).slice(1, -1)];
  // The host fixture keeps its fake LaunchAgents folder and Windows tools inside the release; real machines do not.
  // A member backup is the rollback copy of the previous config, so it names the old release on purpose.
  const fixtureFolders = ["agents", "fixture-tools"].flatMap((name) => spellings(join(oldRelease, name)));
  const releases = [oldRelease, newRelease].map((folder) => folder.slice(root.length));
  const files = Object.entries(await treeBytes(root))
    .filter(([path]) => !path.endsWith(".member-backup") && !releases.some((release) => path.startsWith(release)));
  return files.filter(([, bytes]) => {
    const text = fixtureFolders.reduce((current, folder) => current.split(folder).join(""), Buffer.from(bytes, "base64").toString("utf8"));
    return spellings(oldRelease).some((spelling) => text.includes(spelling));
  }).map(([path]) => path);
}

/** Parent for fixtures that hold Unix sockets: macOS's long per-user temp folder pushes Herdr's socket paths past the 104-byte socket path limit. */
export const SOCKET_FIXTURE_PARENT = process.platform === "darwin" ? "/tmp" : tmpdir();

/** A Unix socket file with no listener, as a stopped Herdr leaves it: bound elsewhere and moved, so closing the server cannot unlink it. */
export async function deadSocket(path: string): Promise<void> {
  const bind = await mkdtemp(join(SOCKET_FIXTURE_PARENT, "dead-"));
  try {
    const server = await liveSocket(join(bind, "s"));
    await mkdir(dirname(path), { recursive: true });
    await rename(join(bind, "s"), path);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  } finally { await rm(bind, { recursive: true, force: true }); }
}

export async function liveSocket(path: string): Promise<Server> {
  await mkdir(dirname(path), { recursive: true });
  const server = createServer((socket) => socket.destroy());
  server.listen(path);
  await once(server, "listening");
  return server;
}
