import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { mock } from "node:test";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { writeInstallRecord } from "../src/host-install-record.ts";
import type { LockAttempt } from "../src/backup/run-lock.ts";
import { memberGatewayRerunCommand } from "../src/install-command.ts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { refusePublication } from "./support/publication-refusal.mts";
import { windowsChildVariables } from "@cairn/host-service/windows-child-environment";

let attempt: LockAttempt = { kind: "held", lock: { release: () => undefined } };
let installerCalls = 0;
let installerPersists = false;
mock.module("../src/backup/run-lock.ts", { namedExports: { tryTakeRunLock: () => Promise.resolve(attempt) } });
mock.module("../src/command-telemetry.ts", { namedExports: {
  emitCommandRun: () => Promise.resolve(),
} });
mock.module("../src/model-gateway-install.ts", { namedExports: {
  createModelGatewayDockerAdapter: () => { throw new Error("Unexpected adapter creation"); },
  installModelGateway: async (inputs: { persist: () => Promise<void> }) => {
    installerCalls += 1;
    if (!installerPersists) throw new Error("private fixture diagnostic");
    await inputs.persist();
    return undefined;
  },
} });
const { runModelGatewayLoginCommand } = await import("../src/commands.ts");

async function runGatewayCli(args: readonly string[], environment: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", fileURLToPath(new URL("../src/bin.ts", import.meta.url)), "model-gateway", ...args],
    { env: environment, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (bytes: Buffer) => { stdout += bytes.toString(); });
  child.stderr.on("data", (bytes: Buffer) => { stderr += bytes.toString(); });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject); child.once("close", resolve);
  });
  return { code, stdout, stderr };
}

void test("gateway CLI retains its usage refusal when telemetry configuration is malformed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-telemetry-"));
  try {
    const environment = { ...process.env, HOME: directory, XDG_CONFIG_HOME: join(directory, "config"), OTEL_EXPORTER_OTLP_ENDPOINT: "invalid endpoint", OTEL_EXPORTER_OTLP_HEADERS: "authorization=synthetic" };
    const { code, stdout, stderr } = await runGatewayCli(["invalid"], environment);
    assert.equal(code, 2);
    assert.equal(stdout, "Usage: cairn model-gateway login [gemini]\n");
    assert.equal(stderr, "");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

void test("Gateway usage refuses wildcard Node tracing in the real CLI", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-debug-"));
  try {
    const environment = { HOME: directory, XDG_CONFIG_HOME: join(directory, "config"),
      XDG_STATE_HOME: join(directory, "state"), ...windowsChildVariables(process.env) };
    const { recordPath } = resolveHostInstallPaths(environment, "");
    await mkdir(dirname(recordPath), { recursive: true });
    await writeFile(recordPath, "synthetic invalid install record");
    for (const NODE_DEBUG of ["str*", "*"]) {
      const { code, stdout, stderr } = await runGatewayCli(["usage", "gemini"], { ...environment, NODE_DEBUG });
      assert.equal(code, 1);
      assert.equal(stdout, "");
      const lines = stderr.split(/\r?\n/u);
      assert.ok(lines.includes("Gemini usage unavailable with Node transport debugging."));
      assert.equal(lines.some(line => line.startsWith("cairn: reading Gemini gateway usage")), false);
      assert.equal(lines.includes("Gemini usage unavailable (install-record-unavailable)."), false);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

void test("A2 command refuses member gateway-only retry before Docker work", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-command-"));
  try {
    attempt = { kind: "held", lock: { release: () => undefined } };
    const environment = { HOME: directory, XDG_STATE_HOME: join(directory, "state") };
    const paths = resolveHostInstallPaths(environment, "");
    await writeInstallRecord(paths.recordPath, { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null,
      member: { nodeId: "member-node", reviewResearchHostNodeId: "research-node", uplinkUrl: "ws://fixture", credentialPath: "/fixture", adopted: false },
      modelGateway: { publicCaPath: "/fixture/ca.pem", resources: [{ kind: "volume", name: "fixture-data", created: true }] } });
    const output: string[] = [];
    installerCalls = 0;
    assert.equal(await runModelGatewayLoginCommand(["login"], { environment, platform: "darwin", print: (line) => output.push(line), warn: () => undefined,
      adapter: { run: () => { throw new Error("Docker must not run"); }, hostPath: (path) => Promise.resolve(path), commandPrefix: "docker" } }), 1);
    assert.deepEqual(output, [`Retry: ${memberGatewayRerunCommand("member-node")}`]);
    output.length = 0;
    assert.equal(await runModelGatewayLoginCommand(["login", "gemini"], { environment, platform: "darwin",
      print: line => output.push(line), adapter: ABSENT_DOCKER }), 1);
    assert.deepEqual(output, ["Gemini gateway is not installed."]);
    assert.equal(installerCalls, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

void test("a member without gateway resources gets its complete install retry", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-member-retry-"));
  try {
    attempt = { kind: "held", lock: { release: () => undefined } };
    const environment = { HOME: directory, XDG_STATE_HOME: join(directory, "state") };
    const paths = resolveHostInstallPaths(environment, "");
    await writeInstallRecord(paths.recordPath, { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null,
      member: { nodeId: "member-node", reviewResearchHostNodeId: "research-node", uplinkUrl: "ws://fixture", credentialPath: "/fixture", adopted: false } });
    const output: string[] = [];
    installerCalls = 0;
    assert.equal(await runModelGatewayLoginCommand(["login"], { environment, platform: "darwin", print: (line) => output.push(line), warn: () => undefined,
      adapter: { run: () => { throw new Error("Docker must not run"); }, hostPath: (path) => Promise.resolve(path) } }), 1);
    assert.deepEqual(output, [`Retry: ${memberGatewayRerunCommand("member-node")}`]);
    output.length = 0;
    assert.equal(await runModelGatewayLoginCommand(["login", "gemini"], { environment, platform: "darwin",
      print: line => output.push(line), adapter: ABSENT_DOCKER }), 1);
    assert.deepEqual(output, ["Gemini gateway is not installed."]);
    assert.equal(installerCalls, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

void test("gateway login stops on a refused or unconfirmed install record write", async context => {
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) {
    const directory = await mkdtemp(join(tmpdir(), "gateway-publication-"));
    context.after(() => rm(directory, { recursive: true, force: true }));
    attempt = { kind: "held", lock: { release: () => undefined } };
    const environment = { HOME: directory, XDG_STATE_HOME: join(directory, "state") };
    const { recordPath } = resolveHostInstallPaths(environment, "");
    await writeInstallRecord(recordPath, { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null,
      modelGateway: { publicCaPath: join(directory, "ca.pem"), resources: [{ kind: "volume", name: "previous-volume", created: true }] } });
    const prior = await readFile(recordPath, "utf8");
    const output: string[] = [];
    installerPersists = true;
    try {
      assert.equal(await runModelGatewayLoginCommand(["login"], { environment, platform: process.platform, print: line => output.push(line),
        adapter: ABSENT_DOCKER, writeOperations: refusePublication(recordPath, outcome) }), 1);
    } finally { installerPersists = false; }
    const failure = outcome + ": move at " + recordPath;
    assert.deepEqual(output, outcome === "confirmed-refused" ? [failure, "Retry: cairn model-gateway login"] : [failure]);
    if (outcome === "confirmed-refused") assert.equal(await readFile(recordPath, "utf8"), prior);
    installerPersists = true;
    try {
      await assert.rejects(runModelGatewayLoginCommand(["login"], { environment, platform: process.platform, print: () => assert.fail("setup prints the step reason"),
        adapter: ABSENT_DOCKER, writeOperations: refusePublication(recordPath, outcome), propagatePublicationFailure: true }), { outcome, message: failure });
    } finally { installerPersists = false; }
  }
});
