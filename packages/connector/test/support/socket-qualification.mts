import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { DARWIN_CONNECTED_PEER } from "@cairn/host-service";
import { readFleetCredential } from "@cairn/critic-harness";
import {
  authenticateLocalClient, authenticateLocalServer, closeServer, listenOwnerOnly, prepareOwnerOnlySocket, readLocalLine,
} from "../../src/local-socket.ts";

export const fixtureKey = Buffer.alloc(32, 42);
const budget = 1_000;

type Capability = { version: number; generation: string };
type Peer = { pidAtProbe: number; uid: number; executable: string };
export type QualificationEvent = {
  capability?: Capability; peer?: Peer; result?: string; validator?: string; elapsedMs?: number;
};
type Report = (event: QualificationEvent) => void;

async function peerOnRequest(socket: Socket): Promise<Peer> {
  const descriptor = (socket as Socket & { _handle?: { fd?: number } })._handle?.fd;
  if (descriptor === undefined || descriptor < 0) throw new Error("Request descriptor unavailable");
  // A second connect would measure whichever process owns the path at that later instant.
  const probe = spawn("/usr/bin/ruby", ["--disable-gems", "-rsocket", "-rfiddle", "-e", DARWIN_CONNECTED_PEER], {
    env: {}, stdio: [descriptor, "pipe", "ignore"], timeout: 3_000, killSignal: "SIGKILL", windowsHide: true,
  });
  const output: Buffer[] = [];
  let length = 0;
  probe.stdout!.on("data", (chunk: Buffer) => {
    length += chunk.length;
    if (length > 4096) probe.kill("SIGKILL");
    else output.push(chunk);
  });
  const [status] = await once(probe, "close") as [number | null];
  if (status !== 0) throw new Error("Request peer probe failed");
  const peer = JSON.parse(Buffer.concat(output).toString()) as Omit<Peer, "pidAtProbe"> & { pid: number };
  if (!Number.isInteger(peer.pid) || !Number.isInteger(peer.uid) || typeof peer.executable !== "string") {
    throw new Error("Request peer probe failed");
  }
  return { pidAtProbe: peer.pid, uid: peer.uid, executable: peer.executable };
}

export async function rawConnect(path: string): Promise<Socket> {
  const socket = connect(path);
  socket.on("error", () => socket.destroy());
  try {
    await once(socket, "connect", { signal: AbortSignal.timeout(budget) });
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export async function request(path: string, capability: Capability, key: Buffer, hold = false, report?: Report): Promise<Socket> {
  const directory = await lstat(dirname(path));
  const entry = await lstat(path);
  const uid = process.getuid?.();
  if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o777) !== 0o700 ||
      !entry.isSocket() || entry.uid !== uid || (entry.mode & 0o777) !== 0o600) throw new Error("Socket is not private");
  const socket = await rawConnect(path);
  try {
    await authenticateLocalServer(socket, key, AbortSignal.timeout(budget), "qualification-v1");
    const peer = report ? peerOnRequest(socket) : undefined;
    socket.write(JSON.stringify({ ...capability, hold }) + "\n");
    if (report && peer) report({ peer: await peer });
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export async function start(path: string, key: Buffer, report?: Report, deadline = (milliseconds: number) => AbortSignal.timeout(milliseconds)) {
  if (process.platform !== "darwin" || !isAbsolute(path)) throw new Error("Darwin absolute socket path required");
  const capability: Capability = { version: 1, generation: randomUUID() };
  const sockets = new Set<Socket>();
  let ready = false;
  let closing: Promise<void> | undefined;

  async function handle(socket: Socket) {
    await authenticateLocalClient(socket, key, deadline(budget), "qualification-v1", () => deadline(budget));
    const input = JSON.parse(await readLocalLine(socket, 256, deadline(budget))) as Capability & { hold?: boolean };
    if (input.version !== capability.version || input.generation !== capability.generation) {
      refuse(socket, new Error("stale"));
      return;
    }
    if (report) report({ peer: await peerOnRequest(socket) });
    if (input.hold === true) {
      const ended = once(socket, "close");
      socket.resume();
      socket.write("held\n");
      await ended;
      return;
    }
    socket.end("accepted\n");
  }

  function refuse(socket: Socket, reason: unknown) {
    socket.destroy();
    server.emit("refused", (reason as Error).message, socket);
  }
  const server = createServer(socket => {
    socket.on("error", () => socket.destroy());
    if (!ready || sockets.size >= 1) { refuse(socket, new Error("connection-cap")); return; }
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
      server.emit("released");
    });
    void handle(socket).catch(reason => refuse(socket, reason));
  });
  await prepareOwnerOnlySocket(path, "qualification");
  await listenOwnerOnly(server, path);
  ready = true;
  return {
    capability,
    released: () => once(server, "released"),
    refused: () => once(server, "refused") as Promise<[string, Socket]>,
    connected: () => once(server, "connection") as Promise<[Socket]>,
    close: () => closing ??= (async () => {
      ready = false;
      const expiration = deadline(budget);
      const destroy = () => { for (const socket of sockets) refuse(socket, new Error("drain-deadline")); };
      expiration.addEventListener("abort", destroy, { once: true });
      try { await closeServer(server); } finally { expiration.removeEventListener("abort", destroy); }
    })(),
  };
}

export async function installedEndpoint(role: string) {
  const [path, keyPath, argument] = process.argv.slice(2);
  if (!path || !keyPath || !argument || !process.send) throw new Error("Fixture launch arguments missing");
  const key = await readFile(keyPath);
  const report: Report = event => { process.send!(event); };
  if (role === "connector") {
    const began = performance.now();
    let validator: string;
    try { validator = readFleetCredential(argument) === "qualification.synthetic" ? "accepted" : "unexpected"; }
    catch (error) { validator = (error as Error).message; }
    report({ validator, elapsedMs: performance.now() - began });
    const listener = await start(path, key, report);
    report({ capability: listener.capability });
    process.once("message", () => void listener.close().then(() => process.disconnect()));
  } else {
    const socket = await request(path, JSON.parse(argument) as Capability, key, false, report);
    try { report({ result: await readLocalLine(socket, 32) }); }
    finally { socket.destroy(); process.disconnect(); }
  }
}

export async function install(directory: string, name: string, role: string) {
  const path = join(directory, name + ".mts");
  const binding = name.replaceAll("-", "_");
  await writeFile(path, `import { installedEndpoint as ${binding} } from ${JSON.stringify(import.meta.url)};\nawait ${binding}(${JSON.stringify(role)});\n`,
    { mode: 0o700, flag: "wx" });
  return path;
}
