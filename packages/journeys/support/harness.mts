#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { hostname } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseMachineCredential } from "@cairn/contract/fleet";
import { CONNECTOR_UPLINK_PATH, LOCAL_SIGN_IN_CODE_PATH, LOCAL_SIGN_IN_PATH } from "@cairn/contract";
import { PlaneClient } from "./client.mts";
import { WebSocketServer } from "ws";
import { digest } from "../../../test-support/gateway-install-fields.mts";
import { Processes, bounded } from "./processes.mts";
import { JOURNEY_OPERATOR_EMAIL, startSidecar } from "./sidecar.mts";
import { claudeModelRequest, claudeModelTarget, modelReply, type GatewayKind } from "./gateway-request.mts";

const HERDR_VERSION = "v0.9.1";
const HERDR_ASSETS = new Map([
  ["herdr-linux-aarch64", "f4ccf4de745f2cb9a39a983e9ba3703dad50ec2a58dea83026ceab721bbd8d9e"],
  ["herdr-linux-x86_64", "2a02fed16beb651ef006e1d43f048f652ca4dc58ad053cd2d44450563d5c54b7"],
  ["herdr-macos-aarch64", "5fc7a7e7adfaca56fa80aa89dcb025693357268dab8285b9ce2d08a2313c89de"],
  ["herdr-macos-x86_64", "053be0639935fe54ab5efbdb46651054e4f6a753a5b43153c88bd6912bce1e94"],
]);
const repository = fileURLToPath(new URL("../../../", import.meta.url));
type Plane = Readonly<{ address: string; members: readonly string[] }>;
const MEMBERS = ["journey-a", "journey-b"];
type ConnectorUplink = (nodeId: string, address: string) => Promise<string>;
async function connectorUplinkAddress(nodeId: string, address: string, transport?: ConnectorUplink): Promise<string> {
  return transport === undefined ? address : transport(nodeId, address);
}
export type MemberConfiguration = (nodeId: string, config: Record<string, unknown>) => Record<string, unknown>;
export type GatewaySetupContext = Readonly<{ root: string; hostEnvironment: NodeJS.ProcessEnv; hostConfig: Record<string, unknown>; members: readonly string[] }>;
type JourneyStartOptions = Readonly<{ plane?: Plane; corpus?: boolean; browserPlacement?: boolean; access?: boolean; idleMembers?: boolean; revokedCredential?: boolean; passphrase?: string; leaseTtlMilliseconds?: number; promptWaitMilliseconds?: number; promptActionDeadlineMilliseconds?: number; webBuildDirectory?: string; connectorUplink?: ConnectorUplink; echoPrompts?: boolean; standInWaitsForPrompt?: boolean;
  publicOrigin?: string; gatewaySetup?: (context: GatewaySetupContext) => Promise<MemberConfiguration>; gatewayKind?: GatewayKind }>;

function browserSettings(options: JourneyStartOptions) {
  const { publicOrigin } = options;
  const useAccess = options.access === true || (options.passphrase === undefined && (options.corpus === true || options.browserPlacement === true));
  return {
    allowedOrigins: publicOrigin === undefined ? ["http://127.0.0.1"] : ["http://127.0.0.1", publicOrigin],
    browserHostname: publicOrigin === undefined ? undefined : new URL(publicOrigin).hostname,
    admission: options.browserPlacement === true
      ? { laneCapacityMode: "configured", laneCeilings: Object.fromEntries(MEMBERS.map(nodeId => [nodeId, 8])) }
      : {},
    useAccess,
    passphrase: options.passphrase ?? (useAccess ? undefined : randomUUID()),
    webBuildDirectory: options.webBuildDirectory ?? (!useAccess && options.browserPlacement === true ? join(repository, "apps", "web", "dist") : undefined),
    access: useAccess ? { teamDomain: ["journey", "cloudflareaccess", "com"].join("."), audienceTag: "abcd".repeat(16), operatorEmail: JOURNEY_OPERATOR_EMAIL } : undefined,
  };
}

function gatewayLaunch(kind: GatewayKind | undefined, home: string) {
  return kind === "codex" ? { connector: { CAIRN_INSTALLED_AGENT_KINDS: "codex", JOURNEY_GATEWAY_CODEX: "1" }, daemon: { JOURNEY_GATEWAY_CODEX: "1", CODEX_HOME: join(home, ".codex") },
    config: { corpusMcpHost: { nodePath: process.execPath, serverPath: join(repository, "packages", "mcp", "dist", "server.mjs") } } } : undefined;
}

async function prepareJourneyStart(options: JourneyStartOptions, context: GatewaySetupContext) {
  const configureMember = await options.gatewaySetup?.(context);
  return { configureMember };
}

export class GatewayStub {
  request: { fingerprint: string; exactBytes: boolean } | undefined;
  exceededBudget = false;
  private readonly kind: GatewayKind;
  private readonly marker: string;
  private readonly sockets = new Set<Socket>();
  readonly upstream = createServer((_request, response) => {
    response.writeHead(405);
    response.end();
  });
  constructor(kind: GatewayKind, marker: string) {
    this.kind = kind;
    this.marker = marker;
    this.upstream.on("connection", (socket) => {
      if (this.sockets.size >= 16) { this.exceededBudget = true; socket.destroy(); return; }
      socket.once("close", () => this.sockets.delete(socket));
      this.sockets.add(socket);
      socket.prependListener("data", () => {
        if (socket.bytesRead > 4096) { this.exceededBudget = true; socket.destroy(); }
      });
    });
    if (kind === "claude") this.upstream.on("connect", (request: IncomingMessage, socket: Duplex, head: Buffer) => this.tunnel(request, socket, head));
    if (kind === "codex") {
      const ws = new WebSocketServer({ noServer: true, maxPayload: 4096 });
      this.upstream.on("upgrade", (request, socket, head) => ws.handleUpgrade(request, socket, head, (client) => {
        client.on("error", () => client.terminate());
        client.on("message", (data) => {
          const body = Buffer.isBuffer(data) ? data.toString() : "";
          this.observe(request, () => request.url === "/backend-api/codex/responses" && request.method === "GET" &&
            body === `{"type":"response.create","model":"journey-stub","input":[{"role":"user","content":"${marker}"}]}`);
          client.send(JSON.stringify({ type: "response.completed", response: { output_text: modelReply } }));
        });
      }));
    }
  }
  /** Stands in for TeamClaude's auth gate, then for the model host inside the tunnel. */
  private tunnel(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on("error", () => socket.destroy());
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    const expected = claudeModelRequest(this.marker);
    let tunnelled = Buffer.alloc(0);
    const receive = (chunk: Buffer): void => {
      tunnelled = Buffer.concat([tunnelled, chunk]);
      if (tunnelled.length < expected.length) return;
      socket.off("data", receive);
      this.observe(request, () => request.url === claudeModelTarget && tunnelled.equals(expected));
      const body = JSON.stringify({ id: "journey-model", type: "message", role: "assistant", content: [{ type: "text", text: modelReply }], model: "journey-stub", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
      socket.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    };
    socket.on("data", receive);
    receive(head);
  }
  private observe(request: IncomingMessage, exact: (key: string) => boolean): void {
    if (this.request) { this.exceededBudget = true; request.socket.destroy(); return; }
    const [header, other] = this.kind === "claude" ? ["proxy-authorization", "authorization"] : ["authorization", "proxy-authorization"];
    const key = request.headers[other] === undefined && request.headers["x-api-key"] === undefined
      ? String(request.headers[header] ?? "").match(/^Bearer ([^\s]+)$/u)?.[1] ?? "" : "";
    this.request = { fingerprint: digest(key), exactBytes: exact(key) };
  }
  assertRequest(fingerprint: string, listener: number): void {
    assert.ok(!this.exceededBudget, "Gateway stub received too much traffic");
    assert.ok(this.request?.exactBytes, "Stub must receive exact marked model bytes");
    assert.ok(this.request.fingerprint === fingerprint, "Stub must receive only the member client key");
    assert.notEqual(listener, this.port, "Member listener must differ from the stub");
  }
  get port(): number {
    const address = this.upstream.address();
    assert.ok(address !== null && typeof address !== "string", "Gateway stub is not listening");
    return address.port;
  }
  async start(port: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    await once(this.upstream.listen(port, "127.0.0.1"), "listening", { signal });
  }
  async stop(signal: AbortSignal): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    if (this.upstream.listening) await bounded(new Promise<void>((resolve, reject) =>
      this.upstream.close((error) => error ? reject(error) : resolve())), signal);
  }
}

export class JourneyHarness {
  readonly processes: Processes;
  readonly environments: NodeJS.ProcessEnv[] = [];
  readonly daemonHomes = new Map<string, string>();
  revokedProbe: Readonly<{ secret: string; url: string; statePath: string }> | undefined;
  readonly workingDirectories = new Map<string, string>();
  root = "";
  corpusRoot = "";
  corpusEnvironment: NodeJS.ProcessEnv | undefined;
  plane: Plane | undefined;
  passphrase: string | undefined;
  private localSignIn: { origin: string; signIn: string } | undefined;

  get localPageOrigin(): string | undefined { return this.localSignIn?.origin; }

  async localCode(): Promise<{ origin: string; code: string }> {
    assert.ok(this.plane !== undefined && this.passphrase !== undefined && this.accessAssertion === undefined);
    const url = new URL(LOCAL_SIGN_IN_CODE_PATH, this.plane.address.replace(/^ws:/u, "http:"));
    const response = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${this.passphrase}` },
      signal: this.signal, redirect: "error" });
    assert.equal(response.status, 200, "Local code issuance");
    const { origin, code } = await response.json() as { origin: string; code: string };
    assert.ok(typeof origin === "string" && typeof code === "string" && code.length > 0);
    return { origin, code };
  }

  private async signInLocally(): Promise<void> {
    const { origin, code } = await this.localCode();
    const response = await fetch(origin + LOCAL_SIGN_IN_PATH, { method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ code }), signal: this.signal, redirect: "error" });
    assert.equal(response.status, 200, "Local code redemption");
    const { signIn } = await response.json() as { signIn: string };
    assert.ok(typeof signIn === "string" && signIn.length > 0);
    this.localSignIn = { origin, signIn };
  }
  client: PlaneClient | undefined;
  private sidecar: { child: ChildProcess; restart: (child: ChildProcess) => ReturnType<typeof startSidecar>; assertion: string | undefined; serviceAssertion: string | undefined } | undefined;
  private publicOrigin: string | undefined;
  get serviceAssertion(): string | undefined { return this.sidecar?.serviceAssertion; }
  get accessAssertion(): string | undefined { return this.sidecar?.assertion; }
  readonly signal: AbortSignal;
  constructor(signal: AbortSignal) {
    this.signal = signal;
    this.processes = new Processes(signal);
  }
  private async environment(label: string): Promise<NodeJS.ProcessEnv> {
    const home = await mkdtemp(join(this.root, `${label}-`));
    const environment = { HOME: home, XDG_CONFIG_HOME: join(home, "c"), XDG_STATE_HOME: join(home, "s"), PATH: `${join(this.root, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin`, SHELL: "/bin/sh", TERM: "xterm-256color", PROCESS_LAUNCHED_BY_Q: "1", CAIRN_INSTALLED_AGENT_KINDS: "claude" };
    await mkdir(join(environment.XDG_CONFIG_HOME, "cairn"), { recursive: true, mode: 0o700 });
    // A stand-in Claude never runs first-start screens, so its home says it has been opened.
    await writeFile(join(home, ".claude.json"), '{"hasCompletedOnboarding":true}\n', { mode: 0o600 });
    this.environments.push(environment);
    return environment;
  }
  private async config(environment: NodeJS.ProcessEnv, input: object): Promise<void> {
    const path = join(environment.XDG_CONFIG_HOME!, "cairn", "config.json");
    assert.ok(path.startsWith(`${this.root}/`), `Config escaped scratch root: ${path}`);
    await writeFile(path, `${JSON.stringify(input, null, 2)}\n`, { mode: 0o600 });
  }
  private machineConfig(environment: NodeJS.ProcessEnv, nodeId: string, uplinkUrl: string) {
    const state = join(environment.XDG_STATE_HOME!, "cairn");
    const herdr = join(environment.XDG_CONFIG_HOME!, "herdr");
    return {
      daemon: { nodeId, baseUrl: "http://127.0.0.1:8420", stateFeedUrl: `unix://${join(herdr, "herdr.sock")}` },
      sidecar: { bindHost: "127.0.0.1", port: 8420, helloTimeoutMilliseconds: 5_000, allowedOrigins: ["http://127.0.0.1:8420"], authToken: null },
      lease: { ttlMilliseconds: 60_000 },
      attach: { maxQueueBytes: 262_144, stalledSendTimeoutMilliseconds: 10_000, maxFrameRingBytes: 524_288, rebaselineTimeoutMilliseconds: 5_000 },
      input: { daemonCallDeadlineMilliseconds: 2_000, maxReplyFrameBytes: 65_536, deliveryTimeoutMilliseconds: 5_000, pollIntervalMilliseconds: 50, observationLines: 40 },
      spawn: { startTimeoutMilliseconds: 120_000, readinessTimeoutMilliseconds: 120_000, daemonCallTimeoutMilliseconds: 10_000 },
      kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
      feed: { heartbeatSilenceMilliseconds: 10_000, heartbeatIntervalMilliseconds: 2_000 },
      paths: { sessionRoot: join(state, "sessions"), corpusRoot: join(state, "corpus"), spawnRoot: environment.HOME! },
      corpus: { authoringRoot: join(state, "authoring"), databasePath: join(state, "corpus.db") },
      tunnel: { name: "cairn-member-no-tunnel" },
      connector: {
        paths: { stateRoot: join(state, "connector") },
        uplink: { url: uplinkUrl, bindHost: "127.0.0.1", port: 8422, credentialPath: join(state, "credentials", `${nodeId}.json`),
          helloTimeoutMilliseconds: 5_000, keepaliveIntervalMilliseconds: 25_000, keepaliveTimeoutMilliseconds: 10_000,
          reconnectInitialDelayMilliseconds: 250, reconnectMaxDelayMilliseconds: 4_000 },
        daemon: { clientSocketUrl: `unix://${join(herdr, "herdr-client.sock")}`, protocolVersion: 22, forkCommit: "cca4af8dfad1", helloTimeoutMilliseconds: 5_000, maxFrameBytes: 4_194_304 },
        session: { defaultGeometryWidth: 120, defaultGeometryHeight: 40, maxPendingFrames: 256, maxPendingBytes: 1_048_576,
          reobserveBudget: 64, reobserveWindowMilliseconds: 60_000, baselineTimeoutMilliseconds: 10_000 },
      },
    };
  }
  private async herdr(): Promise<string> {
    const operatingSystem = process.platform === "darwin" ? "macos" : process.platform === "linux" ? "linux" : undefined;
    const architecture = process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : undefined;
    if (operatingSystem === undefined || architecture === undefined) throw new Error("Journeys require Linux or macOS on x64 or arm64");
    const asset = `herdr-${operatingSystem}-${architecture}`;
    const digest = HERDR_ASSETS.get(asset);
    if (digest === undefined) throw new Error(`Herdr checksum missing: ${asset}`);
    const response = await fetch(`https://github.com/herdrdev/herdr/releases/download/${HERDR_VERSION}/${asset}`, { signal: this.signal });
    if (!response.ok) throw new Error(`Herdr download: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(createHash("sha256").update(bytes).digest("hex"), digest, "Herdr checksum mismatch");
    const executable = join(this.root, "bin", "herdr");
    await writeFile(executable, bytes, { mode: 0o700 });
    console.log(`HERDR fixture release=${HERDR_VERSION} asset=${asset}`);
    return executable;
  }
  private async prepareCorpusPublisher(enabled: boolean | undefined, sidecarEnvironment: NodeJS.ProcessEnv) {
    if (enabled !== true) return undefined;
    const publisherEnvironment = {
      AIDB_CORPUS_CONFIG: join(sidecarEnvironment.HOME!, "publisher.json"), AIDB_ROOT: this.corpusRoot, CAIRN_DISABLE_DENSE: "1",
    };
    await writeFile(publisherEnvironment.AIDB_CORPUS_CONFIG, JSON.stringify({
      corpusHome: join(this.root, "snapshots"), remoteUrl: "file:///unused-journey-remote",
      fetchIntervalMinutes: 5, freshnessWindowMinutes: 15, canonical: { host: hostname().split(".")[0], authoringRoot: this.corpusRoot },
    }), { mode: 0o600 });
    Object.assign(sidecarEnvironment, publisherEnvironment);
    return publisherEnvironment;
  }

  async start(options: JourneyStartOptions = {}): Promise<Plane> {
    if (options.plane !== undefined) {
      assert.equal(new Set(options.plane.members).size, 2, "Plane must name two distinct members");
      this.plane = options.plane;
      this.client = new PlaneClient(this.plane.address, this.signal);
      await this.client.connect();
      await this.admitted();
      return this.plane;
    }
    await this.processes.reapOrphanedHerdr();
    this.root = await realpath(await mkdtemp("/tmp/cj-"));
    await mkdir(join(this.root, "bin"));
    if (options.corpus === true) {
      this.corpusRoot = join(this.root, "authoring");
      await mkdir(this.corpusRoot);
    }
    const herdr = await this.herdr();
    const sidecarEnvironment = await this.environment("sidecar");
    const corpus = options.corpus === true ? { canonicalNodeId: MEMBERS[0], authoringRoot: this.corpusRoot } : undefined;
    const base = this.machineConfig(sidecarEnvironment, corpus?.canonicalNodeId ?? "journey-host", "ws://127.0.0.1:1");
    const machines = [];
    const credentials = [];
    for (const member of MEMBERS) {
      const credential = parseMachineCredential({ nodeId: member, secret: randomUUID() });
      credentials.push(credential);
      const credentialPath = join(sidecarEnvironment.HOME!, `${member}.json`);
      await writeFile(credentialPath, JSON.stringify(credential), { mode: 0o600 });
      machines.push({ nodeId: member, credentialPath });
    }
    const statePath = join(sidecarEnvironment.XDG_STATE_HOME!, "fleet.json");
    const revokedSecret = options.revokedCredential === true ? randomUUID() : undefined;
    if (revokedSecret !== undefined) {
      await mkdir(dirname(statePath), { recursive: true });
      await writeFile(statePath, JSON.stringify({
        version: 1, generation: 1,
        admitted: credentials.map((credential) => ({ nodeId: credential.nodeId, secretHash: createHash("sha256").update(credential.secret).digest("hex"), credentialGeneration: 1 })),
        revokedHashes: [createHash("sha256").update(revokedSecret).digest("hex")],
      }), { mode: 0o600 });
    }
    const { admission, useAccess, allowedOrigins, browserHostname, passphrase, webBuildDirectory, access } = browserSettings(options);
    const fleet = { machines, statePath, ...admission, uplink: { bindHost: "127.0.0.1", port: 0 } };
    this.publicOrigin = options.publicOrigin;
    const sidecarConfig = { ...base,
      tunnel: { ...base.tunnel, browserHostname },
      corpus: { ...base.corpus, ...corpus }, connector: undefined, lease: { ttlMilliseconds: options.leaseTtlMilliseconds ?? base.lease.ttlMilliseconds },
      input: { ...base.input, deliveryTimeoutMilliseconds: options.promptWaitMilliseconds ?? base.input.deliveryTimeoutMilliseconds,
        daemonCallDeadlineMilliseconds: options.promptActionDeadlineMilliseconds ?? base.input.daemonCallDeadlineMilliseconds }, sidecar: { ...base.sidecar, authToken: passphrase ?? null,
        webBuildDirectory, access, port: 0, allowedOrigins, fleet } };
    const publisherEnvironment = await this.prepareCorpusPublisher(options.corpus, sidecarEnvironment);
    const setup = await prepareJourneyStart(options, { root: this.root, hostEnvironment: sidecarEnvironment, hostConfig: sidecarConfig, members: MEMBERS });
    await installStandIn(this.root, options.gatewayKind ?? "claude", this.signal);
    await this.config(sidecarEnvironment, sidecarConfig);
    const hostState = join(sidecarEnvironment.XDG_STATE_HOME!, "cairn");
    await mkdir(hostState, { recursive: true, mode: 0o700 });
    // Setup writes this on a real host; without it the sidecar refuses to start.
    await writeFile(join(hostState, "host-record.json"), JSON.stringify({ version: 1, entries: [{ role: "host", number: 1, machine: base.daemon.nodeId,
      previousMachine: null, at: new Date().toISOString(), by: "journey", how: "setup", outcome: "done" }] }), { mode: 0o600 });
    console.log(`ISOLATION ${JSON.stringify({ root: this.root, sidecarConfig: join(sidecarEnvironment.XDG_CONFIG_HOME!, "cairn", "config.json"), members: MEMBERS, environments: this.environments })}`);
    if (useAccess) sidecarEnvironment.JOURNEY_ACCESS = "1";
    sidecarEnvironment.JOURNEY_STEP_LEASE_CLOCK = String(options.leaseTtlMilliseconds !== undefined);
    this.passphrase = passphrase;
    const { child, browserPort, uplinkPort, assertion, serviceAssertion } = await startSidecar(this.processes, sidecarEnvironment, this.signal);
    this.sidecar = { child, assertion, serviceAssertion, restart: async (previous) => {
      // Running connectors keep their original uplink URL across a restart.
      await this.config(sidecarEnvironment, { ...sidecarConfig, sidecar: { ...sidecarConfig.sidecar, port: browserPort,
        fleet: { ...fleet, uplink: { ...fleet.uplink, port: uplinkPort } } } });
      await this.processes.stop(previous);
      return startSidecar(this.processes, sidecarEnvironment, this.signal);
    } };
    const uplinkUrl = `ws://127.0.0.1:${uplinkPort}${CONNECTOR_UPLINK_PATH}`;
    if (revokedSecret !== undefined) this.revokedProbe = { secret: revokedSecret, url: uplinkUrl, statePath };
    this.plane = { address: `ws://127.0.0.1:${browserPort}`, members: MEMBERS };
    if (!useAccess) await this.signInLocally();
    this.client = this.newBrowserClient();
    this.client.checkProcesses = () => this.processes.check();
    this.processes.events.on("change", () => this.client?.wake());
    await this.client.connect();
    const standInEnvironment = {
      ...(options.standInWaitsForPrompt === true ? { JOURNEY_STAND_IN_WAITS_FOR_PROMPT: "1" } : {}),
      ...(options.echoPrompts === true ? { JOURNEY_ECHO_PROMPTS: "1" } : {}),
    };
    for (const credential of credentials) {
      const daemonEnvironment = credential.nodeId === base.daemon.nodeId ? sidecarEnvironment : await this.environment(`${credential.nodeId}-daemon`);
      this.daemonHomes.set(credential.nodeId, daemonEnvironment.HOME!);
      const connectorEnvironment = await this.environment(`${credential.nodeId}-connector`);
      const gateway = gatewayLaunch(options.gatewayKind, daemonEnvironment.HOME!);
      Object.assign(connectorEnvironment, gateway?.connector);
      if (options.corpus === true && credential.nodeId === MEMBERS[0]) {
        Object.assign(connectorEnvironment, publisherEnvironment);
        this.corpusEnvironment = connectorEnvironment;
      }
      const claudeHome = join(daemonEnvironment.HOME!, ".claude");
      const herdrConfig = join(daemonEnvironment.XDG_CONFIG_HOME!, "herdr");
      await mkdir(herdrConfig, { recursive: true, mode: 0o700 });
      // The macOS login shell runs path_helper, which can put installed agents ahead of the stand-ins.
      await writeFile(join(herdrConfig, "config.toml"), '[terminal]\nshell_mode = "non_login"\n', { mode: 0o600 });
      this.processes.start(herdr, ["server"], { ...daemonEnvironment, JOURNEY_HERDR: herdr, CLAUDE_CONFIG_DIR: claudeHome,
        ...gateway?.daemon, ...standInEnvironment });
      const member = this.machineConfig(connectorEnvironment, credential.nodeId,
        await connectorUplinkAddress(credential.nodeId, uplinkUrl, options.connectorUplink));
      const credentialPath = join(connectorEnvironment.HOME!, "credential.json");
      await writeFile(credentialPath, JSON.stringify(credential), { mode: 0o600 });
      const memberConfig = { ...member, corpus: { ...member.corpus, ...corpus }, daemon: { ...member.daemon, stateFeedUrl: `unix://${join(daemonEnvironment.XDG_CONFIG_HOME!, "herdr", "herdr.sock")}` }, connector: { ...member.connector, ...(options.corpus === true && credential.nodeId === MEMBERS[0] ? { corpusPublisher: { nodePath: process.execPath, serverPath: join(repository, "packages", "mcp", "dist", "server.mjs") } } : {}), paths: { ...member.connector.paths, spawnRoot: daemonEnvironment.HOME! }, uplink: { ...member.connector.uplink, port: 0, credentialPath }, daemon: { ...member.connector.daemon, clientSocketUrl: `unix://${join(daemonEnvironment.XDG_CONFIG_HOME!, "herdr", "herdr-client.sock")}` }, transcript: { claudeHome } } };
      await this.configureMember(connectorEnvironment, credential.nodeId, { ...memberConfig, connector: { ...memberConfig.connector, ...gateway?.config } }, setup.configureMember);
      this.startMemberConnector(connectorEnvironment, options.idleMembers === true);
    }
    console.log(`ISOLATION all process environments ${JSON.stringify(this.environments)}`);
    await this.admitted(options.browserPlacement);
    return this.plane;
  }
  private startMemberConnector(environment: NodeJS.ProcessEnv, idle: boolean): void {
    if (idle) environment.JOURNEY_IDLE_MEMBER = "1";
    const preload = idle ? ["--import", new URL("./sidecar.mts", import.meta.url).href] : [];
    this.processes.start(process.execPath, [...preload, join(repository, "packages", "connector", "dist", "bin.js")], environment);
  }
  private async waitForLaunchRuntimes(): Promise<void> {
    assert.ok(this.client !== undefined && this.plane !== undefined);
    for (const nodeId of this.plane.members) {
      await this.client.wait((message) => message.type === "agent.feed.status" && message.nodeId === nodeId
        && message.harness?.report?.claudeCode.status === "read", `Missing Claude runtime on ${nodeId}`);
    }
  }
  newBrowserClient(): PlaneClient {
    assert.ok(this.plane !== undefined, "Start the journey plane before connecting");
    return new PlaneClient(this.plane.address, this.signal, this.accessAssertion, this.localSignIn ??
      { ...(this.passphrase === undefined ? {} : { token: this.passphrase }), ...(this.publicOrigin === undefined ? {} : { origin: this.publicOrigin }) });
  }
  private async configureMember(environment: NodeJS.ProcessEnv, nodeId: string, config: Record<string, unknown>, configure: MemberConfiguration | undefined): Promise<void> {
    await this.config(environment, configure === undefined ? config : configure(nodeId, config));
  }
  async setLeaseClock(now: number): Promise<void> {
    const child = this.sidecar?.child;
    assert.ok(child?.connected, "No running sidecar to step");
    const [reply] = await Promise.all([
      once(child, "message", { signal: this.signal }).then(([message]: unknown[]) => message),
      new Promise<void>((resolve, reject) => child.send({ journeyLeaseNow: now }, (error) => error ? reject(error) : resolve())),
    ]);
    assert.deepEqual(reply, { journeyLeaseNow: now });
  }
  async restartSidecar(beforeReconnect?: () => Promise<void>): Promise<void> {
    const sidecar = this.sidecar;
    assert.ok(sidecar !== undefined && this.plane !== undefined, "No owned sidecar to restart");
    this.client?.close();
    const restarted = await sidecar.restart(sidecar.child);
    sidecar.child = restarted.child;
    sidecar.assertion = restarted.assertion;
    sidecar.serviceAssertion = restarted.serviceAssertion;
    await beforeReconnect?.();
    this.client = this.newBrowserClient();
    this.client.checkProcesses = () => this.processes.check();
    await this.client.connect();
  }
  async admitted(waitForRuntime = false): Promise<void> {
    assert.ok(this.client !== undefined && this.plane !== undefined);
    for (const member of this.plane.members) {
      try {
        await this.client.wait((message) => message.type === "agent.feed.status" && message.nodeId === member && message.status === "feed-available" && message.actionCapabilities?.includes("directory.resolve") === true, `Missing admitted member ${member}`);
      } catch (error) { throw new Error(`Missing admitted member ${member}`, { cause: error }); }
      while (true) {
        const observed = this.client.messages.length;
        const requestId = `ready-${member}-${randomUUID()}`;
        this.client.send({ type: "directory.resolve", requestId, nodeId: member, path: "." });
        const response = await this.client.wait((message) => "requestId" in message && message.requestId === requestId, `Member ${member} did not answer its directory probe`);
        if (response.type === "directory.resolved" && "relativePath" in response) break;
        await this.client.wait((message) => this.client!.messages.indexOf(message) >= observed && message.type === "agent.feed.status" && message.nodeId === member && message.actionCapabilities?.includes("directory.resolve") === true, `Member ${member} did not publish readiness after ${JSON.stringify(response)}`);
      }
      const directory = ".";
      this.workingDirectories.set(member, directory);
      console.log(`ADMITTED ${member} directory=${directory}`);
    }
    if (waitForRuntime) await this.waitForLaunchRuntimes();
  }
  async close(): Promise<void> {
    this.client?.close();
    const cleanupStartedAtMs = Date.now();
    let cleanupError: Error | undefined;
    let scratchError: Error | undefined;
    try {
      await this.processes.close();
    } catch (error) {
      cleanupError = error instanceof Error ? error : new Error(String(error));
    } finally {
      try {
        if (this.root.length > 0) await logStandInStartup(this.root, cleanupStartedAtMs);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
        if (code !== "ENOENT") console.log(`STAND-IN startup capture unavailable code=${code ?? "unknown"}`);
      } finally {
        try {
          if (this.root.length > 0 && this.processes.cleanupVerified) await rm(this.root, { recursive: true, force: true });
        } catch (error) {
          scratchError = error instanceof Error ? error : new Error(String(error));
        }
      }
    }
    const errors = [cleanupError, scratchError].filter((error) => error !== undefined);
    if (errors.length > 1) throw new AggregateError(errors, errors.map((error) => error.message).join("; "));
    if (errors[0] !== undefined) throw errors[0];
  }
}

const runFile = promisify(execFile);
const standInSource = fileURLToPath(new URL("./stand-in.mts", import.meta.url));

function standInLogDirectory(root: string): string {
  return join(root, "stand-in-startup");
}

async function logStandInStartup(root: string, cleanupStartedAtMs: number): Promise<void> {
  const directory = standInLogDirectory(root);
  const files = await readdir(directory);
  const pids = new Set(files.flatMap(file => /^(\d+)\.(?:stderr|exit)$/u.exec(file)?.[1] ?? []));
  for (const pid of pids) {
    const exitFile = `${pid}.exit`;
    const stderrFile = `${pid}.stderr`;
    const exit = files.includes(exitFile) ? (await readFile(join(directory, exitFile), "utf8")).trim() : "";
    const status = /^(\d{1,3}) (\d{1,15}) (\d{1,9})$/u.exec(exit);
    const startupStderr = files.includes(stderrFile) ? await standInStderr(join(directory, stderrFile)) : "not-captured";
    console.log(`STAND-IN startup pid=${pid} exit=${status?.[1] ?? "unobserved"} exit_ms=${status?.[2] ?? "unobserved"} `
      + `spawn_errno=${status?.[3] ?? "unobserved"} cleanup_ms=${cleanupStartedAtMs} stderr=${startupStderr}`);
  }
}

async function standInStderr(path: string): Promise<string> {
  const stream = await open(path, "r");
  try {
    const buffer = Buffer.alloc(4_096);
    const { bytesRead } = await stream.read(buffer);
    if (bytesRead === 0) return "empty";
    const recognized = [...new Set(buffer.subarray(0, bytesRead).toString("utf8").match(
      /\b(?:agent_not_found|pane_not_found|Stand-in lane lookup failed|Stand-in report failed|Stand-in environment missing|Stand-in launch session missing|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b/gu,
    ))];
    return recognized.length === 0 ? "unrecognized-output" : JSON.stringify(recognized);
  } finally {
    await stream.close();
  }
}

export function standInScript(root: string): string {
  return join(root, "bin", "stand-in.mts");
}

export async function overrideStandInScript(root: string, source: URL): Promise<void> {
  const script = standInScript(root);
  const replacement = `${script}.next`;
  await symlink(fileURLToPath(source), replacement);
  await rename(replacement, script);
}

export async function installStandIn(root: string, kind: "claude" | "codex", signal: AbortSignal): Promise<void> {
  const script = standInScript(root);
  const launcherSource = join(root, "stand-in-launch.c");
  await writeFile(launcherSource, standInLauncherSource);
  await mkdir(standInLogDirectory(root), { mode: 0o700 });
  await symlink(standInSource, script);
  await runFile("cc", ["-std=c99", "-Wall", "-Wextra", "-Werror", launcherSource,
    `-DNODE_EXECUTABLE=${JSON.stringify(process.execPath)}`, `-DSTAND_IN_SCRIPT=${JSON.stringify(script)}`,
    `-DSTAND_IN_LOG_DIRECTORY=${JSON.stringify(standInLogDirectory(root))}`, "-o", join(dirname(script), kind)], { signal });
}

// Cairn verifies the foreground leader's original argv, so the launcher waits for its worker.
const standInLauncherSource = String.raw`
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <string.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static int finish(int exit_code, int spawn_error) {
    char path[sizeof(STAND_IN_LOG_DIRECTORY) + 64];
    snprintf(path, sizeof(path), "%s/%ld.exit", STAND_IN_LOG_DIRECTORY, (long)getpid());
    FILE *receipt = fopen(path, "w");
    if (receipt != NULL) {
        struct timeval now = {0};
        gettimeofday(&now, NULL);
        long long epoch_ms = (long long)now.tv_sec * 1000 + now.tv_usec / 1000;
        fprintf(receipt, "%d %lld %d\n", exit_code, epoch_ms, spawn_error);
        fclose(receipt);
    }
    return exit_code;
}

int main(int argument_count, char *arguments[]) {
    char *worker_arguments[argument_count + 2];
    worker_arguments[0] = NODE_EXECUTABLE;
    worker_arguments[1] = STAND_IN_SCRIPT;
    for (int index = 1; index < argument_count; ++index) {
        worker_arguments[index + 1] = arguments[index];
    }
    worker_arguments[argument_count + 1] = NULL;

    char stderr_path[sizeof(STAND_IN_LOG_DIRECTORY) + 64];
    snprintf(stderr_path, sizeof(stderr_path), "%s/%ld.stderr", STAND_IN_LOG_DIRECTORY, (long)getpid());
    posix_spawn_file_actions_t actions;
    int spawn_error = posix_spawn_file_actions_init(&actions);
    if (spawn_error != 0) return finish(1, spawn_error);
    spawn_error = posix_spawn_file_actions_addopen(&actions, STDERR_FILENO, stderr_path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    pid_t worker;
    if (spawn_error == 0) spawn_error = posix_spawn(&worker, NODE_EXECUTABLE, &actions, NULL, worker_arguments, environ);
    posix_spawn_file_actions_destroy(&actions);
    if (spawn_error != 0) {
        fprintf(stderr, "Cannot start journey stand-in: %s\n", strerror(spawn_error));
        return finish(1, spawn_error);
    }

    int status;
    while (waitpid(worker, &status, 0) == -1) {
        if (errno == EINTR) continue;
        perror("Cannot wait for journey stand-in");
        return finish(1, 0);
    }
    const int exit_code = WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
    return finish(exit_code, 0);
}
`;
