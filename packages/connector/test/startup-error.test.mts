import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ConfigResolutionError, loadCorpusDataPath, type CairnConfigInput } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { writeCodexDefault } from "../src/model-gateway/codex-default.ts";
import { describeStartupError } from "../src/startup-error.ts";
import { awaitWithDeadline, CONNECTOR_TEST_HANG_CEILING_MILLISECONDS } from "./support/await-with-deadline.mts";

const runFile = promisify(execFile);
const executable = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "bin.js");
const NODE_ID = "canonical-node";
const RECOVERY = "Rerun your install command from the built checkout (day-two section 8.3).";

type Fixture = Readonly<{ root: string; environment: NodeJS.ProcessEnv }>;

function configInput(root: string, corpus: Record<string, unknown>): CairnConfigInput {
  return {
    sidecar: { bindHost: "127.0.0.1", port: 0, helloTimeoutMilliseconds: 2_000, allowedOrigins: ["https://127.0.0.1"], authToken: null },
    daemon: { baseUrl: "http://127.0.0.1:4000", stateFeedUrl: "unix:///daemon-socket", nodeId: NODE_ID },
    lease: { ttlMilliseconds: 30_000 },
    attach: { maxQueueBytes: 262_144, stalledSendTimeoutMilliseconds: 15_000, maxFrameRingBytes: 524_288, rebaselineTimeoutMilliseconds: 5_000 },
    input: { daemonCallDeadlineMilliseconds: 2_000, maxReplyFrameBytes: 1_048_576, deliveryTimeoutMilliseconds: 30_000, pollIntervalMilliseconds: 250, observationLines: 40 },
    spawn: { startTimeoutMilliseconds: 60_000, readinessTimeoutMilliseconds: 30_000, daemonCallTimeoutMilliseconds: 10_000 },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: { heartbeatSilenceMilliseconds: 15_000, heartbeatIntervalMilliseconds: 5_000 },
    fleet: { dispatchRosterPath: join(root, "dispatch-roster.json") },
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
    corpus: { canonicalNodeId: NODE_ID, ...corpus },
    connector: {
      corpusPublisher: { nodePath: process.execPath, serverPath: join(root, "publisher.js") },
      paths: { stateRoot: join(root, "state") },
      uplink: {
        url: "ws://127.0.0.1:1/connector", bindHost: "127.0.0.1", port: 1, credentialPath: join(root, "machine.json"),
        helloTimeoutMilliseconds: 5_000, keepaliveIntervalMilliseconds: 25_000, keepaliveTimeoutMilliseconds: 10_000,
        reconnectInitialDelayMilliseconds: 50, reconnectMaxDelayMilliseconds: 50,
      },
      daemon: { clientSocketUrl: "unix:///daemon-client-socket", protocolVersion: 22, forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8", helloTimeoutMilliseconds: 5_000, maxFrameBytes: 4_194_304 },
      session: { defaultGeometryWidth: 120, defaultGeometryHeight: 40, maxPendingFrames: 256, maxPendingBytes: 1_048_576, reobserveBudget: 8, reobserveWindowMilliseconds: 60_000, baselineTimeoutMilliseconds: 5_000 },
      transcript: { claudeHome: join(root, "claude") },
    },
  };
}

/** A disposable config home, so no test reads the real one. */
async function fixture(context: TestContext, corpus: (root: string) => Record<string, unknown>): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "cairn-connector-startup-error-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "config", "cairn"), { recursive: true });
  await mkdir(join(root, "authoring"), { recursive: true });
  await writeFile(join(root, "config", "cairn", "config.json"), JSON.stringify(configInput(root, corpus(root))));
  await writeFile(join(root, "machine.json"), JSON.stringify({ nodeId: NODE_ID, secret: "startup-error-secret-16" }));
  const environment = { ...process.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  return { root, environment };
}

function startupMessage(key: "authoringRoot" | "databasePath", environment: NodeJS.ProcessEnv): string {
  try {
    loadCorpusDataPath(key, environment);
  } catch (error: unknown) {
    assert.ok(error instanceof ConfigResolutionError);
    return describeStartupError(error);
  }
  assert.fail(`corpus.${key} resolved`);
}

/** `serving` is false when the connector exits first. */
function launch(context: TestContext, environment: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [executable], { env: environment, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  context.after(async () => { child.kill("SIGKILL"); await awaitWithDeadline(closed, "the connector to be killed"); });
  let output = "";
  let errors = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { errors += chunk; });
  const serving = new Promise<boolean>((resolve) => {
    child.stdout.on("data", (chunk: string) => { output += chunk; if (output.includes("dialling the sidecar")) resolve(true); });
    child.once("close", () => resolve(false));
  });
  return { child, closed, serving, errors: () => errors };
}

for (const missing of ["authoringRoot", "databasePath"] as const) {
  const present = missing === "authoringRoot" ? "databasePath" : "authoringRoot";
  void test(`a config missing corpus.${missing} names it and says to rerun the install`, async (context) => {
    const { environment } = await fixture(context, (root) => ({ [present]: join(root, present) }));
    const message = startupMessage(missing, environment);
    assert.match(message, new RegExp(`Missing "corpus\\.${missing}"`, "u"));
    assert.ok(message.endsWith(RECOVERY), message);
  });
}

void test("a config missing both corpus paths names each one when it is asked for", async (context) => {
  const { environment } = await fixture(context, () => ({}));
  for (const key of ["authoringRoot", "databasePath"] as const) {
    const message = startupMessage(key, environment);
    assert.match(message, new RegExp(`Missing "corpus\\.${key}"`, "u"));
    assert.ok(message.endsWith(RECOVERY), message);
  }
});

void test("the executable exits 1 and tells an old config's owner to rerun the install", async (context) => {
  const { environment } = await fixture(context, () => ({}));
  const failure = await runFile("node", [executable], { env: environment, timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS, killSignal: "SIGKILL", windowsHide: true }).then(
    () => undefined,
    (error: unknown) => error as { code?: number; stderr?: string },
  );
  assert.ok(failure !== undefined, "the executable exits non-zero");
  assert.equal(failure.code, 1);
  assert.match(failure.stderr ?? "", /Missing "corpus\.authoringRoot" in Cairn config file/u);
  assert.ok((failure.stderr ?? "").includes(RECOVERY), failure.stderr);
});

void test("the executable starts without a recovery warning when the corpus paths are set", async (context) => {
  const { environment } = await fixture(context, (root) => ({ authoringRoot: join(root, "authoring"), databasePath: join(root, "cairn.db") }));
  const { child, closed, serving, errors } = launch(context, environment);
  assert.equal(await awaitWithDeadline(serving, "the connector to start serving"), true, errors());
  child.kill("SIGTERM");
  await awaitWithDeadline(closed, "the connector to exit after SIGTERM");
  assert.ok(!errors().includes(RECOVERY), errors());
});

void test("the executable removes an old Claude port file before its gateway starts", { skip: process.platform === "win32" ? "POSIX sockets" : false }, async (context) => {
  for (const gateway of ["none", "one without Claude that fails to start"] as const) {
    const { root, environment } = await fixture(context, (directory) => ({ authoringRoot: join(directory, "authoring"), databasePath: join(directory, "cairn.db") }));
    const portFile = join(root, "state", "claude-ingress-port");
    await mkdir(join(root, "state"), { recursive: true, mode: 0o700 });
    await writeFile(portFile, "18999\n", { mode: 0o600 });
    const codexConfig = join(root, "codex.toml");
    await writeCodexDefault(codexConfig, { port: 1, node: "/node", entry: "/bin.js" });
    const { recordPath } = resolveHostInstallPaths(environment, NODE_ID);
    await mkdir(dirname(recordPath), { recursive: true });
    await writeFile(recordPath, JSON.stringify({ member: { nodeId: NODE_ID }, codexDefaultConfig: codexConfig }));
    if (gateway !== "none") {
      const config = configInput(root, { authoringRoot: join(root, "authoring"), databasePath: join(root, "cairn.db") });
      const modelGateway = { mode: "gateway", relayUrl: "ws://127.0.0.1:9", clientKeyPath: join(root, "client-key"), codex: { port: 18455 } };
      await writeFile(join(root, "config", "cairn", "config.json"), JSON.stringify({ ...config, connector: { ...config.connector, modelGateway } }));
      // A directory here stops the Codex port's number being saved, so the gateway's start fails.
      await mkdir(join(root, "state", "codex-ingress-port"));
    }
    const { child, closed, serving, errors } = launch(context, environment);
    assert.equal(await awaitWithDeadline(serving, "the connector to serve or exit"), gateway === "none", errors());
    child.kill("SIGTERM");
    await awaitWithDeadline(closed, "the connector to exit");
    await assert.rejects(access(portFile), { code: "ENOENT" }, `gateway: ${gateway}`);
    // No Codex gateway takes the block out; one whose port only fails to open keeps it.
    assert.equal((await readFile(codexConfig, "utf8")).includes("cairn model gateway"), gateway !== "none", `gateway: ${gateway}`);
  }
});
