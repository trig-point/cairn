import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { test } from "node:test";
import {
  connectorServiceSpec,
  createLaunchdServiceManager,
  createWindowsTaskServiceManager,
  PLANE_SERVICES,
  planeServiceSpecs,
  type PlaneService,
  type PlaneServiceOptions,
  type ToolRun,
} from "../src/index.ts";

const LABEL_PREFIX = "test.cairn.plane";
// launchd runs only on macOS and its definitions take POSIX paths, which a Windows host's scratch files do not have.
const LAUNCHD_ON_THIS_HOST = { skip: process.platform === "win32" ? "a launchd target is registered on macOS, not on a Windows host" : false };

type Scratch = Readonly<{ root: string; options: PlaneServiceOptions; agentsDirectory: string }>;

async function withScratch(run: (scratch: Scratch) => Promise<void> | void): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cai-2043-"));
  try {
    const release = join(root, "release");
    const options: PlaneServiceOptions = {
      targets: {
        sidecar: { kind: "launchd", label: `${LABEL_PREFIX}.sidecar` },
        tunnel: { kind: "launchd", label: `${LABEL_PREFIX}.tunnel` },
      },
      nodeProgram: process.execPath,
      repositoryRoot: release,
      homeDirectory: join(root, "home"),
      configHome: join(root, "config"),
      stateHome: join(root, "state"),
      logDirectory: join(root, "logs"),
      tunnel: { program: join(root, "cloudflared"), configPath: join(root, "tunnel.yml"), name: "plane-tunnel" },
    };
    await run({ root, options, agentsDirectory: join(root, "LaunchAgents") });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** The launchctl subcommands the module uses: bootstrap loads a label, print reports whether it is loaded, and bootout unloads it. */
function fakeLaunchd(): { calls: string[][]; runTool: (executable: string, argumentList: readonly string[]) => Promise<ToolRun> } {
  const loaded = new Set<string>();
  const calls: string[][] = [];
  const ok = { exitCode: 0, stdout: "", stderr: "" };
  return {
    calls,
    runTool(executable, argumentList) {
      calls.push([executable, ...argumentList]);
      if (executable.endsWith("plutil")) return Promise.resolve(ok);
      const [verb, operand = ""] = argumentList;
      const label = operand.split("/").at(-1) ?? "";
      if (verb === "print") return Promise.resolve(loaded.has(label) ? ok : { exitCode: 113, stdout: "", stderr: "Could not find service" });
      if (verb === "bootstrap") {
        loaded.add(argumentList[2]?.split("/").at(-1)?.replace(/\.plist$/u, "") ?? "");
        return Promise.resolve(ok);
      }
      if (verb === "bootout") {
        loaded.delete(label);
        return Promise.resolve(ok);
      }
      return Promise.reject(new Error(`unexpected tool call ${executable} ${argumentList.join(" ")}`));
    },
  };
}

function launchdManager(scratch: Scratch, launchd: ReturnType<typeof fakeLaunchd>) {
  return createLaunchdServiceManager({
    platform: "darwin",
    userId: 501,
    agentsDirectory: scratch.agentsDirectory,
    resolveAgentCli: (command) => Promise.reject(new Error(`no plane service resolves an agent CLI, but ${command} was asked for`)),
    runTool: launchd.runTool,
    pauseBetweenChecks: () => Promise.resolve(),
  });
}

function plistStrings(plist: string, key: string): string[] {
  const block = new RegExp(`<key>${key}</key><array>(.*?)</array>`, "u").exec(plist)?.[1] ?? "";
  return [...block.matchAll(/<string>([^<]*)<\/string>/gu)].map((match) => match[1] ?? "");
}

function plistEnvironment(plist: string): Record<string, string> {
  const block = /<key>EnvironmentVariables<\/key><dict>(.*?)<\/dict>/u.exec(plist)?.[1] ?? "";
  return Object.fromEntries([...block.matchAll(/<key>([^<]*)<\/key><string>([^<]*)<\/string>/gu)].map((match) => [match[1] ?? "", match[2] ?? ""]));
}

const plistOf = (scratch: Scratch, service: PlaneService): Promise<string> =>
  readFile(join(scratch.agentsDirectory, `${LABEL_PREFIX}.${service}.plist`), "utf8");

void test("the two definitions register on macOS, each as its own launchd job that restarts", LAUNCHD_ON_THIS_HOST, async () => {
  await withScratch(async (scratch) => {
    const launchd = fakeLaunchd();
    const manager = launchdManager(scratch, launchd);
    const specs = planeServiceSpecs(scratch.options);
    for (const service of ["sidecar", "tunnel"] as const) {
      assert.equal((await manager.register(specs[service])).outcome, "registered", service);
    }

    assert.deepEqual(PLANE_SERVICES, ["sidecar", "tunnel", "notify", "relay"]);
    const { options } = scratch;
    const expectations: Readonly<Record<"sidecar" | "tunnel", { argumentList: string[]; environment: Record<string, string> }>> = {
      sidecar: {
        argumentList: [process.execPath, join(options.repositoryRoot, "packages", "sidecar", "dist", "bin.js")],
        environment: { HOME: options.homeDirectory, XDG_CONFIG_HOME: options.configHome, XDG_STATE_HOME: join(scratch.root, "state") },
      },
      tunnel: {
        argumentList: [options.tunnel.program, "--config", options.tunnel.configPath, "tunnel", "run", "plane-tunnel"],
        environment: { HOME: options.homeDirectory },
      },
    };
    for (const [service, expected] of Object.entries(expectations)) {
      const plist = await plistOf(scratch, service as PlaneService);
      const words = plistStrings(plist, "ProgramArguments");
      assert.equal(words[0], options.nodeProgram);
      assert.deepEqual(words.slice(8), [join(options.logDirectory, `${service}.log`), "", ...expected.argumentList], service);
      const { PATH: path, ...environment } = plistEnvironment(plist);
      assert.deepEqual(environment, expected.environment, service);
      assert.equal(path?.split(":")[0], dirname(expected.argumentList[0] ?? ""), `${service} PATH leads with its program's directory`);
      assert.ok(plist.includes(`<key>WorkingDirectory</key><string>${options.homeDirectory}</string>`), `${service} runs in the home directory, outside the release`);
      assert.ok(plist.includes("<key>KeepAlive</key><true/>"), `${service} restarts whenever it exits`);
      assert.ok(!plist.includes("StandardOutPath") && !plist.includes("StandardErrorPath"), service);
    }
    assert.equal(launchd.calls.filter((call) => call[1] === "bootstrap").length, 2, "each job was loaded");
  });
});

// Real Task Scheduler answers from the CAI-2043 smoke on the Windows host; each file's capturedFrom names the call.
type Capture = Readonly<{ capturedFrom: string; operation: string; exitCode: number; stdout: string; stderr: string }>;

function capture(name: string): Capture {
  return JSON.parse(readFileSync(new URL(`fixtures/plane-services/${name}.json`, import.meta.url), "utf8")) as Capture;
}

type Call = Readonly<{ operation: string; script: string }>;

function replay(...answers: Capture[]) {
  const calls: Call[] = [];
  const queue = [...answers];
  const runTool = (_executable: string, argumentList: readonly string[]): Promise<ToolRun> => {
    const script = readFileSync(argumentList.at(-1) ?? "", "utf8").replace(/^\uFEFF/u, "");
    const operation = /# cairn-operation: (\S+)/u.exec(script)?.[1] ?? "unknown";
    calls.push({ operation, script });
    const next = queue.shift();
    assert.equal(next?.operation, operation, `the next capture answers ${operation}`);
    return Promise.resolve({ exitCode: next.exitCode, stdout: next.stdout, stderr: next.stderr });
  };
  return { calls, runTool, remaining: () => queue.length };
}

function launcherOf(script: string): string {
  const encoded = /FromBase64String\('([^']+)'\)/u.exec(script)?.[1];
  assert.ok(encoded !== undefined, "the script carries the launcher");
  return Buffer.from(encoded, "base64").toString("utf8");
}

// The smoke's scratch directory, read from its registration capture so the module's read-back matches.
const WINDOWS_SCRATCH = (() => {
  const action = /-File \\"([^"\\]+(?:\\\\[^"\\]+)*)\\\\launchers\\\\cairn-smoke-2043-sidecar\.ps1/u.exec(capture("register-sidecar").stdout)?.[1];
  assert.ok(action !== undefined, "the registration capture names its launcher");
  return action.replaceAll("\\\\", "\\");
})();
const WINDOWS_CLOUDFLARED = "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe";

const windowsOptions: PlaneServiceOptions = {
  targets: {
    sidecar: { kind: "windows-task", taskName: "cairn-smoke-2043-sidecar" },
    tunnel: { kind: "windows-task", taskName: "cairn-smoke-2043-tunnel" },
  },
  nodeProgram: `${WINDOWS_SCRATCH}\\node\\node.exe`,
  repositoryRoot: `${WINDOWS_SCRATCH}\\release`,
  homeDirectory: `${WINDOWS_SCRATCH}\\home`,
  configHome: `${WINDOWS_SCRATCH}\\config`,
  stateHome: `${WINDOWS_SCRATCH}\\state`,
  logDirectory: `${WINDOWS_SCRATCH}\\logs`,
  tunnel: { program: WINDOWS_CLOUDFLARED, configPath: `${WINDOWS_SCRATCH}\\tunnel.yml`, name: "plane-tunnel" },
};

const windowsManager = (runTool: ReturnType<typeof replay>["runTool"]) =>
  createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: `${WINDOWS_SCRATCH}\\launchers`, runTool });

void test("the two definitions register on Windows, each as its own scheduled task whose launcher reruns it", async () => {
  const tool = replay(capture("register-sidecar"), capture("register-tunnel"));
  const manager = windowsManager(tool.runTool);
  const specs = planeServiceSpecs(windowsOptions);
  const quoted = (values: readonly string[]): string => `@(${values.map((value) => `'${value}'`).join(", ")})`;
  const expectations: Readonly<Record<"sidecar" | "tunnel", { program: string; argumentList: string[]; configHome: boolean }>> = {
    sidecar: { program: windowsOptions.nodeProgram, argumentList: [`${WINDOWS_SCRATCH}\\release\\packages\\sidecar\\dist\\bin.js`], configHome: true },
    tunnel: { program: WINDOWS_CLOUDFLARED, argumentList: ["--config", windowsOptions.tunnel.configPath, "tunnel", "run", "plane-tunnel"], configHome: false },
  };

  for (const [index, service] of (["sidecar", "tunnel"] as const).entries()) {
    const result = await manager.register(specs[service]);

    const name = `cairn-smoke-2043-${service}`;
    assert.deepEqual(result, { outcome: "registered", name, definitionPath: `${WINDOWS_SCRATCH}\\launchers\\${name}.ps1`, path: win32Directory(expectations[service].program) });
    const launcher = launcherOf(tool.calls[index]?.script ?? "");
    assert.ok(launcher.includes(`$program = '${expectations[service].program}'`), launcher);
    assert.ok(launcher.includes(`$programArguments = ${quoted(expectations[service].argumentList)}`), launcher);
    assert.ok(launcher.includes(`$env:HOME = '${windowsOptions.homeDirectory}'`), launcher);
    assert.equal(launcher.includes(`$env:XDG_CONFIG_HOME = '${windowsOptions.configHome}'`), expectations[service].configHome, launcher);
    assert.equal(launcher.includes(`$env:XDG_STATE_HOME = '${String(windowsOptions.stateHome)}'`), service === "sidecar", `only the sidecar carries the state home: ${service}`);
    assert.ok(launcher.includes(`Set-Location -LiteralPath '${windowsOptions.homeDirectory}'`), "the service runs in the home directory, outside the release");
    assert.ok(launcher.includes("while ($true) {"), "the launcher reruns the program after every exit");
  }
  assert.equal(tool.remaining(), 0);
});

void test("the sidecar replaces a hand-made task of the same name, as the live host's tasks are, and names the lowered run level", async () => {
  const read = capture("replace-read-hand-made-sidecar");
  const previous = JSON.parse(read.stdout.slice(read.stdout.indexOf("{"))) as { xml: string; launcher: string | null; runLevel: string };
  assert.match(previous.xml, /<Command>cmd\.exe<\/Command>/u, "the task being replaced is the hand-made cmd.exe task");
  assert.match(previous.xml, /<RunLevel>HighestAvailable<\/RunLevel>/u, "it runs at Highest, as the live tasks do");
  assert.equal(previous.runLevel, "Highest");
  assert.equal(previous.launcher, null, "no Cairn launcher existed for it");
  const tool = replay(read, capture("disable-hand-made-sidecar"), capture("stop-job-hand-made-sidecar"), capture("replace-install-sidecar"));

  const result = await windowsManager(tool.runTool).replace(planeServiceSpecs(windowsOptions).sidecar);

  assert.equal(result.outcome, "replaced", JSON.stringify(result));
  assert.deepEqual(result.outcome === "replaced" ? result.runLevelChange : undefined, { from: "Highest", to: "Limited" });
  assert.deepEqual(tool.calls.map((call) => call.operation), ["replace-read", "disable", "stop-job", "replace-install"]);
});

function win32Directory(program: string): string {
  return program.slice(0, program.lastIndexOf("\\"));
}

void test("the model relay is its own job, running its own entry with the sidecar's state home", async () => {
  await withScratch((scratch) => {
    const relayTarget = { kind: "launchd" as const, label: `${LABEL_PREFIX}.relay` };
    const options = { ...scratch.options, targets: { ...scratch.options.targets, relay: relayTarget } };
    const spec = planeServiceSpecs(options).relay!;
    // A launchd target joins with POSIX separators whatever host runs the test.
    assert.deepEqual([spec.program, ...spec.arguments], [process.execPath, posix.join(options.repositoryRoot, "packages", "model-relay", "dist", "bin.js")]);
    assert.deepEqual(spec.environment, { HOME: options.homeDirectory, XDG_CONFIG_HOME: options.configHome, XDG_STATE_HOME: options.stateHome });
    assert.deepEqual(spec.run, { kind: "always" });
    assert.equal(spec.logPath, posix.join(options.logDirectory, "relay.log"));
    assert.equal(planeServiceSpecs(scratch.options).relay, undefined);
  });
});

void test("CAI-5869: the sidecar, connector and model relay tasks have no restart throttle, so a stop lands inside the launcher's pause", () => {
  const target = (taskName: string) => ({ kind: "windows-task", taskName }) as const;
  const scratch = (...parts: string[]) => win32.join("D:\\", "scratch", ...parts);
  const plane = planeServiceSpecs({
    targets: { sidecar: target("cairn-sidecar"), tunnel: target("cairn-tunnel"), relay: target("cairn-relay") },
    nodeProgram: scratch("node.exe"), repositoryRoot: scratch("release"), homeDirectory: scratch("profile"), configHome: scratch("config"),
    stateHome: undefined, logDirectory: scratch("logs"), tunnel: { program: scratch("cloudflared.exe"), configPath: scratch("tunnel.yml"), name: "plane" },
  });
  const connector = connectorServiceSpec({ target: target("cairn-connector"), nodeProgram: scratch("node.exe"), repositoryRoot: scratch("release"),
    homeDirectory: scratch("profile"), configHome: scratch("config"), stateHome: scratch("state"), logPath: scratch("logs", "connector.log") });
  assert.deepEqual([plane.sidecar.run, plane.relay?.run, connector.run], [{ kind: "always" }, { kind: "always" }, { kind: "always" }]);
});

void test("planeServiceSpecs without a tunnel builds the sidecar and omits the tunnel spec", async () => {
  await withScratch((scratch) => {
    const { targets, nodeProgram, repositoryRoot, homeDirectory, configHome, stateHome, logDirectory } = scratch.options;
    const specs = planeServiceSpecs({
      nodeProgram, repositoryRoot, homeDirectory, configHome, stateHome, logDirectory,
      targets: { sidecar: targets.sidecar },
    });
    assert.equal(specs.tunnel, undefined);
    assert.equal("tunnel" in specs, false);
    assert.deepEqual([specs.sidecar.program, ...specs.sidecar.arguments], [
      process.execPath,
      posix.join(repositoryRoot, "packages", "sidecar", "dist", "bin.js"),
    ]);
  });
});
