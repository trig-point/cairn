#!/usr/bin/env node
/**
 * Live check of a deployed relay through its real tunnel hostname (CAI-2409). This process plays
 * both sides: a gateway pool on the gateway machine's credential with a loopback stand-in balancer
 * that stays silent before replying, and a fleet stream on a member's credential. Run it while no
 * real gateway connector holds pool sockets, or a real pool socket may take the stream.
 *
 *   node smoke/live-relay.mts --relay-url wss://<relay hostname> \
 *     --gateway-credential <file> --member-credential <file> [--silence-seconds 140]
 *
 * Expected output, one line each, then exit 0:
 *   bad credential refused: 403 denied
 *   stream accepted: the gateway reached the stand-in balancer
 *   silent for 140 s: reply arrived intact
 *   PASS
 */
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { parseMachineCredential } from "@cairn/contract/fleet";
import { GatewayPool, openRelayStream } from "../src/clients.ts";


function argumentAfter(flag: string): string {
  const index = process.argv.indexOf(flag);
  const value = index === -1 ? undefined : process.argv[index + 1];
  if (value === undefined) throw new Error(`missing ${flag}`);
  return value;
}

async function secretFrom(path: string): Promise<string> {
  return parseMachineCredential(JSON.parse(await readFile(path, "utf8")) as unknown).secret;
}

const relayUrl = argumentAfter("--relay-url");
const silenceSeconds = process.argv.includes("--silence-seconds") ? Number(argumentAfter("--silence-seconds")) : 140;
if (!Number.isInteger(silenceSeconds) || silenceSeconds <= 125) throw new Error("--silence-seconds must be an integer above 125");
const gatewaySecret = await secretFrom(argumentAfter("--gateway-credential"));
const memberSecret = await secretFrom(argumentAfter("--member-credential"));

const bad = await openRelayStream({ baseUrl: relayUrl, secret: randomBytes(24).toString("base64url"), balancer: "claude" });
if (bad.kind !== "refused" || bad.status !== 403 || bad.reason !== "denied") throw new Error(`bad credential was not refused: ${bad.kind === "open" ? "open" : `${String(bad.status)} ${bad.reason}`}`);
console.log("bad credential refused: 403 denied");

const request = randomBytes(4096);
const balancer = createServer({ allowHalfOpen: true }, (socket: Socket) => {
  const received: Buffer[] = [];
  socket.on("data", (bytes: Buffer) => {
    received.push(bytes);
    if (Buffer.concat(received).byteLength === request.byteLength) {
      setTimeout(() => socket.end(Buffer.concat(received)), silenceSeconds * 1_000);
    }
  });
});
balancer.listen(0, "127.0.0.1");
await once(balancer, "listening");
const address = balancer.address();
if (address === null || typeof address === "string") throw new Error("stand-in balancer did not listen");
const pool = new GatewayPool({ baseUrl: relayUrl, secret: gatewaySecret, target: 1, balancers: { claude: { host: "127.0.0.1", port: address.port } } });
pool.start();
try {
  while (pool.counts().idle < 1) await new Promise((resolve) => setTimeout(resolve, 100));
  const reply: Buffer[] = [];
  let ended!: () => void;
  const finished = new Promise<void>((resolve) => {
    ended = resolve;
  });
  const opened = await openRelayStream({
    baseUrl: relayUrl, secret: memberSecret, balancer: "claude",
    onData: (bytes) => reply.push(Buffer.from(bytes)),
    onEnd: () => ended(),
    onClose: (code, reason) => {
      if (code !== 1000) console.log(`stream closed early: ${String(code)} ${reason}`);
    },
  });
  if (opened.kind !== "open") throw new Error(`stream refused: ${String(opened.status)} ${opened.reason}`);
  console.log("stream accepted: the gateway reached the stand-in balancer");
  const sentAt = performance.now();
  opened.stream.send(request);
  opened.stream.end();
  await finished;
  const silentSeconds = Math.floor((performance.now() - sentAt) / 1_000);
  if (silentSeconds < silenceSeconds) throw new Error(`the reply came after ${String(silentSeconds)} s, before the silence ended`);
  if (Buffer.compare(Buffer.concat(reply), request) !== 0) throw new Error("the reply differs from the request");
  console.log(`silent for ${String(silenceSeconds)} s: reply arrived intact`);
  console.log("PASS");
} finally {
  pool.stop();
  balancer.close();
}
