import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { win32 } from "node:path";
import {
  createWindowsTaskServiceManager, legacyWindowsTaskDefinitions, parseWindowsTaskName, windowsTaskAssetHealthy, windowsTaskHostPath, windowsTaskXml,
  type AssetHealth, type ServiceDefinition, type ToolRun,
} from "../src/index.ts";

type Forms = Readonly<Record<string, readonly ServiceDefinition[]>>;
const fixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(new URL(`fixtures/windows-task/${name}.json`, import.meta.url), "utf8")) as Record<string, unknown>;
const LEGACY = fixture("legacy-action-definitions").definitions as Forms;
const HOST = Object.fromEntries(Object.entries(fixture("host-action-definitions").definitions as Record<string, { definitions: ServiceDefinition[] }>).map(([label, form]) => [label, form.definitions])) as Forms;
const DIGEST = fixture("host-action-definitions").digest as string;
const LABELS = Object.keys(LEGACY);

const action = (definitions: readonly ServiceDefinition[], key: "Command" | "Arguments", value: string): ServiceDefinition[] => definitions.map((definition, index) => index !== 0 ? definition : {
  path: definition.path,
  text: definition.text.split("\n").map((line) => line.startsWith(`Task/Actions/Exec/${key}=`) ? `Task/Actions/Exec/${key}=${Buffer.from(value, "utf8").toString("base64")}` : line).join("\n"),
});
const read = (definitions: readonly ServiceDefinition[], key: string): string => Buffer.from(definitions[0]!.text.split("\n").find((line) => line.startsWith(`${key}=`))!.slice(key.length + 1), "base64").toString("utf8");

void test("the host form rebuilds to the captured previous definitions for every captured spec", () => {
  assert.deepEqual(LABELS, ["always", "alwaysNoLog", "every"]);
  for (const label of LABELS) {
    assert.deepEqual(legacyWindowsTaskDefinitions(HOST[label]!), LEGACY[label], label);
    assert.equal(HOST[label]![1]!.text, LEGACY[label]![1]!.text, `${label}: the launcher is identical in both forms`);
  }
});

void test("a previous-form, changed or malformed host definition never rebuilds", () => {
  const host = HOST.every!;
  const command = read(host, "Task/Actions/Exec/Command");
  assert.equal(legacyWindowsTaskDefinitions(LEGACY.every!), undefined, "already the previous form");
  assert.equal(legacyWindowsTaskDefinitions(action(host, "Command", command.replace(DIGEST, DIGEST.slice(1)))), undefined, "63 hex digits");
  assert.equal(legacyWindowsTaskDefinitions(action(host, "Command", command.replace(DIGEST, DIGEST.toUpperCase()))), undefined, "uppercase digest");
  assert.equal(legacyWindowsTaskDefinitions(action(host, "Command", command.replace("cairn-task-host-", "other-host-"))), undefined, "another file name");
  assert.equal(legacyWindowsTaskDefinitions(action(host, "Command", `C:\\elsewhere\\cairn-task-host-${DIGEST}.exe`)), undefined, "another directory than the launcher");
  assert.equal(legacyWindowsTaskDefinitions(action(host, "Arguments", `${read(host, "Task/Actions/Exec/Arguments")} -Extra`)), undefined, "extra argument");
  assert.equal(legacyWindowsTaskDefinitions([host[0]!]), undefined, "launcher definition missing");
  const triggered = host.map((definition, index) => index !== 0 ? definition : { ...definition, text: definition.text.replace(/^(Task\/Triggers\/TimeTrigger\/Repetition\/Interval)=.*$/mu, `$1=${Buffer.from("PT5M").toString("base64")}`) });
  assert.notEqual(triggered[0]!.text, host[0]!.text, "control: the trigger edit changed the definition");
  assert.notDeepEqual(legacyWindowsTaskDefinitions(triggered), LEGACY.every, "a changed trigger rebuilds to a different definition than the captured one");
});

void test("the XML builder keeps the previous action by default and swaps only the action for a host", () => {
  const name = parseWindowsTaskName("cai3085-xml");
  assert.ok(typeof name === "string");
  const launcher = "C:\\state\\launchers\\cai3085-xml.ps1";
  const legacy = windowsTaskXml(name, launcher, { kind: "always" });
  const host = windowsTaskXml(name, launcher, { kind: "always" }, undefined, windowsTaskHostPath(DIGEST, "C:\\state\\launchers"));
  assert.match(legacy, /<Command>powershell\.exe<\/Command><Arguments>-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File &quot;C:\\state\\launchers\\cai3085-xml\.ps1&quot;<\/Arguments>/u);
  assert.equal(host, legacy.replace(/<Exec>.*<\/Exec>/u, `<Exec><Command>C:\\state\\launchers\\cairn-task-host-${DIGEST}.exe</Command><Arguments>&quot;${launcher}&quot;</Arguments></Exec>`));
});

const SPECIAL_LABELS: readonly [string, AssetHealth | undefined, boolean][] = [
  ["absent", undefined, false], ["ok", { host: "ok" }, true],
  ["missing", { host: "missing", path: "x" }, false], ["altered", { host: "altered", path: "x" }, false], ["unreadable", { host: "unreadable", path: "x" }, false],
  ["malformed status", { host: "fine" } as unknown as AssetHealth, false], ["empty object", {} as unknown as AssetHealth, false],
];

void test("one health rule keyed to the action form", () => {
  for (const label of LABELS) {
    assert.equal(windowsTaskAssetHealthy(LEGACY[label]!, undefined), true, `${label}: exact previous action, no asset to check`);
    assert.equal(windowsTaskAssetHealthy(LEGACY[label]!, { host: "missing", path: "x" }), false, `${label}: a previous action never carries host health`);
    for (const [reading, health, expected] of SPECIAL_LABELS) assert.equal(windowsTaskAssetHealthy(HOST[label]!, health), expected, `${label}: host action, health ${reading}`);
  }
  const host = HOST.always!;
  assert.equal(windowsTaskAssetHealthy(action(host, "Command", "C:\\other\\tool"), { host: "ok" }), false, "a foreign action is never healthy");
  assert.equal(windowsTaskAssetHealthy(action(LEGACY.always!, "Command", "C:\\evil.exe"), undefined), false, "a changed previous action is not qualified");
  assert.equal(windowsTaskAssetHealthy(action(host, "Arguments", "-File x"), { host: "ok" }), false, "host command with foreign arguments");
  assert.equal(windowsTaskAssetHealthy([{ path: "/Library/LaunchAgents/x.plist", text: "<plist/>" }], undefined), true, "a backend with no task action has no asset");
});

const reply = (answer: Record<string, unknown>, exitCode = 0): ToolRun => ({ exitCode, stdout: `cairn-task-result:${JSON.stringify(answer)}\r\n`, stderr: "" });

/** A manager whose inspect finds the given definitions and whose host-health step answers as given. */
function inspecting(definitions: readonly ServiceDefinition[], health: ToolRun | undefined) {
  const operations: string[] = [];
  const manager = createWindowsTaskServiceManager({
    platform: "win32", launcherDirectory: win32.dirname(definitions[1]!.path),
    runTool: (_executable, argumentList) => {
      const script = readFileSync(argumentList.at(-1) ?? "", "utf8").replace(/^\uFEFF/u, "");
      const operation = /# cairn-operation: (\S+)/u.exec(script)?.[1] ?? "unknown";
      operations.push(operation);
      if (operation === "inspect") return Promise.resolve(reply({ status: "present", definition: definitions[0]!.text, launcher: definitions[1]!.text, enabled: true, running: false, jobActive: 0 }));
      if (operation === "host-health" && health !== undefined) return Promise.resolve(health);
      return Promise.reject(new Error(`unexpected ${operation} step`));
    },
  });
  const taskName = definitions[0]!.path.slice("windows-task:\\".length);
  return { operations, inspect: () => manager.inspect({ kind: "windows-task", taskName }) };
}

void test("an inspected task reads missing, altered, unreadable and ok host health apart from ownership", async () => {
  const host = HOST.always!;
  const path = read(host, "Task/Actions/Exec/Command");
  const reading = async (health: ToolRun) => {
    const inspected = await inspecting(host, health).inspect();
    assert.equal(inspected.status, "present", "a bad host never makes the task unreadable");
    return inspected.status === "present" ? inspected.assetHealth : undefined;
  };
  const previous = inspecting(LEGACY.always!, undefined);
  const previousReading = await previous.inspect();
  assert.equal(previousReading.status === "present" ? previousReading.assetHealth : "unreadable", undefined, "previous form: no reading");
  assert.deepEqual(previous.operations, ["inspect"], "a previous-form task pays no host-health call");
  assert.deepEqual(await reading(reply({ status: "hashed", digest: DIGEST })), { host: "ok" });
  assert.deepEqual(await reading(reply({ status: "hashed", digest: "0".repeat(64) })), { host: "altered", path });
  assert.deepEqual(await reading(reply({ status: "missing" })), { host: "missing", path });
  assert.deepEqual(await reading(reply({ status: "failed", step: "hash-host", message: "no" }, 1)), { host: "unreadable", path });
  assert.deepEqual(await reading(reply({ status: "hashed" })), { host: "unreadable", path });
  assert.deepEqual(await reading(reply({ status: "surprise" })), { host: "unreadable", path });
});
