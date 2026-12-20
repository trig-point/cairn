#!/usr/bin/env node
import { spawn } from "node:child_process";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { confirmAcceptedOwner, LISTENER_NOT_SENT_EXIT, LISTENER_UNCONFIRMED_EXIT, parseOwnerCeilingMs } from "./seat-listener-owner.ts";

const CONNECT_MS = 10_000;

// Usage: seat-listener-guard <host> <port> <private socket directory> <owner ceiling ms> -- <curl> [args...]
// Exits 120 when the owner check refuses and 121 when nothing was sent for another reason; otherwise curl's code.
async function main(arguments_: string[]): Promise<number> {
  const [host, portText, directory, ownerCeilingText, separator, command, ...curlArguments] = arguments_;
  const ownerCeilingMs = parseOwnerCeilingMs(ownerCeilingText);
  if (ownerCeilingMs === undefined) return LISTENER_UNCONFIRMED_EXIT;
  const port = Number(portText);
  const account = process.geteuid?.();
  if (!host || !directory || separator !== "--" || !command || !Number.isSafeInteger(port) || account === undefined) {
    return LISTENER_NOT_SENT_EXIT;
  }
  const upstream = connect({ host, port, allowHalfOpen: true });
  upstream.pause();
  const connected = await new Promise<boolean>(resolve => {
    const timer = setTimeout(() => resolve(false), CONNECT_MS);
    upstream.once("connect", () => { clearTimeout(timer); resolve(true); });
    upstream.once("error", () => { clearTimeout(timer); resolve(false); });
  });
  // Curl never dials the gateway itself, since the port could be rebound meanwhile.
  if (!connected) { upstream.destroy(); return LISTENER_NOT_SENT_EXIT; }
  // Errors destroy the socket instead of crashing the guard; the owner check and the relay both test for that.
  upstream.on("error", () => {});
  const localPort = upstream.localPort;
  // A self-connected socket would be confirmed as its own accepted end.
  if (localPort === undefined || localPort === port ||
      !await confirmAcceptedOwner({ host, port, localPort }, account, () => !upstream.destroyed && upstream.readyState === "open", ownerCeilingMs)) {
    upstream.destroy();
    return LISTENER_UNCONFIRMED_EXIT;
  }
  const path = join(directory, "s");
  const server = createServer({ allowHalfOpen: true }, (client: Socket) => {
    server.close();
    if (upstream.destroyed) { client.destroy(); return; }
    client.pipe(upstream);
    upstream.pipe(client);
    upstream.resume();
    const stop = () => { client.destroy(); upstream.destroy(); };
    for (const socket of [client, upstream]) socket.once("error", stop);
    client.once("close", stop);
    // Ending rather than destroying lets curl read response bytes the relay still holds.
    upstream.once("close", () => client.end());
  });
  const listening = await new Promise<boolean>(resolve => {
    server.once("error", () => resolve(false));
    server.listen(path, () => resolve(true));
  });
  if (!listening) { upstream.destroy(); return LISTENER_NOT_SENT_EXIT; }
  return new Promise(resolve => {
    const child = spawn(command, [...curlArguments, "--unix-socket", path],
      { env: {}, stdio: ["inherit", "inherit", "ignore", "inherit"], windowsHide: true });
    child.once("error", () => { server.close(); upstream.destroy(); resolve(LISTENER_NOT_SENT_EXIT); });
    // Once curl runs it may have sent the request, so its exit never reads as a guard code.
    child.once("close", code => {
      server.close();
      upstream.destroy();
      resolve(code === null || code === LISTENER_UNCONFIRMED_EXIT || code === LISTENER_NOT_SENT_EXIT ? 1 : code);
    });
  });
}

process.exitCode = await main(process.argv.slice(2)).catch(() => LISTENER_NOT_SENT_EXIT);
