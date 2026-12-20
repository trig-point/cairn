#!/usr/bin/env node
import assert from "node:assert/strict";
import { randomUUID, X509Certificate } from "node:crypto";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { GatewayStub, type GatewaySetupContext, type JourneyHarness, type MemberConfiguration } from "./harness.mts";
import { bounded } from "./processes.mts";
import { reserveGatewayPorts } from "./sidecar.mts";
import { claudeModelRequest, claudeModelTarget, modelReply, requestCodex, type GatewayKind } from "./gateway-request.mts";
import { probeRefusals } from "./gateway-wire.mts";

const runFile = promisify(execFile);

function extensionIdentifiers(certificate: X509Certificate): string[] {
  const bytes = certificate.raw;
  type Element = Readonly<{ tag: number; start: number; end: number }>;
  const children = (parent: Pick<Element, "start" | "end">): Element[] => {
    const elements: Element[] = [];
    let offset = parent.start;
    while (offset < parent.end) {
      assert.ok(offset + 2 <= parent.end, "Truncated certificate element");
      const tag = bytes[offset++]!;
      const firstLength = bytes[offset++]!;
      const lengthBytes = firstLength & 0x7f;
      let length = firstLength;
      if (firstLength >= 0x80) {
        assert.ok(lengthBytes > 0 && lengthBytes <= 4 && offset + lengthBytes <= parent.end, "Invalid certificate length");
        length = bytes.readUIntBE(offset, lengthBytes);
        offset += lengthBytes;
      }
      assert.ok(offset + length <= parent.end, "Certificate element exceeds its parent");
      elements.push({ tag, start: offset, end: offset + length });
      offset += length;
    }
    return elements;
  };
  const roots = children({ start: 0, end: bytes.length });
  assert.equal(roots.length, 1, "Certificate must have one root");
  assert.equal(roots[0]!.tag, 0x30, "Certificate root must be a sequence");
  const body = children(roots[0]!)[0];
  assert.ok(body?.tag === 0x30, "Certificate body must be a sequence");
  const containers = children(body).filter((element) => element.tag === 0xa3);
  assert.equal(containers.length, 1, "Fixture certificate must have one extensions container");
  const sequences = children(containers[0]!);
  assert.equal(sequences.length, 1, "Extensions must have one sequence");
  assert.equal(sequences[0]!.tag, 0x30, "Extensions must be a sequence");
  return children(sequences[0]!).map((extension) => {
    assert.equal(extension.tag, 0x30, "Extension must be a sequence");
    const identifier = children(extension)[0];
    assert.ok(identifier?.tag === 0x06 && identifier.end > identifier.start, "Extension identifier is missing");
    return bytes.subarray(identifier.start, identifier.end).toString("hex");
  });
}

export async function generateGatewayCa(directory: string, environment: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string> {
  const caPath = join(directory, "stub-ca.pem");
  const caConfigPath = join(directory, "openssl.cnf");
  const keyPath = join(directory, "stub-ca.key");
  // A private config avoids duplicate extensions from OpenSSL's system defaults.
  await writeFile(caConfigPath, ["[req]", "distinguished_name = subject", "prompt = no", "x509_extensions = x509_extensions",
    "[subject]", "CN = JourneyGateway", "[x509_extensions]", "basicConstraints = critical,CA:TRUE",
    "keyUsage = critical,keyCertSign,cRLSign", "subjectKeyIdentifier = hash", ""].join("\n"), { mode: 0o600 });
  try {
    await runFile("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
      "-keyout", keyPath, "-out", caPath, "-subj", "/CN=JourneyGateway", "-days", "1",
      "-config", caConfigPath, "-extensions", "x509_extensions"], { env: environment, signal, windowsHide: true });
  } finally { await rm(keyPath, { force: true }); }
  const certificate = new X509Certificate(await readFile(caPath));
  const identifiers = extensionIdentifiers(certificate);
  const duplicates = identifiers.filter((identifier, index) => identifiers.indexOf(identifier) !== index);
  if (certificate.ca !== true || duplicates.length > 0) {
    const diagnostics = await Promise.allSettled([
      runFile("openssl", ["version", "-a"], { env: environment, signal, windowsHide: true }),
      runFile("openssl", ["x509", "-in", caPath, "-noout", "-text"], { env: environment, signal, windowsHide: true }),
    ]);
    const output = diagnostics.map((result) => result.status === "fulfilled" ? `${result.value.stdout}${result.value.stderr}` : String(result.reason));
    throw new Error(`Journey stub certificate is invalid: ca=${certificate.ca}, duplicate extension identifiers=${JSON.stringify(duplicates)}\nNode ${process.versions.node}\nopenssl version -a:\n${output[0]}\nopenssl x509 -noout -text:\n${output[1]}`);
  }
  console.log(`GATEWAY fixture ca=${certificate.ca} extension_identifiers=${JSON.stringify(identifiers)} node=${process.versions.node}`);
  return certificate.toString();
}

function gatewayProxy(settings: unknown): Readonly<{ host: string; port: number }> {
  const environment = typeof settings === "object" && settings !== null && "env" in settings ? settings.env : undefined;
  assert.ok(typeof environment === "object" && environment !== null && "HTTPS_PROXY" in environment
    && typeof environment.HTTPS_PROXY === "string", "Stand-in launch settings have no gateway proxy");
  const proxy = new URL(environment.HTTPS_PROXY);
  assert.equal(proxy.protocol, "http:", "Stand-in gateway must use HTTP");
  assert.ok(proxy.username === "" && proxy.password === "", "Stand-in gateway proxy must carry no credential");
  return { host: proxy.hostname, port: Number(proxy.port) };
}

export async function requestGatewayModel(args: readonly string[], marker: string, signal: AbortSignal): Promise<void> {
  if (!args.includes("--settings")) return await requestCodex(args, marker, signal);
  const settingsPath = args[args.indexOf("--settings") + 1];
  assert.ok(settingsPath, "Claude gateway settings are missing");
  const proxy = gatewayProxy(JSON.parse(await readFile(settingsPath, "utf8")));
  const socket = connect({ host: proxy.host, port: proxy.port, signal });
  try {
    const reply = await bounded(new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let tunnelled = false;
      socket.once("connect", () => socket.write(`CONNECT ${claudeModelTarget} HTTP/1.1\r\nHost: ${claudeModelTarget}\r\n\r\n`));
      socket.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        const received = Buffer.concat(chunks);
        const headEnd = received.indexOf("\r\n\r\n");
        if (tunnelled || headEnd < 0) return;
        tunnelled = true;
        const head = received.subarray(0, headEnd).toString("latin1");
        if (!/^HTTP\/1\.[01] 200 /u.test(head)) { reject(new Error(`Gateway tunnel refused: ${head.split("\r\n", 1)[0] ?? ""}`)); return; }
        chunks.splice(0, chunks.length, received.subarray(headEnd + 4));
        socket.write(claudeModelRequest(marker));
      });
      socket.once("error", reject);
      socket.once("end", () => resolve(Buffer.concat(chunks).toString()));
    }), signal);
    assert.match(reply, /^HTTP\/1\.1 200 /u, "Gateway model request failed");
    assert.ok(reply.includes(modelReply), "Gateway model reply is missing");
    console.log(`GATEWAY client_listener=http://${proxy.host}:${proxy.port}`);
  } finally { socket.destroy(); }
}

type RelayRecord = { event: string; nodeId?: string; balancer?: string };

export class GatewayJourney {
  readonly records: RelayRecord[] = [];
  readonly clientKeys = new Map<string, string>();
  readonly stub: GatewayStub;
  readonly marker = randomUUID().replaceAll("-", "").slice(0, 12);
  private readonly events = new EventEmitter();
  private relayEnvironment: NodeJS.ProcessEnv | undefined;
  private relayUrl = "";
  private pendingLog = "";
  private readonly harness: JourneyHarness;
  private readonly kind: GatewayKind;
  private memberCredentialPath = "";
  constructor(harness: JourneyHarness, kind: GatewayKind) {
    this.harness = harness;
    this.kind = kind;
    this.stub = new GatewayStub(kind, this.marker);
  }

  readonly setup = async (context: GatewaySetupContext): Promise<MemberConfiguration> => {
    await this.stub.start(0, this.harness.signal);
    const ports = await reserveGatewayPorts(this.harness.signal);
    this.relayUrl = `ws://127.0.0.1:${ports.relay}`;
    const home = join(context.root, "relay");
    this.relayEnvironment = { ...context.hostEnvironment, HOME: home, XDG_CONFIG_HOME: join(home, "c"), XDG_STATE_HOME: join(home, "s") };
    const configDirectory = join(this.relayEnvironment.XDG_CONFIG_HOME!, "cairn");
    await mkdir(configDirectory, { recursive: true, mode: 0o700 });
    await writeFile(join(configDirectory, "config.json"), JSON.stringify({ ...context.hostConfig,
      modelRelay: { bindHost: "127.0.0.1", port: ports.relay, gatewayNodeId: "journey-a", balancers: [this.kind] },
    }), { mode: 0o600 });
    const caPath = join(home, "stub-ca.pem");
    const clientCaPath = join(home, "member-ca.pem");
    if (this.kind === "claude") {
      const certificate = await generateGatewayCa(home, this.relayEnvironment, this.harness.signal);
      await writeFile(clientCaPath, `# cairn-gateway-node: journey-a\n${certificate}`, { mode: 0o600 });
    }
    for (const member of context.members) {
      const key = randomUUID();
      this.clientKeys.set(member, key);
      await writeFile(join(home, `${member}.key`), `${key}\n`, { mode: 0o600 });
    }
    return (nodeId, config) => {
      assert.ok(this.clientKeys.has(nodeId), "Gateway setup must name an admitted member");
      const connector = config.connector as { paths: { stateRoot: string }; uplink: { credentialPath: string } };
      if (nodeId === context.members[1]) this.memberCredentialPath = connector.uplink.credentialPath;
      mkdirSync(connector.paths.stateRoot, { recursive: true, mode: 0o700 });
      writeFileSync(join(connector.paths.stateRoot, "fleet-mode.json"), JSON.stringify({ mode: "gateway", gatewayNodeId: "journey-a", relayUrl: this.relayUrl }), { mode: 0o600 });
      return { ...config, connector: { ...connector, modelGateway: {
        mode: nodeId === "journey-a" ? "gateway" : "client", relayUrl: this.relayUrl,
        clientKeyPath: join(home, `${nodeId}.key`),
        [this.kind]: { port: nodeId === "journey-a" ? this.stub.port : ports.client,
          ...(this.kind === "claude" ? { caCertPath: nodeId === "journey-a" ? caPath : clientCaPath } : {}) },
      } } };
    };
  };

  async start(): Promise<void> {
    assert.ok(this.relayEnvironment !== undefined, "Gateway setup must run before relay start");
    const child = this.harness.processes.start(process.execPath,
      [fileURLToPath(new URL("../../model-relay/dist/bin.js", import.meta.url))], this.relayEnvironment);
    child.stdout!.on("data", (chunk: Buffer) => {
      this.pendingLog += chunk.toString();
      const lines = this.pendingLog.split("\n");
      this.pendingLog = lines.pop()!;
      for (const line of lines) {
        const record = JSON.parse(line) as RelayRecord;
        this.records.push(record);
      }
      this.events.emit("change");
    });
    await this.waitFor(() => this.records.some((record) => record.event === "pool-open" && record.nodeId === "journey-a"),
      "Gateway connector did not open the relay pool");
  }

  async refuseMemberCredentials(): Promise<void> {
    const credential = JSON.parse(await readFile(this.memberCredentialPath, "utf8")) as { secret: string };
    await probeRefusals(this.relayUrl, this.kind, credential.secret, this.harness.signal);
    assert.equal(this.stub.request, undefined, "Refusals must happen before the stub");
  }

  private async waitFor(read: () => boolean, description: string): Promise<void> {
    const changed = (): void => { this.events.emit("change"); };
    this.harness.processes.events.on("change", changed);
    try {
      await bounded(new Promise<void>((resolve, reject) => {
        const check = (): void => {
          try {
            this.harness.processes.check();
            if (!read()) return;
            this.events.off("change", check);
            resolve();
          } catch (error) { this.events.off("change", check); reject(error instanceof Error ? error : new Error(String(error))); }
        };
        this.events.on("change", check);
        this.harness.signal.addEventListener("abort", () => this.events.off("change", check), { once: true });
        check();
      }), this.harness.signal).catch((error: unknown) => { throw new Error(description, { cause: error }); });
    } finally { this.harness.processes.events.off("change", changed); }
  }
}
