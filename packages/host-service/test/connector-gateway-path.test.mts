import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  connectorServiceSpec, createLaunchdServiceManager, createSystemdUserServiceManager,
  type AgentCliResolver, type ServiceTarget,
} from "../src/index.ts";

const homeDirectory = "/home";
const dockerDirectory = `${homeDirectory}/.docker/bin`;
const agentDirectory = `${homeDirectory}/.local/bin`;
const codexNativeDirectory = "/opt/codex/bin";
const claudeNativeDirectory = "/opt/claude/bin";
const targets: readonly ServiceTarget[] = [
  { kind: "launchd", label: "cairn.connector" },
  { kind: "systemd-user", unitName: "cairn.connector" },
];

function connector(target: ServiceTarget, modelGatewayMode: "gateway" | "client" | undefined) {
  return connectorServiceSpec({
    target, modelGatewayMode, nodeProgram: "/opt/node/bin/node", repositoryRoot: "/opt/cairn",
    homeDirectory, configHome: `${homeDirectory}/config`, stateHome: `${homeDirectory}/state`,
    logPath: `${homeDirectory}/logs/connector.log`,
  });
}

function manager(target: ServiceTarget, directory: string, resolveAgentCli: AgentCliResolver) {
  const runTool = () => Promise.reject(new Error("render and unresolved registration must not call the supervisor"));
  return target.kind === "launchd"
    ? createLaunchdServiceManager({ platform: "darwin", userId: 501, agentsDirectory: directory, resolveAgentCli, runTool })
    : createSystemdUserServiceManager({ platform: "linux", unitDirectory: directory, resolveAgentCli, runTool });
}

void test("launchd: gateway PATH puts shims before native agents and system directories", async () => {
  const target = { kind: "launchd", label: "cairn.connector" } as const;
  const directories = new Map([["codex-native", codexNativeDirectory], ["claude-native", claudeNativeDirectory], ["docker", dockerDirectory]]);
  const service = manager(target, "/unused", (command) => Promise.resolve({ found: true, command, directory: directories.get(command) ?? agentDirectory }));
  const rendered = await service.render(connector(target, "gateway"));
  assert.equal(rendered.status, "rendered");
  const path = /<key>PATH<\/key><string>([^<]+)<\/string>/u.exec(rendered.definitions[0]!.text)?.[1];
  assert.deepEqual(path?.split(":"), ["/opt/node/bin", agentDirectory, dockerDirectory, codexNativeDirectory, claudeNativeDirectory,
    "/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
});

for (const target of targets) {
  void test(`${target.kind}: the gateway connector PATH includes Docker Desktop's resolved directory`, async () => {
    const lookups: string[] = [];
    const service = manager(target, "/unused", (command) => {
      lookups.push(command);
      if (command.endsWith("-native")) return Promise.resolve({ found: false, command, absent: true, detail: "no separate native command" });
      return Promise.resolve({ found: true, command, directory: command === "docker" ? dockerDirectory : agentDirectory });
    });
    const rendered = await service.render(connector(target, "gateway"));
    assert.equal(rendered.status, "rendered");
    assert.deepEqual(lookups, ["codex", "claude", "docker", ...(target.kind === "launchd" ? ["codex-native", "claude-native"] : [])]);
    assert.ok(rendered.status === "rendered");
    const text = rendered.definitions[0]!.text;
    assert.ok(text.includes(`/opt/node/bin:${agentDirectory}:${dockerDirectory}:`), text);
  });

  void test(`${target.kind}: missing docker refuses before creating a service definition`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "cai-2804-refusal-"));
    try {
      const service = manager(target, directory, (command) => Promise.resolve(command === "docker"
        ? { found: false, command, detail: "not in login shell" }
        : { found: true, command, directory: agentDirectory }));
      const result = await service.register(connector(target, "gateway"));
      assert.equal(result.outcome, "refused");
      assert.ok(result.outcome === "refused" && result.reason === "agent-cli-unresolved");
      assert.deepEqual(result.commands, ["docker"]);
      assert.equal(result.message, "Could not resolve docker");
      assert.deepEqual(await readdir(directory), []);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  for (const mode of [undefined, "client"] as const) {
    void test(`${target.kind}: a ${String(mode)} connector does not look up or require docker`, async () => {
      const lookups: string[] = [];
      const service = manager(target, "/unused", (command) => {
        lookups.push(command);
        assert.notEqual(command, "docker");
        if (command.endsWith("-native")) return Promise.resolve({ found: false, command, absent: true, detail: "no separate native command" });
        return Promise.resolve({ found: true, command, directory: agentDirectory });
      });
      const rendered = await service.render(connector(target, mode));
      assert.equal(rendered.status, "rendered");
      assert.deepEqual(lookups, ["codex", "claude", ...(target.kind === "launchd" ? ["codex-native", "claude-native"] : [])]);
      assert.ok(rendered.status === "rendered");
      assert.ok(!rendered.definitions[0]!.text.includes(dockerDirectory));
    });
  }
}
