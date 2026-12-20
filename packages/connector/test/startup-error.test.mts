import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ConfigResolutionError, loadCorpusDataPath, type CairnConfigInput } from "@cairn/contract/config";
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
  const child = spawn(process.execPath, [executable], { env: environment, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  context.after(async () => { child.kill("SIGKILL"); await awaitWithDeadline(closed, "the connector to be killed"); });
  let output = "";
  let errors = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { errors += chunk; });
  const serving = new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (chunk: string) => { output += chunk; if (output.includes("dialling the sidecar")) resolve(); });
    child.once("close", () => reject(new Error(`the connector exited before it served: ${errors}`)));
  });
  await awaitWithDeadline(serving, "the connector to start serving");
  child.kill("SIGTERM");
  await awaitWithDeadline(closed, "the connector to exit after SIGTERM");
  assert.ok(!errors.includes(RECOVERY), errors);
});
