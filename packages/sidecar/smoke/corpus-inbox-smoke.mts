#!/usr/bin/env node
// Live single-machine smoke for corpus.inbox, corpus.promote and corpus.discard: this build's
// sidecar in process, with a local Access key set so an operator session can be signed, and this
// build's connector on spare ports, this machine named canonical over a temporary authoring root.
// The installed MCP publisher stages entries in the temporary corpus.
// Usage: node smoke/corpus-inbox-smoke.mts <installed-publisher-server.mjs> [research-store.db]
// With a research store, an attached document promotes without verification records; a repeat is refused.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, realpathSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
  SIDECAR_TOKEN_SUBPROTOCOL_PREFIX,
  SIDECAR_WEBSOCKET_PATH,
} from "@cairn/contract";
import { McpStdioCorpusPublisher } from "@cairn/connector";
import { loadConfig } from "@cairn/contract/config";
import { shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import WebSocket, { type RawData } from "ws";
import { composeSidecar } from "../src/compose.ts";

const LOOPBACK_HOST = ["127", "0", "0", "1"].join(".");
const ACCESS_TEAM_DOMAIN = ["cairn-inbox-smoke", "example", "test"].join(".");
const ACCESS_AUDIENCE_TAG = "c1b9".repeat(16);
const ACCESS_KEY_ID = "cairn-inbox-smoke-key";
const OPERATOR_EMAIL = "operator@cairn.invalid";
const FEED_READY_MS = 120_000;
const REPLY_WAIT_MS = 60_000;
const DOCUMENT = "_global/personal/cairn/2026-09-24-cai-1899-inbox-smoke.md";
const RESEARCH_DOCUMENT = "_global/personal/cairn/2026-09-24-cai-1899-inbox-smoke-research.md";
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repositoryRoot = resolve(packageRoot, "..", "..");

const serverPath = process.argv[2];
const researchStorePath = process.argv[3];
if (serverPath === undefined || !existsSync(serverPath)) {
  throw new Error("usage: corpus-inbox-smoke.mts <installed-publisher-server.mjs> [research-store.db]");
}

function report(label: string, value: unknown): void {
  process.stdout.write(`${label} ${typeof value === "string" ? value : JSON.stringify(value)}\n`);
}

async function exists(path: string): Promise<boolean> {
  return await access(path).then(() => true, () => false);
}

async function reservePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, LOOPBACK_HOST, () => resolveListen());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("no port reserved");
  }
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  return address.port;
}

class FrameQueue {
  readonly #frames: Array<Record<string, unknown>> = [];
  readonly #waiters: Array<() => void> = [];

  public constructor(socket: WebSocket, label: string) {
    socket.on("message", (data: RawData) => {
      const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(new Uint8Array(data));
      const frame = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
      if (frame.type !== "agent.state" && frame.type !== "agent.gone" && frame.type !== "agent.feed.status") {
        report(`${label} RECEIVED`, frame);
      }
      if (frame.type === "corpus.inbox.listing") {
        report(`${label} FRAME BYTES corpus.inbox.listing`, String(bytes.byteLength));
      }
      this.#frames.push(frame);
      this.#waiters.splice(0).forEach((wake) => wake());
    });
  }

  public async next(
    predicate: (frame: Record<string, unknown>) => boolean,
    what: string,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.#frames.findIndex(predicate);
      if (index >= 0) {
        return this.#frames.splice(index, 1)[0] ?? {};
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error(`${what} never arrived`);
      }
      await new Promise<void>((wake) => {
        this.#waiters.push(wake);
        setTimeout(wake, Math.min(remainingMs, 1_000));
      });
    }
  }
}

const liveConfig = await loadConfig();
const liveConnector = liveConfig.connector;
if (liveConnector === undefined) {
  throw new Error("this machine's config has no connector section to copy the daemon link from");
}
const nodeId = liveConfig.daemon.nodeId;
const temporaryDirectory = realpathSync(await mkdtemp(join(tmpdir(), "cairn-corpus-inbox-smoke-")));
const configHome = join(temporaryDirectory, "config-home");
const connectorHome = join(temporaryDirectory, "connector-home");
const authoringRoot = join(temporaryDirectory, "authoring");
const corpusConfigPath = join(temporaryDirectory, "aidb-corpus-config.json");
await mkdir(join(configHome, "cairn"), { recursive: true });
await mkdir(authoringRoot, { recursive: true });
await mkdir(connectorHome, { recursive: true });
await writeFile(corpusConfigPath, JSON.stringify({
  corpusHome: join(temporaryDirectory, "corpus-home"),
  remoteUrl: ["git@cairn", "invalid:corpus", "git"].join("."),
  fetchIntervalMinutes: 5,
  freshnessWindowMinutes: 15,
  canonical: { host: shortHostname(), authoringRoot },
}), "utf8");
const connectorStorePath = join(connectorHome, ".cache", "cairn", "research-runs.db");
if (researchStorePath !== undefined) {
  await mkdir(dirname(connectorStorePath), { recursive: true });
  copyFileSync(researchStorePath, connectorStorePath);
}
report("RESEARCH STORE", { path: connectorStorePath, present: await exists(connectorStorePath) });

const sidecarPort = await reservePort();
const uplinkPort = await reservePort();
const origin = `http://${LOOPBACK_HOST}:${String(sidecarPort)}`;
const authToken = randomBytes(24).toString("hex");
const credentialPath = join(temporaryDirectory, "machine-credential.json");
await writeFile(
  credentialPath,
  JSON.stringify({ nodeId, secret: randomBytes(24).toString("hex") }),
  { encoding: "utf8", mode: 0o600 },
);
await writeFile(join(configHome, "cairn", "config.json"), JSON.stringify({
  sidecar: {
    bindHost: LOOPBACK_HOST,
    port: sidecarPort,
    helloTimeoutMilliseconds: 5_000,
    allowedOrigins: [origin],
    authToken,
    access: { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag: ACCESS_AUDIENCE_TAG, operatorEmail: OPERATOR_EMAIL },
    fleet: {
      machines: [{ nodeId, credentialPath }],
      uplink: { bindHost: LOOPBACK_HOST, port: uplinkPort },
      statePath: join(temporaryDirectory, "fleet-state.json"),
    },
  },
  daemon: liveConfig.daemon,
  lease: liveConfig.lease,
  attach: liveConfig.attach,
  input: liveConfig.input,
  spawn: liveConfig.spawn,
  kill: liveConfig.kill,
  feed: liveConfig.feed,
  corpus: { ...liveConfig.corpus, canonicalNodeId: nodeId, authoringRoot },
  paths: {
    sessionRoot: join(temporaryDirectory, "sessions"),
    corpusRoot: join(temporaryDirectory, "corpus-snapshots"),
  },
  tunnel: { name: "corpus-inbox-smoke" },
  connector: {
    paths: { stateRoot: join(temporaryDirectory, "connector-state") },
    uplink: {
      ...liveConnector.uplink,
      url: `ws://${LOOPBACK_HOST}:${String(uplinkPort)}/connector`,
      bindHost: LOOPBACK_HOST,
      port: uplinkPort,
      credentialPath,
    },
    daemon: liveConnector.daemon,
    session: liveConnector.session,
    corpusPublisher: { nodePath: process.execPath, serverPath: realpathSync(serverPath) },
  },
}), "utf8");
report("CONFIG", { nodeId, canonicalNodeId: nodeId, sidecarPort, uplinkPort, authoringRoot });

const environment = {
  ...process.env,
  XDG_CONFIG_HOME: configHome,
  HOME: connectorHome,
  USERPROFILE: connectorHome,
  AIDB_ROOT: authoringRoot,
  AIDB_CORPUS_CONFIG: corpusConfigPath,
};
const publisher = new McpStdioCorpusPublisher(
  { nodePath: process.execPath, serverPath: realpathSync(serverPath) }, environment, (kill) => kill(),
);
async function stage(relativePath: string, content: string): Promise<string> {
  const result = await publisher.publish({
    kind: "write", relativePath, content, source: "cairn-inbox-smoke",
  }, AbortSignal.timeout(REPLY_WAIT_MS), REPLY_WAIT_MS);
  if (result.outcome !== "written") throw new Error(`Staging failed: ${JSON.stringify(result)}`);
  return result.written.stagedRelativePath;
}

const keyPair = await generateKeyPair("RS256", { extractable: true });
const publicJwk = await exportJWK(keyPair.publicKey);
const nowSeconds = Math.floor(Date.now() / 1_000);
const assertion = await new SignJWT({ type: "app", email: OPERATOR_EMAIL })
  .setProtectedHeader({ alg: "RS256", kid: ACCESS_KEY_ID, typ: "JWT" })
  .setIssuer(`https://${ACCESS_TEAM_DOMAIN}`)
  .setAudience(ACCESS_AUDIENCE_TAG)
  .setIssuedAt(nowSeconds)
  .setExpirationTime(nowSeconds + 3_600)
  .sign(keyPair.privateKey);

process.env.XDG_CONFIG_HOME = configHome;
const sidecar = await composeSidecar(await loadConfig(), {
  accessKeySet: createLocalJWKSet({ keys: [{ ...publicJwk, kid: ACCESS_KEY_ID, alg: "RS256", use: "sig" }] }),
});
let connector: ChildProcess | undefined;
const opened: WebSocket[] = [];

async function openSession(label: string, credential: "access" | "token"): Promise<Readonly<{
  frames: FrameQueue;
  send: (frame: Record<string, unknown>) => void;
}>> {
  const token = Buffer.from(authToken, "utf8").toString("base64url");
  const socket = await new Promise<WebSocket>((resolveOpen, rejectOpen) => {
    const pending = credential === "access"
      ? new WebSocket(`ws://${LOOPBACK_HOST}:${String(sidecarPort)}${SIDECAR_WEBSOCKET_PATH}`, [SIDECAR_AUTH_SUBPROTOCOL], {
          origin,
          headers: { "Cf-Access-Jwt-Assertion": assertion },
        })
      : new WebSocket(
          `ws://${LOOPBACK_HOST}:${String(sidecarPort)}${SIDECAR_WEBSOCKET_PATH}`,
          [SIDECAR_AUTH_SUBPROTOCOL, `${SIDECAR_TOKEN_SUBPROTOCOL_PREFIX}${token}`],
          { origin },
        );
    pending.once("open", () => resolveOpen(pending));
    pending.once("error", rejectOpen);
  });
  opened.push(socket);
  const frames = new FrameQueue(socket, label);
  const send = (frame: Record<string, unknown>): void => {
    report(`${label} SENT`, frame);
    socket.send(JSON.stringify(frame));
  };
  send({
    type: "hello",
    requestId: `${label}-hello`,
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
  });
  await frames.next((frame) => frame.type === "hello.ack", "hello.ack", 10_000);
  return { frames, send };
}

async function request(
  session: Awaited<ReturnType<typeof openSession>>,
  frame: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  session.send(frame);
  return await session.frames.next((reply) => reply.requestId === frame.requestId, `${String(frame.requestId)} reply`, REPLY_WAIT_MS);
}

const checks: Array<Readonly<{ name: string; passed: boolean }>> = [];
function check(name: string, passed: boolean): void {
  checks.push({ name, passed });
  report(passed ? "CHECK PASS" : "CHECK FAIL", name);
}

try {
  connector = spawn(
    process.execPath,
    [join(repositoryRoot, "packages", "connector", "dist", "bin.js")],
    {
      cwd: repositoryRoot,
      env: environment,
      stdio: "pipe",
      windowsHide: true,
    },
  );
  connector.stderr?.on("data", (chunk: Buffer) => report("CONNECTOR STDERR", chunk.toString("utf8").trimEnd()));

  const operator = await openSession("OPERATOR", "access");
  operator.send({ type: "agent.feed.subscribe", requestId: "operator-feed" });
  await operator.frames.next(
    (frame) => frame.type === "agent.feed.status"
      && frame.nodeId === nodeId
      && Array.isArray(frame.actionCapabilities)
      && frame.actionCapabilities.includes("corpus.inbox"),
    "the canonical node offering corpus.inbox",
    FEED_READY_MS,
  );

  const stagedRelativePath = await stage(DOCUMENT, "# CAI-1899 inbox smoke\n\nStaged through MCP, then promoted over the wire.\n");
  check("the MCP publisher staged the entry", await exists(join(authoringRoot, stagedRelativePath)));

  const listing = await request(operator, { type: "corpus.inbox", requestId: "list", nodeId });
  const entries = Array.isArray(listing.entries) ? listing.entries as Array<Record<string, unknown>> : [];
  check("corpus.inbox lists the staged entry", listing.type === "corpus.inbox.listing"
    && entries.some((entry) => entry.stagedRelativePath === stagedRelativePath && entry.promotesTo === DOCUMENT));

  const promoted = await request(operator, { type: "corpus.promote", requestId: "promote", nodeId, stagedRelativePath });
  check("corpus.promote lands the entry and removes the staged copy", promoted.type === "corpus.promoted"
    && await exists(join(authoringRoot, DOCUMENT))
    && !await exists(join(authoringRoot, stagedRelativePath)));

  const again = await request(operator, { type: "corpus.promote", requestId: "promote-again", nodeId, stagedRelativePath });
  check("a second promote is refused entry-not-found", again.code === "corpus-inbox-refused" && again.corpusInboxRefusal === "entry-not-found");
  const discard = await request(operator, { type: "corpus.discard", requestId: "discard-after", nodeId, stagedRelativePath });
  check("a discard of the promoted entry is refused entry-not-found", discard.code === "corpus-inbox-refused" && discard.corpusInboxRefusal === "entry-not-found");

  const lane = await openSession("TOKEN", "token");
  const laneReply = await request(lane, { type: "corpus.inbox", requestId: "lane-list", nodeId });
  check("a token-authenticated client is refused operator-session-required", laneReply.code === "operator-session-required");

  if (researchStorePath !== undefined) {
    const researchStaged = await stage(RESEARCH_DOCUMENT, "# CAI-1899 research smoke\n\nAttached research promotes without a judge gate.\n");
    const researchPromoted = await request(operator, { type: "corpus.promote", requestId: "promote-research", nodeId, stagedRelativePath: researchStaged });
    const liveResearch = await readFile(join(authoringRoot, RESEARCH_DOCUMENT), "utf8").catch(() => "");
    check("the attached research document promotes without verification records", researchPromoted.type === "corpus.promoted"
      && !liveResearch.includes("verification_evaluation:") && !liveResearch.includes("verification_override:")
      && !await exists(join(authoringRoot, researchStaged)));
    const researchAgain = await request(operator, {
      type: "corpus.promote",
      requestId: "promote-research-again",
      nodeId,
      stagedRelativePath: researchStaged,
    });
    check("a second research promote is refused entry-not-found", researchAgain.code === "corpus-inbox-refused"
      && researchAgain.corpusInboxRefusal === "entry-not-found");
  }

  // What is on disk after the run, so the checks above can be verified against the trees themselves.
  const tree = spawnSync("ls", ["-lR", "_inbox", "_global"], { cwd: authoringRoot, encoding: "utf8", windowsHide: true });
  report("LS", `ls -lR _inbox _global (in the authoring root)\n${tree.stdout}${tree.stderr}`);

  const passed = checks.every((entry) => entry.passed);
  report("RESULT", passed ? "PASS" : "FAIL");
  process.exitCode = passed ? 0 : 1;
} finally {
  opened.forEach((socket) => socket.close());
  connector?.kill("SIGTERM");
  await sidecar.close();
  await rm(temporaryDirectory, { recursive: true, force: true });
}
