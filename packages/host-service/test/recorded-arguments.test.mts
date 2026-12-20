import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createLaunchdServiceManager, type ServiceDefinition, type ServiceSpec } from "../src/index.ts";
import { recordedLaunchCommand, recordedProgramArguments, runsThroughServiceLog, systemdCommandWords } from "../src/recorded-arguments.ts";
import { serviceLogCommand } from "../src/service-log.ts";
import { systemdExecStartLine } from "../src/systemd-user.ts";
import { launcherArgumentsLine } from "../src/windows-task.ts";
import { CONNECTOR_PROGRAM_ARGUMENTS, PLUTIL_SHIM_FIRST_CONNECTOR_PLIST, RECORDED_CONNECTOR_PLIST } from "./support/connector-plists.mts";

type Forms = Readonly<Record<string, readonly ServiceDefinition[]>>;
const legacy = JSON.parse(readFileSync(new URL("fixtures/windows-task/legacy-action-definitions.json", import.meta.url), "utf8")) as { definitions: Forms };
const hosted = JSON.parse(readFileSync(new URL("fixtures/windows-task/host-action-definitions.json", import.meta.url), "utf8")) as { definitions: Record<string, { definitions: ServiceDefinition[] }> };

async function launchdDefinitions(programArguments: readonly string[], logged = true): Promise<readonly ServiceDefinition[]> {
  const manager = createLaunchdServiceManager({ platform: "darwin", userId: 501, agentsDirectory: "/opt/agents", runTool: () => Promise.reject(new Error("render runs no tool")) });
  const spec: ServiceSpec = { target: { kind: "launchd", label: "cairn.connector" }, program: programArguments[0]!, arguments: programArguments.slice(1),
    workingDirectory: "/opt/home", environment: { HOME: "/opt/home" }, agentCommands: [], run: { kind: "always" }, ...(logged ? { logPath: "/opt/state/connector.log", logNode: "/opt/node" } : {}) };
  const rendered = await manager.render(spec);
  assert.equal(rendered.status, "rendered");
  return rendered.status === "rendered" ? rendered.definitions : [];
}

function windowsDefinitions(argumentsLine: string): readonly ServiceDefinition[] {
  const [task, launcher] = legacy.definitions.always!;
  const text = launcher!.text.split("\r\n").map((line) => line.startsWith("$programArguments = @(") ? argumentsLine : line).join("\r\n");
  return [task!, { path: launcher!.path, text }];
}

void test("a rendered launchd job gives back its program and arguments, entities included", async () => {
  for (const programArguments of [
    ["/usr/local/bin/node", "/srv/someone/cairn-release-ab12/packages/connector/dist/bin.js"],
    ["/opt/node", "/srv/a&b <c> \"d\" it's/packages/connector/dist/bin.js"],
  ]) assert.deepEqual(recordedProgramArguments(await launchdDefinitions(programArguments), "launchd"), programArguments);
});

void test("a launchd job plutil rewrote with sorted keys and tab indents gives back the same program and arguments", () => {
  const read = (text: string) => recordedProgramArguments([{ path: "/agents/cairn.connector.plist", text }], "launchd");
  assert.deepEqual(read(PLUTIL_SHIM_FIRST_CONNECTOR_PLIST), CONNECTOR_PROGRAM_ARGUMENTS);
  assert.deepEqual(read(RECORDED_CONNECTOR_PLIST), CONNECTOR_PROGRAM_ARGUMENTS);
});

void test("captured Windows task renders give back the launcher's arguments", () => {
  for (const definitions of [...Object.values(legacy.definitions), ...Object.values(hosted.definitions).map((form) => form.definitions)]) {
    assert.deepEqual(recordedProgramArguments(definitions, "windows-task"), ["C:\\cairn\\bin.js", "run"]);
  }
});

void test("the launch command is the executable each manager runs, followed by its arguments, and nothing for a form it cannot vouch for", async () => {
  const [rendered] = await launchdDefinitions(["/opt/node", "/opt/cairn/bin.js"]);
  const launchd = (edit: (text: string) => string) => recordedLaunchCommand([{ path: rendered!.path, text: edit(rendered!.text) }], "launchd");
  const before = "<key>ProgramArguments</key>";
  const command = launchd((text) => text);
  assert.deepEqual(command?.slice(0, 4), ["/opt/node", "/opt/node", "--input-type=module", "--eval"]);
  assert.deepEqual(command?.slice(11), ["/opt/node", "/opt/cairn/bin.js"]);
  assert.deepEqual(launchd((text) => text.replace(before, `<key>Program</key><string>/opt/override/node</string>${before}`)), ["/opt/override/node", ...command.slice(1)]);
  for (const [edit, form] of [
    [(text: string) => text.replace(before, `<key>BundleProgram</key><string>Contents/MacOS/app</string>${before}`), "BundleProgram"],
    [(text: string) => text.replace(before, `<key>Program</key><integer>1</integer>${before}`), "a non-string Program"],
    [(text: string) => text.replace(/<key>ProgramArguments<\/key><array>.*?<\/array>/u, "<key>ProgramArguments</key><array></array>"), "empty ProgramArguments"],
  ] as const) assert.equal(launchd(edit), undefined, form);
  const node = "C:\\Program Files\\nodejs\\node.exe";
  for (const definitions of [...Object.values(legacy.definitions), ...Object.values(hosted.definitions).map((form) => form.definitions)]) {
    assert.deepEqual(recordedLaunchCommand(definitions, "windows-task"), [node, "C:\\cairn\\bin.js", "run"]);
    const [task, launcher] = definitions;
    const otherAction = task!.text.split("\n").map((line) => line.startsWith("Task/Actions/Exec/Command=") ? `Task/Actions/Exec/Command=${Buffer.from("C:\\other\\app.exe").toString("base64")}` : line).join("\n");
    assert.equal(recordedLaunchCommand([{ ...task!, text: otherAction }, launcher!], "windows-task"), undefined, "an action that does not run the launcher");
    assert.equal(recordedLaunchCommand([launcher!], "windows-task"), undefined, "no task definition");
  }
});

void test("Windows arguments with doubled straight and curly quote marks, spaces and non-ASCII read back exactly", () => {
  for (const argumentList of [
    ["C:\\Apps\\O'Brien Smith\\cairn-release-ab12\\packages\\connector\\dist\\bin.js"],
    ["C:\\Apps\\Zoë Ünïcode 測試\\cairn release\\packages\\connector\\dist\\bin.js", "run"],
    ["C:\\Apps\\it\u2019s \u2018x\u2019 \u201ay\u201b\\bin.js", ""],
    [],
  ]) assert.deepEqual(recordedProgramArguments(windowsDefinitions(launcherArgumentsLine(argumentList)), "windows-task"), argumentList);
});

void test("a systemd unit's ExecStart words read back exactly, and a repeated or altered line reads as nothing", () => {
  const words = ["/bin/sh", "-c", "exec \"$0\" \"$@\"", "C:\\odd path\\50%", "--session", "next-session"];
  const unit = (lines: readonly string[]): readonly ServiceDefinition[] => [{ path: "/units/cairn.herdr.service", text: ["[Service]", ...lines, ""].join("\n") }];
  assert.deepEqual(systemdCommandWords(unit([systemdExecStartLine(words)])), words);
  assert.equal(systemdCommandWords(unit([systemdExecStartLine(words), systemdExecStartLine(words)])), undefined);
  assert.equal(systemdCommandWords(unit([`${systemdExecStartLine(words)} trailing`])), undefined);
  assert.equal(systemdCommandWords(unit([])), undefined);
});

void test("only a launchd or systemd job that starts its service through the log runner reads as one", async () => {
  const service = ["/opt/node", "/srv/cairn/packages/connector/dist/bin.js"];
  const unit = (words: readonly string[]): readonly ServiceDefinition[] => [{ path: "/units/cairn.connector.service", text: ["[Service]", systemdExecStartLine(words), ""].join("\n") }];
  assert.equal(runsThroughServiceLog(await launchdDefinitions(service), "launchd"), true);
  assert.equal(runsThroughServiceLog(await launchdDefinitions(service, false), "launchd"), false);
  assert.equal(runsThroughServiceLog(unit(serviceLogCommand("/opt/node", "/opt/state/connector.log", service)), "systemd-user"), true);
  assert.equal(runsThroughServiceLog(unit(service), "systemd-user"), false);
  assert.equal(runsThroughServiceLog(unit([...service, "--", "cairn-service-log"]), "systemd-user"), false);
  assert.equal(runsThroughServiceLog(legacy.definitions.always!, "windows-task"), false);
});
