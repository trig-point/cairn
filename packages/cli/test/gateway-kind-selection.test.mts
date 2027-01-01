import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chooseGatewayKinds, parseGatewayKinds } from "../src/gateway-kind-selection.ts";
import { fileURLToPath } from "node:url";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";

const loaded = new Set<string>();
const trackModules = () => registerHooks({ load(url, context, nextLoad) {
  loaded.add(url);
  return nextLoad(url, context);
} });
const startup = trackModules();
await import("../src/bin.ts");
const binModules = [...loaded];
loaded.clear();
const { parseInstallArguments } = await import("../src/cli-main.ts");
const { runInstall } = await import("../src/install.ts");
const { runModelGatewayLoginCommand } = await import("../src/commands.ts");
startup.deregister();
const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));

void test("default gateway commands leave CLIProxyAPI unloaded", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-default-"));
  const tracking = trackModules();
  try {
    const environment = { HOME: directory, XDG_CONFIG_HOME: join(directory, "config"), XDG_STATE_HOME: join(directory, "state") };
    const request = parseInstallArguments(["install", "--role", "host", "--model-gateway", "--model-gateway-machine", "fixture",
      "--relay-hostname", ["relay", "example", "test"].join(".")], "fixture");
    const platform = "linux";
    const output: string[] = [];
    assert.deepEqual(await runInstall(request, { platform, repositoryRoot, environment, docker: ABSENT_DOCKER,
      runningNodeVersion: process.version }), { status: "refused", reason: "Docker is missing or unreachable." });
    assert.equal(await runModelGatewayLoginCommand(["login"], { platform, environment, adapter: ABSENT_DOCKER,
      print: line => output.push(line) }), 1);
    assert.deepEqual(output, ["Model gateway install record unavailable."]);
    assert.deepEqual(binModules.filter(url => /\/host-move\.[jt]s$/u.test(url)), []);
    assert.deepEqual([...loaded].filter(url => /\/cliproxy-[^/]+\.(?:ts|js)$/u.test(url)), []);
  } finally {
    tracking.deregister();
    await rm(directory, { recursive: true, force: true });
  }
});

void test("install kind selection accepts explicit Gemini alongside legacy kinds", async () => {
  assert.deepEqual(parseGatewayKinds("claude,codex"), ["claude", "codex"]);
  assert.deepEqual(await chooseGatewayKinds(["claude"], ["gemini"]), ["gemini"]);
  assert.deepEqual(await chooseGatewayKinds(["claude", "gemini"], undefined, () => Promise.resolve("")), ["claude", "gemini"]);
  assert.throws(() => parseGatewayKinds("gemini,gemini"), /comma-separated/u);
});

void test("public host install accepts Gemini and goes on to check Docker", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-gemini-"));
  try {
    const request = parseInstallArguments(["install", "--role", "host", "--model-gateway",
      "--model-gateway-machine", "fixture", "--relay-hostname", ["relay", "example", "test"].join("."), "--model-gateway-kinds", "gemini"], "fixture");
    const environment = { HOME: directory, XDG_CONFIG_HOME: join(directory, "config"), XDG_STATE_HOME: join(directory, "state") };
    assert.deepEqual(await runInstall(request, { platform: "linux", repositoryRoot, runningNodeVersion: process.version, environment, docker: ABSENT_DOCKER }),
      { status: "refused", reason: "Docker is missing or unreachable." });
  } finally { await rm(directory, { recursive: true, force: true }); }
});


void test("terminal selection asks only when both streams are terminals; pipes use the recorded kinds", async () => {
  const moduleUrl = new URL("../src/gateway-kind-selection.ts", import.meta.url).href;
  for (const inputTerminal of [false, true]) for (const outputTerminal of [false, true]) {
    const source = `
      import { chooseGatewayKinds } from ${JSON.stringify(moduleUrl)};
      Object.defineProperty(process.stdin, "isTTY", { value: ${inputTerminal} });
      Object.defineProperty(process.stdout, "isTTY", { value: ${outputTerminal} });
      const kinds = await chooseGatewayKinds(["claude"], undefined);
      console.log("RESULT:" + JSON.stringify(kinds));
    `;
    const child = spawn(process.execPath, ["--input-type=module", "--eval", source], { windowsHide: true });
    let output = "";
    let errors = "";
    let answered = false;
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (!answered && output.includes("Fleet agent kinds")) {
        answered = true;
        child.stdin.end("codex\n");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => { errors += chunk.toString(); });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    assert.equal(code, 0, errors);
    const interactive = inputTerminal && outputTerminal;
    assert.equal(answered, interactive, output);
    assert.ok(output.includes(`RESULT:${JSON.stringify(interactive ? ["codex"] : ["claude"])}`), output);
  }
});
