import assert from "node:assert/strict";
import { posix, win32 } from "node:path";
import test from "node:test";
import type { ServiceDefinition } from "@cairn/host-service";
import type { InstallRecord, RecordedService } from "../src/install-shared-types.ts";
import { decideReleaseFields, previousReleaseRoot, RELEASE_FIELDS, rootBefore, samePath } from "../src/release-paths.ts";

const CONNECTOR = ["packages", "connector", "dist", "bin.js"];

function launchd(...programArguments: string[]): ServiceDefinition[] {
  return [{ path: "/agents/cairn.connector.plist", text: `<plist version="1.0"><dict><key>Label</key><string>cairn.connector</string><key>ProgramArguments</key><array>${programArguments.map((value) => `<string>${value}</string>`).join("")}</array></dict></plist>\n` }];
}
function windows(argumentsLine: string): ServiceDefinition[] {
  return [{ path: "windows-task:\\cairn.connector", text: "Task/Actions/Exec/Command=powershell.exe" },
    { path: "C:\\state\\launchers\\cairn.connector.ps1", text: ["$program = 'C:\\node\\node.exe'", argumentsLine, "  & $program @programArguments", ""].join("\r\n") }];
}
function record(service: Partial<RecordedService> | undefined, releaseRoot?: string): InstallRecord {
  const services: Record<string, RecordedService> = service === undefined ? {} : {
    "cairn.connector": { target: { kind: "launchd", label: "cairn.connector" }, recorded: null, pending: null, adopted: false, appliedDigest: null, ...service },
  };
  return { version: 1, services, pendingRestarts: [], tunnelDigest: null, ...(releaseRoot === undefined ? {} : { releaseRoot }) };
}

void test("the release fields are exactly these three, with these suffixes", () => {
  assert.deepEqual(RELEASE_FIELDS.map((field) => [field.key, field.path.join("."), field.suffix.join("/")]), [
    ["sidecar.webBuildDirectory", "sidecar.webBuildDirectory", "apps/web/dist"],
    ["connector.corpusMcpHost.serverPath", "connector.corpusMcpHost.serverPath", "packages/mcp/dist/server.mjs"],
    ["connector.corpusPublisher.serverPath", "connector.corpusPublisher.serverPath", "packages/mcp/dist/server.mjs"],
  ]);
});

void test("on Windows, roots and paths compare across drive-letter case and mixed separators", () => {
  assert.equal(rootBefore("C:/Apps/me/release/Packages\\Connector/dist\\BIN.js", CONNECTOR, win32), "C:\\Apps\\me\\release");
  assert.equal(rootBefore("C:\\packages\\connector\\dist\\bin.js", CONNECTOR, win32), undefined);
  assert.equal(rootBefore("relative\\packages\\connector\\dist\\bin.js", CONNECTOR, win32), undefined);
  assert.equal(samePath("c:\\Apps\\Me\\release\\", "C:/apps/me/RELEASE", win32), true);
  assert.equal(samePath("/opt/Release", "/opt/release", posix), false);
});

void test("with a known previous release, only paths under it move", () => {
  const saved = {
    sidecar: { webBuildDirectory: "/old/apps/web/dist" },
    connector: { corpusMcpHost: { serverPath: "/old/packages/mcp/dist/server.mjs" }, corpusPublisher: { serverPath: "/elsewhere/packages/mcp/dist/server.mjs" } },
  };
  assert.deepEqual(decideReleaseFields(saved, "/new", "/old", false, posix), [
    { key: "sidecar.webBuildDirectory", kind: "move", from: "/old/apps/web/dist", to: "/new/apps/web/dist" },
    { key: "connector.corpusMcpHost.serverPath", kind: "move", from: "/old/packages/mcp/dist/server.mjs", to: "/new/packages/mcp/dist/server.mjs" },
    { key: "connector.corpusPublisher.serverPath", kind: "unmatched", from: "/elsewhere/packages/mcp/dist/server.mjs" },
  ]);
  assert.deepEqual(decideReleaseFields(saved, "/new", "/old", true, posix).map((decision) => decision.kind), ["move", "move", "unmatched"]);
});

void test("a publisher copied from the MCP host follows it when --overwrite replaces the host, and only then", () => {
  // The record still names the first release while the config already moved to a second one (a record write that did not land).
  const saved = { connector: { corpusMcpHost: { serverPath: "/second/packages/mcp/dist/server.mjs" }, corpusPublisher: { serverPath: "/second/packages/mcp/dist/server.mjs" } } };
  assert.deepEqual(decideReleaseFields(saved, "/third", "/first", false, posix).map((decision) => decision.kind), ["unmatched", "unmatched"]);
  assert.deepEqual(decideReleaseFields(saved, "/third", "/first", true, posix).map((decision) => decision.kind), ["unmatched", "move"]);
  const handSet = { connector: { ...saved.connector, corpusPublisher: { serverPath: "/elsewhere/packages/mcp/dist/server.mjs" } } };
  assert.deepEqual(decideReleaseFields(handSet, "/third", "/first", true, posix).map((decision) => decision.kind), ["unmatched", "unmatched"]);
});

void test("the previous release comes from the saved root first, then the recorded connector", () => {
  const legacy = launchd("/usr/bin/node", "/old/packages/connector/dist/bin.js");
  assert.equal(previousReleaseRoot(record({ recorded: legacy }, "/saved"), "cairn.connector", posix), "/saved");
  assert.equal(previousReleaseRoot(record({ recorded: legacy }), "cairn.connector", posix), "/old");
  assert.equal(previousReleaseRoot(record({ recorded: legacy, pending: launchd("/usr/bin/node", "/old/packages/connector/dist/bin.js") }), "cairn.connector", posix), "/old");
  const task = { target: { kind: "windows-task" as const, taskName: "cairn.connector" } };
  assert.equal(previousReleaseRoot(record({ ...task, recorded: windows("$programArguments = @('C:\\Apps\\O''Brien\\old\\packages\\connector\\dist\\bin.js')") }), "cairn.connector", win32), "C:\\Apps\\O'Brien\\old");
});
