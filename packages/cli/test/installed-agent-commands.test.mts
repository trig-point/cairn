import assert from "node:assert/strict";
import test from "node:test";
import { connectorServiceSpec, headlessHerdrServiceSpec, type AgentCliLookup, type ServiceSpec, type ServiceTarget } from "@cairn/host-service";
import { recordInstalledAgentKinds, withInstalledAgentCommands } from "../src/installed-agent-commands.ts";
import { type InstallRecord } from "../src/host-install-record.ts";

const spec: ServiceSpec = { target: { kind: "launchd", label: "test.connector" }, program: process.execPath,
  arguments: [], workingDirectory: "/tmp", environment: {}, run: { kind: "always" }, agentCommands: ["codex", "claude", "docker"] };

void test("service PATH checks use recorded agents and retain required non-agent tools", async () => {
  const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
  const problems: string[] = [];
  assert.throws(() => withInstalledAgentCommands(spec, record), /installed agent kinds are missing/u);
  for (const present of ["codex", "claude", "both", "neither"]) {
    await recordInstalledAgentKinds(record, problems, (command) => Promise.resolve(command === present || present === "both" && command !== "agy"
      ? { found: true, command, directory: "/tools" } : { found: false, command, detail: "not installed" }));
    if (present === "neither") {
      assert.deepEqual(record.agentKinds, []);
      assert.match(problems[0]!, /Claude Code, Codex or Gemini/u);
      assert.throws(() => withInstalledAgentCommands(spec, record), /installed agent kinds are missing/u);
    } else {
      assert.deepEqual(problems, []);
      assert.deepEqual(record.agentKinds, present === "both" ? ["claude", "codex"] : [present]);
      assert.deepEqual(withInstalledAgentCommands(spec, record).agentCommands, present === "both" ? ["codex", "claude", "docker"] : [present, "docker"]);
    }
    assert.deepEqual(spec.agentCommands, ["codex", "claude", "docker"]);
  }
});

const answering = (found: readonly string[], failed: readonly string[] = []) => (command: string): Promise<AgentCliLookup> => Promise.resolve(found.includes(command)
  ? { found: true, command, directory: "/tools" } : { found: false, command, ...(failed.includes(command) ? { detail: "shell failed" } : { absent: true, detail: "not installed" }) });

void test("agy is recorded only when it is the only agent", async () => {
  for (const [installed, kinds] of [[["claude", "agy"], ["claude"]], [["claude", "codex", "agy"], ["claude", "codex"]], [["agy"], ["gemini"]]] as const) {
    const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
    await recordInstalledAgentKinds(record, [], answering(installed));
    assert.deepEqual(record.agentKinds, kinds);
  }
});

void test("a failed Claude Code lookup beside a found agy keeps the recorded agents and is a problem", async () => {
  const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null, agentKinds: ["claude"] };
  const problems: string[] = [];
  const answer = await recordInstalledAgentKinds(record, problems, answering(["agy"], ["claude"]));
  assert.deepEqual([answer.uncertain, record.agentKinds, problems], [true, ["claude"], ["Could not check claude: shell failed"]]);
});

const SYSTEMS: readonly Readonly<{ system: string; target: ServiceTarget; paired: boolean; sole: readonly string[] }>[] = [
  { system: "macOS", target: { kind: "launchd", label: "test.herdr" }, paired: true, sole: [] },
  { system: "Linux", target: { kind: "systemd-user", unitName: "test.herdr" }, paired: true, sole: [] },
  { system: "Windows", target: { kind: "windows-task", taskName: "test.herdr" }, paired: false, sole: ["agy"] },
];

for (const { system, target, paired, sole } of SYSTEMS) {
  const pairing = paired ? { antigravityPaths: { binary: "/opt/agy/bin/agy" } } : {};
  const common = { target, homeDirectory: "/srv/person", logPath: "/srv/person/service.log", ...pairing };
  const herdr = headlessHerdrServiceSpec({ ...common, daemon: {}, herdrProgram: "/opt/herdr/herdr", nodeDirectory: "/opt/node/bin" });
  const connector = connectorServiceSpec({ ...common, nodeProgram: "/opt/node/bin/node", repositoryRoot: "/opt/cairn", configHome: "/srv/person/.config",
    stateHome: "/srv/person/.local/state", installedAgentKinds: ["gemini"] });

  void test(`on ${system} a service with agy alone ${paired ? "takes its folder from the verified path" : "looks agy up for its PATH"}`, () => {
    for (const service of [herdr, connector]) {
      const planned = withInstalledAgentCommands(service, { agentKinds: ["gemini"] });
      assert.deepEqual([planned.agentCommands, planned.optionalAgentCommands ?? [], planned.antigravityPaths], [sole, [], pairing.antigravityPaths]);
    }
  });

  void test(`on ${system} agy beside Claude Code leaves Herdr's definition byte for byte as it was`, async () => {
    const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
    await recordInstalledAgentKinds(record, [], answering(["claude", "agy"]));
    assert.equal(JSON.stringify(withInstalledAgentCommands(herdr, record)), JSON.stringify({ ...herdr, agentCommands: ["claude"] }));
  });
}

for (const { others, uncertain, kinds, problems } of [
  { others: ["claude"], uncertain: false, kinds: ["claude"], problems: [] },
  { others: [] as string[], uncertain: true, kinds: undefined, problems: ["Could not check agy: shell failed"] },
]) void test(`an agy that cannot be checked ${uncertain ? "stops a check when it is the only hope" : "is no problem beside Claude Code"}`, async () => {
  const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
  const found: string[] = [];
  const answer = await recordInstalledAgentKinds(record, found, (command) => Promise.resolve(others.includes(command)
    ? { found: true, command, directory: "/tools" } : { found: false, command, ...(command === "agy" ? { detail: "shell failed" } : { absent: true, detail: "not installed" }) }), true);
  assert.deepEqual([answer.uncertain, record.agentKinds, found], [uncertain, kinds, problems]);
});
