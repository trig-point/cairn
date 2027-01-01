#!/usr/bin/env node
import { spawn } from "node:child_process";
import { connect, createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { finished } from "node:stream/promises";
import { confirmAcceptedOwner, listenerFailureExit, listenerFailureReason, LISTENER_CLOSED_EXIT, LISTENER_NOT_SENT_EXIT,
  LISTENER_UNCONFIRMED_EXIT, parseOwnerCeilingMs, type ListenerFailureReason } from "./seat-listener-owner.ts";

const CONNECT_MS = 10_000;

const windows = process.platform === "win32";
// Loaded only there, so the POSIX guard starts without the credential modules.
const tools = windows ? await import("./seat-listener-owner-windows.ts") : undefined;

// Usage: seat-listener-guard <host> <port> <private socket directory> <owner ceiling ms> -- <curl> [args...]
// On Windows the third argument is the base64url JSON of [header file, receipt identity].
// Guard exits distinguish an owner refusal, a closed connection and other unsent requests.
async function main(arguments_: string[]): Promise<number> {
  const [host, portText, directory, ownerCeilingText, separator, command, ...curlArguments] = arguments_;
  const ownerCeilingMs = parseOwnerCeilingMs(ownerCeilingText);
  if (ownerCeilingMs === undefined) return listenerFailureExit("invalid owner deadline");
  const port = Number(portText);
  if (!host || !directory || separator !== "--" || !command || !Number.isSafeInteger(port)) return LISTENER_NOT_SENT_EXIT;
  const system = dirname(command);
  const started = performance.now();
  // A guard that cannot name its own account has nothing to compare the listener with.
  const account = tools ? await tools.windowsProcessUser(system, process.pid, ownerCeilingMs) : process.geteuid?.();
  if (account === undefined) return windows ? listenerFailureExit("account unavailable") : LISTENER_NOT_SENT_EXIT;
  // On Windows naming the account is slow, and it shares one ceiling with the listener check.
  const remainingMs = windows ? Math.max(1, Math.ceil(ownerCeilingMs - (performance.now() - started))) : ownerCeilingMs;
  const upstream = connect({ host, port, allowHalfOpen: true });
  // Read readiness surfaces a reset during ownership confirmation without consuming reply bytes.
  const readable = () => {};
  upstream.on("readable", readable);
  const connectExit = await new Promise<number>(resolve => {
    const timer = setTimeout(() => resolve(LISTENER_NOT_SENT_EXIT), CONNECT_MS);
    upstream.once("connect", () => { clearTimeout(timer); resolve(0); });
    upstream.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve(error.code === "ECONNRESET" ? LISTENER_CLOSED_EXIT : LISTENER_NOT_SENT_EXIT);
    });
  });
  // Curl never dials the gateway itself, since the port could be rebound meanwhile.
  if (connectExit !== 0) { upstream.destroy(); return connectExit; }
  // Errors destroy the socket instead of crashing the guard; the owner check and the relay both test for that.
  upstream.on("error", () => {});
  const localPort = upstream.localPort;
  // A self-connected socket would be confirmed as its own accepted end.
  const open = () => !upstream.destroyed && upstream.readyState === "open";
  let reason: ListenerFailureReason = "invalid connection";
  const report = (value: ListenerFailureReason) => { reason = value; };
  const confirm = () => localPort === undefined || localPort === port ? Promise.resolve(false)
    : typeof account === "string"
      ? confirmAcceptedOwner({ host, port, localPort }, account, open, remainingMs, tools!.windowsOwnerReader(system), undefined, undefined, report)
      : confirmAcceptedOwner({ host, port, localPort }, account, open, ownerCeilingMs, undefined, undefined, undefined, report);
  if (!await confirm()) {
    const closed = !open();
    upstream.destroy();
    return closed ? LISTENER_CLOSED_EXIT : listenerFailureExit(reason);
  }
  let active: Socket | undefined;
  let relayed = false;
  const server = createServer({ allowHalfOpen: true }, (client: Socket) => {
    // Whoever connects first is relayed; a stranger there gets no key and only ends the seat.
    if (relayed) { client.destroy(); return; }
    relayed = true;
    active = client;
    if (!windows) server.close();
    if (upstream.destroyed) { client.destroy(); return; }
    client.pipe(upstream);
    upstream.pipe(client);
    upstream.off("readable", readable);
    upstream.resume();
    const stop = () => { client.destroy(); upstream.destroy(); };
    for (const socket of [client, upstream]) socket.once("error", stop);
    client.once("close", stop);
    // Ending rather than destroying lets curl read response bytes the relay still holds.
    upstream.once("close", () => client.end());
  });
  const path = windows ? "" : join(directory, "s");
  const listening = await new Promise<boolean>(resolve => {
    server.once("error", () => resolve(false));
    if (windows) server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => resolve(true));
    else server.listen(path, () => resolve(true));
  });
  if (!listening) { upstream.destroy(); return LISTENER_NOT_SENT_EXIT; }
  const address = server.address();
  const route = typeof address === "object" && address ? ["--connect-to", `::${address.address}:${address.port}`] : ["--unix-socket", path];
  // The owner check takes long enough on Windows for the credential to expire, so it is read again here.
  if (tools) {
    const [header, identity] = JSON.parse(Buffer.from(directory, "base64url").toString("utf8")) as [string, string];
    if (!tools.windowsReceiptCurrent(header, identity)) { server.close(); upstream.destroy(); return LISTENER_NOT_SENT_EXIT; }
  }
  return new Promise(resolve => {
    const child = spawn(command, [...curlArguments, ...route],
      { env: {}, stdio: windows ? ["inherit", "inherit", "ignore"] : ["inherit", "inherit", "ignore", "inherit"], windowsHide: true });
    child.once("error", () => { server.close(); upstream.destroy(); resolve(LISTENER_NOT_SENT_EXIT); });
    // Once curl runs it may have sent the request, so its exit never reads as a guard code.
    child.once("close", code => {
      server.close();
      active?.destroy();
      upstream.destroy();
      resolve(code === null || code === LISTENER_UNCONFIRMED_EXIT || code === LISTENER_NOT_SENT_EXIT || code === LISTENER_CLOSED_EXIT ||
        listenerFailureReason(code) !== undefined ? 1 : code);
    });
  });
}

const code = await main(process.argv.slice(2)).catch(() => LISTENER_NOT_SENT_EXIT);
// A failed body write can make the Windows job cancel the run and hide this exit, so the body is read to its end.
if (windows) await finished(process.stdin.resume()).catch((error: unknown) => process.emitWarning(String(error)));
process.exitCode = code;
