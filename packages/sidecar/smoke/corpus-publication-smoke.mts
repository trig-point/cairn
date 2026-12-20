#!/usr/bin/env node
/*
 * Publication lag across the real boundaries (CAI-2069): git subprocesses against a scratch clone
 * and bare remote, the connector's reporter on a real uplink, the composed sidecar, a browser
 * socket at protocol 20 and 19, and the MCP reader in its own process on both sides of the fleet.
 * Nothing here reads the operator's corpus: every path is under one scratch directory.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  collectPublication,
  CorpusPublicationReporter,
  FleetConnector,
  systemCollectorDependencies,
  PublicationJobReader,
} from "@cairn/connector";
import { type CorpusPublicationEvidence, type CorpusPublicationState, type CorpusSyncJob } from "@cairn/contract";
import { inspectNativeFile } from "@cairn/host-service";
import { configSchema, resolveConfigFilePath, resolveCorpusSyncPaths } from "@cairn/contract/config";
import { decodeSocketText, type MachineCredential } from "@cairn/contract/fleet";
import {
  SIDECAR_AUTH_SUBPROTOCOL,
  SIDECAR_TOKEN_SUBPROTOCOL_PREFIX,
  SIDECAR_WEBSOCKET_PATH,
} from "@cairn/contract/protocol";
import { CORPUS_CONFIG_ENV, shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import { derivePublication, PUBLICATION_REPORT_FILENAME } from "@cairn/corpus-core/publication";
import { WebSocket } from "ws";
import { composeSidecar } from "../src/compose.ts";
import { runClientHello } from "../src/handshake/hello.ts";
import { CompositionFeedServer } from "../test/composition-daemon-server.mts";
import { fakeObservations, scriptedFeedSource } from "../test/connector-uplink-harness.mts";

const run = promisify(execFile);
const LOOPBACK_HOST = "127.0.0.1";
const ORIGIN = `http://${LOOPBACK_HOST}:8421`;
const AUTH_TOKEN = ["publication", "smoke", "token", "0123456789"].join("-");
const COLLECTION_INTERVAL_MS = 5_000;
const KEEPALIVE_INTERVAL_MS = 1_000;
const KEEPALIVE_TIMEOUT_MS = 500;
// A loopback collection is a handful of git calls; this is the time one may take in the bound below.
const COLLECTION_ALLOWANCE_MS = 2_000;
const PUSH_TO_CURRENT_BOUND_MS = COLLECTION_INTERVAL_MS + KEEPALIVE_INTERVAL_MS + COLLECTION_ALLOWANCE_MS;
const MCP_PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), "../../mcp");
const credential: MachineCredential = { nodeId: "publication-canonical", secret: "publication-smoke-secret-value" };

function emit(step: string, fields: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), step, ...fields })}\n`);
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, windowsHide: true });
  return stdout.trim();
}

async function commitAll(cwd: string, message: string): Promise<void> {
  await git(cwd, "add", "-A");
  await git(cwd, "-c", "user.name=Smoke", "-c", "user.email=smoke@example.invalid", "commit", "-q", "-m", message);
}

const scratch = await realpath(await mkdtemp(join(tmpdir(), "cairn-pub-")));
const remote = join(scratch, "remote.git");
const authoring = join(scratch, "authoring");
const peer = join(scratch, "peer");
await git(scratch, "init", "-q", "--bare", "-b", "main", remote);
await git(scratch, "clone", "-q", remote, authoring);
await mkdir(join(authoring, "topics"), { recursive: true });
await writeFile(join(authoring, "topics", "seed.md"), "# seed\n");
await commitAll(authoring, "seed");
await git(authoring, "push", "-q", "origin", "HEAD:main");
await git(scratch, "clone", "-q", remote, peer);

const corpusConfigPath = join(scratch, "corpus-config.json");
await writeFile(corpusConfigPath, JSON.stringify({
  corpusHome: join(scratch, "corpus-home"),
  remoteUrl: remote,
  fetchIntervalMinutes: 5,
  freshnessWindowMinutes: 10,
  canonical: { host: shortHostname(), authoringRoot: authoring },
}));
const collectorEnvironment = { ...process.env, [CORPUS_CONFIG_ENV]: corpusConfigPath,
  HOME: join(scratch, "sync-home"), XDG_CONFIG_HOME: join(scratch, "sync-config"),
  XDG_STATE_HOME: join(scratch, "sync-state"), AIDB_ROOT: authoring,
};

// A one-document snapshot for the member's MCP read, which still derives its axis from one.
const corpusRoot = join(scratch, "snapshot");
const snapshotCommit = "a".repeat(40);
const snapshotPath = join(corpusRoot, "snapshots", snapshotCommit);
await mkdir(join(snapshotPath, "docs"), { recursive: true });
await mkdir(join(corpusRoot, "leases"), { recursive: true });
const snapshotTime = new Date().toISOString();
await writeFile(join(snapshotPath, ".snapshot.json"), JSON.stringify({ commit: snapshotCommit, materializedAt: snapshotTime, fetchedTip: snapshotCommit, fetchedAt: snapshotTime }));
await writeFile(join(snapshotPath, "docs", "readme.md"), "# readme\n");
await writeFile(join(corpusRoot, "fetch-status.json"), JSON.stringify({ lastAttemptAt: snapshotTime, lastSuccessAt: snapshotTime, outcome: "unchanged", fetchedTip: snapshotCommit }));
await symlink(snapshotPath, join(corpusRoot, "current"), "dir");

const credentialPath = join(scratch, "credentials", "machine.json");
const fleetStatePath = join(scratch, "state", "fleet.json");
const stateRoot = join(scratch, "connector-state");
const daemonSocketPath = join(scratch, "daemon.sock");
const unusedSocketPath = join(scratch, "unused.sock");
await mkdir(dirname(credentialPath), { recursive: true });
await mkdir(dirname(fleetStatePath), { recursive: true });
await mkdir(stateRoot, { recursive: true });
await writeFile(credentialPath, JSON.stringify(credential), "utf8");
const daemon = new CompositionFeedServer(daemonSocketPath);
await daemon.ready();

function cairnConfigInput(nodeId: string, sidecarPort: number, connector?: Record<string, unknown>): Record<string, unknown> {
  return {
    sidecar: {
      bindHost: LOOPBACK_HOST,
      port: sidecarPort,
      helloTimeoutMilliseconds: 5_000,
      allowedOrigins: [ORIGIN],
      authToken: AUTH_TOKEN,
      fleet: {
        machines: [{ nodeId: credential.nodeId, credentialPath }],
        uplink: { bindHost: LOOPBACK_HOST, port: 0 },
        statePath: fleetStatePath,
      },
    },
    daemon: { baseUrl: "http://127.0.0.1:4000", stateFeedUrl: `unix://${daemonSocketPath}`, nodeId },
    lease: { ttlMilliseconds: 30_000 },
    attach: { maxQueueBytes: 262_144, stalledSendTimeoutMilliseconds: 15_000, maxFrameRingBytes: 524_288, rebaselineTimeoutMilliseconds: 5_000 },
    input: { daemonCallDeadlineMilliseconds: 2_000, maxReplyFrameBytes: 1_048_576, deliveryTimeoutMilliseconds: 30_000, pollIntervalMilliseconds: 250, observationLines: 40 },
    spawn: { startTimeoutMilliseconds: 60_000, readinessTimeoutMilliseconds: 30_000, daemonCallTimeoutMilliseconds: 10_000 },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: { heartbeatSilenceMilliseconds: 15_000, heartbeatIntervalMilliseconds: 5_000 },
    corpus: { writeTimeoutMilliseconds: 2_000, canonicalNodeId: credential.nodeId },
    paths: { sessionRoot: "/sessions", corpusRoot },
    tunnel: { name: "publication-smoke" },
    ...(connector === undefined ? {} : { connector }),
  };
}

const sidecar = await composeSidecar(configSchema.parse(cairnConfigInput("publication-sidecar", 0)));
const uplink = sidecar.connectorUplink;
if (uplink === undefined) throw new Error("the composed sidecar did not start its connector uplink");
emit("sidecar", { browserPort: sidecar.address.port, uplinkPort: uplink.address().port });

const diagnostics: string[] = [];
const onDiagnostic = (message: string): void => {
  diagnostics.push(message);
  process.stderr.write(`${new Date().toISOString()} ${message}\n`);
};
const syncPaths = resolveCorpusSyncPaths(collectorEnvironment);
const syncConfigPath = resolveConfigFilePath(collectorEnvironment);
await mkdir(syncPaths.stateDirectory, { recursive: true, mode: 0o700 });
await mkdir(dirname(syncConfigPath), { recursive: true, mode: 0o700 });
await mkdir(collectorEnvironment.HOME, { mode: 0o700 });
await writeFile(syncConfigPath, JSON.stringify({ ...cairnConfigInput(credential.nodeId, sidecar.address.port),
  paths: { sessionRoot: join(scratch, "sessions"), corpusRoot: join(scratch, "corpus-home") },
}), { mode: 0o600 });
const rootNative = await inspectNativeFile(authoring, "directory");
const metadataNative = await inspectNativeFile(join(authoring, ".git"), "directory");
if (rootNative.kind !== "read" || metadataNative.kind !== "read") throw new Error("smoke directories unavailable");
const syncJob: CorpusSyncJob = {
  version: 1,
  identity: { nodeId: credential.nodeId, jobId: randomUUID(), host: shortHostname(), root: authoring, remote, metadata: join(authoring, ".git") },
  configPath: syncConfigPath, publisherConfigPath: corpusConfigPath, home: collectorEnvironment.HOME,
  stateDirectory: syncPaths.stateDirectory, keyPath: join(syncPaths.stateDirectory, "key"), knownHostsPath: syncPaths.knownHostsPath,
  nodeProgram: process.execPath, cliPath: join(scratch, "unused-cli.mjs"), gitProgram: "git", sshProgram: "/usr/bin/ssh",
  pathEnvironment: process.env.PATH!, scratchDirectory: join(syncPaths.stateDirectory, "scratch"),
  rootIdentity: rootNative.identity, metadataIdentity: metadataNative.identity,
  intervalSeconds: 60, deadlineMilliseconds: 120_000,
  service: { kind: "launchd", label: "cairn-publication-smoke" }, scratch: { container: scratch, remote },
  normalization: "git-text-eol-v1", author: "cairn-corpus-sync", email: "cairn-corpus-sync@localhost",
};
await writeFile(syncJob.keyPath, "scratch-key\n", { mode: 0o600 });
await writeFile(syncJob.knownHostsPath, "scratch-host\n", { mode: 0o600 });
await writeFile(syncPaths.jobPath, JSON.stringify(syncJob), { mode: 0o600 });
const publicationJob = new PublicationJobReader({ paths: syncPaths, environment: collectorEnvironment, nodeId: credential.nodeId });
const collectorDependencies = systemCollectorDependencies(collectorEnvironment, async () => await publicationJob.readPublicationJob(), { onDiagnostic });
const reporter = new CorpusPublicationReporter({
  nodeId: credential.nodeId,
  stateRoot,
  collect: async () => await collectPublication(collectorDependencies),
  timers: collectorDependencies.timers,
  monotonicNowMilliseconds: collectorDependencies.monotonicNowMilliseconds,
  wallNowMilliseconds: collectorDependencies.wallNowMilliseconds,
  onDiagnostic,
  intervalMilliseconds: COLLECTION_INTERVAL_MS,
});
const feed = scriptedFeedSource(credential.nodeId);
const connector = new FleetConnector({
  uplinkUrl: `ws://${LOOPBACK_HOST}:${String(uplink.address().port)}/connector`,
  credential,
  daemon: { clientSocketPath: join(scratch, "unused.sock"), protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
  session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 65_536, reobserveBudget: 4, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
  feedSource: feed.source,
  reconnectInitialDelayMs: 100,
  reconnectMaxDelayMs: 500,
  keepaliveIntervalMs: KEEPALIVE_INTERVAL_MS,
  keepaliveTimeoutMs: KEEPALIVE_TIMEOUT_MS,
  onDiagnostic,
  observationFactory: fakeObservations().factory,
  corpusPublication: reporter,
});

type Browser = Readonly<{ version: number; request: (frame: Record<string, unknown>) => Promise<Record<string, unknown>>; close: () => void }>;

async function openBrowser(versions: { min: number; max: number }): Promise<Browser> {
  const url = `ws://${LOOPBACK_HOST}:${String(sidecar.address.port)}${SIDECAR_WEBSOCKET_PATH}`;
  const credentialProtocol = `${SIDECAR_TOKEN_SUBPROTOCOL_PREFIX}${Buffer.from(AUTH_TOKEN, "utf8").toString("base64url")}`;
  const socket = new WebSocket(url, [SIDECAR_AUTH_SUBPROTOCOL, credentialProtocol], { origin: ORIGIN });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    socket.once("open", () => resolvePromise());
    socket.once("error", rejectPromise);
  });
  const hello = await runClientHello(socket, { requestId: `hello-${String(versions.max)}`, protocolVersions: versions, capabilities: [], timeoutMilliseconds: 2_000 });
  const waiting = new Map<string, (frame: Record<string, unknown>) => void>();
  socket.on("message", (data) => {
    const frame = JSON.parse(decodeSocketText(data)) as Record<string, unknown>;
    const settle = typeof frame.requestId === "string" ? waiting.get(frame.requestId) : undefined;
    if (settle !== undefined) settle(frame);
  });
  let sequence = 0;
  return {
    version: hello.version,
    request: (frame) => {
      sequence += 1;
      const requestId = `${String(frame.type)}-${String(hello.version)}-${String(sequence)}`;
      return new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => rejectPromise(new Error(`${requestId} had no reply within 5 s`)), 5_000);
        waiting.set(requestId, (reply) => {
          clearTimeout(timer);
          waiting.delete(requestId);
          resolvePromise(reply);
        });
        socket.send(JSON.stringify({ ...frame, requestId }));
      });
    },
    close: () => socket.close(),
  };
}

/** Reads the sidecar's evidence at protocol 20 until `accept` takes it; polling is this smoke's wait on the collection event. */
async function evidenceWhen(
  browser: Browser,
  what: string,
  accept: (evidence: CorpusPublicationEvidence) => boolean,
  ceilingMs = 30_000,
): Promise<{ evidence: CorpusPublicationEvidence; afterMs: number }> {
  const startedAt = Date.now();
  let last: unknown;
  while (Date.now() - startedAt < ceilingMs) {
    const reply = await browser.request({ type: "corpus.publication", canonicalNodeId: credential.nodeId });
    last = reply;
    if (reply.type === "corpus.publication.state") {
      const evidence = reply.evidence as CorpusPublicationEvidence;
      if (accept(evidence)) return { evidence, afterMs: Date.now() - startedAt };
    }
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  throw new Error(`${what} did not happen within ${String(ceilingMs)} ms; last reply ${JSON.stringify(last)}`);
}

function sampleId(evidence: CorpusPublicationEvidence): number {
  return evidence.kind === "sample" ? evidence.sampleId : 0;
}

function derived(evidence: CorpusPublicationEvidence): CorpusPublicationState {
  return evidence.kind === "sample"
    ? derivePublication({ kind: "sample", result: evidence.result, ageMilliseconds: evidence.sampleAgeMilliseconds })
    : derivePublication({ kind: "no-sample", reason: evidence.reason as never });
}

/** The MCP's publication reader in its own process, reading from `configHome` as that machine would. */
async function mcpRead(configHome: string, readRoot: string): Promise<CorpusPublicationState> {
  const readerUrl = pathToFileURL(join(MCP_PACKAGE, "src", "publication.ts")).href;
  const script = `const {createPublicationReader} = await import(${JSON.stringify(readerUrl)});\n`
    + `process.stdout.write(JSON.stringify(await createPublicationReader()(${JSON.stringify(readRoot)})));`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: MCP_PACKAGE,
    env: { ...process.env, XDG_CONFIG_HOME: configHome, [CORPUS_CONFIG_ENV]: corpusConfigPath },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const output: string[] = [];
  const errors: string[] = [];
  child.stdout.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => errors.push(chunk.toString()));
  const code = await new Promise<number | null>((resolvePromise) => child.once("exit", resolvePromise));
  if (code !== 0) throw new Error(`the MCP reader exited ${String(code)}: ${errors.join("")}`);
  return JSON.parse(output.join("")) as CorpusPublicationState;
}

async function configHomeFor(name: string, config: Record<string, unknown>): Promise<string> {
  const home = join(scratch, name);
  await mkdir(join(home, "cairn"), { recursive: true });
  configSchema.parse(config);
  await writeFile(join(home, "cairn", "config.json"), JSON.stringify(config));
  return home;
}

const memberHome = await configHomeFor("member-home", cairnConfigInput("publication-member", sidecar.address.port));
const canonicalHome = await configHomeFor("canonical-home", cairnConfigInput(credential.nodeId, sidecar.address.port, {
  paths: { stateRoot },
  uplink: {
    url: `ws://${LOOPBACK_HOST}:${String(uplink.address().port)}/connector`,
    bindHost: LOOPBACK_HOST,
    port: 0,
    credentialPath,
    helloTimeoutMilliseconds: 5_000,
    keepaliveIntervalMilliseconds: KEEPALIVE_INTERVAL_MS,
    keepaliveTimeoutMilliseconds: KEEPALIVE_TIMEOUT_MS,
    reconnectInitialDelayMilliseconds: 100,
    reconnectMaxDelayMilliseconds: 500,
  },
  daemon: { clientSocketUrl: pathToFileURL(unusedSocketPath).href.replace(/^file:/u, "unix:"), protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMilliseconds: 1_000, maxFrameBytes: 4_194_304 },
  session: { defaultGeometryWidth: 120, defaultGeometryHeight: 40, maxPendingFrames: 8, maxPendingBytes: 65_536, reobserveBudget: 4, reobserveWindowMilliseconds: 60_000, baselineTimeoutMilliseconds: 1_000 },
}));

async function mcpBoth(step: string): Promise<{ member: CorpusPublicationState; canonical: CorpusPublicationState }> {
  const member = await mcpRead(memberHome, snapshotPath);
  const canonical = await mcpRead(canonicalHome, authoring);
  emit(`${step}: mcp`, { member, canonical });
  return { member, canonical };
}

let modern: Browser | undefined;
let older: Browser | undefined;
try {
  connector.start();
  modern = await openBrowser({ min: 19, max: 20 });
  older = await openBrowser({ min: 19, max: 19 });
  assert.equal(modern.version, 20);
  assert.equal(older.version, 19);

  const first = await evidenceWhen(modern, "the first clean sample", (evidence) => evidence.kind === "sample" && evidence.result.kind === "clean");
  emit("baseline: clean and pushed", { evidence: first.evidence, afterMs: first.afterMs, derived: derived(first.evidence) });
  const baselineMcp = await mcpBoth("baseline");
  assert.equal(baselineMcp.member.state, "current");
  assert.equal(baselineMcp.canonical.state, "current");

  // Check 1: a new file, not committed, reports lag dated by its modification time.
  await writeFile(join(authoring, "topics", "new.md"), "# new\n");
  const editedAt = Date.now();
  const lag = await evidenceWhen(modern, "lag for the new file", (evidence) => evidence.kind === "sample" && evidence.result.kind === "lag");
  emit("check 1: new file reads lag", { evidence: lag.evidence, afterMs: Date.now() - editedAt, derived: derived(lag.evidence) });
  assert.equal(lag.evidence.kind === "sample" && lag.evidence.result.kind === "lag" ? lag.evidence.result.basis : undefined, "file-time");
  const lagMcp = await mcpBoth("check 1");
  assert.equal(lagMcp.member.state, "lag");
  assert.equal(lagMcp.canonical.state, "lag");
  // Listings no longer carry the axis (CAI-3937); corpus.publication is how a page asks for it.
  const oldAsk = await older.request({ type: "corpus.publication", canonicalNodeId: credential.nodeId });
  const foreignAsk = await modern.request({ type: "corpus.publication", canonicalNodeId: "another-canonical" });
  emit("check 1: protocol 19 against 20", { version19Ask: oldAsk, askNamingAnotherNode: foreignAsk });
  assert.equal(oldAsk.code, "unknown-message-type");
  assert.deepEqual(foreignAsk.evidence, { kind: "no-sample", reason: "report-foreign" });
  assert.equal(foreignAsk.canonicalNodeId, credential.nodeId);

  // Check 2: the push reads current within one collection interval plus one heartbeat.
  await commitAll(authoring, "new file");
  await git(authoring, "push", "-q", "origin", "HEAD:main");
  const pushedAt = Date.now();
  const idAtPush = sampleId((await evidenceWhen(modern, "any sample", (evidence) => evidence.kind === "sample")).evidence);
  const afterPush = await evidenceWhen(modern, "current after the push", (evidence) => sampleId(evidence) > idAtPush && evidence.kind === "sample" && evidence.result.kind === "clean");
  const pushToCurrentMs = Date.now() - pushedAt;
  emit("check 2: push reads current", { evidence: afterPush.evidence, pushToCurrentMs, boundMs: PUSH_TO_CURRENT_BOUND_MS, derived: derived(afterPush.evidence) });
  assert.ok(pushToCurrentMs <= PUSH_TO_CURRENT_BOUND_MS, `push to current took ${String(pushToCurrentMs)} ms`);
  await mcpBoth("check 2");

  // Check 3: a local merge that adds nothing outside _inbox stays current though the remote lacks it.
  await mkdir(join(authoring, "_inbox"), { recursive: true });
  await writeFile(join(authoring, "_inbox", "draft.md"), "# draft\n");
  await commitAll(authoring, "inbox draft");
  await writeFile(join(peer, "topics", "peer.md"), "# peer\n");
  await commitAll(peer, "peer topic");
  await git(peer, "pull", "-q", "--no-rebase", "origin", "main");
  await git(peer, "push", "-q", "origin", "HEAD:main");
  await git(authoring, "fetch", "-q", "origin");
  await git(authoring, "-c", "user.name=Smoke", "-c", "user.email=smoke@example.invalid", "merge", "-q", "--no-ff", "--no-edit", "origin/main");
  const idAtMerge = sampleId((await evidenceWhen(modern, "any sample", (evidence) => evidence.kind === "sample")).evidence);
  const merged = await evidenceWhen(modern, "current after the local merge", (evidence) => sampleId(evidence) > idAtMerge && evidence.kind === "sample");
  emit("check 3: treesame local merge", {
    evidence: merged.evidence,
    derived: derived(merged.evidence),
    localOnly: await git(authoring, "rev-list", "--count", "origin/main..HEAD"),
    changedOutsideInbox: await git(authoring, "diff", "--name-only", "origin/main...HEAD", "--", ".", ":(exclude)_inbox"),
  });
  assert.equal(merged.evidence.kind === "sample" ? merged.evidence.result.kind : undefined, "clean");
  await mcpBoth("check 3");

  // Check 4: a remote that cannot be read names its failure, and the axis recovers when it returns.
  await rename(remote, `${remote}.away`);
  const idAtCut = sampleId((await evidenceWhen(modern, "any sample", (evidence) => evidence.kind === "sample")).evidence);
  const failed = await evidenceWhen(modern, "the named remote failure", (evidence) => sampleId(evidence) > idAtCut && evidence.kind === "sample");
  emit("check 4: failed ls-remote", { evidence: failed.evidence, derived: derived(failed.evidence) });
  assert.equal(failed.evidence.kind === "sample" ? failed.evidence.result.kind : undefined, "failed");
  await mcpBoth("check 4");
  await rename(`${remote}.away`, remote);
  const idAtRestore = sampleId((await evidenceWhen(modern, "any sample", (evidence) => evidence.kind === "sample")).evidence);
  const restored = await evidenceWhen(modern, "current once the remote returns", (evidence) => sampleId(evidence) > idAtRestore && evidence.kind === "sample" && evidence.result.kind === "clean");
  emit("check 4: remote restored", { evidence: restored.evidence, derived: derived(restored.evidence) });
  emit("report file", { path: join(stateRoot, PUBLICATION_REPORT_FILENAME) });
} finally {
  modern?.close();
  older?.close();
  void connector.stop();
  await sidecar.close();
  await daemon.close();
  await rm(scratch, { recursive: true, force: true });
}
