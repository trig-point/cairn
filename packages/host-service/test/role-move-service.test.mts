import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  createLaunchdServiceManager, isRoleMoveServiceDefinition, resolveRoleMoveLockPath,
  ROLE_MOVE_INTERVAL_SECONDS, ROLE_MOVE_SERVICE_NAME, roleMoveServiceSpec, roleMoveServiceTarget,
  windowsTaskXml, launcherArgumentsLine,
} from "../src/index.ts";

void test("roleMoveServiceSpec configures a 60-second every service on macOS and Windows", () => {
  const mac = roleMoveServiceSpec({
    target: roleMoveServiceTarget("darwin"),
    nodeProgram: "/opt/node/bin/node",
    cliPath: "/opt/cairn/packages/cli/dist/bin.js",
    role: "host",
    targetMachine: "next-host",
    number: 3,
    homeDirectory: "/opt/home",
    configHome: "/opt/config",
    stateHome: "/opt/state",
    logPath: "/opt/state/cairn/logs/role-move.log",
  });
  assert.deepEqual(mac, {
    target: { kind: "launchd", label: ROLE_MOVE_SERVICE_NAME },
    program: "/opt/node/bin/node",
    arguments: ["/opt/cairn/packages/cli/dist/bin.js", "role-move", "run", "--role", "host", "--to", "next-host", "--number", "3", "--service-name", ROLE_MOVE_SERVICE_NAME],
    workingDirectory: "/opt/home",
    environment: { HOME: "/opt/home", XDG_CONFIG_HOME: "/opt/config", XDG_STATE_HOME: "/opt/state" },
    agentCommands: [],
    run: { kind: "every", intervalSeconds: ROLE_MOVE_INTERVAL_SECONDS },
    logPath: "/opt/state/cairn/logs/role-move.log",
    logNode: "/opt/node/bin/node",
  });

  const win = roleMoveServiceSpec({
    target: roleMoveServiceTarget("win32", "cairn.custom-move"),
    nodeProgram: "C:\\Cairn\\node.exe",
    cliPath: "C:\\Cairn\\current\\packages\\cli\\dist\\bin.js",
    role: "gateways",
    targetMachine: "gw-2",
    number: 5,
    homeDirectory: "C:\\Users\\tester",
    logPath: "C:\\Users\\tester\\.local\\state\\cairn\\logs\\role-move.log",
    releaseLink: "C:\\Cairn\\current",
  });
  assert.deepEqual(win.target, { kind: "windows-task", taskName: "cairn.custom-move" });
  assert.deepEqual(win.run, { kind: "every", intervalSeconds: 60 });
  assert.equal("logNode" in win, false);
  assert.equal(win.releaseLink, "C:\\Cairn\\current");
});

void test("resolveRoleMoveLockPath places the move lock inside program-runs", () => {
  const lockPath = resolveRoleMoveLockPath({ HOME: "/opt/home", XDG_STATE_HOME: "/opt/state" });
  assert.equal(lockPath, join("/opt/state", "cairn", "program-runs", "role-move-lock.db"));
});

void test("isRoleMoveServiceDefinition recognizes Cairn move definitions and rejects foreign jobs", async () => {
  const manager = createLaunchdServiceManager({ platform: "darwin", userId: 501, agentsDirectory: "/tmp/agents" });
  const spec = roleMoveServiceSpec({
    target: roleMoveServiceTarget("darwin"),
    nodeProgram: "/opt/node/bin/node",
    cliPath: "/opt/cairn/packages/cli/dist/bin.js",
    role: "gateways",
    targetMachine: "gw-2",
    number: 4,
    homeDirectory: "/opt/home",
    logPath: "/opt/state/cairn/logs/role-move.log",
  });
  const rendered = await manager.render(spec);
  assert.equal(rendered.status, "rendered");
  assert.equal(isRoleMoveServiceDefinition(rendered.definitions, "launchd"), true);

  const foreign = await manager.render({ ...spec, arguments: ["/opt/other/script.js"] });
  assert.equal(foreign.status, "rendered");
  assert.equal(isRoleMoveServiceDefinition(foreign.definitions, "launchd"), false);

  const launcherPath = "C:\\Users\\tester\\.local\\state\\cairn\\launchers\\cairn.role-move.ps1";
  const winArgs = ["C:\\Cairn\\cli.js", "role-move", "run", "--role", "host", "--to", "next", "--number", "2", "--service-name", ROLE_MOVE_SERVICE_NAME];
  const winTask = { path: `windows-task:\\${ROLE_MOVE_SERVICE_NAME}`, text: `Task/Actions/Exec/Command=${Buffer.from("powershell.exe").toString("base64")}\nTask/Actions/Exec/Arguments=${Buffer.from(`-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${launcherPath}"`).toString("base64")}` };
  const winLauncher = { path: launcherPath, text: ["$program = 'C:\\Cairn\\node.exe'", launcherArgumentsLine(winArgs), ""].join("\r\n") };
  assert.equal(isRoleMoveServiceDefinition([winTask, winLauncher], "windows-task"), true);
  assert.equal(windowsTaskXml(ROLE_MOVE_SERVICE_NAME as never, launcherPath, { kind: "every", intervalSeconds: 60 }, "2027-01-15T18:30:00Z").includes("PT60S"), true);
  const foreignWin = { path: launcherPath, text: ["$program = 'C:\\Cairn\\node.exe'", launcherArgumentsLine(["C:\\other.js"]), ""].join("\r\n") };
  assert.equal(isRoleMoveServiceDefinition([winTask, foreignWin], "windows-task"), false);
});
