import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { receiptPath } from "@cairn/contract/install-receipt";
import { resolveSetupLockPath } from "@cairn/contract/install-config";
import { takePrivateRunLock } from "@cairn/host-service";
import * as runner from "../src/setup-runner.ts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import type { SetupTool, SetupToolRuntime } from "../src/setup-tool-spec.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";

const recorded = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/resources.json", import.meta.url), "utf8")) as {
  testInputs: { uplinkUrl: string; corpusRepository: string }; zone: { name: string }; dns: { name: string };
  policy: { include: { email: { email: string } }[] };
};
let observed: readonly string[] = [];
let runTools = false;
let selectedPlatform: NodeJS.Platform = "darwin";
const present = new Set<SetupTool>();
const installs: SetupTool[] = [];
const versions: Record<SetupTool, string> = { herdr: "herdr 0.9.5", cloudflared: "cloudflared version 2026.10.0", claude: "2.1.302 (Claude Code)", codex: "codex-cli 0.119.0" };
mock.module("../src/setup-tool-runtime.ts", { namedExports: {
  createSetupToolRuntime: (): SetupToolRuntime => ({
    resolve: tool => Promise.resolve(present.has(tool) ? tool : undefined),
    version: path => Promise.resolve(versions[path as SetupTool]),
    install: tool => { installs.push(tool); present.add(tool); return Promise.resolve(); },
  }),
} });
mock.module("../src/setup-runner.ts", { namedExports: {
  ...runner,
  runSetupSteps: (steps: readonly runner.SetupStep<SetupAnswers>[], context: runner.SetupContext<SetupAnswers>, options: runner.SetupOptions) => {
    assert.equal(new Set(steps.map(step => step.id)).size, steps.length);
    observed = steps.filter(step => step.applies({ ...context, platform: selectedPlatform })).map(step => step.id);
    return runTools ? runner.runSetupSteps(steps.filter(step => step.id.startsWith("tool-")), context, options) : Promise.resolve({ exitCode: 0 });
  },
} });
const { runSetupCommand } = await import("../src/setup-command.ts");
const timeout = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
async function fixture(context: TestContext, role: "host" | "member", platform: NodeJS.Platform = "darwin", gateway: string | null = null, agents: SetupAnswers["agents"] = ["claude", "codex"]) {
  const root = await realpath(await darwinPrivateTempDirectory(join(tmpdir(), "setup-command-tools-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  observed = []; runTools = false; selectedPlatform = platform; present.clear(); installs.length = 0;
  const answers: SetupAnswers = {
    version: 1, nodeId: role, agents, gatewayKinds: role === "host" && gateway !== null ? ["claude"] : [],
    destination: { hostNodeId: "host", uplinkUrl: recorded.testInputs.uplinkUrl, reviewResearchHost: "host", corpusRepository: recorded.testInputs.corpusRepository, modelGatewayMachine: gateway },
    ...(role === "host" ? { role, cloudflare: { domain: recorded.zone.name, browserHostname: recorded.dns.name, uplinkHostname: `uplink.${recorded.zone.name}`, allowedEmail: recorded.policy.include[0]!.email.email, ...(gateway === null ? {} : { relayHostname: `relay.${recorded.zone.name}` }) } } : { role }),
  };
  const file = join(root, "answers.json");
  await writeFile(file, JSON.stringify({ answers, confirmed: true }), { mode: 0o600 });
  const lines: string[] = [];
  const run = (environment: NodeJS.ProcessEnv = {}) => runSetupCommand(["--answers", file], { docker: ABSENT_DOCKER,
    resolveAgentCli: command => Promise.resolve({ found: false, command, absent: true, detail: "fixture CLI absent" }),
    environment: { CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents, gateway: role === gateway }), HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), ...environment },
    platform: "darwin", repositoryRoot: root, print: line => lines.push(line),
  });
  return { run, lines, root };
}

await test("prerequisite refusals report the private temporary command log", timeout, async context => {
  const input = await fixture(context, "member");
  const environment = { CAIRN_CHECKED_PREREQUISITES: undefined, PATH: "" };
  const lockPath = resolveSetupLockPath({ HOME: input.root, XDG_STATE_HOME: join(input.root, "state") });
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  const held = await takePrivateRunLock(lockPath);
  assert.equal(held.kind, "held");
  try {
    assert.equal(await input.run(environment), 1);
    assert.deepEqual(input.lines, ["Setup is already running."]);
    await assert.rejects(readFile(receiptPath({ HOME: input.root }, "darwin")!), { code: "ENOENT" });
  } finally { held.lock.release(); }
  input.lines.length = 0;
  assert.equal(await input.run(environment), 1);
  const path = input.lines.find(line => line.startsWith("Log: "))?.slice(5);
  assert.ok(path, input.lines.join("\n"));
  context.after(() => rm(path, { force: true }));
  assert.match(await readFile(path, "utf8"), /ENOENT/u);
});

for (const role of ["host", "member"] as const) {
  for (const kind of ["openssh", "docker", "wsl-holder"] as const) {
    await test(`${role} command wires readiness-${kind} before installation`, timeout, async context => {
      const gateway = kind === "docker" || kind === "wsl-holder" ? role : null;
      const input = await fixture(context, role, "win32", gateway);
      assert.equal(await input.run(), 0, input.lines.join("\n"));
      const index = observed.indexOf(`readiness-${kind}`);
      assert.ok(index >= 0, `${role} must check ${kind}`);
      assert.ok(index < observed.indexOf(`${role}-install`));
      if (kind === "wsl-holder") assert.ok(observed.indexOf("readiness-docker") < index);
    });
  }
  await test(`${role} command selects agents and keeps gateway logins separate`, timeout, async context => {
    const input = await fixture(context, role, "darwin", "gateway", ["codex"]);
    assert.equal(await input.run(), 0, input.lines.join("\n"));
    assert.equal(observed.includes("tool-codex"), false);
    for (const excluded of ["tool-claude", "readiness-claude", "readiness-codex", "readiness-openssh", "readiness-docker", "readiness-wsl-holder"]) assert.equal(observed.includes(excluded), false, excluded);
    assert.equal(observed.includes("tool-cloudflared"), role === "host");
    const local = await fixture(context, role);
    assert.equal(await local.run(), 0, local.lines.join("\n"));
    for (const agent of ["claude", "codex"]) {
      assert.equal(observed.includes(`readiness-${agent}`), false);
      assert.equal(observed.includes(`setup-mcp-${agent}`), true);
    }
  });
  await test(`${role} command rerun adopts installed tools without another install`, timeout, async context => {
    const input = await fixture(context, role);
    runTools = true;
    const expected = role === "host" ? ["herdr", "cloudflared"] : ["herdr"];
    assert.equal(await input.run(), 0, input.lines.join("\n"));
    assert.deepEqual(installs, expected);
    assert.equal(await input.run(), 0, input.lines.join("\n"));
    assert.deepEqual(installs, expected);
    for (const tool of expected) assert.equal(input.lines.filter(line => line === `tool-${tool}: Checked`).length, 2);
  });
}
