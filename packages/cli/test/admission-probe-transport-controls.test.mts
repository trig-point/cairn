import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createSecureServer } from "node:https";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { CONNECTOR_UPLINK_PATH } from "@cairn/contract";
import { BACKUP_GITHUB_SSH_HOST, HERDR_SIGNING_OPENSSL_PROGRAM } from "@cairn/contract/config";
import { FLEET_REFUSAL_DENIED, FLEET_REFUSAL_HEADER } from "@cairn/contract/fleet";
import { buildInstallConfig, DEFAULT_INSTALL_TUNNEL_NAME } from "@cairn/contract/install-config";
import { preflightAdmission, probeAdmission } from "../src/admission-probe.ts";
import { discoverCorpusProgram } from "../src/corpus-program.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";

function environmentIn(root: string) {
  return { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
}

function bindHostIn(root: string): string {
  const config = buildInstallConfig({ role: "host", nodeId: "transport-host", browserOrigin: `https://${BACKUP_GITHUB_SSH_HOST}`, tunnelName: DEFAULT_INSTALL_TUNNEL_NAME, environment: environmentIn(root) });
  return config.sidecar.bindHost;
}

async function listeningUrl(server: Server, host: string, protocol: "ws:" | "wss:", signal: AbortSignal): Promise<string> {
  server.listen({ host, port: 0 });
  await once(server, "listening", { signal });
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const url = new URL(`${protocol}//${address.address}`);
  url.port = String(address.port);
  url.pathname = CONNECTOR_UPLINK_PATH;
  return url.toString();
}

function trackConnections(server: Server): Set<Socket> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  return sockets;
}

async function closeServer(server: Server, sockets: Set<Socket>): Promise<void> {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((settle, reject) => server.close((error) => {
    if (error === undefined) settle();
    else reject(error);
  }));
}

void test("verified TLS refuses a reachable self-signed admission endpoint", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const root = await realpath(await darwinPrivateTempDirectory(join(tmpdir(), "admission-tls-control-")));
  let server: Server | undefined;
  let sockets = new Set<Socket>();
  try {
    const host = bindHostIn(root);
    const keyPath = join(root, "key.pem");
    const certificatePath = join(root, "certificate.pem");
    const configPath = join(root, "openssl.cnf");
    await writeFile(configPath, `[req]\nprompt=no\ndistinguished_name=subject\nx509_extensions=extensions\n[subject]\nCN=${host}\n[extensions]\nsubjectAltName=IP:${host}\n`, { mode: 0o600, flag: "wx" });
    let openssl = HERDR_SIGNING_OPENSSL_PROGRAM;
    if (process.platform === "win32") {
      assert.ok(process.env.ProgramFiles, "ProgramFiles must identify the native Git installation");
      openssl = await discoverCorpusProgram({ ...process.env, PATH: join(process.env.ProgramFiles, "Git", "usr", "bin") }, "openssl", "win32");
    }
    execFileSync(openssl, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certificatePath, "-days", "1", "-config", configPath], { stdio: "ignore", timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS, windowsHide: true });
    server = createSecureServer({ key: await readFile(keyPath), cert: await readFile(certificatePath) });
    sockets = trackConnections(server);
    let upgrades = 0;
    server.on("upgrade", (_request, socket) => {
      upgrades += 1;
      socket.end(`HTTP/1.1 403 Forbidden\r\n${FLEET_REFUSAL_HEADER}: ${FLEET_REFUSAL_DENIED}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    });
    const url = await listeningUrl(server, host, "wss:", context.signal);
    assert.equal(await preflightAdmission({ url, signal: context.signal, socket: (address, protocols, timeout) => new WebSocket(address, [...protocols], { handshakeTimeout: timeout, followRedirects: false, rejectUnauthorized: false }) }), true, "the self-signed scratch endpoint must be reachable with an explicitly insecure test client");
    assert.equal(upgrades, 1);
    assert.equal(await preflightAdmission({ url, signal: context.signal }), false, "default admission transport must verify TLS before accepting denial");
    assert.equal(upgrades, 1, "untrusted TLS must not reach the admission upgrade handler");
  } finally {
    if (server !== undefined) await closeServer(server, sockets);
    await rm(root, { recursive: true, force: true });
  }
});

void test("admission preflight refuses redirect before dialing the redirected admission endpoint", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const root = await realpath(await darwinPrivateTempDirectory(join(tmpdir(), "admission-redirect-control-")));
  const source = createServer();
  const target = createServer();
  const sourceSockets = trackConnections(source);
  const targetSockets = trackConnections(target);
  try {
    const host = bindHostIn(root);
    let targetUpgrades = 0;
    target.on("upgrade", (_request, socket) => {
      targetUpgrades += 1;
      socket.end(`HTTP/1.1 403 Forbidden\r\n${FLEET_REFUSAL_HEADER}: ${FLEET_REFUSAL_DENIED}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    });
    const targetUrl = await listeningUrl(target, host, "ws:", context.signal);
    let sourceUpgrades = 0;
    source.on("upgrade", (_request, socket) => {
      sourceUpgrades += 1;
      socket.end(`HTTP/1.1 302 Found\r\nLocation: ${targetUrl}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    });
    const sourceUrl = await listeningUrl(source, host, "ws:", context.signal);
    assert.equal(await preflightAdmission({ url: sourceUrl, signal: context.signal }), false, "redirected denial must not qualify the original host endpoint");
    assert.deepEqual(await probeAdmission({ url: sourceUrl, nodeId: "member-node", secret: "runtime-member-secret",
      forkCommit: "fixture-fork", daemonProtocolVersion: 22, signal: context.signal,
    }), { kind: "unconfirmed", reason: "unexpected-http-response" }, "the real WebSocket client names the refused HTTP response");
    assert.equal(sourceUpgrades, 2, "both checks must receive a real redirect response");
    assert.equal(targetUpgrades, 0, "the admission client must not follow the redirect");
  } finally {
    await closeServer(source, sourceSockets);
    await closeServer(target, targetSockets);
    await rm(root, { recursive: true, force: true });
  }
});
