import assert from "node:assert/strict";
import test from "node:test";
import type { ServiceSpec } from "@cairn/host-service";
import { recordInstalledAgentKinds, withInstalledAgentCommands } from "../src/installed-agent-commands.ts";
import { type InstallRecord } from "../src/host-install-record.ts";

const spec: ServiceSpec = { target: { kind: "launchd", label: "test.connector" }, program: process.execPath,
  arguments: [], workingDirectory: "/tmp", environment: {}, run: { kind: "always" }, agentCommands: ["codex", "claude", "docker"] };

void test("service PATH checks use recorded agents and retain required non-agent tools", async () => {
  const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
  const problems: string[] = [];
  assert.throws(() => withInstalledAgentCommands(spec, record), /installed agent kinds are missing/u);
  for (const present of ["codex", "claude", "both", "neither"]) {
    await recordInstalledAgentKinds(record, problems, (command) => Promise.resolve(command === present || present === "both"
      ? { found: true, command, directory: "/tools" } : { found: false, command, detail: "not installed" }));
    if (present === "neither") {
      assert.deepEqual(record.agentKinds, []);
      assert.match(problems[0]!, /Claude Code or Codex/u);
      assert.throws(() => withInstalledAgentCommands(spec, record), /installed agent kinds are missing/u);
    } else {
      assert.deepEqual(problems, []);
      assert.deepEqual(record.agentKinds, present === "both" ? ["claude", "codex"] : [present]);
      assert.deepEqual(withInstalledAgentCommands(spec, record).agentCommands, present === "both" ? ["codex", "claude", "docker"] : [present, "docker"]);
    }
    assert.deepEqual(spec.agentCommands, ["codex", "claude", "docker"]);
  }
});
