#!/usr/bin/env node
import { once } from "node:events";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { Processes } from "./processes.mts";

export const JOURNEY_OPERATOR_EMAIL = "journey@example.invalid";

if (process.env.JOURNEY_IDLE_MEMBER === "1") {
  os.loadavg = () => [0, 0, 0];
  syncBuiltinESMExports();
}

if (process.env.JOURNEY_STEP_LEASE_CLOCK === "true") {
  const realNow = Date.now;
  let leaseNow: number | undefined;
  Date.now = () => leaseNow ?? realNow();
  process.on("message", (message: unknown) => {
    if (typeof message === "object" && message !== null && "journeyLeaseNow" in message
      && typeof message.journeyLeaseNow === "number") {
      leaseNow = message.journeyLeaseNow;
      process.send?.({ journeyLeaseNow: leaseNow });
    }
  });
}

const accessIssuer = `https://${["journey", "cloudflareaccess", "com"].join(".")}`;
if (process.env.JOURNEY_ACCESS_JWKS !== undefined) {
  const jwks = process.env.JOURNEY_ACCESS_JWKS;
  const networkFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return url === `${accessIssuer}/cdn-cgi/access/certs`
      ? Promise.resolve(new Response(jwks, { headers: { "content-type": "application/json" } }))
      : networkFetch(input, init);
  };
}

export async function reserveGatewayPorts(signal: AbortSignal) {
  const servers = [createServer(), createServer()];
  try {
    const ports = [];
    for (const server of servers) {
      server.listen({ port: 0, host: "127.0.0.1", signal });
      await once(server, "listening", { signal });
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("Gateway port reservation has no address");
      ports.push(address.port);
    }
    return { relay: ports[0]!, client: ports[1]! };
  } finally {
    await Promise.all(servers.map((server) => new Promise<void>((resolve, reject) => {
      if (!server.listening) { resolve(); return; }
      server.close((error) => error === undefined ? resolve() : reject(error));
    })));
  }
}

function isBoundPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535;
}

export async function startSidecar(processes: Processes, environment: NodeJS.ProcessEnv, signal: AbortSignal) {
  let assertion: string | undefined;
  let serviceAssertion: string | undefined;
  if (environment.JOURNEY_ACCESS === "1") {
    const pair = await generateKeyPair("RS256", { extractable: true });
    const publicKey = await exportJWK(pair.publicKey);
    environment = { ...environment, JOURNEY_ACCESS_JWKS: JSON.stringify({ keys: [{ ...publicKey, kid: "journey", alg: "RS256", use: "sig" }] }) };
    assertion = await new SignJWT({ type: "app", email: JOURNEY_OPERATOR_EMAIL })
      .setProtectedHeader({ alg: "RS256", kid: "journey" }).setIssuer(accessIssuer).setAudience("abcd".repeat(16))
      .setIssuedAt().setExpirationTime("1h").sign(pair.privateKey);
    serviceAssertion = await new SignJWT({ type: "app", common_name: "journey-service" })
      .setProtectedHeader({ alg: "RS256", kid: "journey" }).setIssuer(accessIssuer).setAudience("abcd".repeat(16))
      .setIssuedAt().setExpirationTime("1h").sign(pair.privateKey);
  }
  signal.throwIfAborted();
  processes.check();
  const child = processes.start(process.execPath, ["--import", import.meta.url,
    fileURLToPath(new URL("../../sidecar/dist/bin.js", import.meta.url))], environment, true);
  console.log(`SIDECAR started pid=${child.pid} entry=packages/sidecar/dist/bin.js`);
  const waiting = new AbortController();
  const options = { signal: AbortSignal.any([signal, waiting.signal]) };
  const wakeOnFailure = (): void => {
    try { processes.check(); } catch (error) { waiting.abort(error); }
  };
  processes.events.on("change", wakeOnFailure);
  try {
    const message = await Promise.race([
      once(child, "message", options).then((args): unknown => args[0]),
      once(child, "disconnect", options).then(() => {
        throw new Error("Sidecar IPC disconnected before reporting its listening ports");
      }),
      once(child, "close", options).then(() => {
        throw new Error("Sidecar exited before reporting its listening ports");
      }),
    ]);
    processes.check();
    if (message === null || typeof message !== "object" || !("type" in message) || message.type !== "cairn-sidecar-listening"
      || !("browserPort" in message) || !isBoundPort(message.browserPort) || !("uplinkPort" in message) || !isBoundPort(message.uplinkPort)) {
      throw new Error("Sidecar did not report both listening ports");
    }
    const { browserPort, uplinkPort } = message;
    console.log(`SIDECAR listening pid=${child.pid} browser=${browserPort} uplink=${uplinkPort}`);
    return { child, browserPort, uplinkPort, assertion, serviceAssertion };
  } catch (error) {
    processes.check();
    throw error;
  } finally {
    processes.events.off("change", wakeOnFailure);
    waiting.abort();
  }
}
