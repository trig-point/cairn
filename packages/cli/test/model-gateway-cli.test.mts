import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { readRecordEntries, recordMoveOutcome, recordOpenMove, resolveHostRecordPaths } from "@cairn/contract/host-record";
import { runModelGatewayCli } from "../src/model-gateway-cli.ts";
import { MODEL_GATEWAY_CONTAINER_NAMES, MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { CLIPROXYAPI_HOST_PORT, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { writeInitialCliproxyConfig } from "../src/cliproxy-config.ts";
import type { ModelGatewayDockerAdapter } from "../src/model-gateway-runtime.ts";
import { listener } from "./support/otlp-listener.mts";

const FINGERPRINT = "0123456789abcdef".repeat(4);
const CHANGING = [["login"], ["login", "gemini"], ["open", "gemini"], ["close", "gemini"], ["update", "--yes"], ["start"],
  ["remove", "gemini", FINGERPRINT, "--yes"], ["replace", "gemini", FINGERPRINT],
  ["endpoint", "add", "one", "--base-url", "not-a-url", "--model", "m"], ["endpoint", "change", "one", "--model", "m"],
  ["endpoint", "key", "one"], ["endpoint", "on", "one"], ["endpoint", "off", "one"], ["endpoint", "remove", "one"], ["a-new-subcommand"]];
const GOING = [["usage", "gemini"], ["endpoint", "list"], ["stop", "--yes"]];
const MOVE = { role: "gateways", number: 1, machine: "new", previousMachine: "old", by: "operator", how: "button" } as const;
const MOVING = "Gateways are moving to new. See: cairn role-move status";

/** A throwaway machine. Each run says how often a Docker adapter was made and what was warned. */
async function machine(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-gateway-command-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const run = async (command: readonly string[]) => {
    let adapters = 0;
    const warnings: string[] = [];
    const code = await runModelGatewayCli(["model-gateway", ...command], new AbortController().signal, {
      environment, createAdapter: () => { adapters += 1; return {} as never; }, warn: (line) => { warnings.push(line); },
    });
    return { code, adapters, warnings };
  };
  const named = async (nodeId: string) => {
    const path = resolveConfigFilePath(environment);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ daemon: { nodeId } }));
  };
  return { environment, run, named };
}

async function assertRefused(run: Awaited<ReturnType<typeof machine>>["run"], line: string | RegExp) {
  for (const command of CHANGING) {
    const { code, adapters, warnings } = await run(command);
    assert.deepEqual({ code, adapters }, { code: 1, adapters: 0 }, command.join(" "));
    assert.equal(warnings.length, 1, command.join(" "));
    if (typeof line === "string") assert.equal(warnings[0], line);
    else assert.match(warnings[0]!, line);
  }
}

async function assertPassed(run: Awaited<ReturnType<typeof machine>>["run"], commands: readonly (readonly string[])[]) {
  for (const command of commands) {
    const { code, adapters, warnings } = await run(command);
    // The stand-in adapter answers nothing, so a command that is let through ends 1 on its own, or 2 for one it doesn't know.
    assert.deepEqual({ code, adapters, warnings }, { code: command[0] === "a-new-subcommand" ? 2 : 1, adapters: 1, warnings: [] }, command.join(" "));
  }
}

void test("an open or started gateway move refuses every changing model-gateway command before Docker, while reading and stop go on", async (context) => {
  const { environment, run } = await machine(context);
  await recordOpenMove(MOVE, environment);
  await assertRefused(run, MOVING);
  assert.deepEqual(await run(["grok", "claim"]), { code: 1, adapters: 0, warnings: ["The model gateway is moving."] });
  await assertPassed(run, GOING);
  await recordMoveOutcome(MOVE, "started", environment);
  await assertRefused(run, MOVING);
});

void test("mutating commands recheck when a move opens after CLI admission", async (context) => {
  const { environment: source } = await machine(context);
  await recordOpenMove(MOVE, source);
  const entries = await readRecordEntries(source);
  for (const args of CHANGING.filter(([action]) => action !== "a-new-subcommand")) {
    const { environment } = await machine(context);
    const { recordPath } = resolveHostRecordPaths(environment);
    await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
    const command = args[1] === "add" ? args.map(value => value === "not-a-url" ? new URL("/v1", "https://127.0.0.1").href : value) : args;
    const lines: string[] = [];
    const print = context.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => { lines.push((typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")).trim()); return true; });
    try {
      const code = await runModelGatewayCli(["model-gateway", ...command], new AbortController().signal, {
        environment,
        createAdapter: () => {
          writeFileSync(recordPath, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
          return {} as never;
        },
        warn: (line) => lines.push(line),
      });
      assert.equal(code, 1, command.join(" "));
      assert.ok(lines.includes(MOVING), `${command.join(" ")}: ${lines.join("\n")}`);
    } finally { print.mock.restore(); }
  }
});

void test("model-gateway commands work again after a move is done or went back, and during a move of the host", async (context) => {
  const { environment, run, named } = await machine(context);
  await named("old");
  await recordOpenMove(MOVE, environment);
  await recordMoveOutcome(MOVE, "went-back", environment);
  await assertPassed(run, CHANGING);
  const second = { ...MOVE, number: 2 };
  await recordOpenMove(second, environment);
  await recordMoveOutcome(second, "started", environment);
  await recordMoveOutcome(second, "done", environment);
  await named("new");
  await assertPassed(run, CHANGING);
  await recordOpenMove({ ...MOVE, role: "host" }, environment);
  await assertPassed(run, CHANGING);
});

void test("another machine's gateways refuse every changing model-gateway command before Docker, while reading and stop go on", async (context) => {
  const { environment, run, named } = await machine(context);
  await named("old");
  await recordOpenMove(MOVE, environment);
  await recordMoveOutcome(MOVE, "started", environment);
  await recordMoveOutcome(MOVE, "done", environment);
  await assertRefused(run, "new runs the gateways.");
  await assertPassed(run, GOING);
});

void test("with no gateways entry in the record every model-gateway command goes on", async (context) => {
  const { run } = await machine(context);
  await assertPassed(run, [...CHANGING, ...GOING]);
});

void test("a refused model-gateway command leaves a command-run record", async (context) => {
  const { environment } = await machine(context);
  await recordOpenMove(MOVE, environment);
  const collector = await listener(context);
  const delivered = collector.nextRequest();
  await runModelGatewayCli(["model-gateway", "start"], new AbortController().signal, {
    environment: { ...environment, OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint, OTEL_EXPORTER_OTLP_HEADERS: "authorization=synthetic" },
    createAdapter: () => ({}) as never, warn: () => undefined,
  });
  await delivered;
  assert.match(collector.received[0]!.body, /model-gateway-cli\.ts.*"exit_code","value":\{"intValue":"1"\}/u);
});

void test("an unreadable host record refuses a changing model-gateway command and names the file", async (context) => {
  const { environment, run } = await machine(context);
  const { recordPath } = resolveHostRecordPaths(environment);
  await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
  await writeFile(recordPath, "{", { mode: 0o600 });
  await assertRefused(run, /^Can't read .*host-record\.json: /u);
  await assertPassed(run, GOING);
});

void test("Gemini CLI changes check the saved update before opening the gateway", async (context) => {
  const { environment } = await machine(context);
  const { recordPath } = resolveHostInstallPaths(environment, "");
  const container = MODEL_GATEWAY_CONTAINER_NAMES.gemini;
  const image = MODEL_GATEWAY_IMAGES.gemini.repoDigest;
  const id = "a".repeat(64);
  const imageId = "sha256:" + "b".repeat(64);
  const volume = "fixture-gemini-data";
  const update = { kind: "gemini", step: "starting", oldId: id, oldImage: image, oldDigest: image,
    newImage: image, newDigest: image, accounts: [], keyRequired: true };
  const save = (move: unknown) => writeFile(recordPath, JSON.stringify({
    version: 1, services: {}, pendingRestarts: [], tunnelDigest: null, modelGateway: {
      publicCaPath: resolve("/fixture/ca.pem"), balancers: ["gemini"], move,
      resources: [{ kind: "container", name: container, image, containerId: id, volume, ports: [CLIPROXYAPI_HOST_PORT], created: true }],
    },
  }));
  await mkdir(dirname(recordPath), { recursive: true });
  const secret = "fixture-management-secret".repeat(2);
  let config = "";
  await writeInitialCliproxyConfig(secret, text => { config = text; return Promise.resolve(); });
  const lines: string[] = [];
  let calls = 0;
  let refuseDocker = true;
  const adapter: ModelGatewayDockerAdapter = {
    hostPath: path => Promise.resolve(path),
    run: (args) => {
      calls++;
      if (refuseDocker) return Promise.resolve({ exitCode: 1, stdout: "" });
      const stdout = args[0] === "image" ? imageId
        : args.includes("{{.Id}}|{{.Image}}|{{.State.Running}}|{{.HostConfig.NetworkMode}}|{{.Name}}") ? `${id}|${imageId}|true|bridge|/${container}`
          : `${id}|/${container}|1|["ALL"]|["no-new-privileges"]|volume:${volume}:/data:true|true|2027-01-02T00:00:00.000000000Z`;
      return Promise.resolve({ exitCode: 0, stdout });
    },
    runWithInput: (args, _input, _signal, output) => {
      calls++;
      output?.(args[args.indexOf("--network") + 1] === "none" ? `${secret}\0${config}` : `HTTP/1.1 200 OK\r\nETag: "${id}"\r\n\r\n{}`, "stdout");
      return Promise.resolve({ exitCode: 0, stdout: "" });
    },
  };
  const run = async (args: readonly string[]) => {
    calls = 0;
    lines.length = 0;
    const output = context.mock.method(process.stdout, "write", (chunk: string) => { lines.push(chunk.trim()); return true; });
    try {
      return await runModelGatewayCli(["model-gateway", ...args], context.signal, { environment, createAdapter: () => adapter });
    } finally { output.mock.restore(); }
  };
  const commands = CHANGING.filter(([action]) => action !== undefined && ["login", "open", "close", "remove", "replace", "endpoint"].includes(action))
    .filter(args => args.length > 1).map(args => args.map(value => value === "not-a-url" ? "https://127.0.0.1/v1" : value));
  for (const args of [...commands, ["grok", "claim"]]) {
    await context.test(`refuses ${args[0]} ${args[1]} during a Gemini update`, async () => {
      await save(update);
      assert.equal(await run(args), 1);
      assert.deepEqual(lines, ["A cliproxyapi update is not finished. Run: cairn model-gateway update gemini"]);
      assert.equal(calls, 0);
    });
  }
  refuseDocker = false;
  for (const [title, move, args, expected, code] of [
    ["reads endpoints during a Gemini update", update, ["endpoint", "list"], "No endpoints.", 0],
    ["admits a change during a Claude update", { ...update, kind: undefined }, ["endpoint", "on", "one"], "No endpoint has that name.", 1],
    ["admits a change after a Gemini update is accepted", { ...update, step: "accepted" }, ["endpoint", "on", "one"], "No endpoint has that name.", 1],
    ["refuses a change with a malformed update", { ...update, oldId: null }, ["endpoint", "on", "one"], "Model gateway install record unavailable.", 1],
  ] as const) {
    await context.test(title, async () => {
      await save(move);
      assert.equal(await run(args), code);
      assert.ok(lines.includes(expected), lines.join("\n"));
      assert.equal(calls > 0, expected !== "Model gateway install record unavailable.");
    });
  }
});
