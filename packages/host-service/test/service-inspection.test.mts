import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createLaunchdServiceManager,
  createSystemdUserServiceManager,
  type ServiceSpec,
  type ToolRun,
} from "../src/index.ts";

const NAME = "test.cairn.inspect";
const OK: ToolRun = { exitCode: 0, stdout: "", stderr: "" };
const ABSENT: ToolRun = { exitCode: 113, stdout: "", stderr: "Could not find service" };

// The launchd and systemd managers take POSIX paths, so a Windows host spells its scratch directory that way.
function servicePath(path: string): string {
  return process.platform === "win32" ? path.replace(/^[A-Za-z]:/u, "").replaceAll("\\", "/") : path;
}

function spec(root: string): ServiceSpec {
  const home = servicePath(root);
  return {
    target: { kind: "launchd", label: NAME },
    program: process.platform === "win32" ? "/opt/cairn/bin/node" : process.execPath,
    arguments: ["/release/bin.js", "--config", "/config/config.json"],
    workingDirectory: home,
    environment: { HOME: home, XDG_CONFIG_HOME: `${home}/config`, XDG_STATE_HOME: `${home}/state` },
    agentCommands: ["codex", "claude"],
    run: { kind: "always" },
  };
}

async function scratch(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cairn-service-inspect-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function launchd(root: string, initial: ToolRun = ABSENT) {
  let printed = initial;
  const calls: string[][] = [];
  const manager = createLaunchdServiceManager({
    platform: "darwin", userId: 501, agentsDirectory: root,
    resolveAgentCli: (command) => Promise.resolve({ found: true, command, directory: `/opt/${command}/bin` }),
    runTool: (executable, argumentList) => {
      calls.push([executable, ...argumentList]);
      if (argumentList[0] === "print") return Promise.resolve(printed);
      if (argumentList[0] === "bootstrap") printed = { ...OK, stdout: `job = {\n\tpath = ${String(argumentList[2])}\n\tstate = running\n\tpid = 123\n}\n` };
      if (argumentList[0] === "bootout") printed = ABSENT;
      return Promise.resolve(OK);
    },
    pauseBetweenChecks: async () => {},
  });
  return { manager, calls, setPrinted: (value: ToolRun) => { printed = value; } };
}

void test("launchd rendering writes nothing and exactly matches the installed whole definition", async () => {
  await scratch(async (root) => {
    const setup = launchd(root);
    const request = { ...spec(root), environment: { ...spec(root).environment, CAIRN_INSTALLED_AGENT_KINDS: "claude,codex" } };
    const rendering = await setup.manager.render(request);
    assert.equal(rendering.status, "rendered");
    assert.deepEqual(await readdir(root), []);
    assert.deepEqual(setup.calls, []);
    assert.equal((await setup.manager.register(request)).outcome, "registered");
    const inspection = await setup.manager.inspect(request.target);
    assert.equal(inspection.status, "present");
    if (inspection.status !== "present" || rendering.status !== "rendered") return;
    assert.deepEqual(inspection.definitions, rendering.definitions);
    assert.equal(inspection.loaded, true);
    assert.equal(inspection.running, true);
    assert.match(inspection.definitions[0]?.text ?? "", /--config/u);
    assert.match(inspection.definitions[0]?.text ?? "", /XDG_STATE_HOME/u);
    assert.match(inspection.definitions[0]?.text ?? "", /CAIRN_INSTALLED_AGENT_KINDS/u);
    await writeFile(join(root, `${NAME}.plist`), "a foreign full definition\n");
    const foreign = await setup.manager.inspect(request.target);
    assert.equal(foreign.status, "present");
    if (foreign.status === "present") assert.equal(foreign.definitions[0]?.text, "a foreign full definition\n");
  });
});

void test("launchd distinguishes absent, unloaded and loaded scheduled definitions", async () => {
  await scratch(async (root) => {
    const setup = launchd(root);
    const request = spec(root);
    assert.deepEqual(await setup.manager.inspect(request.target), { status: "absent", name: NAME });
    await writeFile(join(root, `${NAME}.plist`), "whole definition");
    const unloaded = await setup.manager.inspect(request.target);
    assert.equal(unloaded.status, "present");
    if (unloaded.status === "present") assert.deepEqual([unloaded.loaded, unloaded.running], [false, false]);
    setup.setPrinted({ ...OK, stdout: `job = {\n\tpath = ${join(root, `${NAME}.plist`)}\n\tstate = waiting\n}\n` });
    const scheduled = await setup.manager.inspect(request.target);
    assert.equal(scheduled.status, "present");
    if (scheduled.status === "present") assert.deepEqual([scheduled.loaded, scheduled.running], [true, false]);
  });
});

void test("launchd refuses unknown, empty and malformed supervisor answers instead of claiming absence", async () => {
  await scratch(async (root) => {
    const setup = launchd(root);
    await writeFile(join(root, `${NAME}.plist`), "whole definition");
    for (const printed of [OK, { ...OK, stdout: `job = {\n\tpath = ${join(root, `${NAME}.plist`)}\n\tstate = mystery\n}\n` }, { ...OK, stdout: "job = {\n\tstate = running\n\tstate = waiting\n}\n" }, { ...ABSENT, stderr: "Permission denied" }, { ...ABSENT, exitCode: 1 }]) {
      setup.setPrinted(printed);
      assert.equal((await setup.manager.inspect(spec(root).target)).status, "unreadable");
    }
    setup.setPrinted({ ...OK, stdout: "job = {\n\tstate = running\n}\n" });
    assert.equal((await setup.manager.inspect(spec(root).target)).status, "unreadable");
    setup.setPrinted(ABSENT);
    await writeFile(join(root, `${NAME}.plist`), "");
    assert.equal((await setup.manager.inspect(spec(root).target)).status, "unreadable");
    await rm(join(root, `${NAME}.plist`));
    await mkdir(join(root, `${NAME}.plist`));
    assert.equal((await setup.manager.inspect(spec(root).target)).status, "unreadable");
  });
});

void test("launchd inspection reads the service state from the captured block and skips nested states", async () => {
  await scratch(async (root) => {
    const output = readFileSync(new URL("fixtures/launchd/host-install-running.txt", import.meta.url), "utf8").replace("<SCRATCH>/agents/cairn-smoke-2055.sidecar.plist", join(root, `${NAME}.plist`));
    const setup = launchd(root, { ...OK, stdout: output });
    await writeFile(join(root, `${NAME}.plist`), "whole definition");
    const state = await setup.manager.inspect(spec(root).target);
    assert.equal(state.status, "present");
    if (state.status === "present") assert.deepEqual([state.loaded, state.running, state.pid], [true, true, 22230]);
    for (const [changed, expected] of [
      [output.replace("\tstate = running", "\tstate = running\n\tstate = waiting"), "multiple service-level state entries"],
      [output.replace("\tstate = running\n", ""), "missing service-level state"],
    ]) {
      setup.setPrinted({ ...OK, stdout: changed! });
      const refused = await setup.manager.inspect(spec(root).target);
      assert.equal(refused.status, "unreadable");
      assert.equal(refused.name, NAME);
      if (refused.status === "unreadable") assert.ok(refused.message.includes(expected!));
    }
  });
});

void test("launchd inspection reads only the captured service-level path and refuses missing or colliding paths", async () => {
  await scratch(async (root) => {
    const expectedPath = join(root, `${NAME}.plist`);
    const foreignPath = join(root, "foreign", "other-app.plist");
    const capture = readFileSync(new URL("fixtures/launchd/host-install-running.txt", import.meta.url), "utf8");
    const output = capture.replace("<SCRATCH>/agents/cairn-smoke-2055.sidecar.plist", expectedPath).replace("\targuments = {", `\targuments = {\n\t\tpath = ${foreignPath}`);
    const setup = launchd(root, { ...OK, stdout: output });
    await writeFile(expectedPath, "owned whole definition");
    const matched = await setup.manager.inspect(spec(root).target);
    assert.equal(matched.status, "present");
    if (matched.status === "present") assert.deepEqual(matched.definitions, [{ path: expectedPath, text: "owned whole definition" }]);
    for (const [changed, message] of [
      [output.replace(`\tpath = ${expectedPath}\n`, ""), "missing service-level path"],
      [output.replace(`\tpath = ${expectedPath}\n`, `\tpath = ${foreignPath}\n`), "other job must be removed by hand"],
      [output.replace(`\tpath = ${expectedPath}\n`, `\tpath = ${expectedPath}\n\tpath = ${foreignPath}\n`), "multiple service-level path entries"],
    ]) {
      setup.setPrinted({ ...OK, stdout: changed! });
      const refused = await setup.manager.inspect(spec(root).target);
      assert.equal(refused.status, "unreadable", message);
      if (refused.status === "unreadable") assert.ok(refused.message.includes(message!), refused.message);
    }
  });
});

function systemd(root: string) {
  const states = new Map<string, ToolRun>();
  const calls: string[][] = [];
  const manager = createSystemdUserServiceManager({
    platform: "linux", unitDirectory: root,
    resolveAgentCli: (command) => Promise.resolve({ found: true, command, directory: `/opt/${command}/bin` }),
    runTool: (executable, argumentList) => {
      calls.push([executable, ...argumentList]);
      const unit = argumentList.at(-1) ?? "";
      assert.equal(executable, "systemctl");
      assert.equal(argumentList[1], "show");
      return Promise.resolve(states.get(unit) ?? systemdState(unit, "not-found", "", 0));
    },
  });
  return { manager, calls, states };
}

function systemdState(unit: string, load: string, file: string, pid: number, fragment = ""): ToolRun {
  const kind = unit.endsWith(".service") ? "service" : "timer";
  const fixture = `show-${kind}-${load === "not-found" ? "absent" : "running"}`;
  const captured = JSON.parse(readFileSync(new URL(`fixtures/systemd-user/${fixture}.json`, import.meta.url), "utf8")) as ToolRun;
  const changes = new Map([
    ["LoadState", load], ["UnitFileState", file], ["MainPID", String(pid)], ["FragmentPath", fragment],
    ["ActiveState", pid > 0 ? "active" : "inactive"], ["SubState", pid > 0 ? "running" : "dead"],
  ]);
  const stdout = captured.stdout.split("\n").map((line) => {
    const key = line.slice(0, line.indexOf("="));
    const replacement = changes.get(key);
    return replacement === undefined ? line : `${key}=${replacement}`;
  }).join("\n");
  return { ...captured, stdout };
}

void test("systemd renders without writes or supervisor calls and inspects service plus timer bytes", async () => {
  await scratch(async (root) => {
    const setup = systemd(root);
    const request: ServiceSpec = { ...spec(root), target: { kind: "systemd-user", unitName: NAME }, run: { kind: "every", intervalSeconds: 300 } };
    const rendering = await setup.manager.render(request);
    assert.equal(rendering.status, "rendered");
    assert.deepEqual(setup.calls, []);
    assert.deepEqual(await readdir(root), []);
    assert.equal((await setup.manager.inspect(request.target)).status, "absent");
    if (rendering.status !== "rendered") return;
    assert.equal(rendering.definitions.length, 2);
    for (const definition of rendering.definitions) await writeFile(definition.path, definition.text);
    setup.states.set(`${NAME}.service`, systemdState(`${NAME}.service`, "loaded", "static", 0, join(root, `${NAME}.service`)));
    setup.states.set(`${NAME}.timer`, systemdState(`${NAME}.timer`, "loaded", "enabled", 0, join(root, `${NAME}.timer`)));
    const inspection = await setup.manager.inspect(request.target);
    assert.equal(inspection.status, "present");
    if (inspection.status !== "present") return;
    assert.deepEqual(inspection.definitions, rendering.definitions);
    assert.deepEqual([inspection.loaded, inspection.running], [false, false]);
    setup.states.set(`${NAME}.timer`, systemdState(`${NAME}.timer`, "loaded", "enabled", 1, join(root, `${NAME}.timer`)));
    const scheduled = await setup.manager.inspect(request.target);
    assert.equal(scheduled.status, "present");
    if (scheduled.status === "present") assert.deepEqual([scheduled.loaded, scheduled.running], [true, false]);
    setup.states.set(`${NAME}.service`, systemdState(`${NAME}.service`, "loaded", "static", 234, join(root, `${NAME}.service`)));
    const running = await setup.manager.inspect(request.target);
    assert.equal(running.status, "present");
    if (running.status === "present") assert.equal(running.running, true);
  });
});

void test("systemd distinguishes cached disabled, unloaded and running continuous services", async () => {
  await scratch(async (root) => {
    const setup = systemd(root);
    const request = { ...spec(root), target: { kind: "systemd-user" as const, unitName: NAME } };
    await writeFile(join(root, `${NAME}.service`), "complete installed service");
    for (const [load, file, pid, expectedLoaded, expectedRunning] of [
      ["not-found", "", 0, false, false], ["loaded", "disabled", 0, false, false], ["loaded", "enabled", 345, true, true], ["loaded", "enabled", 0, true, false],
    ] as const) {
      setup.states.set(`${NAME}.service`, systemdState(`${NAME}.service`, load, file, pid));
      const inspection = await setup.manager.inspect(request.target);
      assert.equal(inspection.status, "present");
      if (inspection.status === "present") assert.deepEqual([inspection.loaded, inspection.running], [expectedLoaded, expectedRunning]);
    }
  });
});

void test("systemd refuses missing files, missing properties, foreign fragments and unknown states", async () => {
  await scratch(async (root) => {
    const setup = systemd(root);
    const target = { kind: "systemd-user" as const, unitName: NAME };
    setup.states.set(`${NAME}.service`, systemdState(`${NAME}.service`, "loaded", "enabled", 1));
    assert.equal((await setup.manager.inspect(target)).status, "unreadable");
    await writeFile(join(root, `${NAME}.service`), "installed");
    for (const answer of [
      OK,
      { ...OK, exitCode: 1, stderr: "bus unreachable" },
      systemdState(`${NAME}.service`, "mystery", "enabled", 1),
      systemdState(`${NAME}.service`, "loaded", "mystery", 1),
      systemdState(`${NAME}.service`, "loaded", "enabled", 1, "/foreign/service"),
      { ...OK, stdout: systemdState(`${NAME}.service`, "loaded", "enabled", 1).stdout.replace("MainPID=1", "MainPID=bogus") },
    ]) {
      setup.states.set(`${NAME}.service`, answer);
      assert.equal((await setup.manager.inspect(target)).status, "unreadable");
    }
    setup.states.set(`${NAME}.service`, systemdState(`${NAME}.service`, "loaded", "static", 0));
    setup.states.set(`${NAME}.timer`, systemdState(`${NAME}.timer`, "loaded", "enabled", 0));
    assert.equal((await setup.manager.inspect(target)).status, "unreadable");
  });
});

